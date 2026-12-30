// 글꼴이 들어 있지 않은 PDF: PC의 대체 글꼴로 그려져 획이 PDF에 적힌 글자 폭을 벗어나도 남지 않아야 한다.
// 폭 표를 실제보다 좁게 적어, 어떤 대체 글꼴로 그려도 획이 폭을 벗어나게 만든다.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { parsePdf, buildPdfResult } from '../src/parsers/pdf.js';
import { compareInk, pixels, renderPage, stubBrowserCanvas } from './helpers/pdfPixels.js';

const SECRET = '010-1234-5678';
const SIZE = 14;
const NARROW = 0.3; // 숫자의 실제 폭은 대개 글자 크기의 0.5배가 넘는다
const STANDARD = 'ArialMT'; // pdf.js가 폭을 맞추지 않고 그리는 이름
const UNKNOWN = 'NoSuchFontXYZ'; // pdf.js가 PDF의 폭에 맞춰 그리는 이름

beforeAll(stubBrowserCanvas);
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllGlobals());

const hex = (s) => `<${[...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`;

function addFont(ctx, name, width, chars) {
  const map = chars.map((c) => `${hex(c)} ${hex(c)}`).join('\n');
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T def /CMapType 2 def
1 begincodespacerange <0000> <FFFF> endcodespacerange ${chars.length} beginbfchar\n${map}\nendbfchar endcmap end end`;
  const descriptor = ctx.register(ctx.obj({
    Type: 'FontDescriptor', FontName: name, Flags: 4, FontBBox: [0, -200, 1000, 900], ItalicAngle: 0, Ascent: 900, Descent: -200, CapHeight: 700, StemV: 80,
  }));
  const descendant = ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'CIDFontType2', BaseFont: name, FontDescriptor: descriptor, DW: width * 1000, CIDToGIDMap: 'Identity',
    CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
  }));
  return ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type0', BaseFont: name, Encoding: 'Identity-H', DescendantFonts: [descendant], ToUnicode: ctx.register(ctx.stream(cmap)),
  }));
}

/** 앞글 + 값 + 뒷글 한 줄. withSecret이 false면 값의 자리만 비운다 */
async function makePdf({ name, width = NARROW, before = '', after = '', skew = 0, annotation = false }, withSecret) {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const page = doc.addPage([420, 200]);
  const font = addFont(ctx, name, width, [...new Set(before + SECRET + after)]);
  const at = (count, x, y, str) => (str ? `1 0 ${skew} 1 ${x + count * width * SIZE} ${y} Tm ${hex(str)} Tj ` : '');
  const line = (x, y) => (withSecret
    ? at(0, x, y, before + SECRET + after)
    : at(0, x, y, before) + at(before.length + SECRET.length, x, y, after));
  const draw = (x, y) => `BT /F ${SIZE} Tf ${line(x, y)}ET `;
  page.node.setFontDictionary(PDFName.of('F'), font);
  // 아래의 검은 상자: 남겨야 할 그림이 그대로인지 보는 기준
  page.node.addContentStream(ctx.register(ctx.stream(`40 20 40 20 re f ${annotation ? '' : draw(60, 120)}`)));
  if (annotation) {
    const form = ctx.register(ctx.stream(draw(4, 8), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 26], Resources: { Font: { F: font } } }));
    page.node.addAnnot(ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'FreeText', Rect: [60, 112, 360, 138], F: 4, AP: { N: form } })));
  }
  return (await doc.save()).buffer;
}

async function leakOf(options) {
  const parsed = await parsePdf(await makePdf(options, true), { render: true });
  const start = parsed.text.indexOf(SECRET);
  expect(start, parsed.text).toBeGreaterThanOrEqual(0);
  const result = await buildPdfResult(parsed, [{ start, end: start + SECRET.length, replacementText: '' }]);
  const { leaked, kept } = compareInk(
    await pixels(await renderPage(await result.arrayBuffer())), await pixels(await renderPage(await makePdf(options, false))),
  );
  expect(kept).toBeGreaterThan(1000);
  return { leaked, parsed };
}

describe('대체 글꼴로 그려지는 글자의 가림', () => {
  it.each([
    ['본문 끝의 값', { name: STANDARD, before: 'ID ' }],
    ['앞뒤 글자와 붙은 값', { name: STANDARD, before: 'x', after: 'x' }],
    ['주석의 값', { name: STANDARD, annotation: true }],
    ['PDF의 폭에 맞춰 좁혀 그리는 글꼴', { name: UNKNOWN, before: 'x', after: 'x' }],
    ['기울여 쓴 값', { name: UNKNOWN, width: 0.6, before: 'x', after: 'x', skew: 0.4 }],
  ])('%s: 획이 남지 않는다', async (_name, options) => {
    expect((await leakOf(options)).leaked).toBe(0);
  });

  it('글자를 하나씩 맞추지 못한 조각도 획이 남지 않는다', async () => {
    const { leaked, parsed } = await leakOf({ name: STANDARD, before: 'שלום ' }); // 읽는 순서가 그리는 순서와 반대다
    expect(parsed.segments[0].charOffsets).toBeNull();
    expect(leaked).toBe(0);
  });

  it('글꼴 다듬기가 꺼져 넓은 글자를 좁히지 않는 PC에서도 획이 남지 않는다', async () => {
    const proto = Object.getPrototypeOf(createCanvas(1, 1).getContext('2d'));
    const original = proto.getImageData;
    vi.spyOn(proto, 'getImageData').mockImplementation(function read(x, y, w, h) {
      const image = original.call(this, x, y, w, h);
      // pdf.js와 앱이 글꼴 다듬기 여부를 보는 10×10 그림에서만 중간 밝기를 없앤다
      if (w === 10 && h === 10) for (let i = 3; i < image.data.length; i += 4) image.data[i] = image.data[i] > 127 ? 255 : 0;
      return image;
    });
    expect((await leakOf({ name: UNKNOWN, before: 'x', after: 'x' })).leaked).toBe(0);
  });
});
