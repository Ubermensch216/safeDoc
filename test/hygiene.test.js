// 결과 파일 위생 — 본문 밖에 남는 원문 (보고서 2.1·2.2 실측 사례의 회귀시험)

import { describe, it, expect } from 'vitest';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { parseZipDocument, buildZipResult } from '../src/parsers/xmlDoc.js';
import { acceptDocxRevisions, sweepTargets } from '../src/parsers/docHygiene.js';
import { detectAll, resetIdCounter } from '../src/detect/engine.js';
import { applyToText } from '../src/core/deidentify.js';
import { WorkSession } from '../src/core/session.js';
import { REVIEW_STATES, setReviewState } from '../src/core/reviewState.js';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function makeDocx() {
  const document = `<?xml version="1.0"?><w:document ${W}><w:body>
<w:p><w:r><w:t>민원인 홍길동, 연락처 010-1234-5678, 메일 hong@example.com</w:t></w:r></w:p>
<w:p><w:del w:id="1" w:author="김담당" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>이전 연락처 010-9999-8888</w:delText></w:r></w:del></w:p>
<w:p><w:ins w:id="2" w:author="김담당"><w:r><w:t>추가된 문장</w:t></w:r></w:ins><w:r><w:rPr><w:del w:id="3" w:author="김담당"/></w:rPr><w:t>유지 문장</w:t></w:r></w:p>
<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "mailto:hong@example.com" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>담당자에게 메일</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
</w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8('<Types><Override PartName="/docProps/thumbnail.jpeg" ContentType="image/jpeg"/></Types>'),
    '_rels/.rels': strToU8('<Relationships><Relationship Id="rId4" Type="thumbnail" Target="docProps/thumbnail.jpeg"/></Relationships>'),
    'word/document.xml': strToU8(document),
    'word/_rels/document.xml.rels': strToU8('<Relationships><Relationship Id="rId9" Type="hyperlink" Target="mailto:hong@example.com" TargetMode="External"/></Relationships>'),
    'docProps/core.xml': strToU8('<cp:coreProperties><dc:creator>홍길동</dc:creator><cp:lastModifiedBy>홍길동</cp:lastModifiedBy><dc:title>민원 회신</dc:title></cp:coreProperties>'),
    'docProps/app.xml': strToU8('<Properties><Company>홍길동상회</Company></Properties>'),
    'docProps/thumbnail.jpeg': new Uint8Array([0xff, 0xd8, 0xff]),
    'word/media/image1.png': new Uint8Array([1, 2, 3]),
  }).buffer;
}

function processAll(parsed, { exclude = [] } = {}) {
  resetIdCounter();
  const session = new WorkSession();
  session.candidates = detectAll(parsed.text);
  for (const c of session.candidates) {
    setReviewState(c, exclude.includes(c.originalText) ? REVIEW_STATES.EXCLUDE : REVIEW_STATES.PROCESS);
  }
  return { session, ...applyToText(parsed.text, session.candidates, session) };
}

async function build(parsed, applied) {
  const blob = buildZipResult(parsed, applied);
  const out = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const where = (needle) => Object.keys(out).filter((k) => strFromU8(out[k]).includes(needle));
  return { out, where };
}

describe('DOCX 변경 추적 수락', () => {
  it('삭제 글자는 지우고 삽입 글자는 남기며, 문단 기호 삭제 표시가 다음 내용을 삼키지 않는다', () => {
    const xml = '<w:p><w:del w:author="a"><w:r><w:delText>지움</w:delText></w:r></w:del>'
      + '<w:r><w:rPr><w:del w:id="3" w:author="a"/></w:rPr><w:t>유지</w:t></w:r>'
      + '<w:ins w:author="a"><w:r><w:t>삽입</w:t></w:r></w:ins>'
      + '<w:r><w:rPr><w:b/><w:rPrChange w:author="a"><w:rPr/></w:rPrChange></w:rPr><w:t>서식</w:t></w:r></w:p>';
    const { xml: out, count } = acceptDocxRevisions(xml);
    expect(out).not.toContain('지움');
    expect(out).not.toContain('w:delText');
    expect(out).toContain('유지');
    expect(out).toContain('삽입');
    expect(out).not.toContain('<w:ins');
    expect(out).not.toContain('rPrChange');
    expect(out).toContain('서식');
    expect(count).toBe(4);
  });
});

describe('DOCX 숨은 영역 (보고서 2.1 실측 사례)', () => {
  it('변경 추적 삭제 글자·필드 명령·링크 주소·문서 속성·작성자 이름이 결과에 남지 않는다', async () => {
    const parsed = parseZipDocument(makeDocx(), 'docx');
    expect(parsed.text).not.toContain('010-9999-8888'); // 삭제 글자는 분석 대상에서도 빠진다
    expect(parsed.text).toContain('추가된 문장');
    const { applied } = processAll(parsed);
    const { out, where } = await build(parsed, applied);

    for (const leaked of ['010-1234-5678', '010-9999-8888', 'hong@example.com', '홍길동', '김담당']) {
      expect(where(leaked), leaked).toEqual([]);
    }
    // 문서 제목처럼 이름이 아닌 속성은 유지한다
    expect(strFromU8(out['docProps/core.xml'])).toContain('<dc:title>민원 회신</dc:title>');
    // 미리보기 그림과 그 관계 선언이 함께 사라진다
    expect(out['docProps/thumbnail.jpeg']).toBeUndefined();
    expect(strFromU8(out['_rels/.rels'])).not.toContain('thumbnail');
    expect(strFromU8(out['[Content_Types].xml'])).not.toContain('thumbnail');
    // 링크는 같은 치환 문구로 바뀐다 (부분 마스킹 정책)
    expect(strFromU8(out['word/_rels/document.xml.rels'])).toMatch(/mailto:ho\*+@example\.com/);
    expect(parsed.buildReport.residue.hiddenTotal).toBe(0);
    expect(parsed.buildReport.sweptCount).toBeGreaterThanOrEqual(2);
  });

  it('제외한 값은 본문에 그대로 두되, 같은 값이 처리된 곳이 있으면 본문 밖 사본은 바꾼다', async () => {
    const parsed = parseZipDocument(makeDocx(), 'docx');
    const { applied } = processAll(parsed, { exclude: ['hong@example.com'] });
    const { out } = await build(parsed, applied);
    // 이메일을 제외했으므로 본문에도 링크에도 원문이 남는다(사용자 판단)
    expect(strFromU8(out['word/document.xml'])).toContain('hong@example.com');
    expect(sweepTargets(applied).map((t) => t.value)).not.toContain('hong@example.com');
  });

  it('점검표에 변경 추적·필드·링크·속성·그림을 상태와 함께 담는다', () => {
    const parsed = parseZipDocument(makeDocx(), 'docx');
    const byKey = Object.fromEntries(parsed.hiddenItems.map((i) => [i.key, i]));
    expect(byKey.revisions.status).toBe('handled');
    expect(byKey.revisions.count).toBeGreaterThanOrEqual(2);
    expect(byKey.fields.status).toBe('swept');
    expect(byKey.links.count).toBe(1);
    expect(byKey.docProps.count).toBe(3);
    expect(byKey.thumbnail.count).toBe(1);
    expect(byKey.images.status).toBe('manual');
  });
});

function makeXlsx() {
  const workbook = '<workbook><sheets><sheet name="명단" sheetId="1" r:id="rId1"/><sheet name="홍길동_급여" sheetId="2" state="hidden" r:id="rId2"/></sheets>'
    + '<definedNames><definedName name="담당">\'홍길동_급여\'!$A$1</definedName></definedNames></workbook>';
  const shared = '<sst><si><t>성명</t></si><si><t>홍길동</t></si><si><t>연락처</t></si><si><t>010-2222-3333</t></si></sst>';
  const sheet = '<worksheet><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>2</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>3</v></c></row>'
    + '<row r="3"><c r="A3" t="str"><f>"담당: 홍길동"</f><v>담당: 홍길동</v></c></row>'
    + '</sheetData></worksheet>';
  const pivotDef = '<pivotCacheDefinition r:id="rId1"><cacheFields><cacheField name="성명"><sharedItems><s v="홍길동"/></sharedItems></cacheField></cacheFields></pivotCacheDefinition>';
  const pivotRec = '<pivotCacheRecords><r><x v="0"/><s v="010-2222-3333"/></r></pivotCacheRecords>';
  const chart = '<c:chartSpace><c:chart><c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>홍길동</c:v></c:pt></c:strCache></c:strRef></c:tx></c:ser></c:chart></c:chartSpace>';
  const drawing = '<xdr:wsDr><xdr:sp><xdr:txBody><a:p><a:r><a:t>연락 담당 김영희 010-4444-5555</a:t></a:r></a:p></xdr:txBody></xdr:sp></xdr:wsDr>';
  const person = '<personList><person displayName="박검토" id="{1}" userId="park@corp.example" providerId="AD"/></personList>';
  const threaded = '<ThreadedComments><threadedComment ref="A2" personId="{1}"><text>확인 요청 010-2222-3333</text></threadedComment></ThreadedComments>';
  const comments = '<comments><authors><author>박검토</author></authors><commentList><comment ref="A1" authorId="0"><text><r><t>메모</t></r></text></comment></commentList></comments>';
  return zipSync({
    '[Content_Types].xml': strToU8('<Types/>'),
    'xl/workbook.xml': strToU8(workbook),
    'xl/sharedStrings.xml': strToU8(shared),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
    'xl/pivotCache/pivotCacheDefinition1.xml': strToU8(pivotDef),
    'xl/pivotCache/pivotCacheRecords1.xml': strToU8(pivotRec),
    'xl/charts/chart1.xml': strToU8(chart),
    'xl/drawings/drawing1.xml': strToU8(drawing),
    'xl/persons/person.xml': strToU8(person),
    'xl/threadedComments/threadedComment1.xml': strToU8(threaded),
    'xl/comments1.xml': strToU8(comments),
    'docProps/core.xml': strToU8('<cp:coreProperties><dc:creator>박검토</dc:creator></cp:coreProperties>'),
  }).buffer;
}

describe('XLSX 숨은 영역 (보고서 2.2)', () => {
  it('피벗 캐시·차트·시트 이름·수식·이름 정의·작성자에 원문이 남지 않는다', async () => {
    const parsed = parseZipDocument(makeXlsx(), 'xlsx');
    // 도형 속 글자와 스레드 메모도 분석 대상이다
    expect(parsed.text).toContain('010-4444-5555');
    expect(parsed.text).toContain('확인 요청');
    const { session, applied } = processAll(parsed);
    // 성명 열의 홍길동은 열 힌트가 없는 이 시험에서는 엔진이 잡지 못할 수 있으므로 직접 추가한다
    if (!applied.some((a) => a.originalText === '홍길동')) {
      const at = parsed.text.indexOf('홍길동');
      applied.push({ start: at, end: at + 3, originalText: '홍길동', type: 'PERSON_NAME', replacementText: session.getReplacement('PERSON_NAME', '홍길동') });
    }
    const { out, where } = await build(parsed, applied);
    for (const leaked of ['홍길동', '010-2222-3333', '010-4444-5555', '박검토', 'park@corp.example']) {
      expect(where(leaked), leaked).toEqual([]);
    }
    const workbook = strFromU8(out['xl/workbook.xml']);
    // 시트 이름에 쓸 수 없는 대괄호는 _로 바뀐다
    expect(workbook).toMatch(/name="_성명_\d{3}__급여"/);
    expect(workbook).toMatch(/'_성명_\d{3}__급여'!\$A\$1/);
    expect(strFromU8(out['xl/pivotCache/pivotCacheDefinition1.xml'])).toContain('refreshOnLoad="1"');
    expect(parsed.buildReport.residue.hiddenTotal).toBe(0);

    const keys = parsed.hiddenItems.map((i) => i.key);
    for (const k of ['hiddenSheets', 'comments', 'threaded', 'drawings', 'pivot', 'charts', 'sheetNames', 'formulas', 'definedNames', 'docProps']) {
      expect(keys, k).toContain(k);
    }
  });
});

function makeHwpx() {
  const section = '<hs:sec><hp:p><hp:run><hp:t>신청인 김철수 (010-9876-5432)</hp:t></hp:run></hp:p>'
    + '<hp:p><hp:run><hp:ctrl><hp:fieldBegin type="HYPERLINK"><hp:parameters><hp:stringParam name="Command">mailto:chulsoo@example.com;1;0;0;</hp:stringParam></hp:parameters></hp:fieldBegin></hp:ctrl><hp:t>메일 chulsoo@example.com</hp:t></hp:run></hp:p></hs:sec>';
  const master = '<masterPage><hp:subList><hp:p><hp:run><hp:t>작성: 김철수</hp:t></hp:run></hp:p></hp:subList></masterPage>';
  const header = '<hh:head><hh:trackChangeConfig/><hh:trackChangeAuthors><hh:trackChangeAuthor id="1" name="이수정" mark="1"/></hh:trackChangeAuthors></hh:head>';
  return zipSync({
    mimetype: strToU8('application/hwp+zip'),
    'Contents/section0.xml': strToU8(section),
    'Contents/masterpage0.xml': strToU8(master),
    'Contents/header.xml': strToU8(header),
    'Contents/content.hpf': strToU8('<opf:package><opf:meta name="creator" content="text">김철수</opf:meta></opf:package>'),
    'Preview/PrvText.txt': strToU8('신청인 김철수'),
  }).buffer;
}

describe('HWPX 숨은 영역', () => {
  it('바탕쪽 글자를 분석하고 하이퍼링크 명령·변경 추적 작성자를 정리한다', async () => {
    const parsed = parseZipDocument(makeHwpx(), 'hwpx');
    expect(parsed.text).toContain('작성: 김철수');
    const { applied } = processAll(parsed);
    const { out, where } = await build(parsed, applied);
    for (const leaked of ['김철수', '010-9876-5432', 'chulsoo@example.com', '이수정']) {
      expect(where(leaked), leaked).toEqual([]);
    }
    expect(strFromU8(out['Contents/section0.xml'])).toMatch(/mailto:ch\*+@example\.com/);
    const keys = parsed.hiddenItems.map((i) => i.key);
    expect(keys).toEqual(expect.arrayContaining(['preview', 'masterpage', 'fields', 'trackChanges', 'docProps']));
  });
});
