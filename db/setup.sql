-- arcquests database: everything in one file (schema.sql + migrations/002 combined).
-- For a fresh Neon project: paste this into the SQL Editor and click Run.

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE categories (
  id text PRIMARY KEY, name_en text NOT NULL, name_hi text NOT NULL, floor_paise int NOT NULL, unit text NOT NULL,
  needs_police_check boolean NOT NULL DEFAULT false, active boolean NOT NULL DEFAULT true
);
INSERT INTO categories VALUES
  ('queue','Queue & errands','कतार और काम',15000,'hr',false,true),
  ('hosp','Hospital attendant','अस्पताल सहायक',60000,'shift',true,true),
  ('form','Form help','फ़ॉर्म भरवाना',20000,'form',false,true),
  ('paw','Pet & house sit','घर-पालतू देखभाल',30000,'visit',true,false),
  ('book','Micro tutor','पास की ट्यूशन',25000,'hr',true,false),
  ('tiffin','Home tiffin','घर का खाना',9000,'meal',false,false),
  ('car','Daily car clean','रोज़ गाड़ी सफ़ाई',49900,'month',false,false),
  ('event','Event staff','शादी-समारोह',80000,'day',false,false),
  ('open','Anything','Anything',10000,'job',false,true);

CREATE TABLE zones (id serial PRIMARY KEY, name text NOT NULL, area geography(Polygon,4326) NOT NULL, active boolean NOT NULL DEFAULT true);
CREATE INDEX zones_area_idx ON zones USING gist (area);
INSERT INTO zones (name, area) VALUES ('Indiranagar pilot',
  ST_GeogFromText('POLYGON((77.625 12.960, 77.660 12.960, 77.660 12.995, 77.625 12.995, 77.625 12.960))'));

CREATE TABLE users (id text PRIMARY KEY, name text, phone text, is_helper boolean NOT NULL DEFAULT false, pass_until date,
  created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE helpers (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, categories text[] NOT NULL DEFAULT '{}',
  home geography(Point,4326), radius_m int NOT NULL DEFAULT 2000 CHECK (radius_m BETWEEN 500 AND 5000),
  available boolean NOT NULL DEFAULT false, id_verified boolean NOT NULL DEFAULT false, police_verified boolean NOT NULL DEFAULT false,
  rating numeric(2,1) NOT NULL DEFAULT 0, ratings_count int NOT NULL DEFAULT 0, jobs_done int NOT NULL DEFAULT 0,
  last_offered_at timestamptz, push_token text, upi_id text
);
CREATE INDEX helpers_home_idx ON helpers USING gist (home);

CREATE TYPE gig_status AS ENUM ('posted','matched','on_the_way','arrived','in_progress','awaiting_confirmation','disputed','customer_no_show','helper_no_show','done','cancelled','expired');
CREATE TABLE gigs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id text NOT NULL REFERENCES users(id),
  category text NOT NULL REFERENCES categories(id), description text NOT NULL CHECK (length(description) BETWEEN 5 AND 1000),
  when_label text NOT NULL, scheduled_at timestamptz, landmark text, location geography(Point,4326) NOT NULL,
  zone_id int REFERENCES zones(id), budget_paise int NOT NULL CHECK (budget_paise > 0), booking_fee_paise int NOT NULL,
  commission_paise int NOT NULL, status gig_status NOT NULL DEFAULT 'posted', helper_id text REFERENCES helpers(user_id),
  requested_helper_id text REFERENCES helpers(user_id), wave int NOT NULL DEFAULT 0, search_radius_m int NOT NULL DEFAULT 2000,
  next_wave_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gigs_open_idx ON gigs (status, next_wave_at) WHERE status = 'posted';
CREATE INDEX gigs_customer_idx ON gigs (customer_id, created_at DESC);
CREATE INDEX gigs_helper_idx ON gigs (helper_id, created_at DESC);

CREATE TABLE gig_offers (
  gig_id uuid NOT NULL REFERENCES gigs(id) ON DELETE CASCADE, helper_id text NOT NULL REFERENCES helpers(user_id),
  wave int NOT NULL, distance_m int NOT NULL, offered_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','expired','lost')),
  PRIMARY KEY (gig_id, helper_id)
);
CREATE INDEX gig_offers_helper_idx ON gig_offers (helper_id, status);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), gig_id uuid NOT NULL REFERENCES gigs(id), provider text NOT NULL DEFAULT 'razorpay',
  provider_order_id text UNIQUE, provider_payment_id text, amount_paise int NOT NULL,
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created','held','released','refunded','failed')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ratings (
  gig_id uuid NOT NULL REFERENCES gigs(id), from_user text NOT NULL REFERENCES users(id), to_user text NOT NULL REFERENCES users(id),
  stars int NOT NULL CHECK (stars BETWEEN 1 AND 5), comment text, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (gig_id, from_user)
);

