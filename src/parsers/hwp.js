// 구형 한글(HWP 5.0) 문서 — 글자만 읽어 HWPX로 결과를 만든다 (보고서 P3)
//
// HWP 5.0은 OLE 복합 문서(CFB) 안에 압축된 본문 레코드를 담는다. 원본 서식을 다시 쓰는
// 것은 하지 않는다: 바이너리 구조를 고쳐 쓰다 원문이 남는 위험이 크기 때문이다.
// 대신 본문 글자를 뽑아 비식별한 뒤 새 HWPX(문단만)로 저장한다. 표·그림·서식은 결과에 없다는
// 사실을 검토·결과 화면과 처리 내역에 남긴다.
//
// 참고: 한글과컴퓨터 「한글 문서 파일 형식 5.0」 공개 문서 (레코드 구조, 제어 문자 표)

import { inflateSync } from 'fflate';
import { AppError } from '../core/errors.js';
import { buildHwpx, textToBlocks } from '../core/hwpxWriter.js';

const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const NOSTREAM = 0xffffffff;

export function isCfb(bytes) {
  return CFB_SIGNATURE.every((b, i) => bytes[i] === b);
}

// ---------- OLE 복합 문서 읽기 ----------

export function readCfb(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 512 || !isCfb(bytes)) throw new AppError('E005');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sectorSize = 1 << dv.getUint16(0x1e, true);
  const miniSectorSize = 1 << dv.getUint16(0x20, true);
  const numFatSectors = dv.getUint32(0x2c, true);
  const firstDirSector = dv.getUint32(0x30, true);
  const miniCutoff = dv.getUint32(0x38, true);
  const firstMiniFat = dv.getUint32(0x3c, true);
  const firstDifat = dv.getUint32(0x44, true);
  const numDifat = dv.getUint32(0x48, true);
  if (sectorSize !== 512 && sectorSize !== 4096) throw new AppError('E005');

  const sectorOffset = (n) => (n + 1) * sectorSize;
  const maxSector = Math.floor(bytes.length / sectorSize) - 1;
  const u32 = (off) => (off + 4 <= bytes.length ? dv.getUint32(off, true) : FREESECT);

  // DIFAT → FAT 섹터 목록
  const fatSectors = [];
  for (let i = 0; i < 109 && fatSectors.length < numFatSectors; i++) {
    const s = u32(0x4c + i * 4);
    if (s !== FREESECT) fatSectors.push(s);
  }
  let difat = firstDifat;
  for (let n = 0; n < numDifat && difat !== ENDOFCHAIN && difat <= maxSector; n++) {
    const base = sectorOffset(difat);
    const per = sectorSize / 4 - 1;
    for (let i = 0; i < per && fatSectors.length < numFatSectors; i++) {
      const s = u32(base + i * 4);
      if (s !== FREESECT) fatSectors.push(s);
    }
    difat = u32(base + per * 4);
  }
  const fat = [];
  for (const s of fatSectors) {
    if (s > maxSector) throw new AppError('E005');
    const base = sectorOffset(s);
    for (let i = 0; i < sectorSize / 4; i++) fat.push(u32(base + i * 4));
  }

  const chain = (start, table) => {
    const out = [];
    const seen = new Set();
    for (let s = start; s !== ENDOFCHAIN && s !== FREESECT && s < table.length; s = table[s]) {
      if (seen.has(s)) throw new AppError('E005'); // 순환 체인 (손상·악성 문서)
      seen.add(s);
      out.push(s);
    }
    return out;
  };
  const readChain = (start, size = Infinity) => {
    const sectors = chain(start, fat);
    const buf = new Uint8Array(Math.min(size, sectors.length * sectorSize));
    let pos = 0;
    for (const s of sectors) {
      if (pos >= buf.length) break;
      if (s > maxSector) throw new AppError('E005');
      const part = bytes.subarray(sectorOffset(s), sectorOffset(s) + Math.min(sectorSize, buf.length - pos));
      buf.set(part, pos);
      pos += part.length;
    }
    return buf;
  };

  // 디렉터리
  const dirBytes = readChain(firstDirSector);
  const entries = [];
  for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
    const e = new DataView(dirBytes.buffer, dirBytes.byteOffset + off, 128);
    const nameLen = e.getUint16(0x40, true);
    let name = '';
    for (let i = 0; i + 2 < nameLen && i < 64; i += 2) name += String.fromCharCode(e.getUint16(i, true));
    entries.push({
      name,
      type: e.getUint8(0x42),
      left: e.getUint32(0x44, true),
      right: e.getUint32(0x48, true),
      child: e.getUint32(0x4c, true),
      start: e.getUint32(0x74, true),
      size: e.getUint32(0x78, true),
    });
  }
  const root = entries[0];
  if (!root || root.type !== 5) throw new AppError('E005');

  const miniFat = [];
  if (firstMiniFat !== ENDOFCHAIN && firstMiniFat !== FREESECT) {
    const mf = readChain(firstMiniFat);
    const mdv = new DataView(mf.buffer, mf.byteOffset, mf.byteLength);
    for (let i = 0; i + 4 <= mf.length; i += 4) miniFat.push(mdv.getUint32(i, true));
  }
  const miniStream = root.start !== ENDOFCHAIN ? readChain(root.start, root.size) : new Uint8Array(0);

  const readStream = (entry) => {
    if (entry.size < miniCutoff) {
      const sectors = chain(entry.start, miniFat);
      const buf = new Uint8Array(entry.size);
      let pos = 0;
      for (const s of sectors) {
        if (pos >= buf.length) break;
        const from = s * miniSectorSize;
        const part = miniStream.subarray(from, from + Math.min(miniSectorSize, buf.length - pos));
        buf.set(part, pos);
        pos += part.length;
      }
      return buf;
    }
    return readChain(entry.start, entry.size);
  };

  // 트리를 걸어 경로 → 스트림 표를 만든다
  const streams = new Map();
  const visit = (idx, prefix, depth) => {
    const stack = [idx];
    const seen = new Set();
    while (stack.length) {
      const i = stack.pop();
      if (i === NOSTREAM || i >= entries.length || seen.has(i) || depth > 16) continue;
      seen.add(i);
      const e = entries[i];
      stack.push(e.left, e.right);
      const path = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.type === 2) streams.set(path, e);
      else if (e.type === 1) visit(e.child, path, depth + 1);
    }
  };
  visit(root.child, '', 0);

  return {
    paths: [...streams.keys()],
    has: (path) => streams.has(path),
    read: (path) => {
      const e = streams.get(path);
      return e ? readStream(e) : null;
    },
  };
}

