import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server/server.js';
import { Store } from '../src/store.js';
import { AuditLog, verifyAudit } from '../src/audit.js';
import { adjudicate } from '../src/rules/engine.js';
import { composeOutcome } from '../src/pipeline.js';
import { clauseTexts } from '../src/clauses.js';
import { DecisionOutbox } from '../src/core/outbox.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wb-'));
const policy = { plan: 'Senior', age: 71, dateOfBirth: '1955-01-08', sumInsured: 1000000, firstPolicyStartDate: '2023-12-05', memberName: 'Geeta Saxena' };
const input = (o = {}) => ({ policy, admissionDate: '2027-02-01', dischargeDate: '2027-02-04', diagnosis: 'Pneumonia', network: true, declaredTotal: 50000,
  room: { type: 'normal', ratePerDay: 5000, days: 3 }, flags: [], lines: [{ description: 'Room rent', amount: 15000 }, { description: 'Pharmacy', amount: 35000 }], ...o });

// Insert a claim exactly as the pipeline would have stored it (no OCR needed).
function seed(store, id, claimId, over = {}, created = Date.now() - 60000) {
  const ei = input(over); const out = adjudicate(ei); const c = composeOutcome(out, [], []);
  const result = { decision: out.decision, payable_amount: out.payableAmount, fields: { patient_name: 'Geeta Saxena', total_billed: 50000 }, fraud_flags: c.fraudFlags, claim_type: out.claimType };
  const detail = { reason: c.reason, lines: out.lines, clauses: out.clauses, clauseTexts: clauseTexts('senior', out.clauses), rulesVersion: out.rulesVersion, evidence: [], sigFlags: [], engineInput: ei, policy, network: ei.network, networkSource: 'request', timings: { ocr_ms: 100, core_ms: 3000, rules_ms: 2, pages_ms: 1 }, pages: [{ idx: 0, file: 'a.pdf', page: 1, type: 'bill' }], sources: { total_billed: { page: 0, type: 'bill' } }, hospital: 'Test Hospital' };
  store.upsert({ id, claim_id: claimId, policy_number: 'STH2400962', source: 'api', status: 'ready', input: {}, network: ei.network, networkSource: 'request', result, detail, createdAt: created, readyAt: created + 20000 });
}
async function boot({ tokens, push, core } = {}) {
  if (tokens) process.env.OFFICER_TOKENS = tokens; else delete process.env.OFFICER_TOKENS;
  process.env.CORE_PUSH_ENABLED = push ? '1' : ''; process.env.RECONCILE_INTERVAL_S = '0';
  const dir = tmp(); const store = new Store(':memory:'); const audit = new AuditLog(path.join(dir, 'audit.jsonl'));
  const sent = []; const fakeCore = core ?? { submitDecision: async (a) => { sent.push(a); return { referenceNumber: 'REF' + sent.length, status: 'RECORDED' }; }, getClaimStatus: async () => ({ status: 'PENDING' }) };
  const outbox = new DecisionOutbox({ core: fakeCore, audit, file: path.join(dir, 'outbox.json'), backoffMs: 0, wait: async () => {} });
  const app = createApp({ core: {}, store, audit, outbox, concurrency: 0, dataDir: dir });
  await new Promise((r) => app.server.listen(0, r)); const base = `http://localhost:${app.server.address().port}`;
  const call = async (p, o = {}, who = 'tok-asha') => { const r = await fetch(base + '/api/wb' + p, { ...o, headers: { Authorization: 'Bearer ' + who, 'X-Officer': 'dev-user', ...(o.headers ?? {}) } }); const ct = r.headers.get('content-type') ?? ''; return { status: r.status, body: ct.includes('json') ? await r.json() : null }; };
  const post = (p, b, who) => call(p, { method: 'POST', body: JSON.stringify(b) }, who);
  return { app, store, audit, sent, outbox, call, post, dir, base };
}
const TOK = 'asha:tok-asha,ravi:tok-ravi';

test('auth: officer token required; the audit actor is the token owner, not a header', async () => {
  const t = await boot({ tokens: TOK }); seed(t.store, 'c1', 'C1');
  assert.equal((await t.call('/queue', {}, 'wrong')).status, 401);
  const me = await t.call('/me'); assert.equal(me.body.name, 'asha'); assert.equal(me.body.dev, false);
  assert.equal((await t.post('/claims/c1/approve', {})).status, 200);
  assert.equal(t.audit.read((e) => e.event === 'officer_approved')[0].actor, 'asha'); // X-Officer: dev-user was ignored
  await t.app.close();
});

