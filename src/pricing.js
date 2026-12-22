// All money is in paise (₹1 = 100 paise) so nothing is ever rounded twice.

export const COMMISSION_RATE = 0.03; // hard cap: arcquests never takes more than 3% from a helper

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

// ---------- when a gig does not go to plan ----------

// A helper who travelled and the customer cancelled late or was not there: 40% of the gig, at least ₹50, at most ₹300.
export const SHOW_UP = { rate: 0.4, minPaise: 5000, maxPaise: 30000 };
export const HELPER_NO_SHOW_CREDIT_PAISE = 5000; // ₹50 credit to the customer when the helper never came

export function showUpFee(budgetPaise) {
  const raw = Math.floor(budgetPaise * SHOW_UP.rate);
  return Math.min(budgetPaise, Math.max(SHOW_UP.minPaise, Math.min(SHOW_UP.maxPaise, raw)));
}

// Evidence and timing rules.
export const RULES = {
  arriveWithinM: 150,          // check-in must be this close to the pin
  waitMinutes: 15,             // helper waits this long before claiming the customer is not there
  minCallAttempts: 2,          // ...and calls at least this many times
  helperLateMinutes: 30,       // customer can report a no-show this long after the agreed time
  confirmHours: 24,            // customer has this long to confirm or dispute, then the helper is paid
  strikesToSuspend: 3,         // strikes within strikeWindowDays suspend the account
  strikeWindowDays: 30,
  suspendDays: 30,
};

/**
 * Who gets what when a gig closes. Amounts always add up to what the customer paid
 * (refund + helper + platform = budget + booking fee). Credits are extra, paid by arcquests.
 * outcome: completed | cancelled_before_match | cancelled_before_trip | cancelled_after_trip |
 *          customer_no_show | helper_no_show | expired | dispute_resolved (needs refundPercent 0, 50 or 100)
 */
export function settlement(outcome, { budgetPaise, bookingFeePaise, commissionPaise }, { refundPercent } = {}) {
  const paid = budgetPaise + bookingFeePaise;
  const out = (refund, helper, credit = 0) => ({
    outcome,
    customerRefundPaise: refund,
    helperPayoutPaise: helper,
    platformKeepPaise: paid - refund - helper,
    customerCreditPaise: credit,
  });
  switch (outcome) {
    case 'completed':
      return out(0, budgetPaise - commissionPaise);
    case 'cancelled_before_match':
    case 'expired':
      return out(paid, 0);
    case 'cancelled_before_trip':
      return out(budgetPaise, 0); // booking fee kept: it covers the payment cost of the refund
    case 'cancelled_after_trip':
    case 'customer_no_show': {
      const fee = showUpFee(budgetPaise);
      return out(budgetPaise - fee, fee); // no commission on a show-up payment
    }
    case 'helper_no_show':
      return out(paid, 0, HELPER_NO_SHOW_CREDIT_PAISE);
    case 'dispute_resolved': {
      if (![0, 50, 100].includes(refundPercent)) throw new Error('refundPercent must be 0, 50 or 100');
      if (refundPercent === 100) return out(paid, 0);
      const refund = Math.round(budgetPaise * refundPercent / 100);
      const toHelper = budgetPaise - refund;
      return out(refund, toHelper - Math.floor(toHelper * COMMISSION_RATE));
    }
    default:
      throw new Error(`unknown outcome ${outcome}`);
  }
}

// What the customer sees before paying: the refund at every stage.
export function cancellationPolicy(budgetPaise) {
  const q = quote(budgetPaise);
  const row = (stage, outcome) => {
    const s = settlement(outcome, q);
    return { stage, youGetBackPaise: s.customerRefundPaise, helperGetsPaise: s.helperPayoutPaise };
  };
  return {
    youPayPaise: q.customerPaysPaise,
    rows: [
      row('Before a helper accepts', 'cancelled_before_match'),
      row('After a helper accepts, before they set off', 'cancelled_before_trip'),
      row('Helper is on the way or has arrived', 'cancelled_after_trip'),
      row(`You are not there or not answering after ${RULES.waitMinutes} minutes`, 'customer_no_show'),
      { ...row('Helper never comes', 'helper_no_show'), plusCreditPaise: HELPER_NO_SHOW_CREDIT_PAISE },
    ],
    note: `After the job, you have ${RULES.confirmHours} hours to confirm or report a problem. If you do neither, the helper is paid.`,
  };
}