// ---------- 본문 레코드 ----------

const HWPTAG_PARA_TEXT = 0x10 + 51;
// 한 글자(2바이트)만 차지하는 제어 문자. 나머지 0~31은 8글자(16바이트)를 차지한다.
const CHAR_CONTROLS = new Set([0, 10, 13, 24, 25, 26, 27, 28, 29, 30, 31]);

export function paraTextToString(data) {
  let out = '';
  const n = Math.floor(data.length / 2);
  for (let i = 0; i < n;) {
    const ch = data[i * 2] | (data[i * 2 + 1] << 8);
    if (ch >= 32) { out += String.fromCharCode(ch); i += 1; continue; }
    if (CHAR_CONTROLS.has(ch)) {
      if (ch === 10 || ch === 13) out += '\n';
      else if (ch === 24 || ch === 30) out += '-';
      else if (ch === 31) out += ' ';
      i += 1;
    } else {
      if (ch === 9) out += '\t';
      i += 8;
    }
  }
  return out;
}

export function sectionText(raw) {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let pos = 0;
  let text = '';
  while (pos + 4 <= raw.length) {
    const header = dv.getUint32(pos, true);
    pos += 4;
    const tag = header & 0x3ff;
    let size = header >>> 20;
    if (size === 0xfff) {
      if (pos + 4 > raw.length) break;
      size = dv.getUint32(pos, true);
      pos += 4;
    }
    if (pos + size > raw.length) break;
    if (tag === HWPTAG_PARA_TEXT) {
      let piece = paraTextToString(raw.subarray(pos, pos + size));
      if (!piece.endsWith('\n')) piece += '\n';
      text += piece;
    }
    pos += size;
  }
  return text;
}

const MAX_INFLATED = 200 * 1024 * 1024;

export function parseHwp(buffer) {
  const cfb = readCfb(buffer);
  const header = cfb.read('FileHeader');
  if (!header || header.length < 40) throw new AppError('E005');
  const signature = String.fromCharCode(...header.subarray(0, 17));
  if (signature !== 'HWP Document File') throw new AppError('E005');
  const hdv = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const version = hdv.getUint32(32, true);
  const flags = hdv.getUint32(36, true);
  const compressed = (flags & 1) !== 0;
  if (flags & 2) throw new AppError('E004');
  if (flags & 4) throw new AppError('E004', '배포용(읽기 전용) 한글 문서는 본문이 암호화되어 있어 처리할 수 없습니다. 원본 작성자에게 일반 문서를 요청하십시오.');

  const sections = cfb.paths
    .filter((p) => /^BodyText\/Section\d+$/.test(p))
    .sort((a, b) => Number(a.match(/\d+$/)[0]) - Number(b.match(/\d+$/)[0]));
  if (sections.length === 0) throw new AppError('E005');

  let text = '';
  let total = 0;
  for (const path of sections) {
    let raw = cfb.read(path);
    if (compressed) {
      try {
        raw = inflateSync(raw);
      } catch {
        throw new AppError('E005');
      }
    }
    total += raw.length;
    if (total > MAX_INFLATED) throw new AppError('E002', '압축을 푼 본문이 처리 한도를 넘었습니다.');
    text += sectionText(raw);
  }
  text = text.replace(/\n+$/, '');
  if (text.trim().length === 0) throw new AppError('E006', '구형 한글 문서에서 본문 글자를 찾지 못했습니다.');

  const major = (version >>> 24) & 0xff;
  const minor = (version >>> 16) & 0xff;
  return {
    format: 'hwp',
    text,
    meta: {
      charCount: text.length,
      sectionCount: sections.length,
      hwpVersion: `${major}.${minor}`,
      // 결과는 글자만 담은 HWPX다. 화면·처리 기록에 이 사실을 알린다.
      textOnly: true,
    },
    hiddenItems: [
      { key: 'layout', label: '표·그림·서식', count: 1, status: 'handled', note: '결과는 글자만 담은 HWPX로 새로 만듭니다.' },
      { key: 'summary', label: '문서 정보(작성자 등)', count: cfb.has('\u0005HwpSummaryInformation') ? 1 : 0, status: 'handled', note: '결과에 옮기지 않습니다.' },
      { key: 'preview', label: '미리보기 글·그림', count: (cfb.has('PrvText') ? 1 : 0) + (cfb.has('PrvImage') ? 1 : 0), status: 'handled', note: '결과에 옮기지 않습니다.' },
    ].filter((i) => i.count > 0),
  };
}

export function buildHwpResult(parsed, processedText) {
  const bytes = buildHwpx(textToBlocks(processedText), { title: '' });
  return new Blob([bytes], { type: 'application/hwp+zip' });
}
