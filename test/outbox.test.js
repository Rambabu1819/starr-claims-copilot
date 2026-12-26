import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DecisionOutbox, ValidationError } from '../src/core/outbox.js';
import { AuditLog, verifyAudit } from '../src/audit.js';
import { CoreError } from '../src/core/soap.js';

// Models the real sandbox: idempotent per RequestId (first result wins even if payload differs),
// last submission wins per claim, unknown claims are PENDING, bad input is INVALID_REQUEST.
class FakeCore {
  constructor() { this.byReq = new Map(); this.current = new Map(); this.records = 0; this.plan = []; this.sent = []; }
  async submitDecision(a) {
    this.sent.push(a.requestId);
    const f = this.plan.shift();
    if (f === 'busy') throw new CoreError('SYSTEM_BUSY', 'busy');
    if (!['APPROVE', 'PARTIAL', 'REJECT', 'QUERY'].includes(a.decision) || !(a.payableAmount >= 0)) throw new CoreError('INVALID_REQUEST', 'bad');
    let res = this.byReq.get(a.requestId);
    if (!res) { res = { referenceNumber: `REF${++this.records}`, status: 'RECORDED' }; this.byReq.set(a.requestId, res); this.current.set(a.claimId, { ...res, payableAmount: a.payableAmount }); }
    if (f === 'lost-response') { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e; } // committed, but we never saw the reply
    return res;
  }
  async getClaimStatus(id) { const c = this.current.get(id); return c ? { status: 'DECIDED', referenceNumber: c.referenceNumber, payableAmount: c.payableAmount } : { status: 'PENDING', referenceNumber: null, payableAmount: null }; }
}
const mk = (core = new FakeCore()) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-'));
  const audit = new AuditLog(path.join(dir, 'audit.jsonl'));
  const make = () => new DecisionOutbox({ core, audit, file: path.join(dir, 'outbox.json'), backoffMs: 0, wait: async () => {} });
  return { core, audit, dir, make, ob: make() };
};
const D = (o = {}) => ({ claimId: 'C1', decision: 'approve', payableAmount: 1000, remarks: 'ok', ...o });

test('happy path: one submission, reference stored', async () => {
  const { ob, core } = mk(); const r = await ob.push(D());
  assert.equal(r.state, 'submitted'); assert.equal(r.referenceNumber, 'REF1'); assert.equal(core.records, 1);
});

test('transient SYSTEM_BUSY is retried with the SAME RequestId', async () => {
  const { ob, core } = mk(); core.plan = ['busy', 'busy'];
  const r = await ob.push(D());
  assert.equal(r.state, 'submitted'); assert.equal(r.attempts, 3); assert.equal(new Set(core.sent).size, 1); assert.equal(core.records, 1);
});

test('response lost AFTER the core committed: retry cannot create a duplicate submission', async () => {
  const { ob, core } = mk(); core.plan = ['lost-response'];
  const r = await ob.push(D());
  assert.equal(r.state, 'submitted'); assert.equal(core.sent.length, 2); assert.equal(core.records, 1); assert.equal(r.referenceNumber, 'REF1');
});

test('changed decision gets a NEW RequestId; identical decision does not create a revision', async () => {
  const { ob, core } = mk();
  const a = await ob.push(D()); const same = await ob.push(D());
  assert.equal(same.revision, a.revision); assert.equal(core.records, 1);
  const b = await ob.push(D({ decision: 'partial', payableAmount: 400 }));
  assert.equal(b.revision, 2); assert.notEqual(b.requestId, a.requestId); assert.equal(core.records, 2);
  assert.equal((await core.getClaimStatus('C1')).payableAmount, 400);
  const c = await ob.push(D()); // flip back to the first content: must be a fresh revision, not a stale replay
  assert.equal(c.revision, 3); assert.equal((await core.getClaimStatus('C1')).payableAmount, 1000);
});

