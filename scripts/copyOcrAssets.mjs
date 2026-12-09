// 글자 인식(OCR) 엔진 파일을 public/ocr/ 로 복사한다 (빌드 시 dist/ocr/ 로 함께 나간다).
// 외부 CDN에서 받지 않도록 작업자·WASM·한국어 모델을 모두 배포물에 넣는다.
//   - worker.min.js            tesseract.js 작업자
//   - tesseract-core-*.wasm.js LSTM 엔진 (SIMD 지원/미지원 PC용 두 가지)
//   - kor/eng.traineddata.gz   한국어·영어 모델 (tessdata best_int)

import { mkdirSync, copyFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'ocr');
mkdirSync(out, { recursive: true });

const files = [
  ['node_modules/tesseract.js/dist/worker.min.js', 'worker.min.js'],
  ['node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm.js'],
  ['node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js'],
  ['node_modules/@tesseract.js-data/kor/4.0.0_best_int/kor.traineddata.gz', 'kor.traineddata.gz'],
  // 이메일·영문 이름·주소의 로마자를 읽기 위한 영어 모델 (약 2.9MB)
  ['node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', 'eng.traineddata.gz'],
];

// PDF 그림 해독기 (JBIG2·JPEG2000·색 관리). 스캔 PDF는 JBIG2로 압축된 경우가 많고,
// 해독기가 없으면 pdf.js가 페이지를 끝내 그리지 못한다.
const pdfOut = join(root, 'public', 'pdfjs');
mkdirSync(pdfOut, { recursive: true });
const pdfFiles = ['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm']
  .map((f) => [`node_modules/pdfjs-dist/wasm/${f}`, f, pdfOut]);

let total = 0;
for (const [from, to, dir = out] of [...files, ...pdfFiles]) {
  const src = join(root, from);
  if (!existsSync(src)) {
    console.error(`[OCR] ${from} 이(가) 없습니다. npm install 후 다시 실행하십시오.`);
    process.exit(1);
  }
  copyFileSync(src, join(dir, to));
  total += statSync(src).size;
}
console.log(`[OCR] 엔진 파일 ${files.length + pdfFiles.length}개 복사 (${(total / 1024 / 1024).toFixed(1)}MB) → public/ocr/, public/pdfjs/`);
