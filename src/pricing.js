// All money is in paise (₹1 = 100 paise) so nothing is ever rounded twice.

export const COMMISSION_RATE = 0.03; // hard cap: Mohalla never takes more than 3% from a helper

// Flat booking fee paid by the customer, by gig value.
const FEE_TIERS = [
  { max: 29999, fee: 1900 },    // under ₹300 -> ₹19
  { max: 100000, fee: 2900 },   // up to ₹1,000 -> ₹29
  { max: 250000, fee: 4900 },   // up to ₹2,500 -> ₹49
  { max: Infinity, fee: 9900 }, // above -> ₹99
];

export function bookingFee(budgetPaise) {
  return FEE_TIERS.find(t => budgetPaise <= t.max).fee;
}

export function quote(budgetPaise) {
  if (!Number.isInteger(budgetPaise) || budgetPaise <= 0) throw new Error('budget must be a positive whole number of paise');
  const commission = Math.floor(budgetPaise * COMMISSION_RATE);
  const fee = bookingFee(budgetPaise);
  return {
    budgetPaise,
    bookingFeePaise: fee,
    commissionPaise: commission,
    customerPaysPaise: budgetPaise + fee,
    helperGetsPaise: budgetPaise - commission,
  };
}
