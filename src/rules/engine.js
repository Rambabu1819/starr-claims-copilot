// Deterministic adjudication engine. No LLM involvement in any rupee amount.
// Input (normalised claim):
//  { policy:{plan, age, dateOfBirth?, sumInsured, firstPolicyStartDate},
//    admissionDate, dischargeDate, diagnosis, procedure?, dischargeText?,
//    network: true|false|null, eyes?, declaredTotal?,
//    room?:{type:'normal'|'icu', ratePerDay, days},
//    lines:[{description, amount, category?}], flags?:[string] }
import { rulesVersionFor, ISO_DATE } from './versions.js';
import { PLANS, normalizePlan, roomLimitPerDay } from './policies.js';
import { classifyLine, PROPORTIONAL_CATEGORIES } from './lines.js';

export const CONFIG = {
  // Assumption (from gold set): a claim whose only deduction is non-payables
  // (5.1) is "approve" when the deduction is at most this share of the bill.
  approveTolerancePct: 5,
  totalCopayCapPct: 30,
  nonNetworkCopayPct: 15,
};

const SPECIFIC_WAIT = /cataract|hernia|knee replacement|hysterectomy|kidney stone|lithotripsy|calcul/i;
const ACCIDENT = /fracture|injur|accident|trauma|burn/i;
const DAYCARE_TEXT = /day[\s-]?care/i;

const r2 = (x) => Math.round(x * 100) / 100;
const inr = (n) => 'INR ' + Math.round(n).toLocaleString('en-IN');

function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function addMonths(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400000); }
function ageAt(policy, admissionDate) {
  if (policy.dateOfBirth && ISO_DATE.test(policy.dateOfBirth)) {
    const [by, bm, bd] = policy.dateOfBirth.split('-').map(Number);
    const [ay, am, ad] = admissionDate.split('-').map(Number);
    return ay - by - (am < bm || (am === bm && ad < bd) ? 1 : 0);
  }
  return Number(policy.age);
}

export function detectClaimType(claim, version) {
  if (!version?.daycare) return { type: 'inpatient', conflict: false };
  const text = `${claim.dischargeText ?? ''} ${claim.procedure ?? ''}`;
  const sameDay = claim.admissionDate && claim.admissionDate === claim.dischargeDate;
  const byText = DAYCARE_TEXT.test(text);
  const conflict = byText && !sameDay && claim.dischargeDate && daysBetween(claim.admissionDate, claim.dischargeDate) >= 2;
  return { type: byText || sameDay ? 'daycare' : 'inpatient', conflict: !!conflict };
}

