import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { getAuth } from '@clerk/express';
import { q, one, tx } from './db.js';
import { quote, cancellationPolicy, RULES } from './pricing.js';
import { runWave } from './matching.js';
import { notifyUsers } from './push.js';
import { closeGig, logEvent, addStrike, suspendedUntil } from './settle.js';
import * as storage from './storage.js';
import * as payments from './payments.js';
import * as liveness from './liveness.js';

export const router = express.Router();

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, code, details) { super(code); this.status = status; this.code = code; this.details = details; }
}
const fail = (status, code, details) => { throw new HttpError(status, code, details); };

function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) fail(400, 'invalid_input', r.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

// DEV_AUTH=1 lets you sign in by name for local testing. The server refuses to start with it in production.
export const DEV_AUTH = process.env.DEV_AUTH === '1';

async function requireUser(req, res, next) {
  const userId = DEV_AUTH ? (req.get('x-dev-user') || '').replace(/[^\w.-]/g, '').slice(0, 40) || null : getAuth(req).userId;
  if (!userId) return res.status(401).json({ error: 'sign_in_required' });
  req.userId = userId;
  await q('INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [userId]);
  next();
}

// Suspended accounts can still see their gigs, but cannot post or take new ones.
async function requireActive(req, _res, next) {
  const until = await suspendedUntil(req.userId);
  if (until) fail(403, 'account_suspended', { until, message: `Too many strikes in ${RULES.strikeWindowDays} days.` });
  next();
}

const admins = () => (process.env.ADMIN_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
function requireAdmin(req, _res, next) {
  if (!admins().includes(req.userId)) fail(403, 'admins_only');
  next();
}

const lat = z.number().min(6).max(38);   // India's bounding box
const lng = z.number().min(68).max(98);
const round3 = n => Math.round(n * 1000) / 1000; // about 110 m: we never store a helper's exact home
const code4 = () => String(crypto.randomInt(1000, 10000));
const rupees = p => '₹' + (p / 100).toLocaleString('en-IN');
const minutesFrom = (d, m) => new Date(new Date(d).getTime() + m * 60000);

const GIG_COLS = `g.*, ST_Y(g.location::geometry) AS lat, ST_X(g.location::geometry) AS lng,
  c.name_en AS category_name, c.start_mode, hu.name AS helper_name, hu.phone AS helper_phone, h.rating AS helper_rating,
  h.jobs_done AS helper_jobs, h.selfie_upload_id AS helper_photo, cu.name AS customer_name, cu.phone AS customer_phone`;
const GIG_FROM = `FROM gigs g JOIN categories c ON c.id = g.category JOIN users cu ON cu.id = g.customer_id
  LEFT JOIN helpers h ON h.user_id = g.helper_id LEFT JOIN users hu ON hu.id = g.helper_id`;
const LIVE = ['matched', 'on_the_way', 'arrived', 'in_progress', 'awaiting_confirmation', 'disputed'];

function gigView(r, viewerId) {
  const isCustomer = r.customer_id === viewerId;
  const isHelper = r.helper_id === viewerId;
  return {
    id: r.id,
    category: r.category,
    categoryName: r.category_name,
    description: r.description,
    when: r.when_label,
    scheduledAt: r.scheduled_at,
    status: r.status,
    paid: Boolean(r.paid_at),
    wave: r.wave,
    price: {
      budgetPaise: r.budget_paise,
      bookingFeePaise: isCustomer ? r.booking_fee_paise : undefined,
      helperGetsPaise: r.budget_paise - r.commission_paise,
    },
    // The exact pin and landmark are only for the customer and the helper who accepted.
    location: isCustomer || isHelper ? { lat: r.lat, lng: r.lng, landmark: r.landmark } : undefined,
    helper: r.helper_id ? {
      id: r.helper_id, name: r.helper_name, rating: Number(r.helper_rating), jobsDone: r.helper_jobs,
      // The customer sees the helper's verified selfie, to know who to expect at the door.
      photo: isCustomer && LIVE.includes(r.status) ? r.helper_photo ?? undefined : undefined,
      // Phone numbers are shared only between the two people on a live gig (until masked calling is connected).
      phone: isCustomer && LIVE.includes(r.status) ? r.helper_phone : undefined,
    } : null,
    customer: isHelper ? { name: r.customer_name, phone: LIVE.includes(r.status) ? r.customer_phone : undefined } : undefined,
    // Only the customer sees the codes; they read them out to the helper in person.
    codes: isCustomer && LIVE.includes(r.status) ? { start: r.start_code, end: r.end_code } : undefined,
    startMode: r.start_mode,
    proof: {
      matchedAt: r.matched_at, onTheWayAt: r.on_the_way_at, arrivedAt: r.arrived_at, arrivalDistanceM: r.arrival_distance_m,
      startedAt: r.started_at, helperDoneAt: r.helper_done_at,
    },
    waitUntil: r.status === 'arrived' && r.arrived_at ? minutesFrom(r.arrived_at, RULES.waitMinutes) : undefined,
    confirmBy: r.auto_release_at ?? undefined,
    closedAt: r.closed_at ?? undefined,
    role: isCustomer ? 'customer' : isHelper ? 'helper' : 'viewer',
    createdAt: r.created_at,
  };
}

async function loadGig(id) {
  if (!z.uuid().safeParse(id).success) fail(404, 'gig_not_found');
  const r = await one(`SELECT ${GIG_COLS} ${GIG_FROM} WHERE g.id = $1`, [id]);
  if (!r) fail(404, 'gig_not_found');
  return r;
}
const asCustomer = (g, uid) => { if (g.customer_id !== uid) fail(404, 'gig_not_found'); };
const asHelper = (g, uid) => { if (g.helper_id !== uid) fail(404, 'gig_not_found'); };
const needStatus = (g, ...ok) => { if (!ok.includes(g.status)) fail(409, 'wrong_stage', { status: g.status, allowed: ok }); };

async function ownJobPhoto(uploadId, ownerId) {
  if (!z.uuid().safeParse(uploadId).success) fail(400, 'photo_required');
  const up = await one(`SELECT id FROM uploads WHERE id = $1 AND owner_id = $2 AND kind = 'job_photo'`, [uploadId, ownerId]);
  if (!up) fail(400, 'photo_not_found');
  return up.id;
}

async function respondGig(res, id, uid, extra = {}) {
  const g = await loadGig(id);
  const s = await one('SELECT outcome, customer_refund_paise, helper_payout_paise, customer_credit_paise, refund_status FROM settlements WHERE gig_id = $1', [id]);
  res.json({ ...gigView(g, uid), settlement: s ?? undefined, ...extra });
}

// ---------- public ----------
router.get('/health', async (_req, res) => {
  await q('SELECT 1');
  res.json({ ok: true });
});

router.get('/categories', async (_req, res) => {
  const { rows } = await q('SELECT id, name_en, name_hi, floor_paise, unit, needs_police_check, start_mode FROM categories WHERE active ORDER BY floor_paise');
  res.json(rows);
});

router.get('/zones/check', async (req, res) => {
  const p = parse(z.object({ lat: z.coerce.number().pipe(lat), lng: z.coerce.number().pipe(lng) }), req.query);
  const zone = await one('SELECT id, name FROM zones WHERE active AND ST_Covers(area, ST_MakePoint($1, $2)::geography)', [p.lng, p.lat]);
  res.json(zone ? { served: true, zone } : { served: false, message: 'ArcQuests is coming to your area soon.' });
});

router.get('/quote', (req, res) => {
  const p = parse(z.object({ budgetPaise: z.coerce.number().int().positive() }), req.query);
  res.json(quote(p.budgetPaise));
});

// Shown to the customer before they pay.
router.get('/policy/cancellation', (req, res) => {
  const p = parse(z.object({ budgetPaise: z.coerce.number().int().positive() }), req.query);
  res.json(cancellationPolicy(p.budgetPaise));
});

// What the web app needs to start: how to sign in, how to pay, where the map opens.
router.get('/config', async (_req, res) => {
  const zone = await one(`SELECT name, ST_Y(ST_Centroid(area::geometry)) AS lat, ST_X(ST_Centroid(area::geometry)) AS lng
      FROM zones WHERE active ORDER BY id LIMIT 1`);
  res.json({
    auth: DEV_AUTH ? 'dev' : 'clerk',
    clerkPublishableKey: DEV_AUTH ? null : process.env.CLERK_PUBLISHABLE_KEY || null,
    clerkFrontendApi: DEV_AUTH ? null : clerkFrontendApi(),
    razorpayKeyId: payments.enabled ? process.env.RAZORPAY_KEY_ID : null,
    storage: storage.DRIVER,
    mapCenter: zone ? { lat: zone.lat, lng: zone.lng, name: zone.name } : { lat: 12.9716, lng: 77.5946, name: 'Bengaluru' },
    rules: { arriveWithinM: RULES.arriveWithinM, waitMinutes: RULES.waitMinutes, minCallAttempts: RULES.minCallAttempts, helperLateMinutes: RULES.helperLateMinutes, confirmHours: RULES.confirmHours },
  });
});

// Clerk's publishable key carries its sign-in host: pk_test_<base64("xyz.clerk.accounts.dev$")>.
export function clerkFrontendApi() {
  const k = process.env.CLERK_PUBLISHABLE_KEY || '';
  try { return Buffer.from(k.split('_')[2] || '', 'base64').toString('utf8').replace(/\$$/, '') || null; } catch { return null; }
}

// ---------- me ----------
router.get('/me', requireUser, async (req, res) => {
  const user = await one(`SELECT id, name, phone, is_helper, pass_until, credit_paise, suspended_until,
      (SELECT count(*)::int FROM strikes s WHERE s.user_id = u.id AND s.at > now() - make_interval(days => $2)) AS strikes_recent
      FROM users u WHERE id = $1`, [req.userId, RULES.strikeWindowDays]);
  const helper = await one(`SELECT categories, radius_m, available, id_verified, police_verified, verified_by, rating, ratings_count, jobs_done,
      ST_Y(home::geometry) AS lat, ST_X(home::geometry) AS lng FROM helpers WHERE user_id = $1`, [req.userId]);
  res.json({ ...user, helper, isAdmin: admins().includes(req.userId) });
});

router.patch('/me', requireUser, async (req, res) => {
  const p = parse(z.object({ name: z.string().trim().min(1).max(80).optional(), phone: z.string().regex(/^\+?[0-9]{10,13}$/).optional() }), req.body);
  await q('UPDATE users SET name = COALESCE($2, name), phone = COALESCE($3, phone) WHERE id = $1', [req.userId, p.name ?? null, p.phone ?? null]);
  res.json({ ok: true });
});

// ---------- helper profile ----------
router.put('/helper', requireUser, async (req, res) => {
  const cats = (await q('SELECT id FROM categories')).rows.map(r => r.id);
  const p = parse(z.object({
    categories: z.array(z.enum(cats)).min(1).max(9).default(['open']),
    lat, lng,
    radiusM: z.number().int().min(500).max(5000).default(2000),
    upiId: z.string().regex(/^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/).optional(),
  }), req.body);
  await tx(async c => {
    await c.query('UPDATE users SET is_helper = true WHERE id = $1', [req.userId]);
    await c.query(`INSERT INTO helpers (user_id, categories, home, radius_m, upi_id)
        VALUES ($1, $2, ST_MakePoint($3, $4)::geography, $5, $6)
      ON CONFLICT (user_id) DO UPDATE SET categories = EXCLUDED.categories, home = EXCLUDED.home,
        radius_m = EXCLUDED.radius_m, upi_id = COALESCE(EXCLUDED.upi_id, helpers.upi_id)`,
      [req.userId, p.categories, round3(p.lng), round3(p.lat), p.radiusM, p.upiId ?? null]);
  });
  res.json({ ok: true, note: 'Verify it is you with a live selfie to start getting offers.' });
});

// ---------- selfie verification (no person in the loop) ----------
router.post('/helper/verify/start', requireUser, async (req, res) => {
  const h = await one('SELECT id_verified FROM helpers WHERE user_id = $1', [req.userId]);
  if (!h) fail(404, 'not_a_helper');
  if (h.id_verified) return res.json({ verified: true });
  const c = liveness.startChallenge(req.userId);
  if (!c) fail(429, 'too_many_attempts', { message: 'Too many tries. Wait an hour and try again.' });
  res.json(c);
});

const MAX_FRAME_BYTES = 600 * 1024;
router.post('/helper/verify/finish', requireUser, async (req, res) => {
  const p = parse(z.object({ challengeId: z.string().uuid(), frames: z.array(z.string().min(100)).min(1).max(6) }), req.body);
  const c = liveness.takeChallenge(p.challengeId, req.userId);
  if (!c) fail(400, 'challenge_expired', { message: 'That took too long. Start again.' });
  const bufs = p.frames.map(f => Buffer.from(f.replace(/^data:image\/jpeg;base64,/, ''), 'base64'));
  if (bufs.some(b => b.length > MAX_FRAME_BYTES || b[0] !== 0xff || b[1] !== 0xd8)) fail(400, 'bad_frame', { message: 'The camera picture could not be read. Try again.' });
  const frames = [];
  for (const b of bufs) frames.push(await liveness.analyzeFrame(b));
  const sims = [1];
  for (let i = 1; i < frames.length; i++) sims.push(await liveness.similarity(frames[0].embedding, frames[i].embedding));
  const verdict = liveness.judge(c.steps, frames, sims);
  if (!verdict.ok) return res.status(422).json({ error: verdict.code, details: { step: verdict.step, message: verdict.message } });
  // One person, one helper account.
  const others = (await q('SELECT user_id, face_embedding FROM helpers WHERE face_embedding IS NOT NULL AND user_id <> $1', [req.userId])).rows;
  for (const o of others) {
    if (await liveness.similarity(frames[0].embedding, o.face_embedding) >= liveness.LIVENESS.duplicate) {
      return res.status(409).json({ error: 'face_already_registered', details: { message: 'This face is already verified on another ArcQuests account. Sign in to that account instead.' } });
    }
  }
  const photo = await storage.saveServerFile(req.userId, 'avatar', 'image/jpeg', bufs[0]);
  await q(`UPDATE helpers SET id_verified = true, verified_at = now(), verified_by = 'selfie', face_embedding = $2, selfie_upload_id = $3
           WHERE user_id = $1`, [req.userId, frames[0].embedding, photo]);
  res.json({ verified: true });
});

router.patch('/helper/availability', requireUser, requireActive, async (req, res) => {
  const p = parse(z.object({ available: z.boolean() }), req.body);
  const r = await one('UPDATE helpers SET available = $2 WHERE user_id = $1 RETURNING available', [req.userId, p.available]);
  if (!r) fail(404, 'not_a_helper');
  res.json(r);
});

router.put('/helper/push-token', requireUser, async (req, res) => {
  const p = parse(z.object({ token: z.string().min(10).max(4096) }), req.body);
  await q('UPDATE helpers SET push_token = $2 WHERE user_id = $1', [req.userId, p.token]);
  res.json({ ok: true });
});

// ---------- posting and paying ----------
async function startPayment(gig, userId) {
  const amount = gig.budget_paise + gig.booking_fee_paise - gig.credit_applied_paise;
  const order = await payments.createOrder({ gigId: gig.id, amountPaise: amount });
  await q('INSERT INTO payments (gig_id, provider_order_id, amount_paise) VALUES ($1, $2, $3)', [gig.id, order.id, amount]);
  return { orderId: order.id, amountPaise: amount, keyId: process.env.RAZORPAY_KEY_ID };
}

// Mark a gig paid and send its first wave.
async function markPaid(gigId) {
  const r = await one(`UPDATE gigs SET paid_at = now(), updated_at = now() WHERE id = $1 AND paid_at IS NULL AND status = 'posted' RETURNING id`, [gigId]);
  return r ? runWave(gigId) : [];
}
export { markPaid };

router.post('/gigs', requireUser, requireActive, async (req, res) => {
  const p = parse(z.object({
    category: z.string().default('open'),
    description: z.string().trim().min(5).max(1000),
    when: z.string().trim().min(2).max(60),
    scheduledAt: z.iso.datetime({ offset: true }).optional(),
    landmark: z.string().trim().max(200).optional(),
    lat, lng,
    budgetPaise: z.number().int().positive(),
    requestedHelperId: z.string().optional(),
    acceptPolicy: z.literal(true, { message: 'The cancellation and refund policy must be accepted before paying.' }),
  }), req.body);

  const cat = await one('SELECT id, floor_paise FROM categories WHERE id = $1 AND active', [p.category]);
  if (!cat) fail(400, 'category_not_available');
  if (p.budgetPaise < cat.floor_paise) fail(400, 'budget_below_floor', { floorPaise: cat.floor_paise });

  const zone = await one('SELECT id FROM zones WHERE active AND ST_Covers(area, ST_MakePoint($1, $2)::geography)', [p.lng, p.lat]);
  if (!zone) fail(422, 'outside_service_area', { message: 'ArcQuests is coming to your area soon.' });

  const price = quote(p.budgetPaise);
  const gigId = await tx(async c => {
    // Credit from earlier no-shows pays part of this gig (always leaving at least ₹1 for the payment gateway).
    const u = (await c.query('SELECT credit_paise FROM users WHERE id = $1 FOR UPDATE', [req.userId])).rows[0];
    const credit = payments.enabled ? Math.max(0, Math.min(u.credit_paise, price.customerPaysPaise - 100)) : Math.min(u.credit_paise, price.customerPaysPaise);
    if (credit) await c.query('UPDATE users SET credit_paise = credit_paise - $2 WHERE id = $1', [req.userId, credit]);
    const row = (await c.query(`INSERT INTO gigs (customer_id, category, description, when_label, scheduled_at, landmark, location, zone_id,
          budget_paise, booking_fee_paise, commission_paise, requested_helper_id, credit_applied_paise)
        VALUES ($1, $2, $3, $4, $5, $6, ST_MakePoint($7, $8)::geography, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [req.userId, p.category, p.description, p.when, p.scheduledAt ?? null, p.landmark ?? null, p.lng, p.lat, zone.id,
        price.budgetPaise, price.bookingFeePaise, price.commissionPaise, p.requestedHelperId ?? null, credit])).rows[0];
    await logEvent(c, row.id, req.userId, 'posted', { meta: { acceptedPolicy: true, creditApplied: credit } });
    return row.id;
  });

  let payment = null, offered = [];
  if (payments.enabled) {
    // Money is collected now and held; matching starts once Razorpay confirms the payment.
    payment = await startPayment(await loadGig(gigId), req.userId);
  } else {
    offered = await markPaid(gigId); // no payment keys (local testing): treat as paid
  }
  const g = await loadGig(gigId);
  res.status(201).json({ gig: gigView(g, req.userId), price, payment, policy: cancellationPolicy(p.budgetPaise), helpersNotified: offered.length });
});

router.post('/gigs/:id/pay', requireUser, async (req, res) => {
  if (!payments.enabled) fail(501, 'payments_not_configured');
  const g = await loadGig(req.params.id);
  asCustomer(g, req.userId);
  if (g.paid_at || g.status !== 'posted') fail(409, 'already_paid_or_closed');
  res.json(await startPayment(g, req.userId));
});

router.post('/payments/verify', requireUser, async (req, res) => {
  const p = parse(z.object({ orderId: z.string(), paymentId: z.string(), signature: z.string() }), req.body);
  if (!payments.verifyCheckout(p)) fail(400, 'bad_signature');
  const pay = await one(`UPDATE payments SET status = 'held', provider_payment_id = $2, updated_at = now()
     WHERE provider_order_id = $1 AND status = 'created' RETURNING gig_id`, [p.orderId, p.paymentId]);
  const offered = pay ? await markPaid(pay.gig_id) : [];
  res.json({ status: 'held', helpersNotified: offered.length });
});

// ---------- the customer's gigs ----------
router.get('/gigs/mine', requireUser, async (req, res) => {
  const { rows } = await q(`SELECT ${GIG_COLS} ${GIG_FROM} WHERE g.customer_id = $1 OR g.helper_id = $1
     ORDER BY g.created_at DESC LIMIT 50`, [req.userId]);
  res.json(rows.map(r => gigView(r, req.userId)));
});

router.get('/gigs/:id', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  if (g.customer_id !== req.userId && g.helper_id !== req.userId) fail(404, 'gig_not_found');
  await respondGig(res, g.id, req.userId);
});

// Everything that happened, with times and distances: the record both sides can see.
router.get('/gigs/:id/timeline', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  if (g.customer_id !== req.userId && g.helper_id !== req.userId && !admins().includes(req.userId)) fail(404, 'gig_not_found');
  const { rows } = await q(`SELECT kind, at, distance_m, verified, upload_id,
      CASE WHEN actor_id = $2 THEN 'customer' WHEN actor_id = $3 THEN 'helper' ELSE 'mohalla' END AS by
      FROM gig_events WHERE gig_id = $1 ORDER BY at, id`, [g.id, g.customer_id, g.helper_id]);
  res.json(rows);
});

// Refund depends on how far the helper has got. See pricing.cancellationPolicy.
router.post('/gigs/:id/cancel', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asCustomer(g, req.userId);
  const outcome = { posted: 'cancelled_before_match', matched: 'cancelled_before_trip', on_the_way: 'cancelled_after_trip', arrived: 'cancelled_after_trip' }[g.status];
  if (!outcome) fail(409, 'cannot_cancel_now', { message: 'The job has started. Use "Report a problem" instead.' });
  await tx(c => logEvent(c, g.id, req.userId, 'customer_cancelled', { meta: { stage: g.status } }));
  const s = await closeGig(g.id, outcome, { decidedBy: 'rules', note: `Customer cancelled at stage ${g.status}` });
  if (g.helper_id) {
    const body = s.helperPayoutPaise ? `The customer cancelled. You get ${rupees(s.helperPayoutPaise)} for coming.` : 'The customer cancelled before you set off.';
    await notifyUsers([g.helper_id], { title: 'Quest cancelled', body, data: { type: 'cancelled', gigId: g.id } });
  }
  await respondGig(res, g.id, req.userId);
});

// Customer confirms the job is done: helper is paid.
router.post('/gigs/:id/done', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asCustomer(g, req.userId);
  needStatus(g, 'in_progress', 'awaiting_confirmation');
  await tx(c => logEvent(c, g.id, req.userId, 'customer_confirmed'));
  await closeGig(g.id, 'completed', { decidedBy: 'rules', note: 'Confirmed by customer' });
  await respondGig(res, g.id, req.userId);
});

// Customer: the helper never came. Allowed 30 minutes after the agreed time, only if the helper never checked in.
router.post('/gigs/:id/helper-no-show', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asCustomer(g, req.userId);
  if (g.status === 'arrived') fail(409, 'helper_checked_in', { message: 'The helper checked in at your pin. Use "Report a problem" if something is wrong.' });
  needStatus(g, 'matched', 'on_the_way');
  const from = g.scheduled_at && new Date(g.scheduled_at) > new Date(g.matched_at) ? g.scheduled_at : g.matched_at;
  const canReportAt = minutesFrom(from, RULES.helperLateMinutes);
  if (new Date() < canReportAt) fail(409, 'too_early', { canReportAt });
  await tx(c => logEvent(c, g.id, req.userId, 'helper_no_show_claim'));
  await closeGig(g.id, 'helper_no_show', { decidedBy: 'rules', note: 'Helper did not check in', strike: { userId: g.helper_id, reason: 'helper_no_show' } });
  await notifyUsers([g.helper_id], { title: 'Marked as no-show', body: 'You did not reach the customer in time. This counts as a strike.', data: { type: 'strike', gigId: g.id } });
  await respondGig(res, g.id, req.userId);
});

router.post('/gigs/:id/rate', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  const p = parse(z.object({ stars: z.number().int().min(1).max(5), comment: z.string().trim().max(500).optional() }), req.body);
  if (g.status !== 'done') fail(409, 'gig_not_done');
  const to = g.customer_id === req.userId ? g.helper_id : g.helper_id === req.userId ? g.customer_id : fail(404, 'gig_not_found');
  await tx(async c => {
    await c.query('INSERT INTO ratings (gig_id, from_user, to_user, stars, comment) VALUES ($1, $2, $3, $4, $5)',
      [g.id, req.userId, to, p.stars, p.comment ?? null]).catch(e => { if (e.code === '23505') fail(409, 'already_rated'); throw e; });
    if (to === g.helper_id) {
      await c.query(`UPDATE helpers SET rating = round(((rating * ratings_count) + $2) / (ratings_count + 1), 1),
          ratings_count = ratings_count + 1 WHERE user_id = $1`, [to, p.stars]);
    }
  });
  res.json({ ok: true });
});

// ---------- offers (helper side) ----------
router.get('/offers', requireUser, async (req, res) => {
  // Before accepting, a helper sees the job, the pay and how far it is: not the exact pin or the customer.
  const { rows } = await q(`SELECT o.gig_id, o.distance_m, o.expires_at, g.description, g.when_label, g.budget_paise,
       g.commission_paise, c.name_en AS category_name
     FROM gig_offers o JOIN gigs g ON g.id = o.gig_id JOIN categories c ON c.id = g.category
    WHERE o.helper_id = $1 AND o.status = 'pending' AND o.expires_at > now() AND g.status = 'posted'
    ORDER BY o.offered_at DESC`, [req.userId]);
  res.json(rows.map(r => ({
    gigId: r.gig_id, category: r.category_name, description: r.description, when: r.when_label,
    youGetPaise: r.budget_paise - r.commission_paise, distanceM: Math.round(r.distance_m / 100) * 100, expiresAt: r.expires_at,
  })));
});

router.post('/offers/:gigId/accept', requireUser, requireActive, async (req, res) => {
  const g = await loadGig(req.params.gigId);
  const { rows } = await q('SELECT accept_offer($1, $2) AS ok', [g.id, req.userId]);
  if (!rows[0].ok) fail(409, 'offer_gone', { message: 'Someone else took this one first, or the offer ran out.' });
  await tx(async c => {
    await c.query('UPDATE gigs SET start_code = $2, end_code = $3, matched_at = now() WHERE id = $1', [g.id, code4(), code4()]);
    await c.query('UPDATE helpers SET available = false WHERE user_id = $1', [req.userId]); // one job at a time
    await logEvent(c, g.id, req.userId, 'matched');
  });
  const { rows: losers } = await q(`SELECT helper_id FROM gig_offers WHERE gig_id = $1 AND status = 'lost'`, [g.id]);
  await notifyUsers(losers.map(r => r.helper_id), { title: 'Quest taken', body: 'Another helper took that one. More will come.', data: { type: 'taken', gigId: g.id } });
  console.log(`[match] gig ${g.id} matched; tell customer ${g.customer_id}`);
  await respondGig(res, g.id, req.userId);
});

router.post('/offers/:gigId/decline', requireUser, async (req, res) => {
  const g = await loadGig(req.params.gigId);
  await q(`UPDATE gig_offers SET status = 'declined' WHERE gig_id = $1 AND helper_id = $2 AND status = 'pending'`, [g.id, req.userId]);
  // If everyone in this wave said no, don't make the customer wait out the timer.
  const left = await one(`SELECT count(*)::int n FROM gig_offers WHERE gig_id = $1 AND status = 'pending' AND expires_at > now()`, [g.id]);
  if (left.n === 0 && g.status === 'posted') {
    await q(`UPDATE gig_offers SET expires_at = now() WHERE gig_id = $1 AND status = 'pending'`, [g.id]);
    await runWave(g.id);
  }
  res.json({ ok: true });
});

// Helper backs out after accepting: the gig goes back out. A strike once they had already set off.
router.post('/gigs/:id/withdraw', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asHelper(g, req.userId);
  needStatus(g, 'matched', 'on_the_way');
  await tx(async c => {
    await c.query(`UPDATE gigs SET status = 'posted', helper_id = NULL, start_code = NULL, end_code = NULL, matched_at = NULL,
        on_the_way_at = NULL, next_wave_at = NULL, updated_at = now() WHERE id = $1`, [g.id]);
    await c.query(`UPDATE gig_offers SET status = 'declined' WHERE gig_id = $1 AND helper_id = $2`, [g.id, req.userId]);
    // Helpers who lost the race (or let the offer run out) can be offered it again; only those who said no are skipped.
    await c.query(`DELETE FROM gig_offers WHERE gig_id = $1 AND status IN ('lost', 'expired', 'pending')`, [g.id]);
    await c.query('UPDATE gigs SET search_radius_m = 2000 WHERE id = $1', [g.id]);
    await c.query('UPDATE helpers SET available = true WHERE user_id = $1', [req.userId]);
    await logEvent(c, g.id, req.userId, 'helper_withdrew', { meta: { stage: g.status } });
    if (g.status === 'on_the_way') await addStrike(c, req.userId, g.id, 'withdrew_after_setting_off', 'rules');
  });
  await runWave(g.id);
  console.log(`[match] helper withdrew from gig ${g.id}; tell customer ${g.customer_id} we are finding someone else`);
  res.json({ ok: true, strike: g.status === 'on_the_way' });
});

router.post('/gigs/:id/on-the-way', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asHelper(g, req.userId);
  needStatus(g, 'matched');
  await tx(async c => {
    await c.query(`UPDATE gigs SET status = 'on_the_way', on_the_way_at = now(), updated_at = now() WHERE id = $1`, [g.id]);
    await logEvent(c, g.id, req.userId, 'on_the_way');
  });
  await respondGig(res, g.id, req.userId);
});

// Check-in only counts within RULES.arriveWithinM of the pin.
router.post('/gigs/:id/arrive', requireUser, async (req, res) => {
  const p = parse(z.object({ lat, lng, mockLocation: z.boolean().optional() }), req.body);
  const g = await loadGig(req.params.id);
  asHelper(g, req.userId);
  needStatus(g, 'matched', 'on_the_way');
  if (p.mockLocation) fail(400, 'mock_location', { message: 'Turn off location-faking apps to check in.' });
  const { d } = await one('SELECT ST_Distance(location, ST_MakePoint($2, $3)::geography)::int AS d FROM gigs WHERE id = $1', [g.id, p.lng, p.lat]);
  if (d > RULES.arriveWithinM) {
    await tx(c => logEvent(c, g.id, req.userId, 'check_in_refused', { lat: p.lat, lng: p.lng, distanceM: d }));
    fail(409, 'too_far', { distanceM: d, mustBeWithinM: RULES.arriveWithinM });
  }
  await tx(async c => {
    await c.query(`UPDATE gigs SET status = 'arrived', arrived_at = now(), arrival_distance_m = $2,
        on_the_way_at = COALESCE(on_the_way_at, now()), updated_at = now() WHERE id = $1`, [g.id, d]);
    await logEvent(c, g.id, req.userId, 'check_in', { lat: p.lat, lng: p.lng, distanceM: d });
  });
  console.log(`[gig] helper arrived for gig ${g.id}; tell customer ${g.customer_id}`);
  await respondGig(res, g.id, req.userId);
});

// Start: the customer's start code, or a photo at the spot for jobs where the customer is usually elsewhere.
router.post('/gigs/:id/start', requireUser, async (req, res) => {
  const p = parse(z.object({ code: z.string().regex(/^\d{4}$/).optional(), photoUploadId: z.string().optional() }), req.body);
  const g = await loadGig(req.params.id);
  asHelper(g, req.userId);
  needStatus(g, 'arrived');
  if (p.code) {
    const wrong = await one(`SELECT count(*)::int n FROM gig_events WHERE gig_id = $1 AND kind = 'start_code_wrong'`, [g.id]);
    if (wrong.n >= 5) fail(429, 'too_many_wrong_codes', { message: 'Ask the customer to read the code from their app, or report a problem.' });
    if (p.code !== g.start_code) {
      await tx(c => logEvent(c, g.id, req.userId, 'start_code_wrong'));
      fail(400, 'wrong_code', { attemptsLeft: 4 - wrong.n });
    }
    await tx(async c => {
      await c.query(`UPDATE gigs SET status = 'in_progress', started_at = now(), updated_at = now() WHERE id = $1`, [g.id]);
      await logEvent(c, g.id, req.userId, 'start_code_ok');
    });
  } else {
    if (g.start_mode !== 'photo') fail(400, 'code_required', { message: 'Ask the customer for the 4-digit start code.' });
    const up = await ownJobPhoto(p.photoUploadId, req.userId);
    await tx(async c => {
      await c.query(`UPDATE gigs SET status = 'in_progress', started_at = now(), updated_at = now() WHERE id = $1`, [g.id]);
      await logEvent(c, g.id, req.userId, 'start_photo', { uploadId: up });
    });
  }
  await respondGig(res, g.id, req.userId);
});

// Calls are made through the app. Until a masked-calling provider is connected, attempts are reported by the
// helper's app and stored as unverified.
router.post('/gigs/:id/call-attempt', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asHelper(g, req.userId);
  needStatus(g, 'matched', 'on_the_way', 'arrived');
  await tx(c => logEvent(c, g.id, req.userId, 'call_attempt', { verified: false, meta: { channel: 'app' } }));
  const n = await one(`SELECT count(*)::int n FROM gig_events WHERE gig_id = $1 AND kind = 'call_attempt' AND at >= COALESCE($2, '-infinity'::timestamptz)`, [g.id, g.arrived_at]);
  res.json({ callsSinceArrival: g.arrived_at ? n.n : 0 });
});

// Helper finished. With the customer's end code it closes at once; with a photo it waits up to 24 hours for the customer.
router.post('/gigs/:id/complete', requireUser, async (req, res) => {
  const p = parse(z.object({ code: z.string().regex(/^\d{4}$/).optional(), photoUploadId: z.string().optional() }), req.body);
  const g = await loadGig(req.params.id);
  asHelper(g, req.userId);
  needStatus(g, 'in_progress');
  if (p.code) {
    if (p.code !== g.end_code) fail(400, 'wrong_code');
    await tx(c => logEvent(c, g.id, req.userId, 'end_code_ok'));
    await closeGig(g.id, 'completed', { decidedBy: 'rules', note: 'End code entered' });
  } else {
    const up = await ownJobPhoto(p.photoUploadId, req.userId);
    await tx(async c => {
      await c.query(`UPDATE gigs SET status = 'awaiting_confirmation', helper_done_at = now(),
          auto_release_at = now() + make_interval(hours => $2), updated_at = now() WHERE id = $1`, [g.id, RULES.confirmHours]);
      await logEvent(c, g.id, req.userId, 'helper_done', { uploadId: up });
    });
    console.log(`[gig] helper finished gig ${g.id}; ask customer ${g.customer_id} to confirm within ${RULES.confirmHours} h`);
  }
  await respondGig(res, g.id, req.userId);
});

// Helper: the customer is not here. Paid the show-up fee automatically only with all the evidence.
router.post('/gigs/:id/customer-no-show', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asHelper(g, req.userId);
  needStatus(g, 'arrived');
  const waitUntil = minutesFrom(g.arrived_at, RULES.waitMinutes);
  const calls = await one(`SELECT count(*)::int n FROM gig_events WHERE gig_id = $1 AND kind = 'call_attempt' AND at >= $2`, [g.id, g.arrived_at]);
  const missing = [];
  if (!(g.arrival_distance_m <= RULES.arriveWithinM)) missing.push(`check in within ${RULES.arriveWithinM} m of the pin`);
  if (new Date() < waitUntil) missing.push(`wait until ${waitUntil.toISOString()}`);
  if (calls.n < RULES.minCallAttempts) missing.push(`call the customer through the app at least ${RULES.minCallAttempts} times (${calls.n} so far)`);
  await tx(c => logEvent(c, g.id, req.userId, 'customer_no_show_claim', { meta: { missing } }));
  if (missing.length) fail(409, 'not_enough_evidence', { missing, waitUntil, message: 'If you think this is wrong, report a problem and a person will review it.' });
  const s = await closeGig(g.id, 'customer_no_show', {
    decidedBy: 'rules', note: `Helper waited ${RULES.waitMinutes} min and called ${calls.n} times`,
    strike: { userId: g.customer_id, reason: 'customer_no_show' },
  });
  console.log(`[gig] customer ${g.customer_id} marked no-show on gig ${g.id}; refund ${rupees(s.customerRefundPaise)}`);
  await respondGig(res, g.id, req.userId);
});

// ---------- disputes ----------
router.post('/gigs/:id/disputes', requireUser, async (req, res) => {
  const p = parse(z.object({
    reason: z.enum(['no_show', 'bad_work', 'incomplete', 'overcharge', 'safety', 'other']),
    details: z.string().trim().min(10).max(2000),
    photoUploadIds: z.array(z.uuid()).max(5).default([]),
  }), req.body);
  const g = await loadGig(req.params.id);
  if (g.customer_id !== req.userId && g.helper_id !== req.userId) fail(404, 'gig_not_found');
  needStatus(g, 'arrived', 'in_progress', 'awaiting_confirmation');
  for (const id of p.photoUploadIds) {
    if (!(await one('SELECT 1 FROM uploads WHERE id = $1 AND owner_id = $2', [id, req.userId]))) fail(400, 'photo_not_found');
  }
  const d = await tx(async c => {
    const row = (await c.query(`INSERT INTO disputes (gig_id, raised_by, reason, details, upload_ids) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [g.id, req.userId, p.reason, p.details, p.photoUploadIds])).rows[0];
    await c.query(`UPDATE gigs SET status = 'disputed', auto_release_at = NULL, updated_at = now() WHERE id = $1`, [g.id]);
    await logEvent(c, g.id, req.userId, 'dispute_opened', { meta: { disputeId: row.id, reason: p.reason } });
    return row;
  });
  console.log(`[dispute] ${d.id} opened on gig ${g.id}; payment frozen until reviewed`);
  res.status(201).json({ disputeId: d.id, message: 'Payment is on hold. A person from ArcQuests will look at the timeline and photos.' });
});

// ---------- admin ----------
router.get('/admin/helpers', requireUser, requireAdmin, async (req, res) => {
  const pending = req.query.status !== 'all';
  const { rows } = await q(`SELECT h.user_id, u.name, u.phone, h.categories, h.id_verified, h.police_verified, h.jobs_done, h.rating,
      h.verified_by, h.verified_at, h.selfie_upload_id, u.suspended_until
      FROM helpers h JOIN users u ON u.id = h.user_id
      WHERE NOT $1 OR NOT h.id_verified OR (NOT h.police_verified AND h.categories && ARRAY(SELECT id FROM categories WHERE needs_police_check))
      ORDER BY u.created_at LIMIT 200`, [pending]);
  res.json(rows);
});

router.get('/admin/disputes', requireUser, requireAdmin, async (req, res) => {
  const status = req.query.status === 'resolved' ? 'resolved' : 'open';
  const { rows } = await q(`SELECT d.*, g.category, g.description, g.budget_paise, g.booking_fee_paise, g.customer_id, g.helper_id,
      g.arrival_distance_m, g.arrived_at, g.started_at, g.helper_done_at,
      (SELECT count(*)::int FROM gig_events e WHERE e.gig_id = g.id AND e.kind = 'call_attempt') AS call_attempts
      FROM disputes d JOIN gigs g ON g.id = d.gig_id WHERE d.status = $1 ORDER BY d.created_at LIMIT 100`, [status]);
  res.json(rows);
});

router.post('/admin/disputes/:id/resolve', requireUser, requireAdmin, async (req, res) => {
  const p = parse(z.object({
    refundPercent: z.union([z.literal(0), z.literal(50), z.literal(100)]),
    note: z.string().trim().min(5).max(1000),
    strikeUserId: z.string().optional(),
  }), req.body);
  if (!z.uuid().safeParse(req.params.id).success) fail(404, 'dispute_not_found');
  const d = await one(`SELECT * FROM disputes WHERE id = $1 AND status = 'open'`, [req.params.id]);
  if (!d) fail(404, 'dispute_not_found');
  const g = await loadGig(d.gig_id);
  if (p.strikeUserId && ![g.customer_id, g.helper_id].includes(p.strikeUserId)) fail(400, 'strike_must_be_customer_or_helper');
  const s = await closeGig(g.id, 'dispute_resolved', {
    decidedBy: req.userId, refundPercent: p.refundPercent, note: p.note,
    strike: p.strikeUserId ? { userId: p.strikeUserId, reason: `dispute_${d.reason}` } : undefined,
  });
  await tx(async c => {
    await c.query(`UPDATE disputes SET status = 'resolved', resolution = $2, refund_percent = $3, resolved_by = $4, resolved_at = now() WHERE id = $1`,
      [d.id, p.note, p.refundPercent, req.userId]);
    await logEvent(c, g.id, req.userId, 'dispute_resolved', { meta: { refundPercent: p.refundPercent } });
  });
  res.json({ ok: true, settlement: s });
});

router.post('/admin/helpers/:userId/verify', requireUser, requireAdmin, async (req, res) => {
  const p = parse(z.object({ idVerified: z.boolean().optional(), policeVerified: z.boolean().optional() }), req.body);
  const r = await one(`UPDATE helpers SET id_verified = COALESCE($2, id_verified), police_verified = COALESCE($3, police_verified)
      WHERE user_id = $1 RETURNING user_id, id_verified, police_verified`, [req.params.userId, p.idVerified ?? null, p.policeVerified ?? null]);
  if (!r) fail(404, 'not_a_helper');
  res.json(r);
});

router.post('/admin/users/:userId/unsuspend', requireUser, requireAdmin, async (req, res) => {
  const r = await one('UPDATE users SET suspended_until = NULL WHERE id = $1 RETURNING id', [req.params.userId]);
  if (!r) fail(404, 'user_not_found');
  res.json({ ok: true });
});

// ---------- live location ----------
// Shared only while the helper is on the way, and deleted when the gig closes.
router.post('/gigs/:id/location', requireUser, async (req, res) => {
  const p = parse(z.object({ lat, lng }), req.body);
  const r = await one(`INSERT INTO helper_locations (gig_id, helper_id, point)
      SELECT id, $2, ST_MakePoint($3, $4)::geography FROM gigs WHERE id = $1 AND helper_id = $2 AND status IN ('on_the_way', 'arrived')
      RETURNING at`, [req.params.id, req.userId, p.lng, p.lat]);
  if (!r) fail(409, 'not_on_the_way');
  res.json({ ok: true });
});

router.get('/gigs/:id/location', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  asCustomer(g, req.userId);
  const r = await one(`SELECT ST_Y(point::geometry) AS lat, ST_X(point::geometry) AS lng, at,
      ST_Distance(point, (SELECT location FROM gigs WHERE id = $1))::int AS distance_m
      FROM helper_locations WHERE gig_id = $1 ORDER BY at DESC LIMIT 1`, [g.id]);
  res.json(r ?? { lat: null, lng: null });
});

// ---------- uploads ----------
router.post('/uploads', requireUser, async (req, res) => {
  const p = parse(z.object({
    kind: z.enum(['avatar', 'id_proof', 'kitchen_photo', 'job_photo']),
    contentType: z.enum(storage.ALLOWED_TYPES),
  }), req.body);
  res.status(201).json(await storage.createUpload(req.userId, p.kind, p.contentType));
});

router.put('/uploads/:id/content', requireUser, express.raw({ type: storage.ALLOWED_TYPES, limit: storage.MAX_BYTES }), async (req, res) => {
  if (storage.DRIVER !== 'neon') fail(400, 'upload_directly_to_storage');
  if (!Buffer.isBuffer(req.body) || !req.body.length) fail(400, 'empty_file');
  const ok = await storage.putNeonContent(req.params.id, req.userId, req.get('content-type'), req.body);
  if (!ok) fail(404, 'upload_not_found');
  res.json({ ok: true });
});

router.get('/uploads/:id/content', requireUser, async (req, res) => {
  const up = await one('SELECT owner_id FROM uploads WHERE id = $1', [req.params.id]);
  // Owners and admins can open a file. Job photos can also be opened by the other side of that gig.
  let allowed = up && (up.owner_id === req.userId || admins().includes(req.userId));
  if (up && !allowed) {
    allowed = Boolean(await one(`SELECT 1 FROM gig_events e JOIN gigs g ON g.id = e.gig_id
        WHERE e.upload_id = $1 AND $2 IN (g.customer_id, g.helper_id)`, [req.params.id, req.userId]))
      // A customer can see the selfie of the helper on their gig.
      || Boolean(await one(`SELECT 1 FROM gigs g JOIN helpers h ON h.user_id = g.helper_id
        WHERE h.selfie_upload_id = $1 AND g.customer_id = $2`, [req.params.id, req.userId]));
  }
  if (!allowed) fail(404, 'upload_not_found');
  if (storage.DRIVER === 'b2') return res.json({ url: await storage.readUrl(req.params.id) });
  const blob = await storage.getNeonContent(req.params.id);
  if (!blob) fail(404, 'upload_not_found');
  res.type(blob.content_type).send(blob.bytes);
});

// ---------- errors ----------
router.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, details: err.details });
  if (err.status && err.message && err.status < 500) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'file_too_large' });
  if (err.code === '22P02') return res.status(404).json({ error: 'not_found' }); // malformed id in the URL
  console.error(err);
  res.status(500).json({ error: 'server_error' });
});
