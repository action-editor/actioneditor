# BeeHiiv

The site's newsletter list. One of the app's marketing providers: core
`lib/marketing` announces what happened to a person and this integration keeps the list up to
date from it.

**Optional, and each site's own.** No publication, key or automation is named in the code. Without
`BEEHIIV_API_KEY` and a publication id nobody is subscribed anywhere, the Settings card shows
"Not subscribed", and the HighLevel referral welcome and reminders are not sent (nothing marks
them sent, so they go out once a list provider is on). HighLevel's contact tags carry on.

## Who owns what

- **The core** (`lib/marketing`) owns consent (`users.email_opt_in`, asked once at sign-in, the
  Settings toggle), the events (signed up, newsletter yes/no, paid, lifetime licence, referral
  phase), the record (`marketing_subscriptions`, `marketing_events`) and when the welcome and
  reminders count as sent.
- **This integration** turns those events into BeeHiiv calls and reports back the subscription id
  and status:

| Event | On BeeHiiv |
|---|---|
| newsletter yes | subscribe or reactivate (welcome email on, double opt-in off, `utm_source` = where they said it) |
| newsletter yes, with a purchase | subscribe without the welcome email; somebody who had left the list stays off it |
| newsletter no | unsubscribe |
| goals | tag `goal:<id>` for each and take off the ones dropped (`lib/onboarding/goals.ts`); only for someone who said yes to the newsletter |
| paid | tag `member`, untag `free` |
| purchase | the fields of its thank-you, then the automation that sends it, if that is live (`docs/marketing-fields.md`); only for someone who is on the list |
| referral | tag `ghl-affiliate`, the phase (`ghl-lead` / `ghl-trial` / `ghl-paid` / `ghl-unpaid`) and the agency plan (`ghl-97` / `ghl-297` / `ghl-497-saas`); start the welcome or a reminder automation |
| plans | the plan fields of their email updates (`docs/marketing-fields.md`); only for someone who said yes to the newsletter |
| signed up, lifetime licence | nothing (the list is opt-in) |

Its status is BeeHiiv's own word (`active`, `pending`, `inactive`, …). People unsubscribe on
BeeHiiv's side too, so the status is read back after every change, on each webhook delivery, and
by the daily core cron `/api/cron/marketing-reconcile`.

## Setup

1. `BEEHIIV_API_KEY`, and the publication's id (`pub_…`) in /admin → Site → Newsletter or as
   `BEEHIIV_PUBLICATION_ID`.
2. In BeeHiiv, add a webhook to
   `https://<your site>/api/beehiiv/webhook?token=<BEEHIIV_WEBHOOK_TOKEN>` for the
   subscription events (created, confirmed, paused, resumed, deleted, list subscribed and
   unsubscribed). BeeHiiv does not sign deliveries; the token is the check.
3. For the emails about plan pages, make the fields (`pnpm exec tsx scripts/beehiiv-fields.ts --yes`) and copy the
   email and its automation from /admin → Plan emails. That automation calls the same address with
   `&refresh=plans&zone=<time zone>` before it sends.
4. For HighLevel referrals, publish API-triggered automations and set their `aut_…` ids in /admin →
   Site → Newsletter or as `BEEHIIV_GHL_*_AUTOMATION_ID`. One without an id is not sent.
5. For the thank-you after a purchase, copy its email from /admin → Access and set its automation's `aut_…` id in
   /admin → Site → Newsletter. Without one the site sends that email itself.

## Files

- `provider.ts`: the marketing provider (what each event does).
- `api.ts`: BeeHiiv's API (subscribe, unsubscribe, read by email, tags, fields, automations). No database.
- `referral.ts`: the HighLevel referral tags and automations.
- `webhook.ts` and `routes/webhook.ts`: the receiver. It logs each delivery once in
  `marketing_events` (provider `beehiiv`) and re-reads the accounts with that email. With
  `refresh=plans` it logs nothing: it writes the subscriber's plan fields and starts the day's weekly
  readings of their plans.
