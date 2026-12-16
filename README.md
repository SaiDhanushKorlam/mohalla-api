# Mohalla API

Backend for Mohalla, a neighbourhood gig marketplace: customers post one-off jobs, verified helpers nearby get offered them in waves, the first to accept gets the job.

Built for free tiers: **Neon** (Postgres + PostGIS), **Clerk** (sign-in), **Backblaze B2** (files, with Neon as fallback), **Render** (hosting), **Razorpay** test mode (payments), **Firebase** (push).

## What's already done

The Neon project `mohalla` (Singapore region) is set up with every table, the matching functions and one pilot zone (a rectangle around Indiranagar, Bengaluru). `db/schema.sql` is the same schema, for recreating it elsewhere.

## How matching works

1. A customer posts a gig with a map pin. Pins outside every active zone are refused with "coming soon".
2. `run_wave()` in the database finds helpers who are available, ID-verified, police-checked where the category needs it, offer that category, and whose travel radius covers the pin.
3. The nearest 5 (in 250 m bands, then by rating, then whoever was offered work longest ago) get a push and 60 seconds to accept.
4. If nobody accepts, the next 5 are offered. The search widens from 2 km to 3 km to 5 km. If everyone in a wave declines, the next wave goes out at once. After 30 minutes with no one, the gig expires.
5. `accept_offer()` makes sure only the first accept wins.

Helpers see the job, the pay and a rounded distance, but not the exact pin or landmark, until they accept. Helper homes are stored rounded to about 110 m. Live location is only accepted while a helper is on the way, and is deleted when the job is done.

## Money

All amounts are in paise. Commission is capped at 3% of the gig value (`src/pricing.js`). Customers pay a booking fee of ₹19 (under ₹300), ₹29 (up to ₹1,000), ₹49 (up to ₹2,500) or ₹99 (above).

Payments go through Razorpay, never Mohalla's own account. Payment status moves `created` → `held` (paid) → `released` (job marked done). Paying the helper's share out automatically needs Razorpay Route enabled on your account; until then, release payouts from the Razorpay dashboard.

## Setup

You need accounts on Clerk, Backblaze, Render, Razorpay and (optionally) Firebase. All have free tiers.

1. **Neon**: Dashboard → project `mohalla` → Connect → copy the pooled connection string → `DATABASE_URL`.
2. **Clerk**: create an application → API keys → `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`. Turn on phone-number sign-in for India.
3. **Backblaze B2**: create a private bucket and an application key limited to it → `B2_BUCKET`, `B2_KEY_ID`, `B2_APP_KEY`, plus the bucket's S3 endpoint and region. Add a CORS rule on the bucket allowing `PUT` from your app's origin.
4. **Razorpay** (Test Mode): API keys → `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`. Add a webhook to `https://<your-render-url>/webhooks/razorpay` for `payment.captured` and `payment.failed`, and set its secret as `RAZORPAY_WEBHOOK_SECRET`.
5. **Firebase** (optional): project settings → service accounts → generate key → paste the JSON on one line into `FIREBASE_SERVICE_ACCOUNT`. Without it, offers are only logged.
6. **Render**: push this folder to a GitHub repo, then New → Blueprint → pick the repo. `render.yaml` sets everything up; fill in the secret values when asked.

Local run: `cp .env.example .env`, fill it in, then `npm install` and `npm run dev`.

## Tests

- `npm test`: pricing rules (3% cap, fee tiers).
- `npm run test:e2e`: the whole API against an in-memory Postgres with PostGIS. Three helpers, waves, accept races, police checks, live location, ratings, uploads. No accounts needed.

## API

All routes except the first four need a Clerk session token (`Authorization: Bearer <token>`).

| Method | Path | Who | What |
| --- | --- | --- | --- |
| GET | /health | anyone | Database reachable |
| GET | /categories | anyone | Active categories and floor prices |
| GET | /zones/check?lat&lng | anyone | Is this pin served? |
| GET | /quote?budgetPaise | anyone | Fee, commission, what the helper gets |
| GET, PATCH | /me | user | Profile (name, phone) |
| PUT | /helper | user | Become a helper: categories, home pin, radius, UPI ID |
| PATCH | /helper/availability | helper | Go online or offline |
| PUT | /helper/push-token | helper | Register the phone for offers |
| POST | /gigs | customer | Post a gig; the first wave goes out immediately |
| GET | /gigs/mine | user | Gigs posted or worked |
| GET | /gigs/:id | customer or assigned helper | One gig |
| POST | /gigs/:id/cancel | customer | Cancel while posted or matched |
| POST | /gigs/:id/done | customer | Mark done, release payment, delete live trail |
| POST | /gigs/:id/rate | either side | 1–5 stars, once |
| GET | /offers | helper | Open offers (no exact pin) |
| POST | /offers/:gigId/accept | helper | First accept wins |
| POST | /offers/:gigId/decline | helper | Decline |
| POST | /gigs/:id/on-the-way | assigned helper | Start the trip |
| POST, GET | /gigs/:id/location | helper sends, customer reads | Live location while on the way |
| POST | /payments/order | customer | Razorpay order for gig + fee |
| POST | /payments/verify | customer | Confirm checkout; money held |
| POST | /webhooks/razorpay | Razorpay | Payment captured or failed |
| POST | /uploads | user | Get an upload URL (B2) or ID (Neon fallback) |
| PUT, GET | /uploads/:id/content | owner | Neon fallback: send or read the file |

## Before real users

- **Verifying helpers**: set `id_verified` / `police_verified` in the `helpers` table after checking documents. There is no admin screen yet.
- **Telling customers**: the API logs when a gig is matched or expires; send those as push or SMS once the customer app has push tokens.
- **Render free tier sleeps** after a quiet spell, and the matcher pauses with it. Move to a paid instance before launch.
- **Zones**: replace the pilot rectangle with the real neighbourhood boundary.
