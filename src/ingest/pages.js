// Turn uploaded files into page images. PDFs here are scans: each page is an embedded JPEG.
import crypto from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';

const SOI = Buffer.from([0xff, 0xd8, 0xff]);
const EOI = Buffer.from([0xff, 0xd9]);

export function extractPdfJpegs(buf) {
  const out = []; let i = 0;
  while ((i = buf.indexOf(SOI, i)) >= 0) {
    const e = buf.indexOf(EOI, i);
    if (e < 0) break;
    out.push(buf.subarray(i, e + 2)); i = e + 2;
  }
  return out;
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// -> [{file, page, image(Buffer), sha}]
export async function filesToPages(files) {
  const pages = [];
  for (const f of files) {
    const ext = path.extname(f.name).toLowerCase();
    const isPdf = f.buffer.subarray(0, 5).toString() === '%PDF-' || ext === '.pdf';
    if (isPdf) {
      const imgs = extractPdfJpegs(f.buffer);
      if (!imgs.length) pages.push({ file: f.name, page: 1, image: null, sha: sha(f.buffer), error: 'pdf_has_no_scannable_images' });
      imgs.forEach((image, n) => pages.push({ file: f.name, page: n + 1, image, sha: sha(image) }));
    } else {
      pages.push({ file: f.name, page: 1, image: f.buffer, sha: sha(f.buffer) });
    }
  }
  return pages;
}

// Preprocessing variants for OCR (phone photos are rotated/skewed/noisy).
export const VARIANTS = {
  thr: (s) => s.resize({ width: 1900 }).grayscale().median(3).threshold(170),
  sharp2: (s) => s.resize({ width: 2400 }).grayscale().median(3).normalise().sharpen(),
  thr2: (s) => s.resize({ width: 2600 }).grayscale().median(3).threshold(150),
  thr140: (s) => s.resize({ width: 2000 }).grayscale().median(3).threshold(140),
  thr200: (s) => s.resize({ width: 1900 }).grayscale().median(3).threshold(200),
  sharp15: (s) => s.resize({ width: 1500 }).grayscale().median(3).normalise().sharpen(),
  plain: (s) => s.resize({ width: 1900 }).grayscale().normalise(),
};
export async function preprocess(image, variant = 'thr') {
  return VARIANTS[variant](sharp(image).rotate()).png().toBuffer();
}
