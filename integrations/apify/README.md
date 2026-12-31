# Apify

A person's own [Apify](https://www.apify.com) API key, added in Settings → Keys. It can be kept:

- **In this browser**: in the vault behind the master password (`lib/keys/device-service-keys.ts`).
  It never reaches this site's server; the tab asks Apify itself.
- **On the account**: sealed in `user_provider_credentials` (`lib/credentials/provider-credentials.ts`),
  saved and removed through `app/api/keys/service`.
- **In both places.**

A key on the account can be shared with other people (`lib/keys/shares.ts`). They choose "Use this
key" before anything runs on it, and never see it.

## What uses the key

Research → Content Ideas and the analysis of a plan page, only when the person presses a button that says
about what it can cost (`lib/business/post-numbers.ts`, `posts.ts` here): the newest posts, with their public
numbers, of their own accounts that no connected service reads, and of the accounts to watch in their industry. One run
for each platform (Instagram, TikTok, YouTube, Facebook), at most two at a time, which is what a free
Apify plan's memory holds: `POST /v2/acts/<actor>/runs`, then `GET /v2/actor-runs/<id>?waitForFinish=60`
until it is over, then the posts from its dataset. Each post is charged, so the number of posts
asked for is the limit on the cost; the prices in `posts.ts` are the free plan's, read 2026-12-28.

A platform can make a run slow, so it is stopped after 140 seconds and what it had read by then is used
(`whole` is false), but for a profile it has fewer than four posts of: those can be old ones pinned to its
top, and say nothing of the others. The accounts it did not get to are due again at the next reading. `gone` names the
profiles the platform says do not exist; each platform says so in its own way (`gone` of a `Scraper`).
An industry's posts are kept for everyone in it and not paid for again within six days.

Two more things are asked for with the industry's posts, and kept for everyone in it too:

- **Search** (`search.ts`, `lib/business/market-search.ts`): the five best posts of the last month for each of
  five searches, on YouTube (by views) and TikTok (by likes), once in six days for an industry and area. The scrapers of
  Instagram and Facebook have no search by views.
- **What a video says** (`words.ts`, `lib/business/market-videos.ts`): the subtitles of the five best videos, once for
  each video. YouTube's and TikTok's cost what a post costs; a TikTok video without subtitles of its own is left alone,
  since writing it out costs five cents a minute. Instagram's reader writes a reel out for about five cents a
  minute that was begun, so its run is capped at 25 cents. Facebook's gives none.

A plan page's **weekly numbers** (`lib/business/plan-readings.ts`) are the one use nobody presses a button
for. Someone who may change the plan turns them on for it, with a key of their own (not one shared with them) and the most
they may use in 30 days, and the site's owner has to have them on in /admin → Plan emails. The run is not
waited for: `POST /v2/acts/<actor>/runs` with `maxTotalChargeUsd`, which Apify keeps to, and a webhook of
that one run to `/api/plan-read/<name>` ([docs](https://docs.apify.com/platform/integrations/webhooks/ad-hoc-webhooks)).
TikTok's reader takes no run capped under $0.50, and Facebook's none under $0.0062; the plan's own limit
counts what the posts asked for cost.

The server reads the key with `getProviderSecrets(db, userId, "apify")` (`{ apiKey }`), which already
answers with a shared key the person chose, and records its use with `recordSharedKeyUse`. A key kept
only in the browser (`getDeviceServiceKey(vault, "apify")`) is not used for this. Apify is paid: run it
only when a person asked for it, never from a cron, and on their own key.

The one exception is the **first reading** (`lib/site-ai/apify.ts`): a site's owner can add an Apify key of the
site's in /admin → Site AI and turn on that it pays, once for each new person, for reading that person's own posts.

## What is left of the credit

`GET /v2/users/me/limits` says how much the account may use in its month, how much it did, and when the month
ends ([docs](https://docs.apify.com/api/v2/users-me-limits-get.md)). A plan's form asks it (`apifyCredit`)
before somebody presses the button: with nothing left no post is read, and the page says until when, instead
of naming accounts that "could not be read". A run started without credit is refused with 402. A key with limited
permissions may not ask; the work then starts as it always did. Whoever uses a shared key is told that its credit is used up, never how
much there is.

A private Instagram profile gives no error: the run ends well, with nothing of that profile. `readPublicPosts`
(`lib/business/post-numbers.ts`) keeps that apart from a profile that does not exist, and from a run that was stopped before it came to it.

**Nothing to set up.** The install needs only the secret that seals stored keys (`CREDENTIALS_KEY`,
or `GHL_SHARED_SECRET` when it is unset).

A person makes a key at <https://console.apify.com/settings/integrations>. The sign-up link in the
form is the project's affiliate link (`https://www.apify.com?fpr=actioneditor`) and says so.

## Checking a key

`GET https://api.apify.com/v2/users/me` with `Authorization: Bearer <key>`
([docs](https://docs.apify.com/api/v2/users-me-get.md)). Only the account's id and username are read.
A key with limited permissions is answered 403 there, so `GET /v2/users/me/identity` is asked next,
which works with every key. 401 is a refused key, and a refused key is never kept. Both the preflight
and the answer allow any origin (checked 2026-12-28).
