// Push notifications through Firebase Cloud Messaging (free).
// Without FIREBASE_SERVICE_ACCOUNT the messages are only logged, so the API still runs locally.
import { q } from './db.js';

let messaging = null;

async function getMessaging() {
  if (messaging !== null) return messaging;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) { messaging = false; return messaging; }
  const admin = (await import('firebase-admin')).default;
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  messaging = admin.messaging();
  return messaging;
}

export async function notifyUsers(userIds, { title, body, data = {} }) {
  if (!userIds.length) return;
  const { rows } = await q('SELECT user_id, push_token FROM helpers WHERE user_id = ANY($1) AND push_token IS NOT NULL', [userIds]);
  const m = await getMessaging();
  if (!m) {
    console.log('[push:dry-run]', title, '->', userIds.join(', '));
    return;
  }
  const strData = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]));
  await Promise.allSettled(rows.map(r => m.send({ token: r.push_token, notification: { title, body }, data: strData })));
}
