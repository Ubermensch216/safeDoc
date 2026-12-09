// 목적 프리셋 — 처리 정책과 보고서 사유를 용도에 맞춰 한 번에 고른다 (보고서 4.5-4)
//
// 숨은 정보 제거는 모든 프리셋에서 켜져 있다(안전 기능은 용도에 따라 약해지지 않는다).

export const LEGAL_BASES = {
  PIPA_3: '개인정보 보호법 제3조 (개인정보 보호 원칙 — 최소한의 처리)',
  FOIA_9_1_6: '공공기관의 정보공개에 관한 법률 제9조제1항제6호 (개인에 관한 정보)',
  PSEUDO: '내부 공유용 가명 치환 (같은 사람은 같은 기호)',
  NONE: '기재하지 않음',
};

export const PRESETS = {
  external: {
    label: '외부 제출용',
    description: '협력사·타 기관에 보내는 문서. 유형별 기본 정책을 씁니다.',
    // null이면 관리 화면에서 정한 처리 정책을 그대로 쓴다
    policies: null,
    legalBasis: 'PIPA_3',
  },
  publish: {
    label: '게시·정보공개용',
    description: '홈페이지 게시, 정보공개청구 부분공개. 모든 값을 전체 마스킹합니다.',
    policies: 'MASK_ALL',
    legalBasis: 'FOIA_9_1_6',
  },
  internal: {
    label: '내부 공유용',
    description: '내부 분석·AI 서비스 입력. 같은 값은 같은 기호([성명_001])로 바꿉니다.',
    policies: 'REPLACE',
    legalBasis: 'PSEUDO',
  },
};

export const DEFAULT_PRESET = 'external';

/** 프리셋을 적용한 처리 정책을 돌려준다. 저장된 정책(base)은 바꾸지 않는다. */
export function presetPolicies(presetKey, basePolicies) {
  const preset = PRESETS[presetKey] || PRESETS[DEFAULT_PRESET];
  if (!preset.policies) return { ...basePolicies };
  const out = {};
  for (const type of Object.keys(basePolicies)) out[type] = preset.policies;
  return out;
}
