// safeDoc 데스크톱 셸 (보고서 4장 권고 2안: 설치 없이 실행되는 exe)
//
// 화면은 웹 배포판(dist/)을 그대로 쓴다. 셸이 더하는 것은 네 가지뿐이다.
//  1) 파일 탐색기에서 넘겨받은 문서 열기 (명령줄 인자, 오른쪽 클릭 메뉴, 이미 떠 있는 창으로 전달)
//  2) 결과를 원본 옆 폴더에 저장 (원본 덮어쓰기 금지, 같은 이름이 있으면 번호를 붙임)
//  3) 로컬 Ollama 중계 — 웹뷰 출처(http://tauri.localhost)는 Ollama 기본 허용 목록에 없어서
//     localhost:11434 로 가는 요청만 셸이 대신 보낸다. 다른 주소는 거부한다.
//  4) 내장 AI 엔진 — 실행 파일 옆 engine\, models\ 가 있으면 함께 띄우고 함께 끝낸다 (engine.rs)
//
// 네트워크·파일 권한을 웹뷰에 열지 않고, 아래 명령만 노출한다.
// 넘겨받지 않은 파일은 읽을 수 없고, 결과는 넘겨받은 원본의 폴더에만 쓸 수 있다.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod engine;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{Emitter, Manager, State};

const SUPPORTED: &[&str] = &["txt", "csv", "xlsx", "docx", "hwpx", "hwp", "pdf"];
const MAX_FILE: u64 = 20 * 1024 * 1024;
const OLLAMA_PREFIXES: &[&str] = &["http://localhost:11434/", "http://127.0.0.1:11434/"];

#[derive(Default)]
struct Launch {
    // 사용자가 넘겨준 문서 경로 (읽기 허용 목록)
    allowed: Mutex<HashSet<PathBuf>>,
    // 아직 화면이 가져가지 않은 경로
    pending: Mutex<Vec<String>>,
}

fn supported(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| SUPPORTED.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn collect_paths(args: &[String]) -> Vec<PathBuf> {
    args.iter()
        .skip(1)
        .filter(|a| !a.starts_with("--"))
        .map(PathBuf::from)
        .filter(|p| p.is_file() && supported(p))
        .filter_map(|p| p.canonicalize().ok())
        .collect()
}

fn remember(launch: &Launch, paths: &[PathBuf]) -> Vec<String> {
    let mut allowed = launch.allowed.lock().unwrap();
    let mut out = Vec::new();
    for p in paths {
        allowed.insert(p.clone());
        out.push(p.to_string_lossy().to_string());
    }
    out
}

/// 화면이 시작할 때 넘겨받은 문서 경로를 가져간다 (한 번만)
#[tauri::command]
fn take_launch_files(launch: State<Launch>) -> Vec<String> {
    std::mem::take(&mut *launch.pending.lock().unwrap())
}

/// 넘겨받은 문서만 읽는다. 내용은 JSON이 아닌 원시 바이트로 돌려준다.
#[tauri::command]
fn read_launch_file(path: String, launch: State<Launch>) -> Result<Response, String> {
    let p = PathBuf::from(&path).canonicalize().map_err(|_| "파일을 찾을 수 없습니다.".to_string())?;
    if !launch.allowed.lock().unwrap().contains(&p) {
        return Err("넘겨받지 않은 파일은 읽을 수 없습니다.".into());
    }
    let meta = std::fs::metadata(&p).map_err(|_| "파일을 읽을 수 없습니다.".to_string())?;
    if meta.len() > MAX_FILE {
        return Err("파일이 20MB를 넘습니다.".into());
    }
    let bytes = std::fs::read(&p).map_err(|_| "파일을 읽을 수 없습니다.".to_string())?;
    Ok(Response::new(bytes))
}

fn header(request: &Request, name: &str) -> Result<String, String> {
    let raw = request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("{name} 헤더가 없습니다."))?;
    Ok(percent_encoding::percent_decode_str(raw).decode_utf8_lossy().to_string())
}

