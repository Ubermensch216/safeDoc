// 시험 문서 읽기 도우미
//
// 문서보안(DRM) 프로그램이 설치된 PC에서는 작업 폴더의 시험 문서가 저장 즉시 암호화된다
// (예: Fasoo 계열은 파일 앞에 "DRMONE" 표지를 붙인다). 그 파일로는 형식 시험을 할 수 없으므로
// 저장소에 커밋된 원본(git HEAD)을 대신 읽는다. 둘 다 없으면 null을 돌려 시험을 건너뛰게 한다.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectDrmHeader } from '../../src/core/fileManager.js';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function loadTestDocument(name) {
  const bytes = readFileSync(new URL(`../documents/${name}`, import.meta.url));
  let data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (detectDrmHeader(data)) {
    try {
      data = new Uint8Array(execFileSync('git', ['show', `HEAD:test/documents/${name}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 }));
    } catch {
      return null;
    }
    if (detectDrmHeader(data)) return null;
  }
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
}
