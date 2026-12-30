// 설치 파일이 쓰는 모델 준비 도구. 설치되지 않으며, 설치 중에만 임시 폴더에서 실행된다.
//
//   model-setup --spec <models.json> --source <설치 파일이 있는 폴더> --dest <models 폴더> [--owner <창 핸들>] [--quiet]
//   model-setup --fetch <주소> <저장할 파일>          (WebView2 부트스트래퍼)
//
// 종료 코드: 0 모두 준비됨 · 1 AI 모델이 준비되지 않음 · 2 속도 향상 파일만 없음
// 정해진 주소에 파일을 요청하는 것 말고는 아무것도 보내지 않는다.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod http;
mod prepare;
#[cfg(not(test))]
mod window;

use std::path::PathBuf;

use prepare::{Model, MAX_STALLED_TRIES, RETRY_UNIT};

const READY: i32 = 0;
const NO_MODEL: i32 = 1;
const NO_BOOSTER: i32 = 2;

fn value(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

fn fetch(url: &str, path: &str) -> Result<(), String> {
    let mut response = http::get(url, 0)?;
    if response.status != 200 {
        return Err(format!("서버 응답 {}", response.status));
    }
    let mut body = Vec::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        match response.read(&mut buffer)? {
            0 => break,
            n => body.extend_from_slice(&buffer[..n]),
        }
    }
    if response.content_length.is_some_and(|n| n != body.len() as u64) {
        return Err("연결이 중간에 끊김".into());
    }
    std::fs::write(path, body).map_err(|e| e.to_string())
}

fn run(args: &[String]) -> Result<i32, String> {
    if let Some(at) = args.iter().position(|a| a == "--fetch") {
        let (url, path) = (args.get(at + 1).ok_or("주소가 없습니다")?, args.get(at + 2).ok_or("저장할 곳이 없습니다")?);
        let mut result = fetch(url, path);
        for nth in 0..MAX_STALLED_TRIES - 1 {
            if result.is_ok() {
                break;
            }
            std::thread::sleep(RETRY_UNIT * (1 << nth));
            result = fetch(url, path);
        }
        return result.map(|()| READY);
    }
    let path = |name: &str| value(args, name).map(PathBuf::from).ok_or(format!("{name} 이 없습니다"));
    let spec = std::fs::read_to_string(path("--spec")?).map_err(|e| e.to_string())?;
    let models: Vec<Model> = serde_json::from_str(&spec).map_err(|e| e.to_string())?;
    let (source, dest) = (path("--source")?, path("--dest")?);
    if args.iter().any(|a| a == "--quiet") {
        return Ok(quiet(&models, &source, &dest));
    }
    #[cfg(not(test))]
    return Ok(window::run(models, source, dest, value(args, "--owner").and_then(|v| v.parse().ok()).unwrap_or(0)));
    #[cfg(test)]
    unreachable!("시험에서는 창을 띄우지 않는다")
}

fn quiet(models: &[Model], source: &std::path::Path, dest: &std::path::Path) -> i32 {
    let shared = std::sync::Mutex::new(prepare::new_progress());
    for model in models {
        if let Err(e) = prepare::prepare(model, source, dest, &shared) {
            eprintln!("{e}");
            return if model.required { NO_MODEL } else { NO_BOOSTER };
        }
    }
    READY
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = run(&args).unwrap_or_else(|e| {
        eprintln!("{e}");
        NO_MODEL
    });
    std::process::exit(code);
}
