// Page OCR (cached by content hash) -> classify -> parse. Bills are re-read with other
// preprocessing variants until their lines reconcile with the printed total.
import fs from 'node:fs';
import path from 'node:path';
import { ocrImage, devanagariRatio } from './ocr.js';
import { preprocess, VARIANTS } from './pages.js';
import { classifyPage } from './classify.js';
import { parseBill, parseDischarge, parseId, parseRx, parseLab } from './parse.js';

const CACHE = process.env.OCR_CACHE_DIR ?? '.cache/ocr';
async function ocrCached(page, variant) {
  const f = path.join(CACHE, `${page.sha}.${variant}.json`);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await ocrImage(await preprocess(page.image, variant));
  fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(f, JSON.stringify(r));
  return r;
}

// Hindi/Devanagari fallback (printed text via the 'hin' model; cached). Returns null unless the page is mostly Devanagari.
async function readHindi(page) {
  const f = path.join(CACHE, `${page.sha}.hin.json`);
  let r;
  if (fs.existsSync(f)) r = JSON.parse(fs.readFileSync(f, 'utf8'));
  else { r = await ocrImage(await preprocess(page.image, 'plain'), 'hin+eng'); fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(f, JSON.stringify(r)); }
  return devanagariRatio(r.text) >= 0.2 ? r : null;
}

export async function extractPage(page, onStep = () => {}) {
  if (!page.image) return { ...base(page), type: 'other', error: page.error };
  const order = Object.keys(VARIANTS);
  let r = await ocrCached(page, order[0]);
  let type = classifyPage(r.text);
  if (type === 'other') { // unreadable or unknown: try the other variants before giving up
    for (const v of order.slice(1)) { const r2 = await ocrCached(page, v); const t2 = classifyPage(r2.text); if (t2 !== 'other') { r = r2; type = t2; break; } }
  }
  let best = { r, variant: order[0], parsed: parse(type, r.text) }; const tried = [order[0]];
  const REQUIRED = { bill: ['billNo', 'patient', 'admitted', 'discharged', 'declaredTotal'], discharge: ['name', 'admission', 'discharge', 'diagnosis'], id: ['member', 'policyNo', 'dob'], prescription: ['name'], lab: ['name'] }[type] ?? [];
  const score = (p, conf) => (p ? REQUIRED.filter((k) => p[k] != null).length * 10 + (p.reconciles ? 50 : 0) + conf / 10 : 0);
  const done = (p) => p && REQUIRED.every((k) => p[k] != null) && (type !== 'bill' || p.reconciles);
  for (const v of order.slice(1)) {
    if (type === 'other' || done(best.parsed)) break;
    const r2 = await ocrCached(page, v); tried.push(v);
    if (classifyPage(r2.text) !== type) continue;
    const p2 = parse(type, r2.text);
    if (score(p2, r2.confidence) > score(best.parsed, best.r.confidence)) best = { r: r2, variant: v, parsed: p2 };
  }
  r = best.r; const parsed = best.parsed; const variant = best.variant;
  onStep(page, type);
  if (type === 'other') { // English could not classify it: is it a Hindi page?
    const hi = await readHindi(page);
    if (hi) return { ...base(page), type: 'other', lang: 'hi', confidence: Math.round(hi.confidence), variant: 'hin', tried: [...tried, 'hin'], text: hi.text, data: null };
  }
  return { ...base(page), type, confidence: Math.round(r.confidence), variant, tried, text: r.text, data: parsed };
}
const base = (p) => ({ file: p.file, page: p.page, sha: p.sha });
function parse(type, text) {
  return { bill: parseBill, discharge: parseDischarge, id: parseId, prescription: parseRx, lab: parseLab }[type]?.(text) ?? null;
}

// Before raising a name/age flag, re-read the page with the other preprocessing variants:
// real discrepancies persist in every read, OCR noise does not.
export async function recheckIdentity(page, ex, member, expectedAge, sameNameFn) {
  const get = (d) => ({ name: d?.patient ?? d?.name ?? d?.member, age: d?.age });
  const ok = ({ name, age }) => (!name || !member || sameNameFn(name, member)) && (age == null || expectedAge == null || Math.abs(age - expectedAge) <= 1);
  if (!ex.data || !page.image || ok(get(ex.data))) return ex;
  for (const v of Object.keys(VARIANTS)) {
    const r = await ocrCached(page, v);
    if (classifyPage(r.text) !== ex.type) continue;
    const p2 = parse(ex.type, r.text);
    if (ok(get(p2))) { const patch = {}; for (const k of ['patient', 'name', 'member', 'age']) if (p2[k] != null) patch[k] = p2[k]; return { ...ex, data: { ...ex.data, ...patch }, rechecked: v }; }
  }
  return ex;
}
