import { readFileSync } from 'node:fs';
import { loadTestDocument } from './helpers/documents.js';
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { parsePdf, buildPdfResult, sliceGeometry } from '../src/parsers/pdf.js';
import { parseDocument, buildResult, restoreDocument } from '../src/core/analyzer.js';

async function makeTextPdf(text = 'Contact test@example.com') {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 200]);
  page.drawText(text, { x: 40, y: 120, size: 14, font });
  return (await doc.save()).buffer;
}

describe('PDF 처리', () => {
  it('부분 문자열 가림은 글자별 실제 폭 정보를 우선 사용한다', () => {
    const seg = {
      str: 'Wi한글', width: 40,
      charOffsets: [0, 15, 20, 30, 40],
    };
    expect(sliceGeometry(seg, 1, 3)).toEqual({ offset: 15, width: 15 });
  });

  it('글자 폭 정보가 없으면 전체 폭 비례값으로 폴백한다', () => {
    const seg = { str: 'abcd', width: 40, charOffsets: null };
    expect(sliceGeometry(seg, 1, 3)).toEqual({ offset: 10, width: 20 });
  });
  it('텍스트 레이어와 페이지 정보를 추출한다', async () => {
    const parsed = await parsePdf(await makeTextPdf(), { render: false });

    expect(parsed.format).toBe('pdf');
    expect(parsed.text).toContain('test@example.com');
    expect(parsed.meta.pageCount).toBe(1);
    expect(parsed.segments.length).toBeGreaterThan(0);
  });

  it('공통 분석 진입점에서 PDF를 비동기로 파싱한다', async () => {
    const buffer = await makeTextPdf();
    const parsed = await parseDocument({ ext: 'pdf', buffer });

    expect(parsed.format).toBe('pdf');
    expect(parsed.text).toContain('test@example.com');
  });

  it('결과 PDF를 생성하고 원문 텍스트를 포함하지 않는다', async () => {
    const parsed = await parsePdf(await makeTextPdf(), { render: false });
    const start = parsed.text.indexOf('test@example.com');
    const applied = [{
      start,
      end: start + 'test@example.com'.length,
      replacementText: '[이메일_001]',
    }];

    const blob = await buildPdfResult(parsed, applied);
    const result = await parsePdf(await blob.arrayBuffer(), { render: false });

    expect(blob.type).toBe('application/pdf');
    expect(result.text).not.toContain('test@example.com');
    expect(result.text).toContain('[이메일_001]');
  });

  it('공통 결과 생성 진입점은 Blob을 반환한다', async () => {
    const parsed = await parsePdf(await makeTextPdf(), { render: false });
    const blob = await buildResult(parsed, parsed.text, []);

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('application/pdf');
  });

  it('텍스트 레이어가 없는 PDF는 거부한다', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    const buffer = (await doc.save()).buffer;

    await expect(parsePdf(buffer, { render: false })).rejects.toThrow(/E006/);
  });

  it('PDF 파일 복원은 명시적으로 거부한다', async () => {
    const parsed = await parsePdf(await makeTextPdf(), { render: false });

    await expect(restoreDocument(parsed, { mappings: [] })).rejects.toThrow(/PDF는 파일 복원을 지원하지 않습니다/);
  });

  it('test/documents의 PDF 시험 문서는 3페이지 이상이며 표와 본문 텍스트를 추출한다', async () => {
    const buffer = loadTestDocument('06_개인정보_처리현황_보고서.pdf');
    if (!buffer) return; // DRM으로 암호화되어 읽을 수 없는 환경
    const parsed = await parsePdf(buffer, { render: false });

    expect(parsed.meta.pageCount).toBeGreaterThanOrEqual(3);
    expect(parsed.text).toContain('김서연');
    expect(parsed.text).toContain('응우옌 티 흐엉');
    expect(parsed.text).toContain('900101-1234567');
  });
});
