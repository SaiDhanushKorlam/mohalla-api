// ArcQuests web app. Plain JavaScript, no build step: served by the same server as the back end.
'use strict';
(() => {
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const app = $('#app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = p => '₹' + (p / 100).toLocaleString('en-IN', p % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {});
const time = d => new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
const dayTime = d => new Date(d).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const left = ms => { ms = Math.max(0, ms); const m = Math.floor(ms / 60000), s = Math.floor(ms % 60000 / 1000); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m}:${String(s).padStart(2, '0')}`; };

const ICON = {
  queue: '<circle cx="6" cy="7" r="2"/><circle cx="12" cy="7" r="2"/><circle cx="18" cy="7" r="2"/><path d="M3 20v-5a3 3 0 0 1 6 0v5M9 20v-5a3 3 0 0 1 6 0v5M15 20v-5a3 3 0 0 1 6 0v5"/>',
  hosp: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="M12 8v8M8 12h8"/>',
  form: '<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h5"/>',
  event: '<path d="M2 5c3 4 7 4 10 0c3 4 7 4 10 0"/><circle cx="6" cy="11" r="1.6"/><circle cx="12" cy="13" r="1.6"/><circle cx="18" cy="11" r="1.6"/><path d="M6 13v3M12 15v4M18 13v3"/>',
  tiffin: '<path d="M6 6h12v4H6zM6 10h12v4H6zM6 14h12v4a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2zM9 6V3h6v3"/>',
  paw: '<circle cx="8" cy="6.5" r="1.8"/><circle cx="16" cy="6.5" r="1.8"/><circle cx="4.8" cy="11.5" r="1.6"/><circle cx="19.2" cy="11.5" r="1.6"/><path d="M12 11c-3 0-5.5 3.5-5.5 6c0 2 2 2.6 5.5 1.6c3.5 1 5.5.4 5.5-1.6c0-2.5-2.5-6-5.5-6z"/>',
  book: '<path d="M3 5c3-1.2 6-1.2 9 1c3-2.2 6-2.2 9-1v14c-3-1.2-6-1.2-9 1c-3-2.2-6-2.2-9-1zM12 6v14"/>',
  car: '<path d="M3 16l2.2-6.2A2 2 0 0 1 7.1 8.5h9.8a2 2 0 0 1 1.9 1.3L21 16v3H3zM3 16h18"/><circle cx="7.5" cy="19" r="1.7"/><circle cx="16.5" cy="19" r="1.7"/>',
};
// Ideas shown on the home screen and landing page. Tapping one fills in the post form.
const IDEAS = [
  { img: 'housewarming', title: 'Serve food at our gruhapravesh', detail: 'Four people to help serve lunch for about 60 guests on Sunday, 11 am to 3 pm.', budget: 240000, price: '₹2,400 for four' },
  { img: 'queue', title: 'Hold our spot in the fest pass queue', detail: 'Stand in line at the gate from 7 am and call us when you are near the counter.', budget: 30000, price: '₹300' },
  { img: 'moving', title: 'Shift my hostel room to a PG', detail: 'Carry 8 boxes and a cycle down three floors and load them into an auto.', budget: 50000, price: '₹500' },
  { img: 'hospital', title: 'Stay the night with my roommate in hospital', detail: 'Sit with her in the ward and call me if the nurse needs anything. 9 pm to 7 am.', budget: 90000, price: '₹900' },
  { img: 'courier', title: 'Collect my parcel before the office shuts', detail: 'Pick up a parcel from the courier office by 6 pm and drop it at my hostel gate.', budget: 15000, price: '₹150' },
  { img: 'photos', title: "Take photos at my sister's birthday", detail: 'Two hours of photos and short videos at a small party at home.', budget: 70000, price: '₹700' },
];
let DRAFT = null; // { text, budget } carried from the home screen to the post form
const COLOR = { open: '#5f6a5c',  queue: '#a16207', hosp: '#1c1c1a', form: '#3b5bdb', event: '#c2410c', tiffin: '#4d7c0f', paw: '#a23b72', book: '#5b4bc4', car: '#475569' };
const ICON_OPEN = '<path d="M12 4v16M4 12h16"/>';
const ic = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${(k === 'open' ? ICON_OPEN : ICON[k]) || ICON_OPEN}</svg>`;

let CFG = null, ME = null, CATS = [];
let timers = [], maps = [], watchId = null, camStream = null;
const every = (fn, ms) => timers.push(setInterval(fn, ms));
function cleanup() {
  timers.forEach(clearInterval); timers = [];
  maps.forEach(m => m.remove()); maps = [];
  if (watchId !== null) { navigator.geolocation?.clearWatch(watchId); watchId = null; }
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
}

// ---------- talking to the back end ----------
const DEV_KEY = 'mohalla-dev-user';
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} } };

async function api(method, path, body, opts = {}) {
  const headers = {};
  if (CFG?.auth === 'dev') { const u = store.get(DEV_KEY); if (u) headers['x-dev-user'] = u; }
  else if (window.Clerk?.session) headers.Authorization = 'Bearer ' + await window.Clerk.session.getToken();
  let payload;
  if (body instanceof Blob) { payload = body; headers['content-type'] = body.type; }
  else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
  const res = await fetch(path, { method, headers, body: payload });
  if (opts.raw) return res;
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const e = new Error(data?.error || `HTTP ${res.status}`);
    Object.assign(e, { status: res.status, code: data?.error, details: data?.details });
    throw e;
  }
  return data;
}

// Plain-language messages for the back end's error codes.
const MSG = {
  sign_in_required: () => 'Please sign in again.',
  too_far: d => `You are ${d.distanceM} m from the pin. Check-in works within ${d.mustBeWithinM} m.`,
  mock_location: () => 'Turn off any location-faking app to check in.',
  wrong_code: d => d.attemptsLeft != null ? `That code is not right. ${d.attemptsLeft} tries left.` : 'That code is not right.',
  too_many_wrong_codes: d => d.message,
  code_required: d => d.message,
  not_enough_evidence: d => 'Not yet: ' + d.missing.join('; ') + '.',
  too_early: d => `You can report this from ${time(d.canReportAt)}.`,
  helper_checked_in: d => d.message,
  outside_service_area: d => d.message,
  budget_below_floor: d => `The lowest price for this job is ${rs(d.floorPaise)}.`,
  account_suspended: d => `Your account is paused until ${dayTime(d.until)} after 3 strikes.`,
  offer_gone: d => d.message,
  cannot_cancel_now: d => d.message,
  wrong_stage: () => 'This quest has moved on. Refreshing.',
  already_rated: () => 'You already rated this quest.',
  photo_not_found: () => 'That photo did not upload. Try again.',
  payments_not_configured: () => 'Payments are not set up on the server yet.',
  admins_only: () => 'Only ArcQuests admins can see this.',
  invalid_input: d => (d || []).map(i => i.message).join('. '),
};
const errText = e => (MSG[e.code] && MSG[e.code](e.details || {})) || e.details?.message || e.message || 'Something went wrong.';

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 4500);
}
async function act(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; }
  catch (e) { toast(errText(e)); if (e.code === 'wrong_stage') route(); throw e; }
}

function loadScript(src, attrs = {}) {
  return new Promise((ok, fail) => {
    if ($(`script[src="${src}"]`)) return ok();
    const s = document.createElement('script');
    s.src = src; s.async = true; s.crossOrigin = 'anonymous';
    Object.entries(attrs).forEach(([k, v]) => s.setAttribute(k, v));
    s.onload = ok; s.onerror = () => fail(new Error(`Could not load ${src}`));
    document.head.append(s);
  });
}

