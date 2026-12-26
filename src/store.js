// SQLite persistence (node:sqlite, built in to Node >= 22.5; experimental warning is expected).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const J = (v) => (v == null ? null : JSON.stringify(v));
const P = (v) => (v == null ? null : JSON.parse(v));

export class Store {
  constructor(file = process.env.DB_FILE ?? 'data/claims.db') {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS claims (
        id TEXT PRIMARY KEY, claim_id TEXT, policy_number TEXT, source TEXT, status TEXT, error TEXT, attempts INTEGER DEFAULT 0,
        input TEXT, network INTEGER, network_source TEXT,
        decision TEXT, payable INTEGER, claim_type TEXT, rules_version TEXT, flags TEXT, fields TEXT, detail TEXT, result TEXT,
        created_at INTEGER, ready_at INTEGER,
        review_state TEXT DEFAULT 'open', final_decision TEXT, final_payable INTEGER, final_reason TEXT, reviewed_by TEXT, reviewed_at INTEGER);
      CREATE INDEX IF NOT EXISTS ix_claims_status ON claims(status, review_state);
      CREATE INDEX IF NOT EXISTS ix_claims_claim ON claims(claim_id);
      CREATE TABLE IF NOT EXISTS actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, claim_pk TEXT, ts INTEGER, officer TEXT, action TEXT, before TEXT, after TEXT, reason TEXT);`);
  }
  upsert(c) {
    this.db.prepare(`INSERT INTO claims (id, claim_id, policy_number, source, status, error, attempts, input, network, network_source, decision, payable, claim_type, rules_version, flags, fields, detail, result, created_at, ready_at)
      VALUES (@id,@claim_id,@policy_number,@source,@status,@error,@attempts,@input,@network,@network_source,@decision,@payable,@claim_type,@rules_version,@flags,@fields,@detail,@result,@created_at,@ready_at)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, error=excluded.error, attempts=excluded.attempts, network=excluded.network, network_source=excluded.network_source,
        decision=excluded.decision, payable=excluded.payable, claim_type=excluded.claim_type, rules_version=excluded.rules_version, flags=excluded.flags, fields=excluded.fields, detail=excluded.detail, result=excluded.result, ready_at=excluded.ready_at`)
      .run({ id: c.id, claim_id: c.claim_id, policy_number: c.policy_number, source: c.source ?? 'api', status: c.status, error: c.error ?? null, attempts: c.attempts ?? 0, input: J(c.input),
        network: c.network == null ? null : (c.network ? 1 : 0), network_source: c.networkSource ?? null,
        decision: c.result?.decision ?? null, payable: c.result?.payable_amount ?? null, claim_type: c.result?.claim_type ?? null, rules_version: c.detail?.rulesVersion ?? null,
        flags: J(c.result?.fraud_flags), fields: J(c.result?.fields), detail: J(c.detail), result: J(c.result), created_at: c.createdAt, ready_at: c.readyAt ?? null });
  }
  row(r) {
    if (!r) return null;
    return { ...r, input: P(r.input), flags: P(r.flags) ?? [], fields: P(r.fields), detail: P(r.detail), result: P(r.result), network: r.network == null ? null : !!r.network };
  }
  get(id) { return this.row(this.db.prepare('SELECT * FROM claims WHERE id = ? OR claim_id = ? ORDER BY created_at DESC LIMIT 1').get(id, id)); }
  pending() { return this.db.prepare("SELECT * FROM claims WHERE status IN ('queued','processing') ORDER BY created_at").all().map((r) => this.row(r)); }
  queue({ status, decision, review, flag, q, limit = 50, offset = 0 } = {}) {
    const w = [], a = [];
    if (status) { w.push('status = ?'); a.push(status); }
    if (decision) { w.push('decision = ?'); a.push(decision); }
    if (review) { w.push('review_state = ?'); a.push(review); }
    if (flag) { w.push('flags LIKE ?'); a.push(`%"${flag}"%`); }
    if (q) { w.push('(claim_id LIKE ? OR policy_number LIKE ? OR fields LIKE ?)'); a.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
    const total = this.db.prepare(`SELECT COUNT(*) n FROM claims ${where}`).get(...a).n;
    // open work first: claims needing review, riskiest (flags) and oldest first
    const rows = this.db.prepare(`SELECT id, claim_id, policy_number, source, status, decision, payable, claim_type, flags, fields, network, network_source, created_at, ready_at, review_state, final_decision, final_payable, reviewed_by, reviewed_at
      FROM claims ${where} ORDER BY (review_state='open' AND status='ready') DESC, (decision='query') DESC, created_at ASC LIMIT ? OFFSET ?`).all(...a, limit, offset)
      .map((r) => ({ ...r, flags: P(r.flags) ?? [], fields: P(r.fields), network: r.network == null ? null : !!r.network }));
    return { total, rows };
  }
  review(id, { state, decision, payable, reason, officer, ts }) {
    this.db.prepare('UPDATE claims SET review_state=?, final_decision=?, final_payable=?, final_reason=?, reviewed_by=?, reviewed_at=COALESCE(reviewed_at, ?) WHERE id=?').run(state, decision, payable, reason, officer, ts, id);
  }
  addAction(a) { this.db.prepare('INSERT INTO actions (claim_pk, ts, officer, action, before, after, reason) VALUES (?,?,?,?,?,?,?)').run(a.claimPk, a.ts, a.officer, a.action, J(a.before), J(a.after), a.reason ?? null); }
  actions(claimPk) { return this.db.prepare('SELECT * FROM actions WHERE claim_pk = ? ORDER BY id').all(claimPk).map((r) => ({ ...r, before: P(r.before), after: P(r.after) })); }
  allForMetrics() { return this.db.prepare('SELECT id, claim_id, status, decision, payable, claim_type, flags, detail, created_at, ready_at, review_state, final_decision, final_payable, reviewed_at, reviewed_by FROM claims').all().map((r) => ({ ...r, flags: P(r.flags) ?? [], timings: P(r.detail)?.timings ?? null })); }
  recentOverrides(n = 10) { return this.db.prepare("SELECT a.ts, a.officer, a.reason, a.before, a.after, c.claim_id FROM actions a JOIN claims c ON c.id = a.claim_pk WHERE a.action='override' ORDER BY a.id DESC LIMIT ?").all(n).map((r) => ({ ...r, before: P(r.before), after: P(r.after) })); }
}
