// Closing a gig: record who gets what, give strikes, move the money.
import { q, one, tx } from './db.js';
import { settlement, RULES } from './pricing.js';
import * as payments from './payments.js';
import { notifyUsers } from './push.js';

const STATUS_FOR = {
  completed: 'done',
  cancelled_before_match: 'cancelled',
  cancelled_before_trip: 'cancelled',
  cancelled_after_trip: 'cancelled',
  customer_no_show: 'customer_no_show',
  helper_no_show: 'helper_no_show',
  expired: 'expired',
  dispute_resolved: 'done',
};

export async function logEvent(c, gigId, actorId, kind, extra = {}) {
  const { lat, lng, distanceM = null, uploadId = null, meta = {}, verified = true } = extra;
  await c.query(
    `INSERT INTO gig_events (gig_id, actor_id, kind, point, distance_m, upload_id, meta, verified)
     VALUES ($1, $2, $3, CASE WHEN $4::float8 IS NULL THEN NULL ELSE ST_MakePoint($5::float8, $4::float8)::geography END, $6, $7, $8, $9)`,
    [gigId, actorId, kind, lat ?? null, lng ?? null, distanceM, uploadId, meta, verified]);
}

// One strike; three within the window suspends the account.
export async function addStrike(c, userId, gigId, reason, givenBy) {
  if (!userId) return { suspended: false };
  await c.query('INSERT INTO strikes (user_id, gig_id, reason, given_by) VALUES ($1, $2, $3, $4)', [userId, gigId, reason, givenBy]);
  const { rows } = await c.query(
    `SELECT count(*)::int n FROM strikes WHERE user_id = $1 AND at > now() - make_interval(days => $2)`, [userId, RULES.strikeWindowDays]);
  if (rows[0].n >= RULES.strikesToSuspend) {
    await c.query(`UPDATE users SET suspended_until = now() + make_interval(days => $2) WHERE id = $1`, [userId, RULES.suspendDays]);
    await c.query('UPDATE helpers SET available = false WHERE user_id = $1', [userId]);
    return { suspended: true };
  }
  return { suspended: false };
}

/**
 * Close a gig with an outcome. Runs in one transaction; the Razorpay refund (if any) happens after it commits.
 * opts: { decidedBy, note, refundPercent, strike: { userId, reason } }
 */
