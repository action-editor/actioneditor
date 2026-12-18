# Running the app on your computer against your site

A hosted site (HighLevel AI Studio Cloud) keeps its database key to itself, so a copy of the app on your computer cannot open the site's database directly. Instead it goes through the site: you create a local development key on the site, and your copy sends its database, sign-in and storage calls to the site's gateway, which passes them on with the site's own key.

This is for the site's owner, to change the app's code. People who only use a site need none of it: the desktop app signs in to a site as a person, with that person's access.

## Set it up

1. On the site, sign in as an owner (an `ADMIN_EMAILS` address) and open `/admin` → **Site** → **Local development**. Tick **Let my own computer run the app against this site** and save.
2. Press **Create a key**. The key is shown once.
3. Open `https://<your site>/.well-known/action-editor`. Under `supabase` it lists the site's `url` and `anonKey`.
4. In your copy's `.env.local` set:

   ```
   AE_DEV_SITE=https://<your site>
   AE_DEV_SITE_KEY=<the key>
   PUBLIC_SUPABASE_URL=<supabase.url>
   PUBLIC_SUPABASE_ANON_KEY=<supabase.anonKey>
   GHL_SHARED_SECRET=<any long random string of your own>
   ```

   `SUPABASE_SERVICE_ROLE_KEY` is not needed: the key takes its place while the server runs.
5. `pnpm dev` (the TanStack Start server, what AI Studio runs). The server says which site's data it is using when it starts, and warns when `PUBLIC_SUPABASE_URL` is not the address the site lists.

## What to know

- **It is the site's real data.** What you create, change or delete locally is created, changed or deleted on the site. Jobs you start are picked up by the site's machines.
- **The key is as powerful as the database key** while it works. Keep it out of the repository and to yourself.
- **A key works for 14 days.** Creating a new one ends the old one at once; **End the current key** or unticking the setting ends it without a replacement. Every server of the site follows within 30 seconds.
- **While the setting is off the gateway is not found** (404), whatever key is sent.
- **Only three Supabase services are reachable**: the database (`rest/v1`), sign-in administration (`auth/v1`) and storage (`storage/v1`).
- **Only your server's own calls go through the site.** The browser's sign-in and file links go straight to Supabase as on the site, so nothing saved in the database names the gateway.
- **Large uploads made by the server** pass through the site and are limited by what the site's host accepts in one request. Uploads from the browser are not affected.
- **`pnpm db:push` (and `db:migrate`) can update the site's database**, once you also tick **Let that key update the database** and save. It lists the migrations in `supabase/migrations` the site has not run, asks, and runs them in order the way `/admin` → Database does: each in one transaction with the row that records it, so a failed one leaves nothing behind and none runs twice. `--dry-run` only lists; `--yes` does not ask. An update run this way reaches the live database before the code that expects it is published, so leave the box unticked when you are not doing this. While it is unticked the gateway refuses the setup function (403).
- **`pnpm db:reset` and the Supabase CLI itself do not use the gateway**: a hosted site hands out no database connection.

## How it works

- `lib/dev-site/key.ts`: the key, `aedev_<expires>.<id>.<signature>`, signed with the site's `GHL_SHARED_SECRET`. The site stores only the id of the key it accepts (`localDevelopmentKeyId` in `site_settings`).
- `app/api/dev-site/gateway/[...path]/route.ts` and `lib/dev-site/gateway.ts`: the gateway. The caller's key and cookies are dropped and the site's key is sent in their place.
- `app/api/site/dev-key/route.ts`: the owner creates or ends a key.
- `lib/dev-site/database.ts` and `scripts/db-push.ts`: database updates through the gateway (`localDevelopmentDatabase` in `site_settings` allows them).
- `lib/dev-site/local.ts`, started from `src/server.ts`: your copy's side. It wraps `fetch` so a request to the site's Supabase that carries the key goes to the gateway.
