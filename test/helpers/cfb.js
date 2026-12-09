// 시험용 OLE 복합 문서(CFB v3) 작성기 — 구형 HWP 시험 문서를 코드로 만든다.
// 작은 스트림은 미니 스트림에, 큰 스트림(4096바이트 이상)은 일반 섹터에 넣어 두 경로를 모두 시험한다.
// 저장소 1단계(BodyText 같은 하위 저장소 하나)까지만 지원한다.

const SECTOR = 512;
const MINI = 64;
const END = 0xfffffffe;
const FREE = 0xffffffff;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;

/**
 * @param {Object<string, Uint8Array>} streams 경로 → 내용 (예: 'FileHeader', 'BodyText/Section0')
 */
export function buildCfb(streams) {
  // 디렉터리 항목: 0=Root, 이후 저장소·스트림
  const entries = [{ name: 'Root Entry', type: 5, children: [] }];
  const storages = new Map();
  for (const [path, data] of Object.entries(streams)) {
    const parts = path.split('/');
    let parent = entries[0];
    if (parts.length === 2) {
      if (!storages.has(parts[0])) {
        const st = { name: parts[0], type: 1, children: [] };
        entries.push(st);
        entries[0].children.push(entries.length - 1);
        storages.set(parts[0], st);
      }
      parent = storages.get(parts[0]);
    }
    entries.push({ name: parts[parts.length - 1], type: 2, data, children: [] });
    parent.children.push(entries.length - 1);
  }

  // 미니 스트림 / 일반 스트림 배치
  const mini = [];
  const miniFat = [];
  const regular = []; // { entry, data }
  for (const e of entries) {
    if (e.type !== 2) continue;
    if (e.data.length < 4096) {
      const start = mini.length / MINI;
      const count = Math.max(1, Math.ceil(e.data.length / MINI));
      const padded = new Uint8Array(count * MINI);
      padded.set(e.data);
      mini.push(...padded);
      for (let i = 0; i < count; i++) miniFat.push(i === count - 1 ? END : start + i + 1);
      e.start = start;
    } else {
      regular.push(e);
    }
  }

  // 섹터 배치: [FAT][DIR][MINIFAT][MINISTREAM][큰 스트림들]
  const sectors = [];
  const fat = [];
  const alloc = (bytes) => {
    const count = Math.max(1, Math.ceil(bytes.length / SECTOR));
    const start = sectors.length;
    for (let i = 0; i < count; i++) {
      const s = new Uint8Array(SECTOR);
      s.set(bytes.subarray(i * SECTOR, (i + 1) * SECTOR));
      sectors.push(s);
      fat.push(i === count - 1 ? END : start + i + 1);
    }
    return start;
  };
  sectors.push(new Uint8Array(SECTOR)); // FAT 섹터 자리 (하나로 충분한 크기만 시험)
  fat.push(FATSECT);

  const dirBytes = new Uint8Array(Math.ceil(entries.length / 4) * 4 * 128);
  const dirStart = alloc(dirBytes); // 내용은 나중에 채운다
  const mfBytes = new Uint8Array(miniFat.length * 4);
  new DataView(mfBytes.buffer).setUint32(0, 0, true);
  miniFat.forEach((v, i) => new DataView(mfBytes.buffer).setUint32(i * 4, v, true));
  const miniFatStart = miniFat.length ? alloc(mfBytes) : END;
  const miniStreamStart = mini.length ? alloc(new Uint8Array(mini)) : END;
  for (const e of regular) e.start = alloc(e.data);

  // 디렉터리 채우기 (자식은 오른쪽 형제로 나열 — 균형 트리일 필요는 없다)
  const dv = new DataView(dirBytes.buffer);
  entries.forEach((e, i) => {
    const off = i * 128;
    const name = e.name;
    for (let k = 0; k < name.length; k++) dv.setUint16(off + k * 2, name.charCodeAt(k), true);
    dv.setUint16(off + 0x40, (name.length + 1) * 2, true);
    dv.setUint8(off + 0x42, e.type);
    dv.setUint8(off + 0x43, 1);
    dv.setUint32(off + 0x44, NOSTREAM, true);
    dv.setUint32(off + 0x48, NOSTREAM, true);
    dv.setUint32(off + 0x4c, e.children.length ? e.children[0] : NOSTREAM, true);
    for (let c = 0; c < e.children.length - 1; c++) {
      dv.setUint32(e.children[c] * 128 + 0x48, e.children[c + 1], true);
    }
    if (e.type === 5) {
      dv.setUint32(off + 0x74, miniStreamStart, true);
      dv.setUint32(off + 0x78, mini.length, true);
    } else if (e.type === 2) {
      dv.setUint32(off + 0x74, e.start, true);
      dv.setUint32(off + 0x78, e.data.length, true);
    }
  });
  // 형제 링크를 쓴 뒤 다시 기록 (위 루프에서 뒤 항목이 앞 항목의 오른쪽 링크를 덮지 않도록)
  entries.forEach((e) => {
    for (let c = 0; c < e.children.length - 1; c++) dv.setUint32(e.children[c] * 128 + 0x48, e.children[c + 1], true);
  });
  for (let i = entries.length; i < dirBytes.length / 128; i++) {
    dv.setUint32(i * 128 + 0x44, NOSTREAM, true);
    dv.setUint32(i * 128 + 0x48, NOSTREAM, true);
    dv.setUint32(i * 128 + 0x4c, NOSTREAM, true);
  }
  for (let i = 0; i < dirBytes.length / SECTOR; i++) sectors[dirStart + i].set(dirBytes.subarray(i * SECTOR, (i + 1) * SECTOR));

  if (fat.length > SECTOR / 4) throw new Error('시험용 작성기는 FAT 섹터 하나까지만 지원합니다');
  const fatDv = new DataView(sectors[0].buffer);
  for (let i = 0; i < SECTOR / 4; i++) fatDv.setUint32(i * 4, i < fat.length ? fat[i] : FREE, true);

  const header = new Uint8Array(SECTOR);
  const h = new DataView(header.buffer);
  [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].forEach((b, i) => { header[i] = b; });
  h.setUint16(0x18, 0x3e, true);
  h.setUint16(0x1a, 3, true);
  h.setUint16(0x1c, 0xfffe, true);
  h.setUint16(0x1e, 9, true);
  h.setUint16(0x20, 6, true);
  h.setUint32(0x2c, 1, true);
  h.setUint32(0x30, dirStart, true);
  h.setUint32(0x38, 4096, true);
  h.setUint32(0x3c, miniFatStart, true);
  h.setUint32(0x40, miniFat.length ? Math.ceil(mfBytes.length / SECTOR) : 0, true);
  h.setUint32(0x44, END, true);
  h.setUint32(0x48, 0, true);
  for (let i = 0; i < 109; i++) h.setUint32(0x4c + i * 4, i === 0 ? 0 : FREE, true);

  const out = new Uint8Array(SECTOR * (sectors.length + 1));
  out.set(header, 0);
  sectors.forEach((s, i) => out.set(s, (i + 1) * SECTOR));
  return out;
}

