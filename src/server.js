import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { clerkMiddleware } from '@clerk/express';
import { q } from './db.js';
import { router, markPaid } from './routes.js';
import { startMatcher } from './matching.js';
import { verifyWebhook } from './payments.js';

const app = express();
app.set('trust proxy', 1); // Render sits in front of the app
app.use(helmet());
app.use(cors({ origin: (process.env.CORS_ORIGINS || '').split(',').filter(Boolean), credentials: true }));

// Razorpay webhooks need the raw body to check the signature, so this route comes before express.json().
app.post('/webhooks/razorpay', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  if (!verifyWebhook(req.body, req.get('x-razorpay-signature'))) return res.status(400).json({ error: 'bad_signature' });
  const evt = JSON.parse(req.body.toString('utf8'));
  const pay = evt.payload?.payment?.entity;
  if (pay?.order_id) {
    const status = evt.event === 'payment.captured' ? 'held' : evt.event === 'payment.failed' ? 'failed' : null;
    if (status) {
      const { rows } = await q(`UPDATE payments SET status = $2, provider_payment_id = $3, updated_at = now()
               WHERE provider_order_id = $1 AND status = 'created' RETURNING gig_id`, [pay.order_id, status, pay.id]);
      // Paid: start matching (if the app's own verify call has not already done it).
      if (status === 'held' && rows[0]) await markPaid(rows[0].gig_id);
    }
  }
  res.json({ ok: true });
});

app.use(express.json({ limit: '100kb' }));
app.use(clerkMiddleware());
app.use(router);

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`Mohalla API listening on ${port}`);
  if (process.env.MATCHER !== 'off') startMatcher();
});
