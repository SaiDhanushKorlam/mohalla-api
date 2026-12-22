import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quote, bookingFee, COMMISSION_RATE, SERVICE_FEE_RATE, showUpFee, settlement, cancellationPolicy } from '../src/pricing.js';

test('3.4% in all: 1.7% from the helper, 1.7% service fee from the customer', () => {
  assert.equal(COMMISSION_RATE, 0.017);
  assert.equal(SERVICE_FEE_RATE, 0.017);
  for (const b of [9000, 15000, 50000, 90000, 320000, 1234567]) {
    const q = quote(b);
    assert.ok(q.commissionPaise <= b * 0.017, `commission on ${b}`);
    assert.equal(q.helperGetsPaise + q.commissionPaise, b);
    assert.ok(q.commissionPaise + q.bookingFeePaise <= Math.ceil(b * 0.034), `total cut on ${b}`);
  }
});

test('no flat booking fee: the service fee is 1.7% of the budget', () => {
  assert.equal(bookingFee(20000), 340);    // ₹200 -> ₹3.40
  assert.equal(bookingFee(50000), 850);    // ₹500 -> ₹8.50
  assert.equal(bookingFee(320000), 5440);  // ₹3,200 -> ₹54.40
});

test('₹500 errand splits as expected', () => {
  assert.deepEqual(quote(50000), {
    budgetPaise: 50000, bookingFeePaise: 850, commissionPaise: 850, customerPaysPaise: 50850, refundDeductionPaise: 1200, helperGetsPaise: 49150,
  });
});

test('rejects bad budgets', () => {
  assert.throws(() => quote(0));
  assert.throws(() => quote(12.5));
});

test('show-up fee is 40%, at least ₹50, at most ₹300, never more than the gig', () => {
  assert.equal(showUpFee(50000), 20000);   // ₹500 -> ₹200
  assert.equal(showUpFee(15000), 6000);    // ₹150 -> ₹60
  assert.equal(showUpFee(9000), 5000);     // ₹90 -> 40% is ₹36, floor ₹50
  assert.equal(showUpFee(320000), 30000);  // ₹3,200 -> 40% is ₹1,280, cap ₹300
  assert.equal(showUpFee(4000), 4000);     // never more than the gig itself
});

const G = quote(50000);
const sum = s => s.customerRefundPaise + s.helperPayoutPaise + s.platformKeepPaise;

test('every outcome adds up to what the customer paid', () => {
  for (const o of ['completed', 'cancelled_before_match', 'cancelled_before_trip', 'cancelled_after_trip', 'customer_no_show', 'helper_no_show', 'expired']) {
    assert.equal(sum(settlement(o, G)), G.customerPaysPaise, o);
  }
  for (const p of [0, 50, 100]) assert.equal(sum(settlement('dispute_resolved', G, { refundPercent: p })), G.customerPaysPaise, `dispute ${p}`);
});

test('the refund table for a ₹500 gig', () => {
  const t = o => { const s = settlement(o, G); return [s.customerRefundPaise, s.helperPayoutPaise, s.customerCreditPaise]; };
  assert.deepEqual(t('completed'), [0, 49150, 0]);
  assert.deepEqual(t('cancelled_before_match'), [49650, 0, 0]);   // everything back, net of the ₹12 gateway fee
  assert.deepEqual(t('cancelled_before_trip'), [48800, 0, 0]);    // service fee and gateway fee kept
  assert.deepEqual(t('cancelled_after_trip'), [28800, 20000, 0]); // helper gets 40%
  assert.deepEqual(t('customer_no_show'), [28800, 20000, 0]);
  assert.deepEqual(t('helper_no_show'), [49650, 0, 5000]);        // everything back + ₹50 credit
  assert.deepEqual(t('expired'), [49650, 0, 0]);
});

test('dispute splits', () => {
  const d = p => settlement('dispute_resolved', G, { refundPercent: p });
  assert.equal(d(0).helperPayoutPaise, 49150);
  assert.equal(d(50).customerRefundPaise, 23800);
  assert.equal(d(50).helperPayoutPaise, 24575);
  assert.equal(d(100).customerRefundPaise, 49650);
  assert.throws(() => d(30));
});

test('policy shown before paying', () => {
  const p = cancellationPolicy(50000);
  assert.equal(p.youPayPaise, 50850);
  assert.equal(p.rows.length, 5);
  assert.equal(p.rows[2].youGetBackPaise, 28800);
  assert.equal(p.rows[4].plusCreditPaise, 5000);
});
