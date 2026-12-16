import express from 'express';
import { z } from 'zod';
import { getAuth } from '@clerk/express';
import { q, one, tx } from './db.js';
import { quote } from './pricing.js';
import { runWave } from './matching.js';
import { notifyUsers } from './push.js';
import * as storage from './storage.js';
import * as payments from './payments.js';

export const router = express.Router();

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, code, details) { super(code); this.status = status; this.code = code; this.details = details; }
}
const fail = (status, code, details) => { throw new HttpError(status, code, details); };

function parse(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) fail(400, 'invalid_input', r.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

async function requireUser(req, res, next) {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: 'sign_in_required' });
  req.userId = userId;
  await q('INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [userId]);
  next();
}

const lat = z.number().min(6).max(38);   // India's bounding box
const lng = z.number().min(68).max(98);
const round3 = n => Math.round(n * 1000) / 1000; // about 110 m: we never store a helper's exact home

const GIG_COLS = `g.id, g.customer_id, g.category, c.name_en AS category_name, g.description, g.when_label, g.scheduled_at,
  g.landmark, ST_Y(g.location::geometry) AS lat, ST_X(g.location::geometry) AS lng, g.budget_paise, g.booking_fee_paise,
  g.commission_paise, g.status, g.helper_id, g.wave, g.created_at, g.updated_at,
  hu.name AS helper_name, h.rating AS helper_rating, h.jobs_done AS helper_jobs`;
const GIG_FROM = `FROM gigs g JOIN categories c ON c.id = g.category
  LEFT JOIN helpers h ON h.user_id = g.helper_id LEFT JOIN users hu ON hu.id = g.helper_id`;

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
    wave: r.wave,
    price: {
      budgetPaise: r.budget_paise,
      bookingFeePaise: isCustomer ? r.booking_fee_paise : undefined,
      helperGetsPaise: r.budget_paise - r.commission_paise,
    },
    // The exact pin and landmark are only for the customer and the helper who accepted.
    location: isCustomer || isHelper ? { lat: r.lat, lng: r.lng, landmark: r.landmark } : undefined,
    helper: r.helper_id ? { id: r.helper_id, name: r.helper_name, rating: Number(r.helper_rating), jobsDone: r.helper_jobs } : null,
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

// ---------- public ----------
router.get('/health', async (_req, res) => {
  await q('SELECT 1');
  res.json({ ok: true });
});

router.get('/categories', async (_req, res) => {
  const { rows } = await q('SELECT id, name_en, name_hi, floor_paise, unit, needs_police_check FROM categories WHERE active ORDER BY floor_paise');
  res.json(rows);
});

router.get('/zones/check', async (req, res) => {
  const p = parse(z.object({ lat: z.coerce.number().pipe(lat), lng: z.coerce.number().pipe(lng) }), req.query);
  const zone = await one('SELECT id, name FROM zones WHERE active AND ST_Covers(area, ST_MakePoint($1, $2)::geography)', [p.lng, p.lat]);
  res.json(zone ? { served: true, zone } : { served: false, message: 'Mohalla is coming to your area soon.' });
});

router.get('/quote', (req, res) => {
  const p = parse(z.object({ budgetPaise: z.coerce.number().int().positive() }), req.query);
  res.json(quote(p.budgetPaise));
});

// ---------- me ----------
router.get('/me', requireUser, async (req, res) => {
  const user = await one('SELECT id, name, phone, is_helper, pass_until FROM users WHERE id = $1', [req.userId]);
  const helper = await one(`SELECT categories, radius_m, available, id_verified, police_verified, rating, ratings_count, jobs_done,
      ST_Y(home::geometry) AS lat, ST_X(home::geometry) AS lng FROM helpers WHERE user_id = $1`, [req.userId]);
  res.json({ ...user, helper });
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
    categories: z.array(z.enum(cats)).min(1).max(8),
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
  res.json({ ok: true, note: 'You will get gig offers once your ID is verified.' });
});

