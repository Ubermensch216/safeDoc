// PDF 입력 칸(양식)과 주석: 결과 그림에 그려지는 글자는 모두 탐지·가림 대상이어야 한다.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PDFDocument, PDFName, PDFString, PDFBool, StandardFonts, degrees } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { createCanvas } from '@napi-rs/canvas';
import { tokenFontBytes } from '../src/assets/tokenFont.js';
import { analyze } from '../src/core/analyzer.js';
import { parsePdf, buildPdfResult } from '../src/parsers/pdf.js';
import { compareInk, pixels, renderPage, stubBrowserCanvas } from './helpers/pdfPixels.js';

const PHONE = '010-1234-5678';
const EMAIL = 'field.lee@example.com';
const BOX = { x: 110, y: 150, width: 200, height: 22 };
const FLAG = { hidden: 2, print: 4 };

beforeAll(stubBrowserCanvas);
afterAll(() => vi.unstubAllGlobals());

/** 본문 두 줄과 아래쪽 '제외할 칸'이 있는 쪽을 만들고 draw로 칸·주석을 더한다 */
async function makePdf(draw, { rotate = 0, body = true } = {}) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([420, 260]);
  if (body) {
    page.drawText('Phone:', { x: 60, y: 156, size: 12, font });
    page.drawText('Body line kept WWW iii', { x: 60, y: 220, size: 12, font });
    const other = doc.getForm().createTextField('other');
    other.setText('keep this field');
    other.addToPage(page, { x: 60, y: 30, width: 200, height: 20, font });
  }
  await draw?.({ doc, page, font, form: doc.getForm() });
  if (rotate) page.setRotation(degrees(rotate));
  // 저장할 때 겉모양을 다시 만들지 않게 한다 (겉모양이 없거나 값과 다른 칸을 그대로 두려고)
  return (await doc.save({ updateFieldAppearances: false })).buffer;
}

function addAnnotation(doc, page, { subtype, rect, content = null, flags = FLAG.print, resources = {}, extra = {} }) {
  const [x0, y0, x1, y1] = rect;
  const dict = doc.context.obj({ Type: 'Annot', Subtype: subtype, Rect: rect, F: flags, ...extra });
  if (content !== null) {
    const stream = doc.context.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, x1 - x0, y1 - y0], Resources: resources });
    dict.set(PDFName.of('AP'), doc.context.obj({ N: doc.context.register(stream) }));
  }
  page.node.addAnnot(doc.context.register(dict));
}

const textField = (value, setup = () => {}, box = BOX) => ({ page, form, font }) => {
  const field = form.createTextField('secret');
  setup(field);
  field.setText(value);
  field.addToPage(page, { ...box, font, borderWidth: 0 });
};

const freeText = (value) => ({ doc, page, font }) => addAnnotation(doc, page, {
  subtype: 'FreeText', rect: [110, 150, 310, 172], resources: { Font: { F: font.ref } },
  content: `q 1 0 0 RG 0.5 0.5 199 21 re S Q BT /F 12 Tf 2 6 Td (${value}) Tj ET`,
  extra: { Contents: PDFString.of(value), DA: PDFString.of('/Helv 12 Tf 0 g') },
});

async function redact(buffer, secrets) {
  const parsed = await parsePdf(buffer, { render: true });
  const applied = secrets.map((secret) => {
    const start = parsed.text.indexOf(secret);
    expect(start, `${secret} / ${parsed.text}`).toBeGreaterThanOrEqual(0);
    return { start, end: start + secret.length, replacementText: '' };
  });
  const bytes = Buffer.from(await (await buildPdfResult(parsed, applied)).arrayBuffer());
  return { parsed, bytes };
}

async function measure(source, blank, secrets) {
  const { parsed, bytes } = await redact(source, secrets);
  const result = compareInk(await pixels(await renderPage(bytes)), await pixels(await renderPage(blank)));
  expect(result.kept).toBeGreaterThan(300); // 본문과 제외한 칸이 그대로 있는지
  return { parsed, bytes, ...result };
}

const itemOf = (parsed, key) => (parsed.hiddenItems || []).find((i) => i.key === key);

