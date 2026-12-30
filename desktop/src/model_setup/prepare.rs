// 모델 파일 하나를 정해진 자리에 준비한다: 설치된 파일 → 설치 파일 옆의 파일 → 인터넷 순서.
//
// 크기와 SHA-256이 모두 맞는 파일만 정식 이름을 얻는다. 그 전에는 '<이름>.part'로 둔다.
// 받다 만 .part는 남겨 두고 다음 실행에서 이어받는다. 설치 파일 옆의 원본은 읽기만 한다.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use windows_sys::Win32::Security::Cryptography::{
    BCryptCreateHash, BCryptDestroyHash, BCryptFinishHash, BCryptHashData, BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALG_HANDLE,
};
use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

use crate::http;

const CHUNK: usize = 1024 * 1024;
const SPACE_MARGIN: u64 = 100 * 1024 * 1024;
/// 한 바이트도 더 받지 못한 채 이만큼 거듭 실패하면 이용자에게 알린다
pub const MAX_STALLED_TRIES: u32 = 5;
pub const RETRY_UNIT: Duration = Duration::from_millis(if cfg!(test) { 1 } else { 1000 });

#[derive(Clone, Deserialize)]
pub struct Model {
    pub name: String,
    pub label: String,
    pub size: u64,
    pub sha256: String,
    pub url: String,
    pub required: bool,
}

/// 화면에 보여 줄 진행 상태
#[cfg_attr(test, allow(dead_code))]
pub struct Progress {
    pub phase: String,
    pub done: u64,
    pub total: u64,
    /// 이 단계를 시작한 시각과 그때의 위치 (속도 계산용)
    pub since: (Instant, u64),
    pub downloading: bool,
    /// 이용자가 알아야 할 일 (옆에 둔 파일을 쓰지 못한 이유)
    pub note: String,
}

pub type Shared = Mutex<Progress>;

pub fn new_progress() -> Progress {
    Progress { phase: String::new(), done: 0, total: 0, since: (Instant::now(), 0), downloading: false, note: String::new() }
}

fn begin(shared: &Shared, phase: String, done: u64, total: u64, downloading: bool) {
    let mut p = shared.lock().unwrap();
    eprintln!("{phase}");
    *p = Progress { phase, done, total, since: (Instant::now(), done), downloading, note: std::mem::take(&mut p.note) };
}

fn advance(shared: &Shared, bytes: usize) {
    shared.lock().unwrap().done += bytes as u64;
}

fn note(shared: &Shared, text: String) {
    eprintln!("{text}");
    shared.lock().unwrap().note = text;
}

pub fn gigabytes(bytes: u64) -> String {
    let mb = bytes as f64 / (1024.0 * 1024.0);
    if mb >= 1000.0 { format!("{:.1}GB", mb / 1024.0) } else { format!("{mb:.0}MB") }
}

struct Sha256(BCRYPT_HASH_HANDLE);

impl Sha256 {
    fn new() -> io::Result<Self> {
        let mut handle = null_mut();
        // SAFETY: Windows 10부터 있는 의사 핸들을 쓰고, 해시 개체의 메모리는 CNG가 잡는다.
        if unsafe { BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &mut handle, null_mut(), 0, null(), 0, 0) } != 0 {
            return Err(io::Error::other("SHA-256을 쓸 수 없습니다."));
        }
        Ok(Self(handle))
    }

    fn update(&mut self, bytes: &[u8]) {
        // SAFETY: 살아 있는 핸들과 버퍼, 그 길이를 넘긴다. 결과는 마지막 값의 비교로 확인된다.
        unsafe { BCryptHashData(self.0, bytes.as_ptr(), bytes.len() as u32, 0) };
    }

    fn hex(self) -> String {
        let mut out = [0u8; 32];
        // SAFETY: SHA-256의 결과는 32바이트다.
        unsafe { BCryptFinishHash(self.0, out.as_mut_ptr(), 32, 0) };
        out.iter().map(|b| format!("{b:02x}")).collect()
    }
}