// ---------- modal ----------
function modal(html, onSubmit) {
  const m = $('#modal');
  m.innerHTML = `<div><form id="mform" class="stack">${html}</form></div>`;
  m.hidden = false;
  const close = () => { m.hidden = true; m.innerHTML = ''; };
  m.onclick = e => { if (e.target === m || e.target.closest('[data-close]')) close(); };
  $('#mform').onsubmit = async e => {
    e.preventDefault();
    const btn = e.submitter; if (btn) btn.disabled = true;
    try { await onSubmit(new FormData(e.target), e.target); close(); }
    catch (err) { const p = $('.err', m); if (p) p.textContent = errText(err); else toast(errText(err)); if (btn) btn.disabled = false; }
  };
  setTimeout(() => $('input,textarea,select,button', m)?.focus(), 30);
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#modal').hidden) { $('#modal').hidden = true; $('#modal').innerHTML = ''; } });

// ---------- photos ----------
async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise(r => c.toBlob(b => r(b || file), 'image/jpeg', 0.82));
  } catch { return file; }
}
async function upload(kind, file) {
  const blob = await shrink(file);
  const type = ['image/jpeg', 'image/png', 'image/webp'].includes(blob.type) ? blob.type : 'image/jpeg';
  const u = await api('POST', '/uploads', { kind, contentType: type });
  const body = blob.type === type ? blob : new Blob([blob], { type });
  if (/^https?:/.test(u.url)) {
    const r = await fetch(u.url, { method: 'PUT', headers: u.headers, body });
    if (!r.ok) throw new Error('Photo upload failed. Try again.');
  } else {
    await api('PUT', u.url, body);
  }
  return u.uploadId;
}
const photoCache = new Map();
async function photoUrl(id) {
  if (photoCache.has(id)) return photoCache.get(id);
  const res = await api('GET', `/uploads/${id}/content`, undefined, { raw: true });
  if (!res.ok) throw new Error('photo');
  const url = (res.headers.get('content-type') || '').includes('json') ? (await res.json()).url : URL.createObjectURL(await res.blob());
  photoCache.set(id, url);
  return url;
}
function hydratePhotos(root = app) {
  $$('img[data-photo]', root).forEach(img => {
    photoUrl(img.dataset.photo).then(u => { img.src = u; }).catch(() => { img.alt = 'Photo unavailable'; });
  });
}
const pickPhoto = (id, label, cls = 'btn ghost') =>
  `<label class="${cls} file-btn" for="${id}">${label}<input type="file" id="${id}" accept="image/*" capture="environment"></label>`;

// ---------- map ----------
function mapPicker(el, start, onMove, { draggable = true } = {}) {
  let pos = { ...start };
  if (!window.L) {
    el.innerHTML = `<p class="note" style="padding:12px">Map could not load. Use "Use my location" to set the pin.</p>`;
    return { set(p) { pos = p; onMove(pos); }, get: () => pos };
  }
  const map = L.map(el, { zoomControl: true }).setView([pos.lat, pos.lng], 15);
  maps.push(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
  const marker = L.marker([pos.lat, pos.lng], { draggable }).addTo(map);
  const move = ll => { pos = { lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6) }; marker.setLatLng(ll); onMove(pos); };
  if (draggable) { marker.on('dragend', () => move(marker.getLatLng())); map.on('click', e => move(e.latlng)); }
  return { set(p) { move({ lat: p.lat, lng: p.lng }); map.setView([p.lat, p.lng], 16); }, get: () => pos };
}
let lastFix = null; // most recent reading while travelling to a quest
const fix = p => ({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: Date.now() });
function readPosition(high) {
  return new Promise((ok, fail) => navigator.geolocation.getCurrentPosition(p => ok(fix(p)), fail,
    { enableHighAccuracy: high, timeout: high ? 12000 : 8000, maximumAge: high ? 10000 : 30000 }));
}
// A fresh precise reading first; then a coarser one; then the reading from the last minute of travel.
async function myPosition() {
  if (!navigator.geolocation) throw new Error('This phone or browser cannot share its location.');
  try { return await readPosition(true); } catch (e) {
    if (e.code === 1) throw new Error('Allow location access for ArcQuests to check in.');
    try { return await readPosition(false); } catch {
      if (lastFix && Date.now() - lastFix.at < 60000) return lastFix;
      throw new Error('Could not get your location. Try again outside or near a window.');
    }
  }
}

// ---------- shared pieces ----------
const STEP_NAMES = ['Paid', 'Matched', 'Coming', 'Here', 'Working', 'Done'];
const STEP_OF = { posted: 0, matched: 1, on_the_way: 2, arrived: 3, in_progress: 4, awaiting_confirmation: 4, disputed: 4, done: 6 };
const steps = (status, paid) => {
  const n = status === 'posted' && !paid ? -1 : STEP_OF[status] ?? -1;
  return `<div class="steps">${STEP_NAMES.map((w, i) => `<div class="${(i < 5 ? n >= i : n >= 6) ? 'on' : ''}">${w}</div>`).join('')}</div>`;
};
const LIVE = ['matched', 'on_the_way', 'arrived', 'in_progress', 'awaiting_confirmation', 'disputed'];
const CLOSED = ['done', 'cancelled', 'expired', 'customer_no_show', 'helper_no_show'];
const STATUS_TEXT = {
  customer: { posted: 'Finding a helper', matched: 'Helper assigned', on_the_way: 'Helper on the way', arrived: 'Helper has arrived', in_progress: 'Job in progress', awaiting_confirmation: 'Waiting for your OK', disputed: 'Under review', done: 'Done', cancelled: 'Cancelled', expired: 'No helper found', customer_no_show: 'You were marked not there', helper_no_show: 'Helper did not come' },
  helper: { posted: 'Open', matched: 'Yours: set off when ready', on_the_way: 'On your way', arrived: 'You have arrived', in_progress: 'Working', awaiting_confirmation: 'Waiting for the customer', disputed: 'Under review', done: 'Paid', cancelled: 'Cancelled', expired: 'Expired', customer_no_show: 'Customer was not there', helper_no_show: 'Marked as no-show' },
};
const EVENT_TEXT = {
  posted: 'Posted', matched: 'Helper accepted', on_the_way: 'Helper set off', check_in: 'Checked in', check_in_refused: 'Check-in refused',
  start_code_ok: 'Started with the start code', start_code_wrong: 'Wrong start code entered', start_photo: 'Started with a photo at the spot',
  call_attempt: 'Call to the customer (logged by the helper\'s app)', helper_done: 'Finished, proof photo uploaded', end_code_ok: 'Finished with the end code',
  customer_confirmed: 'Customer confirmed', auto_released: 'Paid automatically after 24 hours', customer_cancelled: 'Customer cancelled',
  helper_withdrew: 'Helper backed out', customer_no_show_claim: 'Helper reported the customer was not there', helper_no_show_claim: 'Customer reported the helper did not come',
  dispute_opened: 'Problem reported, payment on hold', dispute_resolved: 'ArcQuests decided the dispute', settled: 'Money settled',
};
const REASON = { incomplete: 'Job not finished', bad_work: 'Job done badly', no_show: 'No-show', overcharge: 'Asked for extra money', safety: 'Safety concern', other: 'Something else' };
const head = (cat, title, sub, amt) =>
  `<div class="gh" style="--c:${COLOR[cat] || '#2747d0'}"><i>${ic(cat)}</i><div><b>${esc(title)}</b><span>${esc(sub)}</span></div>${amt != null ? `<span class="amt">${rs(amt)}</span>` : ''}</div>`;
const gigRow = (g, role = g.role) => `<a class="gig lrow" href="#gig-${g.id}"><span class="thumb">${ic(g.category)}</span><span class="lbody"><span class="meta">${esc(g.when)} · ${esc(STATUS_TEXT[role][g.status] || g.status)}${g.status === 'posted' && !g.paid ? ' (not paid)' : ''}</span><span class="ltitle">${esc(g.description)}</span></span><span class="amt">${rs(role === 'helper' ? g.price.helperGetsPaise : g.price.budgetPaise)}</span></a>`;

async function timelineHtml(g) {
  const ev = await api('GET', `/gigs/${g.id}/timeline`);
  const items = ev.map(e => {
    let t = EVENT_TEXT[e.kind] || e.kind;
    if (e.distance_m != null) t += ` (${e.distance_m} m from the pin)`;
    return `<li><span>${esc(t)}${e.upload_id ? ` <img data-photo="${e.upload_id}" alt="Photo" style="width:64px;height:64px;object-fit:cover;border-radius:8px;vertical-align:middle">` : ''}</span><time>${time(e.at)}</time></li>`;
  }).join('');
  return { html: `<details><summary>What happened (${ev.length})</summary><ul class="ev">${items}</ul></details>`, events: ev };
}

function settlementText(s, role) {
  if (!s) return '';
  if (role === 'helper') return s.helper_payout_paise ? `You were paid ${rs(s.helper_payout_paise)}.` : 'No payment for this quest.';
  const parts = [];
  if (s.customer_refund_paise) parts.push(`${rs(s.customer_refund_paise)} refunded`);
  if (s.customer_credit_paise) parts.push(`${rs(s.customer_credit_paise)} credit added`);
  if (s.helper_payout_paise) parts.push(`helper paid ${rs(s.helper_payout_paise)}`);
  const refund = s.refund_status === 'pending' ? ' The refund is on its way.' : s.refund_status === 'failed' ? ' The refund failed; ArcQuests will retry.' : '';
  return (parts.join(', ') || 'Settled') + '.' + refund;
}

// Countdowns tick on their own, without redrawing the page.
setInterval(() => {
  $$('[data-until]').forEach(s => {
    const ms = new Date(s.dataset.until) - Date.now();
    s.textContent = left(ms);
    if (ms <= 0 && s.dataset.refresh && !s.dataset.fired) { s.dataset.fired = 1; route(); }
  });
}, 1000);