describe('입력 칸·주석의 글자 가림', () => {
  const comb = (f) => { f.setMaxLength(16); f.enableCombing(); };
  const needAppearances = (value) => ({ page, form, font }) => {
    textField(value)({ page, form, font });
    const { dict } = form.getTextField('secret').acroField.getWidgets()[0];
    dict.delete(PDFName.of('AP'));
    dict.delete(PDFName.of('MK')); // 테두리는 글자 높이에 닿아 함께 끊기므로 빼고 비교한다
    form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
  };
  const dropdown = (value) => ({ page, form, font }) => {
    const field = form.createDropdown('secret');
    field.addOptions(['none', EMAIL]);
    if (value) field.select(value);
    field.addToPage(page, { ...BOX, font, borderWidth: 0 });
  };
  const optionList = (value) => ({ page, form, font }) => {
    const field = form.createOptionList('secret');
    field.addOptions(value ? [value] : [' ']);
    field.addToPage(page, { ...BOX, font, borderWidth: 0 });
  };

  it.each([
    ['텍스트 칸', textField, PHONE, {}],
    ['글자별 칸(comb)', (v) => textField(v, comb), PHONE, {}],
    ['선택 상자', dropdown, EMAIL, {}],
    ['선택 목록', optionList, EMAIL, {}],
    ['FreeText 주석', freeText, PHONE, {}],
    ['90도 돌린 쪽', textField, PHONE, { rotate: 90 }],
    ['270도 돌린 쪽의 주석', freeText, PHONE, { rotate: 270 }],
    ['겉모양 스트림이 없는 칸', needAppearances, PHONE, {}],
  ])('%s: 값을 찾고, 가린 뒤 획이 남지 않는다', async (_name, build, value, options) => {
    const { parsed, bytes, leaked, damaged } = await measure(
      await makePdf(build(value), options), await makePdf(build(''), options), [value],
    );
    expect(parsed.text).toContain(`Phone: ${value}`); // 칸 앞의 라벨과 같은 줄
    expect(parsed.text).toContain('keep this field');
    expect(leaked).toBe(0);
    expect(damaged).toBeLessThanOrEqual(6);
    expect(bytes.includes(value)).toBe(false);
  });

  it('여러 줄 칸: 줄마다 찾고 가린다', async () => {
    const box = { ...BOX, y: 100, height: 72 };
    const build = (value) => textField(value, (f) => f.enableMultiline(), box);
    const { leaked, damaged } = await measure(
      await makePdf(build(`${PHONE}\n${EMAIL}`)), await makePdf(build('')), [PHONE, EMAIL],
    );
    expect(leaked).toBe(0);
    expect(damaged).toBeLessThanOrEqual(6);
  });

  it('칸의 값이 규칙 탐지 후보가 된다', async () => {
    const result = await analyze(await parsePdf(await makePdf(textField(EMAIL)), { render: false }), []);
    const candidates = Array.isArray(result) ? result : result.candidates;
    expect(candidates.map((c) => c.originalText)).toContain(EMAIL);
  });

  it('글자 위치를 믿을 수 없으면(세로쓰기) 주석 영역 전체를 지운다', async () => {
    const vertical = (value) => async ({ doc, page }) => {
      const font = await doc.embedFont(tokenFontBytes());
      const hex = font.encodeText('주민이').toString();
      await font.embed();
      doc.context.lookup(font.ref).set(PDFName.of('Encoding'), PDFName.of('Identity-V'));
      addAnnotation(doc, page, {
        subtype: 'FreeText', rect: [110, 90, 150, 172], resources: { Font: { F: font.ref } },
        content: value ? `BT /F 14 Tf 20 78 Td ${hex} Tj ET` : ' ',
      });
    };
    const { leaked, damaged } = await measure(await makePdf(vertical(true)), await makePdf(vertical(false)), ['주민이']);
    expect(leaked).toBe(0);
    expect(damaged).toBeLessThanOrEqual(6);
  });
});

describe('본문 사이에 넣는 자리', () => {
  const field = (name, value, x, y, width = 60) => ({ page, form, font }) => {
    const f = form.createTextField(name);
    f.setText(value);
    f.addToPage(page, { x, y, width, height: 16, font, borderWidth: 0 });
  };
  const textOf = async (...draws) => {
    const source = await makePdf(async (ctx) => { for (const draw of draws) await draw(ctx); }, { body: false });
    return (await parsePdf(source, { render: false })).text.replace(/[ _]+/g, ' ');
  };
  const label = (str, x, y) => ({ page, font }) => page.drawText(str, { x, y, size: 10, font });

  it('한 줄에 라벨이 여럿이면 각 라벨 뒤에 넣는다', async () => {
    expect(await textOf(
      label('Name: ______________ Tel: ______________ end', 20, 200),
      field('tel', '010-1234-5678', 150, 197), field('name', 'Alice', 55, 197),
    )).toBe('Name: Alice Tel: 010-1234-5678 end');
  });

  it('칸이 여러 개여도 저장된 순서와 상관없이 제자리에 넣는다', async () => {
    expect(await textOf(
      label('A: ________ B: ________ C: ________ end', 20, 200),
      field('a', '11', 40, 197, 30), field('b', '22', 105, 197, 30), field('c', '33', 170, 197, 30),
    )).toBe('A: 11 B: 22 C: 33 end');
  });

  it('라벨이 위에 있으면 바로 다음 줄에 넣는다', async () => {
    expect(await textOf(label('Name', 20, 220), label('Footer', 20, 40), field('name', 'Alice', 20, 200)))
      .toBe('Name\nAlice\nFooter');
  });

  it('칸마다 숫자가 하나씩이면 한 값으로 잇는다', async () => {
    expect(await textOf(label('No.', 20, 200), ...[...'900101'].map((d, i) => field(`d${i}`, d, 50 + i * 14, 197, 12))))
      .toBe('No. 900101');
  });

  it('체크 표시는 글자로 넣지 않는다', async () => {
    expect(await textOf(label('Agree', 40, 200), ({ page, form }) => {
      const box = form.createCheckBox('agree');
      box.check();
      box.addToPage(page, { x: 20, y: 198, width: 12, height: 12 });
    })).toBe('Agree');
  });
});

