// Advisory clause interpretation by a language model (brief M3: "rules plus LLM clause reasoning with citations").
//
// What it is allowed to do: explain, in plain words, why each cited clause applied to this claim, and quote the policy text.
// What it is NOT allowed to do: compute, change or even see the decision's money logic. Amounts, decisions and
// flags come from the rules engine only; this output is shown to the officer as an explanation and nothing reads it back.
//
// Data residency (hard rule): it does nothing unless ALL of these are set:
//   LLM_ENDPOINT        full URL of an India-region, zero-retention model endpoint approved by Starr
//   LLM_ALLOWED_HOSTS   comma list of hostnames the endpoint must belong to (stops a mistyped or redirected URL)
//   LLM_REGION_ACK=in   explicit statement by the operator that the endpoint processes data in India with no retention
//   LLM_API_KEY, LLM_MODEL
// Only de-identified facts are sent: plan, rules version, claim type, decision, line descriptions/amounts/reasons and
// the policy clause wording. No patient or hospital name, no dates, no ids, no document text.

const TIMEOUT_MS = () => Number(process.env.LLM_TIMEOUT_MS ?? 15000);

export function llmConfig(env = process.env) {
  const { LLM_ENDPOINT: endpoint, LLM_API_KEY: key, LLM_MODEL: model } = env;
  if (!endpoint || !key || !model) return { enabled: false, why: 'not_configured' };
  if (env.LLM_REGION_ACK !== 'in') return { enabled: false, why: 'region_not_acknowledged' };
  let host;
  try { const u = new URL(endpoint); if (u.protocol !== 'https:') return { enabled: false, why: 'endpoint_not_https' }; host = u.hostname; } catch { return { enabled: false, why: 'bad_endpoint' }; }
  const allowed = (env.LLM_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(host.toLowerCase())) return { enabled: false, why: 'host_not_allowed' };
  return { enabled: true, endpoint, key, model, format: env.LLM_FORMAT === 'openai' ? 'openai' : 'anthropic' };
}

// De-identified facts only. Exported so a test can prove no identifying field is ever included.
export function buildFacts({ plan, rulesVersion, claimType, decision, payableAmount, lines = [], clauseTexts = [] }) {
  return {
    plan, rules_version: rulesVersion, claim_type: claimType, decision, payable_amount: payableAmount,
    lines: lines.map((l) => ({ description: l.description, billed: l.billed ?? l.amount, payable: l.payable, reason: l.reason, clause: l.clause ?? null })),
    clauses: clauseTexts.filter((c) => c.text).map((c) => ({ clause: c.clause, text: c.text })),
  };
}

const SYSTEM = 'You explain insurance claim decisions to a claims officer. The decision and every amount were already computed by a rules engine; do not recompute, question or change them. '
  + 'For each clause in "clauses" that is relevant, write one or two plain sentences saying how it applied to this claim, using only the facts given, and quote the exact words of the clause text that support it. '
  + 'Reply with JSON only: {"interpretations":[{"clause":"<id>","interpretation":"...","quote":"<exact words copied from that clause text>"}]}. Never invent clauses or facts.';

function parseJson(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// Keep only interpretations that cite a clause we actually cited and quote it verbatim. Everything else is dropped.
export function validate(raw, clauseTexts) {
  const byId = new Map(clauseTexts.filter((c) => c.text).map((c) => [c.clause, c.text]));
  const kept = []; let dropped = 0;
  for (const it of raw?.interpretations ?? []) {
    const text = byId.get(it?.clause);
    const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
    const ok = text && typeof it.interpretation === 'string' && it.interpretation.trim().length >= 10 && typeof it.quote === 'string'
      && it.quote.trim().length >= 8 && norm(text).includes(norm(it.quote));
    if (ok) kept.push({ clause: it.clause, interpretation: it.interpretation.trim().slice(0, 600), quote: it.quote.trim() }); else dropped++;
  }
  return { kept, dropped };
}

// Returns null when disabled or on any failure: the claim then proceeds exactly as it would without this feature.
export async function reasonAboutClauses(ctx, { fetchFn = fetch, env = process.env, audit } = {}) {
  const cfg = llmConfig(env);
  if (!cfg.enabled) return null;
  const facts = buildFacts(ctx);
  if (!facts.clauses.length) return null;
  const started = Date.now();
  try {
    const user = JSON.stringify(facts);
    const body = cfg.format === 'openai'
      ? { model: cfg.model, temperature: 0, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] }
      : { model: cfg.model, max_tokens: 1200, temperature: 0, system: SYSTEM, messages: [{ role: 'user', content: user }] };
    const headers = cfg.format === 'openai'
      ? { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` }
      : { 'content-type': 'application/json', 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' };
    const res = await fetchFn(cfg.endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS()), redirect: 'error' });
    if (!res.ok) throw new Error(`llm_http_${res.status}`);
    const j = await res.json();
    const text = cfg.format === 'openai' ? j.choices?.[0]?.message?.content : j.content?.map((b) => b.text ?? '').join('');
    const parsed = parseJson(text);
    if (!parsed) throw new Error('llm_unparseable');
    const { kept, dropped } = validate(parsed, ctx.clauseTexts);
    audit?.append?.({ event: 'llm_clause_reasoning', model: cfg.model, clauses: facts.clauses.map((c) => c.clause), accepted: kept.length, dropped, ms: Date.now() - started });
    return { model: cfg.model, interpretations: kept, dropped, advisory: true };
  } catch (e) {
    audit?.append?.({ event: 'llm_clause_reasoning_failed', model: cfg.model, error: String(e.message).slice(0, 120), ms: Date.now() - started });
    return null;
  }
}
