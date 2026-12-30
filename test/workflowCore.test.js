// 처리 누락 점검·검토 묶음·기관 목록·목적 프리셋·보고서 (보고서 로드맵 P0~P2)

import { describe, it, expect } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { findUncoveredOccurrences, countBodyResidue, describeManualChecks, describeRecheck } from '../src/core/residue.js';
import { isCertain, certainCandidates } from '../src/core/triage.js';
import {
  applyAllowList, denyListCandidates, buildOrgSettings, parseOrgSettings, normalizeList,
} from '../src/core/orgLists.js';
import { PRESETS, presetPolicies } from '../src/core/presets.js';
import { buildHwpx } from '../src/core/hwpxWriter.js';
import { buildReportHwpx, buildReportPrintHtml, reportSections } from '../src/core/reportDoc.js';
import { REVIEW_STATES, setReviewState } from '../src/core/reviewState.js';
import { PII_TYPES, ACTION_LABELS } from '../src/detect/types.js';
import { WorkSession } from '../src/core/session.js';

const cand = (text, value, from, extra = {}) => {
  const start = text.indexOf(value, from);
  return {
    id: `c${start}`, start, end: start + value.length, originalText: value, type: 'PERSON_NAME',
    confidence: 0.9, detectionMethod: 'CONTEXT', reviewState: REVIEW_STATES.PROCESS, selected: true, ...extra,
  };
};

describe('처리 누락 점검 (residue)', () => {
  const text = '신청인 홍길동이 접수. 담당 홍길동 확인. 문의 홍길동센터. 제외 김철수, 김철수';

  it('처리한 값이 검토 목록에 없는 자리를 찾는다', () => {
    const candidates = [cand(text, '홍길동', 0)];
    const found = findUncoveredOccurrences(text, candidates);
    expect(found.map((f) => f.start)).toEqual([text.indexOf('홍길동', 10), text.indexOf('홍길동센터')]);
    expect(found[0].type).toBe('PERSON_NAME');
  });

  it('제외 판단한 값이나 제외 후보와 겹치는 자리는 세지 않는다', () => {
    const candidates = [
      cand(text, '김철수', 0, { reviewState: REVIEW_STATES.EXCLUDE, selected: false }),
      cand(text, '김철수', text.indexOf('김철수') + 1, { reviewState: REVIEW_STATES.EXCLUDE, selected: false }),
    ];
    expect(findUncoveredOccurrences(text, candidates)).toEqual([]);
  });

  it('처리 후 본문에 남은 처리 값을 센다', () => {
    expect(countBodyResidue('[성명_001] 확인, 홍길동 남음', [{ originalText: '홍길동' }])).toBe(1);
  });
});

describe('결과 파일 재검사 문구 (describeRecheck)', () => {
  it('본문에만 남았으면 경고 하나로, 본문 밖이 깨끗하다는 말을 같은 문장에 담는다', () => {
    const r = describeRecheck({ checked: true, residueHidden: 0, bodyResidue: 1 });
    expect(r.level).toBe('warn');
    expect(r.text).toContain('본문에 1곳 남아 있습니다');
    expect(r.text).toContain('본문 밖(속성·링크·캐시 등)에는 남지 않았습니다');
  });

  it('어디에도 남지 않았을 때만 확인 문구를 낸다', () => {
    const r = describeRecheck({ checked: true, residueHidden: 0, bodyResidue: 0 });
    expect(r.level).toBe('ok');
    expect(r.text).toContain('본문과 본문 밖');
    expect(r.text).not.toContain('남아 있습니다');
  });

  it('본문 밖에 남았으면 위치를 밝히고, 깨끗하다는 말은 하지 않는다', () => {
    const r = describeRecheck({ checked: true, residueHidden: 2, residueParts: [{ path: 'docProps/core.xml' }], bodyResidue: 0 });
    expect(r.level).toBe('warn');
    expect(r.text).toContain('본문 밖(docProps/core.xml)에 2곳');
    expect(r.text).not.toContain('남지 않았습니다');
  });

  it('숨은 정보 검사를 하지 않는 형식(TXT 등)은 본문만 말하고, 남은 것이 없으면 알리지 않는다', () => {
    expect(describeRecheck({ checked: false, bodyResidue: 0 })).toBeNull();
    const r = describeRecheck({ checked: false, bodyResidue: 3 });
    expect(r.text).toContain('본문에 3곳');
    expect(r.text).not.toContain('본문 밖');
  });
});

