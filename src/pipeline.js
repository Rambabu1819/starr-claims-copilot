// End-to-end claim processing: pages -> OCR/extract -> core policy -> signals -> rules engine.
import { filesToPages } from './ingest/pages.js';
import { extractPage, recheckIdentity } from './ingest/extract.js';
import { detectSignals, sameName, looseSameName, ageAt } from './fraud/signals.js';
import { adjudicate } from './rules/engine.js';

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

  const bill = merged.bill;
  const fields = {
    patient_name: snapName(merged.ds?.name ?? bill?.patient ?? merged.id?.member ?? null, policy?.memberName),
    admission_date: merged.admission, discharge_date: merged.discharge,
    diagnosis: merged.ds?.diagnosis ?? null,
    total_billed: bill ? bill.sumLines : null,
  };

  let outcome;
  if (!policy || !bill) {
    outcome = { decision: 'query', payableAmount: 0, claimType: 'inpatient', reason: !policy ? `Policy lookup failed (${coreError}); officer review needed` : 'No bill found in the uploaded documents', lines: [], clauses: [], flags: [], rulesVersion: null };
  } else {
    outcome = adjudicate({
      policy: { plan: policy.plan, age: policy.age, dateOfBirth: policy.dateOfBirth, sumInsured: policy.sumInsured, firstPolicyStartDate: policy.firstPolicyStartDate },
      admissionDate: merged.admission, dischargeDate: merged.discharge, diagnosis: fields.diagnosis, procedure: merged.ds?.procedure,
      dischargeText: merged.ds?.text, network: job.network ?? null, declaredTotal: bill.declaredTotal,
      room: bill.room, lines: bill.lines, flags: sig.flags,
    });
  }
  mark('rules_ms', t0);

  const fraudFlags = uniq([...sig.flags, ...(outcome.flags ?? [])]).filter((f) => ['duplicate_bill', 'impossible_dates', 'total_mismatch', 'name_age_mismatch'].includes(f));
  const extra = sig.evidence.filter((e) => !outcome.reason.includes(e.why)).map((e) => e.why);
  const reason = [outcome.reason, ...extra].filter(Boolean).join('; ');

  return {
    // contract returned by the test hook (see server.js)
    hook: {
      decision: outcome.decision, payable_amount: outcome.payableAmount, fields, fraud_flags: fraudFlags, claim_type: outcome.claimType,
    },
    // richer detail for the officer workbench and audit log
    detail: {
      reason, lines: outcome.lines, clauses: outcome.clauses, rulesVersion: outcome.rulesVersion, evidence: sig.evidence, timings: t,
      pages: extracted.map(({ text, ...p }) => ({ ...p, data: p.data ? { ...p.data, text: undefined } : null })),
      policy, network: job.network ?? null,
    },
  };
}
function snapName(docName, member) { return docName && member && sameName(docName, member) ? member : docName; }
