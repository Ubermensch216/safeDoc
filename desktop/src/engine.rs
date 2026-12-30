// 내장 AI 엔진 — 실행 파일 옆 engine\llama-server.exe 와 models\*.gguf 를 앱과 한 몸처럼 돌린다.
//
// - 127.0.0.1 의 빈 포트에만 묶고, 실행마다 새로 만든 API 키를 환경 변수로만 넘긴다(명령줄에는 남지 않는다).
// - 엔진을 Windows Job Object에 넣는다. 앱이 어떤 식으로 끝나든 운영체제가 엔진도 함께 끝낸다.
// - 웹뷰에는 상태 확인·질의·중단 세 명령만 연다. 주소·명령줄·키는 웹뷰가 고르거나 볼 수 없다.
// - 엔진 출력은 버린다. 문서 내용이 로그로 남지 않는다.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use crate::ProxyResponse;

// 평가 스크립트(scripts/eval.mjs)도 같은 파일을 읽는다. 앱과 다른 조건으로 측정하지 않기 위해서다.
const ENGINE_ARGS: &str = include_str!("../engine-args.json");
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);
// 화면 쪽 제한(embeddedEngine.js REQUEST_TIMEOUT_MS)이 먼저 걸려 '시간 초과'로 분류되도록 조금 길게 둔다
const CHAT_TIMEOUT: Duration = Duration::from_secs(930);

struct Running {
    child: Child,
    // 닫히는 순간 엔진이 종료된다. 앱이 살아 있는 동안 들고 있어야 한다.
    _job: OwnedHandle,
    port: u16,
    key: String,
    model: String,
    was_ready: bool,
}

#[derive(Default)]
pub struct Engine {
    running: Mutex<Option<Running>>,
    // 진행 중인 질의의 연결. 끊으면 엔진이 생성을 멈춘다.
    chat: Mutex<Option<TcpStream>>,
}

#[derive(Serialize)]
pub struct EngineStatus {
    state: &'static str, // "loading" | "ready" | "failed"
    model: String,
    build: String,
    message: String,
}

fn app_dir() -> Option<PathBuf> {
    std::env::current_exe().ok()?.parent().map(Path::to_path_buf)
}

/// 내장 엔진 배포본인지. 둘 중 하나만 있어도 배포본으로 보고, 빠진 쪽을 화면에서 알린다.
pub fn bundled() -> bool {
    app_dir().is_some_and(|d| d.join("engine").is_dir() || d.join("models").is_dir())
}

/// 빠진 파일을 되찾는 방법. 설치 파일로 설치했으면 제거 프로그램이 옆에 있다.
fn recovery(dir: &Path) -> &'static str {
    if dir.join("uninstall.exe").is_file() {
        "safeDoc 설치 파일을 다시 실행하면 이어서 준비합니다."
    } else {
        "압축을 다시 풀어 주십시오."
    }
}

/// (엔진, 모델, 초안 모델). 초안 모델(mtp-*.gguf)은 속도만 높이므로 없어도 된다.
fn locate(dir: &Path) -> Result<(PathBuf, PathBuf, Option<PathBuf>), String> {
    let exe = dir.join("engine").join("llama-server.exe");
    if !exe.is_file() {
        return Err(format!("AI 엔진 파일이 없습니다(engine 폴더). {}", recovery(dir)));
    }
    let mut models: Vec<PathBuf> = std::fs::read_dir(dir.join("models"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("gguf")))
        .collect();
    models.sort();
    let (drafts, models): (Vec<_>, Vec<_>) =
        models.into_iter().partition(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("mtp-")));
    let model = models
        .into_iter()
        .next()
        .ok_or_else(|| format!("AI 모델 파일이 없습니다(models 폴더). {}", recovery(dir)))?;
    Ok((exe, model, drafts.into_iter().next()))
}

fn random_key() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "AI 엔진 접속 키를 만들지 못했습니다.".to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// 핸들이 닫히면 안에 든 프로세스를 모두 끝내는 작업 개체를 만들어 엔진을 넣는다
fn contain(child: &Child) -> std::io::Result<OwnedHandle> {
    let fail = std::io::Error::last_os_error;
    // SAFETY: 널 포인터는 기본 보안·이름 없음을 뜻하고, 돌려받은 핸들은 곧바로 OwnedHandle이 소유한다.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(fail());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = std::mem::size_of_val(&info) as u32;
        if SetInformationJobObject(raw, JobObjectExtendedLimitInformation, std::ptr::from_ref(&info).cast(), size) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return Err(fail());
        }
        Ok(job)
    }
}