describe('검토 묶음 (triage)', () => {
  const base = { reviewState: REVIEW_STATES.PENDING, detectionMethod: 'REGEX', confidence: 0.95 };
  it('높은 신뢰도의 정형 정보만 확실 묶음에 넣는다', () => {
    expect(isCertain({ ...base, type: 'RRN' })).toBe(true);
    expect(isCertain({ ...base, type: 'PERSON_NAME' })).toBe(false);
    expect(isCertain({ ...base, type: 'PHONE_MOBILE', confidence: 0.85 })).toBe(false);
    expect(isCertain({ ...base, type: 'EMAIL', aiDisputed: { reason: 'x' } })).toBe(false);
    expect(isCertain({ ...base, type: 'EMAIL', aiOnly: true })).toBe(false);
    expect(isCertain({ ...base, type: 'EMAIL', reviewState: REVIEW_STATES.PROCESS })).toBe(false);
  });
  it('기관 거부 목록과 이전 문서에서 처리한 값은 유형과 무관하게 넣는다', () => {
    expect(isCertain({ ...base, type: 'PERSON_NAME', detectionMethod: 'DENY_LIST', confidence: 1 })).toBe(true);
    expect(isCertain({ ...base, type: 'PERSON_NAME', detectionMethod: 'SEARCH', carriedOver: true })).toBe(true);
    expect(certainCandidates([{ ...base, type: 'RRN' }, { ...base, type: 'PERSON_NAME' }])).toHaveLength(1);
  });
});

describe('기관 공용 목록', () => {
  it('허용 목록 값은 제외로 표시하고 출처를 남긴다', () => {
    const c = [{ originalText: '02-2100-3847', reviewState: REVIEW_STATES.PENDING }, { originalText: '010-1111-2222', reviewState: REVIEW_STATES.PENDING }];
    expect(applyAllowList(c, [' 02-2100-3847 ', ''])).toBe(1);
    expect(c[0].reviewState).toBe(REVIEW_STATES.EXCLUDE);
    expect(c[0].allowListed).toBe(true);
    expect(c[1].reviewState).toBe(REVIEW_STATES.PENDING);
  });

  it('거부 목록 값을 찾아 기존 후보와 겹치지 않는 자리만 미확인 후보로 올린다', () => {
    const text = 'A-77 코드와 A-77, 그리고 프로젝트 백두';
    const existing = [{ start: 0, end: 4 }];
    const added = denyListCandidates(text, existing, ['A-77', '프로젝트 백두']);
    expect(added.map((a) => a.originalText)).toEqual(['프로젝트 백두', 'A-77']);
    expect(added.every((a) => a.reviewState === REVIEW_STATES.PENDING && a.detectionMethod === 'DENY_LIST')).toBe(true);
  });

  it('공용 설정 파일을 내보내고 다시 읽으며 잘못된 정규식은 걸러 낸다', () => {
    const file = buildOrgSettings({
      rules: [{ name: '사번', pattern: 'EMP-\\d{6}' }], allowList: ['대표번호'], denyList: ['A-77', 'A-77'], policies: { RRN: 'MASK_ALL' },
    });
    expect(file.denyList).toEqual(['A-77']);
    file.rules.push({ name: '깨진 규칙', pattern: '(' });
    file.policies.BOGUS = 'REPLACE';
    const parsed = parseOrgSettings(JSON.stringify(file), { validActions: ACTION_LABELS, validTypes: PII_TYPES });
    expect(parsed.rules).toEqual([{ name: '사번', pattern: 'EMP-\\d{6}', type: 'CUSTOM' }]);
    expect(parsed.rejected).toEqual(['깨진 규칙']);
    expect(parsed.policies).toEqual({ RRN: 'MASK_ALL' });
    expect(() => parseOrgSettings('{"kind":"other"}')).toThrow(/공용 설정 파일이 아닙니다/);
    expect(normalizeList(['a', 'ab', 'ab'])).toEqual(['ab']);
  });
});