describe('본문 글자가 없는 쪽', () => {
  const scan = async ({ doc, page }) => {
    const canvas = createCanvas(840, 520);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 840, 520);
    ctx.fillStyle = '#000'; ctx.fillRect(100, 40, 200, 30);
    page.drawImage(await doc.embedPng(canvas.toBuffer('image/png')), { x: 0, y: 0, width: 420, height: 260 });
  };

  it('입력 칸만 있는 PDF는 글자 인식 없이 처리한다', async () => {
    const ocr = vi.fn();
    const parsed = await parsePdf(await makePdf(textField(PHONE), { body: false }), { render: true, ocr });
    expect(parsed.text).toBe(PHONE);
    expect(ocr).not.toHaveBeenCalled();
    expect(parsed.meta.ocr).toBe(false);
  });

  it('스캔 그림 위의 입력 칸: 그림은 글자 인식으로, 칸은 값 그대로 읽는다', async () => {
    const source = await makePdf(async (ctx) => { await scan(ctx); textField(PHONE)(ctx); }, { body: false });
    const scanOnly = await makePdf(scan, { body: false });
    let seen = null;
    const ocr = async (png) => { seen = png; return [[{ text: 'Scanned', bbox: { x0: 100, y0: 40, x1: 300, y1: 70 } }]]; };
    const parsed = await parsePdf(source.slice(0), { render: true, ocr });
    expect(parsed.text).toBe(`Scanned\n${PHONE}`);
    expect(parsed.meta.ocr).toBe(true);
    // 칸의 글자를 두 번 읽지 않도록 칸을 뺀 그림을 인식한다
    expect(compareInk(await pixels(seen), await pixels(await renderPage(scanOnly))).leaked).toBe(0);
    await expect(parsePdf(source, { render: true, ocr: null })).rejects.toMatchObject({ code: 'E006' });
  });

  it('글자가 든 쪽과 섞인 스캔 쪽을 읽지 못하면 직접 확인하라고 알린다', async () => {
    const source = await makePdf(async ({ doc }) => scan({ doc, page: doc.addPage([420, 260]) }));
    expect(itemOf(await parsePdf(source, { render: true, ocr: null }), 'unreadPages')).toMatchObject({ count: 1, status: 'manual' });
  });
});