test('an unsent older revision is superseded and never sent (core keeps the LAST write)', async () => {
  const { ob, core } = mk();
  ob.enqueue(D()); ob.enqueue(D({ decision: 'reject', payableAmount: 0 }));
  await ob.flush('C1');
  assert.deepEqual(ob.get('C1').revisions.map((r) => r.state), ['superseded', 'submitted']);
  assert.equal(core.sent.length, 1); assert.equal((await core.getClaimStatus('C1')).payableAmount, 0);
});

test('invalid input never reaches the core; core INVALID_REQUEST is permanent (no retry)', async () => {
  const { ob, core } = mk();
  assert.throws(() => ob.enqueue(D({ payableAmount: -5 })), ValidationError);
  assert.throws(() => ob.enqueue(D({ decision: 'maybe' })), ValidationError);
  assert.throws(() => ob.enqueue(D({ payableAmount: 10.5 })), ValidationError);
  assert.equal(core.sent.length, 0);
  core.submitDecision = async () => { core.sent.push('x'); throw new CoreError('INVALID_REQUEST', 'nope'); };
  const r = await ob.push(D({ claimId: 'C9' }));
  assert.equal(r.state, 'rejected_by_core'); assert.equal(core.sent.length, 1);
});

test('exhausted retries end in failed; re-enqueue replays with the same RequestId', async () => {
  const { ob, core } = mk(); core.plan = Array(5).fill('busy');
  const r = await ob.push(D()); assert.equal(r.state, 'failed'); assert.equal(core.records, 0);
  const again = await ob.push(D()); assert.equal(again.state, 'submitted'); assert.equal(again.requestId, r.requestId); assert.equal(core.records, 1);
});

test('crash while "sending": a new process replays with the same RequestId, exactly one record', async () => {
  const { ob, core, make } = mk();
  const rev = ob.enqueue(D());
  rev.state = 'sending'; rev.attempts = 1; ob.state.C1.revisions[0] = rev; ob.save?.();
  fs.writeFileSync(ob.file, JSON.stringify(ob.state)); // what was on disk when the process died
  await core.submitDecision({ claimId: 'C1', decision: 'APPROVE', payableAmount: 1000, remarks: 'ok', requestId: rev.requestId }); // core had committed it already
  const restarted = make(); await restarted.reconcileAll();
  assert.equal(core.records, 1); assert.equal(restarted.get('C1').latest.state, 'confirmed');
});

test('reconcile: confirmed, mismatch (another writer), and a lost write replayed after 3 misses', async () => {
  const { ob, core } = mk(); await ob.push(D());
  assert.equal((await ob.reconcile('C1')).state, 'confirmed');
  core.current.set('C1', { referenceNumber: 'OTHER', payableAmount: 1 }); // someone else wrote to the core
  const m = await ob.reconcile('C1'); assert.equal(m.state, 'mismatch'); assert.equal(m.coreView.referenceNumber, 'OTHER');

  const lost = mk(); await lost.ob.push(D({ claimId: 'L1' }));
  lost.core.current.delete('L1'); lost.core.byReq.clear(); lost.core.records = 0; // core forgot the write
  for (let i = 0; i < 3; i++) await lost.ob.reconcile('L1');
  assert.equal(lost.ob.latest('L1').state, 'retry');
  await lost.ob.reconcileAll();
  assert.equal(lost.core.records, 1); assert.equal(lost.ob.latest('L1').state, 'confirmed');
});

test('audit log is hash-chained and tamper-evident', async () => {
  const { ob, audit } = mk(); await ob.push(D()); await ob.push(D({ decision: 'reject', payableAmount: 0 }));
  assert.equal(verifyAudit(audit.file).ok, true); assert.ok(audit.read().some((e) => e.event === 'core_push_submitted'));
  const lines = fs.readFileSync(audit.file, 'utf8').split('\n'); assert.ok(lines[0].includes('"APPROVE"')); lines[0] = lines[0].replace('"APPROVE"', '"REJECT"'); fs.writeFileSync(audit.file, lines.join('\n'));
  assert.equal(verifyAudit(audit.file).ok, false);
});