export function adjudicate(claim) {
  const flags = [...(claim.flags ?? [])];
  const reasons = [];
  const clauses = new Set();
  const version = rulesVersionFor(claim.admissionDate);
  const planKey = normalizePlan(claim.policy?.plan);
  const billed = r2((claim.lines ?? []).reduce((s, l) => s + Number(l.amount || 0), 0));

  const base = { rulesVersion: version?.id ?? null, claimType: 'inpatient', totalBilled: billed, lines: [], flags, clauses: [] };
  const finish = (decision, payable, extra = {}) => ({
    ...base, decision, payableAmount: Math.round(payable), reason: reasons.join('; '), clauses: [...clauses].sort(), ...extra,
  });

  if (!version || !planKey) {
    reasons.push(!version ? 'Admission date missing or invalid: cannot select rules version' : 'Plan not recognised');
    return finish('query', 0);
  }
  const plan = PLANS[planKey];
  const { type: claimType, conflict } = detectClaimType(claim, version);
  base.claimType = claimType;
  if (version.daycare && claimType === 'daycare') clauses.add('CR-2027.1');
  if (version.daycare) reasons.push(`Claim type: ${claimType === 'daycare' ? 'day-care' : 'inpatient'} (rules ${version.id})`);
  if (conflict) { flags.push('daycare_date_conflict'); reasons.push('Discharge summary says day care but dates span more than one day'); }

  if (claim.declaredTotal != null && Math.abs(claim.declaredTotal - billed) > 0.5) {
    flags.push('total_mismatch'); reasons.push('Bill total does not match its line items (clause 7.4)'); clauses.add('7.4');
  }
  if (claim.dischargeDate && claim.dischargeDate < claim.admissionDate) {
    flags.push('impossible_dates'); reasons.push('Discharge date before admission date on documents (clause 7.4)'); clauses.add('7.4');
  }

  // Waiting periods (clauses 3.1, 3.2) -> nothing payable.
  const dx = `${claim.diagnosis ?? ''} ${claim.procedure ?? ''}`;
  const start = claim.policy.firstPolicyStartDate;
  if (start && ISO_DATE.test(start)) {
    if (!ACCIDENT.test(dx) && claim.admissionDate < addDays(start, 30)) {
      reasons.push('Initial waiting period of 30 days not served (clause 3.1)'); clauses.add('3.1');
      return flags.length ? finish('query', 0) : finish('reject', 0);
    }
    if (SPECIFIC_WAIT.test(dx) && claim.admissionDate < addMonths(start, 24)) {
      reasons.push('Specific waiting period of 24 months not served (clause 3.2)'); clauses.add('3.2');
      return flags.length ? finish('query', 0) : finish('reject', 0);
    }
  }

  // Per-line payable, start at billed.
  const lines = (claim.lines ?? []).map((l) => ({
    description: l.description, billed: Number(l.amount), category: classifyLine(l.description, l.category),
    payable: Number(l.amount), notes: [],
  }));
  for (const l of lines) if (l.category === 'non_payable') { l.payable = 0; l.notes.push('Non-payable item (clause 5.1)'); clauses.add('5.1'); }
  const nonPayable = r2(lines.filter((l) => l.category === 'non_payable').reduce((s, l) => s + l.billed, 0));
  if (nonPayable > 0) reasons.push(`Non-payable items ${inr(nonPayable)} (clause 5.1)`);

  // Room-rent cap and proportionate deduction (4.1, 4.2): inpatient only.
  if (claimType === 'inpatient' && claim.room && claim.room.ratePerDay > 0) {
    const limit = roomLimitPerDay(planKey, claim.room.type, claim.policy.sumInsured);
    if (claim.room.ratePerDay > limit) {
      const ratio = limit / claim.room.ratePerDay;
      for (const l of lines) {
        if (l.category === 'room') { l.payable = r2(Math.min(l.billed, limit * claim.room.days)); l.notes.push(`Room rent capped at ${inr(limit)}/day (clause 4.1)`); }
        else if (PROPORTIONAL_CATEGORIES.has(l.category)) { l.payable = Math.round(l.payable * ratio); l.notes.push(`Paid at ${(ratio * 100).toFixed(1)}% proportionate to room rent (clause 4.2)`); }
      }
      clauses.add('4.1'); clauses.add('4.2');
      reasons.push(`Room rent ${inr(claim.room.ratePerDay)}/day exceeds limit ${inr(limit)}/day: proportionate deduction (clauses 4.1, 4.2)`);
    }
  } else if (claimType === 'daycare') {
    reasons.push('Room-rent capping not applied to day-care claim');
  }

  let total = r2(lines.reduce((s, l) => s + l.payable, 0));

  // Cataract sub-limit (4.3), after other deductions.
  if (/cataract/i.test(dx)) {
    const cap = plan.cataractPerEye * (claim.eyes ?? 1);
    if (total > cap) { total = cap; clauses.add('4.3'); reasons.push(`Cataract sub-limit ${inr(cap)} (clause 4.3)`); }
  }

  // Co-pay (6.1) then v2027 non-network co-pay; additive, capped.
  const age = ageAt(claim.policy, claim.admissionDate);
  let copay = 0; const parts = [];
  if (plan.ageCopay && age >= plan.ageCopay.fromAge) { copay += plan.ageCopay.pct; parts.push(`${plan.ageCopay.pct}%`); clauses.add('6.1'); }
  let copayNote = copay ? `Co-pay ${copay}% (clause 6.1)` : null;
  if (version.nonNetworkCopay) {
    if (claim.network === false) {
      clauses.add('CR-2027.2'); copay += CONFIG.nonNetworkCopayPct; parts.push(`non-network ${CONFIG.nonNetworkCopayPct}%`);
      if (copay > CONFIG.totalCopayCapPct) {
        copayNote = `Co-pay ${parts.join(' + ')} = ${copay}%, capped at ${CONFIG.totalCopayCapPct}%`;
        copay = CONFIG.totalCopayCapPct;
      } else copayNote = parts.length > 1 ? `Co-pay ${parts.join(' + ')} = ${copay}% (non-network hospital)` : `Co-pay ${copay}% for non-network hospital`;
    } else if (claim.network == null) {
      flags.push('network_unknown'); reasons.push('Network status of hospital unknown: officer must set it');
    }
  }
  if (copayNote) reasons.push(copayNote);
  const after = r2(total * (1 - copay / 100));
  total = after;

  // Sum insured ceiling (1.3).
  if (total > claim.policy.sumInsured) { total = claim.policy.sumInsured; reasons.push('Capped at sum insured (clause 1.3)'); }

  // Spread the final total back onto lines (largest remainder) so lines sum to the payable.
  const pre = lines.reduce((s, l) => s + l.payable, 0);
  const factor = pre > 0 ? total / pre : 0;
  let alloc = lines.map((l) => ({ l, v: l.payable * factor }));
  const target = Math.round(total);
  let floorSum = 0; alloc.forEach((a) => { a.f = Math.floor(a.v); a.rem = a.v - a.f; floorSum += a.f; });
  alloc.sort((a, b) => b.rem - a.rem);
  for (let i = 0; i < target - floorSum && i < alloc.length; i++) alloc[i].f += 1;
  for (const a of alloc) { a.l.finalPayable = a.f; if (factor !== 1 && a.l.payable > 0) a.l.notes.push(`After sub-limit/co-pay: ${inr(a.f)}`); }
  base.lines = lines.map((l) => ({ description: l.description, billed: l.billed, category: l.category, payable: l.finalPayable ?? 0, reason: l.notes.join('; ') || 'Payable as per policy' }));

  if (!reasons.some((r) => !r.startsWith('Claim type'))) reasons.push('Payable as per policy');
  if (flags.length) return finish('query', target);
  if (target <= 0) return finish('reject', 0);
  const onlyNonPayable = after === total && Math.abs(total - (billed - nonPayable)) < 0.5;
  if (target === Math.round(billed) || (onlyNonPayable && nonPayable / billed * 100 <= CONFIG.approveTolerancePct)) return finish('approve', target);
  return finish('partial', target);
}
