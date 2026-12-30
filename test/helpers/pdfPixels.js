// PDF 픽셀 시험 도구. @napi-rs/canvas는 pdfjs-dist가 Node용으로 함께 설치하는 패키지다.
import { vi } from 'vitest';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const INK = 128; // 이보다 어두우면 글자 획으로 본다

/** 브라우저의 캔버스 기능을 Node에서 흉내 낸다 (시험 뒤 vi.unstubAllGlobals로 되돌린다) */
export function stubBrowserCanvas() {
  const toBlob = (canvas) => new Blob([canvas.toBuffer('image/png')], { type: 'image/png' });
  vi.stubGlobal('document', {
    createElement: () => {
      const canvas = createCanvas(1, 1);
      canvas.toBlob = (done) => done(toBlob(canvas));
      return canvas;
    },
  });
  vi.stubGlobal('createImageBitmap', async (blob) => loadImage(Buffer.from(await blob.arrayBuffer())));
}

export async function pixels(png) {
  const image = await loadImage(Buffer.from(png));
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  return { width: image.width, height: image.height, dark: (i) => data[i * 4 + 3] > 0 && data[i * 4] < INK };
}

export async function renderPage(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes) });
  const page = await (await task.promise).getPage(1);
  const viewport = page.getViewport({ scale: 2 });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvasContext: canvas.getContext('2d'), viewport, intent: 'print' }).promise;
  await task.destroy();
  return canvas.toBuffer('image/png');
}

/** 두 그림의 글자 획 차이. leaked: 남으면 안 되는 획, damaged: 지워지면 안 되는 획 */
export function compareInk(actual, expected) {
  let leaked = 0;
  let damaged = 0;
  let kept = 0;
  for (let i = 0; i < actual.width * actual.height; i++) {
    if (expected.dark(i)) kept += 1;
    if (actual.dark(i) && !expected.dark(i)) leaked += 1;
    if (!actual.dark(i) && expected.dark(i)) damaged += 1;
  }
  return { leaked, damaged, kept };
}
