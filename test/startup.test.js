import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

// Regression: the server once never started when launched as `node src/server/server.js` on Linux (and so in Docker),
// because the "run directly" check built a Windows-style file URL. Start the real process and ask it for /healthz.
const free = () => new Promise((ok) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });

test('node src/server/server.js starts, serves /healthz, and stops on SIGTERM', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-')); const port = await free();
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR_RUNTIME: dir, DB_FILE: path.join(dir, 'c.db'), AUDIT_FILE: path.join(dir, 'a.jsonl'), OUTBOX_FILE: path.join(dir, 'o.json'), HISTORY_FILE: path.join(dir, 'h.json'), TESSDATA_DIR: path.join(dir, 'tess') };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server/server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((ok) => child.once('exit', (code, sig) => ok({ code, sig })));
  try {
    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) {
      try { ok = (await fetch(`http://127.0.0.1:${port}/healthz`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(ok, `server did not start. Output: ${out}`);
    assert.match(out, /listening on/);
  } finally { child.kill('SIGTERM'); }
  const r = await Promise.race([exited, new Promise((ok) => setTimeout(() => ok('timeout'), 10000))]);
  if (r === 'timeout') { child.kill('SIGKILL'); assert.fail('server did not exit after SIGTERM'); }
});
