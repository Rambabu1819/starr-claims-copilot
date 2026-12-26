// Local OCR (tesseract.js): documents never leave the machine/region.
import { createWorker } from 'tesseract.js';
let workerP;
export function getWorker() {
  workerP ??= createWorker('eng', 1, { cachePath: process.env.TESSDATA_DIR ?? '.tessdata' });
  return workerP;
}
export async function ocrImage(buf) {
  const w = await getWorker();
  const { data } = await w.recognize(buf);
  return { text: data.text, confidence: data.confidence };
}
export async function closeOcr() { if (workerP) { await (await workerP).terminate(); workerP = null; } }
