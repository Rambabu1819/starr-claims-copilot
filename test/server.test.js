import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server/server.js';

const listen = (app) => new Promise((r) => app.server.listen(0, () => r(`http://localhost:${app.server.address().port}`)));

test('hook is disabled (404) unless EVAL_HOOK_ENABLED=1', async () => {
  delete process.env.EVAL_HOOK_ENABLED;
  const app = createApp({ core: {} }); const base = await listen(app);
  const r = await fetch(`${base}/api/eval/claims`, { method: 'POST', body: '{}' });
  assert.equal(r.status, 404); await app.close();
});

test('hook validates input and returns 202 + status_url; unknown status is 404', async () => {
  process.env.EVAL_HOOK_ENABLED = '1'; process.env.HISTORY_FILE = 'data/test_history.json';
  const app = createApp({ core: {}, concurrency: 0 }); const base = await listen(app); // concurrency 0: jobs stay queued
  assert.equal((await fetch(`${base}/api/eval/claims`, { method: 'POST', body: 'nope' })).status, 400);
  assert.equal((await fetch(`${base}/api/eval/claims`, { method: 'POST', body: JSON.stringify({ claim_id: 'X' }) })).status, 400);
  const r = await fetch(`${base}/api/eval/claims`, { method: 'POST', body: JSON.stringify({ claim_id: 'X1', policy_number: 'P', files: ['http://x/a.pdf'], network: true }) });
  assert.equal(r.status, 202); const { status_url } = await r.json(); assert.match(status_url, /\/api\/eval\/claims\/[\w-]+$/);
  const s = await (await fetch(status_url)).json(); assert.equal(s.status, 'queued'); assert.equal(s.result, undefined);
  assert.equal((await fetch(`${base}/api/eval/claims/nope`)).status, 404);
  await app.close();
});
