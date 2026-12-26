// Runs claims through the real HTTP hook and scores them against the gold set.
// usage: DATA_DIR=<pack folder> node evals/run_gold.mjs [--limit N] [--out evals/results/x.json]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/server/server.js';

const DATA = process.env.DATA_DIR ?? 'data';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const limit = Number(arg('--limit', 999)); const out = arg('--out', 'evals/results/gold_latest.json');
const gold = JSON.parse(fs.readFileSync(path.join(DATA, 'gold_set_20.json'), 'utf8')).slice(0, limit);
const index = JSON.parse(fs.readFileSync(path.join(DATA, 'claims_index.json'), 'utf8'));
process.env.EVAL_HOOK_ENABLED = '1'; process.env.HISTORY_FILE = path.join(path.dirname(out), 'history_tmp.json');
fs.mkdirSync(path.dirname(out), { recursive: true }); fs.rmSync(process.env.HISTORY_FILE, { force: true });

const files = http.createServer((req, res) => { const f = path.join(DATA, decodeURIComponent(req.url)); fs.existsSync(f) ? res.end(fs.readFileSync(f)) : (res.writeHead(404), res.end()); });
await new Promise((r) => files.listen(0, r)); const fport = files.address().port;
const app = createApp({ concurrency: 2 }); await new Promise((r) => app.server.listen(0, r)); const base = `http://localhost:${app.server.address().port}`;

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const rows = []; const t0 = Date.now();
await Promise.all(gold.map(async (g) => {
  const c = index.find((x) => x.claim_id === g.claim_id);
  const r = await fetch(`${base}/api/eval/claims`, { method: 'POST', body: JSON.stringify({ claim_id: c.claim_id, policy_number: c.policy_number, network: true, files: c.files.map((f) => `http://localhost:${fport}/claims/${c.claim_id}/${f}`) }) });
  const { status_url } = await r.json(); const started = Date.now();
  for (;;) {
    const s = await (await fetch(status_url)).json();
    if (s.status === 'ready' || s.status === 'failed') { rows.push({ g, s, ms: Date.now() - started, id: status_url.split('/').pop() }); return; }
    await new Promise((r) => setTimeout(r, 1000));
  }
}));

const keys = ['patient_name', 'admission_date', 'discharge_date', 'diagnosis', 'total_billed'];
let tp = 0, fp = 0, fn = 0, dec = 0, exact = 0, absErr = 0; const detail = [];
for (const { g, s, ms, id } of rows.sort((a, b) => a.g.claim_id.localeCompare(b.g.claim_id))) {
  const res = s.result; const fl = {};
  for (const k of keys) { const ok = res && norm(res.fields[k]) === norm(g[k]); fl[k] = ok; ok ? tp++ : (res?.fields[k] != null ? (fp++, fn++) : fn++); }
  const dOk = res?.decision === g.decision; dec += dOk; const err = Math.abs((res?.payable_amount ?? 0) - g.payable_amount); absErr += err; exact += err === 0;
  detail.push({ claim: g.claim_id, status: s.status, decision: [g.decision, res?.decision], payable: [g.payable_amount, res?.payable_amount], err, fields: fl, flags: res?.fraud_flags, claim_type: res?.claim_type, ms });
}
const n = rows.length, P = tp / (tp + fp || 1), R = tp / (tp + fn || 1);
const summary = { claims: n, field_f1: +(2 * P * R / (P + R || 1)).toFixed(4), decision_accuracy: +(dec / n).toFixed(4), payable_exact: +(exact / n).toFixed(4), payable_mae_inr: Math.round(absErr / n), wall_s: Math.round((Date.now() - t0) / 1000), avg_claim_latency_s: Math.round(rows.reduce((a, r) => a + r.ms, 0) / n / 100) / 10 };
fs.writeFileSync(out, JSON.stringify({ summary, detail }, null, 1));
console.log(JSON.stringify(summary)); for (const d of detail) if (!d.err && d.decision[0] === d.decision[1] && Object.values(d.fields).every(Boolean)) {} else console.log(JSON.stringify(d));
files.close(); await app.close(); process.exit(0);
