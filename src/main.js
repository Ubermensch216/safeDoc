// 앱 진입점 — 화면 전환·세션 오케스트레이션 (개인정보 원문은 콘솔·저장소에 기록하지 않는다)

import './style.css';
import brandLogoUrl from './assets/safedoc-logo.png';
import { PROGRAM_NAME } from './version.js';
import { PII_TYPES, ACTION_LABELS } from './detect/types.js';
import { WorkSession } from './core/session.js';
import { REVIEW_STATES, ensureReviewStates, reviewCounts } from './core/reviewState.js';
import { validateAndRead, downloadBlob, resultFileName, saveBlob } from './core/fileManager.js';
import { parseDocument, analyze, buildResult } from './core/analyzer.js';
import { applyToText } from './core/deidentify.js';
import { buildMappingTable, mappingTableToBlob } from './core/mappingTable.js';
import { buildSummary, summaryToBlob } from './core/summary.js';
import { findUncoveredOccurrences, countBodyResidue } from './core/residue.js';
import { applyAllowList, denyListCandidates, resetDenySeq } from './core/orgLists.js';
import { PRESETS, DEFAULT_PRESET, LEGAL_BASES, presetPolicies } from './core/presets.js';
import { buildReportHwpx, buildReportPrintHtml, HIDDEN_STATUS_LABELS } from './core/reportDoc.js';
import { AppError } from './core/errors.js';
import { ocrSupported, recognizePage } from './parsers/ocr.js';
import { isDesktop, desktopPathOf, onDesktopLaunchFiles, saveBeside } from './platform/desktop.js';
import { $, $$, toast, showError, showScreen, escapeHtml } from './ui/dom.js';
import { buildPreviewHtml } from './ui/highlight.js';
import { renderAfterHtml, renderSummaryHtml, renderSummaryDetailHtml, renderDocMeta } from './ui/render.js';
import { loadStoredPolicies, loadStoredPreset, saveStoredPreset } from './ui/storage.js';
import { describeIncomplete, describeUncovered } from './ai/aiDetect.js';
import { linkScroll } from './ui/syncScroll.js';
import { AiController } from './ui/aiController.js';
import { ReviewController } from './ui/reviewController.js';
import { bindRestoreEvents } from './ui/restoreController.js';
import { createSettingsController } from './ui/settingsController.js';

// 배포판은 단일 HTML만 서빙하므로 로고도 번들 안의 data URL로 주입한다.
// 같은 소스를 배너와 브라우저/홈 화면 아이콘에 사용해 실행 경로에 영향을 받지 않게 한다.
for (const logo of document.querySelectorAll('.brand-logo')) logo.src = brandLogoUrl;
for (const icon of document.querySelectorAll('[data-brand-icon]')) icon.href = brandLogoUrl;

const session = new WorkSession();
let analyzeCancelled = false;

let review = null;
let ai = null;
let settings = null;

// 처리 목적 (외부 제출·게시·내부 공유) — 정책과 보고서 사유를 함께 정한다
let preset = PRESETS[loadStoredPreset()] ? loadStoredPreset() : DEFAULT_PRESET;
let legalBasis = PRESETS[preset].legalBasis;

// 여러 문서 차례 처리: 남은 문서와, 앞 문서에서 처리한 값(다음 문서에서 이어 찾는다)
let queue = []; // [{ file, handle }]
let queueTotal = 0;
const carryValues = new Map(); // 값 → 유형 (메모리에만 둔다)
let currentHandle = null; // 원본 파일 핸들(있으면 저장 창을 원본 폴더에서 연다)
let currentPath = null; // 데스크톱 셸: 원본 파일 경로(있으면 원본 옆에 바로 저장한다)

// ---------- 초기화 ----------

