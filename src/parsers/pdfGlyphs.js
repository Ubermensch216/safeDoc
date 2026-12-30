// PDF 글자 하나하나의 실제 위치 계산 (본문·입력 칸·주석)
// pdf.js의 getTextContent는 줄 단위 위치만 준다. 가림 상자가 글자와 어긋나지 않도록
// 그리기 명령(operator list)을 pdf.js 캔버스와 같은 방식으로 따라가며 글자 시작·끝 좌표를 구한다.

import { OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';

const DEFAULT_FONT_SCALE = 0.001;
// 획의 범위를 재지 못한 글자가 차지한다고 보는 높이 (글자 크기 대비). 기울인 글자의 좌우 범위에 쓴다.
const DEFAULT_INK = { top: 0.8, bottom: -0.2 };
const IMAGE_OPS = new Set(Object.entries(OPS)
  .filter(([name]) => /^paint.*Image/.test(name) && name !== 'paintSolidColorImageMask').map(([, fn]) => fn));
// 경로 자료의 명령(이동·직선·3차 곡선·2차 곡선·닫기)별 좌표 개수
const PATH_ARGS = [2, 2, 6, 4, 0];
const PATH_CURVE = 2;
const INITIAL_STATE = {
  ctm: null, textMatrix: [1, 0, 0, 1, 0, 0],
  x: 0, y: 0, lineX: 0, lineY: 0, leading: 0, rise: 0,
  charSpacing: 0, wordSpacing: 0, hScale: 1, font: null, fontSize: 0, direction: 1, fontScale: DEFAULT_FONT_SCALE, vertical: false,
};

function applyPoint(m, x, y) {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

function countCurves(path) {
  if (!path?.length) return 0;
  let curves = 0;
  for (let i = 0; i < path.length; i += 1 + (PATH_ARGS[path[i]] ?? 0)) if (path[i] === PATH_CURVE) curves += 1;
  return curves;
}

const boundsOf = (points) => {
  const [xs, ys] = [points.map((p) => p.x), points.map((p) => p.y)];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
};

export const rangeOf = (values) => [Math.min(...values), Math.max(...values)];

const newGroup = () => ({ glyphs: [], images: 0, paths: 0, curves: 0 });

/**
 * 쪽에 그려지는 글자의 위치와 그림·선의 개수를 본문과 주석(입력 칸 포함)별로 모은다.
 * reliable이 false인 글자는 위치를 믿을 수 없다(세로쓰기, 뒤집힌 글자).
 * @param {{ fnArray: number[], argsArray: any[] }} opList
 * @param {number[]} baseMatrix PDF 사용자 좌표 → 보이는 쪽 좌표(왼쪽 아래 원점)
 * @param {(name: string) => any} getFont pdf.js 글꼴 객체 조회
 * @param {Function|null} measureInk 획 범위 측정 (pdfInk.js)
 * @returns {{ body: Group, annotations: Map<string, Group & { area: {x,y,width,height} }> }}
 *   Group: { glyphs: { str, start: {x,y}, end: {x,y}, ink: {x,y}[], angle, fontH, isSpace, reliable }[], images, paths, curves }
 */
export function collectDrawn(opList, baseMatrix, getFont, measureInk = null) {
  const body = newGroup();
  const annotations = new Map();
  let group = body;
  const stack = [];
  let s = { ...INITIAL_STATE, ctm: baseMatrix };

  const setFont = (name, size) => {
    s.fontSize = Math.abs(size);
    s.direction = size < 0 ? -1 : 1;
    const font = getFont(name);
    s.font = font;
    s.fontScale = font?.fontMatrix?.[0] || DEFAULT_FONT_SCALE;
    s.vertical = Boolean(font?.vertical);
  };
  const moveText = (x, y) => {
    s.x = s.lineX += x;
    s.y = s.lineY += y;
  };
  const show = (items) => {
    const m = Util.transform(s.ctm, s.textMatrix);
    const hScale = s.hScale * s.direction;
    let advance = 0;
    const angle = Math.atan2(m[1], m[0]);
    const fontH = s.fontSize * Math.hypot(m[2], m[3]) || 1;
    const reliable = !s.vertical && hScale > 0;
    const at = (d, up = 0) => applyPoint(m, s.x + d * hScale, s.y + s.rise + up);
    // 획이 들어가는 사각형의 네 모서리 (기울이거나 돌린 글자는 모서리도 함께 움직인다)
    const inkOf = (g, start, width) => {
      const box = measureInk?.(s.font, g, s.fontSize) || { ...DEFAULT_INK, left: 0, right: width / (s.fontSize || 1) };
      return [box.left, box.right].flatMap((d) => [box.bottom, box.top].map((up) => at(start + d * s.fontSize, up * s.fontSize)));
    };
    for (const g of items) {
      if (typeof g === 'number') {
        advance -= (g * s.fontSize) / 1000;
        continue;
      }
      if (!g) continue;
      const width = g.width * s.fontSize * s.fontScale;
      group.glyphs.push({
        str: g.unicode || '', start: at(advance), end: at(advance + width), ink: inkOf(g, advance, width), angle, fontH, isSpace: Boolean(g.isSpace), reliable,
      });
      advance += width + ((g.isSpace ? s.wordSpacing : 0) + s.charSpacing) * s.direction;
    }
    s.x += advance * hScale;
  };

  const beginAnnotation = ([id, rect, transform, matrix]) => {
    stack.length = 0;
    const [x0, y0, x1, y1] = rect;
    group = { ...newGroup(), area: boundsOf([[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => applyPoint(baseMatrix, x, y))) };
    annotations.set(id, group);
    s = { ...INITIAL_STATE, ctm: Util.transform(Util.transform(baseMatrix, transform), matrix) };
  };

  opList.fnArray.forEach((fn, i) => {
    const args = opList.argsArray[i];
    if (IMAGE_OPS.has(fn)) group.images += 1;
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
      case OPS.constructPath:
        if (args[0] === OPS.endPath) break; // 자르기 영역만 정하고 그리지는 않는다
        group.paths += 1;
        group.curves += countCurves(args[1]?.[0]);
        break;
      case OPS.beginAnnotation: beginAnnotation(args); break;
      case OPS.endAnnotation: group = body; break;
      default:
    }
  });
  return { body, annotations };
}

// 텍스트 추출은 공백을 만들거나 지우고 일부 글자를 호환 정규화한다. 공백을 빼고 비교한다.
const visible = (str) => str.replace(/\s/g, '');
const matchLength = (str, at, glyph) => {
  for (const form of [glyph, glyph.normalize('NFKC')]) if (str.startsWith(form, at)) return form.length;
  return 0;
};

/**
 * 텍스트 조각의 글자별 시작 거리(길이 str.length + 1)와 획의 범위(길이 str.length, 공백은 null)를 구한다.
 * 글자와 위치가 모두 맞을 때만 돌려주고, 하나라도 어긋나면 null이다.
 * @param {{ str: string, x: number, y: number, angle: number, fontH: number }} seg
 * @param {number} from glyphs에서 찾기 시작할 위치
 * @returns {{ offsets: number[], inks: ([number, number] | null)[], next: number } | null}
 */
export function alignGlyphs(seg, glyphs, from) {
  for (let first = from; first < glyphs.length; first++) {
    const found = tryAlign(seg, glyphs, first);
    if (found) return found;
  }
  return null;
}

// 조각의 시작점 기준으로 진행 방향의 거리(along)와 기준선에서 벗어난 거리(across)
function segmentAxes(seg) {
  const cos = Math.cos(seg.angle);
  const sin = Math.sin(seg.angle);
  return {
    along: (p) => (p.x - seg.x) * cos + (p.y - seg.y) * sin,
    across: (p) => Math.abs((p.y - seg.y) * cos - (p.x - seg.x) * sin),
  };
}

/** 글자를 하나씩 맞추지 못한 조각: 조각 자리에 그려지는 모든 글자의 획 범위 [시작, 끝] */
export function inkWithin(seg, glyphs) {
  const { along, across } = segmentAxes(seg);
  const slack = seg.fontH * 0.5;
  const inks = glyphs.filter(({ start }) => across(start) <= slack && along(start) >= -slack && along(start) <= seg.width + slack)
    .flatMap(({ ink }) => ink.map(along));
  return inks.length > 0 ? rangeOf(inks) : null;
}

function tryAlign(seg, glyphs, first) {
  const { str, fontH } = seg;
  const { along, across } = segmentAxes(seg);
  const offsets = new Array(str.length + 1).fill(null);
  const inks = new Array(str.length).fill(null);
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
    const ink = rangeOf(glyphs[g].ink.map(along));
    for (let k = 0; k < length; k++) {
      offsets[i + k] = start + ((stop - start) * k) / length;
      inks[i + k] = ink;
    }
    end = stop;
    i += length;
    g += 1;
  }
  offsets[str.length] = end;
  return { offsets, inks, next: g };
}
