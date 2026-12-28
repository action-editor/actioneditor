# HighLevel (marketing and posting)

Every account as a contact on the app's shared HighLevel location, tagged so HighLevel workflows
can act on it. One of the app's marketing providers: core `lib/marketing` announces what
happened to a person and this provider tags the contact.

HighLevel's tokens, sign-in and marketplace app are core (`lib/ghl`, with the contacts API in
`lib/ghl/contact-mirror.ts`). Three things live here: the choice of marketing tags, posting, and
account storage.

## Account storage

HighLevel's Media Library as an account store:
`storage.ts` is the store core's chain runs (`ACCOUNT_STORES`, default `highlevel`).
Behind it: the shared location's per-user folders and uploads (`shared-storage.ts`,
`shared-user-folder.ts`), listings and their index (`media-list.ts`, `folder-index.ts`), moves
(`media-relocate.ts`), the nightly ledger sync (`shared-ledger-sync.ts`), copies of a file at a
URL (`url-copy.ts`), the My Files browser (`my-files.ts`, `browse.ts`) and the `/api/ghl/media/*`
handlers (`routes/media/`). `browser.ts` is what core code a tab also runs may import: the file
types HighLevel takes, the walk of a person's My Files and the own-location check. An
`ACCOUNT_STORES` list without `highlevel` keeps every account's files in the other stores.

## Posting

HighLevel's Social Planner as one of the app's publishers.
Core `lib/posting` decides what is posted, records it in the one post history
(`publish_receipts`) and enforces the queue's rules; `publisher.ts` only speaks HighLevel:
create a post (now, or with a `scheduleDate` HighLevel fires itself), move it (`PUT`), delete it.
`map.ts` is the pure field mapping, pinned by `test/posting-highlevel-payload-golden.test.ts`.

- Own: accounts on a location the person linked by signing in to HighLevel (Settings → Keys:
  "Connect your HighLevel", then "Import accounts"). Any plan, never counted. This is how
  people use HighLevel here; its free trial is enough to start.
- Hosted: accounts on this install's shared location. **Off by default** (owner's decision,
  2026-12-01: people post through their own accounts). With `HIGHLEVEL_HOSTED_POSTING=1` they
  can be connected and posted to again; they then count toward the plan's social account limit
  and need a paid plan. While off, connecting is refused, a new post to one is refused with a
  message that points to Settings → Keys, and moving or cancelling an earlier post still works
  (`lib/posting/hosted.ts`).
- A time less than five minutes away is posted now. HighLevel reports nothing after it accepts
  a post, so a scheduled post is read as posted once its time has passed. It has no X connection.
- `HIGHLEVEL_HOSTED_POSTING=1` turns the shared location on. `HIGHLEVEL_SIGNUP_URL` is where the "start a HighLevel trial" link in Settings goes;
  `HIGHLEVEL_POSTING_USER_ID` is the HighLevel user posts on the shared location are made as.
  Both are optional.
- A `SOCIAL_PUBLISHERS` list without `highlevel` removes posting through it.

## Marketing

**On by default**, since the shared location is core; a `MARKETING_PROVIDERS` list without
`highlevel` turns it off.

| Event | On the contact |
|---|---|
| signed up | make it, tagged `app-signup` / `team-seat`, `site:<site>`, `newsletter:on|off` |
| newsletter yes / no | swap `newsletter:on` and `newsletter:off` |
| goals | tag `goal:<id>` for each and take off the ones dropped; never makes a contact |
| paid | tag `plan:<KEY>` (making the contact for an account older than the mirror) |
| lifetime licence | tag `<seller>-activation` (e.g. `paypal-activation`); never makes a contact |
| referral | nothing |

Its id in `marketing_subscriptions` is the contact id (also on `users.ghl_contact_id`, which
core HighLevel code reads); its status is the newsletter tag the contact carries. HighLevel has
no status of its own to read back, so the daily re-read skips it.

An account its team's owner made by typing the address becomes a contact at its first sign-in,
not before (`lib/auth/app.ts`): the address was someone else's to give.