test('dev mode (no tokens configured) is reported as such', async () => {
  const t = await boot(); const me = await t.call('/me', {}, ''); assert.equal(me.body.dev, true); await t.app.close();
});

test('queue puts claims needing review first and filters by decision/flag/search', async () => {
  const t = await boot({ tokens: TOK });
  seed(t.store, 'a', 'A-OK'); seed(t.store, 'b', 'B-QUERY', { network: null }); seed(t.store, 'c', 'C-DUP', { flags: ['duplicate_bill'] });
  await t.post('/claims/a/approve', {});
  const q = (await t.call('/queue')).body; assert.equal(q.total, 3);
  assert.equal(q.rows.at(-1).claim_id, 'A-OK'); // already reviewed -> last
  assert.equal(q.rows[0].decision, 'query');
  assert.deepEqual((await t.call('/queue?flag=duplicate_bill')).body.rows.map((r) => r.claim_id), ['C-DUP']);
  assert.deepEqual((await t.call('/queue?review=open&status=ready')).body.rows.length, 2);
  assert.equal((await t.call('/queue?q=B-QUERY')).body.total, 1);
  await t.app.close();
});

test('approve: records who/what, refuses a query claim', async () => {
  const t = await boot({ tokens: TOK }); seed(t.store, 'a', 'A'); seed(t.store, 'q', 'Q', { network: null });
  const ok = await t.post('/claims/a/approve', { note: 'looks fine' }); assert.equal(ok.status, 200);
  const d = (await t.call('/claims/a')).body; assert.equal(d.review.state, 'approved'); assert.equal(d.review.by, 'asha'); assert.equal(d.actions[0].action, 'approve');
  assert.equal((await t.post('/claims/q/approve', {})).status, 409); // network unknown -> query -> must override or set network
  await t.app.close();
});

test('override requires a reason and sane values; success logs before/after with the officer', async () => {
  const t = await boot({ tokens: TOK }); seed(t.store, 'a', 'A'); const sys = (await t.call('/claims/a')).body.system;
  const bad = (b) => t.post('/claims/a/override', b);
  assert.equal((await bad({ decision: 'PARTIAL', payableAmount: 100, reason: 'short' })).status, 400);
  assert.equal((await bad({ decision: 'MAYBE', payableAmount: 100, reason: 'long enough reason' })).status, 400);
  assert.equal((await bad({ decision: 'PARTIAL', payableAmount: -1, reason: 'long enough reason' })).status, 400);
  assert.equal((await bad({ decision: 'REJECT', payableAmount: 5, reason: 'long enough reason' })).status, 400);
  assert.equal((await bad({ decision: 'PARTIAL', payableAmount: 999999, reason: 'long enough reason' })).status, 400); // more than billed
  assert.equal((await t.call('/claims/a')).body.review.state, 'open'); // nothing was applied
  const ok = await bad({ decision: 'PARTIAL', payableAmount: 30000, reason: 'Documents show a shorter stay than billed' }); assert.equal(ok.status, 200);
  const d = (await t.call('/claims/a')).body;
  assert.equal(d.review.state, 'overridden'); assert.equal(d.review.payable, 30000); assert.equal(d.system.payable, sys.payable); // system value preserved
  const a = d.actions.find((x) => x.action === 'override'); assert.equal(a.before.payable, sys.payable); assert.equal(a.after.payable, 30000); assert.match(a.reason, /shorter stay/);
  const ev = t.audit.read((e) => e.event === 'officer_override')[0]; assert.equal(ev.actor, 'asha'); assert.equal(ev.after.payableAmount, 30000);
  assert.equal(verifyAudit(t.audit.file).ok, true);
  await t.app.close();
});

test('network: an officer sets it on an unknown-network 2027 claim; rules re-run and the claim re-enters the queue', async () => {
  const t = await boot({ tokens: TOK }); seed(t.store, 'n', 'N', { network: null });
  const before = (await t.call('/claims/n')).body; assert.equal(before.system.decision, 'query'); assert.equal(before.network.value, null);
  const r = await t.post('/claims/n/network', { network: false }); assert.equal(r.status, 200);
  const d = (await t.call('/claims/n')).body;
  assert.equal(d.system.decision, 'partial'); assert.equal(d.system.payable, 35000); // Senior 20% + non-network 15% capped at 30%
  assert.equal(d.network.value, false); assert.equal(d.network.source, 'officer'); assert.ok(d.clauses.some((c) => c.clause === 'CR-2027.2' && /15% co-pay/.test(c.text)));
  assert.equal(d.review.state, 'open'); assert.equal(d.actions.at(-1).action, 'set_network');
  assert.equal((await t.post('/claims/n/network', { network: 'yes' })).status, 400);
  await t.app.close();
});

