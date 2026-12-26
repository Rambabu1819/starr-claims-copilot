// Live end-to-end check of the core push against the SOAP sandbox (uses SMOKE- claim ids).
// usage: DATA_DIR=<pack> node evals/e2e_core.mjs
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { createApp } from '../src/server/server.js'; import { CoreClient } from '../src/core/soap.js'; import { AuditLog, verifyAudit } from '../src/audit.js'; import { DecisionOutbox } from '../src/core/outbox.js';

const DATA = process.env.DATA_DIR ?? 'data'; const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
Object.assign(process.env, { EVAL_HOOK_ENABLED: '1', CORE_PUSH_ENABLED: '1', RECONCILE_INTERVAL_S: '0', HISTORY_FILE: path.join(tmp, 'h.json') });
const core = new CoreClient(); const audit = new AuditLog(path.join(tmp, 'audit.jsonl'));
const outbox = new DecisionOutbox({ core, audit, file: path.join(tmp, 'outbox.json') });
const fsrv = http.createServer((q, s) => { const f = path.join(DATA, decodeURIComponent(q.url)); fs.existsSync(f) ? s.end(fs.readFileSync(f)) : (s.writeHead(404), s.end()); });
await new Promise((r) => fsrv.listen(0, r)); const fp = fsrv.address().port;
const app = createApp({ core, audit, outbox, concurrency: 1 }); await new Promise((r) => app.server.listen(0, r)); const base = `http://localhost:${app.server.address().port}`;
const j = async (u, o) => (await fetch(base + u, o)).json(); const post = (u, b) => j(u, { method: 'POST', body: JSON.stringify(b ?? {}) });
let fails = 0; const check = (name, ok, extra = '') => { console.log(ok ? 'PASS' : 'FAIL', name, extra); if (!ok) fails++; };

const stamp = Date.now().toString(36).toUpperCase(); const cid = `SMOKE-${stamp}`;
const c = JSON.parse(fs.readFileSync(path.join(DATA, 'claims_index.json'))).find((x) => x.claim_id === 'CLM003');
const { status_url } = await post('/api/eval/claims', { claim_id: cid, policy_number: c.policy_number, network: true, files: c.files.map((f) => `http://localhost:${fp}/claims/CLM003/${f}`) });
let s; do { await new Promise((r) => setTimeout(r, 700)); s = await (await fetch(status_url)).json(); } while (['queued', 'processing'].includes(s.status));
const jobId = status_url.split('/').pop();
check('claim adjudicated', s.status === 'ready' && s.result.payable_amount === 83767, JSON.stringify([s.result?.decision, s.result?.payable_amount]));

const p1 = await post(`/api/claims/${jobId}/push`);
check('push -> submitted with reference', p1.state === 'submitted' && !!p1.referenceNumber, `${p1.requestId} ${p1.referenceNumber}`);
const r1 = await post(`/api/claims/${jobId}/core`);
check('reconcile -> confirmed', r1.state === 'confirmed' && r1.coreView.payableAmount === 83767, JSON.stringify(r1.coreView));
const p1b = await post(`/api/claims/${jobId}/push`);
check('pushing the same decision again is a no-op (same revision/reference)', p1b.revision === 1 && p1b.referenceNumber === p1.referenceNumber);
const replay = await core.submitDecision({ claimId: cid, decision: 'PARTIAL', payableAmount: 83767, remarks: 'x', requestId: p1.requestId });
check('replaying the same RequestId returns the first reference (crash-safe)', replay.referenceNumber === p1.referenceNumber, replay.referenceNumber);

const p2 = await post(`/api/claims/${jobId}/push`, { decision: 'query', payableAmount: 83767, remarks: 'Officer override: documents need checking', actor: 'officer.demo' });
check('officer override -> revision 2 with a new RequestId and reference', p2.revision === 2 && p2.requestId !== p1.requestId && p2.referenceNumber !== p1.referenceNumber, `${p2.requestId} ${p2.referenceNumber}`);
const r2 = await post(`/api/claims/${jobId}/core`);
check('reconcile after override -> confirmed on revision 2 reference', r2.state === 'confirmed' && r2.coreView.referenceNumber === p2.referenceNumber);
const bad = await post(`/api/claims/${jobId}/push`, { decision: 'approve', payableAmount: -1 });
check('invalid override rejected locally (400), nothing sent', bad.error?.includes('payableAmount'));
const all = await post('/api/core/reconcile');
check('sweep reconciles', Array.isArray(all.reconciled));
const v = verifyAudit(audit.file);
check('audit chain intact', v.ok, `${v.lines} lines; events: ${[...new Set(audit.read().map((e) => e.event))].join(', ')}`);
console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); fsrv.close(); await app.close(); process.exit(fails ? 1 : 0);
