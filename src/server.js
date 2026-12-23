import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { clerkMiddleware } from '@clerk/express';
import { q } from './db.js';
import { router, markPaid, DEV_AUTH, clerkFrontendApi } from './routes.js';
import { startMatcher } from './matching.js';
import { verifyWebhook } from './payments.js';
import { migrate } from './migrate.js';

if (DEV_AUTH && (process.env.NODE_ENV === 'production' || process.env.RENDER)) {
  throw new Error('DEV_AUTH=1 lets anyone sign in as anyone. It is refused in production; remove it.');
}

const app = express();
app.set('trust proxy', 1); // Render sits in front of the app

// The web app loads Clerk, Razorpay Checkout, Leaflet and Google Fonts; photos may come from Backblaze.
// Clerk's bot checks need challenges.cloudflare.com and *.protect.clerk.com (any port) or sign-in fails with
// "We couldn't verify your browser". See clerk.com/docs/guides/secure/best-practices/csp-headers.
const clerk = clerkFrontendApi();
const b2 = process.env.STORAGE_DRIVER !== 'neon' && process.env.B2_ENDPOINT ? new URL(process.env.B2_ENDPOINT).origin : null;
const b2Bucket = b2 && process.env.B2_BUCKET ? b2.replace('://', `://${process.env.B2_BUCKET}.`) : null;
const list = (...xs) => xs.filter(Boolean);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: list("'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://checkout.razorpay.com', clerk && `https://${clerk}`, 'https://challenges.cloudflare.com', 'https://*.protect.clerk.com'),
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdn.jsdelivr.net'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: list("'self'", 'data:', 'blob:', 'https://cdn.jsdelivr.net', 'https://tile.openstreetmap.org', 'https://*.tile.openstreetmap.org', 'https://img.clerk.com', b2, b2Bucket),
      connectSrc: list("'self'", clerk && `https://${clerk}`, 'https://*.protect.clerk.com:*', 'https://*.razorpay.com', b2, b2Bucket),
      frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com', 'https://challenges.cloudflare.com', 'https://*.protect.clerk.com'],
      workerSrc: ["'self'", 'blob:'],
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  // OpenStreetMap refuses map tiles to sites that send no Referer, so send the origin (never full paths) to other sites.
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));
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

// The web app, served from the same address as the API so no cross-site setup is needed.
const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
app.use('/app', express.static(webDir, { maxAge: '5m', index: 'index.html' }));
// The landing page lives at the root; the app at /app.
app.get('/', (_req, res) => res.sendFile(path.join(webDir, 'landing.html')));
app.get('/favicon.ico', (_req, res) => res.sendFile(path.join(webDir, 'favicon.ico'), { maxAge: '7d' }));

// Small JSON bodies everywhere, except the selfie check, which sends a few camera frames.
const smallJson = express.json({ limit: '100kb' }), selfieJson = express.json({ limit: '4mb' });
app.use((req, res, next) => (req.path === '/helper/verify/finish' ? selfieJson : smallJson)(req, res, next));
if (!DEV_AUTH) app.use(clerkMiddleware());
app.use(router);

const port = Number(process.env.PORT || 3000);
await migrate().catch(e => console.error('Startup migration failed:', e.message));
app.listen(port, () => {
  console.log(`ArcQuests API listening on ${port}${DEV_AUTH ? ' (DEV_AUTH: sign in by name, local only)' : ''}`);
  if (process.env.MATCHER !== 'off') startMatcher();
});
