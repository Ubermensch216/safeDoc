// 처리 내역 보고서 — 결재·정보공개 결정 통지에 바로 첨부할 수 있는 한 장짜리 문서
// HWPX(한글)로 내려받거나 인쇄 화면으로 PDF 저장한다. 개인정보 원문은 넣지 않는다.

import { PII_TYPES, ACTION_LABELS } from '../detect/types.js';
import { LEGAL_BASES, PRESETS } from './presets.js';
import { buildHwpx } from './hwpxWriter.js';

export const HIDDEN_STATUS_LABELS = {
  handled: '자동 처리',
  scanned: '함께 검사',
  swept: '처리 값 함께 바꿈',
  manual: '직접 확인 필요',
};

const fmt = (iso) => new Date(iso).toLocaleString('ko-KR');

/** 보고서 구성 — HWPX와 인쇄 화면이 같은 내용을 쓴다 */
export function reportSections(summary) {
  const rows = [
    ['원본 파일', summary.sourceFileName],
    ['결과 파일', summary.resultFileName],
    ['처리 일시', fmt(summary.processedAt)],
    ['처리 목적', PRESETS[summary.preset]?.label || '-'],
    ['가림 사유', LEGAL_BASES[summary.legalBasis] || '-'],
    ['프로그램', `safeDoc ${summary.programVersion} (규칙 ${summary.ruleVersion})`],
  ];
  const counts = [
    ['탐지', `${summary.detectedCount}건`],
    ['처리', `${summary.processedCount}건`],
    ['제외', `${summary.excludedCount}건`],
    ['수동 추가', `${summary.manuallyAddedCount}건`],
    ['묶음 확인', `${summary.bulkConfirmedCount || 0}건`],
    ['AI 발견', `${summary.aiAddedCount || 0}건`],
  ];
  const typeRows = Object.entries(summary.typeCounts)
    .map(([t, n]) => [PII_TYPES[t]?.label || t, `${n}건`]);
  const actionRows = Object.entries(summary.actionCounts)
    .map(([a, n]) => [ACTION_LABELS[a] || a, `${n}건`]);
  const hygiene = summary.hygiene || {};
  const hiddenRows = (hygiene.items || [])
    .map((i) => [i.label, `${i.count}`, HIDDEN_STATUS_LABELS[i.status] || i.status]);

  const notes = [];
  if (hygiene.residueHidden > 0) notes.push(`결과 파일 재검사에서 처리한 값이 본문 밖에 ${hygiene.residueHidden}곳 남은 것으로 확인되었습니다. 반출 전 확인이 필요합니다.`);
  else if (hygiene.checked) notes.push('결과 파일 재검사: 처리한 값이 본문 밖(속성·링크·캐시 등)에 남지 않았습니다.');
  if (hygiene.sweptCount > 0) notes.push(`본문 밖 사본 ${hygiene.sweptCount}곳을 본문과 같은 문구로 바꿨습니다.`);
  if (summary.excludedCount > 0) notes.push(`처리에서 제외한 후보 ${summary.excludedCount}건은 결과 문서에 원문 그대로 남아 있습니다.`);
  if (summary.ai?.enabled && !summary.ai.completed) notes.push('AI 추가 탐지가 끝까지 완료되지 않았습니다. 미검사 구간은 사람이 직접 확인했습니다.');
  if ((hygiene.items || []).some((i) => i.status === 'manual')) notes.push('그림·포함 개체 속 글자는 자동 검사 대상이 아니므로 별도로 확인해야 합니다.');

  return { rows, counts, typeRows, actionRows, hiddenRows, notes };
}

export function buildReportHwpx(summary) {
  const s = reportSections(summary);
  const blocks = [
    { type: 'p', text: '개인정보 비식별 처리 내역', style: 'title' },
    { type: 'p', text: '' },
    { type: 'table', headers: ['항목', '내용'], rows: s.rows, widths: [1, 3] },
    { type: 'p', text: '' },
    { type: 'p', text: '1. 처리 건수', style: 'bold' },
    { type: 'table', headers: s.counts.map((c) => c[0]), rows: [s.counts.map((c) => c[1])] },
    { type: 'p', text: '' },
    { type: 'p', text: '2. 유형별·처리방식별 건수', style: 'bold' },
    { type: 'table', headers: ['개인정보 유형', '건수'], rows: s.typeRows.length ? s.typeRows : [['없음', '-']], widths: [3, 1] },
    { type: 'p', text: '' },
    { type: 'table', headers: ['처리방식', '건수'], rows: s.actionRows.length ? s.actionRows : [['없음', '-']], widths: [3, 1] },
    { type: 'p', text: '' },
    { type: 'p', text: '3. 숨은 정보 점검', style: 'bold' },
    ...(s.hiddenRows.length
      ? [{ type: 'table', headers: ['영역', '개수', '처리'], rows: s.hiddenRows, widths: [3, 1, 2] }]
      : [{ type: 'p', text: '이 형식에는 본문 밖 숨은 정보 영역이 없습니다.' }]),
    { type: 'p', text: '' },
    { type: 'p', text: '4. 참고', style: 'bold' },
    ...(s.notes.length ? s.notes : ['특이 사항 없음']).map((n) => ({ type: 'p', text: `- ${n}` })),
    { type: 'p', text: '' },
    { type: 'p', text: '이 보고서에는 개인정보 원문이 들어 있지 않습니다.' },
  ];
  return new Blob([buildHwpx(blocks, { title: '개인정보 비식별 처리 내역' })], { type: 'application/hwp+zip' });
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const tableHtml = (headers, rows) => `<table><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>`
  + `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

/** 인쇄(→PDF 저장)용 HTML 조각 */
export function buildReportPrintHtml(summary) {
  const s = reportSections(summary);
  return `<h1>개인정보 비식별 처리 내역</h1>
${tableHtml(['항목', '내용'], s.rows)}
<h2>1. 처리 건수</h2>
${tableHtml(s.counts.map((c) => c[0]), [s.counts.map((c) => c[1])])}
<h2>2. 유형별·처리방식별 건수</h2>
<div class="print-cols">${tableHtml(['개인정보 유형', '건수'], s.typeRows.length ? s.typeRows : [['없음', '-']])}${tableHtml(['처리방식', '건수'], s.actionRows.length ? s.actionRows : [['없음', '-']])}</div>
<h2>3. 숨은 정보 점검</h2>
${s.hiddenRows.length ? tableHtml(['영역', '개수', '처리'], s.hiddenRows) : '<p>이 형식에는 본문 밖 숨은 정보 영역이 없습니다.</p>'}
<h2>4. 참고</h2>
<ul>${(s.notes.length ? s.notes : ['특이 사항 없음']).map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>
<p class="print-foot">이 보고서에는 개인정보 원문이 들어 있지 않습니다.</p>`;
}