router.patch('/helper/availability', requireUser, async (req, res) => {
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

// ---------- gigs (customer side) ----------
router.post('/gigs', requireUser, async (req, res) => {
  const p = parse(z.object({
    category: z.string(),
    description: z.string().trim().min(5).max(1000),
    when: z.string().trim().min(2).max(60),
    scheduledAt: z.iso.datetime({ offset: true }).optional(),
    landmark: z.string().trim().max(200).optional(),
    lat, lng,
    budgetPaise: z.number().int().positive(),
    requestedHelperId: z.string().optional(),
  }), req.body);

  const cat = await one('SELECT id, floor_paise FROM categories WHERE id = $1 AND active', [p.category]);
  if (!cat) fail(400, 'category_not_available');
  if (p.budgetPaise < cat.floor_paise) fail(400, 'budget_below_floor', { floorPaise: cat.floor_paise });

  const zone = await one('SELECT id FROM zones WHERE active AND ST_Covers(area, ST_MakePoint($1, $2)::geography)', [p.lng, p.lat]);
  if (!zone) fail(422, 'outside_service_area', { message: 'Mohalla is coming to your area soon.' });

  const price = quote(p.budgetPaise);
  const row = await one(`INSERT INTO gigs (customer_id, category, description, when_label, scheduled_at, landmark, location, zone_id,
        budget_paise, booking_fee_paise, commission_paise, requested_helper_id)
      VALUES ($1, $2, $3, $4, $5, $6, ST_MakePoint($7, $8)::geography, $9, $10, $11, $12, $13) RETURNING id`,
    [req.userId, p.category, p.description, p.when, p.scheduledAt ?? null, p.landmark ?? null, p.lng, p.lat, zone.id,
      price.budgetPaise, price.bookingFeePaise, price.commissionPaise, p.requestedHelperId ?? null]);

  const offered = await runWave(row.id); // first wave goes out straight away
  const gig = await loadGig(row.id);
  res.status(201).json({ gig: gigView(gig, req.userId), price, helpersNotified: offered.length });
});

router.get('/gigs/mine', requireUser, async (req, res) => {
  const { rows } = await q(`SELECT ${GIG_COLS} ${GIG_FROM} WHERE g.customer_id = $1 OR g.helper_id = $1
     ORDER BY g.created_at DESC LIMIT 50`, [req.userId]);
  res.json(rows.map(r => gigView(r, req.userId)));
});

router.get('/gigs/:id', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  if (g.customer_id !== req.userId && g.helper_id !== req.userId) fail(404, 'gig_not_found');
  res.json(gigView(g, req.userId));
});

router.post('/gigs/:id/cancel', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  if (g.customer_id !== req.userId) fail(404, 'gig_not_found');
  const r = await one(`UPDATE gigs SET status = 'cancelled', next_wave_at = NULL, updated_at = now()
      WHERE id = $1 AND status IN ('posted', 'matched') RETURNING status`, [g.id]);
  if (!r) fail(409, 'cannot_cancel_now');
  await q(`UPDATE gig_offers SET status = 'lost' WHERE gig_id = $1 AND status = 'pending'`, [g.id]);
  if (g.helper_id) await notifyUsers([g.helper_id], { title: 'Gig cancelled', body: `${g.category_name}: the customer cancelled.`, data: { type: 'cancelled', gigId: g.id } });
  res.json({ status: r.status });
});

