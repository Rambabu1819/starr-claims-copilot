// App factory for eval scripts: isolated throwaway storage so eval claims never appear in the real workbench.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createApp } from '../src/server/server.js'; import { Store } from '../src/store.js'; import { AuditLog } from '../src/audit.js';
export function evalApp(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  return createApp({ store: new Store(':memory:'), audit: new AuditLog(path.join(dir, 'audit.jsonl')), dataDir: dir, ...opts });
}
