# ArcQuests

ArcQuests is a gig marketplace for in-person help: customers post one-off jobs and pay up front, verified helpers nearby get offered them in waves, and every step of the job leaves proof so that disputes are settled by evidence.

This repo is the whole application: the back end (`src/`) and the web app people use (`web/`), served together by one server. Open `/` and you land in the app at `/app/`.

Built for free tiers: **Neon** (Postgres + PostGIS), **Clerk** (sign-in), **Backblaze B2** (files, with Neon as fallback), **Render** (hosting), **Razorpay** test mode (payments), **Firebase** (push).

## What's already done

The Neon project `mohalla` (Singapore region) is set up with every table, the matching functions and one pilot zone (a rectangle around Indiranagar, Bengaluru). To set up a fresh database, paste `db/setup.sql` into Neon's SQL Editor and run it (it is `db/schema.sql` and `db/migrations/002_proof_and_disputes.sql` combined).

## The web app

Mobile-first, plain JavaScript with no build step (`web/index.html`, `web/app.css`, `web/app.js`). It reads `/config` to know how to sign in and pay.

| Screen | Who | What it does |
| --- | --- | --- |
| Sign in | everyone | Clerk phone sign-in, then name and phone number on first visit |
| Need help | customer | Signboards for each job type, the customer's live and past gigs |
| Post a gig | customer | Description, when, map pin with a "we serve this spot" check, landmark, budget, the refund table, policy tick box, Razorpay payment |
| Gig page | customer | Progress, the start and end codes, helper's name and phone, live distance while they travel, proof photos, the 24-hour countdown, confirm, cancel (with the exact refund), report a problem, "never came" (unlocks 30 minutes after the agreed time), rating, full timeline |
| Earn | helper | Sign-up with home pin, UPI ID and ID photo; online/offline switch; offers with a 60-second countdown; jobs list; strikes |
| Job page | helper | On my way (shares live location), I've arrived (checks the phone's location against the pin), start code or photo at the spot, end code or proof photo, "customer not here" with the 15-minute wait and call count, report a problem, back out, rating |
| Admin | admins | Helpers waiting for ID or police checks, with their ID photos; open disputes with check-in distance, times, call count, photos and the full timeline; decide 0, 50 or 100% and give a strike |

Notifications are by polling for now: the open screen refreshes every few seconds. Push notifications to closed phones need Firebase set up in a mobile app.

## A gig, step by step

| Status | What happens | Proof recorded |
| --- | --- | --- |
| `posted` | Customer accepts the refund policy and pays. Matching starts only once Razorpay confirms the payment. | Policy accepted |
| `matched` | First helper to accept gets it. The customer's app shows a 4-digit **start code** and **end code**; the helper never sees them. | Time |
| `on_the_way` | Helper sets off. Live location is shared with the customer. | Time, live trail (deleted after) |
| `arrived` | Check-in only works within **150 m** of the pin. Apps reporting a faked location are refused. | Location and distance |
| `in_progress` | Helper enters the customer's start code. For jobs where the customer is usually elsewhere (queues, pet sitting, tiffin, car cleaning) a photo taken at the spot works instead. | Code or photo; 5 wrong codes lock it |
| `awaiting_confirmation` | Helper finishes with a proof photo. The customer has **24 hours** to confirm or report a problem, otherwise the helper is paid automatically. | Photo |
| `done` | Closed with the end code, the customer's confirmation, or the 24-hour auto-release. Both sides can rate. | Settlement |

`GET /gigs/:id/timeline` shows both sides every step with its time and distance.

## Who gets what

The rules live in `src/pricing.js` (`settlement()`), and every outcome adds up to exactly what the customer paid. ArcQuests takes 3.4%: a 1.7% service fee added for the customer and 1.7% from the helper's share. Razorpay keeps its fee (2% + GST = 2.36%) even on refunds, so **every refund is net of that fee**. For a ₹500 gig (customer pays ₹508.50; Razorpay's fee is ₹12):

| Outcome | Customer gets back | Helper gets | Notes |
| --- | --- | --- | --- |
| Job done | ₹0 | ₹491.50 | ₹17 to ArcQuests, ₹12 of it to Razorpay |
| Cancelled before a helper accepts | ₹496.50 | ₹0 | Everything minus the gateway fee |
| Cancelled after accept, before the helper sets off | ₹488 | ₹0 | Service fee and gateway fee kept |
| Cancelled once the helper is on the way or has arrived | ₹288 | ₹200 | Show-up payment |
| Customer not there (after 15 min wait and 2 calls) | ₹288 | ₹200 | Show-up payment; customer strike |
| Helper never comes (30 min after the agreed time, no check-in) | ₹496.50 + ₹50 credit | ₹0 | Helper strike |
| Nobody accepts in 30 minutes | ₹496.50 | ₹0 | |
| Dispute decided 0% / 50% / 100% refund | ₹0 / ₹238 / ₹496.50 | ₹491.50 / ₹245.75 / ₹0 | Decided by an admin |

