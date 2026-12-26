import test from 'node:test';
import assert from 'node:assert/strict';
import { adjudicate } from '../src/rules/engine.js';
import { rulesVersionFor } from '../src/rules/versions.js';

const mk = ({ policy, ...o } = {}) => ({
  policy: { plan: 'Smart', age: 40, sumInsured: 1000000, firstPolicyStartDate: '2020-01-01', ...policy },
  admissionDate: '2026-11-21', dischargeDate: '2026-11-23', diagnosis: 'Pneumonia', network: true,
  lines: [{ description: 'Pharmacy', amount: 50000 }], ...o,
});

test('version cut-off by admission date', () => {
  assert.equal(rulesVersionFor('2026-12-31').id, '2026');
  assert.equal(rulesVersionFor('2027-01-01').id, '2027');
  assert.equal(rulesVersionFor('2027-01-02').id, '2027');
  assert.equal(rulesVersionFor('garbage'), null);
});

test('gold CLM003: proportional room-rent deduction (Smart)', () => {
  const r = adjudicate(mk({
    dischargeDate: '2026-11-27', diagnosis: 'Dengue fever', room: { type: 'normal', ratePerDay: 18000, days: 6 },
    lines: [['Room rent', 108000], ['Nursing charges', 4800], ['Doctor visit charges', 7200], ['Pharmacy', 11100], ['Diagnostics', 4800], ['Consumables', 1200], ['Admission kit', 1200], ['Cosmetic charges', 400], ['Attendant charges', 600]].map(([description, amount]) => ({ description, amount })),
  }));
  assert.equal(r.payableAmount, 83767); assert.equal(r.decision, 'partial');
  assert.equal(r.lines.reduce((s, l) => s + l.payable, 0), 83767);
});

test('gold CLM013: cataract sub-limit then 20% co-pay (Senior)', () => {
  const r = adjudicate(mk({ policy: { plan: 'Senior', age: 70 }, diagnosis: 'Cataract', dischargeDate: '2026-11-16', admissionDate: '2026-11-15', lines: [{ description: 'Surgeon fees', amount: 84000 }, { description: 'Admission kit', amount: 500 }] }));
  assert.equal(r.payableAmount, 24000);
});

test('Smart co-pay only at 61+', () => {
  assert.equal(adjudicate(mk({ policy: { age: 60 } })).payableAmount, 50000);
  assert.equal(adjudicate(mk({ policy: { age: 61 } })).payableAmount, 45000);
});

test('waiting period: initial 30 days and cataract 24 months', () => {
  assert.equal(adjudicate(mk({ policy: { firstPolicyStartDate: '2026-11-10' } })).decision, 'reject');
  const c = adjudicate(mk({ diagnosis: 'Cataract', policy: { firstPolicyStartDate: '2025-01-01' } }));
  assert.equal(c.decision, 'reject'); assert.match(c.reason, /3\.2/);
});

test('total mismatch and reversed dates force query but still compute amount', () => {
  const r = adjudicate(mk({ declaredTotal: 99999 }));
  assert.equal(r.decision, 'query'); assert.equal(r.payableAmount, 50000); assert.ok(r.flags.includes('total_mismatch'));
  assert.ok(adjudicate(mk({ dischargeDate: '2026-11-01' })).flags.includes('impossible_dates'));
});

