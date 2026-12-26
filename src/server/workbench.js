// Officer workbench API (M5). Every state change is attributed to an officer, stored in SQLite
// and appended to the hash-chained audit log.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { whoami } from './auth.js';
import { rerunWithNetwork } from '../pipeline.js';
import { ValidationError } from '../core/outbox.js';
import { answer as chatAnswer } from '../chat.js';

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readRaw = (req, max = 25e6) => new Promise((ok, no) => { const c = []; let n = 0; req.on('data', (b) => { n += b.length; if (n > max) { req.destroy(); no(new Error('too_large')); } else c.push(b); }); req.on('end', () => ok(Buffer.concat(c))); req.on('error', no); });
const body = async (req) => { const b = (await readRaw(req, 1e6)).toString(); return b ? JSON.parse(b) : {}; };
const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : null);
const sec = (ms) => (ms == null ? null : Math.round(ms / 100) / 10);
const OVERRIDE_DECISIONS = ['APPROVE', 'PARTIAL', 'REJECT', 'QUERY'];

export function createWorkbench({ store, audit, outbox, jobs, enqueueJob, pushOn, dirs }) {
  const sum = (row) => ({ decision: row.final_decision ?? row.decision, payable: row.final_payable ?? row.payable });

  async function maybePush(row, o, actor, remarks) {
    if (!o.push || !pushOn()) return null;
    return outbox.push({ claimId: row.claim_id, decision: o.decision, payableAmount: o.payable, remarks, actor });
  }

  function metrics() {
    const rows = store.allForMetrics(); const ready = rows.filter((r) => r.status === 'ready');
    const count = (f) => rows.filter(f).length;
    const reviewed = ready.filter((r) => r.review_state !== 'open');
    const ingest = ready.map((r) => r.ready_at - r.created_at).filter((x) => x >= 0);
    const review = reviewed.map((r) => r.reviewed_at - r.ready_at).filter((x) => x >= 0);
    const total = reviewed.map((r) => r.reviewed_at - r.created_at).filter((x) => x >= 0);
    const stat = (a) => ({ n: a.length, p50_s: sec(pct(a, 50)), p90_s: sec(pct(a, 90)), mean_s: a.length ? sec(a.reduce((x, y) => x + y, 0) / a.length) : null });
    const by = (key) => rows.reduce((m, r) => { const k = key(r); if (k) m[k] = (m[k] ?? 0) + 1; return m; }, {});
    const tm = ready.map((r) => r.timings).filter(Boolean); const avg = (k) => (tm.length ? Math.round(tm.reduce((s, x) => s + (x[k] ?? 0), 0) / tm.length) : null);
    return {
      generated_at: Date.now(),
      queue: { queued: count((r) => r.status === 'queued'), processing: count((r) => r.status === 'processing'), failed: count((r) => r.status === 'failed'),
        awaiting_review: count((r) => r.status === 'ready' && r.review_state === 'open'), reviewed: reviewed.length, total: rows.length },
      system_decisions: by((r) => r.decision), claim_types: by((r) => r.claim_type),
      flags: rows.reduce((m, r) => { for (const f of r.flags) m[f] = (m[f] ?? 0) + 1; return m; }, {}),
      officer: { approved_as_is: count((r) => r.review_state === 'approved'), overridden: count((r) => r.review_state === 'overridden'),
        override_rate: reviewed.length ? Math.round((1000 * count((r) => r.review_state === 'overridden')) / reviewed.length) / 10 : null },
      turnaround: { ingest_created_to_ready: stat(ingest), review_ready_to_decision: stat(review), end_to_end_created_to_decision: stat(total), baseline_today_days: 4 },
      step_latency_ms_avg: { pages: avg('pages_ms'), ocr: avg('ocr_ms'), core_policy: avg('core_ms'), rules: avg('rules_ms') },
      cost_per_claim_inr: Number(process.env.COST_PER_CLAIM_INR ?? 0), cost_note: 'OCR runs locally (no per-claim API fee); set COST_PER_CLAIM_INR to include compute/LLM cost.',
      recent_overrides: store.recentOverrides(8),
    };
  }

  function detail(row) {
    const d = row.detail ?? {};
    return {
      id: row.id, claim_id: row.claim_id, policy_number: row.policy_number, source: row.source, status: row.status, error: row.error, attempts: row.attempts,
      created_at: row.created_at, ready_at: row.ready_at,
      system: { decision: row.decision, payable: row.payable, claim_type: row.claim_type, rules_version: row.rules_version, flags: row.flags, reason: d.reason },
      review: { state: row.review_state, decision: row.final_decision, payable: row.final_payable, reason: row.final_reason, by: row.reviewed_by, at: row.reviewed_at },
      fields: row.fields, sources: d.sources, lines: d.lines, clauses: d.clauseTexts ?? [], llm: d.llm ?? null, evidence: d.evidence ?? [], policy: d.policy,
      network: { value: row.network, source: row.network_source, hospital: d.hospital }, timings: d.timings,
      pages: (d.pages ?? []).map((p) => ({ idx: p.idx, file: p.file, page: p.page, type: p.type, confidence: p.confidence, lang: p.lang ?? 'en' })),
      actions: store.actions(row.id), audit: audit.read((e) => e.claimId === row.claim_id).slice(-40), core: outbox.get(row.claim_id),
    };
  }

  return async function handle(req, res, url) {
    if (url.pathname === '/workbench' || url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fs.readFileSync('public/workbench.html')); return true; }
    if (!url.pathname.startsWith('/api/wb/')) return false;
    const me = whoami(req); if (!me) { json(res, 401, { error: 'unauthorized' }); return true; }
    const p = url.pathname.slice('/api/wb'.length); const m = req.method;
    try {
      if (m === 'GET' && p === '/me') return json(res, 200, { ...me, push_enabled: pushOn() }), true;
      if (m === 'GET' && p === '/queue') { const q = Object.fromEntries(url.searchParams); return json(res, 200, store.queue({ ...q, limit: Math.min(Number(q.limit ?? 50), 200), offset: Number(q.offset ?? 0) })), true; }
      if (m === 'GET' && p === '/metrics') return json(res, 200, metrics()), true;

      if (m === 'POST' && p === '/uploads') { // one file per request, raw bytes; X-Filename names it
        const name = path.basename(String(req.headers['x-filename'] ?? 'file')).replace(/[^\w.\- ]/g, '_').slice(0, 80);
        const buf = await readRaw(req); if (!buf.length) return json(res, 400, { error: 'empty_file' }), true;
        const fileId = crypto.randomUUID(); fs.mkdirSync(dirs.uploads, { recursive: true }); fs.writeFileSync(path.join(dirs.uploads, `${fileId}__${name}`), buf);
        return json(res, 201, { fileId, name, bytes: buf.length }), true;
      }
      if (m === 'POST' && p === '/claims') {
        const b = await body(req);
        if (!b.claim_id || !b.policy_number || !Array.isArray(b.fileIds) || !b.fileIds.length) return json(res, 400, { error: 'claim_id, policy_number and fileIds[] are required' }), true;
        const uploads = b.fileIds.map((id) => { const f = fs.readdirSync(dirs.uploads).find((x) => x.startsWith(String(id).replace(/[^\w-]/g, '') + '__')); if (!f) throw new ValidationError(`unknown upload ${id}`); return { name: f.split('__').slice(1).join('__'), path: path.join(dirs.uploads, f) }; });
        const job = enqueueJob({ claim_id: String(b.claim_id), policy_number: String(b.policy_number), uploads, network: b.network === true || b.network === false ? b.network : null, source: 'workbench' });
        audit.append({ actor: me.name, event: 'claim_uploaded', claimId: job.claim_id, files: uploads.map((u) => u.name) });
        return json(res, 202, { id: job.id }), true;
      }

      const cm = p.match(/^\/claims\/([\w-]+)(?:\/(pages\/\d+|approve|override|network|chat))?$/);
      if (!cm) return json(res, 404, { error: 'not_found' }), true;
      const row = store.get(cm[1]); if (!row) return json(res, 404, { error: 'unknown_claim' }), true;
      const sub = cm[2];

      if (m === 'GET' && !sub) return json(res, 200, detail(row)), true;
      if (m === 'GET' && sub?.startsWith('pages/')) {
        const f = path.join(dirs.pages, row.id, `${sub.split('/')[1]}.jpg`);
        if (!fs.existsSync(f)) return json(res, 404, { error: 'no_page_image' }), true;
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' }); res.end(fs.readFileSync(f)); return true;
      }
      if (m !== 'POST' || !sub) return json(res, 405, { error: 'method_not_allowed' }), true;
      if (row.status !== 'ready') return json(res, 409, { error: 'claim_not_ready' }), true;
      if (sub === 'chat') { // read-only Q&A grounded on this claim; changes nothing
        const cb = await body(req);
        try {
          const out = await chatAnswer({ question: cb.question, history: Array.isArray(cb.history) ? cb.history : [], row, detail: row.detail ?? {}, fields: row.fields ?? {} }, { audit });
          audit.append({ actor: me.name, event: 'officer_chat', claimId: row.claim_id, mode: out.mode, citations: out.citations.length, questionChars: String(cb.question ?? '').length });
          return json(res, 200, out), true;
        } catch (e) { return json(res, e.status ?? 500, { error: e.message }), true; }
      }
      const b = await body(req); const ts = Date.now(); const before = { ...sum(row), state: row.review_state };

      if (sub === 'approve') {
        if (row.decision === 'query') return json(res, 409, { error: 'a query claim cannot be approved as-is: use override and choose a decision' }), true;
        store.review(row.id, { state: 'approved', decision: row.decision, payable: row.payable, reason: b.note ?? 'Accepted system decision', officer: me.name, ts });
        store.addAction({ claimPk: row.id, ts, officer: me.name, action: 'approve', before, after: { decision: row.decision, payable: row.payable }, reason: b.note });
        audit.append({ actor: me.name, event: 'officer_approved', claimId: row.claim_id, decision: row.decision, payableAmount: row.payable, note: b.note ?? null });
        const pushed = await maybePush(row, { push: b.push, decision: row.decision, payable: row.payable }, me.name, `[officer approved] ${row.detail?.reason ?? ''}`);
        return json(res, 200, { ok: true, pushed }), true;
      }
      if (sub === 'override') {
        const decision = String(b.decision ?? '').toUpperCase(); const payable = b.payableAmount; const reason = String(b.reason ?? '').trim();
        if (reason.length < 10) return json(res, 400, { error: 'An override needs a reason of at least 10 characters' }), true;
        if (!OVERRIDE_DECISIONS.includes(decision)) return json(res, 400, { error: `decision must be one of ${OVERRIDE_DECISIONS.join('|')}` }), true;
        if (!Number.isInteger(payable) || payable < 0) return json(res, 400, { error: 'payableAmount must be a whole number >= 0' }), true;
        if (decision === 'REJECT' && payable !== 0) return json(res, 400, { error: 'a REJECT must have payableAmount 0' }), true;
        const billed = row.fields?.total_billed; if (billed != null && payable > billed) return json(res, 400, { error: `payableAmount cannot exceed the billed total (${billed})` }), true;
        if (row.detail?.policy?.sumInsured && payable > row.detail.policy.sumInsured) return json(res, 400, { error: 'payableAmount cannot exceed the sum insured' }), true;
        store.review(row.id, { state: 'overridden', decision: decision.toLowerCase(), payable, reason, officer: me.name, ts });
        store.addAction({ claimPk: row.id, ts, officer: me.name, action: 'override', before, after: { decision: decision.toLowerCase(), payable }, reason });
        audit.append({ actor: me.name, event: 'officer_override', claimId: row.claim_id, before, after: { decision: decision.toLowerCase(), payableAmount: payable }, reason });
        const pushed = await maybePush(row, { push: b.push, decision, payable }, me.name, `[officer override] ${reason}`);
        return json(res, 200, { ok: true, pushed }), true;
      }
      if (sub === 'network') { // M7: officer sets network status when unknown (or corrects it); rules re-run, no OCR
        if (typeof b.network !== 'boolean') return json(res, 400, { error: 'network must be true or false' }), true;
        const d = row.detail; if (!d?.engineInput) return json(res, 409, { error: 'claim has no re-runnable extraction' }), true;
        const rr = rerunWithNetwork(d, b.network);
        const result = { ...row.result, decision: rr.outcome.decision, payable_amount: rr.outcome.payableAmount, fraud_flags: rr.fraudFlags, claim_type: rr.outcome.claimType };
        const nd = { ...d, llm: null, reason: rr.reason, lines: rr.outcome.lines, clauses: rr.outcome.clauses, engineInput: rr.engineInput, network: b.network, networkSource: 'officer' };
        const { clauseTexts } = await import('../clauses.js'); const { normalizePlan } = await import('../rules/policies.js');
        nd.clauseTexts = clauseTexts(normalizePlan(d.policy?.plan), rr.outcome.clauses ?? []);
        const job = jobs.get(row.id);
        const upd = { id: row.id, claim_id: row.claim_id, policy_number: row.policy_number, source: row.source, status: 'ready', error: null, attempts: row.attempts, input: row.input, network: b.network, networkSource: 'officer', result, detail: nd, createdAt: row.created_at, readyAt: row.ready_at };
        store.upsert(upd); if (job) { job.result = result; job.detail = nd; }
        store.review(row.id, { state: 'open', decision: null, payable: null, reason: null, officer: null, ts: null }); // outcome changed: needs a fresh review
        store.db.prepare('UPDATE claims SET reviewed_at = NULL WHERE id = ?').run(row.id);
        store.addAction({ claimPk: row.id, ts, officer: me.name, action: 'set_network', before: { network: row.network, ...sum(row) }, after: { network: b.network, decision: result.decision, payable: result.payable_amount }, reason: b.note });
        audit.append({ actor: me.name, event: 'officer_set_network', claimId: row.claim_id, network: b.network, before: sum(row), after: { decision: result.decision, payableAmount: result.payable_amount } });
        return json(res, 200, { ok: true, decision: result.decision, payable: result.payable_amount }), true;
      }
      return json(res, 404, { error: 'not_found' }), true;
    } catch (e) {
      json(res, e instanceof ValidationError ? 400 : 500, { error: e.message }); return true;
    }
  };
}
