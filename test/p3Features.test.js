// 보고서 로드맵 P3: 구형 HWP 읽기, 스캔 PDF 글자 인식 좌표 변환, AI 엔진 추상화, 되돌리기 병합

import { describe, it, expect, afterEach, vi } from 'vitest';
import { deflateSync, unzipSync, strFromU8 } from 'fflate';
import { parseHwp, readCfb, paraTextToString, buildHwpResult } from '../src/parsers/hwp.js';
import { parseDocument, analyze, buildResult } from '../src/core/analyzer.js';
import { applyToText } from '../src/core/deidentify.js';
import { WorkSession } from '../src/core/session.js';
import { resultFileName, detectDrmHeader } from '../src/core/fileManager.js';
import { ocrLinesToSegments } from '../src/parsers/ocr.js';
import { sliceGeometry, buildPdfResult } from '../src/parsers/pdf.js';
import { getBackend } from '../src/ai/backend.js';
import { mergeUndoSnapshot } from '../src/ui/reviewController.js';
import { REVIEW_STATES } from '../src/core/reviewState.js';
import { buildCfb, hwpRecord, paraText, hwpFileHeader, concat } from './helpers/cfb.js';

const PARA_TEXT = 67;
const PARA_HEADER = 66;

function makeHwp({ compressed = true, paragraphs, big = false, ...flags } = {}) {
  const records = paragraphs.map((p) => concat(hwpRecord(PARA_HEADER, new Uint8Array(22)), hwpRecord(PARA_TEXT, p)));
  let body = concat(...records);
  if (big) body = concat(body, hwpRecord(1, new Uint8Array(5000))); // 일반 섹터 경로 시험 (태그 1은 무시된다)
  const section = compressed ? deflateSync(body) : body;
  return buildCfb({
    FileHeader: hwpFileHeader({ compressed, ...flags }),
    'BodyText/Section0': section,
    PrvText: paraText('미리보기 홍길동 010-1234-5678'),
  });
}

describe('구형 HWP 5.0 (글자만 HWPX로)', () => {
  const paragraphs = [
    paraText('신청인 홍길동 (010-1234-5678)', [13]),
    // 확장 제어 문자(표 등)는 8글자를 차지한다 — 내용에 섞이면 안 된다
    paraText('담당: ', [11, 0x7462, 0x6c20, 0, 0, 0, 0, 11], '김담당', [9, 0, 0, 0, 0, 0, 0, 9], 'hong@example.com', [13]),
  ];

  it('OLE 복합 문서에서 압축된 본문 레코드의 글자를 읽는다', () => {
    const parsed = parseHwp(makeHwp({ paragraphs }).buffer);
    expect(parsed.format).toBe('hwp');
    expect(parsed.text).toBe('신청인 홍길동 (010-1234-5678)\n담당: 김담당\thong@example.com');
    expect(parsed.meta.textOnly).toBe(true);
    expect(parsed.hiddenItems.map((i) => i.key)).toEqual(['layout', 'preview']);
  });

  it('압축하지 않은 본문과 큰 스트림(일반 섹터)도 읽는다', () => {
    const parsed = parseHwp(makeHwp({ paragraphs, compressed: false, big: true }).buffer);
    expect(parsed.text).toContain('홍길동');
    expect(readCfb(makeHwp({ paragraphs, big: true })).paths.sort()).toEqual(['BodyText/Section0', 'FileHeader', 'PrvText']);
  });

  it('암호·배포용 문서는 거부한다', () => {
    expect(() => parseHwp(makeHwp({ paragraphs, password: true }).buffer)).toThrow();
    expect(() => parseHwp(makeHwp({ paragraphs, distribution: true }).buffer)).toThrow(/배포용/);
  });

  it('손상된 파일·순환 체인은 오류로 끝난다', () => {
    expect(() => parseHwp(new Uint8Array(600).buffer)).toThrow();
    const bytes = makeHwp({ paragraphs });
    // FAT 첫 항목들을 자기 자신으로 가리키게 만든다
    const dv = new DataView(bytes.buffer);
    for (let i = 1; i < 8; i++) dv.setUint32(512 + i * 4, i, true);
    expect(() => parseHwp(bytes.buffer)).toThrow();
  });

  it('제어 문자 표를 따른다', () => {
    expect(paraTextToString(paraText('a', [24], 'b', [31], 'c', [10]))).toBe('a-b c\n');
  });

  it('분석 → 비식별 → 결과는 원문 없는 HWPX이고 이름은 .hwpx', async () => {
    const file = { name: '민원.hwp', ext: 'hwp', size: 1, buffer: makeHwp({ paragraphs }).buffer };
    const parsed = await parseDocument(file);
    const candidates = analyze(parsed);
    const session = new WorkSession();
    for (const c of candidates) { c.selected = true; c.reviewState = REVIEW_STATES.PROCESS; }
    const { text, applied } = applyToText(parsed.text, candidates, session);
    expect(applied.length).toBeGreaterThanOrEqual(2);
    const blob = await buildResult(parsed, text, applied);
    const out = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const sec = strFromU8(out['Contents/section0.xml']);
    expect(sec).not.toContain('010-1234-5678');
    expect(sec).not.toContain('hong@example.com');
    expect(Object.keys(out)).not.toContain('Preview/PrvText.txt');
    expect(resultFileName('민원.hwp')).toBe('민원_비식별.hwpx');
    expect(resultFileName('민원.HWP')).toBe('민원_비식별.hwpx');
    expect(buildHwpResult(parsed, 'x').type).toBe('application/hwp+zip');
  });
});

