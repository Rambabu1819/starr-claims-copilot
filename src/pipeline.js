// End-to-end claim processing: pages -> OCR/extract -> core policy -> signals -> rules engine.
import { filesToPages } from './ingest/pages.js';
import { extractPage, recheckIdentity } from './ingest/extract.js';
import { detectSignals, sameName, looseSameName, ageAt } from './fraud/signals.js';
import { adjudicate } from './rules/engine.js';
import { lookupNetwork } from './network.js';
import { normalizePlan } from './rules/policies.js';
import { clauseTexts } from './clauses.js';

const uniq = (a) => [...new Set(a)];
const toNum = (v) => (v == null ? null : Number(v));

export function mergeDocs(pages) {
  const by = (t) => pages.filter((p) => p.type === t && p.data);
  const ds = by('discharge')[0]?.data;
  // distinct bills by bill number (duplicate scans of one bill count once)
  const bills = []; for (const p of by('bill')) if (!bills.some((b) => b.billNo && b.billNo === p.data.billNo)) bills.push(p.data);
  const bill = bills[0] ?? null;
  const id = by('id')[0]?.data ?? null;
  return {
    bill, bills, ds, id,
    admission: ds?.admission ?? bill?.admitted ?? null, discharge: ds?.discharge ?? bill?.discharged ?? null,
    dsAdmission: ds?.admission ?? null, dsDischarge: ds?.discharge ?? null,
  };
}

const FRAUD = ['duplicate_bill', 'impossible_dates', 'total_mismatch', 'name_age_mismatch'];
// Combine the engine outcome with fraud-signal evidence into what the hook / workbench show.
export function composeOutcome(outcome, sigFlags, evidence) {
  const fraudFlags = uniq([...sigFlags, ...(outcome.flags ?? [])]).filter((f) => FRAUD.includes(f));
  const extra = evidence.filter((e) => !outcome.reason.includes(e.why)).map((e) => e.why);
  return { fraudFlags, reason: [outcome.reason, ...extra].filter(Boolean).join('; ') };
}
// Re-run ONLY the rules (no OCR) with a changed network status, e.g. an officer sets it in the workbench.
export function rerunWithNetwork(detail, network) {
  const input = { ...detail.engineInput, network };
  const outcome = adjudicate(input);
  const { fraudFlags, reason } = composeOutcome(outcome, detail.sigFlags ?? [], detail.evidence ?? []);
  return { outcome, fraudFlags, reason, engineInput: input };
}

