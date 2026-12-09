// safeDoc 서비스 워커 — 내부망 웹 배포에서 설치·오프라인 실행을 위해 '프로그램 파일'만 보관한다.
//
// 보관 대상은 같은 출처의 프로그램 자원(index.html, 아이콘, 글자 인식 엔진)뿐이다.
// 사용자가 올린 문서와 결과물은 네트워크를 거치지 않으므로 여기에 들어올 수 없다.
// 다른 출처(Ollama 등) 요청은 건드리지 않는다.

const CACHE = 'safedoc-v3';
const CORE = ['./', 'index.html', 'manifest.webmanifest', 'icons/safedoc-192.png', 'icons/safedoc-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  // 화면(index.html)은 새 버전을 먼저 받고, 안 되면 보관본을 쓴다
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('index.html', copy));
          return res;
        })
        .catch(() => caches.match('index.html')),
    );
    return;
  }

  // 아이콘·글자 인식 엔진 등 정적 자원은 보관본 우선
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok && (url.pathname.includes('/ocr/') || url.pathname.includes('/pdfjs/') || url.pathname.includes('/icons/'))) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    })),
  );
});
