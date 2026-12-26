// HTTP server: test hook POST /api/eval/claims + status polling. Enabled by EVAL_HOOK_ENABLED=1.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CoreClient } from '../core/soap.js';
import { processClaim } from '../pipeline.js';
import { closeOcr } from '../ingest/ocr.js';
import { DecisionOutbox, ValidationError } from '../core/outbox.js';
import { AuditLog } from '../audit.js';

const historyFile = () => process.env.HISTORY_FILE ?? 'data/history.json'; // read lazily so tests/evals can override
const loadHistory = () => { try { return JSON.parse(fs.readFileSync(historyFile(), 'utf8')); } catch { return []; } };
const saveHistory = (h) => { fs.mkdirSync(path.dirname(historyFile()), { recursive: true }); fs.writeFileSync(historyFile(), JSON.stringify(h)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function download(url, tries = 3) {
  if (!/^https?:\/\//i.test(url)) throw new Error('unsupported_url');
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { name: decodeURIComponent(new URL(url).pathname.split('/').pop() || 'file'), buffer: Buffer.from(await res.arrayBuffer()) };
    } catch (e) { if (i >= tries - 1) throw e; await sleep(500 * 2 ** i); }
  }
}

export function createApp({ core = new CoreClient(), concurrency = Number(process.env.WORKERS ?? 2), maxAttempts = 3, audit = new AuditLog(), outbox = new DecisionOutbox({ core, audit }) } = {}) {
  const jobs = new Map(); const queue = []; let active = 0;
  const history = loadHistory();
  const deps = { core, history };
  const pushOn = () => process.env.CORE_PUSH_ENABLED === '1';
  const authed = (req) => !process.env.ADMIN_TOKEN || req.headers.authorization === `Bearer ${process.env.ADMIN_TOKEN}`;
  const remarksFor = (job) => `[${job.result.claim_type}|rules ${job.detail?.rulesVersion ?? '?'}] ${job.detail?.reason ?? ''}`.slice(0, 500);
  const pushJob = (job, o = {}) => outbox.push({ claimId: job.claim_id, decision: o.decision ?? job.result.decision, payableAmount: o.payableAmount ?? job.result.payable_amount, remarks: o.remarks ?? remarksFor(job), actor: o.actor ?? 'system', force: !!o.force });

  async function run(job) {
    job.status = 'processing';
    for (job.attempts = 1; ; job.attempts++) {
      try {
        job.progress.push({ at: Date.now(), step: 'download', msg: `Downloading ${job.urls.length} file(s)` });
        job.files = await Promise.all(job.urls.map((u) => download(u)));
        const out = await processClaim(job, deps, (step, msg) => job.progress.push({ at: Date.now(), step, msg }));
        job.result = out.hook; job.detail = out.detail; job.status = 'ready'; saveHistory(history); job.files = null;
        audit.append({ actor: 'system', event: 'claim_adjudicated', claimId: job.claim_id, decision: job.result.decision, payableAmount: job.result.payable_amount, claimType: job.result.claim_type, rulesVersion: job.detail.rulesVersion, fraudFlags: job.result.fraud_flags });
        if (pushOn() && process.env.CORE_AUTOPUSH === '1') pushJob(job).catch((e) => audit.append({ actor: 'system', event: 'core_autopush_error', claimId: job.claim_id, error: e.message }));
        return;
      } catch (e) {
        job.progress.push({ at: Date.now(), step: 'error', msg: `Attempt ${job.attempts} failed: ${e.message}` });
        if (job.attempts >= maxAttempts) { job.status = 'failed'; job.error = e.message; job.files = null; return; }
        await sleep(1000 * 2 ** (job.attempts - 1));
      }
    }
  }
  function pump() {
    while (active < concurrency && queue.length) { const j = queue.shift(); active++; run(j).finally(() => { active--; pump(); }); }
  }

  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const readBody = (req) => new Promise((ok, no) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 5e6) req.destroy(); }); req.on('end', () => ok(b)); req.on('error', no); });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const origin = `${req.headers['x-forwarded-proto'] ?? 'http'}://${req.headers.host}`;
    try {
      if (url.pathname === '/healthz') return json(res, 200, { ok: true, queued: queue.length, active });
      const hookOn = process.env.EVAL_HOOK_ENABLED === '1';
      if (req.method === 'POST' && url.pathname === '/api/eval/claims') {
        if (!hookOn) return json(res, 404, { error: 'not_found' });
        let body; try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'invalid_json' }); }
        if (!body.claim_id || !body.policy_number || !Array.isArray(body.files) || !body.files.length) return json(res, 400, { error: 'claim_id, policy_number and files[] are required' });
        const id = crypto.randomUUID();
        const job = { id, claim_id: String(body.claim_id), policy_number: String(body.policy_number), urls: body.files, network: typeof body.network === 'boolean' ? body.network : null, status: 'queued', progress: [], createdAt: Date.now() };
        jobs.set(id, job); queue.push(job); pump();
        return json(res, 202, { status_url: `${origin}/api/eval/claims/${id}` });
      }
      const m = url.pathname.match(/^\/api\/eval\/claims\/([\w-]+)$/);
      if (req.method === 'GET' && m) {
        if (!hookOn) return json(res, 404, { error: 'not_found' });
        const job = jobs.get(m[1]); if (!job) return json(res, 404, { error: 'unknown_status_url' });
        return json(res, 200, job.status === 'ready' ? { status: 'ready', result: job.result } : { status: job.status });
      }
      const d = url.pathname.match(/^\/api\/claims\/([\w-]+)\/detail$/); // workbench/audit detail
      if (req.method === 'GET' && d) {
        const job = jobs.get(d[1]); if (!job) return json(res, 404, { error: 'unknown_claim' });
        return json(res, 200, { id: job.id, claim_id: job.claim_id, status: job.status, attempts: job.attempts, progress: job.progress, result: job.result, detail: job.detail, error: job.error });
      }
      // ---- core integration (writes to the core system: opt-in and token-protected) ----
      const pm = url.pathname.match(/^\/api\/claims\/([\w-]+)\/(push|core)$/);
      if (pm || url.pathname === '/api/core/reconcile') {
        if (!pushOn()) return json(res, 404, { error: 'core_push_disabled' });
        if (!authed(req)) return json(res, 401, { error: 'unauthorized' });
        if (url.pathname === '/api/core/reconcile' && req.method === 'POST') return json(res, 200, { reconciled: await outbox.reconcileAll() });
        const job = jobs.get(pm[1]) ?? [...jobs.values()].find((j) => j.claim_id === pm[1]);
        if (req.method === 'POST' && pm[2] === 'push') {
          if (!job || job.status !== 'ready') return json(res, 409, { error: 'claim_not_ready' });
          const b = JSON.parse((await readBody(req)) || '{}');
          return json(res, 200, await pushJob(job, b)); // b may carry an officer override {decision,payableAmount,remarks,actor,force}
        }
        if (req.method === 'GET' && pm[2] === 'core') return json(res, 200, outbox.get(job?.claim_id ?? pm[1]) ?? { error: 'nothing_pushed' });
        if (req.method === 'POST' && pm[2] === 'core') return json(res, 200, await outbox.reconcile(job?.claim_id ?? pm[1]));
      }
      return json(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof ValidationError) return json(res, 400, { error: e.message }); return json(res, 500, { error: e.message }); }
  });
  if (pushOn() && Number(process.env.RECONCILE_INTERVAL_S ?? 60) > 0) setInterval(() => outbox.reconcileAll().catch(() => {}), Number(process.env.RECONCILE_INTERVAL_S ?? 60) * 1000).unref();
  return { server, jobs, outbox, audit, async close() { server.close(); await closeOcr(); } };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const port = Number(process.env.PORT ?? 8080);
  createApp().server.listen(port, () => console.log(`listening on ${port}; eval hook ${process.env.EVAL_HOOK_ENABLED === '1' ? 'ENABLED' : 'disabled'}`));
}
