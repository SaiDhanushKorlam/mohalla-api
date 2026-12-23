// Razorpay in test mode. Money is collected by Razorpay, never into ArcQuests' own bank account.
// Holding and releasing the helper's share uses Razorpay Route (transfers with on_hold), which
// needs Route enabled on the account; until then payouts are released manually from the dashboard.
import crypto from 'node:crypto';
import Razorpay from 'razorpay';

export const enabled = Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

let rp;
const client = () => (rp ??= new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET }));

export async function createOrder({ gigId, amountPaise }) {
  return client().orders.create({
    amount: amountPaise,
    currency: 'INR',
    receipt: `gig_${gigId.slice(0, 30)}`,
    notes: { gig_id: gigId },
  });
}

// Refund all or part of a captured payment back to the customer's original method.
export async function refund(paymentId, amountPaise, notes = {}) {
  return client().payments.refund(paymentId, { amount: amountPaise, speed: 'normal', notes });
}

// Payments from the checkout: check the signature the app sends back.
export function verifyCheckout({ orderId, paymentId, signature }) {
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
  return safeEqual(expected, signature);
}

// Webhooks: check the signature on the raw request body.
export function verifyWebhook(rawBody, signature) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqual(expected, signature);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
