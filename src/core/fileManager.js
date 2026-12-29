// 파일 읽기·검증 (FR-103, NFR-006~008)

import { AppError } from './errors.js';

export const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB (NFR-103)

// 지원 형식: 글자가 없는 PDF(스캔)는 글자 인식 엔진을 쓸 수 있을 때만 처리한다.
export const SUPPORTED_EXTENSIONS = ['txt', 'csv', 'xlsx', 'docx', 'hwpx', 'hwp', 'pdf'];
export const PLANNED_EXTENSIONS = [];
export const REJECTED_EXTENSIONS = {
  xls: '구형 XLS 문서는 지원하지 않습니다. XLSX로 변환 후 사용해 주십시오.',
  doc: '구형 DOC 문서는 지원하지 않습니다. DOCX로 변환 후 사용해 주십시오.',
  xlsm: '매크로 포함 문서(XLSM)는 지원하지 않습니다.',
  exe: '실행파일은 처리할 수 없습니다.',
  zip: '압축파일은 처리할 수 없습니다.',
  jpg: '이미지 형식 문서는 지원하지 않습니다.',
  jpeg: '이미지 형식 문서는 지원하지 않습니다.',
  png: '이미지 형식 문서는 지원하지 않습니다.',
};

export function getExtension(fileName) {
  const idx = fileName.lastIndexOf('.');
  return idx >= 0 ? fileName.slice(idx + 1).toLowerCase() : '';
}

// 문서보안(DRM) 프로그램이 암호화한 파일의 머리 표지.
// 업무 PC는 저장 즉시 문서를 암호화하는 경우가 많다. 이런 파일은 "손상"이 아니라
// "DRM 적용"으로 안내해야 사용자가 해제 절차(보안 담당자 요청 등)를 밟을 수 있다.
const DRM_MARKERS = ['DRMONE', 'SCDSA', 'MARKANY', 'FSN_DRM', '<##FASOO', 'DOCUMENT SAFER'];

export function detectDrmHeader(bytes) {
  const head = bytes.subarray ? bytes.subarray(0, 64) : new Uint8Array(bytes).subarray(0, 64);
  let ascii = '';
  for (const b of head) ascii += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ' ';
  const upper = ascii.toUpperCase();
  return DRM_MARKERS.find((m) => upper.includes(m)) || null;
}

// 파일 검증 후 ArrayBuffer로 읽기
export async function validateAndRead(file) {
  const ext = getExtension(file.name);

  if (REJECTED_EXTENSIONS[ext]) {
    throw new AppError('E001', REJECTED_EXTENSIONS[ext]);
  }
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    if (PLANNED_EXTENSIONS.includes(ext)) {
      throw new AppError('E001', `${ext.toUpperCase()} 형식은 다음 단계에서 지원 예정입니다.`);
    }
    throw new AppError('E001');
  }
  if (file.size > MAX_FILE_SIZE) {
    throw new AppError('E002');
  }
  if (file.size === 0) {
    throw new AppError('E005', '파일 내용이 비어 있습니다.');
  }

  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new AppError('E003');
  }

  const drm = detectDrmHeader(new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength)));
  if (drm) {
    throw new AppError('E004', `문서보안(DRM) 프로그램이 암호화한 파일입니다(${drm}). 보안 담당자에게 해제를 요청하거나 반출 승인 절차로 해제한 사본을 사용하십시오`);
  }

  return { name: file.name, size: file.size, ext, buffer };
}

// 결과 파일 다운로드 (FR-603)
export function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Blob URL 즉시 해제 (기술명세서 Ⅷ-4)
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 결과 파일명 생성 (FR-604): 원본명_비식별.확장자
// 구형 HWP는 결과를 HWPX로 만들므로 확장자를 바꾼다.
export function resultFileName(sourceName, suffix = '_비식별') {
  const idx = sourceName.lastIndexOf('.');
  if (idx < 0) return sourceName + suffix;
  const ext = sourceName.slice(idx);
  return sourceName.slice(0, idx) + suffix + (ext.toLowerCase() === '.hwp' ? '.hwpx' : ext);
}

/**
 * 결과를 저장한다. 파일 시스템 접근 API가 있으면(크롬·엣지, http/https) 저장 위치를 고르는 창을
 * 원본 파일이 있던 폴더에서 연다. 원본 파일 자체를 덮어쓰는 것은 막는다.
 * 없으면 브라우저 기본 다운로드로 내려받는다.
 * @returns {Promise<{ saved: boolean, name?: string, picked?: boolean }>}
 */
export async function saveBlob(blob, fileName, { nearHandle = null } = {}) {
  const canPick = typeof window !== 'undefined' && window.isSecureContext && typeof window.showSaveFilePicker === 'function';
  if (canPick) {
    let handle;
    try {
      handle = await window.showSaveFilePicker({ suggestedName: fileName, startIn: nearHandle || 'documents', id: 'safedoc-result' });
    } catch (err) {
      if (err?.name === 'AbortError') return { saved: false };
      handle = null; // 지원하지 않는 옵션 등 — 기본 다운로드로
    }
    if (handle) {
      if (nearHandle && typeof handle.isSameEntry === 'function' && await handle.isSameEntry(nearHandle)) {
        throw new AppError('E008', '원본 파일에는 덮어쓸 수 없습니다. 다른 이름으로 저장하십시오.');
      }
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { saved: true, name: handle.name, picked: true };
    }
  }
  downloadBlob(blob, fileName);
  return { saved: true, name: fileName, picked: false };
}
