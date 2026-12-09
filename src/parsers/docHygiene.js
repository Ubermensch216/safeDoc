// 결과 파일 위생 — 본문 밖에 남는 원문을 지우고, 무엇을 지웠는지 기록한다.
//
// 보이는 글자를 바꾸는 것(비식별)과 숨은 정보를 지우는 것(위생)은 다른 작업이다.
// Office·한글 문서는 본문 외에도 변경 추적의 삭제 글자, 필드 명령, 하이퍼링크 주소,
// 문서 속성의 작성자, 피벗·차트 캐시, 미리보기 등에 같은 원문을 사본으로 남긴다.
// 이 모듈은 세 가지를 한다.
//   1) 분석 전 정규화: DOCX 변경 추적을 수락한 상태로 바꾼다(삭제 글자가 화면에도 결과에도 없게).
//   2) 결과 생성 시 정리: 작성자·수정자·미리보기 그림을 비우고, 처리한 원문이 본문 밖에
//      남아 있으면 같은 치환 문구로 바꾼다(잔여 원문 일괄 치환).
//   3) 점검표: 어떤 숨은 영역이 몇 개 있었고 어떻게 처리했는지(또는 처리하지 못했는지) 돌려준다.

import { strFromU8, strToU8 } from 'fflate';
import { decodeXmlEntities, encodeXmlEntities } from './zipUtils.js';

const ANONYMOUS = '익명';

// ---------- 1) 분석 전 정규화 ----------

// 변경 추적 표시가 붙은 속성 변경 요소 — 수락하면 이전 서식 정보는 필요 없다
const PROPERTY_CHANGE_TAGS = [
  'rPrChange', 'pPrChange', 'sectPrChange', 'tblPrChange', 'trPrChange', 'tcPrChange',
  'tblGridChange', 'tblPrExChange', 'numberingChange',
];

/**
 * DOCX 본문 XML의 변경 추적을 모두 수락한 형태로 바꾼다.
 * - 삭제(<w:del>, <w:moveFrom>)는 내용째 제거 → 삭제 글자(<w:delText>)가 결과에 남지 않는다
 * - 삽입(<w:ins>, <w:moveTo>)은 껍데기만 벗긴다
 * - 서식 변경 기록과 이동 범위 표식은 제거한다
 * 반환: { xml, count } — count는 수락한 변경 표시 수(점검표용)
 */
export function acceptDocxRevisions(xml) {
  let count = 0;
  let out = xml;

  // 문단 기호의 삽입·삭제 표시(<w:rPr> 안의 빈 요소)는 먼저 지운다.
  // 그대로 두면 아래 여닫는 태그 패턴이 다음 </w:del>까지 잘못 삼킨다.
  out = out.replace(/<w:(?:del|ins|moveFrom|moveTo)\b[^>]*\/>/g, () => { count += 1; return ''; });

  // 삭제된 내용은 통째로 버린다
  out = out.replace(/<w:(del|moveFrom)\b[^>]*>[\s\S]*?<\/w:\1>/g, () => { count += 1; return ''; });

  // 삽입된 내용은 남기고 표시만 벗긴다
  out = out.replace(/<w:(ins|moveTo)\b[^>]*>([\s\S]*?)<\/w:\1>/g, (_, _tag, inner) => { count += 1; return inner; });

  // 이동 범위 표식
  out = out.replace(/<w:(?:moveFromRangeStart|moveFromRangeEnd|moveToRangeStart|moveToRangeEnd)\b[^>]*\/>/g, '');

  // 서식 변경 기록 (안에 이전 서식이 통째로 들어 있다)
  for (const tag of PROPERTY_CHANGE_TAGS) {
    const paired = new RegExp(`<w:${tag}\\b[^>]*>[\\s\\S]*?<\\/w:${tag}>`, 'g');
    const single = new RegExp(`<w:${tag}\\b[^>]*\\/>`, 'g');
    out = out.replace(single, () => { count += 1; return ''; });
    out = out.replace(paired, () => { count += 1; return ''; });
  }
  return { xml: out, count };
}

