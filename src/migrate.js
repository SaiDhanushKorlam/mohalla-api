// Small changes applied when the server starts, so the live database never needs a manual SQL step.
// Every step is safe to run again.
import { q } from './db.js';

export async function migrate() {
  // One open job type: people describe what they need in their own words, and any verified
  // helper nearby can take it. The older job types stay so past gigs still read correctly.
  await q(`INSERT INTO categories (id, name_en, name_hi, floor_paise, unit, needs_police_check, active, start_mode)
           VALUES ('open', 'Anything', 'Anything', 10000, 'job', false, true, 'photo') ON CONFLICT (id) DO NOTHING`);
  // The customer is often not at the spot (a queue, a parcel), so the helper may start with the code or a photo there.
  await q(`UPDATE categories SET start_mode = 'photo' WHERE id = 'open' AND start_mode <> 'photo'`);
  const { rows } = await q(`SELECT pg_get_functiondef('public.run_wave(uuid,integer,integer)'::regprocedure) AS def`);
  const def = rows[0]?.def || '';
  const from = 'AND g.category = ANY (h.categories)';
  if (def.includes(from)) await q(def.replace(from, "AND (g.category = 'open' OR g.category = ANY (h.categories))"));
}
