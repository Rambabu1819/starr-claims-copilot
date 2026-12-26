// Build-time step: fetch the OCR language data once so the running container never needs the internet
// (and no claim data ever leaves it). Only the public eng model is downloaded here.
// Fails the build if the file did not land on disk.
import fs from 'node:fs';
import path from 'node:path';
import { createWorker } from 'tesseract.js';

const dir = process.env.TESSDATA_DIR ?? '.tessdata';
fs.mkdirSync(dir, { recursive: true });
for (const [lang, min] of [['eng', 1e6], ['hin', 5e5]]) {
  const w = await createWorker(lang, 1, { cachePath: dir });
  await w.terminate();
  const f = path.join(dir, `${lang}.traineddata`);
  if (!fs.existsSync(f) || fs.statSync(f).size < min) {
    console.error('OCR language data missing or too small:', f);
    process.exit(1);
  }
  console.log('ocr language data ready:', f, fs.statSync(f).size, 'bytes');
}