// ---------- payment ----------
async function pay(payment, gig) {
  if (!payment) return;
  await loadScript('https://checkout.razorpay.com/v1/checkout.js');
  await new Promise(done => {
    const rz = new window.Razorpay({
      key: payment.keyId, amount: payment.amountPaise, currency: 'INR', order_id: payment.orderId,
      name: 'ArcQuests', description: (gig.description || 'Quest').slice(0, 60),
      prefill: { name: ME.name || '', contact: ME.phone || '' }, theme: { color: '#1c1c1a' },
      handler: async r => {
        try {
          await api('POST', '/payments/verify', { orderId: r.razorpay_order_id, paymentId: r.razorpay_payment_id, signature: r.razorpay_signature });
          toast('Paid. Finding a helper near you…');
        } catch (e) { toast(errText(e)); }
        done();
      },
      modal: { ondismiss: () => { toast('Payment not finished. You can pay from the quest page.'); done(); } },
    });
    rz.on('payment.failed', r => toast(r.error?.description || 'Payment failed.'));
    rz.open();
  });
}

// =====================================================================
// Screens
// =====================================================================

// ---------- home: post a gig, see your gigs ----------
async function viewHome() {
  const gigs = (await api('GET', '/gigs/mine')).filter(g => g.role === 'customer');
  const live = gigs.filter(g => !CLOSED.includes(g.status));
  const past = gigs.filter(g => CLOSED.includes(g.status));
  app.innerHTML = `<div class="page">
    <div class="pagehead"><h1>What do you need done?</h1><p class="sub">Say it in your own words. A verified helper takes it, and is paid only when it's done.</p></div>
    ${ME.suspended_until ? `<p class="err">${esc(MSG.account_suspended({ until: ME.suspended_until }))}</p>` : ''}
    ${ME.credit_paise ? `<p class="safe">You have ${rs(ME.credit_paise)} credit. It is used on your next quest.</p>` : ''}
    <form class="compose" id="cf">
      <textarea id="c-what" maxlength="1000" rows="3" placeholder="e.g. Need two people to help serve food at our housewarming on Sunday"></textarea>
      <div class="between"><span class="note">You'll set the time, place and budget next.</span><button class="btn">Continue</button></div>
    </form>
    <div class="pagehead second"><h2>Ideas</h2><p class="sub">Things you could ask for. Tap one to start with it.</p></div>
    <div class="list">${IDEAS.map((x, i) => `
      <a class="lrow idea" href="#post" data-idea="${i}">
        <img class="thumb" src="img/ideas/${x.img}.svg" alt="" loading="lazy">
        <span class="lbody"><span class="meta">About ${esc(x.price)}</span><span class="ltitle">${esc(x.title)}</span><span class="desc">${esc(x.detail)}</span></span>
        <span class="btn ghost small">Use this</span>
      </a>`).join('')}</div>
    <div class="pagehead second"><h2>Your quests</h2><p class="sub">${live.length ? `${live.length} running` : 'Nothing running'}</p></div>
    <div class="list">${live.length ? live.map(g => gigRow(g)).join('') : '<p class="empty">Nothing yet. Describe what you need above to post your first quest.</p>'}</div>
    ${past.length ? `<details><summary>Past quests (${past.length})</summary><div class="list">${past.map(g => gigRow(g)).join('')}</div></details>` : ''}
  </div>`;
  $('#cf').onsubmit = e => {
    e.preventDefault();
    const t = $('#c-what').value.trim();
    if (t.length < 5) { toast('Say what you need in a few words.'); $('#c-what').focus(); return; }
    DRAFT = { text: t }; location.hash = '#post';
  };
  $$('[data-idea]').forEach(a => a.onclick = () => { const x = IDEAS[+a.dataset.idea]; DRAFT = { text: `${x.title}. ${x.detail}`, budget: x.budget }; });
  every(async () => {
    const fresh = (await api('GET', '/gigs/mine').catch(() => null))?.filter(g => g.role === 'customer');
    if (fresh && JSON.stringify(fresh.map(g => g.status)) !== JSON.stringify(gigs.map(g => g.status))) route();
  }, 8000);
}

// ---------- post a gig ----------
async function viewPost() {
  const floor = CATS.find(x => x.id === 'open')?.floor_paise || 10000;
  const draft = DRAFT || {}; DRAFT = null;
  const start = Math.max(floor, Math.min(draft.budget || 50000, 500000));
  app.innerHTML = `<form id="pf" class="grid2" novalidate>
    <section class="stack">
      <a href="#home" class="muted">← Back</a>
      <h1>Post a quest</h1>
      <label class="f">What do you need done?<textarea id="p-what" required minlength="5" maxlength="1000" placeholder="e.g. Stand in the passport office queue and call me when I'm 5th">${esc(draft.text || '')}</textarea></label>
      <label class="f">When?<select id="p-when"><option>Right now</option><option>Later today</option><option value="pick">Pick a date and time</option></select></label>
      <label class="f" id="p-at-wrap" hidden>Date and time<input type="datetime-local" id="p-at"></label>
      <div class="f"><b>Where? Drag the pin or tap the map</b><div id="p-map" class="map"></div>
        <div class="row"><button type="button" class="btn ghost small" id="p-loc">Use my location</button><span id="p-zone" class="note"></span></div></div>
      <label class="f">Landmark for the helper<input id="p-landmark" maxlength="200" placeholder="e.g. Gate 2, house 44, 3rd floor"></label>
    </section>
    <aside class="panel shadow">
      <label class="f"><span class="between"><span>Your budget</span><b class="big" id="p-bout">${rs(start)}</b></span>
        <input type="range" id="p-budget" min="${floor}" max="500000" step="1000" value="${start}"></label>
      <p class="note" id="p-keep"></p>
      <div class="pol"><b>If plans change</b><div id="p-pol"></div><p class="note" id="p-polnote"></p></div>
      ${ME.credit_paise ? `<p class="safe">Your ${rs(ME.credit_paise)} credit is used on this quest.</p>` : ''}
      <label class="check"><input type="checkbox" id="p-agree"> I have read the refund policy</label>
      <p class="safe">You pay now. ArcQuests holds the money, and the helper is paid only when the job is done. Helpers see the job, not your number, until one accepts.</p>
      <p class="err" id="p-err"></p>
      <button class="btn" id="p-pay">Pay and post</button>
    </aside></form>`;

  let pin = { ...CFG.mapCenter }, served = null, payAmount = 0;
  const zoneCheck = async () => {
    const z = await api('GET', `/zones/check?lat=${pin.lat}&lng=${pin.lng}`).catch(() => null);
    served = z?.served ?? null;
    $('#p-zone').textContent = z ? (z.served ? `✓ We serve this spot (${z.zone.name})` : z.message) : '';
  };
  const picker = mapPicker($('#p-map'), pin, p => { pin = p; zoneCheck(); });
  zoneCheck();
  $('#p-loc').onclick = async () => { try { picker.set(await myPosition()); } catch (e) { toast(e.message); } };
  $('#p-when').onchange = e => { $('#p-at-wrap').hidden = e.target.value !== 'pick'; };

  const drawPolicy = async () => {
    const b = +$('#p-budget').value;
    $('#p-bout').textContent = rs(b);
    const p = await api('GET', `/policy/cancellation?budgetPaise=${b}`);
    const q = await api('GET', `/quote?budgetPaise=${b}`);
    $('#p-keep').textContent = `Plus a ${rs(q.bookingFeePaise)} service fee (1.7%). The helper keeps ${rs(q.helperGetsPaise)} (98.3%).`;
    $('#p-pol').innerHTML = p.rows.map(r => `<div class="prow"><span>${esc(r.stage)}</span><b>${rs(r.youGetBackPaise)}${r.plusCreditPaise ? ` + ${rs(r.plusCreditPaise)} credit` : ''} back</b></div>`).join('');
    $('#p-polnote').textContent = p.note;
    payAmount = Math.max(0, p.youPayPaise - (ME.credit_paise || 0));
    $('#p-pay').textContent = `Pay ${rs(payAmount)} and post`;
  };
  let t; $('#p-budget').oninput = () => { $('#p-bout').textContent = rs(+$('#p-budget').value); clearTimeout(t); t = setTimeout(drawPolicy, 200); };
  drawPolicy();

  $('#pf').onsubmit = async e => {
    e.preventDefault();
    const err = $('#p-err'); err.textContent = '';
    const what = $('#p-what').value.trim();
    if (what.length < 5) { err.textContent = 'Say what you need in a few words.'; $('#p-what').focus(); return; }
    if (served === false) { err.textContent = 'ArcQuests does not serve that spot yet. Move the pin inside the area.'; return; }
    if (!$('#p-agree').checked) { err.textContent = 'Please read and tick the refund policy.'; return; }
    let when = $('#p-when').value, scheduledAt;
    if (when === 'pick') {
      const v = $('#p-at').value; if (!v) { err.textContent = 'Pick a date and time.'; return; }
      const d = new Date(v); if (d < new Date()) { err.textContent = 'Pick a time in the future.'; return; }
      scheduledAt = d.toISOString(); when = dayTime(d);
    }
    const btn = $('#p-pay'); btn.disabled = true;
    try {
      const r = await api('POST', '/gigs', {
        category: 'open', description: what, when, scheduledAt, landmark: $('#p-landmark').value.trim() || undefined,
        lat: pin.lat, lng: pin.lng, budgetPaise: +$('#p-budget').value, acceptPolicy: true,
      });
      ME = await api('GET', '/me');
      await pay(r.payment, r.gig);
      location.hash = `#gig-${r.gig.id}`;
    } catch (e2) { err.textContent = errText(e2); btn.disabled = false; }
  };
}