function init() {
  document.title = PROGRAM_NAME;

  applyPresetPolicies();

  review = new ReviewController({
    session,
    onOpenConfirm: () => {
      renderConfirmScreen();
      showScreen('screen-confirm');
    },
    onCancelAnalyze: () => { analyzeCancelled = true; },
    onCancelAi: async () => {
      const stats = await ai.stop({ wait: true });
      ai.setBadge('off', 'AI 중단됨');
      const gaps = describeUncovered(stats);
      toast(gaps
        ? `AI 탐지를 중단했습니다. ${gaps}을 문서에 빗금으로 표시했습니다. 직접 확인해 주십시오.`
        : 'AI 탐지를 중단했습니다. 규칙 기반 결과는 그대로 유지됩니다.');
    },
  });

  settings = createSettingsController({
    session,
    onPoliciesChanged: () => {
      review.setPolicies(session.typePolicies);
      if (session.parsed) review.sync();
    },
    onAiSettingsChanged: () => ai.refreshAvailability(),
  });

  ai = new AiController({
    session,
    getSettings: () => settings.getAiSettings(),
    onSyncReview: (opts) => review.sync(opts),
    onSchedulePreview: (text, candidates) => review.schedulePreview(text, candidates),
    onRenderPreviewNow: (text, candidates) => review.renderPreviewNow(text, candidates),
    // AI 탐지 중에도 검토할 수 있다 (보고서 P1). 읽기 전용으로 잠그지 않는다.
    onAiGapsChange: (ranges) => review.setAiGaps(ranges),
  });

  review.setPolicies(session.typePolicies);
  populateSelects();
  renderPresetOptions();

  review.bind();
  settings.bind();
  bindTabEvents();
  bindUploadEvents();
  bindConfirmAndResultEvents();
  bindRestoreEvents();
  setupDemoBanner();
  setupInstallable();

  ai.refreshAvailability();
}

function populateSelects() {
  const options = Object.entries(PII_TYPES)
    .map(([code, def]) => `<option value="${code}">${escapeHtml(def.label)}</option>`)
    .join('');
  $('#search-type').innerHTML = options;
  $('#add-type').innerHTML = options;
  $('#search-type').value = 'CUSTOM';
  $('#add-type').value = 'CUSTOM';

  $('#type-filter').innerHTML = `<option value="">전체 유형</option>${options}`;
  // 같은 값을 다시 골라도 동작하도록 선택 후 항상 안내 문구로 되돌린다
  $('#bulk-action').innerHTML = '<option value="">처리방식 변경</option>'
    + Object.entries(ACTION_LABELS)
      .map(([code, label]) => `<option value="${code}">${escapeHtml(label)}</option>`)
      .join('');
  $('#legal-basis').innerHTML = Object.entries(LEGAL_BASES)
    .map(([code, label]) => `<option value="${code}">${escapeHtml(label)}</option>`).join('');
}

// ---------- 처리 목적 (보고서 P2) ----------

function applyPresetPolicies() {
  const base = session.defaultPolicies();
  loadStoredPolicies(base);
  session.typePolicies = presetPolicies(preset, base);
}

function renderPresetOptions() {
  $('#preset-options').innerHTML = Object.entries(PRESETS).map(([key, p]) => `
    <label class="choice-card"><input type="radio" name="preset" value="${key}"${key === preset ? ' checked' : ''} />
      <span><strong>${escapeHtml(p.label)}</strong><small>${escapeHtml(p.description)}</small></span></label>`).join('');
  $('#preset-options').addEventListener('change', (e) => {
    if (e.target.name !== 'preset') return;
    preset = e.target.value;
    legalBasis = PRESETS[preset].legalBasis;
    saveStoredPreset(preset);
    if (!session.parsed) {
      applyPresetPolicies();
      review.setPolicies(session.typePolicies);
    }
  });
}

// ---------- 탭 전환 ----------

