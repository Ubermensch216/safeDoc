// PDF 가림의 픽셀 회귀시험: 결과 그림을 "가릴 글자를 처음부터 그리지 않은 PDF"와 비교한다.
// @napi-rs/canvas는 pdfjs-dist가 Node용으로 함께 설치하는 패키지다.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import {
  PDFDocument, PDFName, PDFRawStream, degrees, pushGraphicsState, popGraphicsState, beginText, endText,
  setFontAndSize, setTextMatrix, setCharacterSpacing, setWordSpacing, setCharacterSqueeze, showText,
  decodePDFRawStream,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { tokenFontBytes } from '../src/assets/tokenFont.js';
import { parsePdf, buildPdfResult, sliceGeometry } from '../src/parsers/pdf.js';

const INK = 128; // 이보다 어두우면 글자 획으로 본다
const SIZE = 14;

beforeAll(() => {
  const toBlob = (canvas) => new Blob([canvas.toBuffer('image/png')], { type: 'image/png' });
  vi.stubGlobal('document', {
    createElement: () => {
      const canvas = createCanvas(1, 1);
      canvas.toBlob = (done) => done(toBlob(canvas));
      return canvas;
    },
  });
  vi.stubGlobal('createImageBitmap', async (blob) => loadImage(Buffer.from(await blob.arrayBuffer())));
});
afterAll(() => vi.unstubAllGlobals());

/** parts를 이어 그리되 skip번째 조각은 자리만 비운다 */
async function makePdf(parts, { skip = -1, spacing = 0, word = 0, squeeze = 100, rotate = 0, crop = null, x = 60, y = 120, form = false } = {}) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(tokenFontBytes());
  const page = doc.addPage([420, 260]);
  const key = page.node.newFontDictionary('F', font.ref);
  const ops = [pushGraphicsState(), beginText(), setFontAndSize(key, SIZE), setCharacterSpacing(spacing), setWordSpacing(word), setCharacterSqueeze(squeeze)];
  let cursor = x;
  parts.forEach((part, i) => {
    ops.push(setTextMatrix(1, 0, 0, 1, cursor, y));
    if (i !== skip) ops.push(showText(font.encodeText(part)));
    cursor += (font.widthOfTextAtSize(part, SIZE) + spacing * [...part].length) * (squeeze / 100);
  });
  page.pushOperators(...ops, endText(), popGraphicsState());
  if (form) {
    const outer = await PDFDocument.create();
    const [embedded] = await outer.embedPdf(await doc.save());
    outer.addPage([420, 260]).drawPage(embedded, { x: 15, y: -20, xScale: 0.9, yScale: 0.9 });
    return (await outer.save()).buffer;
  }
  if (rotate) page.setRotation(degrees(rotate));
  if (crop) page.setCropBox(...crop);
  return (await doc.save()).buffer;
}

async function pixels(png) {
  const image = await loadImage(Buffer.from(png));
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  return { width: image.width, height: image.height, dark: (i) => data[i * 4 + 3] > 0 && data[i * 4] < INK };
}

async function redact(buffer, secret, replacementText = '') {
  const parsed = await parsePdf(buffer, { render: true });
  const start = parsed.text.indexOf(secret);
  expect(start).toBeGreaterThanOrEqual(0);
  return buildPdfResult(parsed, [{ start, end: start + secret.length, replacementText }]);
}

async function compare(parts, options = {}) {
  const secretIndex = 1;
  const blob = await redact(await makePdf(parts, options), parts[secretIndex].trim());
  // 결과 PDF는 글자 층이 없으므로 치환 문구를 비우면 E006이 된다. 그림만 꺼내 비교한다.
  const result = await PDFDocument.load(await blob.arrayBuffer());
  const actual = await pixels(await renderPage(await result.save()));
  const expected = await pixels(await renderPage(await makePdf(parts, { ...options, skip: secretIndex })));
  expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
  let leaked = 0;
  let damaged = 0;
  let kept = 0;
  for (let i = 0; i < actual.width * actual.height; i++) {
    if (expected.dark(i)) kept += 1;
    if (actual.dark(i) && !expected.dark(i)) leaked += 1;
    if (!actual.dark(i) && expected.dark(i)) damaged += 1;
  }
  expect(kept).toBeGreaterThan(100); // 남길 글자가 실제로 그려졌는지
  return { leaked, damaged };
}

