import fs from 'node:fs';
// Local OCR (tesseract.js): documents never leave the machine/region.
import { createWorker } from 'tesseract.js';
const workers = new Map(); // language -> Promise<worker>. English stays the default path; Hindi is only tried for pages English cannot read.
export function getWorker(lang = 'eng') {
  const cachePath = process.env.TESSDATA_DIR ?? '.tessdata';
  fs.mkdirSync(cachePath, { recursive: true }); // tesseract's cache writer does not create the folder
  if (!workers.has(lang)) workers.set(lang, createWorker(lang, 1, { cachePath }));
  return workers.get(lang);
}
export async function ocrImage(buf, lang = 'eng') {
  const w = await getWorker(lang);
  const { data } = await w.recognize(buf);
  return { text: data.text, confidence: data.confidence };
}
// Share of letters that are Devanagari (Hindi/Marathi script). Used to recognise a Hindi page.
export function devanagariRatio(text) {
  const letters = String(text ?? '').match(/\p{L}/gu) ?? [];
  if (!letters.length) return 0;
  return letters.filter((c) => /[\u0900-\u097F]/.test(c)).length / letters.length;
}
export async function closeOcr() { const all = [...workers.values()]; workers.clear(); for (const p of all) await (await p).terminate(); }