// ---------- one gig: customer or helper ----------
async function viewGig(id) {
  const g = await api('GET', `/gigs/${id}`);
  document.body.classList.toggle('earn', g.role === 'helper');
  if (g.role === 'helper') await helperGig(g); else await customerGig(g);
  hydratePhotos();
  // Keep it current while it is live; redraw only when something changed.
  const sig = x => [x.status, x.paid, x.helper?.id, x.wave, x.settlement?.outcome, x.proof?.arrivedAt].join('|');
  const before = sig(g);
  every(async () => {
    if (!$('#modal').hidden || document.activeElement?.matches('input,textarea,select')) return;
    const fresh = await api('GET', `/gigs/${id}`).catch(() => null);
    if (fresh && sig(fresh) !== before) route();
  }, 5000);
}

async function customerGig(g) {
  const { html: tl, events } = await timelineHtml(g);
  const policy = await api('GET', `/policy/cancellation?budgetPaise=${g.price.budgetPaise}`);
  const refundRow = { posted: 0, matched: 1, on_the_way: 2, arrived: 2 }[g.status];
  const first = (g.helper?.name || 'the helper').split(' ')[0];
  const canReportAt = g.proof.matchedAt ? new Date(Math.max(new Date(g.scheduledAt || 0), new Date(g.proof.matchedAt)) + CFG.rules.helperLateMinutes * 60000) : null;
  const proofPhotos = events.filter(e => e.kind === 'helper_done' && e.upload_id).map(e => e.upload_id);
  const lines = [];
  if (g.status === 'posted' && !g.paid) lines.push(`<p class="done">Payment not finished. Matching starts once you pay.</p><button class="btn" data-act="pay">Pay ${rs(g.price.budgetPaise + g.price.bookingFeePaise)} now</button>`);
  if (g.status === 'posted' && g.paid) lines.push(`<p class="safe">Paid. Showing it to verified helpers near you${g.wave ? ` (round ${g.wave})` : ''}…</p>`);
  if (g.codes) lines.push(`<div class="codes">
      <div class="${['in_progress', 'awaiting_confirmation', 'disputed'].includes(g.status) ? 'off' : ''}"><b>${g.codes.start}</b><span>Start code: tell the helper when they arrive</span></div>
      <div><b>${g.codes.end}</b><span>End code: tell them only when the job is done</span></div></div>`);
  if (g.helper) lines.push(`<div class="who">${g.helper.photo ? `<img class="av" data-photo="${esc(g.helper.photo)}" alt="Photo of ${esc(g.helper.name || 'your helper')}">` : `<span class="av">${esc((g.helper.name || '?')[0])}</span>`}<div><b>${esc(g.helper.name || 'Your helper')}</b><div class="note">★ ${g.helper.rating || 'new'} · ${g.helper.jobsDone} jobs${g.helper.phone ? ` · <a href="tel:${esc(g.helper.phone)}">${esc(g.helper.phone)}</a>` : ''}</div></div></div>`);
  if (g.status === 'on_the_way') lines.push(`<p class="note" id="c-dist">Finding where they are…</p>`);
  if (g.status === 'arrived') lines.push(`<p class="safe">${esc(first)} checked in ${g.proof.arrivalDistanceM} m from your pin at ${time(g.proof.arrivedAt)}.</p>`);
  if (g.status === 'awaiting_confirmation') lines.push(`<p class="safe">${esc(first)} says it is done. Check the work. If you do nothing, they are paid in <span data-until="${g.confirmBy}" data-refresh="1">${left(new Date(g.confirmBy) - Date.now())}</span>.</p>${proofPhotos.length ? `<div class="thumbs">${proofPhotos.map(p => `<img data-photo="${p}" alt="Proof photo">`).join('')}</div>` : ''}`);
  if (g.status === 'disputed') lines.push(`<p class="done">You or the helper reported a problem. Payment is on hold while ArcQuests checks the record. You'll see the decision here.</p>`);
  if (g.settlement) lines.push(`<p class="done">${esc(settlementText(g.settlement, 'customer'))}</p>`);

  const btns = [];
  if (['in_progress', 'awaiting_confirmation'].includes(g.status)) btns.push(`<button class="btn" data-act="confirm">Confirm, pay ${esc(first)} ${rs(g.price.helperGetsPaise)}</button>`);
  if (refundRow != null) btns.push(`<button class="btn ghost" data-act="cancel">Cancel, ${rs(policy.rows[refundRow].youGetBackPaise)} back</button>`);
  if (['arrived', 'in_progress', 'awaiting_confirmation'].includes(g.status)) btns.push(`<button class="btn ghost" data-act="report">Report a problem</button>`);
  if (['matched', 'on_the_way'].includes(g.status) && canReportAt) {
    btns.push(Date.now() >= canReportAt
      ? `<button class="btn danger" data-act="noshow">${esc(first)} never came</button>`
      : `<span class="note">Not here by ${time(canReportAt)}? You can report a no-show then and get everything back plus ₹50.</span>`);
  }
  if (g.status === 'done' && g.helper) btns.push(`<span class="stars" role="group" aria-label="Rate ${esc(first)}">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-rate="${n}" aria-label="${n} stars">★</button>`).join('')}</span>`);

  app.innerHTML = `<div class="grid2"><section class="panel shadow">
      <a href="#home" class="muted">← Your quests</a>
      ${head(g.category, g.description, `${g.when}${g.location?.landmark ? ' · ' + g.location.landmark : ''}`, g.price.budgetPaise)}
      <div class="between"><h2>${esc(STATUS_TEXT.customer[g.status])}</h2></div>
      ${steps(g.status, g.paid)}
      ${lines.join('')}
      ${btns.length ? `<div class="row">${btns.join('')}</div>` : ''}
      ${tl}
    </section>
    <aside class="panel"><h3>Where</h3><div id="g-map" class="map small"></div>
      <p class="note">You paid ${rs(g.price.budgetPaise + (g.price.bookingFeePaise || 0))}. The helper gets ${rs(g.price.helperGetsPaise)}.</p></aside></div>`;
  if (g.location) mapPicker($('#g-map'), g.location, () => {}, { draggable: false });

  if (g.status === 'on_the_way') {
    const showDist = async () => {
      const l = await api('GET', `/gigs/${g.id}/location`).catch(() => null);
      const el = $('#c-dist'); if (!el) return;
      el.textContent = l?.distance_m != null ? `${first} is about ${l.distance_m < 1000 ? l.distance_m + ' m' : (l.distance_m / 1000).toFixed(1) + ' km'} away (${time(l.at)}).` : `${first} has set off.`;
    };
    showDist(); every(showDist, 15000);
  }

  app.onclick = async e => {
    const b = e.target.closest('[data-act],[data-rate]'); if (!b) return;
    const a = b.dataset.act;
    if (a === 'pay') { const p = await act(() => api('POST', `/gigs/${g.id}/pay`)); await pay(p, g); route(); }
    if (a === 'confirm') modal(`<h2>Pay ${esc(first)}?</h2><p>${rs(g.price.helperGetsPaise)} goes to ${esc(first)}. Only confirm if the job is done.</p><div class="row"><button class="btn">Yes, the job is done</button><button type="button" class="btn ghost" data-close>Not yet</button></div>`,
      async () => { await api('POST', `/gigs/${g.id}/done`); toast(`${first} has been paid.`); route(); });
    if (a === 'cancel') {
      const r = policy.rows[refundRow];
      modal(`<h2>Cancel this quest?</h2><p>You get ${rs(r.youGetBackPaise)} back.${r.helperGetsPaise ? ` ${esc(first)} gets ${rs(r.helperGetsPaise)} for coming.` : ''}</p><p class="err"></p><div class="row"><button class="btn danger">Cancel quest</button><button type="button" class="btn ghost" data-close>Keep it</button></div>`,
        async () => { await api('POST', `/gigs/${g.id}/cancel`); toast('Cancelled.'); route(); });
    }
    if (a === 'report') reportProblem(g);
    if (a === 'noshow') modal(`<h2>${esc(first)} never came?</h2><p>You get ${rs(policy.rows[4].youGetBackPaise)} back plus ₹50 credit, and ${esc(first)} gets a strike.</p><p class="err"></p><div class="row"><button class="btn danger">Report no-show</button><button type="button" class="btn ghost" data-close>Wait a bit more</button></div>`,
      async () => { await api('POST', `/gigs/${g.id}/helper-no-show`); ME = await api('GET', '/me'); toast('Refund on its way.'); route(); });
    if (b.dataset.rate) {
      const n = +b.dataset.rate;
      $$('[data-rate]').forEach(x => x.setAttribute('aria-pressed', +x.dataset.rate <= n));
      await act(() => api('POST', `/gigs/${g.id}/rate`, { stars: n }), 'Thanks for rating.').catch(() => {});
    }
  };
}

function reportProblem(g) {
  modal(`<h2>Report a problem</h2>
    <p>Payment stays on hold while a person from ArcQuests checks the timeline, check-in and photos.</p>
    <label class="f">What went wrong?<select name="reason">
      <option value="incomplete">Job not finished</option><option value="bad_work">Job done badly</option>
      <option value="no_show">${g.role === 'helper' ? 'Customer was not there' : 'They did not really come'}</option>
      <option value="overcharge">Asked for extra money</option><option value="safety">Safety concern</option><option value="other">Something else</option></select></label>
    <label class="f">What happened?<textarea name="details" required minlength="10" placeholder="A few lines in your own words"></textarea></label>
    <label class="f">Photo (optional)<input type="file" name="photo" accept="image/*"></label>
    <p class="err"></p>
    <div class="row"><button class="btn">Send to ArcQuests</button><button type="button" class="btn ghost" data-close>Close</button></div>`,
  async fd => {
    const details = String(fd.get('details') || '').trim();
    if (details.length < 10) throw Object.assign(new Error('Please write at least a sentence.'), {});
    const f = fd.get('photo');
    const ids = f && f.size ? [await upload('job_photo', f)] : [];
    await api('POST', `/gigs/${g.id}/disputes`, { reason: fd.get('reason'), details, photoUploadIds: ids });
    toast('Sent. Payment is on hold until ArcQuests decides.');
    route();
  });
}

async function helperGig(g) {
  const { html: tl, events } = await timelineHtml(g);
  const cust = g.customer?.name || 'the customer';
  const callsSinceArrival = g.proof.arrivedAt ? events.filter(e => e.kind === 'call_attempt' && new Date(e.at) >= new Date(g.proof.arrivedAt)).length : 0;
  const waited = g.waitUntil && Date.now() >= new Date(g.waitUntil);
  const callBtn = g.customer?.phone
    ? `<a class="btn ghost" data-act="call" href="tel:${esc(g.customer.phone)}">Call ${esc(cust)}</a>`
    : `<button class="btn ghost" data-act="call">Log a call to ${esc(cust)}</button>`;
  const lines = [];
  if (LIVE.includes(g.status)) lines.push(`<div class="who"><span class="av">${esc(cust[0])}</span><div><b>${esc(cust)}</b><div class="note">${g.customer?.phone ? esc(g.customer.phone) : 'No phone number added'}</div></div></div>`);
  if (g.location) lines.push(`<p class="note">${esc(g.location.landmark || 'No landmark given')} · <a href="https://www.openstreetmap.org/?mlat=${g.location.lat}&mlon=${g.location.lng}#map=18/${g.location.lat}/${g.location.lng}" target="_blank" rel="noopener">Open in maps</a></p>`);

  const btns = [];
  if (g.status === 'matched') btns.push(`<button class="btn" data-act="go">I'm on my way</button><button class="btn ghost" data-act="withdraw">I can't make it</button>`);
  if (g.status === 'on_the_way') {
    btns.push(`<button class="btn" data-act="arrive">I've arrived</button><button class="btn ghost" data-act="withdraw">I can't make it (strike)</button>`);
    lines.push(`<p class="note">Check-in only works within ${CFG.rules.arriveWithinM} m of the customer's pin. Your location is shared with them while you travel.</p>`);
  }
  if (g.status === 'arrived') {
    lines.push(`<p class="safe">Checked in ${g.proof.arrivalDistanceM} m from the pin at ${time(g.proof.arrivedAt)}.</p>`);
    lines.push(`<div class="stack"><b>Start the job</b>
      <div class="code-in"><input id="h-start" inputmode="numeric" maxlength="4" autocomplete="off" aria-label="Start code" placeholder="0000"><button class="btn" data-act="start">Start with code</button>
      ${g.startMode === 'photo' ? pickPhoto('h-sphoto', 'Or photo at the spot') : ''}</div>
      <p class="note">${g.startMode === 'photo' ? 'If the customer is not at the spot, a photo taken there also works.' : 'Ask the customer for the 4-digit start code in their app.'}</p></div>`);
    lines.push(`<div class="pol"><b>Customer not here?</b>
      <span>Wait: ${waited ? 'done' : `<span data-until="${g.waitUntil}" data-refresh="1">${left(new Date(g.waitUntil) - Date.now())}</span> left`} · Calls since arriving: ${callsSinceArrival} of ${CFG.rules.minCallAttempts}</span>
      <div class="row">${callBtn}<button class="btn" data-act="noshow" ${waited && callsSinceArrival >= CFG.rules.minCallAttempts ? '' : 'disabled'}>Claim ${rs(Math.min(g.price.budgetPaise, Math.max(5000, Math.min(30000, Math.floor(g.price.budgetPaise * 0.4)))))} for coming</button></div></div>`);
  }
  if (g.status === 'in_progress') {
    lines.push(`<div class="stack"><b>Finish the job</b>
      <div class="code-in"><input id="h-end" inputmode="numeric" maxlength="4" autocomplete="off" aria-label="End code" placeholder="0000"><button class="btn" data-act="finish">Finish with code</button>${pickPhoto('h-fphoto', 'Or proof photo')}</div>
      <p class="note">The end code finishes it straight away. With a photo, the customer has ${CFG.rules.confirmHours} hours to confirm, then you are paid automatically.</p></div>`);
  }
  if (g.status === 'awaiting_confirmation') lines.push(`<p class="safe">Proof sent. You are paid when ${esc(cust)} confirms, or automatically in <span data-until="${g.confirmBy}" data-refresh="1">${left(new Date(g.confirmBy) - Date.now())}</span>.</p>`);
  if (g.status === 'disputed') lines.push(`<p class="done">A problem was reported. Payment is on hold while ArcQuests checks the record.</p>`);
  if (['arrived', 'in_progress', 'awaiting_confirmation'].includes(g.status)) btns.push(`<button class="btn ghost" data-act="report">Report a problem</button>`);
  if (g.settlement) lines.push(`<p class="done">${esc(settlementText(g.settlement, 'helper'))}</p>`);
  if (g.status === 'done') btns.push(`<span class="stars" role="group" aria-label="Rate ${esc(cust)}">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-rate="${n}" aria-label="${n} stars">★</button>`).join('')}</span>`);

  app.innerHTML = `<div class="grid2"><section class="panel shadow">
      <a href="#earn" class="muted">← Your jobs</a>
      ${head(g.category, g.description, g.when, g.price.helperGetsPaise)}
      <h2>${esc(STATUS_TEXT.helper[g.status])}</h2>
      ${steps(g.status, true)}
      ${lines.join('')}
      ${btns.length ? `<div class="row">${btns.join('')}</div>` : ''}
      ${tl}
    </section>
    <aside class="panel"><h3>Customer's pin</h3><div id="g-map" class="map small"></div></aside></div>`;
  if (g.location) mapPicker($('#g-map'), g.location, () => {}, { draggable: false });

  // Share live location while travelling (every 20 seconds at most).
  if (g.status === 'on_the_way' && navigator.geolocation) {
    let last = 0;
    watchId = navigator.geolocation.watchPosition(p => {
      lastFix = fix(p);
      if (Date.now() - last < 20000) return; last = Date.now();
      api('POST', `/gigs/${g.id}/location`, { lat: p.coords.latitude, lng: p.coords.longitude }).catch(() => {});
    }, () => {}, { enableHighAccuracy: true, maximumAge: 15000 });
  }

  const photoInput = (id, fn) => { const el = $('#' + id); if (el) el.onchange = async () => { const f = el.files[0]; if (!f) return; toast('Uploading photo…'); await act(async () => fn(await upload('job_photo', f))).then(route).catch(() => {}); }; };
  photoInput('h-sphoto', up => api('POST', `/gigs/${g.id}/start`, { photoUploadId: up }));
  photoInput('h-fphoto', up => api('POST', `/gigs/${g.id}/complete`, { photoUploadId: up }));

  app.onclick = async e => {
    const b = e.target.closest('[data-act],[data-rate]'); if (!b) return;
    const a = b.dataset.act;
    if (a !== 'call') e.preventDefault();
    try {
      if (a === 'go') { await act(() => api('POST', `/gigs/${g.id}/on-the-way`), 'Safe travels. The customer can see you are coming.'); route(); }
      if (a === 'withdraw') modal(`<h2>Can't make it?</h2><p>${g.status === 'on_the_way' ? 'You have already set off, so this counts as a strike. Three strikes in 30 days pauses your account.' : 'No strike, since you have not set off yet. The quest goes to someone else.'}</p><p class="err"></p><div class="row"><button class="btn danger">Give it back</button><button type="button" class="btn ghost" data-close>I'll go</button></div>`,
        async () => { await api('POST', `/gigs/${g.id}/withdraw`); ME = await api('GET', '/me'); location.hash = '#earn'; });
      if (a === 'arrive') {
        b.disabled = true; b.textContent = 'Checking your location…';
        try {
          const p = await myPosition();
          await api('POST', `/gigs/${g.id}/arrive`, { lat: p.lat, lng: p.lng });
          toast('Checked in. The customer has been told.'); route();
        } catch (err) { toast(errText(err)); b.disabled = false; b.textContent = "I've arrived"; }
      }
      if (a === 'start' || a === 'finish') {
        const box = $(a === 'start' ? '#h-start' : '#h-end'), code = box.value.trim();
        if (!/^\d{4}$/.test(code)) { box.focus(); return toast(`Enter the 4-digit ${a === 'start' ? 'start' : 'end'} code.`); }
        try {
          await act(() => api('POST', `/gigs/${g.id}/${a === 'start' ? 'start' : 'complete'}`, { code }), a === 'start' ? 'Job started.' : 'Done. Payment is on its way.');
        } catch { box.value = ''; box.focus(); return; } // wrong code: clear the box for the next try
        route();
      }
      if (a === 'call') { await api('POST', `/gigs/${g.id}/call-attempt`).catch(() => {}); if (!g.customer?.phone) toast('Call logged.'); setTimeout(route, 800); }
      if (a === 'noshow') modal(`<h2>Customer not here?</h2><p>You waited ${CFG.rules.waitMinutes} minutes and called ${callsSinceArrival} times. You'll be paid for coming and the customer gets a strike.</p><p class="err"></p><div class="row"><button class="btn">Claim payment</button><button type="button" class="btn ghost" data-close>Keep waiting</button></div>`,
        async () => { await api('POST', `/gigs/${g.id}/customer-no-show`); toast('Claimed. Payment is on its way.'); route(); });
      if (a === 'report') reportProblem(g);
      if (b.dataset.rate) {
        const n = +b.dataset.rate;
        $$('[data-rate]').forEach(x => x.setAttribute('aria-pressed', +x.dataset.rate <= n));
        await act(() => api('POST', `/gigs/${g.id}/rate`, { stars: n }), 'Thanks for rating.');
      }
    } catch { /* message already shown */ }
  };
}

