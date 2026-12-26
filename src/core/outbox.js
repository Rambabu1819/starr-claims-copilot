// Durable, idempotent decision push to the core (M6).
//
// Facts about the core learned from the sandbox:
//  * RequestId makes SubmitClaimDecision idempotent, BUT a repeated RequestId returns the FIRST result
//    even if the payload changed -> every change of decision gets a NEW RequestId (revision + content hash).
//  * The core keeps the LAST submission per claim -> at most one revision in flight per claim, strictly in
//    order, and only the newest revision is ever (re)sent; older unsent revisions are marked superseded.
//  * INVALID_REQUEST is permanent (never retried); busy/timeout/5xx/session errors are transient.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DECISIONS = new Set(['APPROVE', 'PARTIAL', 'REJECT', 'QUERY']);
const PERMANENT = new Set(['INVALID_REQUEST', 'POLICY_NOT_FOUND']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class ValidationError extends Error {}

export class DecisionOutbox {
  constructor({ core, audit, file = process.env.OUTBOX_FILE ?? 'data/outbox.json', maxAttempts = 5, backoffMs = 1000, wait = sleep } = {}) {
    Object.assign(this, { core, audit, file, maxAttempts, backoffMs, wait });
    this.state = this.#load(); this.locks = new Map();
  }
  #load() { try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return {}; } }
  #save() { // atomic replace so a crash never leaves a half-written file
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1)); fs.renameSync(tmp, this.file);
  }
  #log(e) { this.audit?.append({ actor: 'system', ...e }); }
  #lock(claimId, fn) { // serialise all work per claim
    const run = (this.locks.get(claimId) ?? Promise.resolve()).then(fn, fn);
    this.locks.set(claimId, run.catch(() => {})); return run;
  }
  get(claimId) { const e = this.state[claimId]; return e ? { claimId, ...e, latest: e.revisions.at(-1) } : null; }
  latest(claimId) { return this.state[claimId]?.revisions.at(-1) ?? null; }

  // Record the intent to push a decision. Same content as the latest revision -> no new revision.
  enqueue({ claimId, decision, payableAmount, remarks = '', actor = 'system', force = false }) {
    const dec = String(decision ?? '').toUpperCase();
    if (!claimId) throw new ValidationError('claimId is required');
    if (!DECISIONS.has(dec)) throw new ValidationError(`decision must be one of ${[...DECISIONS].join('|')}`);
    if (!Number.isInteger(payableAmount) || payableAmount < 0) throw new ValidationError('payableAmount must be a whole number >= 0');
    remarks = String(remarks).slice(0, 500);
    const entry = (this.state[claimId] ??= { revisions: [] });
    const last = entry.revisions.at(-1);
    const same = last && last.decision === dec && last.payableAmount === payableAmount && last.remarks === remarks;
    if (same && !force && last.state === 'failed') { last.state = 'retry'; last.attempts = 0; this.#save(); return last; } // safe: same RequestId
    if (last && !force && last.decision === dec && last.payableAmount === payableAmount && last.remarks === remarks && last.state !== 'superseded') return last;
    for (const r of entry.revisions) if (['pending', 'retry', 'sending'].includes(r.state)) { r.state = 'superseded'; this.#log({ event: 'core_push_superseded', claimId, revision: r.revision }); }
    const revision = (last?.revision ?? 0) + 1;
    const hash = crypto.createHash('sha256').update(`${dec}|${payableAmount}|${remarks}`).digest('hex').slice(0, 8);
    const rev = { revision, requestId: `${claimId}-r${revision}-${hash}`, decision: dec, payableAmount, remarks, actor, state: 'pending', attempts: 0, createdAt: new Date().toISOString() };
    entry.revisions.push(rev); this.#save();
    this.#log({ event: 'core_push_queued', claimId, revision, requestId: rev.requestId, decision: dec, payableAmount, byActor: actor });
    return rev;
  }

  // Send the newest unsent revision of a claim, retrying transient failures.
  flush(claimId) {
    return this.#lock(claimId, async () => {
      const rev = this.latest(claimId);
      if (!rev || !['pending', 'retry', 'sending'].includes(rev.state)) return rev;
      while (rev.attempts < this.maxAttempts) {
        rev.attempts++; rev.state = 'sending'; this.#save(); // persisted BEFORE the call: a crash replays with the same RequestId
        try {
          const res = await this.core.submitDecision({ claimId, decision: rev.decision, payableAmount: rev.payableAmount, remarks: rev.remarks, requestId: rev.requestId });
          Object.assign(rev, { state: 'submitted', referenceNumber: res.referenceNumber, coreStatus: res.status, submittedAt: new Date().toISOString(), lastError: null }); this.#save();
          this.#log({ event: 'core_push_submitted', claimId, revision: rev.revision, requestId: rev.requestId, referenceNumber: res.referenceNumber, attempts: rev.attempts });
          return rev;
        } catch (e) {
          rev.lastError = `${e.code ?? e.name}: ${e.message}`;
          if (PERMANENT.has(e.code)) { rev.state = 'rejected_by_core'; this.#save(); this.#log({ event: 'core_push_rejected', claimId, revision: rev.revision, error: rev.lastError }); return rev; }
          rev.state = 'retry'; this.#save(); this.#log({ event: 'core_push_retry', claimId, revision: rev.revision, attempt: rev.attempts, error: rev.lastError });
          if (rev.attempts < this.maxAttempts) await this.wait(this.backoffMs * 2 ** (rev.attempts - 1));
        }
      }
      rev.state = 'failed'; this.#save(); this.#log({ event: 'core_push_failed', claimId, revision: rev.revision, error: rev.lastError });
      return rev;
    });
  }
  async push(args) { const rev = this.enqueue(args); return this.flush(args.claimId).then((r) => r ?? rev); }

  // Compare what the core holds with the newest revision we sent.
  reconcile(claimId) {
    return this.#lock(claimId, async () => {
      const rev = this.latest(claimId);
      if (!rev || !['submitted', 'confirmed', 'unconfirmed', 'mismatch'].includes(rev.state)) return rev;
      const st = await this.core.getClaimStatus(claimId);
      rev.reconciledAt = new Date().toISOString(); rev.coreView = st;
      if (st.status === 'DECIDED' && st.referenceNumber === rev.referenceNumber && st.payableAmount === rev.payableAmount) {
        rev.state = 'confirmed'; rev.unconfirmedCount = 0;
      } else if (st.status === 'PENDING' || !st.referenceNumber) {
        rev.unconfirmedCount = (rev.unconfirmedCount ?? 0) + 1; rev.state = 'unconfirmed';
        if (rev.unconfirmedCount >= 3) { rev.state = 'retry'; rev.attempts = 0; } // core lost it: replay with the SAME RequestId (safe)
      } else {
        rev.state = 'mismatch'; // core holds something else (another writer or a newer decision): human decides
      }
      this.#save(); this.#log({ event: 'core_reconciled', claimId, revision: rev.revision, result: rev.state, coreView: st });
      return rev;
    });
  }
  async reconcileAll() {
    const out = [];
    for (const claimId of Object.keys(this.state)) {
      const rev = this.latest(claimId); if (!rev) continue;
      try {
        if (['pending', 'retry', 'sending'].includes(rev.state)) await this.flush(claimId); // crash recovery + stalled retries
        out.push(await this.reconcile(claimId));
      } catch (e) { out.push({ claimId, error: `${e.code ?? e.name}: ${e.message}` }); }
    }
    return out;
  }
}
