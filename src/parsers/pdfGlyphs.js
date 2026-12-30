// PDF 글자 하나하나의 실제 위치 계산
// pdf.js의 getTextContent는 줄 단위 위치만 준다. 가림 상자가 글자와 어긋나지 않도록
// 그리기 명령(operator list)을 pdf.js 캔버스와 같은 방식으로 따라가며 글자 시작·끝 좌표를 구한다.

import { OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';

const DEFAULT_FONT_SCALE = 0.001;
const INITIAL_STATE = {
  ctm: null, textMatrix: [1, 0, 0, 1, 0, 0],
  x: 0, y: 0, lineX: 0, lineY: 0, leading: 0, rise: 0,
  charSpacing: 0, wordSpacing: 0, hScale: 1, fontSize: 0, direction: 1, fontScale: DEFAULT_FONT_SCALE,
};

function applyPoint(m, x, y) {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

/**
 * 쪽의 모든 글자 위치를 그리는 순서대로 돌려준다.
 * @param {{ fnArray: number[], argsArray: any[] }} opList
 * @param {number[]} baseMatrix PDF 사용자 좌표 → 보이는 쪽 좌표(왼쪽 아래 원점)
 * @param {(name: string) => any} getFont pdf.js 글꼴 객체 조회
 * @returns {{ str: string, start: {x,y}, end: {x,y} }[]}
 */
export function collectGlyphs(opList, baseMatrix, getFont) {
  const glyphs = [];
  const stack = [];
  let s = { ...INITIAL_STATE, ctm: baseMatrix };

  const setFont = (name, size) => {
    s.fontSize = Math.abs(size);
    s.direction = size < 0 ? -1 : 1;
    s.fontScale = getFont(name)?.fontMatrix?.[0] || DEFAULT_FONT_SCALE;
  };
  const moveText = (x, y) => {
    s.x = s.lineX += x;
    s.y = s.lineY += y;
  };
  const show = (items) => {
    const m = Util.transform(s.ctm, s.textMatrix);
    const hScale = s.hScale * s.direction;
    let advance = 0;
    const at = (d) => applyPoint(m, s.x + d * hScale, s.y + s.rise);
    for (const g of items) {
      if (typeof g === 'number') {
        advance -= (g * s.fontSize) / 1000;
        continue;
      }
      if (!g) continue;
      const width = g.width * s.fontSize * s.fontScale;
      glyphs.push({ str: g.unicode, start: at(advance), end: at(advance + width) });
      advance += width + ((g.isSpace ? s.wordSpacing : 0) + s.charSpacing) * s.direction;
    }
    s.x += advance * hScale;
  };

  opList.fnArray.forEach((fn, i) => {
    const args = opList.argsArray[i];
    switch (fn) {
      case OPS.save: stack.push({ ...s }); break;
      case OPS.restore: case OPS.paintFormXObjectEnd: s = stack.pop() || s; break;
      case OPS.paintFormXObjectBegin:
        stack.push({ ...s });
        if (args[0]) s.ctm = Util.transform(s.ctm, args[0]);
        break;
      case OPS.transform: s.ctm = Util.transform(s.ctm, args); break;
      case OPS.beginText:
        Object.assign(s, { textMatrix: INITIAL_STATE.textMatrix, x: 0, y: 0, lineX: 0, lineY: 0 });
        break;
      case OPS.setTextMatrix:
        Object.assign(s, { textMatrix: args[0], x: 0, y: 0, lineX: 0, lineY: 0 });
        break;
      case OPS.setCharSpacing: s.charSpacing = args[0]; break;
      case OPS.setWordSpacing: s.wordSpacing = args[0]; break;
      case OPS.setHScale: s.hScale = args[0] / 100; break;
      case OPS.setTextRise: s.rise = args[0]; break;
      case OPS.setLeading: s.leading = -args[0]; break;
      case OPS.moveText: moveText(args[0], args[1]); break;
      case OPS.setLeadingMoveText: s.leading = args[1]; moveText(args[0], args[1]); break;
      case OPS.nextLine: moveText(0, s.leading); break;
      case OPS.setFont: setFont(args[0], args[1]); break;
      case OPS.setGState:
        for (const [key, value] of args[0]) if (key === 'Font') setFont(value[0], value[1]);
        break;
      case OPS.showText: show(args[0]); break;
      default:
    }
  });
  return glyphs;
}

// 텍스트 추출은 공백을 만들거나 지우고 일부 글자를 호환 정규화한다. 공백을 빼고 비교한다.
const visible = (str) => str.replace(/\s/g, '');
const matchLength = (str, at, glyph) => {
  for (const form of [glyph, glyph.normalize('NFKC')]) if (str.startsWith(form, at)) return form.length;
  return 0;
};

/**
 * 텍스트 조각의 글자별 시작 거리(길이 str.length + 1)를 구한다.
 * 글자와 위치가 모두 맞을 때만 돌려주고, 하나라도 어긋나면 null이다.
 * @param {{ str: string, x: number, y: number, angle: number, fontH: number }} seg
 * @param {number} from glyphs에서 찾기 시작할 위치
 * @returns {{ offsets: number[], next: number } | null}
 */
export function alignGlyphs(seg, glyphs, from) {
  for (let first = from; first < glyphs.length; first++) {
    const found = tryAlign(seg, glyphs, first);
    if (found) return found;
  }
  return null;
}

function tryAlign(seg, glyphs, first) {
  const { str, fontH } = seg;
  const cos = Math.cos(seg.angle);
  const sin = Math.sin(seg.angle);
  const along = (p) => (p.x - seg.x) * cos + (p.y - seg.y) * sin;
  const across = (p) => Math.abs((p.y - seg.y) * cos - (p.x - seg.x) * sin);
  const offsets = new Array(str.length + 1).fill(null);
  let g = first;
  let end = 0;

  for (let i = 0; i < str.length;) {
    if (/\s/.test(str[i])) { offsets[i] = end; i += 1; continue; }
    while (g < glyphs.length && g > first && !visible(glyphs[g].str)) g += 1;
    if (g >= glyphs.length) return null;
    const length = matchLength(str, i, glyphs[g].str);
    if (!length || across(glyphs[g].start) > fontH * 0.5) return null;
    const start = along(glyphs[g].start);
    const stop = along(glyphs[g].end);
    // 조각의 첫 글자는 조각 시작점에, 다음 글자는 앞 글자 뒤쪽에 있어야 한다
    if (g === first ? Math.abs(start) > fontH * 0.5 && !/^\s/.test(str) : start < end - fontH * 0.5) return null;
    for (let k = 0; k < length; k++) offsets[i + k] = start + ((stop - start) * k) / length;
    end = stop;
    i += length;
    g += 1;
  }
  offsets[str.length] = end;
  return { offsets, next: g };
}
