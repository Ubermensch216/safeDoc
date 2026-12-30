// 진행 창 — Windows 기본 작업 대화 상자에 진행 막대와 취소 버튼을 띄운다

use std::path::PathBuf;
use std::ptr::null_mut;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use windows_sys::core::HRESULT;
use windows_sys::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
use windows_sys::Win32::UI::Controls::*;
use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, SendMessageW, IDCANCEL, IDRETRY, MB_ICONWARNING, MB_RETRYCANCEL};

use crate::http::wide;
use crate::prepare::{gigabytes, new_progress, prepare, Model, Progress, Shared};
use crate::{NO_BOOSTER, NO_MODEL, READY};

const TITLE: &str = "safeDoc 설치 - AI 준비";
const BAR_MAX: u64 = 1000;
/// 이보다 짧게 잰 속도는 들쭉날쭉해서 보여 주지 않는다
const SPEED_AFTER: Duration = Duration::from_secs(3);

struct Job {
    shared: Arc<Shared>,
    result: Arc<Mutex<Option<Result<(), String>>>>,
    shown: String,
}

fn remaining(seconds: u64) -> String {
    match seconds {
        0..=59 => "1분 안에 끝납니다".into(),
        60..=3599 => format!("약 {}분 남음", seconds.div_ceil(60)),
        _ => format!("약 {}시간 {}분 남음", seconds / 3600, seconds % 3600 / 60),
    }
}

fn describe(p: &Progress) -> String {
    let mut lines = vec![
        p.phase.clone(),
        format!("{} 중 {} ({}%)", gigabytes(p.total), gigabytes(p.done), p.done * 100 / p.total.max(1)),
    ];
    let (start, from) = p.since;
    if p.downloading {
        let elapsed = start.elapsed();
        let speed = (p.done - from) as f64 / elapsed.as_secs_f64().max(0.001);
        lines.push(if elapsed < SPEED_AFTER || speed < 1.0 {
            "인터넷 연결을 확인하고 있습니다".into()
        } else {
            format!("초당 {:.1}MB · {}", speed / 1048576.0, remaining(((p.total - p.done) as f64 / speed) as u64))
        });
    }
    if !p.note.is_empty() {
        lines.push(format!("\n{}", p.note));
    }
    lines.join("\n")
}

unsafe extern "system" fn on_event(window: HWND, event: u32, _: WPARAM, _: LPARAM, data: isize) -> HRESULT {
    // SAFETY: data는 TaskDialogIndirect가 끝날 때까지 살아 있는 Job이고, 창과 같은 스레드에서만 불린다.
    let job = &mut *(data as *mut Job);
    if event == TDN_CREATED as u32 {
        SendMessageW(window, TDM_SET_PROGRESS_BAR_RANGE as u32, 0, (BAR_MAX << 16) as isize);
    } else if event == TDN_TIMER as u32 {
        if job.result.lock().unwrap().is_some() {
            SendMessageW(window, TDM_CLICK_BUTTON as u32, IDCANCEL as usize, 0);
            return 0;
        }
        let (text, position) = {
            let p = job.shared.lock().unwrap();
            (describe(&p), p.done * BAR_MAX / p.total.max(1))
        };
        SendMessageW(window, TDM_SET_PROGRESS_BAR_POS as u32, position as usize, 0);
        if text != job.shown {
            SendMessageW(window, TDM_SET_ELEMENT_TEXT as u32, TDE_CONTENT as usize, wide(&text).as_ptr() as isize);
            job.shown = text;
        }
    }
    0
}

/// 끝나면 결과를, 이용자가 그만두면 None을 돌려준다
fn show(model: &Model, source: &PathBuf, dest: &PathBuf, owner: isize) -> Option<Result<(), String>> {
    let shared: Arc<Shared> = Arc::new(Mutex::new(new_progress()));
    let result = Arc::new(Mutex::new(None));
    {
        let (model, source, dest) = (model.clone(), source.clone(), dest.clone());
        let (shared, result) = (shared.clone(), result.clone());
        std::thread::spawn(move || {
            let outcome = prepare(&model, &source, &dest, &shared);
            *result.lock().unwrap() = Some(outcome);
        });
    }
    // 금방 끝나는 일(확인·작은 파일)은 창을 깜빡이지 않는다
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(600) {
        if let Some(r) = result.lock().unwrap().take() {
            return Some(r);
        }
        std::thread::sleep(Duration::from_millis(30));
    }

    let mut job = Job { shared, result: result.clone(), shown: String::new() };
    let (title, heading, content) = (wide(TITLE), wide(&format!("{}을 준비하고 있습니다", model.label)), wide(&describe(&job.shared.lock().unwrap())));
    let footer = wide("그만두어도 설치는 끝나고, 규칙으로 찾는 기능은 쓸 수 있습니다. 나중에 설치 파일을 다시 실행하면 이어서 받습니다.");
    let label = wide("받지 않고 설치 마치기");
    let buttons = [TASKDIALOG_BUTTON { nButtonID: IDCANCEL, pszButtonText: label.as_ptr() }];
    // SAFETY: 구조체가 가리키는 문자열·버튼·Job은 대화 상자가 닫힐 때까지 이 함수에 살아 있다.
    unsafe {
        let mut config: TASKDIALOGCONFIG = std::mem::zeroed();
        config.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
        config.hwndParent = owner as HWND;
        config.dwFlags = TDF_SHOW_PROGRESS_BAR | TDF_CALLBACK_TIMER | TDF_POSITION_RELATIVE_TO_WINDOW | TDF_ALLOW_DIALOG_CANCELLATION;
        config.pszWindowTitle = title.as_ptr();
        config.pszMainInstruction = heading.as_ptr();
        config.pszContent = content.as_ptr();
        config.cButtons = 1;
        config.pButtons = buttons.as_ptr();
        config.pszFooter = footer.as_ptr();
        config.pfCallback = Some(on_event);
        config.lpCallbackData = (&raw mut job) as isize;
        config.cxWidth = 260;
        TaskDialogIndirect(&config, null_mut(), null_mut(), null_mut());
    }
    let finished = result.lock().unwrap().take();
    finished
}

fn retry(message: &str, owner: isize) -> bool {
    let text = wide(&format!(
        "{message}\n\n[다시 시도]를 누르면 이어서 준비합니다.\n[취소]를 누르면 AI 없이 설치를 마칩니다. 나중에 설치 파일을 다시 실행하면 이어서 받습니다."
    ));
    // SAFETY: 널로 끝나는 문자열과 창 핸들(없으면 0)을 넘긴다.
    unsafe { MessageBoxW(owner as HWND, text.as_ptr(), wide(TITLE).as_ptr(), MB_RETRYCANCEL | MB_ICONWARNING) == IDRETRY }
}

pub fn run(models: Vec<Model>, source: PathBuf, dest: PathBuf, owner: isize) -> i32 {
    // 받는 동안 PC가 잠자기로 들어가지 않게 한다. 프로세스가 끝나면 저절로 풀린다.
    // SAFETY: 플래그만 넘기는 호출이다.
    unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
    for model in &models {
        let missing = if model.required { NO_MODEL } else { NO_BOOSTER };
        loop {
            match show(model, &source, &dest, owner) {
                Some(Ok(())) => break,
                None => return missing,
                // 속도용 파일은 묻지 않고 넘어간다
                Some(Err(e)) if !model.required => {
                    eprintln!("{e}");
                    return missing;
                }
                Some(Err(e)) => {
                    if !retry(&e, owner) {
                        return missing;
                    }
                }
            }
        }
    }
    READY
}