describe('DRM 감지', () => {
  it('문서보안 표지가 있으면 이름을 돌려준다', () => {
    const enc = new TextEncoder();
    expect(detectDrmHeader(new Uint8Array([0x9b, 0x20, ...enc.encode('DRMONE  This Document')]))).toBe('DRMONE');
    expect(detectDrmHeader(enc.encode('PK\u0003\u0004 normal zip'))).toBe(null);
  });
});

describe('스캔 PDF 글자 인식 좌표', () => {
  it('그림 픽셀 좌표를 PDF 포인트(좌하단 원점)로 바꾸고 텍스트 오프셋을 이어 붙인다', () => {
    const lines = [
      [{ text: '성명', bbox: { x0: 100, y0: 200, x1: 160, y1: 240 } }, { text: '홍길동', bbox: { x0: 180, y0: 200, x1: 270, y1: 240 } }],
      [{ text: '010-1234-5678', bbox: { x0: 100, y0: 300, x1: 400, y1: 340 } }],
    ];
    const { text, segments } = ocrLinesToSegments(lines, { page: 0, pageHeight: 842, scale: 2, startOffset: 0 });
    expect(text).toBe('성명 홍길동\n010-1234-5678');
    const name = segments[1];
    expect(text.slice(name.globalStart, name.globalEnd)).toBe('홍길동');
    expect(name.x).toBe(90);
    expect(name.width).toBe(45);
    expect(name.fontH).toBe(20);
    // 가림 상자(아래 0.35·fontH ~ 위 1.15·fontH)가 글자 상자(842-120 ~ 842-100)를 덮는다
    const boxBottom = name.y - name.fontH * 0.35;
    const boxTop = boxBottom + name.fontH * 1.5;
    expect(boxBottom).toBeLessThanOrEqual(842 - 120);
    expect(boxTop).toBeGreaterThanOrEqual(842 - 100);
    expect(sliceGeometry(name, 1, 3)).toEqual({ offset: 15, width: 30 });
  });

  it('두 번째 페이지는 줄바꿈으로 이어 붙인다', () => {
    const { text, segments } = ocrLinesToSegments([[{ text: '김철수', bbox: { x0: 0, y0: 0, x1: 10, y1: 10 } }]], {
      page: 1, pageHeight: 100, scale: 2, startOffset: 5, separator: '\n',
    });
    expect(text).toBe('\n김철수');
    expect(segments[0].globalStart).toBe(6);
    expect(segments[0].page).toBe(1);
  });
});

