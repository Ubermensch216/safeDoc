// 데스크톱 셸(desktop/, Tauri) 연결 — 셸 안에서 실행될 때만 쓰인다. 웹 배포에는 영향이 없다.
//
// 셸이 노출하는 명령만 부른다(desktop/src/main.rs):
//   take_launch_files  탐색기에서 넘겨받은 문서 경로
//   read_launch_file   넘겨받은 문서의 바이트 (넘겨받지 않은 파일은 거부)
//   save_beside        결과를 원본 폴더에 저장 (원본 덮어쓰기 금지)
//   ollama_request     localhost:11434 로만 중계

const internals = () => (typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : undefined);

export function isDesktop() {
  return Boolean(internals()?.invoke);
}

function invoke(cmd, args, options) {
  return internals().invoke(cmd, args, options);
}

const pathOf = new WeakMap(); // File → 원본 경로

export function desktopPathOf(file) {
  return pathOf.get(file) || null;
}

async function filesFromPaths(paths) {
  const files = [];
  for (const path of paths) {
    const bytes = await invoke('read_launch_file', { path });
    const name = path.split(/[\\/]/).pop();
    const file = new File([bytes], name);
    pathOf.set(file, path);
    files.push(file);
  }
  return files;
}

/** 시작할 때 넘겨받은 문서와, 이미 떠 있는 창으로 나중에 넘어온 문서를 받는다 */
export async function onDesktopLaunchFiles(callback) {
  const first = await invoke('take_launch_files');
  if (first?.length) callback(await filesFromPaths(first));
  window.__TAURI__?.event?.listen?.('launch-files', async (event) => {
    if (event.payload?.length) callback(await filesFromPaths(event.payload));
  });
}

/** 원본과 같은 폴더에 저장하고 저장한 경로를 돌려준다 */
export async function saveBeside(originalPath, fileName, blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return invoke('save_beside', bytes, {
    headers: { 'x-original': encodeURIComponent(originalPath), 'x-name': encodeURIComponent(fileName) },
  });
}

/**
 * fetch 대용: 셸이 Ollama로 중계한다. 응답은 fetch의 Response처럼 쓸 수 있다.
 * 중단 신호가 오면 기다리지 않고 바로 중단 오류를 낸다(셸의 요청은 시간 제한으로 끝난다).
 */
export async function desktopFetch(url, init = {}) {
  const signal = init.signal;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const call = invoke('ollama_request', {
    url: String(url),
    method: init.method || 'GET',
    body: typeof init.body === 'string' ? init.body : null,
    timeoutMs: 300000,
  }).catch(() => { throw new TypeError('Failed to fetch'); });
  const aborted = new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
  const res = await Promise.race([call, aborted]);
  return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json' } });
}

/** AI 요청용 fetch — 셸 안에서는 중계, 그 밖에서는 브라우저 fetch */
export function aiFetch(url, init) {
  return isDesktop() ? desktopFetch(url, init) : fetch(url, init);
}
