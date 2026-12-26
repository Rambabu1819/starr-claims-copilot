// Consistent backup of everything under the data directory that matters:
// the SQLite database (online-safe VACUUM INTO), the audit log, the decision outbox and the duplicate-bill history.
// Page images are copied too (they are the officer's source documents).
// Run inside the container:  docker compose exec copilot node scripts/backup.mjs
// Old backups are pruned by name (backup-YYYYMMDD-HHMMSS) only; nothing else in the folder is ever deleted.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dataDir = process.env.DATA_DIR_RUNTIME ?? 'data';
const dbFile = process.env.DB_FILE ?? path.join(dataDir, 'claims.db');
const outRoot = process.argv[2] ?? path.join(dataDir, 'backups');
const keep = Number(process.env.BACKUP_KEEP ?? 14);

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const dest = path.join(outRoot, `backup-${stamp}`);
fs.mkdirSync(dest, { recursive: true });

if (fs.existsSync(dbFile)) {
  const db = new DatabaseSync(dbFile);
  db.prepare('VACUUM INTO ?').run(path.join(dest, 'claims.db'));
  db.close();
}
for (const f of [process.env.AUDIT_FILE ?? path.join(dataDir, 'audit.jsonl'), process.env.OUTBOX_FILE ?? path.join(dataDir, 'outbox.json'), process.env.HISTORY_FILE ?? path.join(dataDir, 'history.json')]) {
  if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dest, path.basename(f)));
}
const pages = path.join(dataDir, 'pages');
if (fs.existsSync(pages)) fs.cpSync(pages, path.join(dest, 'pages'), { recursive: true });

const old = fs.readdirSync(outRoot).filter((n) => /^backup-\d{8}-\d{6}$/.test(n)).sort();
for (const n of old.slice(0, Math.max(0, old.length - keep))) fs.rmSync(path.join(outRoot, n), { recursive: true });
console.log('backup written:', dest, `(keeping ${keep})`);