export async function closeGig(gigId, outcome, opts = {}) {
  const decidedBy = opts.decidedBy || 'rules';
  const result = await tx(async c => {
    const g = (await c.query('SELECT * FROM gigs WHERE id = $1 FOR UPDATE', [gigId])).rows[0];
    if (!g) throw Object.assign(new Error('gig_not_found'), { status: 404 });
    const exists = (await c.query('SELECT 1 FROM settlements WHERE gig_id = $1', [gigId])).rowCount;
    if (exists) throw Object.assign(new Error('already_settled'), { status: 409 });

    const s = settlement(outcome, {
      budgetPaise: g.budget_paise, bookingFeePaise: g.booking_fee_paise, commissionPaise: g.commission_paise,
    }, { refundPercent: opts.refundPercent });

    const pay = (await c.query(`SELECT * FROM payments WHERE gig_id = $1 AND status = 'held' ORDER BY created_at DESC LIMIT 1`, [gigId])).rows[0];
    // A customer's applied credit is returned as credit, not cash.
    const creditBack = s.customerRefundPaise > 0 ? Math.min(g.credit_applied_paise, s.customerRefundPaise) : 0;
    const cashRefund = s.customerRefundPaise - creditBack;
    const refundStatus = cashRefund <= 0 ? 'not_needed' : pay ? 'pending' : 'no_payment';

    await c.query(`INSERT INTO settlements (gig_id, outcome, customer_refund_paise, helper_payout_paise, platform_keep_paise,
        customer_credit_paise, decided_by, note, refund_status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [gigId, outcome, s.customerRefundPaise, s.helperPayoutPaise, s.platformKeepPaise, s.customerCreditPaise, decidedBy, opts.note ?? null, refundStatus]);
    await c.query(`UPDATE gigs SET status = $2, closed_at = now(), next_wave_at = NULL, auto_release_at = NULL, updated_at = now() WHERE id = $1`,
      [gigId, STATUS_FOR[outcome]]);
    await c.query(`UPDATE gig_offers SET status = 'lost' WHERE gig_id = $1 AND status = 'pending'`, [gigId]);

    const credit = s.customerCreditPaise + creditBack;
    if (credit) await c.query('UPDATE users SET credit_paise = credit_paise + $2 WHERE id = $1', [g.customer_id, credit]);
    if (g.helper_id && s.helperPayoutPaise > 0 && outcome !== 'cancelled_after_trip' && outcome !== 'customer_no_show') {
      await c.query('UPDATE helpers SET jobs_done = jobs_done + 1 WHERE user_id = $1', [g.helper_id]);
    }
    if (g.helper_id) await c.query('UPDATE helpers SET available = true WHERE user_id = $1 AND $2', [g.helper_id, outcome !== 'helper_no_show']);
    await c.query('DELETE FROM helper_locations WHERE gig_id = $1', [gigId]); // live trail is not kept after the job

    if (pay) {
      const status = cashRefund <= 0 ? 'released' : cashRefund >= pay.amount_paise ? 'refunded' : 'partially_refunded';
      await c.query('UPDATE payments SET status = $2, updated_at = now() WHERE id = $1', [pay.id, status]);
    }
    await logEvent(c, gigId, decidedBy, 'settled', { meta: { outcome, ...s, cashRefund } });

    let strike = null;
    if (opts.strike?.userId) strike = await addStrike(c, opts.strike.userId, gigId, opts.strike.reason, decidedBy);
    return { gig: g, s, pay, cashRefund, strike };
  });

  // Money moves after the record is safe in the database.
  if (result.pay && result.cashRefund > 0 && payments.enabled) {
    try {
      await payments.refund(result.pay.provider_payment_id, result.cashRefund, { gig_id: gigId, outcome });
      await q(`UPDATE settlements SET refund_status = 'done' WHERE gig_id = $1`, [gigId]);
    } catch (e) {
      console.error(`[settle] refund failed for gig ${gigId}:`, e.message);
      await q(`UPDATE settlements SET refund_status = 'failed' WHERE gig_id = $1`, [gigId]);
    }
  }

  const g = result.gig;
  const rs = n => '₹' + (n / 100).toLocaleString('en-IN');
  if (g.helper_id && result.s.helperPayoutPaise > 0) {
    await notifyUsers([g.helper_id], { title: 'Payment on its way', body: `${rs(result.s.helperPayoutPaise)} for your quest.`, data: { type: 'settled', gigId } });
  }
  if (result.s.customerRefundPaise > 0) console.log(`[settle] tell customer ${g.customer_id}: ${rs(result.s.customerRefundPaise)} back for gig ${gigId}`);
  return { ...result.s, cashRefundPaise: result.cashRefund, strike: result.strike };
}

// Helper finished with photo proof and the customer said nothing for 24 hours: pay the helper.
export async function autoRelease() {
  const { rows } = await q(`SELECT g.id FROM gigs g WHERE g.status = 'awaiting_confirmation' AND g.auto_release_at <= now()
      AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.gig_id = g.id AND d.status = 'open') LIMIT 25`);
  for (const r of rows) {
    try {
      await tx(c => logEvent(c, r.id, 'rules', 'auto_released'));
      await closeGig(r.id, 'completed', { note: `No reply within ${RULES.confirmHours} hours` });
    } catch (e) {
      console.error('[settle] auto-release failed:', r.id, e.message);
    }
  }
  return rows.length;
}

export async function suspendedUntil(userId) {
  const r = await one('SELECT suspended_until FROM users WHERE id = $1 AND suspended_until > now()', [userId]);
  return r?.suspended_until ?? null;
}
