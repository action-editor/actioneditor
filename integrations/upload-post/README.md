# Upload-Post

Posting through a person's own [Upload-Post](https://upload-post.com) account. One of the app's
publishers: core `lib/posting` decides what is posted, records it in the one post history
(`publish_receipts`) and enforces the queue's rules; this plugin only speaks Upload-Post's API.
The other publisher is HighLevel (`integrations/highlevel`).

**Own keys only.** This install holds no Upload-Post key. A person opens an Upload-Post account
(free or paid), pastes their API key in Settings → Keys, and their plan there decides
what they can post. Nothing needs setting up for the plugin to be offered; a `SOCIAL_PUBLISHERS`
list without `upload-post` removes it.

## What a person does

1. Opens an Upload-Post account (the link in Settings goes to `UPLOAD_POST_SIGNUP_URL`, or
   upload-post.com).
2. Pastes the API key. It is checked (`GET /uploadposts/me`), stored encrypted in
   `publisher_connections`, and never shown again.
3. Presses "Connect social accounts": Upload-Post's own connect page opens for their first
   profile (one is made for this app when they have none). Back here, the accounts are imported
   into `user_social_connections` with `publisher = 'upload-post'` and `hosting = 'own'`.

Those accounts are then picked like any other, in the queue, pipelines and the board.

## What works

| | |
|---|---|
| Videos, pictures and text | Facebook, LinkedIn, X, Threads, Bluesky, Google Business, Discord, Telegram, Mastodon, WordPress |
| Not everything | TikTok, Instagram and Pinterest (videos and pictures), YouTube (videos), Lemmy (pictures and text) |
| Text only | Slack, Nostr, Dev.to, Hashnode, Whop, Listmonk (each post is an email campaign to the connected list) |
| Post now | a background upload (`async_upload`); the outcome is read from `/uploadposts/status` when the person opens their post history (`lib/posting/settle.ts`) |
| Schedule | native (`scheduled_date`); a time under two minutes away is posted now |
| Move a scheduled post | in place (`PATCH /uploadposts/schedule/<job>`), until a minute before its time |
| Cancel | `DELETE /uploadposts/schedule/<job>`. A job Upload-Post no longer lists may have been posted, so it is never reported as cancelled |
| Duplicates | our receipt key is sent as `Idempotency-Key`; a request that gets no answer is recorded as unknown and never sent again |

Upload-Post's own limits apply and are reported as they are: the free plan has 10 uploads a
month and no TikTok, and each platform has a daily cap per account.

Accounts held this way never count toward the plan's social account limit (that limit counts
accounts on the shared HighLevel location only) and post on any plan.

The list is `UPLOAD_POST_SUPPORT` in `map.ts`. Discord, Telegram, Slack, Mastodon and the rest that use a
webhook, token or password are connected on Upload-Post's own connect page; we never see those.

## Not done

- Reddit: Upload-Post lists it and refuses every post (503 `reddit_unavailable`, read 2026-12-16).
  Add it to `UPLOAD_POST_SUPPORT` when they restore it; it needs a `subreddit` per account.
- Videos and pictures go to Slack, Dev.to, Hashnode, Nostr, Whop and Listmonk by no route of theirs.
- Upload-Post's webhooks are not used: they are set per Upload-Post account, and setting one
  would replace a webhook the person already has. Status is polled instead.
- Pinterest needs a board id in the account's platform settings; there is no board picker yet.
- Facebook and LinkedIn post to the account's default page unless `pageId` is set in the
  platform settings.

## Env

| Name | |
|---|---|
| `UPLOAD_POST_SIGNUP_URL` | Optional. Where the sign-up link goes (an affiliate link). Defaults to `https://upload-post.com`. |
| `UPLOAD_POST_TEST_API_KEY` | Optional, for local test scripts only. The app never reads it. |
| `UPLOAD_POST_API_BASE` | Optional. Defaults to `https://api.upload-post.com/api`. |

## Trial reels

An Instagram reel set to `trialReel` (`lib/posting/trial-reels.ts`) is sent with `share_mode`: `TRIAL_REELS_SHARE_TO_FOLLOWERS_IF_LIKED` (auto) or `TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS` (manual). Upload-Post's docs ask for a public account with at least 1,000 followers, and Instagram limits how many go out in a while (`instagram_trial_reel_limit_reached`).

## Files

- `map.ts`: pure. Upload-Post's field names for a resolved post, and what its answers mean.
- `api.ts`: one call with a key. Server only.
- `publisher.ts`: the `Publisher` core registers in `lib/posting/publishers.ts`.
- `connect.ts`: the `PublisherConnect` core registers in `lib/posting/connections.ts`.

Tests: `test/posting-upload-post.test.ts` (recorded answers, no network).