// ---------- earn: helper profile, offers, jobs ----------
async function viewEarn() {
  document.body.classList.add('earn');
  ME = await api('GET', '/me');
  if (!ME.helper) return helperSetup();
  const h = ME.helper;
  const jobs = (await api('GET', '/gigs/mine')).filter(g => g.role === 'helper');
  const live = jobs.filter(j => LIVE.includes(j.status)), past = jobs.filter(j => !LIVE.includes(j.status));
  const policeCats = CATS.filter(c => c.needs_police_check && h.categories.includes(c.id)).map(c => c.name_en);
  app.innerHTML = `<div class="grid2">
    <section class="stack">
      <h1>Quests near you</h1>
      ${ME.suspended_until ? `<p class="err">${esc(MSG.account_suspended({ until: ME.suspended_until }))}</p>` : ''}
      ${!h.id_verified ? `<div class="panel"><b>Verify it's you to start getting offers</b><p class="note">A 20-second check with your front camera. No ID card or paperwork.</p><a class="btn" href="#verify">Verify with a selfie</a></div>` : ''}
      ${h.id_verified && policeCats.length && !h.police_verified ? `<p class="note">${esc(policeCats.join(', '))} need a police check too. Until then you only get your other job types.</p>` : ''}
      <div class="panel">
        <div class="between"><b>${h.available ? 'You are online' : 'You are offline'}</b>
          <button class="btn ${h.available ? 'ghost' : ''}" data-act="toggle">${h.available ? 'Go offline' : 'Go online'}</button></div>
        <p class="note">${h.available ? 'Offers appear below, closest first, with how far away each one is. Each lasts a minute; the first to accept gets it.' : 'Go online to get quest offers.'}</p>
      </div>
      <div id="offers" class="stack"></div>
    </section>
    <aside class="panel shadow">
      <div class="between"><span>★ ${h.rating || 'new'} · ${h.jobs_done} jobs</span><span class="chip ${ME.strikes_recent ? 'warn' : ''}">${ME.strikes_recent} of 3 strikes</span></div>
      <h2>Your jobs</h2>
      ${live.length ? live.map(j => gigRow(j)).join('') : '<p class="empty">No jobs right now.</p>'}
      ${past.length ? `<details><summary>Past jobs (${past.length})</summary><div class="stack">${past.map(j => gigRow(j)).join('')}</div></details>` : ''}
      <button class="btn ghost small" data-act="edit">Edit helper profile</button>
    </aside></div>`;

  let seen = '';
  const drawOffers = async () => {
    const el = $('#offers'); if (!el) return;
    if (!h.available) { el.innerHTML = ''; return; }
    const offers = await api('GET', '/offers').catch(() => []);
    const key = offers.map(o => o.gigId).join();
    if (key === seen) return; seen = key;
    el.innerHTML = offers.length ? offers.map(o => `<div class="gig">${head('open', o.description, `${o.when} · ${(o.distanceM / 1000).toFixed(1)} km away`, o.youGetPaise)}
        <div class="row"><button class="btn" data-accept="${o.gigId}">Take it, earn ${rs(o.youGetPaise)}</button><button class="btn ghost" data-decline="${o.gigId}">No thanks</button>
        <span class="note">Offer ends in <span data-until="${o.expiresAt}">${left(new Date(o.expiresAt) - Date.now())}</span></span></div></div>`).join('')
      : '<p class="empty">No offers right now. They pop up here when someone posts a quest near you.</p>';
  };
  drawOffers(); every(drawOffers, 4000);

  app.onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    try {
      if (b.dataset.act === 'toggle') { await act(() => api('PATCH', '/helper/availability', { available: !h.available })); route(); }
      if (b.dataset.act === 'edit') helperSetup(true);
      if (b.dataset.accept) { b.disabled = true; const g = await act(() => api('POST', `/offers/${b.dataset.accept}/accept`), 'It is yours. Set off when ready.'); location.hash = `#gig-${g.id}`; }
      if (b.dataset.decline) { await api('POST', `/offers/${b.dataset.decline}/decline`); seen = ''; drawOffers(); }
    } catch { seen = ''; drawOffers(); }
  };
}

