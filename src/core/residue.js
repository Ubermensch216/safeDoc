// 처리 누락 점검 — "처리한 값이 문서의 다른 곳에 그대로 남아 있지 않은가"
//
// 사람이 '홍길동'을 처리하기로 했는데, 같은 문서에서 탐지가 놓친 다른 '홍길동'은 결과에 남는다.
// 처리 확인 화면에서 이런 자리를 미리 찾아 알리고, 한 번에 후보로 올릴 수 있게 한다.
// 제외 후보와 겹치는 자리는 사용자가 이미 판단한 곳이므로 세지 않는다.

import { REVIEW_STATES } from './reviewState.js';

const MIN_LENGTH = 2;

function isProcessed(c) {
  return c.reviewState ? c.reviewState === REVIEW_STATES.PROCESS : c.selected;
}

// 정렬된 구간 목록에서 [start, end)와 겹치는 구간이 있는지 이진 탐색으로 확인한다
function overlapsAny(sortedRanges, start, end) {
  let lo = 0;
  let hi = sortedRanges.length - 1;
  // end보다 앞에서 시작하는 마지막 구간을 찾는다
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sortedRanges[mid].start < end) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  // 구간 길이가 제각각이므로 앞쪽으로 몇 개 더 본다 (후보 구간은 서로 겹치지 않는다)
  for (let i = idx; i >= 0 && i > idx - 4; i--) {
    if (sortedRanges[i].end > start) return true;
  }
  return false;
}

/**
 * 처리하기로 한 값이 검토 목록에 없는 자리에 또 나오는지 찾는다.
 * @returns {Array<{ value, type, start, end }>} 문서 순서
 */
export function findUncoveredOccurrences(text, candidates, { minLength = MIN_LENGTH } = {}) {
  const ranges = candidates
    .map((c) => ({ start: c.start, end: c.end }))
    .sort((a, b) => a.start - b.start);

  const values = new Map(); // 값 → 유형 (처음 처리한 후보의 유형)
  for (const c of candidates) {
    if (!isProcessed(c)) continue;
    const v = c.originalText;
    if (!v || v.trim().length < minLength) continue;
    if (!values.has(v)) values.set(v, c.type);
  }

  const found = [];
  const taken = []; // 같은 자리를 긴 값과 짧은 값이 중복으로 세지 않게 한다
  const sortedValues = [...values.keys()].sort((a, b) => b.length - a.length);
  for (const value of sortedValues) {
    let at = text.indexOf(value);
    while (at >= 0) {
      const end = at + value.length;
      if (!overlapsAny(ranges, at, end) && !taken.some((t) => at < t.end && t.start < end)) {
        found.push({ value, type: values.get(value), start: at, end });
        taken.push({ start: at, end });
      }
      at = text.indexOf(value, end);
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

// 처리 후 본문에 처리한 값이 몇 번 남았는지 (제외했거나 누락된 자리)
export function countBodyResidue(afterText, applied, { minLength = MIN_LENGTH } = {}) {
  const values = new Set(applied.map((a) => a.originalText).filter((v) => v && v.trim().length >= minLength));
  let n = 0;
  for (const v of values) n += afterText.split(v).length - 1;
  return n;
}

/**
 * 결과 파일 재검사 결과를 한 문장으로 만든다 (결과 화면 알림과 처리 내역 보고서가 같이 쓴다).
 * 본문과 본문 밖을 한 문장에서 함께 말한다. 따로 띄우면 '본문에 남아 있다'와
 * '본문 밖에 남지 않았다'가 나란히 떠서 서로 모순처럼 읽힌다.
 * @param {{checked?: boolean, residueHidden?: number, residueParts?: {path: string}[], bodyResidue?: number}} hygiene
 * @returns {{level: 'ok'|'warn', text: string}|null} 알릴 것이 없으면 null
 */
export function describeRecheck({ checked = false, residueHidden = 0, residueParts = [], bodyResidue = 0 } = {}) {
  const left = [];
  if (bodyResidue > 0) left.push(`본문에 ${bodyResidue}곳`);
  if (residueHidden > 0) {
    const where = residueParts.map((p) => p.path).join(', ');
    left.push(`본문 밖${where ? `(${where})` : ''}에 ${residueHidden}곳`);
  }
  if (!left.length) {
    if (!checked) return null;
    return { level: 'ok', text: '결과 파일을 다시 검사했습니다. 처리한 값이 본문과 본문 밖(속성·링크·캐시 등) 어디에도 남지 않았습니다.' };
  }
  const sentences = [`결과 파일을 다시 검사했습니다. 처리한 값이 ${left.join(', ')} 남아 있습니다.`];
  if (bodyResidue > 0) sentences.push('본문에 남은 자리는 검토에서 제외했거나 후보 목록에 없던 자리입니다.');
  if (checked && residueHidden === 0) sentences.push('본문 밖(속성·링크·캐시 등)에는 남지 않았습니다.');
  sentences.push('반출 전에 확인하십시오.');
  return { level: 'warn', text: sentences.join(' ') };
}

/** 자동으로 검사하지 못해 사람이 봐야 하는 항목의 안내 문구. 없으면 빈 문자열 */
export function describeManualChecks({ items = [] } = {}) {
  const manual = items.filter((i) => i.status === 'manual' && i.count > 0);
  if (manual.length === 0) return '';
  return `자동으로 검사하지 못한 부분이 있습니다: ${manual.map((i) => `${i.label} ${i.count}`).join(', ')}. 결과 파일을 열어 직접 확인하십시오.`;
}
