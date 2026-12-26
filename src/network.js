// Hospital -> network status (M7 co-pay). Unknown hospitals return null so an officer decides.
import fs from 'node:fs';
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
export function lookupNetwork(hospital, file = process.env.NETWORK_FILE ?? 'config/network_hospitals.json') {
  let cfg; try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { value: null, source: 'unknown' }; }
  const h = norm(hospital); if (!h) return { value: null, source: 'unknown' };
  if ((cfg.network ?? []).some((n) => norm(n) === h)) return { value: true, source: 'hospital' };
  if ((cfg.nonNetwork ?? []).some((n) => norm(n) === h)) return { value: false, source: 'hospital' };
  return { value: null, source: 'unknown' };
}
