// Policy parameters transcribed from the three policy wordings (clause numbers in comments).
export const PLANS = {
  smart: {
    name: 'Smart',
    roomLimitPct: { normal: 0.01, icu: 0.02 }, // 4.1: % of sum insured per day
    cataractPerEye: 40000, // 4.3
    ageCopay: { fromAge: 61, pct: 10 }, // 6.1
  },
  family: {
    name: 'Family',
    roomLimitAbs: { normal: 6000, icu: 12000 }, // 4.1
    cataractPerEye: 35000,
    ageCopay: null, // 6.1: no co-payment
  },
  senior: {
    name: 'Senior',
    roomLimitAbs: { normal: 5000, icu: 10000 },
    cataractPerEye: 30000,
    ageCopay: { fromAge: 0, pct: 20 }, // 6.1: every admissible claim
  },
};

export function normalizePlan(plan) {
  const s = String(plan ?? '').toLowerCase();
  if (s.includes('smart')) return 'smart';
  if (s.includes('family') || s.includes('floater')) return 'family';
  if (s.includes('senior')) return 'senior';
  return null;
}

export function roomLimitPerDay(planKey, roomType, sumInsured) {
  const p = PLANS[planKey];
  const t = roomType === 'icu' ? 'icu' : 'normal';
  return p.roomLimitAbs ? p.roomLimitAbs[t] : p.roomLimitPct[t] * sumInsured;
}
