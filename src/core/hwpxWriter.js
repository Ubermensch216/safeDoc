// 최소 HWPX 작성기 — 문단과 표만으로 한글에서 열리는 문서를 만든다.
// 처리 내역 보고서와 구형 HWP의 텍스트 결과에 쓴다.
//
// 한글은 글자 모양의 장평(ratio)·상대 크기(relSz)가 없으면 0%로 해석해 글자를 한 점에 겹쳐 그린다.
// 시험 문서 생성기(scripts/createAiTestDocuments.mjs)에서 한컴으로 확인한 구성을 그대로 쓴다.

import { zipSync, strToU8 } from 'fflate';

const NS = [
  'xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app"',
  'xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"',
  'xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"',
  'xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core"',
  'xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head"',
].join(' ');

const LANGS = ['HANGUL', 'LATIN', 'HANJA', 'JAPANESE', 'OTHER', 'SYMBOL', 'USER'];
const langAttrs = (value) => LANGS.map((lang) => `${lang.toLowerCase()}="${value}"`).join(' ');

// XML 1.0에서 쓸 수 없는 제어 문자는 공백으로 바꾼다
const esc = (s) => String(s ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const charPr = (id, height, { bold = false } = {}) => `<hh:charPr id="${id}" height="${height}" textColor="#000000" shadeColor="none" useFontSpace="0" useKerning="0" symMark="NONE" borderFillIDRef="2">`
  + `<hh:fontRef ${langAttrs(0)}/><hh:ratio ${langAttrs(100)}/><hh:spacing ${langAttrs(0)}/>`
  + `<hh:relSz ${langAttrs(100)}/><hh:offset ${langAttrs(0)}/>${bold ? '<hh:bold/>' : ''}`
  + '<hh:underline type="NONE" shape="SOLID" color="#000000"/><hh:strikeout shape="NONE" color="#000000"/>'
  + '<hh:outline type="NONE"/><hh:shadow type="NONE" color="#B2B2B2" offsetX="10" offsetY="10"/></hh:charPr>';

const BORDER = (type) => ['left', 'right', 'top', 'bottom']
  .map((side) => `<hh:${side}Border type="${type}" width="0.12 mm" color="#999999"/>`).join('');

const HEADER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hh:head ${NS} version="1.4" secCnt="1">
  <hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/>
  <hh:refList>
    <hh:fontfaces itemCnt="${LANGS.length}">${LANGS.map((lang) => `<hh:fontface lang="${lang}" fontCnt="1"><hh:font id="0" face="맑은 고딕" type="TTF" isEmbedded="0"/></hh:fontface>`).join('')}</hh:fontfaces>
    <hh:borderFills itemCnt="2"><hh:borderFill id="1" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0"><hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>${BORDER('SOLID')}</hh:borderFill><hh:borderFill id="2" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0"><hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>${BORDER('NONE')}</hh:borderFill></hh:borderFills>
    <hh:charProperties itemCnt="3">${charPr(0, 1000)}${charPr(1, 1100, { bold: true })}${charPr(2, 1500, { bold: true })}</hh:charProperties>
    <hh:paraProperties itemCnt="1"><hh:paraPr id="0" tabPrIDRef="0" condense="0" fontLineHeight="0" snapToGrid="1" suppressLineNumbers="0" checked="0"><hh:align horizontal="JUSTIFY" vertical="BASELINE"/><hh:lineSpacing type="PERCENT" value="160" unit="HWPUNIT"/></hh:paraPr></hh:paraProperties>
    <hh:styles itemCnt="1"><hh:style id="0" type="PARA" name="바탕글" engName="Normal" paraPrIDRef="0" charPrIDRef="0" nextStyleIDRef="0" langID="1042" lockForm="0"/></hh:styles>
  </hh:refList>
</hh:head>`;

const SEC_PR = `<hp:p id="1" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0"><hp:secPr id="" textDirection="HORIZONTAL" spaceColumns="1134" tabStop="8000" outlineShapeIDRef="1" memoShapeIDRef="0" textVerticalWidthHead="0" masterPageCnt="0"><hp:grid lineGrid="0" charGrid="0" wongogojiFormat="0"/><hp:startNum pageStartsOn="BOTH" page="0" pic="0" tbl="0" equation="0"/><hp:visibility hideFirstHeader="0" hideFirstFooter="0" hideFirstMasterPage="0" border="SHOW_ALL" fill="SHOW_ALL" hideFirstPageNum="0" hideFirstEmptyLine="0" showLineNumber="0"/><hp:pagePr landscape="WIDELY" width="59528" height="84188" gutterType="LEFT_ONLY"><hp:margin header="4252" footer="4252" gutter="0" left="8504" right="8504" top="5668" bottom="4252"/></hp:pagePr><hp:footNotePr><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/></hp:footNotePr><hp:endNotePr><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/></hp:endNotePr><hp:pageBorderFill type="BOTH" borderFillIDRef="1" textBorder="PAPER" headerInside="0" footerInside="0" fillArea="PAPER"><hp:offset left="1417" right="1417" top="1417" bottom="1417"/></hp:pageBorderFill></hp:secPr></hp:run></hp:p>`;

// 본문 폭 (A4 59528 - 좌우 여백 8504×2)
const BODY_WIDTH = 42520;

/**
 * @param {Array} blocks [{ type: 'p', text, style?: 'normal'|'bold'|'title', pageBreak? }
 *                        | { type: 'table', headers: string[], rows: string[][], widths?: number[] }]
 * @param {Object} meta { title }
 * @returns {Uint8Array} HWPX 바이트
 */
export function buildHwpx(blocks, { title = '' } = {}) {
  let id = 100;
  const para = (text, { style = 'normal', pageBreak = false } = {}) => {
    const cp = style === 'title' ? 2 : style === 'bold' ? 1 : 0;
    return `<hp:p id="${id++}" paraPrIDRef="0" styleIDRef="0" pageBreak="${pageBreak ? 1 : 0}" columnBreak="0" merged="0">`
      + `<hp:run charPrIDRef="${cp}"><hp:t>${esc(text)}</hp:t></hp:run></hp:p>`;
  };
  const table = (headers, rows, widths) => {
    const colCnt = headers.length;
    const w = widths && widths.length === colCnt
      ? widths.map((x) => Math.round((x / widths.reduce((a, b) => a + b, 0)) * BODY_WIDTH))
      : headers.map(() => Math.floor(BODY_WIDTH / colCnt));
    const rowCnt = rows.length + 1;
    const row = (cells, r, head) => `<hp:tr>${cells.map((c, col) => `<hp:tc name="" header="${head ? 1 : 0}" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="1">`
      + '<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">'
      + para(c, { style: head ? 'bold' : 'normal' })
      + `</hp:subList><hp:cellAddr colAddr="${col}" rowAddr="${r}"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="${w[col]}" height="2400"/><hp:cellMargin left="510" right="510" top="141" bottom="141"/></hp:tc>`).join('')}</hp:tr>`;
    return `<hp:p id="${id++}" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">`
      + `<hp:tbl id="${id++}" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="1" rowCnt="${rowCnt}" colCnt="${colCnt}" cellSpacing="0" borderFillIDRef="1" noAdjust="0">`
      + `<hp:sz width="${w.reduce((a, b) => a + b, 0)}" widthRelTo="ABSOLUTE" height="${rowCnt * 2400}" heightRelTo="ABSOLUTE" protect="0"/>`
      + '<hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>'
      + '<hp:outMargin left="283" right="283" top="283" bottom="283"/><hp:inMargin left="510" right="510" top="141" bottom="141"/>'
      + row(headers, 0, true) + rows.map((r, i) => row(r, i + 1, false)).join('')
      + '</hp:tbl></hp:run></hp:p>';
  };

  const body = blocks.map((b) => (b.type === 'table'
    ? table(b.headers, b.rows, b.widths)
    : para(b.text, { style: b.style, pageBreak: b.pageBreak }))).join('\n');

  const section = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<hs:sec ${NS}>\n${SEC_PR}\n${body}\n</hs:sec>`;
  const hpf = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf/" version="" unique-identifier="" id="">
  <opf:metadata><opf:title>${esc(title)}</opf:title><opf:language>ko</opf:language></opf:metadata>
  <opf:manifest><opf:item id="header" href="Contents/header.xml" media-type="application/xml"/><opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/></opf:manifest>
  <opf:spine><opf:itemref idref="header" linear="yes"/><opf:itemref idref="section0" linear="yes"/></opf:spine>
</opf:package>`;

  return zipSync({
    // mimetype은 첫 항목·무압축이어야 한다 (OCF 규칙)
    mimetype: [strToU8('application/hwp+zip'), { level: 0 }],
    'version.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" targetApplication="WORDPROCESSOR" major="5" minor="1" micro="0" buildNumber="0" os="1"/>'),
    'META-INF/container.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><ocf:container xmlns:ocf="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><ocf:rootfiles><ocf:rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/></ocf:rootfiles></ocf:container>'),
    'META-INF/manifest.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>'),
    'Contents/content.hpf': strToU8(hpf),
    'Contents/header.xml': strToU8(HEADER),
    'Contents/section0.xml': strToU8(section),
  });
}

// 줄 단위 텍스트를 문단으로 만든다 (구형 HWP 결과용)
export function textToBlocks(text) {
  return text.split(/\r?\n/).map((line) => ({ type: 'p', text: line }));
}