The show-up payment is 40% of the gig, at least ₹50 and at most ₹300, never more than the gig itself. Credit is used automatically on the customer's next gig.

`GET /policy/cancellation?budgetPaise=` returns this table for any amount, for the checkout screen. India's e-commerce rules expect the refund policy to be shown before payment, so the API refuses a gig unless `acceptPolicy: true` is sent.

## When the two sides disagree

- **"The customer wasn't there."** The helper claims it in the app. It pays out automatically only if they checked in within 150 m, waited 15 minutes and called at least twice through the app. Otherwise the API lists what is missing.
- **"The helper never came."** The customer can report it 30 minutes after the agreed time, and only if the helper never checked in. If they did check in, the customer has to open a dispute.
- **Anything else** (bad work, unfinished, safety): either side opens a dispute with up to 5 photos while the job is running or waiting for confirmation. Payment freezes, and an admin sees the timeline, check-in distance and call count, then chooses a 0, 50 or 100% refund and optionally a strike.

**Strikes:** customer no-show, helper no-show, a helper backing out after setting off, or an admin's decision. 3 strikes in 30 days suspends the account for 30 days: it can't post, accept or go online. Suspended helpers get no offers.

**Honest limits:**
- Calls are logged by the helper's app and marked *unverified* until a masked-calling provider (e.g. Exotel) is connected and reports calls itself.
- Phone location can be faked. The app should send `mockLocation: true` when Android reports a mock location, and the code requirement for in-person jobs covers the rest.

## Money flow

All amounts are in paise. Payments go through Razorpay, never ArcQuests' own account. Payment status moves `created` → `held` (paid at posting) → `released`, `refunded` or `partially_refunded` when the gig closes. Refunds are sent through the Razorpay API automatically. Paying the helper's share out automatically needs Razorpay Route enabled on your account; until then, release payouts from the Razorpay dashboard using the `settlements` table.

## Matching

1. `run_wave()` in the database finds helpers who are available, ID-verified, not suspended, police-checked where the category needs it, and within the current search ring of the pin.
2. The nearest 5 (in 250 m bands, then by rating, then whoever was offered work longest ago) get a push and 60 seconds to accept.
3. If nobody accepts, the next 5 are offered, widening from 2 km to 3, 5, 10, 25 and finally 50 km, closest helpers first, like Uber or Ola. If everyone in a wave declines, the next wave goes out at once. If a helper backs out, everyone except those who declined can be offered it again.
4. `accept_offer()` makes sure only the first accept wins.

Helpers see the job, the pay and a rounded distance, but not the exact pin or landmark, until they accept. Helper homes are stored rounded to about 110 m.

## Setup

You need accounts on Clerk, Backblaze, Render, Razorpay and (optionally) Firebase. All have free tiers.

1. **Neon**: Dashboard → project `mohalla` → Connect → copy the pooled connection string → `DATABASE_URL`.
2. **Clerk**: create an application → API keys → `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`. Use Google and email sign-in: Clerk does not send sign-in texts to Indian numbers, and phone sign-in is a paid feature. The app collects phone numbers itself after sign-in. Put your own Clerk user id in `ADMIN_USER_IDS`.
3. **Backblaze B2**: create a private bucket and an application key limited to it → `B2_BUCKET`, `B2_KEY_ID`, `B2_APP_KEY`, plus the bucket's S3 endpoint and region. Add a CORS rule on the bucket allowing `PUT` from your app's origin.
4. **Razorpay** (Test Mode): API keys → `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`. Add a webhook to `https://<your-render-url>/webhooks/razorpay` for `payment.captured` and `payment.failed`, and set its secret as `RAZORPAY_WEBHOOK_SECRET`.
5. **Firebase** (optional): project settings → service accounts → generate key → paste the JSON on one line into `FIREBASE_SERVICE_ACCOUNT`. Without it, notifications are only logged.
6. **Render**: New → Blueprint → pick this repo. `render.yaml` sets everything up; fill in the secret values when asked.

Without Razorpay keys (local testing), gigs count as paid as soon as they are posted.

Local run: `cp .env.example .env`, fill it in, then `npm install` and `npm run dev`, and open http://localhost:3000.

To try the app locally without Clerk, add `DEV_AUTH=1` to `.env`: you sign in by typing a name, so you can open three browser windows as a customer, a helper and an admin. Without Razorpay keys, gigs count as paid when posted. The server refuses to start with `DEV_AUTH=1` on Render or with `NODE_ENV=production`.