// ---------- verify: live selfie, checked by the server ----------
// The front camera only: there is no way to pick a photo from the gallery. The server gives a random
// order of moves, the app takes one frame per move, and the server decides.
async function viewVerify() {
  document.body.classList.add('earn');
  ME = await api('GET', '/me');
  if (!ME.helper) { location.hash = '#earn'; return; }
  if (ME.helper.id_verified) {
    app.innerHTML = `<div class="page"><div class="pagehead"><h1>You're verified</h1><p class="sub">You'll get offers whenever you're online.</p></div><a class="btn" href="#earn">Go to Earn</a></div>`;
    return;
  }
  app.innerHTML = `<div class="page verify">
    <div class="pagehead"><h1>Verify it's you</h1><p class="sub">A 20-second check with your front camera. It makes sure you're a real person, here right now, and not a photo.</p></div>
    <div class="cam" id="v-cam">
      <video id="v-video" playsinline autoplay muted></video>
      <div class="cam-oval" aria-hidden="true"></div>
      <div class="cam-say" id="v-say">Your camera will open here</div>
      <div class="cam-count" id="v-count" aria-live="assertive"></div>
    </div>
    <ol class="cam-steps" id="v-steps"></ol>
    <label class="check"><input type="checkbox" id="v-agree"> I agree to ArcQuests using my face to verify me, and showing my photo to customers I work for.</label>
    <p class="err" id="v-err"></p>
    <div class="row"><button class="btn" id="v-go">Start</button><a class="btn ghost" href="#earn">Not now</a></div>
    <p class="note">Hold the phone at eye level, in good light, with only you in the picture. We keep one photo of your face for your customers and a face signature so no one can make two helper accounts. You can ask us to delete them.</p>
  </div>`;
  const video = $('#v-video'), say = $('#v-say'), count = $('#v-count'), err = $('#v-err'), go = $('#v-go');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const grab = () => {
    const w = Math.min(720, video.videoWidth), h = Math.round(video.videoHeight * w / video.videoWidth);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(video, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.85);
  };
  go.onclick = async () => {
    err.textContent = '';
    if (!$('#v-agree').checked) { err.textContent = 'Please tick the box to agree first.'; return; }
    if (!navigator.mediaDevices?.getUserMedia) { err.textContent = 'This browser cannot open the camera. Try Chrome or Safari on your phone.'; return; }
    go.disabled = true;
    try {
      if (!camStream) {
        camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 960 } }, audio: false });
        video.srcObject = camStream;
        await new Promise(r => { if (video.readyState >= 2) r(); else video.onloadeddata = r; });
      }
      const ch = await api('POST', '/helper/verify/start');
      if (ch.verified) { route(); return; }
      $('#v-steps').innerHTML = ch.steps.map((s, i) => `<li data-i="${i}">${esc(s.text)}</li>`).join('');
      const frames = [];
      for (let i = 0; i < ch.steps.length; i++) {
        $$('#v-steps li').forEach(li => li.classList.toggle('on', +li.dataset.i === i));
        say.textContent = ch.steps[i].text;
        for (const n of [3, 2, 1]) { count.textContent = n; await sleep(800); }
        count.textContent = '';
        frames.push(grab());
        $(`#v-steps li[data-i="${i}"]`).classList.add('done');
        await sleep(250);
      }
      say.textContent = 'Checking…';
      const r = await api('POST', '/helper/verify/finish', { challengeId: ch.challengeId, frames }, { quiet: true });
      if (r.verified) {
        cleanup();
        toast("You're verified. Go online to get offers.");
        location.hash = '#earn';
      }
    } catch (e) {
      say.textContent = 'Try again';
      if (e?.name === 'NotAllowedError') err.textContent = 'Allow camera access for ArcQuests in your browser settings, then try again.';
      else if (e?.name === 'NotFoundError') err.textContent = 'No front camera found on this device.';
      else err.textContent = e?.details?.message || errText(e);
      go.disabled = false; go.textContent = 'Try again';
    }
  };
}

