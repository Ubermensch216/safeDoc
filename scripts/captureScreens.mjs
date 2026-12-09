// README 화면 캡처(doc/images/*.png) 재촬영
//
// 사용법: 배포 서버를 띄운 뒤(예: deploy/serve.ps1 -Port 8091 -NoBrowser)
//   node scripts/captureScreens.mjs [http://localhost:8091]
//
// - 헤드리스 Edge(또는 Chrome)를 DevTools 프로토콜로 조종해 1440×900, 밝은 테마로 찍는다.
// - 결과가 매번 같도록 AI 엔진(Ollama) 응답을 페이지 안에서 고정된 모의 응답으로 대신한다.
//   그래서 'AI 발견' 항목은 실제 모델 결과가 아니라 화면 설명용 예시다(README에 명시).
// - 문서는 test/documents/의 가상 정보 시험 문서를 쓴다. 작업 사본이 DRM으로 암호화된 PC를 위해
//   저장소에 커밋된 원본을 임시 폴더로 꺼내 쓴다.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { unzipSync, zipSync, strToU8 } from 'fflate';

const BASE = process.argv[2] || 'http://localhost:8091';
const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'doc', 'images');
const PORT = 9333;
const W = 1440;
const H = 900;

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];

const log = (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`);
// 시험 DOCX는 프로그램으로 만들어 문서 속성이 없다. Word가 저장할 때 늘 남기는 작성자·회사 속성을
// 넣어 '문서 검사' 카드가 실제 문서에서처럼 보이게 한다 (값은 가상).
function withWordProperties(path) {
  const entries = unzipSync(readFileSync(path));
  entries['docProps/core.xml'] = strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:title>개인정보 실태점검 회의록</dc:title><dc:creator>김서연</dc:creator><cp:lastModifiedBy>최다은</cp:lastModifiedBy></cp:coreProperties>');
  entries['docProps/app.xml'] = strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Company>가상시청</Company></Properties>');
  writeFileSync(path, zipSync(entries));
  return path;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 커밋된 시험 문서를 임시 폴더로 꺼낸다 (DRM 사본 회피)
function extractDoc(dir, name) {
  const bytes = execFileSync('git', ['show', `HEAD:test/documents/${name}`], { cwd: ROOT, maxBuffer: 64 << 20 });
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

// 페이지보다 먼저 실행되는 모의 AI 엔진. aiHold가 켜져 있으면 두 번째 탐지 요청부터 붙잡아 둔다.
const MOCK_AI = `(() => {
  const FOUND = [
    ['알렉산더 킴', 'PERSON_NAME', '외국인 신청인 이름'],
    ['오세훈', 'PERSON_NAME', '상담 기록의 이름'],
    ['nguyen.nam[at]example[dot]com', 'EMAIL', '변형 표기 이메일'],
    ['j.carter(at)sample.org', 'EMAIL', '변형 표기 이메일'],
    ['minji dot kim (at) test.co.kr', 'EMAIL', '변형 표기 이메일'],
    ['park_jihoon[at]partner[dot]kr', 'EMAIL', '변형 표기 이메일'],
  ];
  window.__aiHold = false;
  window.__aiDetectCalls = 0;
  window.confirm = () => true;
  const realFetch = window.fetch.bind(window);
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
  const reply = (data) => json({ message: { content: JSON.stringify(data) }, done_reason: 'stop', prompt_eval_count: 1800, eval_count: 120 });
  window.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes(':11434')) return realFetch(url, init);
    if (u.endsWith('/api/version')) return json({ version: '0.12.0' });
    if (u.endsWith('/api/tags')) return json({ models: [{ name: 'gemma4:e2b' }] });
    const body = JSON.parse(init.body || '{}');
    const user = body.messages?.[body.messages.length - 1]?.content || '';
    if (body.format?.properties?.judgements) return reply({ judgements: [] });
    const call = ++window.__aiDetectCalls;
    await new Promise((r) => setTimeout(r, 400));
    while (window.__aiHold && call > 1) {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      await new Promise((r) => setTimeout(r, 100));
    }
    return reply({ items: FOUND.filter(([v]) => user.includes(v)).map(([value, type, reason]) => ({ value, type, reason })) });
  };
})();`;

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else ok(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    const t = Date.now();
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, reject) => this.pending.set(id, { resolve: ok, reject }))
      .finally(() => { if (process.env.CDP_DEBUG && Date.now() - t > 1000) log(`느린 명령 ${method} ${Date.now() - t}ms`); });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${expr.slice(0, 80)}… → ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  }
  async until(expr, timeout = 30000) {
    const t = Date.now();
    while (Date.now() - t < timeout) {
      if (await this.eval(expr)) return;
      await sleep(150);
    }
    throw new Error(`시간 초과: ${expr}`);
  }
  click(sel) {
    return this.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('없음: ${sel}'); el.click(); })()`);
  }
  key(k) {
    return this.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`);
  }
  async setFile(path) {
    const { root } = await this.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-input' });
    await this.send('DOM.setFileInputFiles', { nodeId, files: [path] });
  }
  // full: 화면 전체 높이로 찍는다(아래쪽 카드가 잘리는 화면용). 고정 하단 바는 맨 아래에 그대로 붙는다.
  async shot(name, { full = false } = {}) {
    await this.eval('document.activeElement?.blur?.(), document.fonts.ready.then(() => true)');
    await sleep(2600); // 전환·강조 애니메이션과 알림(토스트)이 가라앉을 때까지
    await this.eval(`document.getElementById('toast').style.visibility = 'hidden'`);
    let height = H;
    if (full) {
      // 이 해상도에서는 페이지가 아니라 안쪽 영역이 스크롤되므로, 넘치는 높이만큼 화면을 늘린다
      const overflow = () => this.eval(`(() => { const els = [...document.querySelectorAll('*')].filter((e) => e.offsetParent !== null && /(auto|scroll)/.test(getComputedStyle(e).overflowY)); return Math.max(0, document.documentElement.scrollHeight - innerHeight, ...els.map((e) => e.scrollHeight - e.clientHeight)); })()`);
      for (let i = 0; i < 3; i++) {
        const extra = await overflow();
        if (extra <= 0) break;
        height += extra;
        await this.send('Emulation.setDeviceMetricsOverride', { width: W, height, deviceScaleFactor: 1, mobile: false });
        await sleep(400);
      }
    }
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height, scale: 1 } });
    writeFileSync(join(OUT, name), Buffer.from(data, 'base64'));
    if (full) await this.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await this.eval(`document.getElementById('toast').style.visibility = ''`);
    console.log(`  ✓ ${name} (${W}×${height})`);
  }
}

async function main() {
  const exe = BROWSERS.find((p) => existsSync(p));
  if (!exe) throw new Error('Edge 또는 Chrome을 찾지 못했습니다.');
  const res = await fetch(BASE).catch(() => null);
  if (!res?.ok) throw new Error(`${BASE} 에 연결할 수 없습니다. 배포 서버를 먼저 실행하십시오.`);
  // 본문을 끝까지 읽는다. 읽지 않으면 요청을 하나씩 처리하는 serve.ps1이 이 응답을 쓰다가 멈춘다.
  await res.arrayBuffer();

  const tmp = mkdtempSync(join(tmpdir(), 'safedoc-shots-'));
  const txt = extractDoc(tmp, '01_민원상담_및_공지모음.txt');
  const docx = withWordProperties(extractDoc(tmp, '03_개인정보_실태점검_회의록.docx'));
  const browser = spawn(exe, [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(tmp, 'profile')}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--lang=ko-KR',
    `--window-size=${W},${H}`, 'about:blank',
  ], { stdio: 'ignore' });

  try {
    let target;
    for (let i = 0; i < 50 && !target; i++) {
      await sleep(200);
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json()).catch(() => []);
      target = list.find((t) => t.type === 'page');
    }
    if (!target) throw new Error('브라우저 디버깅 연결 실패');
    log('브라우저 연결');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
    const cdp = new Cdp(ws);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_AI });
    await cdp.send('Page.navigate', { url: BASE });
    log('페이지 여는 중');
    await cdp.until(`document.readyState === 'complete' && !!document.querySelector('#screen-main.active')`);
    await cdp.until(`/AI/.test(document.querySelector('#ai-status')?.textContent || 'AI')`, 5000).catch(() => {});
    await sleep(800);

    console.log('캡처 저장 위치:', OUT);
    // 1. 열기
    await cdp.shot('01_start.png');

    // 2. 검토 — AI 진행 중에도 판단 (두 번째 구간을 붙잡아 두고 촬영)
    await cdp.eval('window.__aiHold = true');
    await cdp.setFile(txt);
    await cdp.until(`document.querySelector('#screen-review.active') && window.__aiDetectCalls >= 2`);
    await sleep(600);
    await cdp.eval(`(() => { const row = [...document.querySelectorAll('#candidate-list > .cand')].find((r) => !r.hidden && r.classList.contains('state-pending')); row?.click(); })()`);
    for (let i = 0; i < 2; i++) { await cdp.key('i'); await sleep(150); }
    await cdp.shot('02_ai.png');

    // 3. 검토 — AI가 끝난 뒤, 몇 건 판단하고 AI 발견 후보를 선택
    await cdp.eval('window.__aiHold = false');
    await cdp.until(`!document.querySelector('#workflow-steps').classList.contains('ai-running')`, 60000);
    await sleep(1200);
    await cdp.click('#btn-triage-confirm');
    await sleep(300);
    await cdp.eval(`(() => { const row = [...document.querySelectorAll('#candidate-list > .cand')].find((r) => !r.hidden && r.classList.contains('state-pending')); row?.click(); })()`);
    for (let i = 0; i < 2; i++) { await cdp.key('i'); await sleep(120); }
    await cdp.eval(`(() => { const row = [...document.querySelectorAll('#candidate-list > .cand')].find((r) => !r.hidden && r.classList.contains('state-pending') && /AI/.test(r.textContent)); row?.click(); })()`);
    await cdp.shot('03_review.png');

    // 4~5. 저장 — 숨은 정보가 있는 DOCX로 처리 확인과 결과 화면
    await cdp.click('#btn-new-task');
    await cdp.until(`!!document.querySelector('#screen-main.active')`);
    await cdp.setFile(docx);
    await cdp.until(`!!document.querySelector('#screen-review.active')`);
    await cdp.until(`!document.querySelector('#workflow-steps').classList.contains('ai-running')`, 60000);
    await sleep(800);
    await cdp.click('#filter-actions [data-bulk="process"]');
    await sleep(300);
    await cdp.click('#btn-to-confirm');
    await cdp.until(`!!document.querySelector('#screen-confirm.active')`);
    await cdp.shot('04_confirm.png', { full: true });
    // 잔여 위치가 있으면 후보로 추가해 처리한 뒤 다시 확인 화면으로 (결과 화면에 잔여 경고가 남지 않게)
    if (await cdp.eval(`!document.querySelector('#confirm-residue').hidden`)) {
      await cdp.click('#btn-residue-add');
      await cdp.until(`!!document.querySelector('#screen-review.active')`);
      await sleep(300);
      await cdp.click('#filter-actions [data-bulk="process"]');
      await sleep(300);
      await cdp.click('#btn-to-confirm');
      await cdp.until(`!!document.querySelector('#screen-confirm.active')`);
    }
    await cdp.click('#final-confirm');
    await cdp.click('#btn-execute');
    await cdp.until(`!!document.querySelector('#screen-result.active')`);
    await cdp.eval('window.scrollTo(0, 0)');
    await cdp.shot('05_result.png');

    // 6. 관리 — 허용·거부 목록
    await cdp.click('#tabbtn-manage');
    await cdp.click('[data-settings="lists"]');
    await cdp.eval(`(() => {
      document.querySelector('#allow-list').value = '02-2100-3847\\ninfo@example.go.kr';
      document.querySelector('#deny-list').value = '프로젝트 백두\\nA-77';
    })()`);
    await cdp.shot('06_manage.png');

    // 7. 설정 팝업
    await cdp.click('#tabbtn-deidentify');
    await cdp.click('#btn-settings');
    await cdp.until(`!document.querySelector('#settings-popover').hidden`);
    await cdp.shot('07_settings.png');

    ws.close();
  } finally {
    browser.kill();
    await sleep(500);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 브라우저가 늦게 닫히면 남을 수 있다 */ }
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