function activateTab(btn, { focus = false } = {}) {
  $$('.tab-btn').forEach((b) => {
    const on = b === btn;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $$('.tab-panel').forEach((p) => p.classList.remove('active'));
  $(`#tab-${btn.dataset.tab}`).classList.add('active');
  settings?.closePopover();
  if (focus) btn.focus();
}

function bindTabEvents() {
  $$('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn));
  });
  $('#btn-new-task').addEventListener('click', () => {
    activateTab($('#tabbtn-deidentify'));
    if (!session.parsed || window.confirm('현재 작업 데이터를 지우고 새 작업을 시작하시겠습니까?')) {
      queue = [];
      carryValues.clear();
      newSession();
    }
  });
}

// ---------- 업로드 및 분석 (FR-101, FR-102) ----------

const PICKER_TYPES = [{
  description: '지원 문서',
  accept: { 'application/octet-stream': ['.txt', '.csv', '.xlsx', '.docx', '.hwpx', '.hwp', '.pdf'] },
}];

function bindUploadEvents() {
  const dropZone = $('#drop-zone');
  const fileInput = $('#file-input');

  // 파일 핸들을 얻을 수 있으면(크롬·엣지, http/https) 결과 저장 창을 원본 폴더에서 열 수 있다
  const pick = async () => {
    if (window.isSecureContext && typeof window.showOpenFilePicker === 'function') {
      try {
        const handles = await window.showOpenFilePicker({ multiple: true, types: PICKER_TYPES, id: 'safedoc-open' });
        const files = await Promise.all(handles.map((h) => h.getFile()));
        handleFiles(files, handles);
      } catch (err) {
        if (err?.name !== 'AbortError') fileInput.click();
      }
      return;
    }
    fileInput.click();
  };

  dropZone.addEventListener('click', pick);
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) handleFiles([...fileInput.files]);
    fileInput.value = '';
  });
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    const files = [...e.dataTransfer.files];
    if (files.length === 0) return;
    // 핸들 요청은 이벤트 안에서 동기적으로 시작해야 한다
    const handlePromises = [...e.dataTransfer.items]
      .filter((item) => item.kind === 'file')
      .map((item) => (typeof item.getAsFileSystemHandle === 'function' ? item.getAsFileSystemHandle().catch(() => null) : null));
    const handles = await Promise.all(handlePromises);
    handleFiles(files, handles.length === files.length ? handles : []);
  });
}

function handleFiles(files, handles = []) {
  if (files.length === 0) return;
  if (session.parsed && !window.confirm('작업 중인 문서가 있습니다. 새 문서를 열면 현재 작업이 사라집니다. 계속하시겠습니까?')) return;
  queue = files.slice(1).map((file, i) => ({ file, handle: handles[i + 1] || null }));
  queueTotal = files.length;
  carryValues.clear();
  handleFile(files[0], { handle: handles[0] || null });
}

async function handleFile(file, { handle = null } = {}) {
  ai.stop();
  resetWorkUi();
  session.reset();
  applyPresetPolicies();
  review.setPolicies(session.typePolicies);
  analyzeCancelled = false;
  ai.resetStats();
  currentHandle = handle;
  currentPath = desktopPathOf(file);

  try {
    const read = await validateAndRead(file);
    session.file = read;

    if (read.size > 10 * 1024 * 1024) {
      toast('10MB를 초과하는 문서는 처리 속도가 느려질 수 있습니다.');
    }

    showScreen('screen-analyze');
    const position = queueTotal > 1 ? ` · ${queueTotal - queue.length}/${queueTotal}번째 문서` : '';
    $('#analyze-file-info').innerHTML =
      `<strong>${escapeHtml(read.name)}</strong> · ${read.ext.toUpperCase()} · ${(read.size / 1024).toFixed(1)}KB${position}`;
    await runAnalysis();
  } catch (err) {
    showError(err);
    showScreen('screen-main');
  }
}

function setProgress(percent, statusText) {
  $('#analyze-progress').style.width = `${percent}%`;
  $('#analyze-progressbar').setAttribute('aria-valuenow', String(Math.round(percent)));
  $('#analyze-status').textContent = statusText;
  const order = ['open', 'extract', 'rules', 'prepare'];
  const activeAt = percent < 35 ? 0 : percent < 65 ? 1 : percent < 100 ? 2 : 3;
  order.forEach((key, index) => {
    const item = $(`[data-analysis="${key}"]`);
    item.classList.toggle('done', index < activeAt || percent === 100);
    item.classList.toggle('active', index === activeAt && percent < 100);
    item.querySelector('.analysis-icon').textContent = index < activeAt || percent === 100 ? '✓' : (index === activeAt ? '●' : '○');
  });
}