fn start(dir: &Path) -> Result<Running, String> {
    let (exe, model, draft) = locate(dir)?;
    let key = random_key()?;
    let port = TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map_err(|_| "AI 엔진이 쓸 포트를 얻지 못했습니다.".to_string())?
        .port();
    let args: Vec<String> = serde_json::from_str(ENGINE_ARGS).expect("engine-args.json");

    let mut cmd = Command::new(&exe);
    // 사용자 PC에 남아 있는 llama.cpp 환경 변수가 로그·접속 범위를 바꾸지 못하게 한다
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().to_ascii_uppercase().starts_with("LLAMA_") {
            cmd.env_remove(&name);
        }
    }
    if let Some(draft) = draft {
        cmd.args(["--spec-type", "draft-mtp", "--spec-draft-model"]).arg(draft);
    }
    let mut child = cmd
        .arg("-m")
        .arg(&model)
        .arg("--port")
        .arg(port.to_string())
        .args(args)
        .env("LLAMA_API_KEY", &key)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("AI 엔진을 실행하지 못했습니다. 보안 프로그램이 막았는지 확인하십시오. ({e})"))?;
    let job = match contain(&child) {
        Ok(job) => job,
        Err(e) => {
            // 앱이 죽었을 때 엔진이 남을 수 있는 상태로는 돌리지 않는다
            let _ = child.kill();
            return Err(format!("AI 엔진을 안전하게 묶지 못해 실행하지 않았습니다. ({e})"));
        }
    };
    let model = model.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    Ok(Running { child, _job: job, port, key, model, was_ready: false })
}

/// 최소 HTTP 요청. 연결을 `track`에 맡겨 두면 다른 스레드가 끊어서 질의를 중단할 수 있다.
fn http(
    port: u16,
    key: &str,
    method: &str,
    path: &str,
    body: &str,
    timeout: Duration,
    track: Option<&Mutex<Option<TcpStream>>>,
) -> std::io::Result<ProxyResponse> {
    let mut stream = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), STATUS_TIMEOUT)?;
    stream.set_read_timeout(Some(timeout))?;
    if let Some(slot) = track {
        *slot.lock().unwrap() = Some(stream.try_clone()?);
    }
    write!(
        stream,
        "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {key}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    parse_response(&raw).ok_or_else(|| std::io::ErrorKind::InvalidData.into())
}

fn parse_response(raw: &[u8]) -> Option<ProxyResponse> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..split]).ok()?;
    let status = head.split_whitespace().nth(1)?.parse().ok()?;
    // 연결이 중간에 끊긴 응답을 온전한 것으로 넘기지 않는다
    let expected: Option<usize> = head
        .lines()
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse().ok());
    let body = &raw[split + 4..];
    if expected.is_some_and(|n| n != body.len()) {
        return None;
    }
    Some(ProxyResponse { status, body: String::from_utf8_lossy(body).into_owned() })
}

fn failed(message: String) -> EngineStatus {
    EngineStatus { state: "failed", model: String::new(), build: String::new(), message }
}

fn status(engine: &Engine) -> EngineStatus {
    let (port, key, model) = {
        let mut slot = engine.running.lock().unwrap();
        // 잘 돌다가 꺼졌으면 다시 띄운다. 읽는 도중 꺼졌으면 원인을 알리고, 다음 확인 때 다시 시도한다.
        let exited = slot.as_mut().and_then(|r| r.child.try_wait().ok().flatten().map(|code| (code, r.was_ready)));
        if let Some((code, was_ready)) = exited {
            *slot = None;
            if !was_ready {
                return failed(format!(
                    "AI 엔진이 시작하다가 멈췄습니다. 메모리가 부족하면 다른 프로그램을 닫고 다시 확인하고, 계속되면 {} ({code})",
                    app_dir().map_or("압축을 다시 풀어 주십시오.", |d| recovery(&d))
                ));
            }
        }
        if slot.is_none() {
            match app_dir().ok_or("프로그램 폴더를 알 수 없습니다.".to_string()).and_then(|d| start(&d)) {
                Ok(r) => *slot = Some(r),
                Err(message) => return failed(message),
            }
        }
        let r = slot.as_ref().expect("방금 채웠다");
        (r.port, r.key.clone(), r.model.clone())
    };
    // 모델을 읽는 동안에는 503이거나 아직 포트가 열리지 않았다
    let props = http(port, &key, "GET", "/props", "", STATUS_TIMEOUT, None);
    let Ok(ProxyResponse { status: 200, body }) = props else {
        return EngineStatus { state: "loading", model, build: String::new(), message: String::new() };
    };
    if let Some(r) = engine.running.lock().unwrap().as_mut() {
        r.was_ready = true;
    }
    let build = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v["build_info"].as_str().map(str::to_owned))
        .unwrap_or_default();
    EngineStatus { state: "ready", model, build, message: String::new() }
}