describe('AI 엔진 추상화', () => {
  afterEach(() => { delete globalThis.LanguageModel; });

  it('Ollama는 로컬 http가 필요하고 크롬 내장 AI는 필요 없다', () => {
    expect(getBackend('ollama').needsLocalHttp).toBe(true);
    expect(getBackend('chrome').needsLocalHttp).toBe(false);
    expect(getBackend(undefined).kind).toBe('ollama');
  });

  it('크롬 내장 AI가 없으면 사용할 수 없다고 알린다', async () => {
    const r = await getBackend('chrome').checkAvailability({});
    expect(r.available).toBe(false);
  });

  it('크롬 내장 AI로 구조화 응답을 받아 같은 형식으로 돌려준다', async () => {
    const prompt = vi.fn(async () => JSON.stringify({ items: [{ value: '홍길동', type: 'PERSON_NAME', reason: '성명' }] }));
    const destroy = vi.fn();
    globalThis.LanguageModel = {
      availability: async () => 'available',
      create: vi.fn(async () => ({ prompt, destroy })),
    };
    const backend = getBackend('chrome');
    expect((await backend.checkAvailability({})).available).toBe(true);
    const r = await backend.detectChunk('신청인 홍길동');
    expect(r.items).toEqual([{ value: '홍길동', type: 'PERSON_NAME', reason: '성명' }]);
    expect(prompt.mock.calls[0][1].responseConstraint).toBeTruthy();
    expect(destroy).toHaveBeenCalled();
  });

  it('입력 한도 초과는 구간 나누기(overflow)로 알린다', async () => {
    globalThis.LanguageModel = {
      availability: async () => 'available',
      create: async () => ({ prompt: async () => { const e = new Error('x'); e.name = 'QuotaExceededError'; throw e; }, destroy() {} }),
    };
    await expect(getBackend('chrome').detectChunk('a')).rejects.toMatchObject({ kind: 'overflow' });
  });
});

describe('되돌리기 — 사람의 판단만 되돌리고 AI 작업은 유지', () => {
  const base = (id, start, extra = {}) => ({ id, start, end: start + 2, originalText: 'xx', type: 'PERSON_NAME', reviewState: REVIEW_STATES.PENDING, selected: false, ...extra });

  it('판단은 스냅샷으로, AI가 추가한 후보와 표시는 유지, 사람이 추가한 후보는 제거', () => {
    const snapshot = [base('a', 0), base('b', 10)];
    const current = [
      base('a', 0, { reviewState: REVIEW_STATES.PROCESS, selected: true, userModified: true, aiDisputed: { reason: 'r' } }),
      base('b', 10),
      base('ai-1', 20, { aiOnly: true, detectionMethod: 'AI' }),
      base('m-1', 30, { detectionMethod: 'MANUAL' }),
    ];
    const out = mergeUndoSnapshot(current, JSON.parse(JSON.stringify(snapshot)));
    expect(out.map((c) => c.id)).toEqual(['a', 'b', 'ai-1']);
    expect(out[0].reviewState).toBe(REVIEW_STATES.PENDING);
    expect(out[0].userModified).toBeUndefined();
    expect(out[0].aiDisputed).toEqual({ reason: 'r' });
  });

  it('AI가 넓혀 다시 미확인으로 돌린 후보는 좁은 범위의 판단으로 되돌리지 않는다', () => {
    const snapshot = [base('a', 0, { reviewState: REVIEW_STATES.PROCESS, selected: true })];
    const current = [base('a', 0, { end: 5, reviewState: REVIEW_STATES.PENDING, aiReopened: true })];
    const out = mergeUndoSnapshot(current, snapshot);
    expect(out[0].reviewState).toBe(REVIEW_STATES.PENDING);
    expect(out[0].end).toBe(5);
  });
});

describe('PDF 결과 — 페이지 그림 속 원문', () => {
  // 그림 위에 흰 상자만 덧그리면 그림을 꺼냈을 때 원문이 보인다.
  // 픽셀을 지울 수단(캔버스)이 없으면 결과를 만들지 않아야 한다.
  it('페이지 그림의 픽셀을 지울 수 없으면 결과 PDF를 만들지 않는다', async () => {
    const parsed = {
      pageSizes: [{ width: 100, height: 100 }],
      pageImages: [new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      segments: [{ page: 0, str: '홍길동', globalStart: 0, globalEnd: 3, x: 10, y: 50, width: 30, fontH: 10, angle: 0 }],
    };
    const applied = [{ start: 0, end: 3, replacementText: '[성명_001]' }];
    await expect(buildPdfResult(parsed, applied)).rejects.toMatchObject({ code: 'E008' });
  });
});
