import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quote, bookingFee, COMMISSION_RATE, showUpFee, settlement, cancellationPolicy } from '../src/pricing.js';

test('commission never exceeds 3%', () => {
  assert.equal(COMMISSION_RATE, 0.03);
  for (const b of [9000, 15000, 50000, 90000, 320000, 1234567]) {
    const q = quote(b);
    assert.ok(q.commissionPaise <= b * 0.03, `commission on ${b}`);
    assert.equal(q.helperGetsPaise + q.commissionPaise, b);
  }
});

test('booking fee tiers', () => {
  assert.equal(bookingFee(20000), 1900);   // ₹200
  assert.equal(bookingFee(29999), 1900);
  assert.equal(bookingFee(30000), 2900);   // ₹300
  assert.equal(bookingFee(100000), 2900);  // ₹1,000
  assert.equal(bookingFee(100001), 4900);
  assert.equal(bookingFee(250000), 4900);  // ₹2,500
  assert.equal(bookingFee(320000), 9900);
});

test('₹500 errand matches the business model doc', () => {
  assert.deepEqual(quote(50000), {
    budgetPaise: 50000, bookingFeePaise: 2900, commissionPaise: 1500, customerPaysPaise: 52900, helperGetsPaise: 48500,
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
  assert.deepEqual(t('completed'), [0, 48500, 0]);
  assert.deepEqual(t('cancelled_before_match'), [52900, 0, 0]);   // everything back
  assert.deepEqual(t('cancelled_before_trip'), [50000, 0, 0]);    // booking fee kept
  assert.deepEqual(t('cancelled_after_trip'), [30000, 20000, 0]); // helper gets 40%
  assert.deepEqual(t('customer_no_show'), [30000, 20000, 0]);
  assert.deepEqual(t('helper_no_show'), [52900, 0, 5000]);        // everything back + ₹50 credit
  assert.deepEqual(t('expired'), [52900, 0, 0]);
});

test('dispute splits', () => {
  const d = p => settlement('dispute_resolved', G, { refundPercent: p });
  assert.equal(d(0).helperPayoutPaise, 48500);
  assert.equal(d(50).customerRefundPaise, 25000);
  assert.equal(d(50).helperPayoutPaise, 24250);
  assert.equal(d(100).customerRefundPaise, 52900);
  assert.throws(() => d(30));
});

test('policy shown before paying', () => {
  const p = cancellationPolicy(50000);
  assert.equal(p.youPayPaise, 52900);
  assert.equal(p.rows.length, 5);
  assert.equal(p.rows[2].youGetBackPaise, 30000);
  assert.equal(p.rows[4].plusCreditPaise, 5000);
});
