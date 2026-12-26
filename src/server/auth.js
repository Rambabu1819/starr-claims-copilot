// Officer identity. OFFICER_TOKENS="asha:tok1,ravi:tok2" -> bearer tokens map to names.
// With no tokens configured the server runs in DEV MODE (actor from X-Officer header) and says so in /api/wb/me.
export function officers() {
  return Object.fromEntries((process.env.OFFICER_TOKENS ?? '').split(',').map((p) => p.trim()).filter(Boolean).map((p) => { const i = p.indexOf(':'); return [p.slice(i + 1), p.slice(0, i)]; }));
}
export function whoami(req) {
  const map = officers();
  // Hosted deployments set REQUIRE_OFFICER_TOKENS=1: with no tokens configured nobody gets in (fail closed, never open dev mode).
  if (!Object.keys(map).length && process.env.REQUIRE_OFFICER_TOKENS === '1') return null;
  if (!Object.keys(map).length) return { name: String(req.headers['x-officer'] ?? 'dev-officer').slice(0, 40), dev: true };
  const t = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || new URL(req.url, 'http://x').searchParams.get('token');
  return map[t] ? { name: map[t], dev: false } : null;
}
