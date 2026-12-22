import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quote, bookingFee, COMMISSION_RATE, SERVICE_FEE_RATE, showUpFee, settlement, cancellationPolicy } from '../src/pricing.js';

test('3% in all: 1.5% from the helper, 1.5% service fee from the customer', () => {
  assert.equal(COMMISSION_RATE, 0.015);
  assert.equal(SERVICE_FEE_RATE, 0.015);
  for (const b of [9000, 15000, 50000, 90000, 320000, 1234567]) {
    const q = quote(b);
    assert.ok(q.commissionPaise <= b * 0.015, `commission on ${b}`);
    assert.equal(q.helperGetsPaise + q.commissionPaise, b);
    assert.ok(q.commissionPaise + q.bookingFeePaise <= Math.ceil(b * 0.03), `total cut on ${b}`);
  }
});

test('no flat booking fee: the service fee is 1.5% of the budget', () => {
  assert.equal(bookingFee(20000), 300);    // ₹200 -> ₹3
  assert.equal(bookingFee(50000), 750);    // ₹500 -> ₹7.50
  assert.equal(bookingFee(320000), 4800);  // ₹3,200 -> ₹48
});

test('₹500 errand splits as expected', () => {
  assert.deepEqual(quote(50000), {
    budgetPaise: 50000, bookingFeePaise: 750, commissionPaise: 750, customerPaysPaise: 50750, helperGetsPaise: 49250,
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
  assert.deepEqual(t('completed'), [0, 49250, 0]);
  assert.deepEqual(t('cancelled_before_match'), [50750, 0, 0]);   // everything back
  assert.deepEqual(t('cancelled_before_trip'), [50000, 0, 0]);    // service fee kept
  assert.deepEqual(t('cancelled_after_trip'), [30000, 20000, 0]); // helper gets 40%
  assert.deepEqual(t('customer_no_show'), [30000, 20000, 0]);
  assert.deepEqual(t('helper_no_show'), [50750, 0, 5000]);        // everything back + ₹50 credit
  assert.deepEqual(t('expired'), [50750, 0, 0]);
});

test('dispute splits', () => {
  const d = p => settlement('dispute_resolved', G, { refundPercent: p });
  assert.equal(d(0).helperPayoutPaise, 49250);
  assert.equal(d(50).customerRefundPaise, 25000);
  assert.equal(d(50).helperPayoutPaise, 24625);
  assert.equal(d(100).customerRefundPaise, 50750);
  assert.throws(() => d(30));
});

test('policy shown before paying', () => {
  const p = cancellationPolicy(50000);
  assert.equal(p.youPayPaise, 50750);
  assert.equal(p.rows.length, 5);
  assert.equal(p.rows[2].youGetBackPaise, 30000);
  assert.equal(p.rows[4].plusCreditPaise, 5000);
});
