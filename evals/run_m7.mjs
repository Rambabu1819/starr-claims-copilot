// M7 before/after eval through the real HTTP hook (OCR -> SOAP policy -> rules engine).
//   before = RULES_FORCE_VERSION=2026 (M7 off)   after = normal date-versioned rules
// usage: node evals/run_m7.mjs [--out evals/results/m7.json]
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import { createApp } from '../src/server/server.js';

const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'evals/results/m7.json';
const cases = JSON.parse(fs.readFileSync('evals/m7/cases.json', 'utf8'));
process.env.EVAL_HOOK_ENABLED = '1'; fs.mkdirSync(path.dirname(out), { recursive: true });
const files = http.createServer((q, s) => { const f = path.join('evals/m7/cases', decodeURIComponent(q.url)); fs.existsSync(f) ? s.end(fs.readFileSync(f)) : (s.writeHead(404), s.end()); });
await new Promise((r) => files.listen(0, r)); const fp = files.address().port;

async function runMode(mode) {
  if (mode === 'before') process.env.RULES_FORCE_VERSION = '2026'; else delete process.env.RULES_FORCE_VERSION;
  process.env.HISTORY_FILE = path.join(path.dirname(out), `history_m7_${mode}_tmp.json`); fs.rmSync(process.env.HISTORY_FILE, { force: true });
  const app = createApp({ concurrency: 2 }); await new Promise((r) => app.server.listen(0, r)); const base = `http://localhost:${app.server.address().port}`;
  const res = {};
  await Promise.all(cases.map(async (c) => {
    const body = { claim_id: c.id, policy_number: c.policy_number, files: c.files.map((f) => `http://localhost:${fp}/${f}`) }; if (c.network !== undefined && c.network !== null) body.network = c.network;
    const { status_url } = await (await fetch(`${base}/api/eval/claims`, { method: 'POST', body: JSON.stringify(body) })).json();
    const t0 = Date.now(); let s;
    do { await new Promise((r) => setTimeout(r, 500)); s = await (await fetch(status_url)).json(); } while (s.status === 'queued' || s.status === 'processing');
    res[c.id] = { status: s.status, ...(s.result ?? {}), ms: Date.now() - t0 };
  }));
  await app.close(); fs.rmSync(process.env.HISTORY_FILE, { force: true });
  return res;
}
const match = (r, e) => r && r.decision === e.decision && r.payable_amount === e.payable && r.claim_type === e.claim_type;
const modes = { before: await runMode('before'), after: await runMode('after') };
delete process.env.RULES_FORCE_VERSION;

const rows = cases.map((c) => {
  const b = modes.before[c.id], a = modes.after[c.id];
  return { id: c.id, title: c.title, expect: c.expect,
    before: { got: { decision: b.decision, payable: b.payable_amount, claim_type: b.claim_type, flags: b.fraud_flags }, ok_old_rules: match(b, c.expect.before), ok_new_rules: match(b, c.expect.after) },
    after: { got: { decision: a.decision, payable: a.payable_amount, claim_type: a.claim_type, flags: a.fraud_flags }, ok_new_rules: match(a, c.expect.after) } };
});
const n = rows.length, cnt = (f) => rows.filter(f).length;
const summary = { cases: n,
  before_pass_new_expectations: `${cnt((r) => r.before.ok_new_rules)}/${n}`, // old system measured against the M7 requirements
  before_matches_old_rules: `${cnt((r) => r.before.ok_old_rules)}/${n}`,   // proves the kill switch reproduces yesterday's behaviour
  after_pass_new_expectations: `${cnt((r) => r.after.ok_new_rules)}/${n}`,
  payable_abs_error_inr: { before_vs_new: rows.reduce((s, r) => s + Math.abs((r.before.got.payable ?? 0) - r.expect.after.payable), 0), after_vs_new: rows.reduce((s, r) => s + Math.abs((r.after.got.payable ?? 0) - r.expect.after.payable), 0) },
  claim_type_correct: { before: `${cnt((r) => r.before.got.claim_type === r.expect.after.claim_type)}/${n}`, after: `${cnt((r) => r.after.got.claim_type === r.expect.after.claim_type)}/${n}` } };
fs.writeFileSync(out, JSON.stringify({ summary, rows }, null, 1));
console.log(JSON.stringify(summary, null, 1));
for (const r of rows) console.log(r.id, 'before', JSON.stringify(r.before.got), r.before.ok_new_rules ? 'ok' : 'x', '| after', JSON.stringify(r.after.got), r.after.ok_new_rules ? 'OK' : 'FAIL', '| want', JSON.stringify(r.expect.after));
files.close(); process.exit(0);