impl Drop for Sha256 {
    fn drop(&mut self) {
        // SAFETY: new가 만든 핸들을 한 번만 지운다.
        unsafe { BCryptDestroyHash(self.0) };
    }
}

/// 끝까지 읽으며 해시를 구한다. `copy_to`가 있으면 읽은 내용을 그대로 쓴다.
fn hash(path: &Path, mut copy_to: Option<&mut File>, shared: &Shared) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut sha = Sha256::new()?;
    let mut buffer = vec![0u8; CHUNK];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            return Ok(sha.hex());
        }
        sha.update(&buffer[..n]);
        if let Some(out) = copy_to.as_deref_mut() {
            out.write_all(&buffer[..n])?;
        }
        advance(shared, n);
    }
}

fn length(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn require_space(dir: &Path, bytes: u64) -> Result<(), String> {
    let path: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    // SAFETY: 널로 끝나는 경로와 유효한 출력 포인터를 넘긴다.
    if unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut free, null_mut(), null_mut()) } == 0 || free >= bytes + SPACE_MARGIN {
        return Ok(());
    }
    Err(format!(
        "설치할 디스크의 공간이 부족합니다. {}가 필요한데 {}가 남아 있습니다.\n필요 없는 파일을 지운 뒤 다시 시도하십시오.",
        gigabytes(bytes + SPACE_MARGIN), gigabytes(free)
    ))
}

fn disk_error(e: io::Error) -> String {
    format!("모델 파일을 저장하지 못했습니다. 디스크 공간과 폴더 권한을 확인하십시오. ({e})")
}

/// 백신이 방금 쓴 파일을 잡고 있을 수 있어 잠깐씩 기다리며 다시 해 본다
fn publish(part: &Path, target: &Path) -> Result<(), String> {
    for _ in 0..20 {
        if fs::rename(part, target).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    fs::rename(part, target).map_err(disk_error)
}

/// 설치 파일 옆에서 쓸 만한 파일을 찾는다. 이름이 바뀌었어도 크기가 같으면 후보로 본다.
/// 이름은 맞는데 크기가 다르면(받다 만 파일 등) 두 번째 값으로 알린다.
fn candidates(model: &Model, source: &Path, target: &Path) -> (Vec<PathBuf>, bool) {
    let mut found = Vec::new();
    let mut wrong_size = false;
    let installed = target.canonicalize().ok();
    for dir in [source.to_path_buf(), source.join("models")] {
        for path in fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_file()) {
            let named = path.file_name().is_some_and(|n| n.eq_ignore_ascii_case(&model.name));
            if installed.is_some() && path.canonicalize().ok() == installed {
                continue;
            }
            if length(&path) != model.size {
                wrong_size |= named;
            } else if named {
                found.insert(0, path);
            } else {
                found.push(path);
            }
        }
    }
    (found, wrong_size)
}

fn copy_from(path: &Path, model: &Model, part: &Path, shared: &Shared) -> Result<bool, String> {
    begin(shared, format!("설치 파일과 함께 있는 {}을 복사하고 있습니다", model.label), 0, model.size, false);
    let mut out = File::create(part).map_err(disk_error)?;
    let result = hash(path, Some(&mut out), shared);
    drop(out);
    if matches!(&result, Ok(h) if *h == model.sha256) {
        return Ok(true);
    }
    let _ = fs::remove_file(part);
    Ok(false)
}

fn download(model: &Model, part: &Path, shared: &Shared) -> Result<(), String> {
    let mut stalled = 0;
    let mut reason = String::new();
    while stalled < MAX_STALLED_TRIES {
        if stalled > 0 {
            std::thread::sleep(RETRY_UNIT * (1 << (stalled - 1)));
        }
        let before = length(part);
        begin(shared, format!("{}을 인터넷에서 받고 있습니다", model.label), before, model.size, true);
        match receive(model, part, shared) {
            Ok(()) => return Ok(()),
            Err(Receive::Disk(e)) => return Err(disk_error(e)),
            Err(Receive::Network(e)) => reason = e,
        }
        eprintln!("받기가 끊김: {reason} ({} / {})", length(part), model.size);
        // 조금이라도 더 받았으면 처음부터 다시 센다
        stalled = if length(part) > before { 1 } else { stalled + 1 };
    }
    Err(format!("인터넷에서 {}을 받지 못했습니다. 인터넷 연결을 확인하십시오. ({reason})", model.label))
}