// 기관 목록(허용·거부)과 앞 문서에서 이어받은 값을 후보에 반영한다
function applyOrgLists() {
  const { allowList, denyList } = settings.getLists();
  resetDenySeq();
  const text = session.parsed.text;
  const denied = denyListCandidates(text, session.candidates, denyList);
  const carried = denyListCandidates(text, [...session.candidates, ...denied], [...carryValues.keys()], { method: 'CARRY', idPrefix: 'pii-carry' });
  for (const c of carried) {
    c.type = carryValues.get(c.originalText) || c.type;
    c.carriedOver = true;
  }
  for (const c of session.candidates) {
    if (carryValues.has(c.originalText)) c.carriedOver = true;
  }
  session.candidates.push(...denied, ...carried);
  session.candidates.sort((a, b) => a.start - b.start);
  ensureReviewStates(session.candidates);
  const allowed = applyAllowList(session.candidates, allowList);
  return { denied: denied.length, carried: carried.length, allowed };
}

// 분석 실행 — 단계 사이에 제어권을 양보하여 화면 멈춤 방지 (NFR-104)
async function runAnalysis() {
  const yieldUi = () => new Promise((r) => setTimeout(r, 30));
  try {
    setProgress(10, '파일을 읽는 중…');
    await yieldUi();
    if (analyzeCancelled) throw new AppError('E010');

    session.parsed = await parseDocument(session.file, {
      ocr: ocrSupported() ? (png) => recognizePage(png) : null,
      onOcrProgress: (done, total) => {
        setProgress(20 + (done / Math.max(total, 1)) * 20, `스캔 문서의 글자를 인식하는 중… (${done}/${total}쪽)`);
      },
    });
    setProgress(45, '문서 내용을 추출했습니다. 규칙 기반 탐지 중…');
    await yieldUi();
    if (analyzeCancelled) throw new AppError('E010');

    session.candidates = analyze(session.parsed, settings.getUserRules());
    ensureReviewStates(session.candidates);
    const lists = applyOrgLists();
    setProgress(100, '탐지 완료');
    await yieldUi();
    if (analyzeCancelled) throw new AppError('E010');

    $('#doc-meta').innerHTML = renderDocMeta(session.file, session.parsed);
    review.renderPreviewNow(session.parsed.text, session.candidates);
    review.sync({ resort: true });
    showScreen('screen-review');
    review.selectFirst();

    const notes = [];
    if (lists.carried) notes.push(`앞 문서에서 처리한 값 ${lists.carried}곳`);
    if (lists.denied) notes.push(`거부 목록 ${lists.denied}곳`);
    if (lists.allowed) notes.push(`허용 목록으로 제외 ${lists.allowed}건`);
    if (notes.length) toast(`${notes.join(' · ')}을 반영했습니다.`);

    // 규칙 결과를 먼저 보여준 뒤 AI 탐지를 백그라운드로 시작한다 (계획 C-7)
    ai.startPass();
  } catch (err) {
    showError(err);
    session.dispose();
    showScreen('screen-main');
  }
}

// ---------- 비식별 확인·실행 및 결과 ----------

let pendingUncovered = [];