describe('글자로 읽지 못하는 것과 그려지지 않는 것', () => {
  it('도장·필기처럼 글자가 없는 주석은 직접 확인 필요로 알린다', async () => {
    const parsed = await parsePdf(await makePdf(({ doc, page }) => {
      const curve = '0 0 m 10 30 20 -10 40 15 c S';
      addAnnotation(doc, page, { subtype: 'Stamp', rect: [300, 60, 360, 100], content: curve });
      addAnnotation(doc, page, { subtype: 'Ink', rect: [300, 110, 360, 140], content: curve, extra: { InkList: [[300, 110, 360, 140]] } });
      addAnnotation(doc, page, { subtype: 'Square', rect: [10, 10, 50, 50], content: '1 1 30 30 re S' });
    }), { render: true });
    expect(itemOf(parsed, 'drawings')).toMatchObject({ count: 2, status: 'manual' });
  });

  it('도장에 보이는 글자는 읽고, 같은 내용의 메모는 숨은 값으로 치지 않는다', async () => {
    const parsed = await parsePdf(await makePdf(({ doc, page, font }) => addAnnotation(doc, page, {
      subtype: 'Stamp', rect: [300, 60, 400, 90], resources: { Font: { F: font.ref } },
      content: 'BT /F 12 Tf 5 8 Td (APPROVED) Tj ET', extra: { Contents: PDFString.of('Approved') },
    })), { render: false });
    expect(parsed.text).toContain('APPROVED');
    expect(parsed.hiddenItems).toEqual([]);
  });

  it('기호 글꼴 한 글자로 그린 체크 표시는 본문에 넣지 않는다', async () => {
    const parsed = await parsePdf(await makePdf(({ doc, page, font, form }) => {
      const box = form.createCheckBox('agree');
      box.check();
      box.addToPage(page, { x: 20, y: 198, width: 12, height: 12 });
      const [widget] = box.acroField.getWidgets();
      const mark = doc.context.stream('BT /F 10 Tf 1 1 Td (3) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 12, 12], Resources: { Font: { F: font.ref } } });
      widget.dict.set(PDFName.of('AP'), doc.context.obj({ N: { [box.acroField.getValue().decodeText()]: doc.context.register(mark) } }));
    }), { render: false });
    expect(parsed.text).toBe('Phone:\nBody line kept WWW iii\nkeep this field');
  });

  it('본문의 그림도 직접 확인 필요로 알린다', async () => {
    const parsed = await parsePdf(await makePdf(async ({ doc, page }) => {
      const canvas = createCanvas(20, 20);
      canvas.getContext('2d').fillRect(0, 0, 20, 20);
      page.drawImage(await doc.embedPng(canvas.toBuffer('image/png')), { x: 340, y: 200, width: 20, height: 20 });
    }), { render: true });
    expect(itemOf(parsed, 'images')).toMatchObject({ count: 1, status: 'manual' });
  });

  it('숨은 칸·메모·겉모양과 다른 값은 결과에 새지 않고 목록에 표시한다', async () => {
    const source = await makePdf((ctx) => {
      const { doc, page, form, font } = ctx;
      textField('shown value')(ctx);
      form.getTextField('secret').acroField.dict.set(PDFName.of('V'), PDFString.of('other@example.com'));
      const hidden = form.createTextField('hidden');
      hidden.setText('hidden@example.com');
      hidden.addToPage(page, { x: 60, y: 60, width: 200, height: 20, font });
      hidden.acroField.getWidgets()[0].dict.set(PDFName.of('F'), doc.context.obj(FLAG.hidden | FLAG.print));
      addAnnotation(doc, page, { subtype: 'Text', rect: [10, 10, 30, 30], extra: { Contents: PDFString.of('memo@example.com') } });
    });
    const { parsed, bytes } = await redact(source, ['shown value']);
    expect(parsed.text).not.toMatch(/(?:other|hidden|memo)@example\.com/);
    expect(bytes.toString('latin1')).not.toMatch(/(?:other|hidden|memo)@example\.com/);
    expect(itemOf(parsed, 'unseen')).toMatchObject({ count: 3, status: 'handled' });
  });

  it('원본 화면에는 보이지만 결과에서 빠지는 칸은 직접 확인 필요로 알린다', async () => {
    const parsed = await parsePdf(await makePdf((ctx) => {
      textField(PHONE)(ctx);
      ctx.form.getTextField('secret').acroField.getWidgets()[0].dict.set(PDFName.of('F'), ctx.doc.context.obj(0));
    }), { render: true });
    expect(itemOf(parsed, 'omitted')).toMatchObject({ count: 1, status: 'manual' });
  });

  it('입력 칸과 주석이 없는 PDF에는 점검 항목이 생기지 않는다', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 200]).drawText('plain text');
    expect((await parsePdf((await doc.save()).buffer, { render: true })).hiddenItems).toEqual([]);
  });

  const withXfa = (fields) => ({ doc, form }) => {
    form.acroForm.dict.set(PDFName.of('XFA'), doc.context.register(doc.context.stream('<xdp:xdp/>')));
    if (!fields) form.acroForm.dict.set(PDFName.of('Fields'), doc.context.obj([]));
  };

  it('XFA만 있는 양식은 처리하지 않고 이유를 알린다', async () => {
    await expect(parsePdf(await makePdf(withXfa(false)), { render: true }))
      .rejects.toMatchObject({ code: 'E006', message: expect.stringContaining('XFA') });
  });

  it('일반 입력 칸이 함께 있는 XFA 양식은 처리하고 XFA 데이터는 뺐다고 알린다', async () => {
    const parsed = await parsePdf(await makePdf(withXfa(true)), { render: true });
    expect(parsed.text).toContain('keep this field');
    expect(itemOf(parsed, 'xfa')).toMatchObject({ count: 1, status: 'handled' });
  });
});