CREATE TABLE uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('avatar','id_proof','kitchen_photo','job_photo')), object_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE blobs (
  upload_id uuid PRIMARY KEY REFERENCES uploads(id) ON DELETE CASCADE, content_type text NOT NULL,
  bytes bytea NOT NULL CHECK (octet_length(bytes) <= 5242880), created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE helper_locations (gig_id uuid NOT NULL REFERENCES gigs(id) ON DELETE CASCADE, helper_id text NOT NULL,
  point geography(Point,4326) NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX helper_locations_gig_idx ON helper_locations (gig_id, at DESC);

CREATE OR REPLACE FUNCTION public.accept_offer(p_gig uuid, p_helper text)
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
DECLARE ok int;
BEGIN
  UPDATE gigs SET status = 'matched', helper_id = p_helper, next_wave_at = NULL, updated_at = now()
   WHERE id = p_gig AND status = 'posted'
     AND EXISTS (SELECT 1 FROM gig_offers o WHERE o.gig_id = p_gig AND o.helper_id = p_helper AND o.status = 'pending' AND o.expires_at > now());
  GET DIAGNOSTICS ok = ROW_COUNT;
  IF ok = 0 THEN RETURN false; END IF;
  UPDATE gig_offers SET status = CASE WHEN helper_id = p_helper THEN 'accepted' ELSE 'lost' END
   WHERE gig_id = p_gig AND status = 'pending';
  RETURN true;
END $function$;

ALTER TABLE categories ADD COLUMN IF NOT EXISTS start_mode text NOT NULL DEFAULT 'code' CHECK (start_mode IN ('code','photo'));
UPDATE categories SET start_mode = 'photo' WHERE id IN ('queue','paw','tiffin','car','open');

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
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS credit_applied_paise int NOT NULL DEFAULT 0;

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
  verified boolean NOT NULL DEFAULT true,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gig_events_gig_idx ON gig_events (gig_id, at);

CREATE TABLE IF NOT EXISTS settlements (
  gig_id uuid PRIMARY KEY REFERENCES gigs(id),
  outcome text NOT NULL CHECK (outcome IN ('completed','cancelled_before_match','cancelled_before_trip','cancelled_after_trip',
    'customer_no_show','helper_no_show','expired','dispute_resolved')),
  customer_refund_paise int NOT NULL DEFAULT 0,
  helper_payout_paise int NOT NULL DEFAULT 0,
  platform_keep_paise int NOT NULL DEFAULT 0,
  customer_credit_paise int NOT NULL DEFAULT 0,
  decided_by text NOT NULL,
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

-- Selfie verification (also applied at server start by src/migrate.js).
ALTER TABLE helpers ADD COLUMN IF NOT EXISTS face_embedding real[],
  ADD COLUMN IF NOT EXISTS verified_at timestamptz, ADD COLUMN IF NOT EXISTS verified_by text,
  ADD COLUMN IF NOT EXISTS selfie_upload_id uuid REFERENCES uploads(id);
