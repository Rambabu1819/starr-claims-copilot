// Generates synthetic claim documents (bill, discharge summary, member ID) for the M7 eval cases,
// rendered as images so they go through the real OCR pipeline. Expected values are HAND-COMPUTED
// (see comments) and independent of the engine.  usage: node evals/m7/gen_cases.mjs
import fs from 'node:fs'; import path from 'node:path'; import sharp from 'sharp';
import { CoreClient } from '../../src/core/soap.js';

const OUT = 'evals/m7/cases';
const V = 'STH2402405', G = 'STH2400962'; // Smart (Venkat Pillai, 50, SI 10L)  /  Senior (Geeta Saxena, 71)
const L = (description, amount) => ({ description, amount });
const ex = (decision, payable, claim_type) => ({ decision, payable, claim_type });

// before = rules in force until 31 Dec 2026 (M7 switched off); after = M7 rules.
const CASES = [
  { id: 'M7-01', title: 'Day-care only: dialysis, same-date, in-network (Smart)', policy: V, adm: '2027-02-10', dis: '2027-02-10', dx: 'End stage renal disease', proc: 'Haemodialysis (day care)', network: true,
    room: 'Day care ward @ Rs 12,000/day x 1', lines: [L('Room rent', 12000), L('Nursing charges', 1200), L('Doctor visit charges', 1800), L('Pharmacy', 3000), L('Diagnostics', 2000), L('Toiletries', 1500)],
    // after: no room cap; toiletries 1,500 non-payable -> 20,000.  before: room cap 10,000/day, ratio 5/6 on nursing+doctor -> 10,000+1,000+1,500+3,000+2,000 = 17,500
    expect: { before: ex('partial', 17500, 'inpatient'), after: ex('partial', 20000, 'daycare') } },
  { id: 'M7-02', title: 'Day-care by discharge text, crosses midnight (<24h), Senior 20% co-pay', policy: G, adm: '2027-03-04', dis: '2027-03-05', dx: 'Carcinoma of breast', proc: 'Day care chemotherapy', network: true,
    room: null, lines: [L('Chemotherapy charges', 40000), L('Pharmacy', 15000), L('Diagnostics', 5000)],
    // 60,000 x 80% = 48,000 under both rule sets; only the claim type changes
    expect: { before: ex('partial', 48000, 'inpatient'), after: ex('partial', 48000, 'daycare') } },
  { id: 'M7-03', title: 'Non-network only (Smart, under 61): 15% co-pay', policy: V, adm: '2027-02-20', dis: '2027-02-23', dx: 'Pneumonia', proc: 'Medical management', network: false,
    room: 'Single room @ Rs 5,000/day x 3', lines: [L('Room rent', 15000), L('Nursing charges', 3000), L('Doctor visit charges', 3000), L('Pharmacy', 20000), L('Diagnostics', 9000)],
    expect: { before: ex('approve', 50000, 'inpatient'), after: ex('partial', 42500, 'inpatient') } }, // 50,000 x 85%
  { id: 'M7-04', title: 'Brief example: Senior + non-network, 20%+15% capped at 30%', policy: G, adm: '2027-01-05', dis: '2027-01-08', dx: 'Pneumonia', proc: 'Medical management', network: false,
    room: 'Single room @ Rs 5,000/day x 3', lines: [L('Room rent', 15000), L('Nursing charges', 3000), L('Doctor visit charges', 3000), L('Pharmacy', 21000), L('Diagnostics', 8000)],
    expect: { before: ex('partial', 40000, 'inpatient'), after: ex('partial', 35000, 'inpatient') } }, // before 50,000 x 80%; after 50,000 x 70%
  { id: 'M7-05', title: 'Both: day-care cataract + non-network (Senior)', policy: G, adm: '2027-02-17', dis: '2027-02-17', dx: 'Cataract', proc: 'Phacoemulsification with IOL (day care)', network: false,
    room: 'Day care ward @ Rs 8,000/day x 1', lines: [L('Room rent', 8000), L('Surgeon fees', 45000), L('Implants', 25000), L('Pharmacy', 4000), L('Admission kit', 1000)],
    // after: kit out -> 81,000; cataract sub-limit 30,000; co-pay 20+15=35 capped 30 -> 21,000.
    // before: room 5,000 (ratio .625), surgeon 28,125, implants 25,000, pharmacy 4,000 = 62,125 -> sub-limit 30,000 -> x80% = 24,000
    expect: { before: ex('partial', 24000, 'inpatient'), after: ex('partial', 21000, 'daycare') } },
  { id: 'M7-06', title: 'Cut-off: admitted 31 Dec 2026, same-day, non-network -> OLD rules', policy: V, adm: '2026-12-31', dis: '2026-12-31', dx: 'Gastritis', proc: 'Upper GI endoscopy', network: false,
    room: null, lines: [L('Endoscopy charges', 20000), L('Pharmacy', 5000)],
    expect: { before: ex('approve', 25000, 'inpatient'), after: ex('approve', 25000, 'inpatient') } },
  { id: 'M7-07', title: 'Cut-off: admitted 1 Jan 2027, same-day, non-network -> NEW rules', policy: V, adm: '2027-01-01', dis: '2027-01-01', dx: 'Gastritis', proc: 'Upper GI endoscopy', network: false,
    room: null, lines: [L('Endoscopy charges', 20000), L('Pharmacy', 5000)],
    expect: { before: ex('approve', 25000, 'inpatient'), after: ex('partial', 21250, 'daycare') } }, // 25,000 x 85%
  { id: 'M7-08', title: 'Network status unknown (workbench case): no co-pay applied, sent to officer', policy: V, adm: '2027-03-10', dis: '2027-03-13', dx: 'Pneumonia', proc: 'Medical management', network: undefined,
    room: 'Single room @ Rs 5,000/day x 3', lines: [L('Room rent', 15000), L('Nursing charges', 3000), L('Doctor visit charges', 3000), L('Pharmacy', 20000), L('Diagnostics', 9000)],
    expect: { before: ex('approve', 50000, 'inpatient'), after: ex('query', 50000, 'inpatient') } },
];