function renderConfirmScreen() {
  const counts = reviewCounts(session.candidates);
  $('#confirm-process-count').textContent = counts.process.toLocaleString();
  $('#confirm-exclude-count').textContent = counts.exclude.toLocaleString();
  $('#confirm-pending-count').textContent = counts.pending.toLocaleString();

  const actionCounts = {};
  const typeCounts = {};
  for (const candidate of session.candidates.filter((c) => c.reviewState === REVIEW_STATES.PROCESS)) {
    const action = candidate.action || session.typePolicies[candidate.type] || 'REPLACE';
    actionCounts[action] = (actionCounts[action] || 0) + 1;
    typeCounts[candidate.type] = (typeCounts[candidate.type] || 0) + 1;
  }
  const countRow = (label, count) =>
    `<div class="action-count-row${count ? '' : ' is-zero'}"><span>${escapeHtml(label)}</span><strong>${count.toLocaleString()}건</strong></div>`;
  $('#confirm-action-counts').innerHTML = Object.entries(ACTION_LABELS)
    .map(([action, label]) => countRow(label, actionCounts[action] || 0)).join('');
  $('#confirm-type-counts').innerHTML = Object.entries(PII_TYPES)
    .filter(([code]) => typeCounts[code])
    .map(([code, def]) => countRow(def.label, typeCounts[code])).join('')
    || '<p class="muted">처리 대상이 없습니다.</p>';

  const aiWarning = $('#confirm-ai-warning');
  const aiRunning = ai.isRunning();
  const gaps = aiRunning ? '' : describeUncovered(ai.stats);
  aiWarning.hidden = !aiRunning && !gaps;
  if (aiRunning) {
    aiWarning.textContent = 'AI 추가 탐지가 아직 진행 중입니다. 지금 실행하면 AI 검사를 중단하고 미완료 상태를 처리 기록에 남깁니다.';
  } else if (gaps) {
    // 미검사 구간은 사람이 직접 봐야만 안전하다. 실행 직전에 한 번 더 알린다.
    aiWarning.textContent = `${gaps}이 있습니다. 검토 화면에서 'AI 미검사'로 표시된 빗금 부분을 직접 확인했는지 다시 확인하십시오.`;
  }

  // 처리 누락 점검: 처리하기로 한 값이 목록에 없는 자리에 또 나오는지 (보고서 P0)
  pendingUncovered = findUncoveredOccurrences(session.parsed.text, session.candidates);
  const residueBox = $('#confirm-residue');
  residueBox.hidden = pendingUncovered.length === 0;
  if (pendingUncovered.length) {
    const byType = {};
    for (const f of pendingUncovered) byType[f.type] = (byType[f.type] || 0) + 1;
    const parts = Object.entries(byType).map(([t, n]) => `${PII_TYPES[t]?.label || t} ${n}곳`).join(', ');
    $('#confirm-residue-text').innerHTML = `<strong>처리하기로 한 값이 검토 목록에 없는 자리에 ${pendingUncovered.length}곳 더 있습니다</strong> (${escapeHtml(parts)}). `
      + '그대로 실행하면 그 자리에는 원문이 남습니다.';
  }

  // 처리 목적·사유
  const p = PRESETS[preset];
  $('#confirm-preset').innerHTML = `처리 목적 <strong>${escapeHtml(p.label)}</strong> — ${escapeHtml(p.description)}`;
  $('#legal-basis').value = legalBasis;

  // 문서 검사 카드: 본문 밖 숨은 정보
  const items = session.parsed.hiddenItems || [];
  $('#confirm-hidden-items').innerHTML = items.length
    ? items.map((i) => `<li title="${escapeHtml(i.note || '')}"><span>${escapeHtml(i.label)}</span><span class="n">${i.count.toLocaleString()}</span>`
      + `<span class="st st-${i.status}">${escapeHtml(HIDDEN_STATUS_LABELS[i.status] || i.status)}</span></li>`).join('')
    : `<li><span class="empty">${session.parsed.format === 'pdf'
      ? 'PDF는 페이지를 그림으로 다시 만들어 글자 층·메타데이터가 남지 않습니다.'
      : '이 형식에는 본문 밖 숨은 정보 영역이 없습니다.'}</span></li>`;

  $('#final-confirm').checked = false;
  $('#btn-execute').disabled = true;
}

function renderChangeList(applied) {
  if (applied.length === 0) return '<p class="empty-state">변경된 항목이 없습니다.</p>';
  const header = `
    <div class="change-header" aria-hidden="true">
      <span>유형</span>
      <span>처리 전 (원문)</span>
      <span></span>
      <span>처리 후 (비식별)</span>
    </div>`;
  const rows = applied.map((item) => {
    const typeLabel = PII_TYPES[item.type]?.label || item.type;
    return `
      <div class="change-item">
        <span class="change-type">${escapeHtml(typeLabel)}</span>
        <code class="change-before-val" title="${escapeHtml(item.originalText)}">${escapeHtml(item.originalText)}</code>
        <span class="change-arrow" aria-hidden="true">→</span>
        <code class="change-after-val" title="${escapeHtml(item.replacementText)}">${escapeHtml(item.replacementText)}</code>
      </div>`;
  }).join('');
  return header + rows;
}