test('override can push to the core with the officer as actor and a [officer override] remark', async () => {
  const t = await boot({ tokens: TOK, push: true }); seed(t.store, 'a', 'A');
  const r = await t.post('/claims/a/override', { decision: 'REJECT', payableAmount: 0, reason: 'Treatment not covered under plan', push: true });
  assert.equal(r.status, 200); assert.equal(r.body.pushed.state, 'submitted');
  assert.equal(t.sent.length, 1); assert.equal(t.sent[0].decision, 'REJECT'); assert.match(t.sent[0].remarks, /\[officer override\]/);
  assert.equal(t.audit.read((e) => e.event === 'core_push_queued')[0].byActor, 'asha');
  await t.app.close();
});

test('metrics: turnaround, override rate and breakdowns', async () => {
  const t = await boot({ tokens: TOK }); seed(t.store, 'a', 'A'); seed(t.store, 'b', 'B', { flags: ['duplicate_bill'] }); seed(t.store, 'c', 'C');
  await t.post('/claims/a/approve', {}); await t.post('/claims/b/override', { decision: 'QUERY', payableAmount: 0, reason: 'Duplicate of an earlier claim' });
  const m = (await t.call('/metrics')).body;
  assert.equal(m.queue.total, 3); assert.equal(m.queue.reviewed, 2); assert.equal(m.queue.awaiting_review, 1);
  assert.equal(m.officer.override_rate, 50); assert.equal(m.turnaround.end_to_end_created_to_decision.n, 2);
  assert.ok(m.turnaround.end_to_end_created_to_decision.p50_s >= 60); assert.equal(m.flags.duplicate_bill, 1); assert.equal(m.step_latency_ms_avg.core_policy, 3000);
  assert.equal(m.recent_overrides[0].reason, 'Duplicate of an earlier claim');
  await t.app.close();
});

test('upload + create claim, and a queued claim survives a restart', async () => {
  const t = await boot({ tokens: TOK });
  const up = await t.call('/uploads', { method: 'POST', body: Buffer.from('%PDF-1.4 fake'), headers: { 'X-Filename': '../../evil name.pdf', 'Content-Type': 'application/octet-stream' } });
  assert.equal(up.status, 201); assert.ok(!up.body.name.includes('/')); // path stripped
  assert.equal((await t.post('/claims', { claim_id: 'X', policy_number: 'P', fileIds: ['nope'] })).status, 400);
  const mk = await t.post('/claims', { claim_id: 'NEW-1', policy_number: 'STH1', fileIds: [up.body.fileId], network: null }); assert.equal(mk.status, 202);
  assert.equal(t.store.get(mk.body.id).status, 'queued');
  t.app.server.close(); // "crash": same database, new process
  const again = createApp({ core: {}, store: t.store, audit: t.audit, concurrency: 0, dataDir: t.dir });
  assert.ok(again.jobs.has(mk.body.id)); assert.equal(again.jobs.get(mk.body.id).uploads.length, 1);
});

test('hosted mode fails closed: REQUIRE_OFFICER_TOKENS=1 with no tokens denies everyone', async () => {
  const t = await boot(); process.env.REQUIRE_OFFICER_TOKENS = '1';
  try { assert.equal((await t.call('/queue', {}, 'anything')).status, 401); assert.equal((await t.call('/me', {}, '')).status, 401); }
  finally { delete process.env.REQUIRE_OFFICER_TOKENS; await t.app.close(); }
});

test('the raw claim detail endpoint needs an officer token (it returns full claim data)', async () => {
  const t = await boot({ tokens: TOK });
  try {
    const noTok = await fetch(t.base + '/api/claims/some-id/detail');
    assert.equal(noTok.status, 401);
    const badTok = await fetch(t.base + '/api/claims/some-id/detail', { headers: { Authorization: 'Bearer nope' } });
    assert.equal(badTok.status, 401);
    const ok = await fetch(t.base + '/api/claims/some-id/detail', { headers: { Authorization: 'Bearer tok-asha' } });
    assert.equal(ok.status, 404); // authenticated, then "unknown claim"
  } finally { await t.app.close(); }
});
