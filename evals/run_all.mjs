// Runs all claims in the pack in order through the hook and prints decision + flags (no gold needed).
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import { createApp } from '../src/server/server.js';
const DATA = process.env.DATA_DIR ?? 'data';
const index = JSON.parse(fs.readFileSync(path.join(DATA, 'claims_index.json'), 'utf8'));
process.env.EVAL_HOOK_ENABLED = '1'; process.env.HISTORY_FILE = 'evals/results/history_all_tmp.json'; fs.mkdirSync('evals/results', { recursive: true }); fs.rmSync(process.env.HISTORY_FILE, { force: true });
const files = http.createServer((q, s) => { const f = path.join(DATA, decodeURIComponent(q.url)); fs.existsSync(f) ? s.end(fs.readFileSync(f)) : (s.writeHead(404), s.end()); });
await new Promise((r) => files.listen(0, r)); const fp = files.address().port;
const app = createApp({ concurrency: 1 }); await new Promise((r) => app.server.listen(0, r)); const base = `http://localhost:${app.server.address().port}`;
const out = [];
for (const c of index) { // sequential, like the hidden test harness
  const { status_url } = await (await fetch(`${base}/api/eval/claims`, { method: 'POST', body: JSON.stringify({ claim_id: c.claim_id, policy_number: c.policy_number, network: true, files: c.files.map((f) => `http://localhost:${fp}/claims/${c.claim_id}/${f}`) }) })).json();
  let s; do { await new Promise((r) => setTimeout(r, 500)); s = await (await fetch(status_url)).json(); } while (s.status === 'queued' || s.status === 'processing');
  const r = s.result; out.push({ id: c.claim_id, status: s.status, ...r });
  console.log(c.claim_id, s.status, r?.decision, r?.payable_amount, r?.fields?.total_billed, JSON.stringify(r?.fraud_flags), r?.fields?.patient_name);
}
fs.writeFileSync('evals/results/all60.json', JSON.stringify(out, null, 1)); files.close(); await app.close(); process.exit(0);
