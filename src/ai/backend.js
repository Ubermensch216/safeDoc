// AI 엔진 추상화 (보고서 P3) — 같은 2단계 탐지(백지 탐지 → 오탐 검증)를 여러 엔진으로 돌린다.
//
// - embedded: 데스크톱 앱에 동봉한 엔진과 모델(llama.cpp). 동봉본이 있으면 기본이고, 그 밖에서는 고를 수 없다.
// - ollama: 이 PC의 Ollama (동봉본이 없을 때 기본). http://localhost 로 열어야 쓸 수 있다.
// - chrome: 크롬에 내장된 온디바이스 모델(Prompt API, Gemini Nano). 설치 없이 쓰며 https에서도 된다.
//   문서가 PC 밖으로 나가지 않는다는 점은 같다. 다만 모델이 작아 정확도는 Ollama보다 낮을 수 있으므로
//   어느 엔진으로 검사했는지를 처리 기록에 남긴다.

import {
  checkAvailability as ollamaAvailability, detectChunk as ollamaDetect, verifyChunk as ollamaVerify, AiError,
} from './ollamaClient.js';
import {
  DETECT_SYSTEM_PROMPT, DETECT_SCHEMA, buildDetectMessage,
  VERIFY_SYSTEM_PROMPT, VERIFY_SCHEMA, buildVerifyMessage,
} from './prompt.js';
import { salvageArray } from './ollamaClient.js';
import { createEmbeddedBackend } from './embeddedEngine.js';
import { hasEmbeddedEngine } from '../platform/desktop.js';

export const AI_BACKENDS = {
  embedded: '내장 AI (설치 불필요)',
  ollama: 'Ollama (이 PC의 AI 엔진)',
  chrome: '크롬 내장 AI (설치 불필요)',
};

/** 지금 환경에서 고를 수 있는 엔진 [종류, 이름] 목록 */
export function selectableBackends() {
  return Object.entries(AI_BACKENDS).filter(([kind]) => kind !== 'embedded' || hasEmbeddedEngine());
}

const ollamaBackend = {
  kind: 'ollama',
  needsLocalHttp: true,
  label: (settings) => settings.model,
  modelId: (settings) => settings.model,
  checkAvailability: (settings) => ollamaAvailability({ endpoint: settings.endpoint, model: settings.model }),
  detectChunk: ollamaDetect,
  verifyChunk: ollamaVerify,
};

// ---------- 크롬 내장 AI ----------

function chromeApi() {
  return typeof globalThis !== 'undefined' ? globalThis.LanguageModel : undefined;
}

async function chromeAvailability() {
  const api = chromeApi();
  if (!api) {
    return { available: false, reason: 'unsupported', message: '이 브라우저에는 내장 AI가 없습니다. 최신 크롬·엣지에서 사용할 수 있습니다.' };
  }
  try {
    const state = await api.availability();
    if (state === 'available') return { available: true, version: 'built-in' };
    if (state === 'downloadable' || state === 'downloading') {
      return { available: false, reason: 'model', message: '브라우저가 내장 AI 모델을 내려받는 중이거나 아직 받지 않았습니다. 잠시 뒤 다시 확인하십시오.' };
    }
    return { available: false, reason: 'unsupported', message: '이 PC에서는 내장 AI를 쓸 수 없습니다(사양 또는 정책).' };
  } catch {
    return { available: false, reason: 'unsupported', message: '내장 AI 상태를 확인하지 못했습니다.' };
  }
}

async function chromeJson(systemPrompt, userMessage, schema, arrayKey, { signal } = {}) {
  const api = chromeApi();
  if (!api) throw new AiError('offline', '내장 AI를 사용할 수 없습니다.');
  let session;
  try {
    session = await api.create({ initialPrompts: [{ role: 'system', content: systemPrompt }], temperature: 0, topK: 1, signal });
  } catch (e) {
    if (signal?.aborted) throw new AiError('aborted', '사용자가 작업을 취소했습니다.');
    // 일부 버전은 temperature/topK 지정을 거부한다
    try {
      session = await api.create({ initialPrompts: [{ role: 'system', content: systemPrompt }], signal });
    } catch {
      throw new AiError('offline', '내장 AI 세션을 만들지 못했습니다.');
    }
  }
  try {
    let content;
    try {
      content = await session.prompt(userMessage, { responseConstraint: schema, signal });
    } catch (e) {
      if (signal?.aborted) throw new AiError('aborted', '사용자가 작업을 취소했습니다.');
      if (e?.name === 'QuotaExceededError') throw new AiError('overflow', '구간이 AI 입력 한도를 넘었습니다.');
      throw new AiError('response', '내장 AI가 응답하지 못했습니다.');
    }
    try {
      return { data: JSON.parse(content), truncated: false, metrics: null };
    } catch {
      return { data: { [arrayKey]: salvageArray(String(content), arrayKey) }, truncated: true, metrics: null };
    }
  } finally {
    session.destroy?.();
  }
}

const chromeBackend = {
  kind: 'chrome',
  needsLocalHttp: false,
  label: () => '크롬 내장 AI',
  modelId: () => 'chrome-built-in',
  checkAvailability: () => chromeAvailability(),
  async detectChunk(chunkText, options = {}) {
    const { data, truncated } = await chromeJson(DETECT_SYSTEM_PROMPT, buildDetectMessage(chunkText), DETECT_SCHEMA, 'items', options);
    return { items: Array.isArray(data?.items) ? data.items : [], metrics: null, truncated };
  },
  async verifyChunk(chunkText, values, options = {}) {
    if (!values || values.length === 0) return { judgements: [], metrics: null, truncated: false };
    const { data, truncated } = await chromeJson(VERIFY_SYSTEM_PROMPT, buildVerifyMessage(chunkText, values), VERIFY_SCHEMA, 'judgements', options);
    return { judgements: Array.isArray(data?.judgements) ? data.judgements : [], metrics: null, truncated };
  },
};

const embeddedBackend = createEmbeddedBackend();

export function getBackend(kind) {
  if (kind === 'embedded') return embeddedBackend;
  return kind === 'chrome' ? chromeBackend : ollamaBackend;
}
