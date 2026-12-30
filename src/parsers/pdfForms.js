// PDF 입력 칸(양식)과 주석의 글자 추출
// 칸에 저장된 값이 아니라 결과 그림에 실제로 그려지는 글자를 기준으로 삼는다.
// 값과 겉모양이 다를 수 있고, 그림에 남는 것은 겉모양이기 때문이다.

import { AnnotationType, normalizeUnicode } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { rangeOf } from './pdfGlyphs.js';

const FLAG_INVISIBLE = 1;
const FLAG_HIDDEN = 2;
const FLAG_NOVIEW = 32;
const MAX_PLAIN_PATHS = 8; // 입력 칸의 배경·테두리로 볼 수 있는 선 개수
const ROW_TOLERANCE = 0.6; // 같은 줄로 볼 기준선 차이 (글자 크기 대비)
const WORD_GAP = 0.2; // 낱말 사이로 볼 간격 (글자 크기 대비)
const BLANK = /[\s_.·…]/; // 라벨과 칸 사이의 빈칸·밑줄
const UNREADABLE = /[\u0000-\u001f\u007f-\u009f\ufffd\ue000-\uf8ff]/;

// 글자를 담지 않는 주석. 선만 그려져 있어도 알리지 않는다.
const SHAPE_ONLY = new Set([
  AnnotationType.TEXT, AnnotationType.LINK, AnnotationType.LINE, AnnotationType.SQUARE, AnnotationType.CIRCLE,
  AnnotationType.HIGHLIGHT, AnnotationType.UNDERLINE, AnnotationType.SQUIGGLY, AnnotationType.STRIKEOUT, AnnotationType.CARET,
]);
// 글자와 함께 그린 선도 글씨일 수 있는 주석
const HANDWRITTEN = new Set([AnnotationType.STAMP, AnnotationType.INK]);

// 비교용: 공백과 대소문자 차이는 무시한다 (도장 'Approved'는 'APPROVED'로 그려진다)
const compact = (s) => normalizeUnicode(String(s ?? '')).replace(/\s/g, '').toLowerCase();
const isBlankText = (s) => !compact(s);
const hasFlag = (annotation, flag) => Boolean((annotation?.annotationFlags || 0) & flag);
const isMark = (annotation) => Boolean(annotation?.checkBox || annotation?.radioButton);

// 글자 진행 방향 기준의 줄 위치(across)와 줄 안의 위치(along)
export const acrossOf = (seg) => seg.y * Math.cos(seg.angle) - seg.x * Math.sin(seg.angle);
export const alongOf = (seg) => seg.x * Math.cos(seg.angle) + seg.y * Math.sin(seg.angle);
const startOf = (seg) => alongOf(seg) + (seg.charOffsets?.[0] ?? 0);
const isParallel = (a, b) => Math.cos(a.angle - b.angle) > 0.9999;

function areaRange(area, angle) {
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([i, j]) => ({ x: area.x + area.width * i, y: area.y + area.height * j, angle }));
  return { along: rangeOf(corners.map(alongOf)), across: rangeOf(corners.map(acrossOf)) };
}

/**
 * 주석 하나가 그린 글자를 줄 단위 세그먼트로 묶는다.
 * 위치를 믿을 수 없는 글자(세로쓰기 등)가 있으면 charOffsets 없이 주석 영역(area) 전체를 가리게 한다.
 */
export function annotationLines(group, annotation = {}) {
  const { comb = false } = annotation;
  const lines = [];
  let line = null;
  for (const g of group.glyphs) {
    const str = normalizeUnicode(g.str);
    if (!str || UNREADABLE.test(str)) continue;
    const start = { ...g.start, angle: g.angle };
    const width = Math.hypot(g.end.x - g.start.x, g.end.y - g.start.y);
    const gap = line ? alongOf(start) - (alongOf(line) + line.width) : 0;
    const continues = line && isParallel(line, start)
      && Math.abs(acrossOf(start) - acrossOf(line)) < line.fontH * 0.5 && gap > -line.fontH;
    if (!continues) {
      line = { str: '', x: g.start.x, y: g.start.y, width: 0, fontH: g.fontH, angle: g.angle, charOffsets: [0], charInks: [], reliable: true };
      lines.push(line);
    } else if (!comb && gap > line.fontH * WORD_GAP && !/\s$/.test(line.str) && str.trim()) {
      line.str += ' ';
      line.charOffsets.push(line.width + gap);
      line.charInks.push(null);
    }
    const from = alongOf(start) - alongOf(line);
    line.charOffsets[line.str.length] = from;
    const ink = rangeOf(g.ink.map((p) => alongOf({ ...p, angle: line.angle }) - alongOf(line)));
    for (let k = 1; k <= str.length; k++) {
      line.charOffsets.push(from + (width * k) / str.length);
      line.charInks.push(ink);
    }
    line.str += str;
    line.width = from + width;
    line.reliable &&= g.reliable;
  }
  // 체크·선택 표시(✓ ●)는 기호 글꼴의 한 글자로 그려진다. 글자로 치지 않는다.
  const minLength = isMark(annotation) ? 2 : 1;
  return lines.filter((l) => l.str.trim().length >= minLength).map((l) => toSegment(l, group.area)).filter(Boolean);
}