async function executeDeidentify() {
  const executeButton = $('#btn-execute');
  const startedAt = new Date();
  executeButton.disabled = true;
  try {
    // AI가 아직 돌고 있으면 멈춘 상태로 결과를 만든다 (미완료 사실은 요약에 기록된다)
    await ai.stop({ wait: true });
    const aiStats = ai.stats;

    const { text: afterText, applied } = applyToText(session.parsed.text, session.candidates, session);
    const resultName = resultFileName(session.file.name);
    const blob = await buildResult(session.parsed, afterText, applied);

    // 결과 위생: 숨은 정보 점검표와 결과 파일 재검사 (원문은 담지 않는다)
    const report = session.parsed.buildReport || null;
    const hygiene = {
      checked: Boolean(report),
      items: (session.parsed.hiddenItems || []).map(({ key, label, count, status }) => ({ key, label, count, status })),
      sweptCount: report?.sweptCount || 0,
      residueHidden: report?.residue?.hiddenTotal || 0,
      residueParts: (report?.residue?.hidden || []).map(({ path, count }) => ({ path, count })),
      bodyResidue: countBodyResidue(afterText, applied),
    };

    session.excludedCount = session.candidates.filter((c) => !c.selected).length;
    const summary = buildSummary({
      session, applied, startedAt, finishedAt: new Date(), resultName, aiStats, preset, legalBasis, hygiene,
    });
    if (session.parsed.meta?.ocr) summary.ocr = true;
    if (session.parsed.meta?.textOnly) summary.textOnly = true;
    const shouldCreateMapping = document.querySelector('input[name="mapping-choice"]:checked')?.value === 'yes';
    const mappingTable = shouldCreateMapping
      ? buildMappingTable(session.file.name, resultName, applied, aiStats)
      : null;

    session.result = { blob, fileName: resultName, afterText, applied, summary, mappingTable, mappingCreated: shouldCreateMapping };

    // 다음 문서에서 이어 찾을 값 (앞 문서에서 처리한 값)
    for (const a of applied) {
      if (a.originalText && a.originalText.trim().length >= 2 && !carryValues.has(a.originalText)) carryValues.set(a.originalText, a.type);
    }

    // AI 미완료 경고 — 완료된 것으로 오인하면 유출로 이어진다
    const aiWarn = $('#ai-incomplete-warning');
    if (aiStats && !aiStats.completed) {
      aiWarn.innerHTML = `⚠ <strong>AI 검사가 완료되지 않았습니다.</strong> `
        + `${escapeHtml(describeIncomplete(aiStats))} · ${aiStats.chunksCompleted}/${aiStats.chunksPlanned} 구간을 끝까지 검사했습니다. `
        + `${describeUncovered(aiStats) ? `${escapeHtml(describeUncovered(aiStats))}은 처리 내역 보고서에 위치가 기록됩니다. ` : ''}`
        + '검사하지 않은 구간에 개인정보가 남아 있을 수 있습니다.';
      aiWarn.hidden = false;
    } else {
      aiWarn.hidden = true;
    }

    // 미처리 경고 (FR-608)
    const warnBox = $('#unprocessed-warning');
    if (session.excludedCount > 0) {
      warnBox.textContent = `⚠ 처리하지 않은 개인정보 후보가 ${session.excludedCount}건 있습니다. 결과 파일에 원문이 남아 있을 수 있으니 확인하십시오.`;
      warnBox.hidden = false;
    } else {
      warnBox.hidden = true;
    }

    // 결과 파일 재검사 (보고서 P0)
    const residueBox = $('#residue-warning');
    const okBox = $('#hygiene-ok');
    residueBox.hidden = hygiene.residueHidden === 0 && hygiene.bodyResidue === 0;
    if (!residueBox.hidden) {
      const parts = [];
      if (hygiene.residueHidden) parts.push(`본문 밖(${hygiene.residueParts.map((p) => escapeHtml(p.path)).join(', ')})에 ${hygiene.residueHidden}곳`);
      if (hygiene.bodyResidue) parts.push(`본문에 ${hygiene.bodyResidue}곳(제외한 자리 포함)`);
      residueBox.innerHTML = `⚠ <strong>결과 파일 재검사:</strong> 처리한 값이 ${parts.join(', ')} 남아 있습니다. 반출 전에 확인하십시오.`;
    }
    okBox.hidden = !(hygiene.checked && hygiene.residueHidden === 0);
    if (!okBox.hidden) {
      const handled = hygiene.items.filter((i) => i.status !== 'manual' && i.count > 0).map((i) => i.label);
      okBox.textContent = `✓ 결과 파일을 다시 검사했습니다. 처리한 값이 본문 밖(속성·링크·캐시 등)에 남지 않았습니다.`
        + (handled.length ? ` 정리한 숨은 정보: ${handled.join(', ')}.` : '')
        + (hygiene.sweptCount ? ` 본문 밖 사본 ${hygiene.sweptCount}곳을 함께 바꿨습니다.` : '');
    }

    const beforeHtml = buildPreviewHtml(session.parsed.text, session.candidates.filter((c) => c.selected));
    const afterHtml = renderAfterHtml(afterText, applied);
    $('#result-summary').innerHTML = renderSummaryHtml(summary);
    $('#result-detail').innerHTML = renderSummaryDetailHtml(summary);
    $('#compare-split-before').innerHTML = beforeHtml;
    $('#compare-split-after').innerHTML = afterHtml;
    $('#compare-changes').innerHTML = renderChangeList(applied);
    $('#btn-download-mapping').hidden = !shouldCreateMapping;
    $('#mapping-result-note').textContent = shouldCreateMapping
      ? '개인정보 원문이 포함된 민감정보입니다. 결과 문서와 분리 보관하십시오.'
      : '대응표를 생성하지 않았습니다.';

    // 남은 문서
    const queueBar = $('#queue-bar');
    queueBar.hidden = queue.length === 0;
    if (queue.length) {
      $('#queue-text').innerHTML = `남은 문서 <strong>${queue.length}개</strong> (다음: ${escapeHtml(queue[0].file.name)}). `
        + `이 문서에서 처리한 값 ${carryValues.size}개는 다음 문서에서 '이전 문서' 후보로 이어서 찾습니다. 결과를 먼저 저장하십시오.`;
    }
    showScreen('screen-result');
  } catch (err) {
    showError(err);
    executeButton.disabled = false;
  }
}

