// 내장 AI — 데스크톱 앱에 동봉한 llama.cpp(llama-server)
//
// 프롬프트·스키마·잘림 복구·오류 분류는 ollamaClient.js의 것을 그대로 쓰고, 요청·응답 모양만 바꾼다.
// 컨텍스트 창·thinking 끔·127.0.0.1 고정은 엔진 실행 옵션(desktop/engine-args.json)에 있다.
// 대화 템플릿을 거기서 따로 주는 이유: 모델에 든 템플릿을 쓰면 --reasoning off여도 JSON 앞에 '생각'을 쓰는 일이 있다.
// 넣은 템플릿은 원래 것과 같은 입력을 만들고, 생각 구간만 없어 첫 글자부터 스키마가 강제된다.

import { detectChunk, verifyChunk } from './ollamaClient.js';
import { engineStatus, engineChat } from '../platform/desktop.js';

const LOADING_POLL_MS = 1000;
// GPU 없는 PC가 대상이다. 5 tok/s로 출력 상한 4,096토큰을 쓰면 약 14분이 걸린다.
// 전용 엔진이라 다른 작업을 막지 않고, 사용자가 언제든 중단할 수 있다.
const REQUEST_TIMEOUT_MS = 900000;

/** 구조화 출력 요청을 llama-server의 /v1/chat/completions 모양으로 바꾼다 */
function createWire(chat) {
  return {
    timeoutMs: REQUEST_TIMEOUT_MS,
    send: ({ systemPrompt, userMessage, schema, numPredict }, signal) => chat(JSON.stringify({
      stream: false,
      temperature: 0,
      top_p: 1,
      max_tokens: numPredict,
      response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
    }), signal),
    read: (payload) => ({
      content: payload?.choices?.[0]?.message?.content,
      truncated: payload?.choices?.[0]?.finish_reason === 'length',
      metrics: {
        totalDurationMs: Math.round((payload?.timings?.prompt_ms || 0) + (payload?.timings?.predicted_ms || 0)),
        promptTokens: payload?.usage?.prompt_tokens || 0,
        outputTokens: payload?.usage?.completion_tokens || 0,
      },
    }),
  };
}

/** status·chat을 바꿔 끼울 수 있다 (평가 스크립트는 셸 없이 엔진에 직접 붙는다) */
export function createEmbeddedBackend({ status = engineStatus, chat = engineChat, pollMs = LOADING_POLL_MS } = {}) {
  const wire = createWire(chat);
  let engineName = 'embedded';
  return {
    kind: 'embedded',
    needsLocalHttp: false,
    label: () => '내장 AI',
    // 처리 기록에 남는 이름: 어떤 모델과 엔진 버전으로 검사했는지 나중에 확인할 수 있어야 한다
    modelId: () => engineName,
    async checkAvailability(settings, { onLoading, isStale = () => false } = {}) {
      for (;;) {
        let s;
        try {
          s = await status();
        } catch {
          return { available: false, reason: 'offline', message: '내장 AI의 상태를 확인하지 못했습니다.' };
        }
        if (s.state === 'ready') {
          engineName = `embedded:${s.model} (llama.cpp ${s.build})`;
          return { available: true, version: s.build, model: s.model };
        }
        if (s.state !== 'loading' || isStale()) {
          return { available: false, reason: 'offline', message: s.message || '내장 AI를 시작하지 못했습니다.' };
        }
        onLoading?.();
        await new Promise((resolve) => { setTimeout(resolve, pollMs); });
      }
    },
    detectChunk: (text, options) => detectChunk(text, { ...options, wire }),
    verifyChunk: (text, values, options) => verifyChunk(text, values, { ...options, wire }),
  };
}