async function renderPage(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes) });
  const page = await (await task.promise).getPage(1);
  const viewport = page.getViewport({ scale: 2 });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvasContext: canvas.getContext('2d'), viewport, intent: 'print' }).promise;
  await task.destroy();
  return canvas.toBuffer('image/png');
}

const NAME_LINE = ['Wide iii llll 성명 ', '주민이', ' 전화 010-1234-5678 iiii'];
const TIGHT_LINE = ['mmmmm 연락 iiiiiiii', '010-5678-1234', '번호 WWWW'];

describe('PDF 가림 픽셀', () => {
  it.each([
    ['비례폭 글자가 섞인 줄', NAME_LINE, {}],
    ['앞뒤 글자와 붙은 값', TIGHT_LINE, {}],
    ['자간이 넓은 줄', NAME_LINE, { spacing: 1 }],
    ['자간이 좁은 줄', NAME_LINE, { spacing: -0.4 }],
    ['장평 80%', NAME_LINE, { squeeze: 80 }],
    ['90도 돌린 쪽', NAME_LINE, { rotate: 90 }],
    ['180도 돌린 쪽', NAME_LINE, { rotate: 180 }],
    ['잘라내기 영역이 있는 쪽', NAME_LINE, { crop: [40, 60, 360, 120] }],
    ['양식 개체 안의 글자', NAME_LINE, { form: true }],
  ])('%s: 원문 획이 남지 않고 옆 글자가 잘리지 않는다', async (_name, parts, options) => {
    const { leaked, damaged } = await compare(parts, options);
    expect(leaked).toBe(0);
    expect(damaged).toBeLessThanOrEqual(6);
  });
});

describe('돌린 쪽의 글자 추출', () => {
  it.each([0, 90, 180, 270])('%i도 돌려도 같은 줄로 읽는다', async (rotate) => {
    const parsed = await parsePdf(await makePdf(NAME_LINE, { rotate }), { render: false });
    expect(parsed.text.replace(/ +/g, ' ').trim()).toBe(NAME_LINE.join('').trim());
  });
});

describe('PDF 세로쓰기', () => {
  // 세로 글꼴(Identity-V)의 한 줄을 그린다.
  async function makeVerticalPdf() {
    const doc = await PDFDocument.load(await makePdf(['주민이']));
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj.get?.(PDFName.of('Subtype')) === PDFName.of('Type0')) obj.set(PDFName.of('Encoding'), PDFName.of('Identity-V'));
    }
    return (await doc.save()).buffer;
  }

  it('세로로 쓴 값도 획이 남지 않는다', async () => {
    const source = await makeVerticalPdf();
    const inkOf = async (bytes) => {
      const image = await pixels(await renderPage(bytes));
      return Array.from({ length: image.width * image.height }, (_, i) => image.dark(i)).filter(Boolean).length;
    };
    expect(await inkOf(source.slice(0))).toBeGreaterThan(100);
    const blob = await redact(source, '주민이');
    expect(await inkOf(await blob.arrayBuffer())).toBe(0);
  });
});

describe('글자 위치를 확인하지 못한 조각', () => {
  it('일부만 가려야 해도 조각 전체를 가린다', () => {
    expect(sliceGeometry({ str: 'abcd', width: 40, charOffsets: null, wholeOnly: true }, 1, 2)).toEqual({ offset: 0, width: 40 });
  });
});

describe('PDF 치환 문구 글꼴', () => {
  it('크롬·엣지가 읽는 TrueType 글꼴로 넣는다', async () => {
    const blob = await redact(await makePdf(NAME_LINE), '주민이', '[성명_001]');
    const doc = await PDFDocument.load(await blob.arrayBuffer());
    const descriptors = doc.context.enumerateIndirectObjects()
      .map(([, obj]) => obj)
      .filter((obj) => obj.get?.(PDFName.of('Type')) === PDFName.of('FontDescriptor'));
    expect(descriptors).toHaveLength(1);
    const file = doc.context.lookup(descriptors[0].get(PDFName.of('FontFile2')));
    expect(file).toBeInstanceOf(PDFRawStream);
    // fontkit이 줄인 TrueType의 머리표는 'true', CFF는 'OTTO' 또는 1.0 헤더다
    expect(String.fromCharCode(...decodePDFRawStream(file).decode().slice(0, 4))).toBe('true');
  });
});
