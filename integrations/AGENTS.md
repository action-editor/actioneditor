# integrations/

Optional third-party services, one folder each: the "plugins" of this app. Each folder holds the
integration's code, its route handlers, a manifest and a README. Core code (`lib/`, `app/`,
`components/`, the packages) reaches an integration only through its `index.ts`. The repo map is in
`docs/ARCHITECTURE.md`.

HighLevel's tokens, location records and sign-in are core (`lib/ghl/`); what is a plugin is in
`integrations/highlevel/`: its marketing tags, its posting (a publisher, below) and its account store
with everything behind it (the shared location's folders and uploads, listings and their index,
moves, the ledger sync, copies from a URL, and the media routes' handlers).

Pluggable seams (publishers, storage providers and account stores among them) are indexed in `docs/PLUGGABLE-SEAMS.md`. Each seam's defining file starts with a `PLUGGABLE SEAM:` header that lists what to keep in step with it. Add a case to the registry, never an id branch at a call site. `test/pluggable-seams.test.ts` checks the index against the headers.

## Files

- `define.ts`: the manifest type, `defineIntegration()` and `manifestEnabled()`. Pure.
- `index.ts`: `INTEGRATIONS` (every manifest), `getIntegration(id)`, `isIntegrationEnabled(id)`.
  Pure and client-safe: it imports manifests only.
- `<id>/manifest.ts`: what the integration has (below).
- `<id>/index.ts`: its public surface, the only file core may import.
- `<id>/client.tsx`: a payment method's checkout button (`"use client"`), the one other file core
  may import, and only from `components/checkout-methods.tsx`. It may import only browser-safe
  core (`lib/payments/checkout.ts`, `lib/settings/public.ts`).
- `<id>/reader.ts`: a storage plugin's browser-safe reader (Google Drive, Dropbox, S3, Hugging Face), the
  other file core may import. It exports one `StorageProvider` (`lib/storage/providers/types.ts`)
  that the reader list in `lib/storage/providers/index.ts` lists. Plain `fetch` only: no Node, no
  Supabase, no env reads (credentials come in as arguments), because a guest's tab and the desktop
  app run the same file. It may import the plugin's `scrape.ts` (and core's `lib/storage/providers/sigv4.ts`, S3-style request
  signing) and core's `lib/storage/providers/types.ts`, nothing else.
