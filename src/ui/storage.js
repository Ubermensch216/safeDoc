// 로컬 설정 영속화 (개인정보 원문은 저장하지 않는다, FR-805)

import { ACTION_LABELS } from '../detect/types.js';
import { DEFAULT_ENDPOINT, DEFAULT_MODEL } from '../ai/ollamaClient.js';
import { hasEmbeddedEngine } from '../platform/desktop.js';

const POLICY_STORAGE_KEY = 'safedoc-type-policies';
const AI_STORAGE_KEY = 'safedoc-ai-settings';
const RULES_STORAGE_KEY = 'safedoc-user-rules';
const LISTS_STORAGE_KEY = 'safedoc-org-lists';
const PRESET_STORAGE_KEY = 'safedoc-preset';

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 저장 실패는 무시 */ }
}

// 사용자 규칙은 이름과 정규식만 저장한다 (문서 내용은 저장하지 않는다)
export function loadStoredRules() {
  const rules = readJson(RULES_STORAGE_KEY, []);
  if (!Array.isArray(rules)) return [];
  return rules.filter((r) => {
    if (!r || typeof r.name !== 'string' || typeof r.pattern !== 'string') return false;
    try { new RegExp(r.pattern, 'g'); return true; } catch { return false; }
  }).map(({ name, pattern }) => ({ name, pattern, type: 'CUSTOM' }));
}
export function saveStoredRules(rules) {
  writeJson(RULES_STORAGE_KEY, rules.map(({ name, pattern }) => ({ name, pattern })));
}

// 허용·거부 목록 — 사용자가 직접 적은 값만 저장한다
export function loadStoredLists() {
  const lists = readJson(LISTS_STORAGE_KEY, {});
  return {
    allowList: Array.isArray(lists.allowList) ? lists.allowList.map(String) : [],
    denyList: Array.isArray(lists.denyList) ? lists.denyList.map(String) : [],
  };
}
export function saveStoredLists(lists) {
  writeJson(LISTS_STORAGE_KEY, { allowList: lists.allowList, denyList: lists.denyList });
}

export function loadStoredPreset() {
  return readJson(PRESET_STORAGE_KEY, null);
}
export function saveStoredPreset(key) {
  writeJson(PRESET_STORAGE_KEY, key);
}

export function defaultAiSettings() {
  return { enabled: true, backend: hasEmbeddedEngine() ? 'embedded' : 'ollama', endpoint: DEFAULT_ENDPOINT, model: DEFAULT_MODEL };
}

export function loadStoredPolicies(typePolicies) {
  try {
    const raw = localStorage.getItem(POLICY_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    for (const [type, action] of Object.entries(saved)) {
      if (typePolicies[type] && ACTION_LABELS[action]) typePolicies[type] = action;
    }
  } catch { /* 설정 손상 시 기본값 사용 */ }
}

export function saveStoredPolicies(typePolicies) {
  try {
    localStorage.setItem(POLICY_STORAGE_KEY, JSON.stringify(typePolicies));
  } catch { /* 저장 실패는 무시 */ }
}

// 한 유형의 기본 처리방식만 저장값에 반영한다
export function saveStoredPolicy(type, action) {
  if (!ACTION_LABELS[action]) return;
  const saved = readJson(POLICY_STORAGE_KEY, {});
  saved[type] = action;
  writeJson(POLICY_STORAGE_KEY, saved);
}

export function loadStoredAiSettings() {
  const defaults = defaultAiSettings();
  try {
    const raw = localStorage.getItem(AI_STORAGE_KEY);
    const settings = raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
    // 동봉본에서 저장한 설정을 엔진이 없는 실행본이 읽을 수 있다
    return settings.backend === 'embedded' ? { ...settings, backend: defaults.backend } : settings;
  } catch {
    return defaults;
  }
}

export function saveStoredAiSettings(settings) {
  try {
    localStorage.setItem(AI_STORAGE_KEY, JSON.stringify(settings));
  } catch { /* 무시 */ }
}

export function clearStoredSettings() {
  try {
    localStorage.removeItem(POLICY_STORAGE_KEY);
    localStorage.removeItem(AI_STORAGE_KEY);
    localStorage.removeItem(RULES_STORAGE_KEY);
    localStorage.removeItem(LISTS_STORAGE_KEY);
    localStorage.removeItem(PRESET_STORAGE_KEY);
  } catch { /* 무시 */ }
}