export async function processClaim(job, deps, progress = () => {}) {
  const t = {}; const mark = (k, t0) => { t[k] = Date.now() - t0; };
  let t0 = Date.now();
  progress('pages', 'Splitting files into pages');
  const pages = await filesToPages(job.files); mark('pages_ms', t0);

  t0 = Date.now();
  const extracted = [];
  for (const [i, pg] of pages.entries()) {
    progress('ocr', `Reading page ${i + 1} of ${pages.length}`);
    extracted.push(await extractPage(pg));
  }
  mark('ocr_ms', t0);

  t0 = Date.now(); progress('core', 'Fetching policy from core system');
  let policy = null, coreError = null;
  try { policy = await deps.core.getPolicy(job.policy_number); } catch (e) { coreError = e.code ?? e.message; }
  mark('core_ms', t0);

  t0 = Date.now(); progress('rules', 'Applying rules and fraud checks');
  if (policy) { // verify identity mismatches against alternative OCR reads before flagging
    const adm = mergeDocs(extracted).admission;
    const expected = ageAt(policy.dateOfBirth, adm) ?? policy.age;
    for (let i = 0; i < extracted.length; i++) extracted[i] = await recheckIdentity(pages[i], extracted[i], policy.memberName, expected, ['prescription', 'lab'].includes(extracted[i].type) ? looseSameName : sameName);
  }
  const merged = mergeDocs(extracted);
  const sig = detectSignals({ claimId: job.claim_id, policy, merged, pages: extracted, history: deps.history });
  // Hindi pages are only OCR-read (printed text; handwriting is not reliable). Never guess from them: an officer must check.
  const hindi = extracted.map((x, i) => (x.lang === 'hi' ? i + 1 : 0)).filter(Boolean);
  if (hindi.length) { sig.flags = [...sig.flags, 'language_review']; sig.evidence = [...sig.evidence, { flag: 'language_review', why: `Hindi-language page(s) ${hindi.join(', ')} were machine-read only; an officer must check them against the claim` }]; }

  const bill = merged.bill;
  const fields = {
    patient_name: snapName(merged.ds?.name ?? bill?.patient ?? merged.id?.member ?? null, policy?.memberName),
    admission_date: merged.admission, discharge_date: merged.discharge,
    diagnosis: merged.ds?.diagnosis ?? null,
    total_billed: bill ? bill.sumLines : null,
  };

  const hosp = lookupNetwork(bill?.hospital);
  const network = job.network ?? hosp.value; // request flag wins; else the hospital list; else unknown (null)
  const networkSource = job.network != null ? 'request' : hosp.source;
  let outcome, engineInput = null;
  if (!policy || !bill) {
    outcome = { decision: 'query', payableAmount: 0, claimType: 'inpatient', reason: !policy ? `Policy lookup failed (${coreError}); officer review needed` : 'No bill found in the uploaded documents', lines: [], clauses: [], flags: [], rulesVersion: null };
  } else {
    engineInput = {
      policy: { plan: policy.plan, age: policy.age, dateOfBirth: policy.dateOfBirth, sumInsured: policy.sumInsured, firstPolicyStartDate: policy.firstPolicyStartDate },
      admissionDate: merged.admission, dischargeDate: merged.discharge, diagnosis: fields.diagnosis, procedure: merged.ds?.procedure,
      dischargeText: merged.ds?.text, network, declaredTotal: bill.declaredTotal,
      room: bill.room, lines: bill.lines, flags: sig.flags,
    };
    outcome = adjudicate(engineInput);
  }
  mark('rules_ms', t0);

  const { fraudFlags, reason } = composeOutcome(outcome, sig.flags, sig.evidence);

  // Which page each extracted field was read from (workbench links every field to its source page).
  const firstIdx = (type) => extracted.findIndex((x) => x.type === type && x.data);
  const di = firstIdx('discharge'), bi = firstIdx('bill'), ii = firstIdx('id');
  const lab = (i) => (i < 0 ? null : { page: i, file: extracted[i].file, type: extracted[i].type });
  const sources = {
    patient_name: lab(di >= 0 ? di : bi), admission_date: lab(merged.ds?.admission ? di : bi), discharge_date: lab(merged.ds?.discharge ? di : bi),
    diagnosis: lab(di), total_billed: lab(bi), bill_lines: lab(bi), room: lab(bi), member_id: lab(ii),
  };

  return {
    // contract returned by the test hook (see server.js)
    hook: {
      decision: outcome.decision, payable_amount: outcome.payableAmount, fields, fraud_flags: fraudFlags, claim_type: outcome.claimType,
    },
    pageImages: pages.map((x) => x.image),
    // richer detail for the officer workbench and audit log
    detail: {
      reason, lines: outcome.lines, clauses: outcome.clauses, clauseTexts: clauseTexts(normalizePlan(policy?.plan), outcome.clauses ?? []),
      rulesVersion: outcome.rulesVersion, evidence: sig.evidence, sigFlags: sig.flags, timings: t, sources, engineInput,
      pages: extracted.map(({ text, ...x }, i) => ({ ...x, idx: i, data: x.data ? { ...x.data, text: undefined } : null })),
      // OCR text per page, kept with the claim (same storage and residency as the page images) so the officer chat can answer from it.
      pageText: extracted.map((x, i) => ({ idx: i, file: x.file, page: x.page, type: x.type, lang: x.lang ?? 'en', text: String(x.text ?? '').slice(0, 6000) })),
      policy, network, networkSource, hospital: bill?.hospital ?? null,
    },
  };
}
function snapName(docName, member) { return docName && member && sameName(docName, member) ? member : docName; }