enum Receive {
    Network(String),
    Disk(io::Error),
}

/// .part의 끝에서 이어받는다. 서버가 말한 전체 크기가 다르면 한 바이트도 쓰지 않는다.
fn receive(model: &Model, part: &Path, shared: &Shared) -> Result<(), Receive> {
    let have = length(part);
    if have == model.size {
        return Ok(());
    }
    let mut response = http::get(&model.url, have).map_err(Receive::Network)?;
    let resumed = response.status == 206 && response.content_range == format!("bytes {have}-{}/{}", model.size - 1, model.size);
    // 이어받기를 모르는 서버는 200으로 처음부터 준다
    let whole = response.status == 200 && response.content_length == Some(model.size);
    if !resumed && !whole {
        return Err(Receive::Network(format!("서버 응답 {}", response.status)));
    }
    let mut out = OpenOptions::new().create(true).write(true).truncate(whole).open(part).map_err(Receive::Disk)?;
    out.seek(SeekFrom::End(0)).map_err(Receive::Disk)?;
    if whole {
        let mut p = shared.lock().unwrap();
        (p.done, p.since) = (0, (Instant::now(), 0));
    }
    let mut left = model.size - if whole { 0 } else { have };
    let mut buffer = vec![0u8; CHUNK];
    while left > 0 {
        let n = response.read(&mut buffer).map_err(Receive::Network)?;
        if n == 0 || n as u64 > left {
            return Err(Receive::Network("연결이 중간에 끊김".into()));
        }
        out.write_all(&buffer[..n]).map_err(Receive::Disk)?;
        left -= n as u64;
        advance(shared, n);
    }
    Ok(())
}

pub fn prepare(model: &Model, source: &Path, dest: &Path, shared: &Shared) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(disk_error)?;
    let target = dest.join(&model.name);
    let part = dest.join(format!("{}.part", model.name));

    if target.is_file() {
        begin(shared, format!("이미 설치된 {}을 확인하고 있습니다", model.label), 0, model.size, false);
        if length(&target) == model.size && hash(&target, None, shared).is_ok_and(|h| h == model.sha256) {
            return Ok(());
        }
        note(shared, format!("설치되어 있던 {}이 손상되어 다시 준비합니다.", model.label));
        fs::remove_file(&target).map_err(disk_error)?;
    }

    let (found, mut unusable) = candidates(model, source, &target);
    for path in found {
        // 받다 만 .part는 복사하면서 덮어쓰므로 그만큼은 이미 확보된 공간이다
        require_space(dest, model.size.saturating_sub(length(&part)))?;
        if copy_from(&path, model, &part, shared)? {
            return publish(&part, &target);
        }
        unusable = true;
    }
    if unusable {
        note(shared, format!("설치 파일과 함께 있던 {}은 원본과 달라 쓰지 않았습니다. 인터넷에서 새로 받습니다.", model.label));
    }

    // 이어받은 조각이 어긋났을 때만 한 번 처음부터 다시 받는다
    for _ in 0..2 {
        if length(&part) > model.size {
            fs::remove_file(&part).map_err(disk_error)?;
        }
        require_space(dest, model.size - length(&part))?;
        download(model, &part, shared)?;
        begin(shared, format!("받은 {}을 확인하고 있습니다", model.label), 0, model.size, false);
        if hash(&part, None, shared).map_err(disk_error)? == model.sha256 {
            return publish(&part, &target);
        }
        fs::remove_file(&part).map_err(disk_error)?;
        eprintln!("받은 파일의 해시가 다름");
    }
    Err(format!("받은 {}이 원본과 다릅니다. 잠시 뒤 다시 시도하십시오.", model.label))
}

#[cfg(test)]
mod tests;
