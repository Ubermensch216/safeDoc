// PDF 처리 (기술명세서 Ⅳ-7)
// 원문 텍스트 레이어가 남지 않도록 각 페이지를 이미지로 렌더링한 뒤,
// 개인정보 영역을 불투명 처리하고 그 위에 치환 토큰을 그려 새 PDF를 생성한다.
// (흰 사각형만 덮는 방식은 원문이 내부에 남으므로 사용하지 않는다)

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, rgb, degrees } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { tokenFontBytes } from '../assets/tokenFont.js';
import { AppError } from '../core/errors.js';
import { ocrLinesToSegments } from './ocr.js';
import { alignGlyphs, collectDrawn, inkWithin } from './pdfGlyphs.js';
import { createInkMeter } from './pdfInk.js';
import {
  acrossOf, alongOf, annotationLines, inspectAnnotation, placeAnnotations, toHiddenItems,
} from './pdfForms.js';

const MAX_PAGES = 500; // 기술명세서 Ⅺ-3 처리 한도
const RENDER_SCALE = 2; // 페이지 이미지 해상도 배율

// 브라우저에서는 인라인 Worker 사용 (단일 HTML 배포, 기술명세서 Ⅺ-1)
let workerReady = null;
function ensureWorker() {
  if (typeof window === 'undefined') return Promise.resolve(); // Node(시험) 환경은 내장 처리
  if (!workerReady) {
    workerReady = import('pdfjs-dist/legacy/build/pdf.worker.mjs?worker&inline')
      .then(({ default: PdfWorker }) => {
        pdfjsLib.GlobalWorkerOptions.workerPort = new PdfWorker();
      });
  }
  return workerReady;
}

// 그림 해독기(JBIG2·JPEG2000) 위치 — http(s)로 열었을 때 결과물 옆 pdfjs/ 폴더
function pdfWasmUrl() {
  if (typeof window === 'undefined' || !/^https?:$/.test(window.location.protocol)) return undefined;
  return new URL('pdfjs/', window.location.href).href;
}

// 그림 해독에 실패하면 pdf.js가 끝내 그리지 못하고 멈출 수 있다. 무한 대기 대신 오류로 끝낸다.
const RENDER_TIMEOUT_MS = 60000;
function withRenderTimeout(promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AppError('E005', 'PDF 페이지를 그리지 못했습니다. 이 PDF의 그림 압축 방식은 현재 실행 환경에서 해독할 수 없습니다(start.bat으로 열면 해독기를 쓸 수 있습니다).')), RENDER_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

// 같은 줄 판정 임계값(pt)
const LINE_TOLERANCE = 2.5;
const SAME_ANGLE_COS = 0.9999; // 각도 차 약 0.8도. cos로 비교해 180도와 -180도를 같게 본다
const WORD_GAP = 1.0;
const MIN_OUTLINE_CURVES = 10; // 이보다 곡선이 많으면 글자를 윤곽선으로 그린 쪽일 수 있다

// 결과 그림과 같은 조건(print)으로 그려지는 글자·그림을 본문과 주석별로 모은다.
// 실패하면 null이고, 그 쪽은 조각 전체를 가리며 직접 확인하라고 알린다.
async function pageDrawings(page, baseMatrix) {
  try {
    const opList = await withRenderTimeout(page.getOperatorList({ intent: 'print' }));
    const fonts = await withRenderTimeout(loadFonts(page, opList));
    return collectDrawn(opList, baseMatrix, (name) => fonts.get(name), createInkMeter());
  } catch {
    return null;
  }
}

// 쪽에서 쓰는 글꼴을 준비될 때까지 기다려 모은다. 준비 전에는 글꼴의 방향·크기와 획의 범위를 알 수 없다.
async function loadFonts(page, { fnArray, argsArray }) {
  const { OPS } = pdfjsLib;
  const names = new Set(fnArray.flatMap((fn, i) => {
    if (fn === OPS.setFont) return [argsArray[i][0]];
    return fn === OPS.setGState ? argsArray[i][0].filter(([key]) => key === 'Font').map(([, value]) => value[0]) : [];
  }));
  return new Map(await Promise.all([...names].map((name) => new Promise((resolve) => {
    page.commonObjs.get(name, (font) => resolve([name, font]));
  }))));
}