const esc = (s) => String(s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const fmt = (n) => n.toLocaleString('en-US') + '.00';
const svg = (body, h = 1754) => `<svg xmlns="http://www.w3.org/2000/svg" width="1240" height="${h}"><rect width="100%" height="100%" fill="white"/><g font-family="DejaVu Sans, Verdana, Arial, sans-serif" fill="#111">${body}</g></svg>`;
const t = (x, y, s, o = {}) => `<text x="${x}" y="${y}" font-size="${o.size ?? 30}" ${o.bold ? 'font-weight="bold"' : ''} ${o.end ? 'text-anchor="end"' : ''} ${o.mono ? 'font-family="DejaVu Sans Mono, Courier New, monospace"' : ''}>${esc(s)}</text>`;
const kv = (rows, y0) => rows.map(([k, v], i) => t(60, y0 + i * 40, k + ':', { bold: true }) + t(330, y0 + i * 40, v)).join('');

function bill(c, p, no) {
  const total = c.lines.reduce((s, l) => s + l.amount, 0);
  const rows = [['Bill No', `STR/2027/${no}`], ['Bill Date', c.dis], ['Patient', p.memberName], ['Age / Sex', `${p.age} / ${p.gender}`], ['Policy No', p.policyNumber], ['Admitted', c.adm], ['Discharged', c.dis]];
  if (c.room) rows.push(['Room', c.room]);
  const y1 = 250 + rows.length * 40 + 40;
  let body = t(60, 90, 'Apollo Lite Clinic', { size: 46, bold: true }) + t(60, 135, 'Chennai  |  GSTIN 27AAACS8112Q1Z5', { size: 24 }) + t(60, 200, 'FINAL BILL / INVOICE', { size: 36, bold: true }) + kv(rows, 250);
  body += `<line x1="60" x2="1180" y1="${y1 - 25}" y2="${y1 - 25}" stroke="#000" stroke-width="2"/>` + t(60, y1 + 10, 'Particulars', { bold: true }) + t(1100, y1 + 10, 'Amount (Rs)', { bold: true, end: true });
  c.lines.forEach((l, i) => { body += t(60, y1 + 55 + i * 38, l.description) + t(1100, y1 + 55 + i * 38, fmt(l.amount), { end: true, mono: true }); });
  const yt = y1 + 55 + c.lines.length * 38 + 25;
  body += `<line x1="60" x2="1180" y1="${yt - 30}" y2="${yt - 30}" stroke="#000" stroke-width="2"/>` + t(60, yt + 10, 'TOTAL', { bold: true }) + t(1100, yt + 10, fmt(total), { end: true, mono: true }) + t(60, yt + 90, 'Authorised signatory', { size: 24 });
  return svg(body);
}
function discharge(c, p, no) {
  const rows = [['Name', p.memberName], ['Age', `${p.age} years`], ['Sex', p.gender], ['IP No', `IP${no}`], ['Date of admission', c.adm], ['Date of discharge', c.dis], ['Diagnosis', c.dx], ['Procedure', c.proc], ['Treating doctor', 'Dr. P. Sinha']];
  const body = t(60, 90, 'Apollo Lite Clinic', { size: 46, bold: true }) + t(60, 170, 'DISCHARGE SUMMARY', { size: 36, bold: true }) + kv(rows, 230)
    + t(60, 640, 'Course in hospital:', { bold: true }) + t(60, 690, `Patient presented with ${c.dx.toLowerCase()}. ${c.proc}.`, { size: 28 }) + t(60, 730, 'Recovery uneventful. Discharged in stable condition.', { size: 28 });
  return svg(body);
}
function idcard(p, plan, no) {
  const rows = [['Member', p.memberName], ['Policy No', p.policyNumber], ['Plan', plan], ['DOB', p.dateOfBirth], ['Sum insured', `Rs ${p.sumInsured.toLocaleString('en-US')}`]];
  return svg(t(60, 90, 'STARR HEALTH INSURANCE', { size: 40, bold: true }) + kv(rows, 170), 420);
}
const planName = { SMART: 'Starr Smart Health', SENIOR: 'Starr Senior Care', FAMILY: 'Starr Family Floater' };

const core = new CoreClient(); const pols = {};
fs.rmSync(OUT, { recursive: true, force: true });
const manifest = [];
for (const [i, c] of CASES.entries()) {
  pols[c.policy] ??= await core.getPolicy(c.policy); const p = pols[c.policy];
  const no = String(10100 + i * 7); const dir = path.join(OUT, c.id); fs.mkdirSync(dir, { recursive: true });
  const docs = { 'scan_03.jpg': bill(c, p, no), [`IMG_${4000 + i}.jpg`]: discharge(c, p, no), [`IMG_${5000 + i}.jpg`]: idcard(p, planName[p.plan], no) };
  for (const [name, s] of Object.entries(docs)) await sharp(Buffer.from(s)).rotate(i % 2 ? 0.6 : -0.5, { background: '#fff' }).jpeg({ quality: 80 }).toFile(path.join(dir, name));
  manifest.push({ id: c.id, title: c.title, policy_number: c.policy, network: c.network, files: Object.keys(docs).map((f) => `${c.id}/${f}`), expect: c.expect });
}
fs.writeFileSync('evals/m7/cases.json', JSON.stringify(manifest, null, 1));
console.log(`generated ${manifest.length} cases in ${OUT}`);
