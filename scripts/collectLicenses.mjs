// 배포물에 실제로 들어가는 npm 패키지와 Rust 크레이트의 라이선스 원문을 모은다.
// npm·Cargo 의존성을 바꾼 뒤 다시 실행한다: npm run licenses
// 출력: desktop/licenses/web.txt, rust.txt, rust-std.html
// 원문은 설치된 패키지에서만 읽는다. 없는 것은 지어내지 않고 파일 앞에 이름을 적는다.

import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'desktop', 'licenses');
const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright|unlicense)/i;

// index.html과 ocr\, pdfjs\ 에 들어가는 패키지. Node에서만 쓰는 간접 의존성은 뺐다(소스맵으로 확인).
const WEB_PACKAGES = [
  'pdfjs-dist', 'pdf-lib', '@pdf-lib/fontkit', '@pdf-lib/standard-fonts', '@pdf-lib/upng', 'pako', 'tslib', 'fflate',
  'tesseract.js', 'tesseract.js-core', '@tesseract.js-data/kor', '@tesseract.js-data/eng',
  'bmp-js', 'idb-keyval', 'is-electron', 'is-url', 'regenerator-runtime', 'wasm-feature-detect', 'zlibjs',
];
// 하위 폴더의 고지. 배포하지 않는 파일(pdfjs-dist의 글꼴 등)의 고지가 섞이지 않게 따로 고른다.
const WEB_EXTRA = {
  'pdfjs-dist': readdirSync(join(root, 'node_modules/pdfjs-dist/wasm')).filter((f) => LICENSE_FILE.test(f)).map((f) => `wasm/${f}`),
  'tesseract.js': ['dist/worker.min.js.LICENSE.txt'],
};

const read = (path) => readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();

/** 같은 원문은 한 번만 싣고 해당하는 패키지를 모두 적는다. */
function render(title, packages) {
  const texts = new Map();
  for (const { label, files } of packages) {
    for (const text of files.map(read)) {
      const key = text.replace(/\s+/g, ' ');
      const entry = texts.get(key) ?? { text, labels: new Set() };
      entry.labels.add(label);
      texts.set(key, entry);
    }
  }
  const missing = packages.filter((p) => p.files.length === 0);
  const line = '='.repeat(78);
  return '\uFEFF' + [
    title,
    '',
    '[들어 있는 것]',
    ...packages.map((p) => `  ${p.label} — ${p.license} — ${p.url}`),
    '',
    '[받은 패키지에 라이선스 원문 파일이 없는 것]',
    ...(missing.length ? missing.map((p) => `  ${p.label} (표기: ${p.license})`) : ['  없음']),
    '',
    ...[...texts.values()].flatMap(({ text, labels }) => [line, `적용: ${[...labels].join(', ')}`, line, '', text, '']),
  ].join('\n');
}

function webPackages() {
  return WEB_PACKAGES.map((name) => {
    const dir = join(root, 'node_modules', name);
    const pkg = JSON.parse(read(join(dir, 'package.json')));
    const own = readdirSync(dir).filter((f) => LICENSE_FILE.test(f));
    return {
      label: `${name} ${pkg.version}`,
      license: pkg.license,
      url: `https://www.npmjs.com/package/${name}/v/${pkg.version}`,
      files: [...own, ...(WEB_EXTRA[name] ?? [])].map((f) => join(dir, f)),
    };
  });
}

function rustPackages() {
  const target = 'x86_64-pc-windows-msvc';
  const cargo = (...args) => execFileSync('cargo', [...args, '--locked', '--manifest-path', join(root, 'desktop', 'Cargo.toml')],
    { encoding: 'utf8', maxBuffer: 1 << 28 });
  const { packages } = JSON.parse(cargo('metadata', '--format-version', '1', '--filter-platform', target));
  // 빌드할 때만 쓰는 크레이트는 뺀다. 배포용 빌드와 같은 기능을 켠다.
  const linked = new Set(cargo('tree', '--target', target, '--edges', 'normal,no-proc-macro', '--prefix', 'none',
    '--no-dedupe', '--format', '{p}', '--features', 'tauri/custom-protocol')
    .split('\n').map((l) => l.trim().split(' ').slice(0, 2).join(' ')));
  return packages
    .filter((p) => p.source && linked.has(`${p.name} v${p.version}`))
    .map((p) => ({
      label: `${p.name} ${p.version}`,
      license: p.license,
      url: p.repository ?? `https://crates.io/crates/${p.name}`,
      files: readdirSync(dirname(p.manifest_path), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && LICENSE_FILE.test(e.name) && !e.name.endsWith('.rs'))
        .map((e) => join(e.parentPath, e.name)).sort(),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en'));
}

const web = webPackages();
const rust = rustPackages();
writeFileSync(join(outDir, 'web.txt'), render('safeDoc 화면(index.html)과 ocr, pdfjs 폴더에 들어 있는 npm 패키지의 라이선스', web));
writeFileSync(join(outDir, 'rust.txt'), render('safeDoc.exe에 들어 있는 Rust 라이브러리의 라이선스', rust));
const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim();
copyFileSync(join(sysroot, 'share/doc/rust/COPYRIGHT-library.html'), join(outDir, 'rust-std.html'));

for (const [name, list] of [['npm', web], ['Rust', rust]]) {
  const missing = list.filter((p) => p.files.length === 0).map((p) => p.label);
  console.log(`[라이선스] ${name} ${list.length}개, 원문 없음: ${missing.join(', ') || '없음'}`);
}