// 쪽을 PNG로 그린다 (원문 텍스트 레이어 제거용)
async function renderPng(page, options = {}) {
  const canvas = document.createElement('canvas');
  const viewport = page.getViewport({ scale: RENDER_SCALE });
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  // intent 'print': 화면용(display) 렌더링은 requestAnimationFrame에 맞춰 진행되어
  // 탭이 가려지면 멈춘다. 인쇄용 경로는 그렇지 않고, 결과물에도 인쇄되는 모습이 맞다.
  const task = page.render({ canvasContext: canvas.getContext('2d'), viewport, intent: 'print', ...options });
  try {
    await withRenderTimeout(task.promise);
  } catch (err) {
    task.cancel();
    throw err;
  }
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  canvas.width = 0; // 메모리 해제
  canvas.height = 0;
  return bytes;
}

// 본문 글자를 줄·낱말 구분자와 함께 조각으로 만든다
function bodyPieces(content, glyphs, toPage) {
  const unit = Math.hypot(toPage[0], toPage[1]);
  const pieces = [];
  let glyphIndex = 0;
  let prev = null;
  for (const item of content.items) {
    if (!item.str || item.str.length === 0) continue;
    const vertical = content.styles?.[item.fontName]?.vertical;
    const seg = itemGeometry(item, vertical, toPage, unit);
    const aligned = vertical ? null : alignGlyphs(seg, glyphs, glyphIndex) || alignGlyphs(seg, glyphs, 0);
    if (aligned) glyphIndex = aligned.next;
    // 글자가 진행하는 방향(across: 줄 위치, along: 줄 안의 위치)을 기준으로 줄을 나눈다. 돌린 글자도 한 줄로 읽는다.
    const sameLine = prev && Math.cos(seg.angle - prev.angle) > SAME_ANGLE_COS
      && Math.abs(acrossOf(seg) - acrossOf(prev)) <= LINE_TOLERANCE;
    // 세그먼트 구분자: 줄이 바뀌면 줄바꿈, 같은 줄에서 간격이 있으면 공백
    let sep = '\n';
    if (sameLine) sep = alongOf(seg) - (alongOf(prev) + prev.width) > WORD_GAP ? ' ' : '';
    const position = aligned
      ? { charOffsets: aligned.offsets, charInks: aligned.inks }
      : { charOffsets: null, inkRange: vertical ? null : inkWithin(seg, glyphs) };
    pieces.push({ seg: { ...seg, ...position }, sep });
    prev = seg;
  }
  return pieces;
}

// 글자 인식 결과를 본문 조각과 같은 형태로 바꾼다
async function ocrPieces(ocr, image, pageIndex, pageHeight) {
  const { text, segments } = ocrLinesToSegments(await ocr(image, pageIndex), { page: pageIndex, pageHeight, scale: RENDER_SCALE });
  return segments.map((seg, i) => ({ seg, sep: i ? text.slice(segments[i - 1].globalEnd, seg.globalStart) : '\n' }));
}

// 한 쪽에서 글자 조각과 점검 결과를 모은다
async function readPage(page, pageIndex) {
  const { width, height, transform } = page.getViewport({ scale: 1 });
  // 쪽 회전(/Rotate)과 잘라내기 영역(CropBox)을 반영해 보이는 쪽 좌표(왼쪽 아래 원점)로 맞춘다.
  // 맞추지 않으면 가림 상자가 글자와 다른 자리에 놓인다.
  const toPage = pdfjsLib.Util.transform([1, 0, 0, -1, 0, height], transform);
  const content = await page.getTextContent();
  const drawn = await pageDrawings(page, toPage);
  const info = await page.getAnnotations({ intent: 'any' }).catch(() => null);
  const annotations = new Map((info || []).map((a) => [a.id, a]));
  const groups = drawn?.annotations || new Map();
  const pieces = bodyPieces(content, drawn?.body.glyphs || [], toPage);
  const hasBodyText = pieces.some(({ seg }) => seg.str.trim());
  return {
    index: pageIndex,
    size: { width, height },
    pieces,
    hasBodyText,
    blocks: [...groups].map(([id, group]) => annotationLines(group, annotations.get(id))),
    drawsAnnotations: !drawn || groups.size > 0,
    looksScanned: !hasBodyText && Boolean(drawn) && (drawn.body.images > 0 || drawn.body.curves > MIN_OUTLINE_CURVES),
    images: drawn?.body.images || 0,
    isUnread: !drawn && (!info || info.length > 0),
    findings: [...new Set([...annotations.keys(), ...groups.keys()])]
      .flatMap((id) => inspectAnnotation(annotations.get(id) || {}, groups.get(id))),
  };
}

