// WinHTTP로 파일 한 개를 받는다. 새 의존성 없이 Windows의 프록시·인증서 저장소를 그대로 쓴다.

use std::ffi::c_void;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::Networking::WinHttp::*;

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

struct Handle(*mut c_void);

impl Handle {
    fn new(raw: *mut c_void) -> Result<Self, String> {
        if raw.is_null() { Err(last_error()) } else { Ok(Self(raw)) }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: WinHTTP가 돌려준 핸들을 한 번만 닫는다.
        unsafe { WinHttpCloseHandle(self.0) };
    }
}

fn last_error() -> String {
    // SAFETY: 인자가 없는 조회 함수다.
    format!("네트워크 오류 {}", unsafe { GetLastError() })
}

fn check(ok: i32) -> Result<(), String> {
    if ok == 0 { Err(last_error()) } else { Ok(()) }
}

/// 응답 본문을 차례로 읽는다. 핸들은 요청, 연결, 세션 순서로 닫혀야 한다(필드 선언 순서).
pub struct Response {
    pub status: u32,
    pub content_length: Option<u64>,
    pub content_range: String,
    request: Handle,
    _connection: Handle,
    _session: Handle,
}

/// `from`이 0보다 크면 그 자리부터 이어받는다. 리디렉션은 WinHTTP가 따라간다(https → http는 거부).
pub fn get(url: &str, from: u64) -> Result<Response, String> {
    let url = wide(url);
    // SAFETY: 모든 문자열은 널로 끝나고 호출이 끝날 때까지 살아 있다. 크기 인자는 실제 버퍼 크기다.
    unsafe {
        let mut parts: URL_COMPONENTS = std::mem::zeroed();
        parts.dwStructSize = std::mem::size_of::<URL_COMPONENTS>() as u32;
        parts.dwHostNameLength = u32::MAX;
        parts.dwUrlPathLength = u32::MAX;
        parts.dwExtraInfoLength = u32::MAX;
        check(WinHttpCrackUrl(url.as_ptr(), 0, 0, &mut parts))?;
        let host: Vec<u16> = std::slice::from_raw_parts(parts.lpszHostName, parts.dwHostNameLength as usize)
            .iter().copied().chain(Some(0)).collect();
        let secure = parts.nScheme == WINHTTP_INTERNET_SCHEME_HTTPS;

        let session = Handle::new(WinHttpOpen(
            wide("installer/1.0").as_ptr(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, null(), null(), 0,
        ))?;
        // 서버 주소 여러 개 중 하나가 응답하지 않는 일이 있다. 연결 대기를 짧게 두어야 다음 주소로 넘어간다.
        check(WinHttpSetTimeouts(session.0, 15_000, 5_000, 30_000, 30_000))?;
        let connection = Handle::new(WinHttpConnect(session.0, host.as_ptr(), parts.nPort, 0))?;
        let flags = if secure { WINHTTP_FLAG_SECURE } else { 0 };
        let request = Handle::new(WinHttpOpenRequest(
            connection.0, wide("GET").as_ptr(), parts.lpszUrlPath, null(), null(), null(), flags,
        ))?;
        if secure {
            check_revocation(&request);
        }
        if from > 0 {
            let range = wide(&format!("Range: bytes={from}-"));
            check(WinHttpAddRequestHeaders(request.0, range.as_ptr(), u32::MAX, WINHTTP_ADDREQ_FLAG_ADD))?;
        }
        check(WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0))?;
        check(WinHttpReceiveResponse(request.0, null_mut()))?;
        Ok(Response {
            status: header(&request, WINHTTP_QUERY_STATUS_CODE).parse().unwrap_or(0),
            content_length: header(&request, WINHTTP_QUERY_CONTENT_LENGTH).parse().ok(),
            content_range: header(&request, WINHTTP_QUERY_CONTENT_RANGE),
            request,
            _connection: connection,
            _session: session,
        })
    }
}

/// 해지된 인증서는 거부하되, 해지 서버에 닿지 않는 것만으로 실패하지는 않게 한다.
/// 인증서 체인·이름·기한 검증은 언제나 켜져 있다. 받은 파일은 SHA-256으로 다시 확인한다.
unsafe fn check_revocation(request: &Handle) {
    let (ignore_offline, enable) = (1i32, WINHTTP_ENABLE_SSL_REVOCATION);
    // Windows 10 2004보다 오래되면 앞의 설정이 없다. 그때는 해지 확인을 켜지 않는다(WinHTTP 기본값).
    if WinHttpSetOption(request.0, WINHTTP_OPTION_IGNORE_CERT_REVOCATION_OFFLINE, (&raw const ignore_offline).cast(), 4) != 0 {
        WinHttpSetOption(request.0, WINHTTP_OPTION_ENABLE_FEATURE, (&raw const enable).cast(), 4);
    }
}

unsafe fn header(request: &Handle, id: u32) -> String {
    let mut buffer = [0u16; 128];
    let mut bytes = std::mem::size_of_val(&buffer) as u32;
    if WinHttpQueryHeaders(request.0, id, null(), buffer.as_mut_ptr().cast(), &mut bytes, null_mut()) == 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..bytes as usize / 2])
}

impl Response {
    /// 0이면 끝이다
    pub fn read(&mut self, buffer: &mut [u8]) -> Result<usize, String> {
        let mut read = 0;
        // SAFETY: 버퍼와 그 길이를 그대로 넘긴다.
        check(unsafe { WinHttpReadData(self.request.0, buffer.as_mut_ptr().cast(), buffer.len() as u32, &mut read) })?;
        Ok(read as usize)
    }
}