describe('목적 프리셋', () => {
  it('게시용은 모두 전체 마스킹, 내부 공유용은 모두 치환, 외부 제출용은 저장된 정책을 쓴다', () => {
    const base = new WorkSession().typePolicies;
    expect(Object.values(presetPolicies('publish', base)).every((a) => a === 'MASK_ALL')).toBe(true);
    expect(Object.values(presetPolicies('internal', base)).every((a) => a === 'REPLACE')).toBe(true);
    expect(presetPolicies('external', base)).toEqual(base);
    expect(presetPolicies('external', base)).not.toBe(base);
    expect(PRESETS.publish.legalBasis).toBe('FOIA_9_1_6');
  });
});

describe('보고서', () => {
  const summary = {
    sourceFileName: '민원.hwpx', resultFileName: '민원_비식별.hwpx', processedAt: '2026-12-09T00:00:00Z',
    programVersion: '1.1.0', ruleVersion: '1.0.0', detectedCount: 10, processedCount: 8, excludedCount: 2,
    manuallyAddedCount: 1, bulkConfirmedCount: 5, aiAddedCount: 0, typeCounts: { PERSON_NAME: 5, RRN: 3 },
    actionCounts: { REPLACE: 5, MASK_ALL: 3 }, preset: 'publish', legalBasis: 'FOIA_9_1_6',
    hygiene: { checked: true, residueHidden: 0, sweptCount: 2, items: [{ key: 'preview', label: '미리보기', count: 2, status: 'handled' }, { key: 'images', label: '그림', count: 1, status: 'manual' }] },
    ai: { enabled: false },
  };

  it('사유·숨은 정보·제외 건수를 참고 사항에 담는다', () => {
    const s = reportSections(summary);
    expect(s.rows.find((r) => r[0] === '가림 사유')[1]).toContain('제9조제1항제6호');
    expect(s.notes.join('\n')).toMatch(/본문과 본문 밖.*남지 않았습니다/);
    // 본문에 남은 자리가 있으면 보고서도 '남지 않았다'만 적지 않는다
    const left = reportSections({ ...summary, hygiene: { ...summary.hygiene, bodyResidue: 1 } }).notes.join('\n');
    expect(left).toContain('본문에 1곳 남아 있습니다');
    expect(left).not.toMatch(/어디에도 남지 않았습니다/);
    expect(s.notes.join('\n')).toMatch(/제외한 후보 2건/);
    expect(s.notes.join('\n')).toMatch(/그림·포함 개체/);
    expect(buildReportPrintHtml(summary)).toContain('<h1>개인정보 비식별 처리 내역</h1>');
  });

  it('HWPX 보고서는 mimetype이 첫 항목·무압축이고 원문이 없다', async () => {
    const blob = buildReportHwpx(summary);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // 첫 로컬 파일 머리: 이름이 mimetype이고 압축 방식 0(STORED)
    expect(strFromU8(bytes.subarray(30, 38))).toBe('mimetype');
    expect(bytes[8] | (bytes[9] << 8)).toBe(0);
    const out = unzipSync(bytes);
    const sec = strFromU8(out['Contents/section0.xml']);
    expect(sec).toContain('개인정보 비식별 처리 내역');
    expect(sec).toContain('<hp:tbl');
    expect(strFromU8(out['Contents/header.xml'])).toContain('<hh:ratio');
  });

  it('HWPX 작성기는 XML 특수 문자와 제어 문자를 안전하게 쓴다', () => {
    const out = unzipSync(buildHwpx([{ type: 'p', text: 'a<b & "c"\u0001' }]));
    expect(strFromU8(out['Contents/section0.xml'])).toContain('a&lt;b &amp; &quot;c&quot; ');
  });
});

describe('검토 상태와 묶음 확인 기록', () => {
  it('setReviewState는 PENDING에서 selected를 끈다', () => {
    const c = {};
    setReviewState(c, REVIEW_STATES.PENDING, { userModified: false });
    expect(c.selected).toBe(false);
  });
});

describe('직접 확인 필요 안내', () => {
  it('자동으로 검사하지 못한 항목만 알린다', () => {
    const items = [
      { label: '그림', count: 2, status: 'manual' },
      { label: '메모', count: 1, status: 'handled' },
    ];
    expect(describeManualChecks({ items })).toContain('그림 2.');
    expect(describeManualChecks({ items })).not.toContain('메모');
    expect(describeManualChecks({ items: items.slice(1) })).toBe('');
  });
});