// 세그먼트 일부가 차지하는 시작 거리와 폭을 계산한다.
// charOffsets가 있으면 실제 글자 위치를, 없으면 길이 비례 추정값을 사용한다.
// 추정값은 치환 문구를 놓을 자리로만 쓴다. 지울 범위는 redactionBoxes가 정한다.
export function sliceGeometry(seg, from, to) {
  const len = seg.str.length || 1;
  const safeFrom = Math.max(0, Math.min(len, from));
  const safeTo = Math.max(safeFrom, Math.min(len, to));
  const offsets = seg.charOffsets;
  if (Array.isArray(offsets) && offsets.length === len + 1) {
    return { offset: offsets[safeFrom], width: offsets[safeTo] - offsets[safeFrom] };
  }
  return {
    offset: seg.width * (safeFrom / len),
    width: seg.width * ((safeTo - safeFrom) / len),
  };
}

// 텍스트 조각의 위치·방향·크기 (보이는 쪽 좌표)
function itemGeometry(item, vertical, toPage, unit) {
  const m = pdfjsLib.Util.transform(toPage, item.transform);
  const fontH = Math.hypot(m[2], m[3]) || item.height * unit || 10;
  const angle = Math.atan2(m[1], m[0]);
  if (!vertical) return { str: item.str, x: m[4], y: m[5], width: item.width * unit, fontH, angle };
  // 세로쓰기: 글자 칸의 위쪽 가운데에서 아래로 진행한다. 진행 방향을 가로로 보고,
  // 상자(기준선 아래 0.35 ~ 위 1.15)가 칸 가운데에 오도록 0.4만큼 옮긴다.
  const down = angle - Math.PI / 2;
  const shift = fontH * 0.4;
  return {
    str: item.str, x: m[4] + Math.sin(down) * shift, y: m[5] - Math.cos(down) * shift,
    width: item.height * unit, fontH, angle: down,
  };
}

/**
 * @param {Object} options
 * @param {Function} [options.ocr] 텍스트 레이어가 없을 때 쓸 글자 인식 함수 (pngBytes, pageIndex) → 줄 목록
 * @param {Function} [options.onOcrProgress] (done, total)
 */
export async function parsePdf(buffer, { render = typeof document !== 'undefined', ocr = null, onOcrProgress = null } = {}) {
  await ensureWorker();

  let doc;
  let loadingTask;
  try {
    loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer), wasmUrl: pdfWasmUrl() });
    doc = await loadingTask.promise;
  } catch (e) {
    if (e?.name === 'PasswordException') throw new AppError('E004');
    throw new AppError('E005');
  }

  if (doc.numPages > MAX_PAGES) throw new AppError('E002', `PDF 페이지 수가 한도(${MAX_PAGES}쪽)를 초과했습니다.`);

  try {
    const { info } = await doc.getMetadata();
    if (info?.IsXFAPresent && !info.IsAcroFormPresent) {
      throw new AppError('E006', 'XFA 형식의 양식입니다. Adobe Acrobat Reader에서 열어 PDF로 인쇄한 파일을 사용해 주십시오.');
    }
    return await readDocument(doc, { hasXfa: Boolean(info?.IsXFAPresent), render, ocr, onOcrProgress });
  } finally {
    await loadingTask.destroy();
  }
}