function helperSetup(editing = false) {
  const h = ME.helper;
  const home = h?.lat ? { lat: h.lat, lng: h.lng } : { ...CFG.mapCenter };
  app.innerHTML = `<form id="hf" class="grid2" novalidate>
    <section class="stack">
      <h1>${editing ? 'Your helper profile' : 'Earn by helping people'}</h1>
      <p>You keep 98.3% of every quest. Tell us roughly where you live. Requests come to the closest helpers first, and you choose which to take.</p>
      <div class="f"><b>Roughly where you live</b><div id="h-map" class="map"></div>
        <div class="row"><button type="button" class="btn ghost small" id="h-loc">Use my location</button><span class="note">Stored rounded to about 100 m. Customers never see it.</span></div></div>
    </section>
    <aside class="panel shadow">
      <label class="f">UPI ID for payouts<input id="h-upi" placeholder="name@okbank" autocomplete="off"></label>
      <p class="note">Next, you'll verify it's you with a quick live selfie. No ID card needed.</p>
      ${!ME.phone ? `<label class="f">Your phone number<input id="h-phone" type="tel" inputmode="tel" placeholder="98xxxxxxxx" required></label>` : ''}
      <p class="err" id="h-err"></p>
      <button class="btn">${editing ? 'Save' : 'Start earning'}</button>
      ${editing ? '<a href="#earn" class="btn ghost">Back</a>' : ''}
    </aside></form>`;
  let pos = home;
  const picker = mapPicker($('#h-map'), home, p => { pos = p; });
  $('#h-loc').onclick = async () => { try { picker.set(await myPosition()); } catch (e) { toast(e.message); } };
  $('#hf').onsubmit = async e => {
    e.preventDefault();
    const err = $('#h-err'); err.textContent = '';
    const phone = $('#h-phone')?.value.trim();
    if ($('#h-phone') && !/^\+?[0-9]{10,13}$/.test(phone)) { err.textContent = 'Enter a 10-digit phone number.'; return; }
    const btn = e.submitter; if (btn) btn.disabled = true;
    try {
      if (phone) await api('PATCH', '/me', { phone });
      const upi = $('#h-upi').value.trim();
      await api('PUT', '/helper', { categories: ['open'], lat: pos.lat, lng: pos.lng, upiId: upi || undefined });
      toast(editing ? 'Saved.' : 'Saved. Now a quick selfie check.');
      location.hash = editing ? '#earn' : '#verify'; route();
    } catch (e2) { err.textContent = errText(e2); if (btn) btn.disabled = false; }
  };
}

// ---------- profile ----------
async function viewMe() {
  ME = await api('GET', '/me');
  const first = !ME.name || !ME.phone;
  app.innerHTML = `<form id="mf" class="panel shadow" style="max-width:560px;margin:0 auto" novalidate>
    <h1>${first ? 'Welcome to ArcQuests' : 'You'}</h1>
    ${first ? '<p>Tell us your name and phone number. Your phone is only shared with the person on a quest with you, while it is running.</p>' : ''}
    <label class="f">Your name<input id="m-name" value="${esc(ME.name || '')}" required maxlength="80" autocomplete="name"></label>
    <label class="f">Phone number<input id="m-phone" type="tel" inputmode="tel" value="${esc(ME.phone || '')}" placeholder="98xxxxxxxx" autocomplete="tel"></label>
    <p class="err" id="m-err"></p>
    <button class="btn">${first ? 'Continue' : 'Save'}</button>
    ${first ? '' : `<div class="between"><span>Credit</span><b>${rs(ME.credit_paise || 0)}</b></div>
      <div class="between"><span>Strikes in the last 30 days</span><b>${ME.strikes_recent} of 3</b></div>
      ${ME.suspended_until ? `<p class="err">${esc(MSG.account_suspended({ until: ME.suspended_until }))}</p>` : ''}
      <button type="button" class="btn ghost" id="m-out">Sign out</button>`}
    ${CFG.auth === 'dev' ? '<p class="note">Test sign-in: this server is running in local test mode.</p>' : ''}
  </form>`;
  $('#mf').onsubmit = async e => {
    e.preventDefault();
    const name = $('#m-name').value.trim(), phone = $('#m-phone').value.trim();
    if (!name) { $('#m-err').textContent = 'Please add your name.'; return; }
    if (phone && !/^\+?[0-9]{10,13}$/.test(phone)) { $('#m-err').textContent = 'Enter a 10-digit phone number.'; return; }
    try {
      await api('PATCH', '/me', { name, phone: phone || undefined });
      ME = await api('GET', '/me'); paintNav();
      toast('Saved.');
      if (first) location.hash = '#home';
    } catch (e2) { $('#m-err').textContent = errText(e2); }
  };
  $('#m-out')?.addEventListener('click', signOut);
}