function reportBaseName(suffix) {
  return resultFileName(session.file.name, suffix).replace(/\.[^.]+$/, '');
}

function printReport() {
  if (!session.result) return;
  const box = $('#print-report');
  box.innerHTML = buildReportPrintHtml(session.result.summary);
  document.body.classList.add('printing-report');
  const done = () => {
    document.body.classList.remove('printing-report');
    box.innerHTML = '';
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  window.print();
}

function bindConfirmAndResultEvents() {
  // 최종 확인 후 실행 (FR-410)
  $('#final-confirm').addEventListener('change', (e) => {
    $('#btn-execute').disabled = !e.target.checked;
  });
  $('#btn-execute').addEventListener('click', executeDeidentify);

  $('#legal-basis').addEventListener('change', (e) => { legalBasis = e.target.value; });

  $('#btn-residue-add').addEventListener('click', () => {
    const added = review.addFoundOccurrences(pendingUncovered);
    showScreen('screen-review');
    toast(`누락된 자리 ${added}곳을 미확인 후보로 추가했습니다. 판단 후 다시 처리 확인으로 이동하십시오.`);
  });

  $('#btn-download-result').addEventListener('click', async () => {
    if (!session.result) return;
    try {
      if (currentPath) {
        const saved = await saveBeside(currentPath, session.result.fileName, session.result.blob);
        toast(`원본 옆에 저장했습니다: ${saved}`);
        return;
      }
      const out = await saveBlob(session.result.blob, session.result.fileName, { nearHandle: currentHandle });
      if (out.saved && out.picked) toast(`${out.name}(으)로 저장했습니다.`);
    } catch (err) {
      if (typeof err === 'string') { toast(err, true); return; }
      showError(err);
    }
  });

  $('#btn-download-mapping').addEventListener('click', () => {
    if (!session.result?.mappingTable) return;
    if (!window.confirm('대응표 파일에는 개인정보 원문이 평문으로 포함됩니다.\n안전한 위치에 보관할 수 있는 경우에만 다운로드하십시오.\n\n계속하시겠습니까?')) return;
    downloadBlob(mappingTableToBlob(session.result.mappingTable), `${reportBaseName('_대응표')}.json`);
  });

  $('#btn-download-summary').addEventListener('click', () => {
    if (!session.result) return;
    downloadBlob(summaryToBlob(session.result.summary), `${reportBaseName('_처리기록')}.json`);
  });

  $('#btn-download-report').addEventListener('click', () => {
    if (!session.result) return;
    downloadBlob(buildReportHwpx(session.result.summary), `${reportBaseName('_처리내역')}.hwpx`);
  });

  $('#btn-print-report').addEventListener('click', printReport);

  $('#btn-queue-next').addEventListener('click', () => {
    const next = queue.shift();
    if (!next) return;
    handleFile(next.file, { handle: next.handle });
  });

  // 나란히 비교: 처리 전·후 문서를 함께 스크롤한다
  linkScroll($('#compare-split-before'), $('#compare-split-after'));

  // 변경 항목/나란히 비교 토글
  $$('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $$('.seg-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      });
      $('#compare-changes').hidden = btn.dataset.compare !== 'changes';
      $('#compare-side-by-side').hidden = btn.dataset.compare !== 'side-by-side';
    });
  });
}