/// 엔진 상태. 아직 띄우지 않았으면 띄운다(AI를 끈 사용자의 메모리는 쓰지 않는다).
#[tauri::command]
pub async fn engine_status(app: AppHandle) -> Result<EngineStatus, String> {
    tauri::async_runtime::spawn_blocking(move || status(&app.state::<Engine>()))
        .await
        .map_err(|_| "offline".to_string())
}

/// 내장 엔진에 질의한다. 보낼 곳은 고정이고 웹뷰는 본문만 정한다.
#[tauri::command]
pub async fn engine_chat(app: AppHandle, body: String) -> Result<ProxyResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let engine = app.state::<Engine>();
        let (port, key) = {
            let mut slot = engine.running.lock().unwrap();
            let r = slot.as_mut().ok_or("offline")?;
            // 엔진이 꺼진 뒤 그 포트를 다른 프로그램이 받았을 수 있다. 문서를 보내기 전에 확인한다.
            if !matches!(r.child.try_wait(), Ok(None)) {
                return Err("offline".to_string());
            }
            (r.port, r.key.clone())
        };
        http(port, &key, "POST", "/v1/chat/completions", &body, CHAT_TIMEOUT, Some(&engine.chat))
            .map_err(|_| "offline".to_string())
    })
    .await
    .map_err(|_| "offline".to_string())?
}

/// 진행 중인 질의를 끊는다. 엔진은 연결이 끊기면 생성을 멈춘다.
#[tauri::command]
pub fn engine_cancel(engine: State<Engine>) {
    if let Some(stream) = engine.chat.lock().unwrap().take() {
        let _ = stream.shutdown(Shutdown::Both);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 응답을_상태와_본문으로_나눈다() {
        let r = parse_response("HTTP/1.1 400 Bad Request\r\nContent-Length: 6\r\n\r\n한글".as_bytes()).unwrap();
        assert_eq!((r.status, r.body.as_str()), (400, "한글"));
    }

    #[test]
    fn 중간에_끊긴_응답은_버린다() {
        assert!(parse_response(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n{\"a\"").is_none());
        assert!(parse_response(b"HTTP/1.1 200 OK\r\nContent-Le").is_none());
        assert!(parse_response(b"").is_none());
    }

    #[test]
    fn 엔진과_모델이_빠지면_무엇이_없는지_알린다() {
        let dir = std::env::temp_dir().join(format!("safedoc-engine-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("engine")).unwrap();
        std::fs::create_dir_all(dir.join("models")).unwrap();
        assert!(locate(&dir).unwrap_err().contains("engine"));
        std::fs::write(dir.join("engine/llama-server.exe"), b"").unwrap();
        assert!(locate(&dir).unwrap_err().contains("압축을 다시"));
        std::fs::write(dir.join("uninstall.exe"), b"").unwrap();
        let message = locate(&dir).unwrap_err();
        assert!(message.contains("models") && message.contains("설치 파일을 다시 실행"));
        std::fs::write(dir.join("models/mtp-a.gguf"), b"").unwrap();
        assert!(locate(&dir).unwrap_err().contains("models"));
        std::fs::write(dir.join("models/z.gguf"), b"").unwrap();
        let (_, model, draft) = locate(&dir).unwrap();
        assert!(model.ends_with("z.gguf") && draft.unwrap().ends_with("mtp-a.gguf"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn 접속_키는_매번_다르고_엔진은_루프백에만_묶인다() {
        assert_ne!(random_key().unwrap(), random_key().unwrap());
        let args: Vec<String> = serde_json::from_str(ENGINE_ARGS).unwrap();
        let host = args.iter().position(|a| a == "--host").unwrap();
        assert_eq!(args[host + 1], "127.0.0.1");
    }

    #[test]
    fn 작업_개체가_닫히면_자식도_끝난다() {
        let mut child = Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
        drop(contain(&child).unwrap());
        std::thread::sleep(Duration::from_millis(500));
        assert!(child.try_wait().unwrap().is_some());
    }
}
