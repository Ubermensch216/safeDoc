// 기관 공용 목록 — 허용 목록(항상 제외)과 거부 목록(항상 처리)
//
// 허용 목록: 기관 대표번호, 공개된 담당 부서 이메일처럼 개인정보 형식이지만 공개해도 되는 값.
//   일치하는 후보는 '제외'로 표시하고 출처를 남긴다(사람이 정한 기관 판단을 따르는 것).
// 거부 목록: 사번 접두어가 없는 내부 코드나 특정 인물명처럼 규칙이 못 찾지만 항상 가려야 하는 값.
//   문서에서 찾아 '미확인' 후보로 올린다(검토 묶음의 확실 항목에 들어간다).

import { REVIEW_STATES, setReviewState } from './reviewState.js';
import { getContext } from '../detect/rules/helpers.js';

export function normalizeList(items) {
  const out = [];
  const seen = new Set();
  for (const raw of items || []) {
    const v = String(raw ?? '').trim();
    if (v.length < 2 || v.length > 200 || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/** 허용 목록과 똑같은 값의 후보를 제외로 표시한다. 반환: 표시한 건수 */
export function applyAllowList(candidates, allowList) {
  const allow = new Set(normalizeList(allowList));
  if (allow.size === 0) return 0;
  let n = 0;
  for (const c of candidates) {
    if (!allow.has(c.originalText.trim())) continue;
    setReviewState(c, REVIEW_STATES.EXCLUDE, { userModified: false });
    c.allowListed = true;
    n += 1;
  }
  return n;
}

let denySeq = 0;
export function resetDenySeq() { denySeq = 0; }

/** 거부 목록 값을 문서에서 찾아 기존 후보와 겹치지 않는 자리를 새 후보로 만든다 */
export function denyListCandidates(text, candidates, denyList, { method = 'DENY_LIST', type = 'CUSTOM', idPrefix = 'pii-deny' } = {}) {
  const values = normalizeList(denyList).sort((a, b) => b.length - a.length);
  const taken = candidates.map((c) => ({ start: c.start, end: c.end }));
  const added = [];
  for (const value of values) {
    let at = text.indexOf(value);
    while (at >= 0) {
      const end = at + value.length;
      if (!taken.some((t) => at < t.end && t.start < end)) {
        denySeq += 1;
        const c = {
          id: `${idPrefix}-${String(denySeq).padStart(5, '0')}`,
          documentPart: 'body',
          start: at,
          end,
          originalText: value,
          type,
          confidence: 1,
          detectionMethod: method,
          context: getContext(text, at, end),
          selected: false,
          action: null,
          replacementText: null,
        };
        setReviewState(c, REVIEW_STATES.PENDING, { userModified: false });
        added.push(c);
        taken.push({ start: at, end });
      }
      at = text.indexOf(value, end);
    }
  }
  return added;
}

// 공용 설정 파일 (규칙·목록·처리 정책을 기관 안에서 나눠 쓰는 JSON)
export const ORG_FILE_KIND = 'safedoc-org-settings';

export function buildOrgSettings({ rules, allowList, denyList, policies }) {
  return {
    kind: ORG_FILE_KIND,
    version: 1,
    exportedAt: new Date().toISOString(),
    rules: (rules || []).map(({ name, pattern }) => ({ name, pattern })),
    allowList: normalizeList(allowList),
    denyList: normalizeList(denyList),
    policies: policies || {},
  };
}

/** 가져온 JSON을 검증한다. 잘못된 정규식·형식은 걸러 내고 이유를 돌려준다. */
export function parseOrgSettings(json, { validActions = {}, validTypes = {} } = {}) {
  let data;
  try {
    data = typeof json === 'string' ? JSON.parse(json) : json;
  } catch {
    throw new Error('JSON 형식이 아닙니다.');
  }
  if (!data || data.kind !== ORG_FILE_KIND) throw new Error('safeDoc 공용 설정 파일이 아닙니다.');
  const rejected = [];
  const rules = [];
  for (const r of Array.isArray(data.rules) ? data.rules : []) {
    const name = String(r?.name || '').trim();
    const pattern = String(r?.pattern || '').trim();
    if (!name || !pattern || pattern.length > 500) { rejected.push(name || '(이름 없음)'); continue; }
    try { new RegExp(pattern, 'g'); } catch { rejected.push(name); continue; }
    rules.push({ name, pattern, type: 'CUSTOM' });
  }
  const policies = {};
  for (const [type, action] of Object.entries(data.policies || {})) {
    if (validTypes[type] && validActions[action]) policies[type] = action;
  }
  return {
    rules,
    allowList: normalizeList(data.allowList),
    denyList: normalizeList(data.denyList),
    policies,
    rejected,
  };
}
