# Architecture

A map of the repository for people and AI agents who want to change or extend it. It says where
things live, how a request travels through them, and which folders may import which. Commands and
setup are in the root `AGENTS.md` and `README.md`.

Think of it like WordPress: a **core** (the app, its library and the editor engine), **integrations**
(the "plugins": HighLevel, PayPal, BeeHiiv, ShotStack, Dropbox…) and **sites** (the "themes": each
domain's pages and rules). Each has its own top-level folder: core is `app/`, `src/`, `lib/`,
`components/` and `packages/`; integrations are `integrations/<id>/`; the site is `sites/`.

- **Core** works with no integration configured: guest editing, export in the browser, the
  library, pipelines. It reaches an integration only through that integration's `index.ts` and its
  manifest.
- **An integration** is optional. Unset its env vars (listed in its manifest) and it switches off.
  Remove its folder and the build fails only where core names it on purpose.
- **The site** is the project's one domain (actioneditor.com): its hostnames, what `/` opens, its
  title and description. A fork changes `sites/action-editor/site.ts` to run the app under its own
  name. Another brand is another project, not a second site here.

## Top-level folders

| Folder | What it is |
|---|---|
| `app/` | The API route files (`route.ts`) and the page and layout components that the routes under `src/routes` wrap. Route groups (in parentheses) sort them without changing URLs. |
| `app/api/` | API routes, one folder per area (`app/api/mcp`, `app/api/fleet`, `app/api/ghl`, `app/api/cron`…). A route reads the request and calls `lib/`. |
| `lib/` | The app's library: one folder per feature (see below). Server code and code shared with the browser. |
| `src/` | The TanStack Start app: `routes/` holds the routes, which wrap the pages and API handlers in `app/`; `screens/` holds page components; `web/` holds the app's own request/response, navigation, link, image, cache and translation helpers; `server.ts` is where every request comes in. `routeTree.gen.ts` is generated. |
| `integrations/` | Optional third-party services (the "plugins"), one folder each: `manifest.ts` (kind, env vars, routes, tables), the `index.ts` core imports, `routes/` and `pages/` that app routes re-export, and a README. `integrations/index.ts` lists the manifests. See its `AGENTS.md`. |
| `sites/` | The project's site, actioneditor.com (the "theme"): `action-editor/site.ts` (hostnames, the `?site=` value for localhost, metadata) and `action-editor/host.ts` (the rules that read it). Core imports `@/sites` only. See its `AGENTS.md`. |
| `components/` | React components shared by several routes (sign-in form, upgrade dialogs, guest editor shell). |
| `packages/actioneditor-core/` | `@actioneditor/core`: the media engine (timeline model, rendering, export). No React UI, no app code. |
| `packages/actioneditor-ui/` | `@actioneditor/ui`: shared UI components and hooks. No app code. |
| `packages/actioneditor-editor/` | The in-browser video editor UI, imported by path. Mounted by the workspace, HighLevel, guest and worker routes. See its `AGENTS.md`. |
| `packages/editor-host/` | `EditorHost`: where the editor is running (account, guest, desktop…), as one object the editor asks instead of `isGuestSession()` (no editor code calls that any more; test/guest-session-ratchet.test.ts keeps it so). Imported by path; imports nothing. The hosts themselves are in `lib/editor/hosts.ts`. |
| `proxy.ts` | The proxy (middleware), run by `src/server.ts` on every request before a route answers: guards the desktop build, forwards the old domains, asks the site what `/` opens, maps `/app` to `/workspace`, refreshes the session. `test/proxy-replay.test.ts` pins its answers. |
| `supabase/` | `schema.sql` (the whole database in one file, for a new project), `migrations/` (changes made since that file was written: applied in order, never edited once applied) and `config.toml`. Postgres, Auth and Storage. |
| `public/` | Static files and vendored editor/ML assets. Every file needs an entry in `third-party/assets.json`. |
| `test/` | Unit tests (`tsx --test`, enumerated by hand in `package.json` `test:unit`; `test/unit-test-list.test.ts` checks the list against the folder) and Playwright tests in `test/browser/`. |
| `scripts/` | Build steps, generators and one-off tools. `scripts/repo-organization/` holds the move tool (`lib-feature-folders.mjs`) and `moves.json`, the record of every layout move. |
| `workers/` | Everything that runs on machines outside the app's own host, one folder per image. Each builds to `ghcr.io/<owner>/action-editor-<folder>` through `.github/workflows/build-<folder>.yml` (vision: `build-vision.yml`). |
| `workers/ai-image-video/` | The GPU worker image (Clore, Salad, and the base of the AWS AMI): headless Chrome running the real app, ComfyUI, transcription and vision code. The other images copy files from it. Has its own lockfile. |
| `workers/browser-editor/`, `workers/transcribe/`, `workers/vision/` | Single-purpose images: the browser video editor (Clore), transcription and vision (Salad). |
| `workers/gpu-panel/` | The web panel the AWS AI Generation Machine runs (formerly the Lightning.AI studio panel; the app no longer connects to Lightning.AI). |
| `workers/aws/` | The two AWS AMIs, `ai-image-video/` (AI Generation Machine: the worker image plus the GPU panel) and `editor/` (Action Editor, the desktop app's offline editor over HTTPS), and `model-links/`, the Lambda both use for model downloads. |
| `desktop/` | The Electron desktop app. |
| `bridge/` | `action-editor-mcp`, the npm agent bridge that lets a local AI client drive the editor in a browser tab. |
| `third-party/` | Licence policy, the asset register and licence texts. `THIRD-PARTY-LICENSES.txt` is generated from it. |
| `docs/` | Guides and API notes. |
| `.githooks/`, `.github/` | The pre-push hook and CI / image-build workflows. |

## `lib/` feature folders

Each feature has one folder. A folder's `index.ts`, where there is one, is what `@/lib/<feature>`
imports; other files are imported by path (`@/lib/ghl/shared-location`). New code goes in the folder of
the feature it belongs to; there are no loose files in `lib/` (`test/lib-feature-folders.test.ts` checks).

- **Editor and media:** `editor/` (app-side editor glue, sidebands, sessions), `template/`,
  `video-template/`, `render/` (render gates, QC, export), `media/`, `library-media/`, `fonts/`,
  `caption/`, `speech/`, `speech-g2p/`, `tts/`, `narration/`, `translate/`, `transcript/`.
- **AI:** `ai-content/`, `ai-scene/`, `ai-director/`, `browser-ai/` (AI in the user's tab; see its
  `AGENTS.md`), `llm/`, `vision/`, `text-embed/`, `image/`, `object/`, `avatar/`, `sets/`,
  `interview/`, `storyline/`, `product-lab/`, `document/` (the document editor's model, its
  plan-to-document builders and PDF/XLSX writers, shared with server code; the editor is `app/(workspace)/document`).
- **Sources and pipelines:** `source/` (files, transcripts, vision index, store), `pipeline/`,
  `bulk-generate/`, `clip/`, `cards/`, `linking/`, `inspiration/`, `rss/`, `website/`, `workflow/`,
  `project-bundle/`,
  `local-web-sources/`.
- **Publishing:** `posting/` (posting to social accounts, below), `social/` (social review plans and
  boards, and the AI that writes a clip's social copy), `livestream/`, `share/`, `following/`. Short
  links live in fRedirect, its own app; this one is a client of it (`integrations/fredirect/`).
- **Accounts and money:** `auth/`, `account/`, `experience/`, `team/`, `plan/` (tiers,
  entitlements, trials, upgrades), `payments/` (what we sell and the record of what was paid; each payment
  method is an integration), `affiliates/` (the site's own referral program: codes, ledger, payouts),
  `affiliate-links/` (the affiliate links a creator promotes, `/api/affiliate-links`), `upload/`,
  `storage/`, `my-files/`.
- **Jobs and workers:** `mcp/` (the MCP server and the `mcp_jobs` queue; see its `AGENTS.md`),
  `fleet/` (GPU and browser workers; see its `AGENTS.md`), `job/`, `gpu/`,
  `agent-bridge/`, `oauth/` (the app's own OAuth server for MCP clients), `recorder/`, `device/`,
  `desktop/`.
- **HighLevel** (`ghl/`) stays in `lib/`: it is core in practice (storage, sign-in and posting
  depend on it). Its optional parts, marketing tags and posting, are `integrations/highlevel`.
  Every other third-party service is in `integrations/`, by the kind its manifest gives: payment
  (PayPal, Stripe), storage (Google Drive, Dropbox, S3, Hugging Face), publishing (Upload-Post), compute
  (ShotStack, HeyGen, Higgsfield), llm (Anthropic, OpenAI, Gemini), marketing (BeeHiiv, HighLevel,
  fRedirect), data (Apify: a person's own key, or the site's for a first reading), email (Resend), affiliate (FirstPromoter), paid-api (AgentCash), host (WordPress).
- **Storage plugins:** core keeps the storage provider contract and registry in
  `lib/storage/providers/` and the record of pasted links in `lib/share/links.ts`; each provider
  (`integrations/google-drive`, `dropbox`, `s3`, `huggingface`) plugs in through its browser-safe
  `reader.ts`. `STORAGE_PROVIDERS` narrows them. A person's own provider accounts (Dropbox
  sign-in, S3 keys or role) are core's `storage_connections` record in `lib/storage/connections.ts`
  (`/api/storage/connections`, Settings → Storage connections); each plugin's `connect.ts` makes
  and renews the credential inside it. A person's own output destination (exports written to
  their S3 bucket) is `users.output_destination`, in `lib/storage/output-destination.ts`
  (`/api/storage/output-destination`; an output is fetched at `/api/storage/output/<token>`),
  with each plugin's `writer.ts` doing the writing.
- **Posting to social accounts**: core is `lib/posting/` (what to say in `resolve-post.ts`, the
  queue's schedule / move / cancel in `queue.ts`, posting now in `lib/pipeline/post.ts` and
  `direct.ts`, the one post history `publish_receipts` in `receipts.ts`, a person's own key in
  `publisher_connections` through `connections.ts`, `/api/posting/connections`, Settings →
  Keys; connecting accounts in `connect-*.ts` and `oauth-*.ts`, the posting schedule in `schedule.ts`,
  `schedule-utils.ts` and `rules-save.ts`, required text in `required-text-rules.ts`). People post
  through their own accounts: the install's shared HighLevel location is off unless `HIGHLEVEL_HOSTED_POSTING=1` (`hosted.ts`). Each publisher is a plugin behind `lib/posting/types.ts`:
  `integrations/highlevel` and `integrations/upload-post`, listed in `lib/posting/publishers.ts`.
  `lib/pipeline/ghl-sync.ts` keeps the old function names as shims.
- **Sites:** the site itself is in `sites/`. `lib/site/` is what its operator sets in /admin (address,
  forwarding domains, design, links, plugin directory), the headers and metadata every page starts from,
  and the values the sign-in and account pages share (`account-pages.ts`).
- **Shared plumbing:** `supabase/` (clients for browser, server and service role), `email/` (the
  app's own email: `sendEmail()` and what a bounce means; Resend is the transport), `marketing/`
  (marketing audiences: consent, the events providers such as BeeHiiv and HighLevel act on, and
  `marketing_subscriptions`), `i18n/` (the app's text in other
  languages with use-intl: `locales.ts` lists them, `messages/<code>/<area>.json` holds the text, typed
  against `messages/en/`; the language comes from the `NEXT_LOCALE` cookie or Accept-Language, never the
  URL), `queries/`,
  `hooks/`, `types/`, `util/` (small helpers that import nothing else), `build/`, `help/`,
  `guest/`, `places/`.

## How a request travels

```
browser / HighLevel iframe / worker box / AI client
        │
        ▼
proxy.ts ── desktop guard; other domains → forwarded (lib/site/forward-hosts.ts);
        │   the site's front door: / → guest editor or sign-up (sites/, frontDoorPath())
        ▼
app/…/page.tsx, app/api/…/route.ts (or src/routes/… under TanStack Start)
        │   ── checks the session (lib/auth/, lib/experience/context.ts)
        │
        ▼
lib/<feature>/ ── the work: reads and writes Supabase (lib/supabase/), queues jobs (lib/mcp/),
        │          calls an integration (integrations/<id>/ through its index.ts)
        ▼
Supabase (Postgres, Storage)  ·  worker boxes (lib/fleet/ ↔ workers/ai-image-video/)
```

- **Pages** render on the server and hand off to client components; the editor itself is a client
  bundle from `packages/actioneditor-editor/`.
- **Long work** (renders, transcription, vision, generation) becomes a row in `mcp_jobs`. A worker
  box or the user's own browser tab claims it, does it and writes the result back. `lib/fleet/`
  decides which lane a job runs in; `lib/browser-ai/` runs work in the tab.
- **AI clients** reach the same tools through the MCP server (`app/api/mcp`, `lib/mcp/`) or, with
  no account, through the agent bridge (`bridge/`, `lib/agent-bridge/`) into the user's tab.
  An AI that works in the same browser (Claude in Chrome) finds them on the editor's page, as
  `window.actionEditorTools` (`lib/agent-bridge/page-tools.ts`); the person allows it there first.
- **Scheduled work** runs in the upkeep pass, on the traffic that is there anyway: `lib/fleet/scheduled-upkeep.ts` runs one timed job a pass and records each run in `upkeep_runs`. The same seven jobs are listed in `lib/cron/schedule.json` and served by `app/api/cron/*` to run by hand; nothing calls those routes on a timer. RSS feeds are read by their owner's open tab or desktop app, queued when it checks in (`lib/rss/poll.ts` `queueDueFeedPolls`). Our server reads no feed and no website and copies none of their media: a check a person asks for is the same tab job, a website's pages the tab cannot read go to the owner's own Hugging Face machine (`lib/website/own-machine.ts`), and the computer that read them copies the media into the owner's storage.

## Import rules

`test/import-boundaries.test.ts` enforces these, from `scripts/import-boundaries.json`. Each rule
lists the files that broke it when it was added; that list may only shrink. To fix one, move the
shared code to the side that is allowed to own it and delete the file's line.

1. **The engine packages stand alone.** `packages/actioneditor-core` and `packages/actioneditor-ui`
   import nothing from `app/`, `lib/`, `components/` or the editor package, and core imports nothing
   from UI. They are the parts most useful outside this app.
2. **`lib/` does not import `app/` or `components/`.** Routes call the library, not the other way
   round, and server code never pulls in React UI.
3. **`components/` and the editor package do not import `app/`.** They are mounted by many routes; a
   value a route owns comes in as a prop or from `lib/`.
4. **`lib/util/` and `packages/editor-host/` are leaves.** Each imports only itself.
5. **Browser code never reaches Node-only modules.** `pnpm check:client` bundles every
   `"use client"` file and fails, with the import chain, when one reaches `fs`, `child_process` or
   `sharp`.

6. **Core reaches an integration only through its `index.ts`.** API routes may also re-export
   handlers from `integrations/<id>/routes/`, and pages a page from `integrations/<id>/pages/`. An integration reaches another only through that
   one's `index.ts`, and `integrations/index.ts` (the manifest list) imports manifests only. Two
   more files are public: a payment method's `client.tsx` (its checkout button) and a storage
   plugin's `reader.ts` (the browser-safe reader the storage registry, a guest's tab and the
   desktop app share). A storage plugin's `reader.ts` and `scrape.ts` import only the storage
   contract's types (`lib/storage/providers/types.ts`) and each other.

7. **Core reaches the site only through `sites/index.ts`** (`@/sites`), and a site imports only
   `lib/` and its own folder. `sites/index.ts` is loaded by client code, the proxy and both
   runtimes, so it stays client-safe.
8. **Only account storage calls Supabase Storage.** `supabase.storage.from(` appears only in
   `lib/storage/account/`; everything else uses `supabaseBucket()` from
   `lib/storage/account/supabase-files.ts`, or the storage chain for an account's files
   (`forbidCalls` in the rules file matches the call itself, not an import).
9. **Only HighLevel's own code calls HighLevel's media API** (`integrations/highlevel/media-list`,
   `media-upload`, `media-relocate`): the HighLevel plugin, with the shared location
   (`shared-storage.ts`), its folder index, ledger sync, URL copies and the `app/api/ghl/media/*`
   handlers (`routes/media/`). Core asks `@/integrations/highlevel`, or its browser-safe
   `@/integrations/highlevel/browser`; HighLevel's tokens and sign-in stay in `lib/ghl/`.
10. **The project store's parts are imported through `stores/project-store.ts`.** Its slices and
   helpers (`packages/actioneditor-editor/stores/project-store/`) import the store back from that
   file, so loaded through it every part is ready before the store is created. A part imported
   first would have the store created while that part is still loading.

## Names kept on purpose

The editor began as OpenReel (MIT; credited in `THIRD-PARTY-LICENSES.txt`). Its folders were
renamed to `actioneditor`, but identifiers saved in users' data and browsers keep the old name:
template keys `openreelTrack`, `openreelTiming`, `openreelClip`, `openreelZone`, `openreelMotion`,
`openreelMerge`; `__OPENREEL_EXT__`; browser storage `openreel-db`, `openreel-autosave`, `openreel-unsaved` and `openreel-local-*`;
`window.__openreelDev`; the `.openreel-editor` CSS scope; `OPENREEL_CLOUD_URL`; `/var/lib/openreel`
and the ComfyUI node folders on workers. Renaming any of them loses saved work.

## Folder guides

Large folders carry their own `AGENTS.md` (what lives there, entry points, tests, traps):
`lib/mcp/`, `lib/fleet/`, `lib/browser-ai/`, `packages/actioneditor-editor/`, `integrations/`,
`sites/`.
