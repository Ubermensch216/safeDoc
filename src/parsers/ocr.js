// 스캔 PDF 글자 인식 (보고서 P3) — tesseract.js, 한국어 모델, 전부 이 PC 안에서 처리
//
// 인식 엔진(작업자·WASM·한국어 모델)은 결과물 옆 ocr/ 폴더에 함께 배포한다(외부 다운로드 없음).
// 작업자와 WASM은 파일로 불러와야 하므로 http(s)로 열었을 때만 쓸 수 있다
// (start.bat/serve.ps1, PWA, 데스크톱 셸). file://로 열면 스캔 PDF는 이전처럼 안내만 한다.
// 인식 결과는 IndexedDB 등에 캐시하지 않는다(cacheMethod: 'none').

const OCR_DIR = 'ocr/';
let workerPromise = null;

export function ocrSupported() {
  return typeof window !== 'undefined'
    && /^https?:$/.test(window.location.protocol)
    && typeof Worker !== 'undefined'
    && typeof WebAssembly !== 'undefined';
}

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import('tesseract.js');
      const base = new URL(OCR_DIR, window.location.href).href;
      // 한국어 + 영어(이메일·로마자 이름) 함께 인식
      return createWorker(['kor', 'eng'], 1, {
        workerPath: `${base}worker.min.js`,
        corePath: base,
        langPath: base,
        gzip: true,
        cacheMethod: 'none',
      });
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/**
 * 페이지 그림(PNG 바이트)에서 글자를 읽는다.
 * @returns {Promise<Array<Array<{ text, bbox: {x0,y0,x1,y1} }>>>} 줄 → 낱말 (그림 픽셀 좌표)
 */
export async function recognizePage(pngBytes) {
  const worker = await getWorker();
  const { data } = await worker.recognize(new Blob([pngBytes], { type: 'image/png' }));
  const lines = [];
  for (const line of data.lines || []) {
    const words = (line.words || [])
      .map((w) => ({ text: String(w.text || '').trim(), bbox: w.bbox }))
      .filter((w) => w.text);
    if (words.length) lines.push(words);
  }
  return lines;
}

export async function terminateOcr() {
  if (!workerPromise) return;
  try { (await workerPromise).terminate(); } catch { /* 무시 */ }
  workerPromise = null;
}

/**
 * 인식 결과(그림 픽셀 좌표)를 PDF 세그먼트(포인트, 좌하단 원점)로 바꾼다.
 * buildPdfResult는 y를 글자 기준선으로 보고 아래로 0.35·fontH, 위로 1.15·fontH를 덮는다.
 */
export function ocrLinesToSegments(lines, { page, pageHeight, scale, startOffset = 0, separator = '' }) {
  const segments = [];
  let text = separator;
  let offset = startOffset + separator.length;
  lines.forEach((words, li) => {
    if (li > 0) { text += '\n'; offset += 1; }
    words.forEach((w, wi) => {
      if (wi > 0) { text += ' '; offset += 1; }
      const fontH = Math.max(1, (w.bbox.y1 - w.bbox.y0) / scale);
      segments.push({
        page,
        str: w.text,
        x: w.bbox.x0 / scale,
        y: pageHeight - w.bbox.y1 / scale + fontH * 0.25,
        width: Math.max(1, (w.bbox.x1 - w.bbox.x0) / scale),
        fontH,
        angle: 0,
        charOffsets: null,
        globalStart: offset,
        globalEnd: offset + w.text.length,
        ocr: true,
      });
      text += w.text;
      offset += w.text.length;
    });
  });
  return { text, segments };
}
