// 데스크톱 셸(desktop/, Tauri) 연결 — 셸 안에서 실행될 때만 쓰인다. 웹 배포에는 영향이 없다.
//
// 셸이 노출하는 명령만 부른다(desktop/src/main.rs):
//   take_launch_files  탐색기에서 넘겨받은 문서 경로
//   read_launch_file   넘겨받은 문서의 바이트 (넘겨받지 않은 파일은 거부)
//   save_beside        결과를 원본 폴더에 저장 (원본 덮어쓰기 금지)
//   ollama_request     localhost:11434 로만 중계
//   engine_status      동봉한 AI 엔진의 상태 (아직 안 떠 있으면 띄운다)
//   engine_chat        동봉한 AI 엔진에 질의
//   engine_cancel      진행 중인 질의 중단

const internals = () => (typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : undefined);

export function isDesktop() {
  return Boolean(internals()?.invoke);
}

/** 엔진과 모델을 동봉한 배포본인지 (셸이 화면보다 먼저 값을 넣어 준다) */
export function hasEmbeddedEngine() {
  return isDesktop() && window.__SAFEDOC_ENGINE__ === true;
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

// 셸에 보낸 요청을 fetch처럼 다룬다. 응답은 Response로, 중단 신호가 오면 기다리지 않고 그 사유(사용자 취소·시간 초과)로 바로 끝낸다.
async function shellRequest(cmd, args, signal, onAbort) {
  signal?.throwIfAborted();
  const call = invoke(cmd, args).catch(() => { throw new TypeError('Failed to fetch'); });
  const aborted = new Promise((_, reject) => {
    signal?.addEventListener('abort', () => {
      onAbort?.();
      reject(signal.reason);
    }, { once: true });
  });
  const res = await Promise.race([call, aborted]);
  return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json' } });
}

/** fetch 대용: 셸이 Ollama로 중계한다. 중단해도 셸의 요청은 시간 제한으로 끝난다. */
export function desktopFetch(url, init = {}) {
  return shellRequest('ollama_request', {
    url: String(url),
    method: init.method || 'GET',
    body: typeof init.body === 'string' ? init.body : null,
    timeoutMs: 300000,
  }, init.signal);
}

/** 동봉한 엔진의 상태: { state: 'loading'|'ready'|'failed', model, build, message } */
export function engineStatus() {
  return invoke('engine_status');
}

/** 동봉한 엔진에 질의한다. 중단하면 엔진의 생성도 멈춘다(다음 문서가 기다리지 않게). */
export function engineChat(body, signal) {
  return shellRequest('engine_chat', { body }, signal, () => { invoke('engine_cancel').catch(() => {}); });
}

/** AI 요청용 fetch — 셸 안에서는 중계, 그 밖에서는 브라우저 fetch */
export function aiFetch(url, init) {
  return isDesktop() ? desktopFetch(url, init) : fetch(url, init);
}