async function readDocument(doc, { hasXfa, render, ocr, onOcrProgress }) {
  const pages = [];
  const pageImages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const read = await readPage(page, p - 1);
    const image = render ? await renderPng(page) : null;
    // 칸의 글자는 이미 읽었으므로, 글자 인식에는 칸과 주석을 뺀 그림을 쓴다
    const needsClean = image && ocr && !read.hasBodyText && read.drawsAnnotations;
    const scanImage = needsClean ? await renderPng(page, { annotationMode: pdfjsLib.AnnotationMode.DISABLE }) : image;
    pages.push({ ...read, scanImage: read.hasBodyText ? null : scanImage });
    pageImages.push(image);
    page.cleanup();
  }

  const recognized = await recognizeScans(pages, { ocr: render ? ocr : null, offerOcr: ocr === null && render, onOcrProgress });

  let text = '';
  const segments = [];
  for (const page of pages) {
    for (const { seg, sep } of placeAnnotations(recognized.pieces.get(page.index) || page.pieces, page.blocks)) {
      text += text.length > 0 ? sep : '';
      segments.push({ ...seg, page: page.index, globalStart: text.length, globalEnd: text.length + seg.str.length });
      text += seg.str;
    }
  }
  if (text.trim().length === 0) {
    throw new AppError('E006', '스캔 문서에서 글자를 읽지 못했습니다. 해상도가 낮거나 손글씨일 수 있습니다.');
  }

  const findings = pages.flatMap((page) => page.findings);
  const countOf = (key) => findings.filter((f) => f === key).length;
  const unread = pages.filter((page) => page.isUnread || (page.looksScanned && !recognized.pieces.has(page.index)));
  const hiddenItems = toHiddenItems({
    unreadPages: unread.length,
    drawings: countOf('drawings'),
    images: pages.filter((page) => page.hasBodyText).reduce((n, page) => n + page.images, 0),
    omitted: countOf('omitted'),
    unseen: countOf('unseen'),
    xfa: hasXfa ? 1 : 0,
  });

  return {
    format: 'pdf',
    text,
    segments,
    pageSizes: pages.map((page) => page.size),
    pageImages,
    hiddenItems,
    meta: { pageCount: pages.length, charCount: text.length, ocr: recognized.pieces.size > 0 },
  };
}

// 스캔 쪽: 렌더링한 페이지 그림에서 글자를 읽어 같은 조각 구조로 만든다.
// 결과 PDF는 원래부터 그림만 쓰므로(텍스트 레이어 없음) 그대로 가림 처리된다.
async function recognizeScans(pages, { ocr, offerOcr, onOcrProgress }) {
  const hasText = pages.some((page) => page.hasBodyText || page.blocks.some((block) => block.length > 0));
  const targets = hasText ? pages.filter((page) => page.looksScanned) : pages;
  const pieces = new Map();
  if (targets.length === 0) return { pieces };
  if (!ocr) {
    // 본문 글자가 든 쪽이 있으면 처리하되, 읽지 못한 쪽은 직접 확인하라고 알린다
    if (pages.some((page) => page.hasBodyText)) return { pieces };
    throw new AppError('E006', offerOcr
      ? '텍스트 레이어가 없는 PDF(스캔 문서)입니다. 글자 인식은 start.bat(로컬 서버)이나 설치형 앱으로 열었을 때 쓸 수 있습니다.'
      : '텍스트 레이어가 없는 PDF(스캔 문서)는 지원하지 않습니다.');
  }
  for (const [done, page] of targets.entries()) {
    onOcrProgress?.(done, targets.length);
    const found = await ocrPieces(ocr, page.scanImage, page.index, page.size.height);
    if (found.length > 0) pieces.set(page.index, found);
  }
  onOcrProgress?.(targets.length, targets.length);
  return { pieces };
}