// 주석 영역 밖으로 넘친 글자는 그려지지 않는다. 줄 전체가 밖이면 버리고, 일부면 가림 범위만 영역 안으로 줄인다.
function toSegment({ reliable, ...line }, area) {
  if (!reliable) return { ...line, charOffsets: null, area };
  const { along, across } = areaRange(area, line.angle);
  const origin = alongOf(line);
  const base = acrossOf(line);
  const isOutside = origin + line.width <= along[0] || origin >= along[1]
    || base + line.fontH <= across[0] || base - line.fontH * 0.35 >= across[1];
  if (isOutside) return null;
  const limits = { start: along[0] - origin, end: along[1] - origin, bottom: across[0] - base, top: across[1] - base };
  const clamp = (d) => Math.min(Math.max(d, limits.start), limits.end);
  return { ...line, charOffsets: line.charOffsets.map(clamp), limits };
}

/**
 * 주석의 글자를 본문 조각 사이에 넣는다. 조각은 { seg, sep }이고 sep은 앞 조각과의 구분자다.
 * 라벨과 같은 줄이면 라벨 바로 뒤에, 아니면 바로 위 줄 다음에, 둘 다 아니면 쪽 끝에 넣는다.
 */
export function placeAnnotations(bodyPieces, blocks) {
  const sorted = blocks.filter((b) => b.length)
    .sort(([a], [b]) => acrossOf(b) - acrossOf(a) || alongOf(a) - alongOf(b));
  return sorted.reduce(insertBlock, bodyPieces);
}

// 나뉜 뒷조각은 칸과 겹치는 빈칸에서 시작하므로, 줄 안의 순서는 칸이 놓인 자리를 기준으로 본다
const positionOf = (piece) => piece.from ?? startOf(piece.seg);

function insertBlock(pieces, block) {
  const [first] = block;
  const inRow = pieces
    .map((piece, index) => ({ piece, index }))
    .filter(({ piece: { seg } }) => isParallel(seg, first)
      && Math.abs(acrossOf(seg) - acrossOf(first)) <= Math.max(seg.fontH, first.fontH) * ROW_TOLERANCE);
  if (inRow.length === 0) return insertBelow(pieces, block);

  const toPieces = (sep) => block.map((seg, i) => ({ seg, sep: i ? '\n' : sep, annotation: true }));
  const after = block.length > 1 ? '\n' : ' ';
  const left = inRow.filter(({ piece }) => positionOf(piece) <= startOf(first) + 1)
    .sort((a, b) => positionOf(b.piece) - positionOf(a.piece) || b.index - a.index)[0];
  if (!left) {
    const { piece, index } = inRow[0];
    return [...pieces.slice(0, index), ...toPieces(piece.sep), { ...piece, sep: after }, ...pieces.slice(index + 1)];
  }

  const { piece, index } = left;
  const [before, rest] = splitAt(piece.seg, startOf(first) - alongOf(piece.seg));
  // 한 글자짜리 칸이 나란하면(칸마다 숫자 하나) 한 값으로 잇는다
  const isDigitBox = piece.annotation && piece.seg.str.length === 1 && block.length === 1 && first.str.length === 1;
  const next = pieces[index + 1];
  const tail = [
    ...(rest ? [{ ...piece, seg: rest, sep: after, from: startOf(first) }] : []),
    ...(next ? [{ ...next, sep: next.sep === '\n' || rest ? next.sep : after }] : []),
  ];
  return [...pieces.slice(0, index), { ...piece, seg: before }, ...toPieces(isDigitBox ? '' : ' '), ...tail, ...pieces.slice(index + 2)];
}

function insertBelow(pieces, block) {
  const own = block.map((seg) => ({ seg, sep: '\n', annotation: true }));
  const [first] = block;
  const height = (piece) => acrossOf(piece.seg) - acrossOf(first);
  const above = pieces.map((piece, index) => ({ piece, index }))
    .filter(({ piece }) => isParallel(piece.seg, first) && height(piece) > 0)
    .sort((a, b) => height(a.piece) - height(b.piece) || b.index - a.index)[0];
  const next = above && pieces[above.index + 1];
  const fits = above && (!next || (next.sep === '\n' && height(next) < 0));
  const at = fits ? above.index + 1 : pieces.length;
  return [...pieces.slice(0, at), ...own, ...pieces.slice(at)];
}

// 본문 한 조각에 라벨이 여럿이면('성명: ____ 연락처: ____') 칸 바로 앞의 빈칸에서 나눈다
function splitAt(seg, position) {
  const { str, charOffsets, charInks } = seg;
  if (!charOffsets || position >= charOffsets[str.length] - 1) return [seg, null];
  let at = 0;
  for (let i = 1; i < str.length; i++) {
    if (charOffsets[i] <= position + 1 && (BLANK.test(str[i]) || BLANK.test(str[i - 1]))) at = i;
  }
  while (at > 0 && /[\s_…]/.test(str[at - 1])) at -= 1;
  if (at === 0) return [seg, null];
  return [
    { ...seg, str: str.slice(0, at), charOffsets: charOffsets.slice(0, at + 1), charInks: charInks.slice(0, at) },
    { ...seg, str: str.slice(at), charOffsets: charOffsets.slice(at), charInks: charInks.slice(at) },
  ];
}

