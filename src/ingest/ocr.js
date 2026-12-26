import fs from 'node:fs';
// Local OCR (tesseract.js): documents never leave the machine/region.
import { createWorker } from 'tesseract.js';
let workerP;
export function getWorker() {
  const cachePath = process.env.TESSDATA_DIR ?? '.tessdata';
  fs.mkdirSync(cachePath, { recursive: true }); // tesseract's cache writer does not create the folder
  workerP ??= createWorker('eng', 1, { cachePath });
  return workerP;
}
export async function ocrImage(buf) {
  const w = await getWorker();
  const { data } = await w.recognize(buf);
  return { text: data.text, confidence: data.confidence };
}
export async function closeOcr() { if (workerP) { await (await workerP).terminate(); workerP = null; } }
