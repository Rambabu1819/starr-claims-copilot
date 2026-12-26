// Append-only audit trail (G2). Each line carries the hash of the previous line, so edits or
// deletions in the middle of the file are detectable with verifyAudit().
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class AuditLog {
  constructor(file = process.env.AUDIT_FILE ?? 'data/audit.jsonl') { this.file = file; this.prev = this.#lastHash(); }
  #lastHash() {
    try { const lines = fs.readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean); return lines.length ? JSON.parse(lines.at(-1)).hash : 'GENESIS'; } catch { return 'GENESIS'; }
  }
  append(event) {
    const rec = { ts: new Date().toISOString(), ...event, prev: this.prev };
    rec.hash = crypto.createHash('sha256').update(JSON.stringify(rec)).digest('hex');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(rec) + '\n'); this.prev = rec.hash; return rec;
  }
  read(filter = () => true) {
    try { return fs.readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter(filter); } catch { return []; }
  }
}
export function verifyAudit(file) {
  let prev = 'GENESIS', n = 0;
  for (const line of fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)) {
    const { hash, ...rest } = JSON.parse(line);
    if (rest.prev !== prev || crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex') !== hash) return { ok: false, brokenAtLine: n + 1 };
    prev = hash; n++;
  }
  return { ok: true, lines: n };
}