// ---- M7 ----
test('M7 cut-off: non-network co-pay NOT applied to 31 Dec 2026 admission', () => {
  const r = adjudicate(mk({ admissionDate: '2026-12-31', dischargeDate: '2027-01-02', network: false }));
  assert.equal(r.rulesVersion, '2026'); assert.equal(r.payableAmount, 50000); assert.equal(r.claimType, 'inpatient');
});
test('M7 cut-off: non-network 15% applies from 1 Jan 2027', () => {
  const r = adjudicate(mk({ admissionDate: '2027-01-01', dischargeDate: '2027-01-03', network: false }));
  assert.equal(r.rulesVersion, '2027'); assert.equal(r.payableAmount, 42500);
});
test('M7 brief example: Senior + non-network, 20+15 capped at 30 => 35,000 of 50,000', () => {
  const r = adjudicate(mk({ admissionDate: '2027-02-01', dischargeDate: '2027-02-03', network: false, policy: { plan: 'Senior', age: 70 } }));
  assert.equal(r.payableAmount, 35000); assert.match(r.reason, /capped at 30%/);
});
test('M7 non-network uncapped combos: Smart 61+ => 25%, Smart <61 => 15%, Family => 15%', () => {
  const run = (p) => adjudicate(mk({ admissionDate: '2027-02-01', dischargeDate: '2027-02-03', network: false, policy: p })).payableAmount;
  assert.equal(run({ plan: 'Smart', age: 65 }), 37500);
  assert.equal(run({ plan: 'Smart', age: 40 }), 42500);
  assert.equal(run({ plan: 'Family', age: 40 }), 42500);
});
test('M7 network true / null', () => {
  const run = (n) => adjudicate(mk({ admissionDate: '2027-02-01', dischargeDate: '2027-02-03', network: n }));
  assert.equal(run(true).payableAmount, 50000);
  const u = run(null); assert.equal(u.decision, 'query'); assert.ok(u.flags.includes('network_unknown')); assert.equal(u.payableAmount, 50000);
});
test('M7 day-care detection: same date, text "day care"/"day-care"; otherwise inpatient', () => {
  const base = { admissionDate: '2027-03-05' };
  assert.equal(adjudicate(mk({ ...base, dischargeDate: '2027-03-05' })).claimType, 'daycare');
  assert.equal(adjudicate(mk({ ...base, dischargeDate: '2027-03-06', dischargeText: 'Done as Day Care procedure' })).claimType, 'daycare');
  assert.equal(adjudicate(mk({ ...base, dischargeDate: '2027-03-06', dischargeText: 'day-care dialysis' })).claimType, 'daycare');
  assert.equal(adjudicate(mk({ ...base, dischargeDate: '2027-03-07' })).claimType, 'inpatient');
});
test('M7 pre-2027 same-day claim stays inpatient and room cap still applies', () => {
  const r = adjudicate(mk({ admissionDate: '2026-12-31', dischargeDate: '2026-12-31', room: { type: 'normal', ratePerDay: 20000, days: 1 }, lines: [{ description: 'Room rent', amount: 20000 }] }));
  assert.equal(r.claimType, 'inpatient'); assert.equal(r.payableAmount, 10000);
});
test('M7 day-care: no room cap; non-payables, cataract sub-limit and co-pay still apply', () => {
  const r = adjudicate(mk({
    admissionDate: '2027-03-05', dischargeDate: '2027-03-05', diagnosis: 'Cataract', network: true, policy: { plan: 'Senior', age: 70, firstPolicyStartDate: '2020-01-01' },
    room: { type: 'normal', ratePerDay: 20000, days: 1 },
    lines: [{ description: 'Room rent', amount: 20000 }, { description: 'Surgeon fees', amount: 40000 }, { description: 'Admission kit', amount: 1000 }],
  }));
  assert.equal(r.claimType, 'daycare');
  assert.match(r.reason, /Claim type: day-care/);
  assert.doesNotMatch(r.reason, /4\.1/);
  assert.equal(r.payableAmount, 24000); // 59,000 -> sub-limit 30,000 -> 20% co-pay
});
test('M7 both together: day-care + non-network on Senior', () => {
  const r = adjudicate(mk({ admissionDate: '2027-04-01', dischargeDate: '2027-04-01', network: false, policy: { plan: 'Senior', age: 70 }, diagnosis: 'Dialysis', lines: [{ description: 'Procedure charges', amount: 20000 }, { description: 'Room rent', amount: 8000 }] }));
  assert.equal(r.claimType, 'daycare'); assert.equal(r.payableAmount, 19600); // 28,000 * 70%
});
test('M7 day-care text but multi-day dates is a conflict -> query', () => {
  const r = adjudicate(mk({ admissionDate: '2027-03-05', dischargeDate: '2027-03-09', dischargeText: 'day care' }));
  assert.equal(r.decision, 'query'); assert.ok(r.flags.includes('daycare_date_conflict'));
});

test('fraud flags take precedence over a waiting-period reject (officer must review)', () => {
  const r = adjudicate(mk({ policy: { firstPolicyStartDate: '2026-11-10' }, flags: ['name_age_mismatch'] }));
  assert.equal(r.decision, 'query'); assert.equal(r.payableAmount, 0); assert.match(r.reason, /3\.1/);
});
