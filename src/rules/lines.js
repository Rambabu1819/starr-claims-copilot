// Bill line classification. Categories drive clause 4.2 (proportionate deduction)
// and clause 5.1 (non-payables).
const NON_PAYABLE = [
  /admission\s*kit/i, /toiletr/i, /attendant/i, /documentation/i, /\bgloves?\b/i,
  /telephone|\bphone\b/i, /cosmetic/i, /diet.*attendant/i,
];
const PROPORTIONAL = {
  nursing: /nursing/i,
  doctor_visit: /doctor.*visit|visit.*charge|consultation/i,
  surgeon: /surgeon/i,
  anaesthetist: /an(a)?esthe/i,
  ot: /\bOT\b|operation\s*theat/i,
};
const OTHER = {
  room: /room\s*rent|room\s*charge|icu\s*charge|bed\s*charge/i,
  pharmacy: /pharmac|medicine|drug/i,
  implants: /implant|stent|lens/i,
  consumables: /consumable/i,
  diagnostics: /diagnos|lab|radiolog|investigation|x-?ray|scan/i,
};

export function classifyLine(description, explicitCategory) {
  if (explicitCategory) return explicitCategory;
  const d = String(description ?? '');
  if (NON_PAYABLE.some((r) => r.test(d))) return 'non_payable';
  for (const [k, r] of Object.entries(PROPORTIONAL)) if (r.test(d)) return k;
  for (const [k, r] of Object.entries(OTHER)) if (r.test(d)) return k;
  return 'other';
}
export const PROPORTIONAL_CATEGORIES = new Set(Object.keys(PROPORTIONAL));
