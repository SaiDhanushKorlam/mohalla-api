// Small changes applied when the server starts, so the live database never needs a manual SQL step.
// Every step is safe to run again.
import { q } from './db.js';

export async function migrate() {
  // One open job type: people describe what they need in their own words, and any verified
  // helper can take it. The older job types stay so past gigs still read correctly.
  await q(`INSERT INTO categories (id, name_en, name_hi, floor_paise, unit, needs_police_check, active, start_mode)
           VALUES ('open', 'Anything', 'Anything', 10000, 'job', false, true, 'photo') ON CONFLICT (id) DO NOTHING`);
  // The customer is often not at the spot (a queue, a parcel), so the helper may start with the code or a photo there.
  await q(`UPDATE categories SET start_mode = 'photo' WHERE id = 'open' AND start_mode <> 'photo'`);
  // Helpers verify themselves with a live selfie; we keep the face signature (to stop one person
  // making several helper accounts) and the selfie (shown to their customers), never an ID card.
  await q(`ALTER TABLE helpers ADD COLUMN IF NOT EXISTS face_embedding real[],
           ADD COLUMN IF NOT EXISTS verified_at timestamptz, ADD COLUMN IF NOT EXISTS verified_by text,
           ADD COLUMN IF NOT EXISTS selfie_upload_id uuid REFERENCES uploads(id)`);
  const { rows } = await q(`SELECT pg_get_functiondef('public.run_wave(uuid,integer,integer)'::regprocedure) AS def`);
  const def = rows[0]?.def || '';
  const from = 'AND g.category = ANY (h.categories)';
  let next = def.replace(from, "AND (g.category = 'open' OR g.category = ANY (h.categories))");
  // Like Uber or Ola: anyone can get the offer, closest first. The search keeps widening out to
  // 50 km, and a helper's own travel distance no longer hides gigs from them.
  next = next.replace('ARRAY[2000, 3000, 5000]', 'ARRAY[2000, 3000, 5000, 10000, 25000, 50000]')
    .replace('ST_DWithin(h.home, g.location, LEAST(r, h.radius_m))', 'ST_DWithin(h.home, g.location, r)')
    .replaceAll('search_radius_m = 5000 WHERE id = p_gig', 'search_radius_m = 50000 WHERE id = p_gig');
  if (next !== def) await q(next);
}
