# Changelog

## 0.2.0 - 2026-12-26 - M7 change request (Starr Health policy year 2027)

Rules are now versioned by ADMISSION date (`src/rules/versions.js`). Admission on or after
2027-01-01 uses rules `2027`; earlier admissions keep rules `2026` unchanged, so claims already
in the queue are adjudicated exactly as before.

### Added (rules `2027` only)
- **Day-care claim type.** Detected when the discharge summary says "day care"/"day-care" or
  admission and discharge fall on the same date. Room-rent capping and proportionate deduction
  (4.1/4.2) are skipped; non-payables (5.1), waiting periods, cataract sub-limit and co-pay still apply.
  Claim type is shown in the decision reason (and `claim_type` in the test-hook result).
- **Non-network co-pay.** 15% when the hospital is outside the network (`network: false`), applied
  after all other deductions, added to any age co-pay, total capped at 30%.
  Example: Senior, non-network, INR 50,000 payable -> 20% + 15% = 35% -> capped 30% -> INR 35,000.

### Behaviour decisions (to confirm with client)
- Network status unknown (`null`): no co-pay applied, claim routed to `query`.
- "Day care" text with dates spanning 2+ days: routed to `query` (`daycare_date_conflict`).
- Pre-2027 admissions always report `claim_type: "inpatient"`.

### Why
Starr Health approved both changes for the new policy year.

### Tests
`npm test` - includes 31 Dec 2026 / 1 Jan 2027 cut-off cases.
