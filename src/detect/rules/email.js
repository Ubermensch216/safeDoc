// 이메일 탐지 (FR-304)

import { fieldKeywordScore, makeCandidate } from './helpers.js';

// 아이디 + 도메인 + 최상위 도메인 구조 (기술명세서 Ⅴ-4)
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// 기호를 바꿔 쓴 표기: name[at]example[dot]com, name dot family (at) example.com
// 괄호 친 at이 있어야만 인정한다. 반복 횟수 제한은 긴 문자열에서 느려지지 않게 하는 장치다.
const DOT = String.raw`(?:\.|[ \t]*[[(]dot[\])][ \t]*|[ \t]+dot[ \t]+)`;
const VARIANT_EMAIL_REGEX = new RegExp(
  String.raw`[a-z0-9_%+-]{1,64}(?:${DOT}[a-z0-9_%+-]{1,64}){0,5}[ \t]*[[(]at[\])][ \t]*(?:[a-z0-9-]{1,63}${DOT}){1,5}[a-z]{2,}`,
  'gi',
);

export function detectEmail(text) {
  const results = [];
  for (const m of [...text.matchAll(EMAIL_REGEX), ...text.matchAll(VARIANT_EMAIL_REGEX)]) {
    const start = m.index;
    let end = start + m[0].length;
    // 문장부호 경계 처리: 끝의 마침표/쉼표 제거
    while (end > start && /[.,;:]$/.test(text.slice(start, end))) end--;
    let score = 0.6 + 0.3;
    score += fieldKeywordScore(text, start, 'EMAIL');
    results.push(makeCandidate({ text, start, end, type: 'EMAIL', baseScore: Math.min(score, 1), detectionMethod: 'REGEX' }));
  }
  return results;
}
