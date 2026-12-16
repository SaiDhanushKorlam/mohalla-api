import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quote, bookingFee, COMMISSION_RATE } from '../src/pricing.js';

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
