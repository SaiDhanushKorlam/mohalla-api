-- 002: proof of work, timed cancellations, show-up payments, disputes, strikes.
-- Applied to the Neon project "mohalla". Run after db/schema.sql when recreating the database.

ALTER TYPE gig_status ADD VALUE IF NOT EXISTS 'arrived' AFTER 'on_the_way';
ALTER TYPE gig_status ADD VALUE IF NOT EXISTS 'in_progress' AFTER 'arrived';
ALTER TYPE gig_status ADD VALUE IF NOT EXISTS 'awaiting_confirmation' AFTER 'in_progress';
ALTER TYPE gig_status ADD VALUE IF NOT EXISTS 'disputed' AFTER 'awaiting_confirmation';
ALTER TYPE gig_status ADD VALUE IF NOT EXISTS 'customer_no_show' AFTER 'disputed';
ALTER TYPE gig_status ADD VALUE IF NOT EXISTS 'helper_no_show' AFTER 'customer_no_show';

-- How a helper proves they started: 'code' when the customer is there, 'photo' when they usually aren't.
ALTER TABLE categories ADD COLUMN IF NOT EXISTS start_mode text NOT NULL DEFAULT 'code' CHECK (start_mode IN ('code','photo'));
UPDATE categories SET start_mode = 'photo' WHERE id IN ('queue','paw','tiffin','car');

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS credit_paise int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS suspended_until timestamptz;

ALTER TABLE gigs
  ADD COLUMN IF NOT EXISTS start_code text,
  ADD COLUMN IF NOT EXISTS end_code text,
  ADD COLUMN IF NOT EXISTS matched_at timestamptz,
  ADD COLUMN IF NOT EXISTS on_the_way_at timestamptz,
  ADD COLUMN IF NOT EXISTS arrived_at timestamptz,
  ADD COLUMN IF NOT EXISTS arrival_distance_m int,
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS helper_done_at timestamptz,
  ADD COLUMN IF NOT EXISTS auto_release_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz,
  -- Money is collected when the gig is posted; matching starts only once it is paid.
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS credit_applied_paise int NOT NULL DEFAULT 0;