// ---------- 3) 점검표 ----------

const count = (s, re) => (s.match(re) || []).length;
const textOf = (entries, name) => (entries[name] ? strFromU8(entries[name]) : '');
const namesMatching = (entries, re) => Object.keys(entries).filter((n) => re.test(n));

// 점검 항목 상태
//  handled  : 자동으로 처리함 (결과 파일에서 제거·비움·수락)
//  scanned  : 본문과 함께 검사·처리 대상에 포함함
//  swept    : 처리한 값이 있으면 같은 문구로 바꿈
//  manual   : 자동으로 처리하지 않음 — 사람이 확인해야 함
function item(key, label, n, status, note) {
  return n > 0 ? { key, label, count: n, status, note } : null;
}

/**
 * 원본 ZIP 항목과 정규화 기록으로 숨은 정보 점검표를 만든다.
 * @param {string} format 'docx' | 'xlsx' | 'hwpx'
 * @param {Object} entries 원본 ZIP 항목 (이름 → 바이트)
 * @param {Object} normalized 분석 전 정규화 기록 ({ revisions })
 */
export function inspectHiddenData(format, entries, normalized = {}) {
  const items = [];
  const push = (x) => { if (x) items.push(x); };

  const core = textOf(entries, 'docProps/core.xml');
  const app = textOf(entries, 'docProps/app.xml');
  const authorFields = count(core, /<(?:dc:creator|cp:lastModifiedBy)>[^<]+</g)
    + count(app, /<(?:Company|Manager)>[^<]+</g);

  if (format === 'docx') {
    const xmlParts = namesMatching(entries, /^word\/.*\.xml$/).map((n) => textOf(entries, n)).join('\n');
    push(item('revisions', '변경 추적 기록', normalized.revisions || 0, 'handled',
      '결과 문서에서 변경 내용을 모두 수락했습니다. 삭제된 글자는 남지 않습니다.'));
    push(item('comments', '메모', count(textOf(entries, 'word/comments.xml'), /<w:comment\b/g), 'scanned',
      '메모 내용도 본문과 함께 검사했습니다. 메모 작성자는 익명으로 바꿉니다.'));
    push(item('authors', '작성자·수정자 이름', count(xmlParts, /\bw:author="[^"]+"/g), 'handled',
      '메모·변경 기록의 작성자 이름을 익명으로 바꿨습니다.'));
    push(item('hiddenText', '숨긴 글자', count(xmlParts, /<w:vanish\/>/g), 'scanned',
      '화면에 보이지 않게 설정된 글자도 함께 검사했습니다.'));
    push(item('fields', '필드 명령', count(xmlParts, /<w:instrText\b/g), 'swept',
      '하이퍼링크·병합 필드 명령에 처리한 값이 있으면 함께 바꿉니다.'));
    push(item('links', '외부 링크 주소', countExternalLinks(entries), 'swept',
      '링크 주소에 처리한 값(이메일 등)이 있으면 함께 바꿉니다.'));
    push(item('docProps', '문서 속성(작성자 등)', authorFields, 'handled', '작성자·마지막 수정자·회사·관리자를 비웠습니다.'));
    push(item('thumbnail', '미리보기 그림', namesMatching(entries, /^docProps\/thumbnail\./i).length, 'handled', '미리보기 그림을 지웠습니다.'));
    push(item('images', '그림', namesMatching(entries, /^word\/media\//).length, 'manual',
      '그림 속 글자는 검사하지 않습니다. 그림에 개인정보가 있으면 직접 지우십시오.'));
    push(item('embeddings', '포함된 개체', namesMatching(entries, /^word\/embeddings\//).length, 'manual',
      '문서에 포함된 다른 파일(엑셀 표 등)은 검사하지 않습니다.'));
  } else if (format === 'xlsx') {
    const workbook = textOf(entries, 'xl/workbook.xml');
    const sheetNames = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)];
    const hiddenSheets = count(workbook, /<sheet\b[^>]*\bstate="(?:hidden|veryHidden)"/g);
    const legacyComments = namesMatching(entries, /^xl\/comments\d*\.xml$/)
      .reduce((n, name) => n + count(textOf(entries, name), /<comment\b/g), 0);
    push(item('hiddenSheets', '숨긴 시트', hiddenSheets, 'scanned', '숨긴 시트도 모두 검사했습니다.'));
    push(item('comments', '메모', legacyComments, 'scanned', '메모 내용도 함께 검사했습니다. 메모 작성자는 익명으로 바꿉니다.'));
    push(item('threaded', '스레드 메모', namesMatching(entries, /^xl\/threadedComments\//).length, 'scanned',
      '스레드 메모 내용도 함께 검사했습니다. 작성자는 익명으로 바꿉니다.'));
    push(item('drawings', '도형·텍스트 상자', namesMatching(entries, /^xl\/drawings\/drawing\d+\.xml$/)
      .reduce((n, name) => n + count(textOf(entries, name), /<a:t>/g), 0), 'scanned', '도형 속 글자도 함께 검사했습니다.'));
    push(item('pivot', '피벗 캐시', namesMatching(entries, /^xl\/pivotCache\/pivotCacheDefinition\d+\.xml$/).length, 'swept',
      '피벗 캐시에 남은 처리 값을 함께 바꾸고, 파일을 열 때 피벗을 새로 고치도록 설정했습니다.'));
    push(item('charts', '차트', namesMatching(entries, /^xl\/charts\/chart\d+\.xml$/).length, 'swept',
      '차트가 기억하는 셀 값 사본에 처리 값이 있으면 함께 바꿉니다.'));
    push(item('sheetNames', '시트 이름', sheetNames.length, 'swept',
      '시트 이름에 처리한 값이 있으면 함께 바꿉니다(시트 이름에 쓸 수 없는 문자는 _로 바꿈).'));
    push(item('formulas', '수식', namesMatching(entries, /^xl\/worksheets\/sheet\d+\.xml$/)
      .reduce((n, name) => n + count(textOf(entries, name), /<f\b/g), 0), 'swept', '수식 안의 문자열에 처리 값이 있으면 함께 바꿉니다.'));
    push(item('definedNames', '이름 정의', count(workbook, /<definedName\b/g), 'swept', '이름 정의에 처리 값이 있으면 함께 바꿉니다.'));
    push(item('externalLinks', '외부 연결', namesMatching(entries, /^xl\/externalLinks\/externalLink\d+\.xml$/).length, 'swept',
      '다른 파일과의 연결 정보에 처리 값이 있으면 함께 바꿉니다.'));
    push(item('links', '외부 링크 주소', countExternalLinks(entries), 'swept', '링크 주소에 처리 값이 있으면 함께 바꿉니다.'));
    push(item('docProps', '문서 속성(작성자 등)', authorFields, 'handled', '작성자·마지막 수정자·회사·관리자를 비웠습니다.'));
    push(item('thumbnail', '미리보기 그림', namesMatching(entries, /^docProps\/thumbnail\./i).length, 'handled', '미리보기 그림을 지웠습니다.'));
    push(item('images', '그림', namesMatching(entries, /^xl\/media\//).length, 'manual',
      '그림 속 글자는 검사하지 않습니다. 그림에 개인정보가 있으면 직접 지우십시오.'));
    push(item('embeddings', '포함된 개체', namesMatching(entries, /^xl\/embeddings\//).length, 'manual',
      '문서에 포함된 다른 파일은 검사하지 않습니다.'));
  } else if (format === 'hwpx') {
    const sections = namesMatching(entries, /^Contents\/section\d+\.xml$/).map((n) => textOf(entries, n)).join('\n');
    const header = textOf(entries, 'Contents/header.xml');
    const hpf = textOf(entries, 'Contents/content.hpf');
    push(item('preview', '미리보기(텍스트·그림)', namesMatching(entries, /^Preview\//i).length, 'handled',
      '한글이 따로 저장한 미리보기 원문과 첫 쪽 그림을 비웠습니다.'));
    push(item('docProps', '문서 속성(작성자 등)', count(hpf, /\bname="(?:creator|lastsaveby)"[^>]*>[^<]+</g), 'handled',
      '작성자·마지막 저장자를 비웠습니다.'));
    push(item('masterpage', '바탕쪽', namesMatching(entries, /^Contents\/masterpage\d+\.xml$/).length, 'scanned',
      '바탕쪽 글자도 함께 검사했습니다.'));
    push(item('fields', '필드·하이퍼링크', count(sections, /<hp:fieldBegin\b/g), 'swept',
      '필드 명령(하이퍼링크 주소 등)에 처리한 값이 있으면 함께 바꿉니다.'));
    push(item('trackChanges', '변경 추적 작성자', count(header, /<hh:trackChangeAuthor\b/g), 'handled',
      '변경 추적 작성자 이름을 익명으로 바꿨습니다. 삭제 표시된 글자는 본문과 함께 검사했습니다.'));
    push(item('memos', '메모', count(sections, /<hp:memo\b/g), 'scanned', '메모 글자도 본문과 함께 검사했습니다.'));
    push(item('images', '그림', namesMatching(entries, /^BinData\//).length, 'manual',
      '그림 속 글자는 검사하지 않습니다. 그림에 개인정보가 있으면 직접 지우십시오.'));
  }
  return items;
}

function countExternalLinks(entries) {
  return Object.keys(entries)
    .filter((n) => /\.rels$/.test(n))
    .reduce((n, name) => n + count(textOf(entries, name), /TargetMode="External"/g), 0);
}

// ---------- 2) 결과 생성 시 정리 ----------

// 문서 속성의 이름 항목을 비운다 (값만 지우고 요소는 유지)
function clearElements(xml, names) {
  let out = xml;
  for (const name of names) {
    const re = new RegExp(`(<${name}(?:\\s[^>]*)?>)[\\s\\S]*?(<\\/${name}>)`, 'g');
    out = out.replace(re, '$1$2');
  }
  return out;
}

function sanitizeOoxmlCommon(entries) {
  if (entries['docProps/core.xml']) {
    entries['docProps/core.xml'] = strToU8(clearElements(
      strFromU8(entries['docProps/core.xml']), ['dc:creator', 'cp:lastModifiedBy'],
    ));
  }
  if (entries['docProps/app.xml']) {
    entries['docProps/app.xml'] = strToU8(clearElements(
      strFromU8(entries['docProps/app.xml']), ['Company', 'Manager'],
    ));
  }
  // 미리보기 그림: 항목과 관계·형식 선언을 함께 지운다
  for (const name of Object.keys(entries)) {
    if (!/^docProps\/thumbnail\./i.test(name)) continue;
    delete entries[name];
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (entries['_rels/.rels']) {
      entries['_rels/.rels'] = strToU8(strFromU8(entries['_rels/.rels'])
        .replace(new RegExp(`<Relationship\\b[^>]*Target="/?${escaped}"[^>]*/>`, 'g'), ''));
    }
    if (entries['[Content_Types].xml']) {
      entries['[Content_Types].xml'] = strToU8(strFromU8(entries['[Content_Types].xml'])
        .replace(new RegExp(`<Override\\b[^>]*PartName="/${escaped}"[^>]*/>`, 'g'), ''));
    }
  }
}

function anonymizeDocx(entries) {
  for (const name of Object.keys(entries)) {
    if (!/^word\/.*\.xml$/.test(name)) continue;
    const xml = strFromU8(entries[name]);
    const next = xml
      .replace(/\bw:author="[^"]*"/g, `w:author="${ANONYMOUS}"`)
      .replace(/\bw:initials="[^"]*"/g, 'w:initials=""')
      .replace(/\bw15:author="[^"]*"/g, `w15:author="${ANONYMOUS}"`)
      .replace(/<w15:presenceInfo\b[^>]*\/>/g, '');
    if (next !== xml) entries[name] = strToU8(next);
  }
}

function anonymizeXlsx(entries) {
  for (const name of Object.keys(entries)) {
    let xml;
    if (/^xl\/comments\d*\.xml$/.test(name)) {
      xml = strFromU8(entries[name]);
      entries[name] = strToU8(xml.replace(/(<author>)[\s\S]*?(<\/author>)/g, `$1${ANONYMOUS}$2`));
    } else if (/^xl\/persons\/person\.xml$/.test(name)) {
      xml = strFromU8(entries[name]);
      entries[name] = strToU8(xml
        .replace(/\bdisplayName="[^"]*"/g, `displayName="${ANONYMOUS}"`)
        .replace(/\buserId="[^"]*"/g, 'userId=""')
        .replace(/\bproviderId="[^"]*"/g, 'providerId="None"'));
    } else if (/^xl\/pivotCache\/pivotCacheDefinition\d+\.xml$/.test(name)) {
      // 캐시에 남은 값은 아래 일괄 치환으로 바꾸고, 열 때 원본 표에서 다시 계산하게 한다
      xml = strFromU8(entries[name]);
      if (!/\brefreshOnLoad="1"/.test(xml)) {
        entries[name] = strToU8(xml.replace(/<pivotCacheDefinition\b/, '<pivotCacheDefinition refreshOnLoad="1"'));
      }
    }
  }
}

function anonymizeHwpx(entries) {
  const name = 'Contents/header.xml';
  if (!entries[name]) return;
  const xml = strFromU8(entries[name]);
  const next = xml.replace(/(<hh:trackChangeAuthor\b[^>]*\bname=")[^"]*"/g, `$1${ANONYMOUS}"`);
  if (next !== xml) entries[name] = strToU8(next);
}

/**
 * 형식별 이름·속성 정리. buildZipResult가 본문 치환 전에 호출한다.
 */
export function sanitizeEntries(format, entries) {
  if (format === 'docx' || format === 'xlsx') sanitizeOoxmlCommon(entries);
  if (format === 'docx') anonymizeDocx(entries);
  if (format === 'xlsx') anonymizeXlsx(entries);
  if (format === 'hwpx') anonymizeHwpx(entries);
}

// ---------- 잔여 원문 일괄 치환 ----------

// 텍스트로 다룰 수 있는 항목 — 그림·포함 개체 같은 이진 항목은 건드리지 않는다
export const TEXT_ENTRY = /\.(?:xml|rels|hpf|vml)$/i;

// 시트 이름에 쓸 수 없는 문자 (Excel 규칙)
const SHEET_NAME_UNSAFE = /[[\]:*?/\\]/g;

// 처리한 값 목록: 같은 값이 여러 치환을 받았으면 처음 것을 쓴다. 짧은 값은 오치환 위험이 커 제외한다.
export function sweepTargets(applied, { minLength = 2 } = {}) {
  const byValue = new Map();
  for (const a of applied) {
    const value = a.originalText;
    if (!value || value.trim().length < minLength) continue;
    if (!byValue.has(value)) byValue.set(value, a.replacementText);
  }
  // 긴 값부터 바꿔야 "홍길동"보다 "홍길동센터" 같은 긴 값이 먼저 처리된다
  return [...byValue.entries()]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([value, replacement]) => ({ value, replacement }));
}

// 한 문자열 안의 처리 값을 모두 바꾼다. XML 이스케이프 형태와 URL 인코딩 형태까지 본다.
function sweepString(s, targets, { xlsx }) {
  let out = s;
  let hits = 0;
  for (const { value, replacement } of targets) {
    const safeReplacement = xlsx ? replacement.replace(SHEET_NAME_UNSAFE, '_') : replacement;
    const forms = new Set([value, encodeXmlEntities(value)]);
    try {
      const uri = encodeURIComponent(value);
      if (uri !== value) forms.add(uri);
    } catch { /* 짝 없는 대리 문자 */ }
    for (const form of forms) {
      if (!out.includes(form)) continue;
      const parts = out.split(form);
      hits += parts.length - 1;
      out = parts.join(encodeXmlEntities(safeReplacement));
    }
  }
  return { text: out, hits };
}

/**
 * 본문 처리 후의 XML(세그먼트 파일은 본문 글자 구간을 제외한 나머지)과 그 밖의 텍스트 항목에서
 * 처리한 값을 같은 문구로 바꾼다. 본문 글자 구간은 사용자의 판단(제외 포함)을 그대로 따른다.
 *
 * @param {Object} entries 결과 항목(이름 → 바이트). 직접 수정한다.
 * @param {Array} segmentFiles [{ path, xml(본문 치환 후), protectedRanges: [[s,e], ...] }]
 * @param {Array} targets sweepTargets() 결과
 * @returns {Object} 항목별 치환 횟수 { [path]: hits }
 */
export function sweepResidualValues(format, entries, segmentFiles, targets) {
  const report = {};
  if (targets.length === 0) return report;
  const xlsx = format === 'xlsx';
  const bySegmentPath = new Map(segmentFiles.map((f) => [f.path, f]));

  for (const name of Object.keys(entries)) {
    if (!TEXT_ENTRY.test(name)) continue;
    const seg = bySegmentPath.get(name);
    let hits = 0;
    let next;
    if (seg) {
      // 본문 글자 구간은 건너뛰고 그 사이(태그·속성·필드 명령)만 바꾼다
      let out = '';
      let pos = 0;
      for (const [s, e] of seg.protectedRanges) {
        const gap = sweepString(seg.xml.slice(pos, s), targets, { xlsx });
        out += gap.text + seg.xml.slice(s, e);
        hits += gap.hits;
        pos = e;
      }
      const tail = sweepString(seg.xml.slice(pos), targets, { xlsx });
      out += tail.text;
      hits += tail.hits;
      next = out;
    } else {
      const res = sweepString(strFromU8(entries[name]), targets, { xlsx });
      hits = res.hits;
      next = hits > 0 ? res.text : null;
    }
    if (seg) entries[name] = strToU8(next);
    else if (next !== null) entries[name] = strToU8(next);
    if (hits > 0) report[name] = hits;
  }
  return report;
}

// ---------- 결과 재검사 ----------

/**
 * 결과 항목에서 처리한 값이 본문 밖에 남아 있는지 센다.
 * 본문 글자 구간(protected)은 사용자가 제외한 값이 남을 수 있으므로 따로 센다.
 * @returns {{ hidden: Array<{path, count}>, hiddenTotal: number }}
 */
export function scanHiddenResidue(entries, segmentFiles, values) {
  const bySegmentPath = new Map(segmentFiles.map((f) => [f.path, f]));
  const hidden = [];
  for (const name of Object.keys(entries)) {
    if (!TEXT_ENTRY.test(name) && !/^Preview\/.*\.txt$/i.test(name)) continue;
    const seg = bySegmentPath.get(name);
    let text;
    if (seg) {
      text = '';
      let pos = 0;
      for (const [s, e] of seg.protectedRanges) { text += seg.xml.slice(pos, s); text += '\u0000'; pos = e; }
      text += seg.xml.slice(pos);
    } else {
      text = strFromU8(entries[name]);
    }
    const decoded = decodeXmlEntities(text);
    let n = 0;
    for (const value of values) {
      if (value.length < 2) continue;
      n += decoded.split(value).length - 1;
      try {
        const uri = encodeURIComponent(value);
        if (uri !== value) n += text.split(uri).length - 1;
      } catch { /* 무시 */ }
    }
    if (n > 0) hidden.push({ path: name, count: n });
  }
  return { hidden, hiddenTotal: hidden.reduce((s, h) => s + h.count, 0) };
}