function newSession() {
  ai.stop();
  session.dispose();
  session.reset();
  ai.resetStats();
  applyPresetPolicies();
  review.setPolicies(session.typePolicies);
  resetWorkUi();
  currentHandle = null;
  showScreen('screen-main');
  ai.refreshAvailability();
}

function resetWorkUi() {
  review.reset();
  $('#compare-changes').innerHTML = '';
  $('#compare-split-before').innerHTML = '';
  $('#compare-split-after').innerHTML = '';
  $('#result-summary').innerHTML = '';
  $('#result-detail').innerHTML = '';
  $('#doc-meta').innerHTML = '';
  $('#final-confirm').checked = false;
  $('#btn-execute').disabled = true;
  document.querySelector('input[name="mapping-choice"][value="no"]').checked = true;
  $('#btn-download-mapping').hidden = true;
  for (const id of ['#ai-incomplete-warning', '#unprocessed-warning', '#residue-warning', '#hygiene-ok', '#queue-bar', '#confirm-residue']) {
    $(id).hidden = true;
  }
  pendingUncovered = [];
}

// ---------- 배포 형태 (보고서 4장) ----------

// 공개 데모(GitHub Pages 등)에서는 실제 문서를 올리지 말라고 알린다
function setupDemoBanner() {
  const demo = import.meta.env.VITE_DEMO_BANNER === '1' || /\.github\.io$/i.test(window.location.hostname);
  $('#demo-banner').hidden = !demo;
}

// 내부망 웹(PWA): 설치·오프라인 실행, 파일 탐색기 '연결 프로그램'으로 열기
function setupInstallable() {
  if (isDesktop()) {
    // 데스크톱 셸: 탐색기에서 넘겨받은 문서를 연다. 서비스 워커는 쓰지 않는다.
    document.querySelector('link[data-pwa]')?.remove();
    onDesktopLaunchFiles((files) => handleFiles(files)).catch(() => {});
    return;
  }
  const httpServed = /^https?:$/.test(window.location.protocol);
  if (!httpServed) {
    // file://에서는 매니페스트를 읽지 못한다. 요청 오류가 나지 않게 링크를 뗀다.
    document.querySelector('link[data-pwa]')?.remove();
    return;
  }
  if ('serviceWorker' in navigator && !import.meta.env.DEV) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* 서비스 워커가 없는 배포(단일 파일 복사)도 허용 */ });
  }
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      if (!params.files?.length) return;
      const files = await Promise.all(params.files.map((h) => h.getFile()));
      handleFiles(files, params.files);
    });
  }
}

// 페이지 이탈 시 임시 데이터 정리 (FR-705)
window.addEventListener('beforeunload', () => {
  ai?.stop();
  session.dispose();
});

init();
