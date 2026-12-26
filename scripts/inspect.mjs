// usage: DATA_DIR=<pack> node scripts/inspect.mjs CLM014 [--text]
import fs from 'node:fs'; import path from 'node:path';
import { processClaim } from '../src/pipeline.js'; import { CoreClient } from '../src/core/soap.js'; import { closeOcr } from '../src/ingest/ocr.js';
const DATA = process.env.DATA_DIR ?? 'data'; const id = process.argv[2];
const c = JSON.parse(fs.readFileSync(path.join(DATA, 'claims_index.json'))).find((x) => x.claim_id === id);
const files = c.files.map((f) => ({ name: f, buffer: fs.readFileSync(path.join(DATA, 'claims', id, f)) }));
const out = await processClaim({ claim_id: id, policy_number: c.policy_number, files, network: true }, { core: new CoreClient(), history: [] });
console.log(JSON.stringify(out.hook)); console.log('REASON:', out.detail.reason); console.log('POLICY:', JSON.stringify(out.detail.policy));
for (const p of out.detail.pages) console.log(p.file, p.type, 'conf', p.confidence, p.variant, JSON.stringify(p.data));
if (process.argv.includes('--text')) { const { extractPage } = await import('../src/ingest/extract.js'); }
await closeOcr();