-- Everything that happened on a gig, with where and when. This is the evidence for disputes.
CREATE TABLE IF NOT EXISTS gig_events (
  id bigserial PRIMARY KEY,
  gig_id uuid NOT NULL REFERENCES gigs(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('posted','matched','on_the_way','check_in','check_in_refused','start_code_ok','start_code_wrong',
    'start_photo','call_attempt','helper_done','end_code_ok','customer_confirmed','auto_released','customer_cancelled','helper_withdrew',
    'customer_no_show_claim','helper_no_show_claim','dispute_opened','dispute_resolved','settled')),
  point geography(Point,4326),
  distance_m int,
  upload_id uuid REFERENCES uploads(id),
  meta jsonb NOT NULL DEFAULT '{}',
  verified boolean NOT NULL DEFAULT true, -- false = reported by the app user, not confirmed by a third party (e.g. calls until masked calling is connected)
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gig_events_gig_idx ON gig_events (gig_id, at);

-- Who got what when a gig closed. One row per gig.
CREATE TABLE IF NOT EXISTS settlements (
  gig_id uuid PRIMARY KEY REFERENCES gigs(id),
  outcome text NOT NULL CHECK (outcome IN ('completed','cancelled_before_match','cancelled_before_trip','cancelled_after_trip',
    'customer_no_show','helper_no_show','expired','dispute_resolved')),
  customer_refund_paise int NOT NULL DEFAULT 0,
  helper_payout_paise int NOT NULL DEFAULT 0,
  platform_keep_paise int NOT NULL DEFAULT 0,
  customer_credit_paise int NOT NULL DEFAULT 0,
  decided_by text NOT NULL, -- 'rules' or an admin's user id
  note text,
  refund_status text NOT NULL DEFAULT 'not_needed' CHECK (refund_status IN ('not_needed','pending','done','failed','no_payment')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gig_id uuid NOT NULL REFERENCES gigs(id),
  raised_by text NOT NULL REFERENCES users(id),
  reason text NOT NULL CHECK (reason IN ('no_show','bad_work','incomplete','overcharge','safety','other')),
  details text NOT NULL,
  upload_ids uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution text,
  refund_percent int CHECK (refund_percent IN (0, 50, 100)),
  resolved_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS disputes_one_open_per_gig ON disputes (gig_id) WHERE status = 'open';

-- Three strikes in 30 days suspends an account for 30 days. Applies to customers and helpers alike.
CREATE TABLE IF NOT EXISTS strikes (
  id bigserial PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  gig_id uuid REFERENCES gigs(id),
  reason text NOT NULL,
  given_by text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS strikes_user_idx ON strikes (user_id, at DESC);

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check
  CHECK (status IN ('created','held','released','refunded','partially_refunded','failed'));

-- Suspended helpers get no offers.
CREATE OR REPLACE FUNCTION public.run_wave(p_gig uuid, p_wave_size integer DEFAULT 5, p_offer_secs integer DEFAULT 60)
 RETURNS TABLE(helper_id text, distance_m integer, wave integer, gig_status gig_status)
 LANGUAGE plpgsql
AS $function$
DECLARE
  g gigs%ROWTYPE;
  needs_police boolean;
  radii int[] := ARRAY[2000, 3000, 5000, 10000, 25000, 50000];
  r int;
  n int := 0;
BEGIN
  SELECT * INTO g FROM gigs WHERE id = p_gig FOR UPDATE;
  IF NOT FOUND OR g.status <> 'posted' THEN RETURN; END IF;
  SELECT c.needs_police_check INTO needs_police FROM categories c WHERE c.id = g.category;

  UPDATE gig_offers o SET status = 'expired'
   WHERE o.gig_id = p_gig AND o.status = 'pending' AND o.expires_at <= now();

  FOREACH r IN ARRAY radii LOOP
    CONTINUE WHEN r < g.search_radius_m;
    WITH c AS (
      SELECT h.user_id, ST_Distance(h.home, g.location)::int AS d
        FROM helpers h JOIN users u ON u.id = h.user_id
       WHERE h.available AND h.id_verified
         AND (u.suspended_until IS NULL OR u.suspended_until < now())
         AND (NOT needs_police OR h.police_verified)
         AND (g.category = 'open' OR g.category = ANY (h.categories))
         AND h.user_id <> g.customer_id
         AND (g.requested_helper_id IS NULL OR h.user_id = g.requested_helper_id)
         AND ST_DWithin(h.home, g.location, r)
         AND NOT EXISTS (SELECT 1 FROM gig_offers o WHERE o.gig_id = p_gig AND o.helper_id = h.user_id)
       ORDER BY (ST_Distance(h.home, g.location)::int / 250), h.rating DESC, h.last_offered_at ASC NULLS FIRST
       LIMIT p_wave_size
    ), ins AS (
      INSERT INTO gig_offers (gig_id, helper_id, wave, distance_m, expires_at)
      SELECT p_gig, c.user_id, g.wave + 1, c.d, now() + make_interval(secs => p_offer_secs) FROM c
      RETURNING gig_offers.helper_id, gig_offers.distance_m
    ), upd AS (
      UPDATE helpers h SET last_offered_at = now() FROM ins WHERE h.user_id = ins.helper_id
    )
    SELECT count(*) INTO n FROM ins;
    IF n > 0 THEN
      UPDATE gigs SET wave = g.wave + 1, search_radius_m = r, next_wave_at = now() + make_interval(secs => p_offer_secs), updated_at = now() WHERE id = p_gig;
      RETURN QUERY SELECT o.helper_id, o.distance_m, o.wave, 'posted'::gig_status FROM gig_offers o WHERE o.gig_id = p_gig AND o.wave = g.wave + 1;
      RETURN;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM gig_offers o WHERE o.gig_id = p_gig AND o.status = 'pending') THEN
    UPDATE gigs SET next_wave_at = now() + make_interval(secs => p_offer_secs), search_radius_m = 50000 WHERE id = p_gig;
  ELSIF g.created_at < now() - interval '30 minutes' THEN
    UPDATE gigs SET status = 'expired', next_wave_at = NULL, updated_at = now() WHERE id = p_gig;
    RETURN QUERY SELECT NULL::text, NULL::int, g.wave, 'expired'::gig_status;
  ELSE
    UPDATE gigs SET next_wave_at = now() + interval '2 minutes', search_radius_m = 50000 WHERE id = p_gig;
  END IF;
END $function$;