**Clerk and your domain:** a Clerk *development* instance works on the Render address (`https://mohalla-api.onrender.com`). Clerk's *production* instance needs a domain you own; switch when you have one.

## Tests

- `npm test`: every money rule (3.4% split 1.7% + 1.7%, net refunds, show-up limits, each outcome adds up, dispute splits).
- `npm run test:e2e`: the whole back end against an in-memory Postgres with PostGIS, 50 checks. Codes, check-in distance, photo proof, auto-release, every cancellation stage, both kinds of no-show, backing out, disputes, strikes and suspension, credit, expiry. No accounts needed.
- `npm run test:browser`: the web app in headless Chrome, 45 checks. A helper signs up with an ID photo, an admin verifies them, a customer posts and pays; then a full gig with check-in (refused 650 m away, accepted near the pin), wrong and right codes, rating; a gig with photo start and proof, a dispute and an admin's 50/50 decision; and a cancellation that pays the helper for coming. Needs Chrome (`CHROME_PATH`).

## API

All routes except the first five need a Clerk session token (`Authorization: Bearer <token>`).

| Method | Path | Who | What |
| --- | --- | --- | --- |
| GET | /health | anyone | Database reachable |
| GET | /categories | anyone | Active categories, floor prices, start mode |
| GET | /zones/check?lat&lng | anyone | Is this pin served? |
| GET | /quote?budgetPaise | anyone | Fee, commission, what the helper gets |
| GET | /policy/cancellation?budgetPaise | anyone | Refund at every stage, for checkout |
| GET, PATCH | /me | user | Profile, credit, strikes, suspension |
| PUT | /helper | user | Become a helper: home pin, UPI ID |
| PATCH | /helper/availability | helper | Go online or offline |
| PUT | /helper/push-token | helper | Register the phone for offers |
| POST | /gigs | customer | Post a gig (`acceptPolicy: true`); returns the Razorpay order |
| POST | /gigs/:id/pay | customer | New Razorpay order if the first one failed |
| POST | /payments/verify | customer | Confirm checkout: money held, matching starts |
| POST | /webhooks/razorpay | Razorpay | Payment captured or failed |
| GET | /gigs/mine | user | Gigs posted or worked |
| GET | /gigs/:id | customer or helper | One gig, with codes (customer only) and settlement |
| GET | /gigs/:id/timeline | customer, helper, admin | Every step with time and distance |
| POST | /gigs/:id/cancel | customer | Refund by stage |
| POST | /gigs/:id/done | customer | Confirm: helper paid |
| POST | /gigs/:id/helper-no-show | customer | Helper never came |
| POST | /gigs/:id/rate | either side | 1–5 stars, once |
| GET | /offers | helper | Open offers (no exact pin) |
| POST | /offers/:gigId/accept | helper | First accept wins |
| POST | /offers/:gigId/decline | helper | Decline |
| POST | /gigs/:id/withdraw | helper | Back out; strike if already on the way |
| POST | /gigs/:id/on-the-way | helper | Start the trip |
| POST | /gigs/:id/arrive | helper | Check in at the pin (`lat`, `lng`, `mockLocation`) |
| POST | /gigs/:id/start | helper | Start code, or photo where allowed |
| POST | /gigs/:id/call-attempt | helper | Log a call to the customer |
| POST | /gigs/:id/complete | helper | End code, or proof photo (24 h to confirm) |
| POST | /gigs/:id/customer-no-show | helper | Customer not there: show-up payment if the evidence is there |
| POST | /gigs/:id/disputes | either side | Report a problem; payment freezes |
| POST, GET | /gigs/:id/location | helper sends, customer reads | Live location while on the way |
| POST | /uploads | user | Get an upload URL (B2) or ID (Neon fallback) |
| PUT, GET | /uploads/:id/content | owner; job photos also the other side | Neon fallback: send or read the file |
| GET | /admin/disputes?status=open | admin | Disputes with evidence |
| POST | /admin/disputes/:id/resolve | admin | 0, 50 or 100% refund, optional strike |
| POST | /admin/helpers/:userId/verify | admin | Mark ID and police checks done |
| POST | /admin/users/:userId/unsuspend | admin | Lift a suspension |

## Before real users

- **Telling customers**: the API logs when a gig is matched, the helper arrives, the job is finished, or a refund is made. Send those as push or SMS once the customer app has push tokens.
- **Masked calling**: connect a provider so calls are verified, not self-reported.
- **Render free tier sleeps** after a quiet spell, and the matcher and auto-release pause with it. Move to a paid instance before launch.
- **Zones**: replace the pilot rectangle with the real neighbourhood boundary.