/// 결과를 원본과 같은 폴더에 저장한다. 원본은 덮어쓰지 않고, 같은 이름이 있으면 (2), (3)…을 붙인다.
#[tauri::command]
fn save_beside(request: Request, launch: State<Launch>) -> Result<String, String> {
    let original = PathBuf::from(header(&request, "x-original")?)
        .canonicalize()
        .map_err(|_| "원본 파일을 찾을 수 없습니다.".to_string())?;
    if !launch.allowed.lock().unwrap().contains(&original) {
        return Err("넘겨받은 원본의 폴더에만 저장할 수 있습니다.".into());
    }
    let name = header(&request, "x-name")?;
    let name_path = Path::new(&name);
    // 폴더 이동(../ 등)을 막는다: 파일 이름만 쓴다
    let file_name = name_path.file_name().ok_or("올바르지 않은 파일 이름입니다.")?;
    if file_name != name_path.as_os_str() {
        return Err("올바르지 않은 파일 이름입니다.".into());
    }
    let dir = original.parent().ok_or("원본 폴더를 알 수 없습니다.")?;
    let bytes = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        _ => return Err("저장할 내용이 없습니다.".into()),
    };

    let stem = Path::new(file_name).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = Path::new(file_name).extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
    let mut target = dir.join(file_name);
    let mut n = 2;
    while target.exists() {
        target = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    if target == original {
        return Err("원본 파일에는 덮어쓸 수 없습니다.".into());
    }
    std::fs::write(&target, bytes).map_err(|_| "저장하지 못했습니다. 폴더 쓰기 권한을 확인하십시오.".to_string())?;
    Ok(target.to_string_lossy().to_string())
}

#[derive(Serialize)]
pub(crate) struct ProxyResponse {
    status: u16,
    body: String,
}

/// Ollama 중계 — localhost:11434 로 가는 요청만 보낸다
#[tauri::command]
async fn ollama_request(url: String, method: String, body: Option<String>, timeout_ms: Option<u64>) -> Result<ProxyResponse, String> {
    if !OLLAMA_PREFIXES.iter().any(|p| url.starts_with(p)) {
        return Err("로컬 AI 엔진 주소가 아닙니다.".into());
    }
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(300_000).min(600_000));
    tauri::async_runtime::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new().timeout(timeout).build();
        let req = agent.request(&method, &url).set("Content-Type", "application/json");
        let result = match body {
            Some(b) => req.send_string(&b),
            None => req.call(),
        };
        match result {
            Ok(res) => {
                let status = res.status();
                Ok(ProxyResponse { status, body: res.into_string().unwrap_or_default() })
            }
            Err(ureq::Error::Status(status, res)) => Ok(ProxyResponse { status, body: res.into_string().unwrap_or_default() }),
            Err(_) => Err("offline".into()),
        }
    })
    .await
    .map_err(|_| "offline".to_string())?
}

// ---------- 파일 탐색기 오른쪽 클릭 메뉴 (관리자 권한 불필요: 현재 사용자 영역) ----------

fn context_menu(register: bool) -> i32 {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return 1,
    };
    let mut failed = 0;
    for ext in SUPPORTED {
        let key = format!("HKCU\\Software\\Classes\\SystemFileAssociations\\.{ext}\\shell\\safeDoc");
        let status = if register {
            let a = std::process::Command::new("reg")
                .args(["add", &key, "/ve", "/d", "safeDoc으로 개인정보 가리기", "/f"])
                .status();
            let b = std::process::Command::new("reg")
                .args(["add", &key, "/v", "Icon", "/d", &exe.to_string_lossy(), "/f"])
                .status();
            let c = std::process::Command::new("reg")
                .args(["add", &format!("{key}\\command"), "/ve", "/d", &format!("\"{}\" \"%1\"", exe.to_string_lossy()), "/f"])
                .status();
            a.and(b).and(c)
        } else {
            std::process::Command::new("reg").args(["delete", &key, "/f"]).status()
        };
        if !matches!(status, Ok(s) if s.success()) {
            failed += 1;
        }
    }
    if failed > 0 { 1 } else { 0 }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--register-context-menu") {
        std::process::exit(context_menu(true));
    }
    if args.iter().any(|a| a == "--unregister-context-menu") {
        std::process::exit(context_menu(false));
    }

    let launch = Launch::default();
    {
        let paths = collect_paths(&args);
        let names = remember(&launch, &paths);
        launch.pending.lock().unwrap().extend(names);
    }

    tauri::Builder::default()
        // 이미 창이 떠 있으면 새 창을 만들지 않고 그 창으로 문서를 넘긴다
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let paths = collect_paths(&argv);
            let launch = app.state::<Launch>();
            let names = remember(&launch, &paths);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
            if !names.is_empty() {
                let _ = app.emit("launch-files", names);
            }
        }))
        // 화면이 뜨기 전에 내장 엔진 배포본인지 알려 준다 (AI 엔진 기본값을 정하는 데 쓴다)
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("bundled-engine")
                .js_init_script(format!("window.__SAFEDOC_ENGINE__ = {};", engine::bundled()))
                .build(),
        )
        .manage(launch)
        .manage(engine::Engine::default())
        .invoke_handler(tauri::generate_handler![
            take_launch_files,
            read_launch_file,
            save_beside,
            ollama_request,
            engine::engine_status,
            engine::engine_chat,
            engine::engine_cancel
        ])
        .run(tauri::generate_context!())
        .expect("safeDoc 창을 열지 못했습니다");
}
