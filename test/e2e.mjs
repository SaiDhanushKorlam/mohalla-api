// End-to-end check of the Mohalla API against a local Postgres + PostGIS (PGlite).
// Clerk is replaced by a header so we can act as different users.
import { mock } from 'node:test';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const API = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const db = await PGlite.create({ extensions: { postgis } });
const schema = fs.readFileSync(`${API}/db/schema.sql`, 'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '');
await db.exec(schema);
const sock = new PGLiteSocketServer({ db, port: 5433, host: '127.0.0.1' });
await sock.start();

process.env.DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
process.env.DB_POOL_MAX = '1';
process.env.PORT = '3999';
process.env.OFFER_SECONDS = '6';
process.env.WAVE_SIZE = '2';
process.env.STORAGE_DRIVER = 'neon';

mock.module('@clerk/express', {
  namedExports: {
    clerkMiddleware: () => (_req, _res, next) => next(),
    getAuth: req => ({ userId: req.get('x-test-user') || null }),
  },
});
await import(`${API}/src/server.js`);
await new Promise(r => setTimeout(r, 500));

const base = 'http://127.0.0.1:3999';
let fails = 0;
const call = async (user, method, path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
};
const check = (name, ok, extra) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`, ok ? '' : JSON.stringify(extra)); if (!ok) fails++; };

// Pin near 12th Main, Indiranagar (inside the pilot zone)
const G = { lat: 12.9784, lng: 77.6408 };

let r = await call(null, 'GET', '/health'); check('health', r.status === 200 && r.json.ok);
r = await call(null, 'GET', '/categories'); check('3 launch categories active', r.json.length === 3, r.json);
r = await call(null, 'GET', '/zones/check?lat=12.9784&lng=77.6408'); check('inside pilot zone', r.json.served === true);
r = await call(null, 'GET', '/zones/check?lat=19.07&lng=72.87'); check('Mumbai is coming soon', r.json.served === false);
r = await call(null, 'GET', '/quote?budgetPaise=50000'); check('quote ₹500', r.json.customerPaysPaise === 52900 && r.json.helperGetsPaise === 48500, r.json);
r = await call(null, 'GET', '/me'); check('me needs sign-in', r.status === 401);

// Three helpers sign up at different distances
const helpers = [['ramesh', 12.9820, ['queue', 'form']], ['meera', 12.9865, ['queue', 'hosp']], ['joseph', 12.9919, ['queue']]];
for (const [id, la, cats] of helpers) {
  r = await call(id, 'PUT', '/helper', { categories: cats, lat: la, lng: 77.6408, radiusM: 3000 });
  check(`helper ${id} registered`, r.status === 200, r.json);
  await call(id, 'PATCH', '/me', { name: id[0].toUpperCase() + id.slice(1) });
  await call(id, 'PATCH', '/helper/availability', { available: true });
}
r = await call('ramesh', 'GET', '/me'); check('helper home rounded to ~110 m', r.json.helper.lat === 12.982, r.json.helper);

// Unverified helpers get no offers. Admin step: verify them (done in SQL by an operator).
r = await call('asha', 'POST', '/gigs', { category: 'queue', description: 'Stand in passport office queue', when: 'Right now', landmark: '12th Main', ...G, budgetPaise: 50000 });
check('gig posted', r.status === 201, r.json);
check('nobody notified while all unverified', r.json.helpersNotified === 0, r.json);
const firstGig = r.json.gig.id;
await call('asha', 'POST', `/gigs/${firstGig}/cancel`);
await db.exec(`UPDATE helpers SET id_verified = true; UPDATE helpers SET police_verified = true WHERE user_id = 'meera'`);

// Validation and zone checks
r = await call('asha', 'POST', '/gigs', { category: 'queue', description: 'Too cheap', when: 'Now', ...G, budgetPaise: 5000 });
check('budget below floor refused', r.status === 400 && r.json.error === 'budget_below_floor', r.json);
r = await call('asha', 'POST', '/gigs', { category: 'queue', description: 'Queue in Mumbai', when: 'Now', lat: 19.07, lng: 72.87, budgetPaise: 50000 });
check('outside zone refused', r.status === 422, r.json);
r = await call('asha', 'POST', '/gigs', { category: 'paw', description: 'Walk my dog please', when: 'Now', ...G, budgetPaise: 50000 });
check('inactive category refused', r.status === 400 && r.json.error === 'category_not_available', r.json);

// The real flow
r = await call('asha', 'POST', '/gigs', { category: 'queue', description: 'Stand in passport office queue, call when 5th', when: 'Right now', landmark: '12th Main', ...G, budgetPaise: 50000 });
const gig = r.json.gig.id;
check('wave 1 reaches the 2 nearest', r.json.helpersNotified === 2, r.json);

r = await call('ramesh', 'GET', '/offers');
check('Ramesh sees the offer without the exact pin', r.json.length === 1 && r.json[0].youGetPaise === 48500 && r.json[0].distanceM === 400 && !('location' in r.json[0]), r.json);
r = await call('joseph', 'GET', '/offers'); check('Joseph (furthest) not offered yet', r.json.length === 0, r.json);

r = await call('meera', 'GET', `/gigs/${gig}`); check('helper cannot open a gig before accepting', r.status === 404);
r = await call('ramesh', 'POST', `/offers/${gig}/decline`); check('Ramesh declines', r.status === 200);

const t0 = Date.now();
do { await new Promise(res => setTimeout(res, 500)); r = await call('joseph', 'GET', '/offers'); } while (!r.json.length && Date.now() - t0 < 20000);
check(`wave 2 reaches Joseph after Meera's offer runs out (${Math.round((Date.now() - t0) / 1000)} s)`, r.json.length === 1, r.json);
r = await call('meera', 'POST', `/offers/${gig}/accept`); check('expired offer cannot be accepted', r.status === 409, r.json);
r = await call('joseph', 'POST', `/offers/${gig}/accept`);
check('Joseph accepts and sees the pin', r.status === 200 && r.json.status === 'matched' && r.json.location?.landmark === '12th Main', r.json);
r = await call('meera', 'POST', `/offers/${gig}/accept`); check('second accept loses', r.status === 409);

r = await call('asha', 'GET', `/gigs/${gig}`);
check('customer sees helper and fee', r.json.helper?.name === 'Joseph' && r.json.price.bookingFeePaise === 2900, r.json);

r = await call('joseph', 'POST', `/gigs/${gig}/location`, { lat: 12.985, lng: 77.6408 }); check('no live location before on-the-way', r.status === 409);
r = await call('joseph', 'POST', `/gigs/${gig}/on-the-way`); check('on the way', r.json.status === 'on_the_way', r.json);
r = await call('joseph', 'POST', `/gigs/${gig}/location`, { lat: 12.985, lng: 77.6408 }); check('live location sent', r.status === 200, r.json);
r = await call('asha', 'GET', `/gigs/${gig}/location`); check('customer sees distance', r.json.distance_m > 700 && r.json.distance_m < 800, r.json);
r = await call('ramesh', 'GET', `/gigs/${gig}/location`); check('others cannot track', r.status === 404);

r = await call('asha', 'POST', `/gigs/${gig}/done`); check('customer marks done', r.json.status === 'done', r.json);
const trail = await db.query('SELECT count(*)::int n FROM helper_locations'); check('live trail deleted', trail.rows[0].n === 0);
r = await call('asha', 'POST', `/gigs/${gig}/rate`, { stars: 5, comment: 'Called right on time' }); check('rated', r.status === 200, r.json);
r = await call('asha', 'POST', `/gigs/${gig}/rate`, { stars: 4 }); check('cannot rate twice', r.status === 409, r.json);
r = await call('joseph', 'GET', '/me'); check('helper stats updated', r.json.helper.jobs_done === 1 && Number(r.json.helper.rating) === 5, r.json.helper);
r = await call('joseph', 'GET', '/gigs/mine'); check('helper history', r.json.length === 1 && r.json[0].price.bookingFeePaise === undefined, r.json);

// Hospital gig goes only to the police-checked helper; requested helper gig goes only to that helper
await call('ramesh', 'PUT', '/helper', { categories: ['queue', 'hosp'], lat: 12.982, lng: 77.6408, radiusM: 3000 });
await call('joseph', 'PATCH', '/helper/availability', { available: true });
r = await call('asha', 'POST', '/gigs', { category: 'hosp', description: 'Night attendant after knee surgery', when: 'Tonight 8 pm', ...G, budgetPaise: 90000 });
const hosp = r.json.gig.id;
r = await call('ramesh', 'GET', '/offers'); check('hospital gig skips helper without police check', r.json.length === 0, r.json);
r = await call('meera', 'GET', '/offers'); check('hospital gig reaches police-checked Meera', r.json.some(o => o.gigId === hosp), r.json);
r = await call('meera', 'POST', `/offers/${hosp}/decline`);
r = await call('asha', 'GET', `/gigs/${hosp}`); check('everyone declined: next wave ran at once (no one left, still posted)', r.json.status === 'posted', r.json);
r = await call('asha', 'POST', '/gigs', { category: 'queue', description: 'Courier pickup with Joseph again', when: 'Today', ...G, budgetPaise: 30000, requestedHelperId: 'joseph' });
check('rebook goes only to Joseph', r.json.helpersNotified === 1, r.json);

// Uploads (Neon fallback driver)
r = await call('ramesh', 'POST', '/uploads', { kind: 'id_proof', contentType: 'image/png' }); check('upload created', r.status === 201, r.json);
const up = r.json.uploadId;
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
r = await call('ramesh', 'PUT', `/uploads/${up}/content`, png, { 'content-type': 'image/png' }); check('file stored', r.status === 200, r.json);
r = await call('meera', 'GET', `/uploads/${up}/content`); check("others cannot read someone's ID", r.status === 404);
r = await call('ramesh', 'GET', `/uploads/${up}/content`); check('owner reads it back', r.status === 200);
r = await call('ramesh', 'GET', '/uploads/not-a-uuid/content'); check('bad id is 404 not 500', r.status === 404, r);

r = await call('asha', 'POST', '/payments/order', { gigId: hosp }); check('payments off until keys are set', r.status === 501, r.json);

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
