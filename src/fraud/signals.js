// Fraud and quality signals (M4). Each returns evidence so the officer can see why.
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// OCR confuses look-alike glyphs (l/i/j/1, o/0, s/5, rn/m); compare after folding them.
const fold = (s) => norm(String(s ?? '').toLowerCase().replace(/0/g, 'o').replace(/[1|]/g, 'i').replace(/5/g, 's')).replace(/[lj]/g, 'i').replace(/rn/g, 'm');
export function sameName(a, b) {
  const x = fold(a), y = fold(b); if (!x || !y) return true; // missing is not a mismatch
  const [long, short] = x.length >= y.length ? [x, y] : [y, x];
  const words = long.split(' ');
  // OCR often appends junk words after a name: accept if some word-prefix of the longer matches the shorter
  for (let k = 1; k <= words.length; k++) {
    const pre = words.slice(0, k).join(' ');
    const tol = Math.max(1, Math.floor(short.length * 0.17));
    if (lev(pre, short) <= tol) return true;
  }
  return false;
}
export function ageAt(dob, onDate) {
  if (!dob || !onDate) return null;
  const [by, bm, bd] = dob.split('-').map(Number), [ay, am, ad] = onDate.split('-').map(Number);
  return ay - by - (am < bm || (am === bm && ad < bd) ? 1 : 0);
}

// Handwritten/photographed documents (prescription, lab) OCR badly: one matching name token is enough.
export function looseSameName(a, b) {
  const x = norm(a).split(' '), y = norm(b).split(' ');
  if (!x[0] || !y[0] || x[0] === '') return true;
  return x.some((t) => t.length > 2 && y.some((u) => lev(t, u) <= 1));
}

export function detectSignals({ claimId, policy, merged, pages, history }) {
  const flags = new Set(); const evidence = [];
  const add = (f, why) => { flags.add(f); evidence.push({ flag: f, why }); };

  // total_mismatch: bill lines vs printed total
  const bill = merged.bill;
  if (bill && bill.declaredTotal != null && !bill.reconciles) add('total_mismatch', `Lines sum to ${bill.sumLines}, bill total says ${bill.declaredTotal}`);

  // impossible_dates
  const adm = merged.admission, dis = merged.discharge;
  if (adm && dis && dis < adm) add('impossible_dates', `Discharge ${dis} is before admission ${adm}`);
  for (const [k, d] of Object.entries({ billAdmitted: bill?.admitted, billDischarged: bill?.discharged })) if (d && bill?.admitted && bill?.discharged && bill.discharged < bill.admitted) { add('impossible_dates', `Bill discharge ${bill.discharged} before admission ${bill.admitted}`); break; }
  if (bill?.billDate && adm && bill.billDate < adm) add('impossible_dates', `Bill dated ${bill.billDate} before admission ${adm}`);
  if (bill?.admitted && merged.dsAdmission && bill.admitted !== merged.dsAdmission) add('impossible_dates', `Admission date differs between bill (${bill.admitted}) and discharge summary (${merged.dsAdmission})`);
  if (bill?.discharged && merged.dsDischarge && bill.discharged !== merged.dsDischarge) add('impossible_dates', `Discharge date differs between bill (${bill.discharged}) and discharge summary (${merged.dsDischarge})`);

  // name_age_mismatch: against the core record and across documents
  const names = pages.map((p) => ({ type: p.type, name: p.data?.patient ?? p.data?.name ?? p.data?.member })).filter((n) => n.name);
  for (const n of names) if (policy?.memberName && !(['prescription', 'lab'].includes(n.type) ? looseSameName : sameName)(n.name, policy.memberName)) add('name_age_mismatch', `${n.type} name "${n.name}" differs from member "${policy.memberName}"`);
  const ages = pages.map((p) => ({ type: p.type, age: p.data?.age })).filter((a) => a.age != null);
  const expected = ageAt(policy?.dateOfBirth, adm) ?? policy?.age;
  for (const a of ages) if (expected != null && Math.abs(a.age - expected) > 1) add('name_age_mismatch', `${a.type} age ${a.age} vs expected ${expected} for the insured`);
  const idp = pages.find((p) => p.type === 'id')?.data;
  if (idp?.dob && policy?.dateOfBirth && idp.dob !== policy.dateOfBirth) add('name_age_mismatch', `ID card DOB ${idp.dob} differs from policy DOB ${policy.dateOfBirth}`);

  // duplicate_bill: same bill number, or same hospital+patient+total+date, already used on another claim
  if (bill) {
    const key = `${(bill.billNo ?? '').match(/\d{4}\/\d+$/)?.[0] ?? bill.billNo}|${Math.round(bill.sumLines)}`;
    const alt = `${norm(bill.patient)}|${bill.declaredTotal}|${bill.billDate}`;
    const mine = history?.find((h) => h.claimId === claimId);
    // strictly later than every earlier claim, even when two arrive in the same millisecond
    const lastSeen = (history ?? []).reduce((m, h) => Math.max(m, h.firstSeen ?? 0), 0);
    const firstSeen = mine?.firstSeen ?? Math.max(Date.now(), lastSeen + 1);
    // only the LATER submission is the duplicate; re-processing the same claim never flags itself
    const hit = history?.find((h) => h.claimId !== claimId && h.firstSeen < firstSeen && (h.key === key || h.alt === alt));
    if (hit) add('duplicate_bill', `Bill ${bill.billNo} already submitted on claim ${hit.claimId}`);
    if (mine) Object.assign(mine, { key, alt }); else history?.push({ claimId, key, alt, firstSeen });
  }
  return { flags: [...flags], evidence };
}
