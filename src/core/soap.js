// Minimal SOAP 1.1 client for Starr Health Core v1 (session handling, retries).
const NS = 'http://starrhealth.example/core/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const tag = (xml, name) => (xml.match(new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`)) ?? [])[1];

export class CoreError extends Error { constructor(code, msg) { super(`${code}: ${msg}`); this.code = code; } }

export class CoreClient {
  constructor({ url = process.env.CORE_URL ?? 'https://d1zpa9eaxy19y4.cloudfront.net/core', username = process.env.CORE_USER ?? 'sandbox', password = process.env.CORE_PASSWORD ?? 'starr-sandbox', maxRetries = 4, timeoutMs = 20000 } = {}) {
    // The core only answers on /core; accept the bare host too ("https://host" or "https://host/").
    try { const u = new URL(url); if (u.pathname === '/' || u.pathname === '') { u.pathname = '/core'; url = u.toString(); } } catch { /* leave as given */ }
    Object.assign(this, { url, username, password, maxRetries, timeoutMs, token: null, loggedAt: 0, calls: 0 });
  }
  async raw(op, bodyXml) {
    const env = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:c="${NS}"><soap:Body><c:${op}>${bodyXml}</c:${op}></soap:Body></soap:Envelope>`;
    const res = await fetch(this.url, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${NS}/${op}"` }, body: env, signal: AbortSignal.timeout(this.timeoutMs) });
    const xml = await res.text();
    if (xml.includes(':Fault>') || xml.includes('<Fault>')) throw new CoreError(tag(xml, 'ErrorCode') ?? 'UNKNOWN', tag(xml, 'faultstring') ?? xml.slice(0, 200));
    if (!res.ok) throw new CoreError(`HTTP_${res.status}`, xml.slice(0, 200));
    return xml;
  }
  async login() {
    const xml = await this.raw('Login', `<c:Username>${esc(this.username)}</c:Username><c:Password>${esc(this.password)}</c:Password>`);
    this.token = tag(xml, 'SessionToken'); this.loggedAt = Date.now(); this.calls = 0; return this.token;
  }
  // Authenticated call with re-login on SESSION_EXPIRED and backoff on SYSTEM_BUSY / network errors.
  async call(op, buildBody) {
    let attempt = 0, relogged = false;
    for (;;) {
      try {
        // proactively refresh near the 5 minute / 25 call limits
        if (!this.token || Date.now() - this.loggedAt > 240000 || this.calls >= 22) await this.login();
        this.calls++;
        return await this.raw(op, buildBody(this.token));
      } catch (e) {
        if (e.code === 'SESSION_EXPIRED' && !relogged) { this.token = null; relogged = true; continue; }
        const transient = e.code === 'SYSTEM_BUSY' || e.name === 'TimeoutError' || e.name === 'TypeError' || /^HTTP_5/.test(e.code ?? '');
        if (transient && attempt < this.maxRetries) { await sleep(500 * 2 ** attempt++); continue; }
        throw e;
      }
    }
  }
  async getPolicy(policyNumber) {
    const xml = await this.call('GetPolicy', (t) => `<c:SessionToken>${t}</c:SessionToken><c:PolicyNumber>${esc(policyNumber)}</c:PolicyNumber>`);
    return {
      policyNumber: tag(xml, 'PolicyNumber'), plan: tag(xml, 'Plan'), memberName: tag(xml, 'MemberName'), age: Number(tag(xml, 'Age')),
      gender: tag(xml, 'Gender'), dateOfBirth: tag(xml, 'DateOfBirth'), sumInsured: Number(tag(xml, 'SumInsured')), firstPolicyStartDate: tag(xml, 'FirstPolicyStartDate'),
    };
  }
  // RequestId is mandatory: without it every call creates a NEW submission at the core. The core also
  // returns the FIRST result for a repeated RequestId even if the payload differs, so callers must
  // change the RequestId whenever the decision changes (see outbox.js).
  async submitDecision({ claimId, decision, payableAmount, remarks = '', requestId }) {
    if (!requestId) throw new CoreError('INVALID_REQUEST', 'RequestId is required by this client (idempotency)');
    const xml = await this.call('SubmitClaimDecision', (t) => `<c:SessionToken>${t}</c:SessionToken><c:ClaimId>${esc(claimId)}</c:ClaimId><c:Decision>${esc(decision)}</c:Decision><c:PayableAmount>${esc(payableAmount)}</c:PayableAmount><c:Remarks>${esc(String(remarks).slice(0, 500))}</c:Remarks><c:RequestId>${esc(requestId)}</c:RequestId>`);
    return { referenceNumber: tag(xml, 'ReferenceNumber') || null, status: tag(xml, 'Status') || null };
  }
  // Unknown claims are not a fault: the core answers PENDING with empty fields.
  async getClaimStatus(claimId) {
    const xml = await this.call('GetClaimStatus', (t) => `<c:SessionToken>${t}</c:SessionToken><c:ClaimId>${esc(claimId)}</c:ClaimId>`);
    const amt = tag(xml, 'PayableAmount');
    return { status: tag(xml, 'Status') || null, referenceNumber: tag(xml, 'ReferenceNumber') || null, payableAmount: amt ? Number(amt) : null };
  }
}
