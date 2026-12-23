// All money is in paise (₹1 = 100 paise) so nothing is ever rounded twice.

// ArcQuests takes 3.4% in all, split evenly: 1.7% is added to what the customer pays (the service fee)
// and 1.7% comes out of the helper's share. There is no flat booking fee.
export const COMMISSION_RATE = 0.017;   // from the helper
export const SERVICE_FEE_RATE = 0.017;  // added for the customer

// Razorpay keeps its fee (2% + 18% GST = 2.36% of the payment) even when money is refunded,
// so every refund is the net amount: what would come back, minus that fee.
export const GATEWAY_RATE = 0.0236;
export const gatewayFee = paidPaise => Math.round(paidPaise * GATEWAY_RATE);

// Kept under its old name because the database column is booking_fee_paise.
export function bookingFee(budgetPaise) {
  return Math.round(budgetPaise * SERVICE_FEE_RATE);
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
    refundDeductionPaise: gatewayFee(budgetPaise + fee),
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
 * (refund + helper + platform = budget + service fee). Every refund is net of Razorpay's fee,
 * which ArcQuests has already paid. Credits are extra, paid by ArcQuests.
 * outcome: completed | cancelled_before_match | cancelled_before_trip | cancelled_after_trip |
 *          customer_no_show | helper_no_show | expired | dispute_resolved (needs refundPercent 0, 50 or 100)
 */
export function settlement(outcome, { budgetPaise, bookingFeePaise, commissionPaise }, { refundPercent } = {}) {
  const paid = budgetPaise + bookingFeePaise;
  const out = (gross, helper, credit = 0) => {
    const refund = gross > 0 ? Math.max(0, gross - gatewayFee(paid)) : 0;
    return {
    outcome,
    customerRefundPaise: refund,
    helperPayoutPaise: helper,
    platformKeepPaise: paid - refund - helper,
    customerCreditPaise: credit,
  };
  };
  switch (outcome) {
    case 'completed':
      return out(0, budgetPaise - commissionPaise);
    case 'cancelled_before_match':
    case 'expired':
      return out(paid, 0);
    case 'cancelled_before_trip':
      return out(budgetPaise, 0); // service fee kept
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
    note: `Refunds are the amount shown, after the payment gateway's ${(GATEWAY_RATE * 100).toFixed(2)}% fee, which is not returned to us. After the job, you have ${RULES.confirmHours} hours to confirm or report a problem. If you do neither, the helper is paid.`,
  };
}
