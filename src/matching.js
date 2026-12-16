// Wave matching. The database function run_wave() does the location search and is the
// single source of truth; this file only decides when to call it and who to notify.
import { q } from './db.js';
import { notifyUsers } from './push.js';
import { autoRelease, closeGig } from './settle.js';

const WAVE_SIZE = Number(process.env.WAVE_SIZE || 5);
const OFFER_SECONDS = Number(process.env.OFFER_SECONDS || 60);
const rupees = p => '₹' + (p / 100).toLocaleString('en-IN');

export async function runWave(gigId) {
  const { rows } = await q('SELECT * FROM run_wave($1, $2, $3)', [gigId, WAVE_SIZE, OFFER_SECONDS]);
  const offered = rows.filter(r => r.helper_id);
  if (offered.length) {
    const gig = (await q(
      `SELECT g.budget_paise, g.commission_paise, g.when_label, c.name_en
         FROM gigs g JOIN categories c ON c.id = g.category WHERE g.id = $1`, [gigId])).rows[0];
    await notifyUsers(offered.map(r => r.helper_id), {
      title: `${gig.name_en} near you · ${rupees(gig.budget_paise - gig.commission_paise)} for you`,
      body: `${gig.when_label}. Tap within ${OFFER_SECONDS} seconds to take it.`,
      data: { type: 'offer', gigId },
    });
  }
  if (rows.some(r => r.gig_status === 'expired')) {
    // No helper in 30 minutes: full refund, booking fee included.
    await closeGig(gigId, 'expired', { note: 'No helper accepted within 30 minutes' });
  }
  return offered;
}

// Background loop: advance every open gig whose current wave has run out.
let timer = null;
export function startMatcher(intervalMs = 5000) {
  if (timer) return;
  const tick = async () => {
    try {
      // Only paid gigs are matched: money is collected when the gig is posted.
      const { rows } = await q(
        `SELECT id FROM gigs WHERE status = 'posted' AND paid_at IS NOT NULL AND (next_wave_at IS NULL OR next_wave_at <= now())
          ORDER BY created_at LIMIT 25`);
      for (const r of rows) await runWave(r.id);
      await autoRelease();
    } catch (e) {
      console.error('[match] tick failed:', e.message);
    }
  };
  timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
}
