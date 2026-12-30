use super::*;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq)]
enum Server {
    Normal,
    /// 앞의 몇 번은 절반만 보내고 끊는다
    Cuts(usize),
    /// 이어받기를 무시하고 처음부터 보낸다
    NoRange,
    /// 크기는 같지만 내용이 다르다
    Corrupt,
    /// 인터넷 이용 동의 화면처럼 엉뚱한 200 응답
    Portal,
}

struct Fixture {
    root: PathBuf,
    model: Model,
    body: Vec<u8>,
    requests: Arc<AtomicUsize>,
}

fn sha(bytes: &[u8]) -> String {
    let mut h = Sha256::new().unwrap();
    h.update(bytes);
    h.hex()
}

fn fixture(name: &str, server: Server) -> Fixture {
    let root = std::env::temp_dir().join(format!("safedoc 모델 {name} {}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join("받은 파일/models")).unwrap();
    let body: Vec<u8> = (0..3_000_000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let requests = Arc::new(AtomicUsize::new(0));
    let (served, count) = (body.clone(), requests.clone());
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let nth = count.fetch_add(1, Ordering::SeqCst);
            serve(stream, &served, server, nth);
        }
    });
    let model = Model {
        name: "a.gguf".into(),
        label: "AI 모델".into(),
        size: body.len() as u64,
        sha256: sha(&body),
        url: format!("http://127.0.0.1:{port}/a"),
        required: true,
    };
    Fixture { root, model, body, requests }
}

fn serve(mut stream: std::net::TcpStream, body: &[u8], server: Server, nth: usize) {
    let mut from = 0;
    for line in BufReader::new(stream.try_clone().unwrap()).lines().map_while(Result::ok).take_while(|l| !l.is_empty()) {
        if let Some(v) = line.strip_prefix("Range: bytes=") {
            from = v.trim_end_matches('-').parse().unwrap();
        }
    }
    if server == Server::Portal {
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nlogin");
        return;
    }
    let mut data = body.to_vec();
    if server == Server::Corrupt {
        data[10] ^= 1;
    }
    let total = data.len();
    if server == Server::NoRange {
        from = 0;
    }
    let head = if from > 0 {
        format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {from}-{}/{total}\r\n", total - 1)
    } else {
        "HTTP/1.1 200 OK\r\n".into()
    };
    let end = if matches!(server, Server::Cuts(n) if nth < n) { from + (total - from) / 2 } else { total };
    let _ = stream.write_all(format!("{head}Content-Length: {}\r\nConnection: close\r\n\r\n", total - from).as_bytes());
    let _ = stream.write_all(&data[from..end]);
}

