// Seeds a running server with demo claims (from the pack + the M7 cases) via the eval hook, then waits for them.
// usage: BASE=http://localhost:8090 DATA_DIR=<pack> node scripts/seed_demo.mjs CLM003 CLM008 ...
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const BASE = process.env.BASE ?? 'http://localhost:8090'; const PACK = process.env.DATA_DIR; const ids = process.argv.slice(2);
const m7 = JSON.parse(fs.readFileSync('evals/m7/cases.json', 'utf8')); const idx = JSON.parse(fs.readFileSync(path.join(PACK, 'claims_index.json')));
const srv = http.createServer((q, s) => { const u = decodeURIComponent(q.url); const f = u.startsWith('/m7/') ? path.join('evals/m7/cases', u.slice(4)) : path.join(PACK, u); fs.existsSync(f) ? s.end(fs.readFileSync(f)) : (s.writeHead(404), s.end()); });
await new Promise((r) => srv.listen(0, r)); const fp = srv.address().port; const urls = [];
for (const id of ids) {
  let body;
  if (id.startsWith('M7-')) { const c = m7.find((x) => x.id === id); body = { claim_id: id, policy_number: c.policy_number, files: c.files.map((f) => `http://localhost:${fp}/m7/${f}`) }; if (c.network !== undefined) body.network = c.network; }
  else { const c = idx.find((x) => x.claim_id === id); body = { claim_id: id, policy_number: c.policy_number, network: true, files: c.files.map((f) => `http://localhost:${fp}/claims/${id}/${f}`) }; }
  const r = await (await fetch(`${BASE}/api/eval/claims`, { method: 'POST', body: JSON.stringify(body) })).json(); urls.push([id, r.status_url]);
}
for (const [id, u] of urls) { let s; do { await new Promise((r) => setTimeout(r, 800)); s = await (await fetch(u)).json(); } while (['queued', 'processing'].includes(s.status)); console.log(id, s.status, s.result?.decision, s.result?.payable_amount, s.result?.claim_type, JSON.stringify(s.result?.fraud_flags)); }
srv.close();