// ---------- admin ----------
async function viewAdmin() {
  if (!ME.isAdmin) { app.innerHTML = `<div class="panel"><p class="err">${MSG.admins_only()}</p></div>`; return; }
  const [helpers, disputes] = await Promise.all([api('GET', '/admin/helpers'), api('GET', '/admin/disputes')]);
  const policeIds = CATS.filter(c => c.needs_police_check).map(c => c.id);
  app.innerHTML = `<div class="stack">
    <h1>Admin</h1>
    <section class="panel shadow"><h2>Open disputes (${disputes.length})</h2>
      ${disputes.length ? disputes.map(d => `<div class="gig">
        ${head(d.category, d.description, `Raised by ${d.raised_by === d.customer_id ? 'customer' : 'helper'} · ${dayTime(d.created_at)}`, d.budget_paise)}
        <p><b>${esc(REASON[d.reason] || d.reason)}:</b> ${esc(d.details)}</p>
        <ul class="ev">
          <li><span>Check-in distance</span><time>${d.arrival_distance_m != null ? d.arrival_distance_m + ' m' : 'never checked in'}</time></li>
          <li><span>Arrived</span><time>${d.arrived_at ? time(d.arrived_at) : '–'}</time></li>
          <li><span>Started</span><time>${d.started_at ? time(d.started_at) : '–'}</time></li>
          <li><span>Finished</span><time>${d.helper_done_at ? time(d.helper_done_at) : '–'}</time></li>
          <li><span>Calls logged by the helper</span><time>${d.call_attempts}</time></li></ul>
        ${d.upload_ids?.length ? `<div class="thumbs">${d.upload_ids.map(u => `<img data-photo="${u}" alt="Dispute photo">`).join('')}</div>` : ''}
        <div class="row"><button class="btn ghost small" data-tl="${d.gig_id}">Full timeline</button><button class="btn small" data-resolve="${d.id}">Decide</button></div>
      </div>`).join('') : '<p class="empty">No open disputes.</p>'}
    </section>
    <section class="panel shadow"><h2>Helpers not verified yet (${helpers.length})</h2>
      <p class="note">Helpers verify themselves with a live selfie. You only need to step in if something looks wrong.</p>
      ${helpers.length ? helpers.map(h => {
        const needsPolice = h.categories.some(c => policeIds.includes(c));
        return `<div class="gig"><div class="between"><b>${esc(h.name || h.user_id)}</b><span class="note">${esc(h.phone || 'no phone')}</span></div>
        ${h.selfie_upload_id ? `<div class="thumbs"><img data-photo="${h.selfie_upload_id}" alt="Verified selfie"></div>` : '<p class="note">Has not done the selfie check yet.</p>'}
        <div class="row">
          ${h.id_verified ? '<span class="chip ok">ID verified</span>' : `<button class="btn ghost small" data-verify="${h.user_id}" data-field="idVerified">Mark verified</button>`}
          ${needsPolice ? (h.police_verified ? '<span class="chip ok">Police checked</span>' : `<button class="btn ghost small" data-verify="${h.user_id}" data-field="policeVerified">Police check done</button>`) : ''}
          ${h.suspended_until ? `<button class="btn ghost small" data-unsuspend="${h.user_id}">Lift suspension</button>` : ''}
        </div></div>`;
      }).join('') : '<p class="empty">Everyone is verified.</p>'}
    </section></div>`;
  hydratePhotos();
  app.onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    try {
      if (b.dataset.verify) { await act(() => api('POST', `/admin/helpers/${b.dataset.verify}/verify`, { [b.dataset.field]: true }), 'Verified.'); route(); }
      if (b.dataset.unsuspend) { await act(() => api('POST', `/admin/users/${b.dataset.unsuspend}/unsuspend`), 'Suspension lifted.'); route(); }
      if (b.dataset.tl) {
        const { html } = await timelineHtml({ id: b.dataset.tl });
        modal(`<h2>Timeline</h2>${html.replace('<details>', '<details open>')}<button type="button" class="btn ghost" data-close>Close</button>`, async () => {});
        hydratePhotos($('#modal'));
      }
      if (b.dataset.resolve) {
        const d = disputes.find(x => x.id === b.dataset.resolve);
        const fee = d.booking_fee_paise, bud = d.budget_paise, gw = Math.round((bud + fee) * 0.0236);
        modal(`<h2>Decide this dispute</h2>
          <label class="f">Refund to the customer<select name="pct">
            <option value="0">None: helper paid in full (${rs(bud - Math.floor(bud * 0.017))})</option>
            <option value="50">Half: ${rs(Math.max(0, Math.round(bud / 2) - gw))} back</option>
            <option value="100">Full: ${rs(Math.max(0, bud + fee - gw))} back, helper gets nothing</option></select></label>
          <label class="f">Strike<select name="strike"><option value="">No strike</option><option value="${esc(d.customer_id)}">Customer</option><option value="${esc(d.helper_id)}">Helper</option></select></label>
          <label class="f">Reason (both sides see this)<textarea name="note" required minlength="5"></textarea></label>
          <p class="err"></p>
          <div class="row"><button class="btn">Decide</button><button type="button" class="btn ghost" data-close>Cancel</button></div>`,
        async fd => {
          await api('POST', `/admin/disputes/${d.id}/resolve`, { refundPercent: +fd.get('pct'), note: String(fd.get('note')).trim(), strikeUserId: fd.get('strike') || undefined });
          toast('Decided. Money is being settled.'); route();
        });
      }
    } catch { /* shown */ }
  };
}

// ---------- sign-in ----------
function devSignIn() {
  app.innerHTML = `<form id="dv" class="signin panel shadow">
    <h1>Sign in</h1>
    <p>This server is in local test mode, so you can sign in as anyone by name. Real sign-in uses Clerk.</p>
    <label class="f">Your name<input id="dv-name" required placeholder="e.g. Asha" autocomplete="off"></label>
    <button class="btn">Sign in</button></form>`;
  $('#dv').onsubmit = async e => {
    e.preventDefault();
    const name = $('#dv-name').value.trim(); if (!name) return;
    store.set(DEV_KEY, name.toLowerCase().replace(/[^\w.-]+/g, '-').slice(0, 40));
    await afterSignIn(name);
  };
}

async function clerkSignIn() {
  app.innerHTML = `<div class="signin"><h1>Sign in to ArcQuests</h1><p>Continue with Google, or use your email and we'll send you a code. You'll add your phone number after signing in.</p><div id="clerk-in"></div></div>`;
  window.Clerk.mountSignIn($('#clerk-in'), { appearance: { variables: { colorPrimary: '#1c1c1a', borderRadius: '6px', fontFamily: 'Inter, system-ui, sans-serif' } } });
}

async function signOut() {
  if (CFG.auth === 'dev') store.set(DEV_KEY, null);
  else await window.Clerk.signOut();
  ME = null; location.hash = ''; location.reload();
}

function paintNav() {
  $('#nav').hidden = false;
  $('#me-link').hidden = false;
  $('#nav-admin').hidden = !ME.isAdmin;
  $('#me-initial').textContent = (ME.name || '?')[0].toUpperCase();
}

async function afterSignIn(devName) {
  ME = await api('GET', '/me');
  if (devName && !ME.name) { await api('PATCH', '/me', { name: devName }); ME = await api('GET', '/me'); }
  CATS = await api('GET', '/categories');
  paintNav();
  if (!ME.name || !ME.phone) { if (location.hash !== '#me') { location.hash = '#me'; return; } }
  route();
}

// ---------- router ----------
const VIEWS = { home: viewHome, post: viewPost, gig: viewGig, earn: viewEarn, verify: viewVerify, me: viewMe, admin: viewAdmin };
// One screen draw at a time: a refresh asked for mid-draw runs once the current one finishes,
// so a slow older draw can never paint over a newer one.
let routing = 0, drawing = false, again = false;
async function route() {
  if (!ME) return;
  if (drawing) { again = true; return; }
  drawing = true;
  try { do { again = false; await draw(); } while (again); } finally { drawing = false; }
}
async function draw() {
  cleanup();
  app.onclick = null;
  const h = location.hash.slice(1) || 'home';
  const [name, ...rest] = h.split('-');
  const view = VIEWS[name] ? name : 'home';
  document.body.classList.toggle('earn', view === 'earn');
  $$('[data-nav]').forEach(a => a.toggleAttribute('aria-current', a.dataset.nav === view || (view === 'post' && a.dataset.nav === 'home')));
  $$('[data-nav][aria-current]').forEach(a => a.setAttribute('aria-current', 'page'));
  const my = ++routing;
  try { await VIEWS[view](rest.join('-')); }
  catch (e) {
    if (my !== routing) return;
    if (e.status === 401) { location.reload(); return; }
    app.innerHTML = `<div class="panel"><p class="err">${esc(errText(e))}</p><a class="btn" href="#home">Back to home</a></div>`;
  }
  if (my === routing) window.scrollTo?.(0, 0);
}
window.addEventListener('hashchange', route);

async function boot() {
  try {
    CFG = await (await fetch('/config')).json();
    if (CFG.auth === 'dev') {
      if (!store.get(DEV_KEY)) return devSignIn();
      return afterSignIn();
    }
    if (!CFG.clerkFrontendApi) throw new Error('Sign-in is not set up on the server yet (CLERK_PUBLISHABLE_KEY is missing).');
    // Clerk 6 ships its sign-in screens as a separate @clerk/ui bundle, loaded first and handed to Clerk.load.
    await loadScript(`https://${CFG.clerkFrontendApi}/npm/@clerk/ui@1/dist/ui.browser.js`);
    await loadScript(`https://${CFG.clerkFrontendApi}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, { 'data-clerk-publishable-key': CFG.clerkPublishableKey });
    await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
    window.Clerk.addListener(({ user }) => { if (user && !ME) afterSignIn(); });
    if (!window.Clerk.user) return clerkSignIn();
    await afterSignIn();
  } catch (e) {
    app.innerHTML = `<div class="panel"><p class="err">${esc(errText(e))}</p><button class="btn" onclick="location.reload()">Try again</button></div>`;
  }
}
boot();
})();
