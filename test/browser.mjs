// Real-browser end-to-end test: local Postgres+PostGIS, the ArcQuests server in DEV_AUTH mode,
// and headless Chrome as three people (customer, helper, admin) running whole gigs.
// Run: CHROME_PATH=/path/to/chrome npm run test:browser
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const API = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const FIX = `${API}/test/fixtures`;
const db = await PGlite.create({ extensions: { postgis } });
await db.exec(fs.readFileSync(`${API}/db/schema.sql`, 'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''));
await db.exec(fs.readFileSync(`${API}/db/migrations/002_proof_and_disputes.sql`, 'utf8'));
const sock = new PGLiteSocketServer({ db, port: 5434, host: '127.0.0.1' });
await sock.start();

const server = spawn('node', ['src/server.js'], {
  cwd: API,
  env: { ...process.env, DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5434/postgres', DB_POOL_MAX: '1', PORT: '4100',
    DEV_AUTH: '1', ADMIN_USER_IDS: 'boss', STORAGE_DRIVER: 'neon', OFFER_SECONDS: '60', WAVE_SIZE: '5' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });
await new Promise(r => setTimeout(r, 1500));

const BASE = 'http://127.0.0.1:4100/app/';
const LEAFLET = `${API}/node_modules/leaflet/dist`;
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
let fails = 0, passes = 0;
const check = (name, ok, extra = '') => { ok ? passes++ : fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + String(extra).slice(0, 2500)}`); };
const pageErrors = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function person(name) {
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions('http://127.0.0.1:4100', ['geolocation']);
  const p = await ctx.newPage();
  await p.setViewport({ width: 420, height: 900, isMobile: true });
  await p.setRequestInterception(true);
  p.on('request', r => {
    const u = r.url();
    // Serve the map library locally (the CDN is blocked from this test machine); skip fonts and map tiles.
    if (u.includes('cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/')) {
      const f = u.split('/dist/')[1];
      return r.respond({ status: 200, contentType: f.endsWith('.css') ? 'text/css' : 'application/javascript', body: fs.readFileSync(`${LEAFLET}/${f}`) });
    }
    if (/fonts\.(googleapis|gstatic)|tile\.openstreetmap/.test(u)) return r.respond({ status: 204, body: '' });
    r.continue();
  });
  p.on('pageerror', e => pageErrors.push(`${name}: ${e.message}`));
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push(`${name} console: ${m.text()}`); });
  await p.goto(BASE);
  await p.waitForSelector('#dv-name');
  await p.type('#dv-name', name);
  await p.click('#dv button');
  await p.waitForSelector('#m-phone');
  await p.type('#m-phone', '98450' + String(Math.floor(10000 + Math.random() * 89999)));
  await p.click('#mf button.btn');
  await p.waitForFunction(() => location.hash === '#home');
  await p.waitForFunction(() => document.querySelector('#app').innerText.includes('What do you need done'), { timeout: 10000 }).catch(() => {});
  return p;
}
const tap = (p, sel) => p.$eval(sel, el => { el.scrollIntoView({ block: 'center' }); el.click(); });
const text = p => p.evaluate(() => document.querySelector('#app').innerText);
const waitText = (p, s, ms = 20000) => p.waitForFunction(t => document.querySelector('#app').innerText.includes(t), { timeout: ms }, s).then(() => true, () => false);
const clickText = async (p, sel, s) => {
  const ok = await p.evaluate((sel, s) => { const el = [...document.querySelectorAll(sel)].find(e => e.innerText.includes(s) && !e.disabled); if (el) { el.click(); return true; } return false; }, sel, s);
  if (!ok) throw new Error(`no ${sel} with "${s}"`);
};

try {
  // ---------- helper signs up ----------
  const helper = await person('Ramesh');
  check('helper signed in, sees signboards', (await text(helper)).includes('What do you need done?'));
  await helper.goto(BASE + '#earn');
  await helper.waitForSelector('#hf');
  check('map loads in the helper setup', await helper.$('#h-map .leaflet-container, #h-map.leaflet-container') !== null);
  await helper.type('#h-upi', 'ramesh@okaxis');
  await clickText(helper, '#hf button', 'Start earning');
  check('after setup, helper lands on the selfie check', await waitText(helper, "Verify it's you"));
  check('no way to upload a photo from the gallery', await helper.evaluate(() => !document.querySelector('#app input[type=file]')));
  await tap(helper, '#v-go');
  check('consent needed before the camera opens', await waitText(helper, 'tick the box', 8000));
  await tap(helper, '#v-agree');
  await tap(helper, '#v-go');
  // Chrome's fake camera shows a test pattern, not a face: the server must refuse it.
  check('a picture with no face is refused', await waitText(helper, 'could not see your face', 30000),
    await helper.evaluate(() => document.querySelector('#v-err')?.innerText));
  check('each move is listed', (await helper.$$eval('#v-steps li', l => l.length)) === 4);

  // ---------- admin can still step in if something looks wrong ----------
  const admin = await person('Boss');
  await admin.goto(BASE + '#admin');
  check('admin sees the unverified helper', await waitText(admin, 'Helpers not verified yet (1)') && await waitText(admin, 'Has not done the selfie check yet'));
  await clickText(admin, 'button', 'Mark verified');
  check('helper verified', await waitText(admin, 'Everyone is verified'));

  // helper goes online
  await helper.goto(BASE + '#earn'); await helper.reload();
  await helper.waitForSelector('[data-act=toggle]');
  await clickText(helper, 'button', 'Go online');
  check('helper online', await waitText(helper, 'You are online'));

  // ---------- customer posts a gig ----------
  const cust = await person('Asha');
  await cust.type('#c-what', 'Help my mother fill her pension life certificate');
  await tap(cust, '#cf button');
  await cust.waitForSelector('#p-what');
  check('home text carries into the form', await cust.$eval('#p-what', t => t.value.startsWith('Help my mother')));
  await cust.$eval('#p-what', t => { t.value = ''; });
  check('policy table shows before paying', await waitText(cust, 'Before a helper accepts'));
  check('map pin is in the service area', await waitText(cust, 'We serve this spot'));
  await cust.type('#p-what', 'Help my mother fill her pension life certificate');
  await cust.type('#p-landmark', '12th Main, house 44');
  await tap(cust, '#p-pay');
  check('cannot post without ticking the policy', await waitText(cust, 'tick the refund policy', 3000));
  await tap(cust, '#p-agree');
  const payLabel = await cust.$eval('#p-pay', b => b.textContent);
  check('pay button shows the total', /Pay ₹508.50 and post/.test(payLabel), payLabel);
  await tap(cust, '#p-pay');
  await cust.waitForFunction(() => location.hash.startsWith('#gig-'), { timeout: 10000 });
  check('gig page: paid, finding a helper', await waitText(cust, 'Paid. Showing it to verified helpers'));
  const gigId = await cust.evaluate(() => location.hash.slice(5));

  // ---------- helper takes it ----------
  check('helper gets the offer', await waitText(helper, 'Take it, earn', 15000));
  await clickText(helper, 'button', 'Take it, earn');
  await helper.waitForFunction(() => location.hash.startsWith('#gig-'), { timeout: 10000 });
  check('helper sees customer name and phone', await waitText(helper, 'Asha') && (await text(helper)).includes('9845'));
  check('customer sees codes after match', await waitText(cust, 'Start code', 12000));
  const codes = await cust.$$eval('.codes b', bs => bs.map(b => b.textContent));
  check('two 4-digit codes', codes.length === 2 && codes.every(c => /^\d{4}$/.test(c)), codes);
  check('helper never sees the codes', !(await text(helper)).includes(codes[0]));

  await waitText(helper, "I'm on my way");
  await clickText(helper, 'button', "I'm on my way");
  await helper.waitForSelector('[data-act=arrive]');
  // Far away first: refused.
  const pin = await db.query(`SELECT ST_Y(location::geometry) lat, ST_X(location::geometry) lng FROM gigs WHERE id = $1`, [gigId]);
  const { lat, lng } = pin.rows[0];
  await helper.setGeolocation({ latitude: lat + 0.006, longitude: lng });
  await clickText(helper, 'button', "I've arrived");
  check('check-in refused 650 m away', await helper.waitForFunction(() => /Check-in works within 150 m/.test(document.querySelector('#toast').innerText), { timeout: 15000 }).then(() => true, () => false));
  await helper.setGeolocation({ latitude: lat + 0.0003, longitude: lng });
  await sleep(500);
  await clickText(helper, 'button', "I've arrived");
  check('checked in near the pin', await waitText(helper, 'Checked in 33 m from the pin') || await waitText(helper, 'm from the pin at'));
  check('customer told the helper arrived', await waitText(cust, 'checked in', 12000));

  await helper.type('#h-start', codes[0] === '1234' ? '4321' : '1234');
  await clickText(helper, 'button', 'Start with code');
  check('wrong code refused', await helper.waitForFunction(() => /not right/.test(document.querySelector('#toast').innerText), { timeout: 8000 }).then(() => true, () => false));
  await tap(helper, '#h-start', { clickCount: 3 }); await helper.type('#h-start', codes[0]);
  await clickText(helper, 'button', 'Start with code');
  check('job started', await waitText(helper, 'Finish the job'));
  await helper.type('#h-end', codes[1]);
  await clickText(helper, 'button', 'Finish with code');
  check('helper paid ₹', await waitText(helper, 'You were paid ₹'));
  check('customer sees done and settlement', await waitText(cust, 'helper paid ₹', 12000));
  await tap(cust, '[data-rate="5"]');
  check('customer rated', await cust.waitForFunction(() => /Thanks for rating/.test(document.querySelector('#toast').innerText), { timeout: 8000 }).then(() => true, () => false));
  const tl = await cust.evaluate(() => document.querySelector('details ul.ev').textContent);
  check('timeline shows check-in refused and codes', tl.includes('Check-in refused') && tl.includes('Started with the start code') && tl.includes('Finished with the end code'), tl);

  // ---------- second gig: photo proof, dispute, admin decides ----------
  await cust.goto(BASE + '#home');
  await cust.waitForSelector('[data-idea]');
  await tap(cust, '[data-idea="1"]');
  await cust.waitForSelector('#p-what');
  check('an idea fills in the form', await cust.$eval('#p-what', t => t.value.includes('fest pass queue')));
  await cust.$eval('#p-what', t => { t.value = ''; });
  await cust.type('#p-what', 'Stand in the RTO queue for licence renewal');
  await tap(cust, '#p-agree');
  await sleep(400);
  await tap(cust, '#p-pay');
  await cust.waitForFunction(() => location.hash.startsWith('#gig-'), { timeout: 10000 });
  const gig2 = await cust.evaluate(() => location.hash.slice(5));
  await helper.goto(BASE + '#earn');
  // Helper is still marked busy? Accepting set them offline; finishing put them back online.
  check('second offer arrives', await waitText(helper, 'Take it, earn', 15000));
  await clickText(helper, 'button', 'Take it, earn');
  await helper.waitForFunction(() => location.hash.startsWith('#gig-'), { timeout: 10000 });
  await waitText(helper, "I'm on my way");
  await clickText(helper, 'button', "I'm on my way");
  await helper.waitForSelector('[data-act=arrive]');
  await helper.setGeolocation({ latitude: lat + 0.0002, longitude: lng });
  await clickText(helper, 'button', "I've arrived");
  await helper.waitForSelector('#h-sphoto', { timeout: 25000 });
  check('queue job offers photo start', true);
  await (await helper.$('#h-sphoto')).uploadFile(`${FIX}/proof.png`);
  check('started with photo', await waitText(helper, 'Finish the job', 15000));
  await (await helper.$('#h-fphoto')).uploadFile(`${FIX}/proof.png`);
  check('proof sent, waiting for customer', await waitText(helper, 'Proof sent', 15000));
  check('customer sees proof and 24 h countdown', await waitText(cust, 'says it is done', 12000));
  await cust.waitForFunction(() => [...document.querySelectorAll('.thumbs img')].some(i => i.src.startsWith('blob:')), { timeout: 8000 }).then(() => check('proof photo visible to customer', true), () => check('proof photo visible to customer', false));
  await clickText(cust, 'button', 'Report a problem');
  await cust.waitForSelector('#mform textarea'); await sleep(150);
  await cust.select('#mform select', 'incomplete');
  await cust.type('#mform textarea', 'He left before my token number was called.');
  await clickText(cust, '#mform button', 'Send to ArcQuests');
  const held = await waitText(cust, 'Payment is on hold');
  check('dispute: payment on hold', held);
  check('helper sees it under review', await waitText(helper, 'A problem was reported', 12000));

  await admin.goto(BASE + '#admin'); await admin.reload();
  check('admin sees dispute with evidence', await waitText(admin, 'Open disputes (1)') && (await text(admin)).includes('Check-in distance'));
  await clickText(admin, 'button', 'Full timeline');
  await admin.waitForSelector('#modal ul.ev');
  check('admin timeline opens', (await admin.$eval('#modal', m => m.innerText)).includes('Problem reported'));
  await tap(admin, '#modal [data-close]');
  await clickText(admin, 'button', 'Decide');
  await admin.waitForSelector('#mform select[name=pct]'); await sleep(150);
  await admin.select('#mform select[name=pct]', '50');
  await admin.type('#mform textarea', 'Token not reached when he left; splitting.');
  await clickText(admin, '#mform button', 'Decide');
  const decided = await waitText(admin, 'No open disputes');
  check('admin decided', decided);
  const half = await waitText(cust, 'refunded', 25000) && (await text(cust)).includes('helper paid');
  check('customer gets half back', half);
  check('helper sees partial payment', await waitText(helper, 'You were paid', 12000));

  // ---------- third gig: customer cancels once helper is on the way ----------
  await cust.goto(BASE + '#post-form'); await cust.waitForSelector('#p-what');
  await cust.type('#p-what', 'Fill passport renewal form'); await tap(cust, '#p-agree'); await sleep(400);
  await tap(cust, '#p-pay'); await cust.waitForFunction(() => location.hash.startsWith('#gig-'), { timeout: 10000 });
  await helper.goto(BASE + '#earn');
  check('third offer arrives', await waitText(helper, 'Take it, earn', 15000));
  await clickText(helper, 'button', 'Take it, earn');
  await helper.waitForFunction(() => location.hash.startsWith('#gig-'), { timeout: 10000 });
  await waitText(helper, "I'm on my way");
  await clickText(helper, 'button', "I'm on my way");
  check('customer can cancel with ₹ back shown', await waitText(cust, 'Cancel, ₹', 12000));
  await cust.waitForFunction(() => document.querySelector('#app').innerText.includes('Helper on the way'), { timeout: 12000 }).catch(() => {});
  await clickText(cust, 'button', 'Cancel, ₹');
  await cust.waitForSelector('#mform'); await sleep(150);
  const cancelMsg = await cust.$eval('#mform', f => f.innerText);
  check('cancel explains the show-up payment', cancelMsg.includes('for coming'), cancelMsg);
  await clickText(cust, '#mform button', 'Cancel quest');
  check('cancelled with refund', await waitText(cust, 'refunded'));
  check('helper paid for coming', await waitText(helper, 'You were paid', 12000));

  // ---------- home lists ----------
  await cust.goto(BASE + '#home');
  check('home lists past quests', await waitText(cust, 'Past quests (3)'));
} catch (e) {
  check('test ran to the end', false, e.stack);
} finally {
  console.log('\nPage errors:', pageErrors.length ? pageErrors : 'none');
  if (/Error/.test(serverLog)) console.log('Server log errors:\n', serverLog.split('\n').filter(l => /rror/.test(l)).slice(0, 10).join('\n'));
  console.log(`\n${passes} passed, ${fails} failed`);
  await browser.close(); server.kill(); await sock.stop?.();
  process.exit(fails ? 1 : 0);
}
