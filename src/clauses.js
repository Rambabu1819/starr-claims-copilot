// Policy wording text for citations (transcribed from the three policy PDFs) so an officer sees the
// exact clause a deduction relies on. CR-2027.x are the Starr Health policy-year 2027 change request.
const COMMON = {
  '1.3': 'Sum insured is the maximum amount payable in a policy year.',
  '3.1': 'Initial waiting period. Expenses for any illness contracted within 30 days of the first policy start date are not payable. This does not apply to accidents.',
  '3.2': 'Specific waiting period. Treatment of cataract, inguinal hernia, knee replacement, hysterectomy and kidney stones is payable only after 24 months of continuous coverage from the first policy start date.',
  '4.2': 'Proportionate deduction. If the insured stays in a room with rent above the limit in 4.1, room rent is paid up to the limit, and nursing charges, doctor visit charges, surgeon fees, anaesthetist fees and OT charges are paid in the same proportion as the room rent limit bears to the room rent actually charged. Pharmacy, implants, consumables and diagnostics are not reduced.',
  '5.1': 'Non-payable items. The following are not payable: admission kit, toiletries, attendant charges, documentation charges, gloves, diet charges for attendant, telephone charges, cosmetic charges.',
  '7.4': 'Fraud and misrepresentation. Claims supported by duplicate, altered or inconsistent documents will be investigated and may be denied.',
  'CR-2027.1': 'Change request (admissions from 1 Jan 2027): day-care procedures (treatment under 24 hours) are payable without the 24-hour hospitalisation rule. Room-rent capping and its proportionate deduction do not apply; non-payables, waiting periods, the cataract sub-limit and co-pay still apply.',
  'CR-2027.2': 'Change request (admissions from 1 Jan 2027): a claim from a hospital outside Starr\'s network carries a 15% co-pay, applied after all other deductions, added to any age co-pay, and never above 30% co-pay in total.',
};
const PLAN = {
  smart: { '4.1': 'Room rent limit. Room rent is payable up to 1% of the sum insured per day for a normal room and 2% of the sum insured per day for ICU.', '4.3': 'Cataract sub-limit. Cataract surgery is paid up to INR 40,000 per eye, inclusive of all charges, after other deductions.', '6.1': 'A co-payment of 10% applies when the insured person is aged 61 or above at admission, after all other deductions and sub-limits.' },
  family: { '4.1': 'Room rent limit. Room rent is payable up to INR 6,000 per day for a normal room and INR 12,000 per day for ICU.', '4.3': 'Cataract sub-limit. Cataract surgery is paid up to INR 35,000 per eye, inclusive of all charges, after other deductions.', '6.1': 'No co-payment applies.' },
  senior: { '4.1': 'Room rent limit. Room rent is payable up to INR 5,000 per day for a normal room and INR 10,000 per day for ICU.', '4.3': 'Cataract sub-limit. Cataract surgery is paid up to INR 30,000 per eye, inclusive of all charges, after other deductions.', '6.1': 'A co-payment of 20% applies to every admissible claim, after all other deductions and sub-limits.' },
};
export function clauseTexts(planKey, clauses = []) {
  return clauses.map((c) => ({ clause: c, text: PLAN[planKey]?.[c] ?? COMMON[c] ?? null }));
}
