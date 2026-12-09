// DOM 공통 도우미

import { AppError } from '../core/errors.js';

export const $ = (sel) => document.querySelector(sel);
export const $$ = (sel) => Array.from(document.querySelectorAll(sel));

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let toastTimer = null;
export function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = 'toast' + (isError ? ' error' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

// 오류 표시 (개인정보 원문 미포함, NFR-003)
export function showError(err) {
  const message = err instanceof AppError ? err.message : '처리 중 오류가 발생했습니다. 다시 시도해 주십시오.';
  toast(message, true);
}

// 보조기술 전용 알림. 토스트와 달리 화면에는 나타나지 않는다.
export function announce(message) {
  const region = $('#live-region');
  if (!region) return;
  region.textContent = '';
  // 같은 문구가 연속으로 오면 읽지 않는 판독기가 있어 한 틱 비운 뒤 넣는다
  setTimeout(() => { region.textContent = message; }, 50);
}

// 작업 단계 표시줄 — 사용자에게는 3단계만 보인다 (1 문서 열기 → 2 검토 → 3 저장).
// 내부 단계(규칙 탐지·AI 탐지·처리 확인 등)는 화면 전환에 쓰이고, 표시줄에서는 묶어서 보인다.
// AI 탐지는 별도 단계가 아니라 '검토' 단계 위의 진행 표시로 나타난다(기다리지 않고 검토 가능).
export const WORKFLOW_STEPS = ['open', 'review', 'save'];
export const STEP_GROUPS = {
  prepare: 'open', rules: 'open', ai: 'review', review: 'review', confirm: 'save', complete: 'save',
};

/**
 * 현재 단계를 표시한다. 내부 단계 이름(prepare·rules·ai·review·confirm·complete)을 받는다.
 * 두 번째 인자는 이전 6단계 호출과의 호환용이며 쓰지 않는다.
 */
export function setWorkflowStep(step) {
  const group = STEP_GROUPS[step] || step;
  // 완료 화면에서는 모든 단계를 끝난 것으로 표시한다
  const current = step === 'complete' ? WORKFLOW_STEPS.length : WORKFLOW_STEPS.indexOf(group);
  $('#workflow-steps')?.classList.toggle('ai-running', step === 'ai');
  $$('#workflow-steps .step').forEach((item, index) => {
    item.classList.toggle('current', index === current);
    item.classList.toggle('done', index < current);
    item.classList.remove('skipped');
    if (index === current) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
}

export function showScreen(id) {
  $$('#tab-deidentify .screen').forEach((s) => s.classList.remove('active'));
  const screen = $(`#${id}`);
  screen.classList.add('active');

  // 검토 화면은 AI 탐지 중에는 3단계(AI 탐지), 끝난 뒤에는 4단계(개인정보 검토)로 표시한다
  const reviewStep = screen.classList.contains('ai-running') ? 'ai' : 'review';
  const screenMeta = {
    'screen-main': { step: 'prepare', title: '새 비식별 작업' },
    'screen-analyze': { step: 'rules', title: '규칙 기반 탐지' },
    'screen-review': { step: reviewStep, title: '개인정보 검토' },
    'screen-confirm': { step: 'confirm', title: '처리 확인' },
    'screen-result': { step: 'complete', title: '완료' },
  };
  const meta = screenMeta[id];
  if (meta) {
    // 새 작업을 시작하면 이전 작업의 '건너뜀' 표시를 지운다
    setWorkflowStep(meta.step);
    const title = $('#page-title');
    if (title) title.textContent = meta.title;
  }

  const heading = screen.querySelector('h3, h2');
  if (heading) {
    heading.tabIndex = -1;
    requestAnimationFrame(() => heading.focus({ preventScroll: true }));
  }
}

// 컨테이너 내 특정 노드·오프셋의 텍스트 기준 위치 계산 (수동 추가용)
export function textOffsetIn(container, targetNode, offsetInNode) {
  let offset = 0;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node === targetNode) return offset + offsetInNode;
    offset += node.textContent.length;
  }
  return -1;
}

// HTML 파서는 CRLF(\r\n)를 LF(\n) 한 글자로 정규화한다.
// 따라서 DOM에서 센 선택 오프셋을 원문에 그대로 더하면 줄마다 1자씩 앞당겨진다.
// renderedOffset을 sourceStart부터의 원문 UTF-16 오프셋으로 다시 변환한다.
export function renderedOffsetToSource(text, sourceStart, renderedOffset) {
  const safeStart = Math.max(0, Math.min(text.length, sourceStart));
  const target = Math.max(0, renderedOffset);
  let source = safeStart;
  let rendered = 0;

  while (source < text.length && rendered < target) {
    if (text[source] === '\r' && text[source + 1] === '\n') source += 2;
    else source += 1;
    rendered += 1;
  }
  return source;
}