// 서브셋 폰트에 없는 글자는 '*'로 대체 (치환 토큰 외 임의 문자 방어)
export const TOKEN_CHARS = new Set(
  [...'성명주민번호외국인휴대전화이메일주소계좌카드여권사업자차량생년월일삭제개인정보'],
);
export function sanitizeForFont(s) {
  let out = '';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    out += (code >= 0x20 && code <= 0x7e) || TOKEN_CHARS.has(ch) ? ch : '*';
  }
  return out;
}

// 글자 위치를 모르는 조각(글자 인식 결과, 세로쓰기 등)은 원문 획이 남지 않도록 전체를 지운다.
function wholeSegment(seg) {
  const pad = Math.max(1.5, seg.fontH * 0.12);
  const [first, last] = seg.inkRange || [0, seg.width];
  const start = Math.min(0, first) - pad;
  return { start, width: Math.max(seg.width, last) + pad - start };
}

// 글자 위치가 정확하면 옆 글자에 닿는 쪽은 넓히지 않는다(번짐 1픽셀은 burnRedactions가 지운다).
// 빈칸 쪽은 기울임체처럼 칸을 벗어나는 획까지 지우도록 넓힌다.
// 획이 글자 폭을 벗어나면(대체 글꼴, 기울임체) 옆 글자가 잘리더라도 획의 끝까지 지운다.
function padBetweenGlyphs(text, seg, from, to, { offset, width }) {
  const pad = seg.fontH * 0.1;
  const isBlank = (ch) => ch === undefined || /\s/.test(ch);
  const left = isBlank(text[seg.globalStart + from - 1]) ? pad : 0;
  const right = isBlank(text[seg.globalStart + to]) ? pad : 0;
  const inks = seg.charInks.slice(from, to).filter(Boolean);
  const start = Math.min(offset - left, ...inks.map(([first]) => first));
  const end = Math.max(offset + width + right, ...inks.map(([, last]) => last));
  return { start, width: end - start };
}

// 가림 상자 하나의 기하 정보 (PDF 좌표, 왼쪽 아래 원점)
function redactionBoxes(parsed, c) {
  const boxes = [];
  const overlapping = parsed.segments.filter((s) => c.start < s.globalEnd && s.globalStart < c.end);
  for (const seg of overlapping) {
    const from = Math.max(c.start, seg.globalStart) - seg.globalStart;
    const to = Math.min(c.end, seg.globalEnd) - seg.globalStart;
    const geometry = sliceGeometry(seg, from, to);
    if (seg.area) {
      // 위치를 모르는 주석 글자: 주석 영역 전체를 지운다
      const { x, y, width: w, height: h } = seg.area;
      boxes.push({ page: seg.page, angle: 0, seg: { ...seg, x, y: y + h / 2 }, label: { start: 0, width: w }, x, y, w, h });
      continue;
    }
    const angle = seg.angle || 0;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const span = seg.charOffsets
      ? padBetweenGlyphs(parsed.text, seg, from, to, geometry)
      : wholeSegment(seg);
    // 주석의 글자는 주석 영역 안에만 그려지므로 가림도 영역을 넘지 않는다
    const limits = seg.limits || { start: -Infinity, end: Infinity, bottom: -Infinity, top: Infinity };
    const start = Math.max(span.start, limits.start);
    const rw = Math.max(0, Math.min(span.start + span.width, limits.end) - start);
    const bottom = Math.max(-seg.fontH * 0.35, limits.bottom);
    const top = Math.min(seg.fontH * 1.15, limits.top);
    boxes.push({
      page: seg.page, angle, seg,
      label: seg.charOffsets ? { start, width: rw } : { start: geometry.offset, width: geometry.width },
      x: seg.x + cos * start - sin * bottom,
      y: seg.y + sin * start + cos * bottom,
      w: rw,
      h: Math.max(0, top - bottom),
    });
  }
  return boxes;
}