impl Fixture {
    fn source(&self) -> PathBuf {
        self.root.join("받은 파일")
    }
    fn dest(&self) -> PathBuf {
        self.root.join("설치 폴더/models")
    }
    fn run(&self) -> (Result<(), String>, String) {
        let shared = Mutex::new(new_progress());
        let result = prepare(&self.model, &self.source(), &self.dest(), &shared);
        let note = shared.lock().unwrap().note.clone();
        (result, note)
    }
    fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }
    fn assert_installed(&self) {
        assert!(fs::read(self.dest().join("a.gguf")).unwrap() == self.body);
        assert!(!self.dest().join("a.gguf.part").exists());
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn 옆에_있는_모델을_복사하고_내려받지_않는다() {
    for (case, place) in [("옆", "a.gguf"), ("models", "models/a.gguf"), ("이름 바뀜", "sha256-abc (1)")] {
        let f = fixture(case, Server::Normal);
        fs::write(f.source().join(place), &f.body).unwrap();
        assert!(f.run().0.is_ok());
        f.assert_installed();
        assert_eq!(f.requests(), 0);
        assert!(fs::read(f.source().join(place)).unwrap() == f.body, "원본은 그대로 둔다");
    }
}

#[test]
fn 옆의_모델이_깨졌으면_이유를_알리고_내려받는다() {
    let f = fixture("깨짐", Server::Normal);
    let mut broken = f.body.clone();
    broken[5] ^= 1;
    fs::write(f.source().join("a.gguf"), &broken).unwrap();
    let (result, note) = f.run();
    assert!(result.is_ok() && note.contains("원본과 달라"));
    f.assert_installed();

    let f = fixture("받다 만 파일", Server::Normal);
    fs::write(f.source().join("a.gguf"), &f.body[..100]).unwrap();
    let (result, note) = f.run();
    assert!(result.is_ok() && note.contains("원본과 달라"));
    f.assert_installed();
}

#[test]
fn 이미_설치된_모델은_그대로_쓰고_손상되면_다시_받는다() {
    let f = fixture("재설치", Server::Normal);
    assert!(f.run().0.is_ok() && f.run().0.is_ok());
    assert_eq!(f.requests(), 1);
    let mut broken = f.body.clone();
    broken[5] ^= 1;
    fs::write(f.dest().join("a.gguf"), broken).unwrap();
    let (result, note) = f.run();
    assert!(result.is_ok() && note.contains("손상"));
    f.assert_installed();
}

#[test]
fn 끊기면_받은_데서부터_이어받는다() {
    let f = fixture("끊김", Server::Cuts(2));
    assert!(f.run().0.is_ok());
    f.assert_installed();
    assert_eq!(f.requests(), 3);
}

#[test]
fn 이어받기를_모르는_서버에서는_처음부터_받는다() {
    let f = fixture("범위 없음", Server::NoRange);
    fs::create_dir_all(f.dest()).unwrap();
    fs::write(f.dest().join("a.gguf.part"), &f.body[..1000]).unwrap();
    assert!(f.run().0.is_ok());
    f.assert_installed();
}

#[test]
fn 이어받은_조각이_어긋나면_처음부터_다시_받는다() {
    let f = fixture("어긋난 조각", Server::Normal);
    fs::create_dir_all(f.dest()).unwrap();
    fs::write(f.dest().join("a.gguf.part"), vec![0u8; 1000]).unwrap();
    assert!(f.run().0.is_ok());
    f.assert_installed();
    assert_eq!(f.requests(), 2);
}

#[test]
fn 내용이_다른_파일은_정식_이름을_얻지_못한다() {
    let f = fixture("변조", Server::Corrupt);
    assert!(f.run().0.unwrap_err().contains("원본과 다릅니다"));
    assert_eq!(fs::read_dir(f.dest()).unwrap().count(), 0);
}

#[test]
fn 엉뚱한_응답과_끊긴_인터넷은_알리고_받은_조각은_남긴다() {
    for (case, server) in [("동의 화면", Server::Portal), ("오프라인", Server::Normal)] {
        let mut f = fixture(case, server);
        if server == Server::Normal {
            f.model.url = "http://127.0.0.1:1/a".into();
        }
        fs::create_dir_all(f.dest()).unwrap();
        fs::write(f.dest().join("a.gguf.part"), &f.body[..1000]).unwrap();
        assert!(f.run().0.unwrap_err().contains("인터넷 연결을 확인"));
        assert_eq!(length(&f.dest().join("a.gguf.part")), 1000);
    }
}

#[test]
fn 공간이_모자라면_받기_전에_알린다() {
    let mut f = fixture("공간", Server::Normal);
    f.model.size = 1 << 60;
    assert!(f.run().0.unwrap_err().contains("공간이 부족"));
    assert_eq!(f.requests(), 0);
}

#[test]
fn 배포용_모델_목록을_읽을_수_있다() {
    let models: Vec<Model> = serde_json::from_str(include_str!("../../../models.json")).unwrap();
    assert!(models[0].required && !models[1].required && models[1].name.starts_with("mtp-"));
    assert!(models.iter().all(|m| m.sha256.len() == 64 && m.url.starts_with("https://")));
}
