# FirstPromoter

The feed for HighLevel referral access. People who sign up to HighLevel through our affiliate link
get Action Editor access; the HighLevel Affiliate Portal runs on FirstPromoter, which tells us about
each referral (lead, trial, paid, cancelled) through postbacks and webhooks.

**Required in production.** Without `FIRSTPROMOTER_POSTBACK_SECRET` the route answers 503, nothing
is recorded, and referred people never get access.

## Who owns what

- **This integration** checks the secret, turns postbacks and webhooks into one event shape
  (`postbacks.ts`), logs every event in `firstpromoter_events`, and hands the referral's state to
  the core.
- **The core** (`lib/ghl/referral-access.ts`, `lib/ghl/referral-lifecycle.ts`) owns the referral
  record (`ghl_referrals`), the status type (`GhlReferralStatus`) and the access rules: the trial
  window, the paid month, grace, dunning emails (`/api/cron/ghl-referral-dunning`). Plan
  entitlements read it. Core never imports this folder, so another affiliate feed could call `recordGhlReferralUpdate` the same way.

## Setup

1. Set `FIRSTPROMOTER_POSTBACK_SECRET` to a long random string (the app's environment and `.env.local`).
2. Open `GET /api/firstpromoter/postbacks?setup=1&token=<secret>`. It returns the postback URLs to
   paste into the Affiliate Portal, under Postbacks
   ([FirstPromoter's guide](https://help.firstpromoter.com/en/articles/9625829-how-to-set-up-postbacks-on-firstpromoter)).
3. JSON webhooks from the company side
   ([payload](https://docs.firstpromoter.com/webhooks/payload)) go to the same URL with the token.

## Files

- `postbacks.ts`: parsing and the secret check.
- `routes/postbacks.ts`: the handler; logs the event, then calls `recordGhlReferralUpdate` and
  `applyGhlReferralLifecycle` in the core.
- `index.ts`: what the rest of the app may import (the postback path and setup URLs).
- `manifest.ts`: env vars, routes, webhooks and migrations, checked by
  `test/integrations-manifest.test.ts`.

Tables (`supabase/schema.sql`): `firstpromoter_events` (this integration) and `ghl_referrals` (core).
Tests: `test/firstpromoter-postbacks.test.ts`, `test/plan-entitlements-comps.test.ts`.
