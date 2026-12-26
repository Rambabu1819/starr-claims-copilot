// Template-tolerant parsers for each page type. Return null for fields not found.
const fixDigits = (s) => s.replace(/[Oo]/g, '0').replace(/[lI|]/g, '1');
export function findDate(s) {
  if (!s) return null;
  const m = fixDigits(s).match(/(\d{4})\s*[-–./]\s*(\d{2})\s*[-–./]\s*(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const money = (s) => Math.round(Number(String(s).replace(/,/g, ''))); // bills are whole rupees; stray paise are OCR specks
const field = (text, label) => {
  const m = text.match(new RegExp(`^.*?${label}\\s*[:;]\\s*(.+)$`, 'im'));
  return m ? m[1].trim() : null;
};
const clean = (s) => (s ? s.replace(/[\s.,;:|_~]+$/g, '').replace(/^[\s.,;:|_~]+/g, '').trim() : null);
const HOSP = /^(.*?\b(?:Hospital|Clinic|Centre|Center|Nursing Home|Institute|Care)\b)/i;
const cleanHosp = (s) => { const t = clean(s); return t ? (t.match(HOSP)?.[1] ?? t) : t; };
const cleanName = (s) => clean(s);
const AMOUNT = /(\d[\d,]*\.\d{2})/;

export function parseBill(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const out = { hospital: cleanHosp(lines[0]), billNo: (field(text, 'Bill\\s*No')?.match(/[A-Za-z0-9]{2,5}\/\d{4}\/\d{3,6}/) ?? [null])[0], billDate: findDate(field(text, 'Bill\\s*Date')), patient: cleanName(field(text, 'Patient')) };
  const as = field(text, 'Age\\s*[/\\[|]\\s*Sex');
  const am = as?.match(/(\d{1,3})\s*[/|]\s*([MFmf])/);
  out.age = am && Number(am[1]) >= 1 ? Number(am[1]) : null; out.sex = am ? am[2].toUpperCase() : null;
  out.policyNo = (field(text, 'Policy\\s*No')?.match(/[A-Z]{3}\d{7}/) ?? [null])[0];
  out.admitted = findDate(field(text, 'Admitted')); out.discharged = findDate(field(text, 'Discharged'));
  const room = field(text, 'Room');
  const rm = room?.match(/^(.*?)@\s*Rs\.?\s*([\d,]+)\s*\/\s*day\s*[x×*]\s*(\d+)/i);
  out.room = rm ? { description: clean(rm[1]), type: /icu|intensive/i.test(rm[1]) ? 'icu' : 'normal', ratePerDay: money(rm[2]), days: Number(rm[3]) } : null;
  const start = lines.findIndex((l) => /Particulars/i.test(l));
  const items = []; let total = null;
  for (const l of lines.slice(start >= 0 ? start + 1 : 0)) {
    const am2 = l.match(AMOUNT); if (!am2) continue;
    const desc = clean(l.slice(0, am2.index).replace(/[^A-Za-z)(/&\- ]+$/g, ''));
    if (/\bTOTAL\b/i.test(l.slice(0, am2.index))) { total = money(am2[1]); continue; }
    if (desc && /[A-Za-z]{3}/.test(desc)) items.push({ description: desc, amount: money(am2[1]) });
  }
  out.lines = items; out.declaredTotal = total;
  out.sumLines = Math.round(items.reduce((s, i) => s + i.amount, 0) * 100) / 100;
  out.reconciles = total != null && Math.abs(out.sumLines - total) < 0.5;
  return out;
}

export function parseDischarge(text) {
  const age = field(text, 'Age')?.match(/\d{1,3}/);
  const dx = clean(field(text, 'Diagnosis'))?.replace(/\s*[({\[][^)}\]]*[)}\]]?\s*$/, '');
  return {
    hospital: cleanHosp(text.split('\n').find((l) => l.trim())), name: cleanName(field(text, 'Name')), age: age && Number(age[0]) >= 1 ? Number(age[0]) : null,
    sex: field(text, 'Sex')?.match(/[MFmf]/)?.[0]?.toUpperCase() ?? null,
    admission: findDate(field(text, 'Date\\s*of\\s*admission')), discharge: findDate(field(text, 'Date\\s*of\\s*discharge')),
    diagnosis: dx, procedure: clean(field(text, 'Procedure')), text,
  };
}
export function parseId(text) {
  return {
    member: clean(field(text, 'Member')), policyNo: (field(text, 'Policy\\s*No')?.match(/[A-Z]{3}\d{7}/) ?? [null])[0],
    plan: clean(field(text, 'Plan')), dob: findDate(field(text, 'DOB')), sumInsured: (field(text, 'Sum\\s*insur\\w*')?.match(/[\d,]{5,}/) ?? [null])[0]?.replace(/,/g, '') * 1 || null,
  };
}
export function parseRx(text) { return { name: clean(field(text, 'Name')), date: findDate(field(text, 'Date')) }; }
export function parseLab(text) { return { name: clean(field(text, 'Patient')?.replace(/Collected.*$/i, '')), collected: findDate(text.match(/Collected\s*[:;]?\s*(\S+)/i)?.[1]) }; }
