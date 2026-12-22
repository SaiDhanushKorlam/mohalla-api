// End-to-end check of the arcquests API against a local Postgres + PostGIS (PGlite).
// Clerk is replaced by a header so we can act as different users; time is moved forward by editing timestamps.
// Run: npm run test:e2e
import { mock } from 'node:test';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const API = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const db = await PGlite.create({ extensions: { postgis } });
await db.exec(fs.readFileSync(`${API}/db/schema.sql`, 'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''));
await db.exec(fs.readFileSync(`${API}/db/migrations/002_proof_and_disputes.sql`, 'utf8'));
const sock = new PGLiteSocketServer({ db, port: 5433, host: '127.0.0.1' });
await sock.start();

Object.assign(process.env, {
  DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5433/postgres',
  DB_POOL_MAX: '1', PORT: '3999', OFFER_SECONDS: '6', WAVE_SIZE: '2', STORAGE_DRIVER: 'neon', ADMIN_USER_IDS: 'boss',
});
mock.module('@clerk/express', {
  namedExports: {
    clerkMiddleware: () => (_req, _res, next) => next(),
    getAuth: req => ({ userId: req.get('x-test-user') || null }),
  },
});
await import(`${API}/src/server.js`);
await new Promise(r => setTimeout(r, 500));

const base = 'http://127.0.0.1:3999';
let fails = 0, passes = 0;
const call = async (user, method, path, body, headers = {}) => {
  const raw = body instanceof Uint8Array;
  const res = await fetch(base + path, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
};
const check = (name, ok, extra) => {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`, ok ? '' : JSON.stringify(extra)?.slice(0, 600));
};
const sql = (s, p) => db.query(s, p);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, ms = 12000) => { const t = Date.now(); let v; do { v = await fn(); if (v) return v; await sleep(400); } while (Date.now() - t < ms); return v; };
const settlementOf = async id => (await sql('SELECT * FROM settlements WHERE gig_id = $1', [id])).rows[0];

const PIN = { lat: 12.9784, lng: 77.6408 };
const NEAR = { lat: 12.9788, lng: 77.6409 };   // ~45 m from the pin
const FAR = { lat: 12.9830, lng: 77.6408 };    // ~510 m away
const post = (who, extra = {}) => call(who, 'POST', '/gigs', {
  category: 'form', description: 'Help my mother fill her pension form', when: 'Right now', landmark: '12th Main, house 44',
  ...PIN, budgetPaise: 50000, acceptPolicy: true, ...extra,
});
async function jobPhoto(who) {
  const u = await call(who, 'POST', '/uploads', { kind: 'job_photo', contentType: 'image/jpeg' });
  await call(who, 'PUT', `/uploads/${u.json.uploadId}/content`, new Uint8Array([255, 216, 255, 1, 2, 3]), { 'content-type': 'image/jpeg' });
  return u.json.uploadId;
}
// Post a gig and have `helper` accept it.
async function matched(customer, helper, extra) {
  const r = await post(customer, extra);
  const id = r.json.gig.id;
  const offer = await waitFor(async () => (await call(helper, 'GET', '/offers')).json.find?.(o => o.gigId === id));
  if (!offer) throw new Error(`${helper} never got an offer for ${id}: ${JSON.stringify(r.json)}`);
  const a = await call(helper, 'POST', `/offers/${id}/accept`);
  if (a.status !== 200) throw new Error(`accept failed ${JSON.stringify(a.json)}`);
  return id;
}

// ---------- setup ----------
for (const [id, la] of [['ramesh', 12.9800], ['meera', 12.9830], ['joseph', 12.9870]]) {
  await call(id, 'PUT', '/helper', { categories: ['queue', 'form', 'hosp'], lat: la, lng: 77.6408, radiusM: 3000 });
  await call(id, 'PATCH', '/me', { name: id[0].toUpperCase() + id.slice(1) });
  await call(id, 'PATCH', '/helper/availability', { available: true });
}
let r = await call('ramesh', 'POST', '/admin/helpers/ramesh/verify', { idVerified: true });
check('only admins can verify helpers', r.status === 403, r.json);
for (const h of ['ramesh', 'meera', 'joseph']) await call('boss', 'POST', `/admin/helpers/${h}/verify`, { idVerified: true });
r = await call('boss', 'POST', '/admin/helpers/meera/verify', { policeVerified: true });
check('admin verifies helpers', r.json.police_verified === true, r.json);

// ---------- policy shown before paying ----------
r = await call(null, 'GET', '/policy/cancellation?budgetPaise=50000');
check('policy: ₹508.50 paid, ₹288 back (net of the gateway fee) once the helper is on the way', r.json.youPayPaise === 50850 && r.json.rows[2].youGetBackPaise === 28800, r.json);
r = await call(null, 'GET', '/policy/cancellation?budgetPaise=320000');
check('policy: show-up capped at ₹300 on a big gig', r.json.rows[2].helperGetsPaise === 30000, r.json);
r = await call('asha', 'POST', '/gigs', { category: 'form', description: 'Pension form', when: 'Now', ...PIN, budgetPaise: 50000 });
check('cannot post without accepting the refund policy', r.status === 400, r.json);

// ---------- 1. happy path with start and end codes ----------
let id = await matched('asha', 'ramesh');
r = await call('asha', 'GET', `/gigs/${id}`);
const codes = r.json.codes;
check('customer sees start and end codes', /^\d{4}$/.test(codes?.start) && /^\d{4}$/.test(codes?.end), r.json);
r = await call('ramesh', 'GET', `/gigs/${id}`);
check('helper never sees the codes', r.json.codes === undefined, r.json);
await call('ramesh', 'POST', `/gigs/${id}/on-the-way`);
r = await call('ramesh', 'POST', `/gigs/${id}/arrive`, FAR);
check('check-in refused 500 m away', r.status === 409 && r.json.error === 'too_far' && r.json.details.distanceM > 400, r.json);
r = await call('ramesh', 'POST', `/gigs/${id}/arrive`, { ...NEAR, mockLocation: true });
check('check-in refused with a fake-location app', r.status === 400, r.json);
r = await call('ramesh', 'POST', `/gigs/${id}/arrive`, NEAR);
check('check-in at the pin', r.json.status === 'arrived' && r.json.proof.arrivalDistanceM < 60, r.json);
r = await call('ramesh', 'POST', `/gigs/${id}/start`, { code: codes.start === '1111' ? '2222' : '1111' });
check('wrong start code refused', r.status === 400 && r.json.error === 'wrong_code', r.json);
r = await call('ramesh', 'POST', `/gigs/${id}/start`, { photoUploadId: await jobPhoto('ramesh') });
check('form help needs the code, not a photo', r.status === 400 && r.json.error === 'code_required', r.json);
r = await call('ramesh', 'POST', `/gigs/${id}/start`, { code: codes.start });
check('right start code starts the job', r.json.status === 'in_progress', r.json);
r = await call('ramesh', 'POST', `/gigs/${id}/complete`, { code: codes.end });
check('end code closes the job', r.json.status === 'done' && r.json.settlement.helper_payout_paise === 49150, r.json);
r = await call('asha', 'GET', `/gigs/${id}/timeline`);
const kinds = r.json.map(e => e.kind).join(',');
check('timeline records every step', ['posted', 'matched', 'on_the_way', 'check_in_refused', 'check_in', 'start_code_wrong', 'start_code_ok', 'end_code_ok', 'settled'].every(k => kinds.includes(k)), kinds);
r = await call('asha', 'POST', `/gigs/${id}/rate`, { stars: 5 });
check('customer rates', r.status === 200, r.json);

// ---------- 2. photo start, photo finish, customer confirms ----------
id = await matched('asha', 'ramesh', { category: 'queue', description: 'Stand in the RTO queue for licence renewal' });
await call('ramesh', 'POST', `/gigs/${id}/arrive`, NEAR);
r = await call('ramesh', 'POST', `/gigs/${id}/start`, { photoUploadId: await jobPhoto('ramesh') });
check('queue job starts with a photo at the spot', r.json.status === 'in_progress', r.json);
r = await call('ramesh', 'POST', `/gigs/${id}/complete`, {});
check('finishing without code or photo refused', r.status === 400, r.json);
const proofPhoto = await jobPhoto('ramesh');
r = await call('ramesh', 'POST', `/gigs/${id}/complete`, { photoUploadId: proofPhoto });
check('photo proof waits for the customer, 24 h', r.json.status === 'awaiting_confirmation' && r.json.confirmBy, r.json);
r = await call('asha', 'GET', `/uploads/${proofPhoto}/content`);
check('customer can see the proof photo', r.status === 200);
r = await call('neha', 'GET', `/uploads/${proofPhoto}/content`);
check('strangers cannot', r.status === 404);
r = await call('asha', 'POST', `/gigs/${id}/done`);
check('customer confirms, helper paid', r.json.status === 'done' && r.json.settlement.outcome === 'completed', r.json);

// ---------- 3. customer goes quiet: auto-release after 24 h ----------
id = await matched('asha', 'ramesh', { category: 'queue', description: 'Collect courier from post office' });
await call('ramesh', 'POST', `/gigs/${id}/arrive`, NEAR);
await call('ramesh', 'POST', `/gigs/${id}/start`, { photoUploadId: await jobPhoto('ramesh') });
await call('ramesh', 'POST', `/gigs/${id}/complete`, { photoUploadId: await jobPhoto('ramesh') });
await sql(`UPDATE gigs SET auto_release_at = now() - interval '1 minute' WHERE id = $1`, [id]);
let s = await waitFor(() => settlementOf(id));
check('no reply in 24 h: helper paid automatically', s?.outcome === 'completed' && s.helper_payout_paise === 49150, s);

// ---------- 4. cancellations by stage ----------
await sql(`UPDATE helpers SET available = false`); // nobody around
r = await post('asha');
id = r.json.gig.id;
r = await call('asha', 'POST', `/gigs/${id}/cancel`);
check('cancel before a helper accepts: everything back minus the gateway fee', r.json.settlement.customer_refund_paise === 49650, r.json);
await sql(`UPDATE helpers SET available = true`);

id = await matched('asha', 'ramesh');
r = await call('asha', 'POST', `/gigs/${id}/cancel`);
check('cancel after accept, before setting off: gig back, fee kept', r.json.settlement.customer_refund_paise === 48800 && r.json.settlement.helper_payout_paise === 0, r.json);
r = await call('ramesh', 'GET', '/me');
check('helper free again', r.json.helper.available === true, r.json.helper);

id = await matched('asha', 'ramesh');
await call('ramesh', 'POST', `/gigs/${id}/on-the-way`);
r = await call('asha', 'POST', `/gigs/${id}/cancel`);
check('cancel once helper is on the way: helper gets 40% (₹200)', r.json.settlement.helper_payout_paise === 20000 && r.json.settlement.customer_refund_paise === 28800, r.json);

id = await matched('asha', 'ramesh');
await call('ramesh', 'POST', `/gigs/${id}/arrive`, NEAR);
await call('ramesh', 'POST', `/gigs/${id}/start`, { code: (await call('asha', 'GET', `/gigs/${id}`)).json.codes.start });
r = await call('asha', 'POST', `/gigs/${id}/cancel`);
check('cannot cancel once the job started', r.status === 409, r.json);
await call('ramesh', 'POST', `/gigs/${id}/complete`, { code: (await call('asha', 'GET', `/gigs/${id}`)).json.codes.end });

// ---------- 5. customer not there ----------
id = await matched('ravi', 'ramesh');
await call('ramesh', 'POST', `/gigs/${id}/arrive`, NEAR);
r = await call('ramesh', 'POST', `/gigs/${id}/customer-no-show`);
check('no-show claim refused straight away, says what is missing', r.status === 409 && r.json.details.missing.length === 2, r.json);
await call('ramesh', 'POST', `/gigs/${id}/call-attempt`);
await call('ramesh', 'POST', `/gigs/${id}/call-attempt`);
await sql(`UPDATE gigs SET arrived_at = now() - interval '16 minutes' WHERE id = $1`, [id]);
await sql(`UPDATE gig_events SET at = now() - interval '5 minutes' WHERE gig_id = $1 AND kind = 'call_attempt'`, [id]);
r = await call('ramesh', 'POST', `/gigs/${id}/customer-no-show`);
check('after 15 min and 2 calls: helper gets ₹200, customer ₹288 back', r.json.status === 'customer_no_show' && r.json.settlement.helper_payout_paise === 20000 && r.json.settlement.customer_refund_paise === 28800, r.json);
r = await call('ravi', 'GET', '/me');
check('customer gets a strike', r.json.strikes_recent === 1, r.json);
r = await call('ravi', 'GET', `/gigs/${id}/timeline`);
check('calls marked as reported by the app, not verified', r.json.filter(e => e.kind === 'call_attempt').every(e => e.verified === false), r.json);

// ---------- 6. helper never comes ----------
id = await matched('neha', 'ramesh');
r = await call('neha', 'POST', `/gigs/${id}/helper-no-show`);
check('too early to report a no-show', r.status === 409 && r.json.error === 'too_early', r.json);
await sql(`UPDATE gigs SET matched_at = now() - interval '31 minutes' WHERE id = $1`, [id]);
r = await call('neha', 'POST', `/gigs/${id}/helper-no-show`);
check('helper no-show: everything back plus ₹50 credit', r.json.status === 'helper_no_show' && r.json.settlement.customer_refund_paise === 49650 && r.json.settlement.customer_credit_paise === 5000, r.json);
r = await call('ramesh', 'GET', '/me');
check('helper gets a strike', r.json.strikes_recent === 1, r.json);
r = await call('neha', 'GET', '/me');
check('customer has ₹50 credit', r.json.credit_paise === 5000, r.json);
await call('ramesh', 'PATCH', '/helper/availability', { available: true });

id = await matched('neha', 'meera');
r = await call('neha', 'GET', `/gigs/${id}`);
check('credit used on the next gig', (await call('neha', 'GET', '/me')).json.credit_paise === 0);
await call('meera', 'POST', `/gigs/${id}/arrive`, NEAR);
await sql(`UPDATE gigs SET matched_at = now() - interval '31 minutes' WHERE id = $1`, [id]);
r = await call('neha', 'POST', `/gigs/${id}/helper-no-show`);
check('cannot claim no-show after the helper checked in', r.status === 409 && r.json.error === 'helper_checked_in', r.json);
await call('meera', 'POST', `/gigs/${id}/start`, { code: r.status && (await call('neha', 'GET', `/gigs/${id}`)).json.codes.start });
await call('meera', 'POST', `/gigs/${id}/complete`, { code: (await call('neha', 'GET', `/gigs/${id}`)).json.codes.end });

// ---------- 7. helper backs out ----------
id = await matched('asha', 'joseph');
r = await call('joseph', 'POST', `/gigs/${id}/withdraw`);
check('withdraw before setting off: no strike, gig goes back out', r.json.strike === false && (await call('asha', 'GET', `/gigs/${id}`)).json.status === 'posted', r.json);
const again = await waitFor(async () => (await call('meera', 'GET', '/offers')).json.find?.(o => o.gigId === id) || (await call('ramesh', 'GET', '/offers')).json.find?.(o => o.gigId === id));
check('re-offered to someone else', Boolean(again));
await call('asha', 'POST', `/gigs/${id}/cancel`);
id = await matched('asha', 'joseph');
await call('joseph', 'POST', `/gigs/${id}/on-the-way`);
r = await call('joseph', 'POST', `/gigs/${id}/withdraw`);
check('withdraw after setting off: strike', r.json.strike === true, r.json);
await call('asha', 'POST', `/gigs/${id}/cancel`);

// ---------- 8. dispute, then admin decides ----------
id = await matched('ravi', 'meera', { category: 'queue', description: 'Queue at passport seva kendra' });
await call('meera', 'POST', `/gigs/${id}/arrive`, NEAR);
await call('meera', 'POST', `/gigs/${id}/start`, { photoUploadId: await jobPhoto('meera') });
await call('meera', 'POST', `/gigs/${id}/complete`, { photoUploadId: await jobPhoto('meera') });
r = await call('ravi', 'POST', `/gigs/${id}/disputes`, { reason: 'incomplete', details: 'She left before my token was called.' });
check('customer opens a dispute; payment frozen', r.status === 201, r.json);
await sql(`UPDATE gigs SET auto_release_at = now() - interval '1 minute' WHERE id = $1`, [id]);
await sleep(6000);
check('no auto-release while disputed', !(await settlementOf(id)));
r = await call('ravi', 'GET', '/admin/disputes');
check('only admins see disputes', r.status === 403);
r = await call('boss', 'GET', '/admin/disputes');
const disp = r.json.find(d => d.gig_id === id);
check('admin sees the dispute with evidence', disp && disp.arrival_distance_m < 60, r.json);
await sql(`INSERT INTO strikes (user_id, gig_id, reason, given_by) VALUES ('ravi', $1, 'test', 'test')`, [id]);
r = await call('boss', 'POST', `/admin/disputes/${disp.id}/resolve`, { refundPercent: 50, note: 'Token photo shows queue not finished; split.', strikeUserId: 'ravi' });
check('admin splits 50/50', r.json.settlement.customerRefundPaise === 23800 && r.json.settlement.helperPayoutPaise === 24575, r.json);

// ---------- 9. three strikes ----------
r = await call('ravi', 'GET', '/me');
check('third strike in 30 days suspends', r.json.strikes_recent === 3 && r.json.suspended_until, r.json);
r = await post('ravi');
check('suspended customer cannot post', r.status === 403 && r.json.error === 'account_suspended', r.json);
await call('boss', 'POST', '/admin/users/ravi/unsuspend');
r = await post('ravi');
check('admin can lift a suspension', r.status === 201, r.json);
await call('ravi', 'POST', `/gigs/${r.json.gig.id}/cancel`);

// ---------- open requests: no job type ----------
await call('priya', 'PUT', '/helper', { lat: 12.9790, lng: 77.6408, radiusM: 3000 });
await call('priya', 'PATCH', '/helper/availability', { available: true });
await call('boss', 'POST', '/admin/helpers/priya/verify', { idVerified: true });
r = await call('asha', 'POST', '/gigs', { description: 'Need 4 people to serve food at our housewarming', when: 'Sunday noon', ...PIN, budgetPaise: 80000, acceptPolicy: true });
check('post without a job type', r.status === 201 && r.json.gig.category === 'open', r.json);
id = r.json.gig.id;
const priyaOffer = await waitFor(async () => (await call('priya', 'GET', '/offers')).json.find?.(o => o.gigId === id));
check('a helper who picked no job types still gets open requests', !!priyaOffer, priyaOffer);
await call('asha', 'POST', `/gigs/${id}/cancel`);

// ---------- selfie check: real frames through the face model ----------
{
  const fs = await import('node:fs');
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const sample = req.resolve('@vladmandic/human').replace(/dist[\\/][^\\/]+$/, '') + 'assets/screenshot-faceid.jpg';
  const frame = 'data:image/jpeg;base64,' + fs.readFileSync(sample).toString('base64');
  await call('vikram', 'PUT', '/helper', { lat: 12.98, lng: 77.64 });
  r = await call('vikram', 'POST', '/helper/verify/start');
  check('selfie check hands out 4 moves, straight first', r.json.steps?.length === 4 && r.json.steps[0].step === 'center', r.json);
  const id = r.json.challengeId;
  r = await call('vikram', 'POST', '/helper/verify/finish', { challengeId: id, frames: [frame, frame, frame, frame] });
  // The same still photo four times: the face is real and centred, but it never turns or opens its mouth.
  check('a still photo cannot do the moves', r.status === 422 && ['no_turn', 'mouth_closed'].includes(r.json.error), r.json);
  r = await call('vikram', 'POST', '/helper/verify/finish', { challengeId: id, frames: [frame, frame, frame, frame] });
  check('a challenge cannot be reused', r.status === 400 && r.json.error === 'challenge_expired', r.json);
  r = await call('vikram', 'POST', '/helper/verify/start');
  r = await call('vikram', 'POST', '/helper/verify/finish', { challengeId: r.json.challengeId, frames: ['x'.repeat(200), frame, frame, frame] });
  check('a frame that is not a camera JPEG is refused', r.status === 400 && r.json.error === 'bad_frame', r.json);
  r = await call('vikram', 'GET', '/me');
  check('helper stays unverified', r.json.helper?.id_verified === false, r.json.helper);
}

// ---------- 10. nobody takes it in 30 minutes ----------
await sql(`UPDATE helpers SET available = false`);
r = await post('asha');
id = r.json.gig.id;
await sql(`UPDATE gigs SET created_at = now() - interval '31 minutes', next_wave_at = NULL WHERE id = $1`, [id]);
s = await waitFor(() => settlementOf(id));
check('expired after 30 min: everything back', s?.outcome === 'expired' && s.customer_refund_paise === 49650, s);

console.log(`\n${passes} passed, ${fails} failed`);
console.log(fails ? 'SOME FAILED' : 'ALL PASSED');
process.exit(fails ? 1 : 0);