// 화면에 보여야 할 칸의 값. 선택 칸은 저장값 대신 보이는 이름으로 바꾼다.
function fieldValues(annotation) {
  if (!annotation.fieldType || annotation.fieldType === 'Btn' || annotation.fieldType === 'Sig') return [];
  return [annotation.fieldValue].flat()
    .map((v) => annotation.options?.find((o) => o.exportValue === v)?.displayValue ?? v)
    .filter((v) => !isBlankText(v));
}

function isUnreadDrawing(group, annotation) {
  if (group.images > 0) return true;
  if (isMark(annotation)) return false;
  if (group.glyphs.some((g) => !g.isSpace && (!g.str || UNREADABLE.test(g.str)))) return true;
  if (HANDWRITTEN.has(annotation?.annotationType) || annotation?.fieldType === 'Sig') return group.paths > 0;
  if (group.glyphs.some((g) => g.str.trim()) || SHAPE_ONLY.has(annotation?.annotationType)) return false;
  if (annotation?.fieldType) {
    return group.paths > 0 && (fieldValues(annotation).length > 0 || (group.paths > MAX_PLAIN_PATHS && !annotation.comb));
  }
  return group.paths > 0;
}

/**
 * 주석 하나를 점검한다.
 * drawings: 그려지지만 읽지 못함 · omitted: 원본에는 보이는데 결과에서 빠짐 · unseen: 보이지 않는 값·메모
 */
export function inspectAnnotation(annotation, group) {
  const values = fieldValues(annotation);
  const isWidget = Boolean(annotation.fieldType);
  const isFreeText = annotation.annotationType === AnnotationType.FREETEXT;
  const note = isWidget ? '' : annotation.contentsObj?.str || '';
  const drawn = group ? compact(group.glyphs.map((g) => g.str).join('')) : '';
  const isShown = (v) => drawn.includes(compact(v));

  if (group) {
    const hasUnseen = values.some((v) => !isShown(v)) || (!isBlankText(note) && !isShown(note));
    return [isUnreadDrawing(group, annotation) && 'drawings', hasUnseen && 'unseen'].filter(Boolean);
  }
  const isHidden = [FLAG_INVISIBLE, FLAG_HIDDEN, FLAG_NOVIEW].some((flag) => hasFlag(annotation, flag));
  const isVisibleInSource = !isHidden && annotation.annotationType !== AnnotationType.POPUP
    && (values.length > 0 || isFreeText || (annotation.hasAppearance && !isMark(annotation) && !SHAPE_ONLY.has(annotation.annotationType) && !isWidget)
      || (annotation.fieldType === 'Sig' && annotation.hasAppearance));
  if (isVisibleInSource) return ['omitted'];
  return values.length > 0 || (annotation.annotationType !== AnnotationType.POPUP && !isBlankText(note)) ? ['unseen'] : [];
}

const ITEMS = [
  ['unreadPages', '글자를 읽지 못한 쪽', 'manual',
    '그림으로만 된 쪽이거나 읽는 중 문제가 생긴 쪽입니다. 검사하지 못했고 결과에 그대로 보입니다. 원본과 결과를 직접 확인하십시오.'],
  ['drawings', '읽지 못한 도장·서명·주석', 'manual',
    '글자로 읽을 수 없는 도장·서명·필기입니다. 검사하지 못했고 결과에 그대로 보입니다. 개인정보가 있으면 원본에서 지운 뒤 다시 처리하십시오.'],
  ['images', '그림', 'manual', '그림 속 글자는 검사하지 않습니다. 그림에 개인정보가 있으면 원본에서 지운 뒤 다시 처리하십시오.'],
  ['omitted', '결과에서 빠지는 칸·주석', 'manual',
    '인쇄되지 않도록 설정됐거나 겉모양이 저장되지 않아 결과에 나오지 않습니다. 필요한 내용이면 원본을 PDF로 인쇄해 다시 저장한 뒤 처리하십시오.'],
  ['unseen', '보이지 않는 칸의 값·메모', 'handled', '화면에 보이지 않거나 보이는 글자와 다른 값, 메모입니다. 결과에는 들어가지 않습니다.'],
  ['xfa', 'XFA 양식 데이터', 'handled', '양식 프로그램용 데이터입니다. 결과에는 들어가지 않습니다.'],
];

/** 점검 수를 화면·보고서의 숨은 정보 목록 형식으로 바꾼다 */
export function toHiddenItems(counts) {
  return ITEMS.filter(([key]) => counts[key] > 0)
    .map(([key, label, status, note]) => ({ key, label, count: counts[key], status, note }));
}
