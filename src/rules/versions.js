// Rules versioning. A claim is adjudicated under the rule set in force on its
// ADMISSION date (never the processing date), so claims already in the queue
// keep the rules they were admitted under. Dates are ISO YYYY-MM-DD strings.
export const RULE_VERSIONS = [
  // newest first
  { id: '2027', effectiveFrom: '2027-01-01', daycare: true, nonNetworkCopay: true },
  { id: '2026', effectiveFrom: '0000-01-01', daycare: false, nonNetworkCopay: false },
];

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function rulesVersionFor(admissionDate) {
  if (typeof admissionDate !== 'string' || !ISO_DATE.test(admissionDate)) return null;
  return RULE_VERSIONS.find((v) => admissionDate >= v.effectiveFrom) ?? null;
}
