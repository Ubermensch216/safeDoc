// 검토 묶음 — 사람이 판단해야 할 건수를 줄인다 (보고서 4.5-3)
//
// "모든 판단은 사람이 한다"는 원칙은 그대로다. 다만 형식 검증을 통과한 정형 정보처럼
// 판단이 거의 갈리지 않는 항목은 하나씩 누르게 하지 않고, 묶음으로 보여 준 뒤 한 번에 확인받는다.
// 묶음 확인도 사람이 누르는 명시적 행동이며, 처리 내역에 '묶음 확인'으로 따로 기록한다.

import { REVIEW_STATES } from './reviewState.js';

// 형식(체크섬·자릿수·구조)으로 판정되는 유형. 성명처럼 문맥이 필요한 유형은 넣지 않는다.
export const CERTAIN_TYPES = new Set([
  'RRN', 'FOREIGNER_NO', 'CARD_NO', 'PHONE_MOBILE', 'PHONE_LANDLINE', 'EMAIL',
  'BUSINESS_NO', 'PASSPORT_NO', 'ACCOUNT_NO', 'ADDRESS',
]);

export const CERTAIN_MIN_CONFIDENCE = 0.9;
const RULE_METHODS = new Set(['REGEX', 'CONTEXT', 'FIELD_HEADER', 'USER_RULE', 'DENY_LIST']);

/** 묶음 확인 대상: 미확인이고, 규칙이 높은 신뢰도로 찾았고, AI가 반대하지 않은 정형 정보 */
export function isCertain(c) {
  if (c.reviewState !== REVIEW_STATES.PENDING) return false;
  if (c.aiOnly || c.aiDisputed) return false;
  // 조직이 '항상 처리'로 정한 값과 이전 문서에서 처리한 값은 유형과 무관하게 묶음에 넣는다
  if (c.detectionMethod === 'DENY_LIST' || c.carriedOver) return true;
  if (!RULE_METHODS.has(c.detectionMethod)) return false;
  return CERTAIN_TYPES.has(c.type) && c.confidence >= CERTAIN_MIN_CONFIDENCE;
}

export function certainCandidates(candidates) {
  return candidates.filter(isCertain);
}
