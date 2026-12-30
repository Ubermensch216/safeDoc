// 글자가 실제로 그려지는 범위 측정
// 글꼴이 들어 있지 않은 PDF는 이 PC의 대체 글꼴로 그려진다. 그러면 획이 PDF에 적힌 글자 폭을 벗어날 수 있어,
// pdf.js가 쓰는 것과 같은 글꼴로 재고 같은 규칙으로 폭을 맞춰 획의 범위를 구한다.

const PROBE = 10;
const MIN_FONT_PX = 16; // pdf.js(MIN_FONT_SIZE·MAX_FONT_SIZE)와 같게 두어야 같은 크기로 잰다
const MAX_FONT_PX = 100;

const newContext = (size) => {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas.getContext('2d');
};

// 글꼴 다듬기가 꺼진 PC에서는 pdf.js가 넓은 글자를 좁히지 않는다 (CanvasGraphics.isFontSubpixelAAEnabled와 같은 판정)
function drawsSmoothText() {
  const ctx = newContext(PROBE);
  ctx.scale(1.5, 1);
  ctx.fillText('I', 0, PROBE);
  const { data } = ctx.getImageData(0, 0, PROBE, PROBE);
  return data.some((v, i) => i % 4 === 3 && v > 0 && v < 255);
}

function cssFont(font, px) {
  const weight = font.black ? '900' : font.bold ? 'bold' : 'normal';
  const family = font.systemFontInfo?.css || `"${font.loadedName}", ${font.fallbackName}`;
  return `${font.italic ? 'italic' : 'normal'} ${weight} ${px}px ${family}`;
}

/**
 * 글자 획의 범위를 재는 함수를 만든다. 캔버스가 없으면 null이다.
 * 돌려주는 값은 글자 시작점 기준의 거리(글자 크기 1 대비)이고, 글꼴로 그리지 않는 글자는 null이다.
 * @returns {((font: any, glyph: any, fontSize: number) => { left, right, top, bottom } | null) | null}
 */
export function createInkMeter() {
  if (typeof document === 'undefined') return null;
  const ctx = newContext(1);
  let isSmooth = null;
  return (font, glyph, fontSize) => {
    // 글꼴 파일을 화면 글꼴로 등록하지 못하면 윤곽선으로 그린다. 그때는 PDF의 폭과 맞는다.
    if (!font?.loadedName || font.isType3Font || (font.disableFontFace && !font.missingFile)) return null;
    const px = Math.min(Math.max(fontSize, MIN_FONT_PX), MAX_FONT_PX);
    ctx.font = cssFont(font, px);
    const m = ctx.measureText(glyph.fontChar);
    const natural = m.width / px;
    const width = glyph.width / 1000;
    let left = -m.actualBoundingBoxLeft / px;
    let right = m.actualBoundingBoxRight / px;
    if (font.remeasure && width > 0) {
      isSmooth ??= drawsSmoothText();
      const scale = width < natural && isSmooth ? width / natural : 1;
      const shift = scale === 1 ? (width - natural) / 2 : 0;
      left = left * scale + shift;
      right = right * scale + shift;
    }
    return { left, right, top: m.actualBoundingBoxAscent / px, bottom: -m.actualBoundingBoxDescent / px };
  };
}