router.post('/gigs/:id/done', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  if (g.customer_id !== req.userId) fail(404, 'gig_not_found');
  await tx(async c => {
    const r = await c.query(`UPDATE gigs SET status = 'done', updated_at = now() WHERE id = $1 AND status IN ('matched', 'on_the_way') RETURNING id`, [g.id]);
    if (!r.rowCount) fail(409, 'not_in_progress');
    await c.query('UPDATE helpers SET jobs_done = jobs_done + 1 WHERE user_id = $1', [g.helper_id]);
    await c.query(`UPDATE payments SET status = 'released', updated_at = now() WHERE gig_id = $1 AND status = 'held'`, [g.id]);
    await c.query('DELETE FROM helper_locations WHERE gig_id = $1', [g.id]); // live trail is not kept after the job
  });
  await notifyUsers([g.helper_id], { title: 'Job done', body: `₹${((g.budget_paise - g.commission_paise) / 100).toLocaleString('en-IN')} is on its way to you.`, data: { type: 'done', gigId: g.id } });
  res.json({ status: 'done' });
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

router.post('/offers/:gigId/accept', requireUser, async (req, res) => {
  const g = await loadGig(req.params.gigId);
  const { rows } = await q('SELECT accept_offer($1, $2) AS ok', [g.id, req.userId]);
  if (!rows[0].ok) fail(409, 'offer_gone', { message: 'Someone nearby took this one first, or the offer ran out.' });
  await q('UPDATE helpers SET available = false WHERE user_id = $1', [req.userId]); // one job at a time
  const { rows: losers } = await q(`SELECT helper_id FROM gig_offers WHERE gig_id = $1 AND status = 'lost'`, [g.id]);
  await notifyUsers(losers.map(r => r.helper_id), { title: 'Gig taken', body: 'Another helper took that one. More will come.', data: { type: 'taken', gigId: g.id } });
  console.log(`[match] gig ${g.id} matched; tell customer ${g.customer_id}`);
  res.json(gigView(await loadGig(g.id), req.userId));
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

router.post('/gigs/:id/on-the-way', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  if (g.helper_id !== req.userId) fail(404, 'gig_not_found');
  const r = await one(`UPDATE gigs SET status = 'on_the_way', updated_at = now() WHERE id = $1 AND status = 'matched' RETURNING status`, [g.id]);
  if (!r) fail(409, 'not_matched');
  res.json(r);
});

// Live location is shared only while the helper is on the way, and deleted when the job is done.
router.post('/gigs/:id/location', requireUser, async (req, res) => {
  const p = parse(z.object({ lat, lng }), req.body);
  const r = await one(`INSERT INTO helper_locations (gig_id, helper_id, point)
      SELECT id, $2, ST_MakePoint($3, $4)::geography FROM gigs WHERE id = $1 AND helper_id = $2 AND status = 'on_the_way'
      RETURNING at`, [req.params.id, req.userId, p.lng, p.lat]);
  if (!r) fail(409, 'not_on_the_way');
  res.json({ ok: true });
});

router.get('/gigs/:id/location', requireUser, async (req, res) => {
  const g = await loadGig(req.params.id);
  if (g.customer_id !== req.userId) fail(404, 'gig_not_found');
  const r = await one(`SELECT ST_Y(point::geometry) AS lat, ST_X(point::geometry) AS lng, at,
      ST_Distance(point, (SELECT location FROM gigs WHERE id = $1))::int AS distance_m
      FROM helper_locations WHERE gig_id = $1 ORDER BY at DESC LIMIT 1`, [g.id]);
  res.json(r ?? { lat: null, lng: null });
});

// ---------- payments ----------
router.post('/payments/order', requireUser, async (req, res) => {
  if (!payments.enabled) fail(501, 'payments_not_configured');
  const p = parse(z.object({ gigId: z.uuid() }), req.body);
  const g = await loadGig(p.gigId);
  if (g.customer_id !== req.userId) fail(404, 'gig_not_found');
  const amount = g.budget_paise + g.booking_fee_paise;
  const order = await payments.createOrder({ gigId: g.id, amountPaise: amount });
  await q('INSERT INTO payments (gig_id, provider_order_id, amount_paise) VALUES ($1, $2, $3)', [g.id, order.id, amount]);
  res.json({ orderId: order.id, amountPaise: amount, keyId: process.env.RAZORPAY_KEY_ID });
});

router.post('/payments/verify', requireUser, async (req, res) => {
  const p = parse(z.object({ orderId: z.string(), paymentId: z.string(), signature: z.string() }), req.body);
  if (!payments.verifyCheckout(p)) fail(400, 'bad_signature');
  await q(`UPDATE payments SET status = 'held', provider_payment_id = $2, updated_at = now()
     WHERE provider_order_id = $1 AND status = 'created'`, [p.orderId, p.paymentId]);
  res.json({ status: 'held' });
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
  if (!up || up.owner_id !== req.userId) fail(404, 'upload_not_found');
  if (storage.DRIVER === 'b2') return res.json({ url: await storage.readUrl(req.params.id) });
  const blob = await storage.getNeonContent(req.params.id);
  if (!blob) fail(404, 'upload_not_found');
  res.type(blob.content_type).send(blob.bytes);
});

// ---------- errors ----------
router.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, details: err.details });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'file_too_large' });
  if (err.code === '22P02') return res.status(404).json({ error: 'not_found' }); // malformed id in the URL
  console.error(err);
  res.status(500).json({ error: 'server_error' });
});