// 페이지 그림의 픽셀 자체를 흰색으로 칠한다.
// 그림 위에 상자를 덧그리기만 하면 그림 안에 원문 글자가 그대로 남아,
// PDF에서 그림을 꺼내면 원문을 볼 수 있다. 반드시 픽셀을 지운 뒤 넣는다.
async function burnRedactions(pngBytes, boxes, pageWidth, pageHeight) {
  if (boxes.length === 0) return pngBytes;
  if (typeof createImageBitmap !== 'function' || (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined')) {
    // 픽셀을 지울 수 없으면 원문이 남은 결과를 만들지 않는다.
    throw new AppError('E008');
  }
  const bitmap = await createImageBitmap(new Blob([pngBytes], { type: 'image/png' }));
  const offscreen = typeof OffscreenCanvas !== 'undefined';
  const canvas = offscreen
    ? new OffscreenCanvas(bitmap.width, bitmap.height)
    : Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const sx = canvas.width / pageWidth;
  const sy = canvas.height / pageHeight;
  ctx.fillStyle = '#ffffff';
  for (const b of boxes) {
    ctx.save();
    // PDF(아래→위) 좌표를 그림(위→아래) 좌표로 바꾸고, 반시계 회전을 캔버스 방향으로 뒤집는다
    ctx.translate(b.x * sx, (pageHeight - b.y) * sy);
    ctx.rotate(-b.angle);
    ctx.fillRect(-1, -b.h * sy - 1, b.w * sx + 2, b.h * sy + 2);
    ctx.restore();
  }
  const blob = offscreen
    ? await canvas.convertToBlob({ type: 'image/png' })
    : await new Promise((res) => canvas.toBlob(res, 'image/png'));
  canvas.width = 0; // 메모리 해제
  canvas.height = 0;
  return new Uint8Array(await blob.arrayBuffer());
}

// 적용 내역을 반영한 새 PDF 생성
export async function buildPdfResult(parsed, applied) {
  try {
    const pdfDoc = await PDFDocument.create();
    const sorted = applied.slice().sort((a, b) => a.start - b.start);
    let font = null;
    if (sorted.length > 0) {
      pdfDoc.registerFontkit(fontkit);
      font = await pdfDoc.embedFont(tokenFontBytes(), { subset: true });
    }

    const perCandidate = sorted.map((c) => ({ c, boxes: redactionBoxes(parsed, c) }));

    const pages = [];
    for (let i = 0; i < parsed.pageSizes.length; i++) {
      const { width, height } = parsed.pageSizes[i];
      const page = pdfDoc.addPage([width, height]);
      if (parsed.pageImages[i]) {
        const boxes = perCandidate.flatMap((p) => p.boxes.filter((b) => b.page === i));
        const clean = await burnRedactions(parsed.pageImages[i], boxes, width, height);
        const png = await pdfDoc.embedPng(clean);
        page.drawImage(png, { x: 0, y: 0, width, height });
      }
      pages.push(page);
    }

    // 그림이 없는 경우(시험 환경)에도 같은 위치를 덮는다. 문구보다 먼저 모두 그려야 옆 문구를 덮지 않는다.
    for (const b of perCandidate.flatMap((p) => p.boxes)) {
      pages[b.page].drawRectangle({
        x: b.x, y: b.y, width: b.w, height: b.h,
        rotate: degrees((b.angle * 180) / Math.PI),
        color: rgb(1, 1, 1),
      });
    }

    for (const { c, boxes } of perCandidate) {
      if (boxes.length === 0) continue;
      // 시작 세그먼트 위치에 치환 토큰 표시 (영역 폭에 맞게 축소)
      const { page, seg, angle, label: place } = boxes[0];
      const label = sanitizeForFont(c.replacementText);
      let size = seg.fontH * 0.9;
      const labelWidth = font.widthOfTextAtSize(label, size);
      const available = Math.max(place.width, 20);
      if (labelWidth > available) size *= available / labelWidth;
      size = Math.max(size, 4);
      pages[page].drawText(label, {
        x: seg.x + Math.cos(angle) * place.start, y: seg.y + Math.sin(angle) * place.start, size, font,
        rotate: degrees((angle * 180) / Math.PI),
        color: rgb(0.1, 0.1, 0.1),
      });
    }

    const bytes = await pdfDoc.save();
    return new Blob([bytes], { type: 'application/pdf' });
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError('E008');
  }
}