- `<id>/browser.ts`: HighLevel only: what browser-reached core code needs of it (the file types it
  takes, the walk of a person's My Files), browser-safe. Its server side is `index.ts`.
- `<id>/host.ts`: WordPress only: what the editor imports when a WordPress site opened it
  (`getWpHost`, `saveExportToWp`, the WordPress panels). Browser-safe; its server side is `index.ts`.
- `<id>/definition.ts`: a storage plugin described once, exported from its `index.ts` as a
  `StorageProviderDefinition` (`lib/storage/providers/definition.ts`): its reader, connect and
  writer, how its pasted links are read, its My Files browser, and what Settings shows for it.
  `lib/storage/registry.ts` lists the definitions; core reads a provider from there and never
  names one. `integrations/STORAGE-PROVIDER.md` has the steps.
- `<id>/connect.ts`: a storage plugin's account connection, exported from its `index.ts` as a
  `StorageConnect` (`lib/storage/providers/connect.ts`): the ways to connect here, a connection
  from a sign-in or from typed keys, and a working credential from what core stored. Server only.
  It never touches `storage_connections`; core (`lib/storage/connections.ts`) stores what it returns.
- `<id>/writer.ts`: a storage plugin that outputs can be written to, exported from its `index.ts`
  as a `StorageWriter` (`lib/storage/providers/writer.ts`): a location from what the person typed,
  a test write, an upload address for a tab or box, an upload of bytes the server holds, and a
  read of what was written. Core (`lib/storage/output-destination.ts`) owns the destination
  record, "keep a copy" and the fallback; the writer reaches it through the plugin's definition.
- `<id>/storage.ts`: an account store (`lib/storage/account/types.ts`): where an account's own
  uploads go in this provider, whether that place counts against the cap, what it refuses, and the
  upload. Core (`lib/storage/account/index.ts`) owns the order (`ACCOUNT_STORES`, the account's
  preferred store, then the install's fallback), the fallback reasons and the ledger; add the
  store to its `ALL_ACCOUNT_STORES`. HighLevel's is the first.
- `<id>/scrape.ts`: a storage plugin's no-app mode: public links read from the provider's share
  pages with no app or key. Browser-safe like `reader.ts`; core supplies the page reader.
- `<id>/routes/<path>.ts`: route handlers.
- `<id>/pages/<name>.tsx`: a page the integration draws. The
  `page.tsx` under `app/` re-exports it: `export { default, metadata } from "@/integrations/<id>/pages/<name>";`
- `<id>/README.md`: setup (accounts, keys, webhooks) and what happens without it.

## Adding an integration

1. Make `integrations/<id>/` with `manifest.ts`, `index.ts` and `README.md`, and add the manifest to
   `INTEGRATIONS` in `integrations/index.ts`. The `id` is the folder name and the path segment
   under `app/api/`.
2. Put each route handler in `routes/`. The route file in `app/api/<id>/...` re-exports it:

   ```ts
   export { GET, POST } from "@/integrations/<id>/routes/<path>";
   ```

   `export const maxDuration` (seconds) in a route file records the route's time budget. Tests and
   callers' timeouts are checked against it; the host does not read it.

3. List every env var in the manifest and in `.env.example`, with an example of its shape in
   `KEY_EXAMPLES` (`lib/setup/keys.ts`). `enabledWhen` names the ones that must all be set for the
   integration to be on; check `isIntegrationEnabled("<id>")` where core offers it.
4. A table change is a migration in `supabase/migrations/` as usual (the Supabase CLI reads one
   folder). List the tables the integration owns in the manifest's `tables`.
5. Run `pnpm exec tsx --test test/integrations-manifest.test.ts test/import-boundaries.test.ts`.

### A publisher (posting to social accounts)

Core owns the records and the rules (`user_social_connections`, the one post history in
`publish_receipts`, a person's own key in `publisher_connections`, plan limits, required text,
the queue's status flow, intent-first receipts, an account getting a clip only once, never sending
again after no answer); the plugin
owns everything that knows the vendor.

1. `map.ts` (pure) turns a `ResolvedPost` into the vendor's fields and reads its answers.
   `publisher.ts` exports a `Publisher` (`lib/posting/types.ts`): `publish`, `cancel`, and
   `reschedule` / `status` where the vendor has them. It reports what happened and never writes
   a table. Add it to `ALL_PUBLISHERS` in `lib/posting/publishers.ts`.
2. Where people bring their own vendor account, `connect.ts` exports a `PublisherConnect`
   (check what they typed, list the social accounts, a page to connect more). Set it as the
   publisher's `connect` field: `allPublisherConnects()` in `lib/posting/connections.ts` reads it
   from there, and there is no second list; core stores the credential encrypted
   and hands it back through `ctx.credentials()`.
3. Manifest `kind: "publishing"`. `SOCIAL_PUBLISHERS` removes a publisher entirely.
4. A timeout is `{ state: "unknown" }`, never a failure: core does not send again.
5. Add cases with recorded answers to a `test/posting-<id>.test.ts`, and run the fake-publisher
   rules in `test/posting-queue.test.ts`.

### A storage plugin

Core owns the records and the rules (`share_links`, linked-not-copied, never reading a share whose
owner turned off downloads, storage caps); the plugin owns everything that knows the provider.

The steps, the files and the definition's fields are in `integrations/STORAGE-PROVIDER.md`. In
short: make the folder, add its definition (`definition.ts`, exported from `index.ts`) to
`definitions()` in `lib/storage/registry.ts`, and add its env vars to the manifest and
`.env.example`.

1. `reader.ts` exports the provider: `parseLink`, `levels`, `reader`, and optionally
   `scrapeFolder` and `directFileUrl`. A browser bundle cannot import the registry, so the reader
   is also listed in `ALL_STORAGE_PROVIDERS` in `lib/storage/providers/index.ts`. Its link and
   credential shapes are added to `ShareLinkByProvider` / `ShareCredentials` from its own file
   (declaration merging), not by editing `types.ts`.
2. `index.ts` holds what only the server does: credentials from env, the plugin's `connect`
   (`connect.ts`: sign-in, typed keys, token refresh), `writer` and definition. A sign-in's start
   and callback routes go in `routes/`; the callback hands the new connection to core's
   `saveStorageConnection`.
3. Manifest `kind: "storage"`. `enabledWhen` names the env vars of the API level; with none set
   the plugin still offers no-app mode when it has one. `STORAGE_PROVIDERS` removes it entirely.
4. The README says what works at each level (no app, API key, account connection).
5. Add cases with recorded answers to `test/storage-share-links.test.ts`, and run
   `test/storage-registry.test.ts`.

Moving an existing integration out of `lib/` is the same, plus
`node scripts/repo-organization/lib-feature-folders.mjs . <map.json>`, which moves the files, rewrites
imports and records the move in `scripts/repo-organization/moves.json`.

## Rules (checked)

- `test/integrations-manifest.test.ts`:
  - every folder is in `INTEGRATIONS`
  - every env var is in `.env.example`
  - every route file under a listed route only re-exports this integration's handlers, plus
    literal segment config
  - every webhook path has a route file
  - every cron is in `lib/cron/schedule.json`, and every migration and MCP tool exists
- `test/import-boundaries.test.ts` (rules in `scripts/import-boundaries.json`):
  - core imports `@/integrations/<id>`, never a file inside it (except a payment method's
    `client.tsx`, a storage plugin's `reader.ts`, WordPress's `host.ts` and HighLevel's `browser.ts`)
  - API routes may also import `integrations/<id>/routes/`, and `page.tsx` files `integrations/<id>/pages/`
  - an integration reaches another only through that one's `index.ts`
  - `integrations/index.ts`, `define.ts` and the manifests import nothing but each other

## Keys an installer enters (payment and email)

The owner's setup page (`/app/settings/setup`, `lib/settings/`, `docs/payment-and-email-providers.md`) lists every
payment and email integration from its manifest: no change to the page for a new one. An install
may store those keys encrypted in the database in place of environment variables; they are then
applied to `process.env`, so code keeps reading `process.env.NAME`. Two things to do in a payment
or email integration:

- Read a `PUBLIC_*` setting as `publicSetting("NAME", process.env.NAME)`
  (`lib/settings/public.ts`): the build writes the literal read into the bundle, and a value
  entered later is not in it.
- Start each route handler with `await applyStoredSettings()` (`lib/settings/store.ts`), and add a
  test for the page's button in `lib/settings/checks.ts`.

## Traps

- A manifest is an inventory, not a loader. Nothing is switched on by adding a folder; the env
  vars in `enabledWhen` decide, as before.
- Webhook URLs are registered with the vendor. Keep the route path when moving a handler.
- `integrations/index.ts` is imported by client code. A manifest that imports the integration's
  code pulls server modules into the browser bundle; `pnpm check:client` fails on it.
- A new `test/*.test.ts` file runs only once it is added to `test:unit` in `package.json`.