// HWP 본문 레코드 하나 (태그, 내용)
export function hwpRecord(tag, data) {
  const size = data.length;
  const head = new Uint8Array(size >= 0xfff ? 8 : 4);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, tag | (0 << 10) | ((size >= 0xfff ? 0xfff : size) << 20), true);
  if (size >= 0xfff) dv.setUint32(4, size, true);
  const out = new Uint8Array(head.length + size);
  out.set(head);
  out.set(data, head.length);
  return out;
}

// PARA_TEXT 내용: 문자열 → UTF-16LE (제어 문자 배열을 섞을 수 있다)
export function paraText(...parts) {
  const codes = [];
  for (const p of parts) {
    if (typeof p === 'string') for (const ch of p) codes.push(ch.charCodeAt(0));
    else codes.push(...p);
  }
  const out = new Uint8Array(codes.length * 2);
  codes.forEach((c, i) => { out[i * 2] = c & 0xff; out[i * 2 + 1] = c >> 8; });
  return out;
}

export function hwpFileHeader({ compressed = true, password = false, distribution = false } = {}) {
  const out = new Uint8Array(256);
  const sig = 'HWP Document File';
  for (let i = 0; i < sig.length; i++) out[i] = sig.charCodeAt(i);
  const dv = new DataView(out.buffer);
  dv.setUint32(32, 0x05010000, true);
  dv.setUint32(36, (compressed ? 1 : 0) | (password ? 2 : 0) | (distribution ? 4 : 0), true);
  return out;
}

export function concat(...arrays) {
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let p = 0;
  for (const a of arrays) { out.set(a, p); p += a.length; }
  return out;
}
