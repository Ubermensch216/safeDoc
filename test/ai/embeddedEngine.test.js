import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createEmbeddedBackend } from '../../src/ai/embeddedEngine.js';
import { getBackend, selectableBackends } from '../../src/ai/backend.js';
import { NUM_CTX } from '../../src/ai/ollamaClient.js';
import { DETECT_SCHEMA, DETECT_SYSTEM_PROMPT } from '../../src/ai/prompt.js';
import { runAiDetection } from '../../src/ai/aiDetect.js';
import { engineChat } from '../../src/platform/desktop.js';
import { defaultAiSettings, loadStoredAiSettings } from '../../src/ui/storage.js';

afterEach(() => vi.unstubAllGlobals());

// 응답 모양은 llama.cpp b13791에서 받은 것이다
const reply = (content, finish = 'stop') => new Response(JSON.stringify({
  choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 1578, completion_tokens: 249 },
  timings: { prompt_ms: 100.4, predicted_ms: 200.2 },
}));
const ITEM = { value: '홍길동', type: 'PERSON_NAME', reason: '성명' };

describe('내장 AI 질의', () => {
  it('기존 프롬프트와 스키마로 묻고 같은 형식으로 돌려준다', async () => {
    const chat = vi.fn(async () => reply(JSON.stringify({ items: [ITEM] })));
    const r = await createEmbeddedBackend({ chat }).detectChunk('신청인 홍길동', {});
    expect(r).toEqual({ items: [ITEM], truncated: false, metrics: { totalDurationMs: 301, promptTokens: 1578, outputTokens: 249 } });
    const body = JSON.parse(chat.mock.calls[0][0]);
    expect(body).toMatchObject({ temperature: 0, max_tokens: 4096 });
    expect(body.messages[0].content).toBe(DETECT_SYSTEM_PROMPT);
    expect(body.response_format.json_schema.schema).toEqual(DETECT_SCHEMA);
  });

  it('잘린 응답은 완성된 항목만 건지고 잘렸다고 알린다', async () => {
    const chat = async () => reply(`{"items":[${JSON.stringify(ITEM)},{"value":"김`, 'length');
    expect(await createEmbeddedBackend({ chat }).detectChunk('a', {})).toMatchObject({ items: [ITEM], truncated: true });
  });

  it('입력이 창보다 길면 overflow로 분류해 구간을 나누게 한다', async () => {
    const error = { code: 400, type: 'exceed_context_size_error', message: 'request (15707 tokens) exceeds the available context size (8192 tokens), try increasing it' };
    const chat = async () => new Response(JSON.stringify({ error }), { status: 400 });
    await expect(createEmbeddedBackend({ chat }).detectChunk('a', {})).rejects.toMatchObject({ kind: 'overflow' });
  });

  it('처리 기록에 엔진과 모델 이름이 남는다', async () => {
    const backend = createEmbeddedBackend({
      status: async () => ({ state: 'ready', model: 'gemma', build: 'b1' }),
      chat: async () => reply('{"items":[]}'),
    });
    await backend.checkAvailability({});
    const stats = await runAiDetection({ text: '회의를 열었다.' }, [], { backend, model: backend.modelId() });
    expect(stats).toMatchObject({ completed: true, model: 'embedded:gemma (llama.cpp b1)' });
  });
});

describe('내장 AI 준비 확인', () => {
  const loading = { state: 'loading' };

  it('모델을 읽는 동안 알리면서 기다린다', async () => {
    const status = vi.fn().mockResolvedValueOnce(loading).mockResolvedValueOnce(loading)
      .mockResolvedValue({ state: 'ready', model: 'm', build: 'b1' });
    const onLoading = vi.fn();
    const r = await createEmbeddedBackend({ status, pollMs: 0 }).checkAvailability({}, { onLoading });
    expect(r).toMatchObject({ available: true, model: 'm' });
    expect(onLoading).toHaveBeenCalledTimes(2);
  });

  it('시작하지 못하면 이유를 전하고, 필요 없어진 확인은 멈춘다', async () => {
    const failed = createEmbeddedBackend({ status: async () => ({ state: 'failed', message: '모델 없음' }) });
    expect(await failed.checkAvailability({})).toMatchObject({ available: false, message: '모델 없음' });
    const stuck = createEmbeddedBackend({ status: async () => loading, pollMs: 0 });
    expect((await stuck.checkAvailability({}, { isStale: () => true })).available).toBe(false);
  });

  it('중단하면 엔진의 생성도 멈춘다', async () => {
    const invoke = vi.fn((cmd) => (cmd === 'engine_chat' ? new Promise(() => {}) : Promise.resolve()));
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    const controller = new AbortController();
    const pending = engineChat('{}', controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke.mock.calls.map((c) => c[0])).toEqual(['engine_chat', 'engine_cancel']);
  });
});

describe('셸 중계의 시간 초과', () => {
  it('연결 끊김이 아니라 시간 초과로 분류해 그 구간만 건너뛴다', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: () => new Promise(() => {}) } });
      for (const [kind, ms] of [['ollama', 300000], ['embedded', 900000]]) {
        const failed = expect(getBackend(kind).detectChunk('a', {})).rejects.toMatchObject({ kind: 'timeout' });
        await vi.advanceTimersByTimeAsync(ms);
        await failed;
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('기본 엔진', () => {
  const stubStored = (value) => vi.stubGlobal('localStorage', { getItem: () => value && JSON.stringify(value) });
  const stubBundle = (bundled) => vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke() {} }, __SAFEDOC_ENGINE__: bundled });
  const kinds = () => selectableBackends().map(([k]) => k);

  it('엔진을 동봉한 앱에서만 내장 AI가 기본이고, 웹에서는 고를 수도 없다', () => {
    expect(defaultAiSettings().backend).toBe('ollama');
    expect(kinds()).toEqual(['ollama', 'chrome']);
    stubBundle(false);
    expect(defaultAiSettings().backend).toBe('ollama');
    stubBundle(true);
    expect(defaultAiSettings().backend).toBe('embedded');
    expect(kinds()).toEqual(['embedded', 'ollama', 'chrome']);
    expect(getBackend('embedded').kind).toBe('embedded');
  });

  it('저장한 선택을 따르되, 엔진이 없으면 내장 AI 선택을 무시한다', () => {
    stubBundle(true);
    stubStored({ backend: 'ollama' });
    expect(loadStoredAiSettings().backend).toBe('ollama');
    stubStored({ backend: 'embedded', enabled: false });
    expect(loadStoredAiSettings()).toMatchObject({ backend: 'embedded', enabled: false });
    stubBundle(false);
    expect(loadStoredAiSettings()).toMatchObject({ backend: 'ollama', enabled: false });
  });

  it('엔진 실행 옵션이 설계값과 같다', () => {
    const args = JSON.parse(readFileSync(new URL('../../desktop/engine-args.json', import.meta.url), 'utf8'));
    const after = (flag) => args[args.indexOf(flag) + 1];
    expect(after('-c')).toBe(String(NUM_CTX));
    expect(after('--reasoning')).toBe('off');
    // 생각 구간(<|channel>)이 없는 Gemma 4 템플릿이어야 첫 글자부터 스키마가 강제된다
    expect(after('--chat-template')).toMatch(/<\|turn>model\\n/);
    expect(after('--chat-template')).not.toContain('channel');
    expect(after('--host')).toBe('127.0.0.1');
    // 앞 요청의 캐시를 이어 쓰면 온도 0이어도 같은 문서의 탐지 결과가 달라진다
    expect(args).toContain('--no-cache-prompt');
  });
});
