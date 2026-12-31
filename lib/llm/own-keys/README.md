# Your own AI key (`lib/llm/own-keys`)

A person adds their own Claude, OpenAI or Gemini API key and says which kinds of language work use
it. The key is kept in one of two places: on the account (signed in only; our server asks the
provider) or on this device (anyone, and the only kind for a guest; the tab asks the provider).
The second half of this page, "Keys kept on this device", covers the device. The uses: the AI Director (`director`), clip ideas (`clipping`), writing
(`contentWriting`) and SVG graphics (`svgGraphics`). Work with no key chosen runs where it runs
today (Built In AI, this device). Every plan may use this, Free included, and no credits are
charged: the person's key pays the provider.

Settings → Keys lists
these keys with every other kind (`lib/keys/inventory.ts`); `openOwnKeyForShare`
opens one only to share it, server-side, with a HighLevel location or agency.

## The rules for a key on the account

- **The key stays on the server.** It is sealed in the database, opened only inside the provider
  call, and never sent to a tab, a box or the desktop app. A page sees its last four
  characters and nothing else. It is not written to a job row, a usage row, an error or a log.
- **Shared by choice.** The owner may share a key with people (`lib/keys/shares.ts`,
  `user_key_shares`, Settings → Keys → Share), as social accounts are shared. The key is not copied:
  once the other person presses "Use this key", `keyOwnerFor` names the owner's row for each of
  their calls, until either ends it. They never see the key or its hint, cannot share it on or link
  it to HighLevel workflows, and the owner sees how often each person used it
  (`provider_usage.key_owner_id`).
- **One owner.** A key belongs to one account: the row's key is `(user_id, provider)`. There is no
  team, pipeline or pool key, and `storage_pool_owner_id` is never consulted. A collaborator running
  someone else's pipeline uses their own key, or none.
- **The account comes from the session.** The routes read the signed `ae_session` cookie and
  nothing else (`session.ts`). A queued job is answered with the `user_id` of its own `mcp_jobs`
  row (`job-pass.ts`), never an id in its args. No route takes an account id, a
  provider or a model for a completion from the body.
- **The same key on two accounts is two rows.** Each is sealed for its own account. Nothing compares
  keys across accounts, and removing one leaves the other.
- **A refused key stops being used.** When the provider rejects the stored key, the row is marked
  `refused` with the provider's line. Later completions fail at once with `key_refused` (the tab
  then falls back) until the person saves a key again.

## The pieces

| File | Runs | What it does |
|---|---|---|
| `uses.ts` | anywhere | The shared shapes: the uses, the provider ids, `OwnKeysState`, `DeviceKeysState`, `OwnKeyAnswer` (a choice and its place), `OwnKeyRequest`. Pure. |
| `client.ts` | the tab | The account's keys: reads the state, saves and removes a key, sets uses, asks for one answer. Fetch only. |
| `here.ts` | the tab | The one question the rest of the code asks: which key answers this use on this page, and is it on the account or the device. |
| `device.ts` | the tab | The device's keys: the vault, the device's choices, one answer asked from the tab, reset. |
| `unlock.ts` | the tab | The seam through which work that is not UI code asks a person for the master password. |
| `page.ts` | the tab | Whether this page may use a key at all (never a box page or the AI window), and whether a person is there to answer. |
| `provider.ts` | server and tab | The `OwnKeyProvider` contract and what the three providers share: one request with a deadline and error mapping, the retry that leaves out a refused part of a request, JSON Schema adjustments. |
| `providers.ts` | server and tab | The registry: the three providers, each an integration (`integrations/anthropic`, `openai`, `gemini`), and `ownKeyProviderInBrowser`. |
| `index.ts` | server | The account's side: state, save (checked with the provider first), remove, uses, models, and `completeForUser`. |
| `session.ts` | server | Who a route is answering: the session cookie's account. |
| `job-tools.ts` | anywhere | Which queued tools a key answers, and the mark a HighLevel workflow's job carries for its scope's key. Pure. |
| `job-gate.ts` | server | `ownKeyAnswersTool` (one account, one tool) and `splitOwnKeyJobs` (which queued jobs a key answers, for the fleet gate). |
| `job-pass.ts` | server | The pass a machine shows to have one job's prompts answered through its owner's key: made at the claim, checked against the job row. |
| `job-key.ts` | tab and box page | The pass as the page running the job holds it (`withJobKey`): its prompts go to `/api/llm/own-key/job-complete`. |
| `lib/credentials/seal.ts` | server | AES-256-GCM sealing, purpose `llm-key`, bound to `<userId>:<provider>`. |

Routes:

- `app/api/user/ai-keys`: `GET` the state; `PUT { provider, key }`, `DELETE { provider }`,
  `PATCH { uses }`, each answering `{ state }`.
- `app/api/user/ai-keys/models?provider=`: `{ models }`, asked of the provider with the stored key.
- `app/api/llm/own-key/complete`: `POST { use, prompt, systemPrompt?, maxTokens?, temperature?, schema? }`
  answers `{ text }`.

A failure is `{ error, code }`. The codes: `no_key` (the use has no key), `key_refused`,
`rate_limited`, `bad_request`, `unavailable`, `not_configured` (503: this site has no sealing
secret), `invalid` (what was sent is malformed or too large).

Tables (supabase/schema.sql, service role only):
`user_llm_keys` (the sealed key, its last four characters, `status`),
`user_llm_key_uses` (one row per account: which use has which provider and model) and
`provider_usage` (one row per answered call: the use, the model, tokens in and out,
`billed_to: 'user_key'`, cost 0). `user_llm_keys` is not `user_provider_credentials`: that table
holds third-party generation accounts (HeyGen, Higgsfield) and belongs to
`lib/credentials/provider-credentials.ts`, which lists every row a person has there. The two stores share the
seal (`lib/credentials/seal.ts`, each under its own purpose) and nothing else.

## One answer, start to finish

1. The tab calls `completeWithOwnKeyHere(answer, use, request, signal)` (`here.ts`), which for a key
   on the account is `completeViaOwnKey` (`client.ts`). `lib/browser-ai/own-key-route.ts` and
   `lib/ai-director/director-complete.ts` decide when; a box page never does, and a guest has no
   account, so only a device key answers for one.
2. The route reads the session, checks and bounds the body, and calls
   `completeForUser(db, userId, use, request, request.signal)`.
3. `completeForUser` reads the account's choice for the use, opens the key, and calls the
   provider's `complete`. The provider adds room for reasoning tokens, asks for brief reasoning,
   and sends the schema in the provider's own form. If the provider answers 400 and names the
   schema, the temperature or the reasoning setting, that part is left out and the request sent
   again (`completeWithFallbacks`).
4. A `provider_usage` row is written. If that fails the answer is still returned.
5. A row sealed under an older secret is sealed again under the current one.

If the tab stops or closes, the request's signal ends the provider call.

## Queued jobs

Clip ideas (`clip_generate_ideas`, use `clipping`) and social captions (`generate_social_meta`, use
`contentWriting`) can also run as a queued job (`mcp_jobs`). A queued job runs whole in a browser
page: the person's tab or desktop app, their own cloud machine, or a page on one of our boxes.
Nothing runs it on the server. When the job's owner chose a key for that use:

1. **The job is offered keyed.** `splitOwnKeyJobs` (`job-gate.ts`), read by `splitFleetJobs`
   (`lib/fleet/entitlement-gate.ts`), marks it. A keyed job is neither refused nor charged: no
   plan is checked and no credit is spent.
2. **The page gets a pass, never the key.** The claim reply carries `{ pass, provider, model }`
   (`job-pass.ts`). While the job's handler runs (`withJobKey`, `job-key.ts`) the page sends each
   prompt to `POST /api/llm/own-key/job-complete` with the pass. The route checks the pass against
   the row (still running, held by that machine, owned by that account) and answers through
   `completeForUser` with the row's `user_id`. Our machines are rented, so the key itself never
   goes to one.
3. **A person's own machine takes its owner's keyed jobs.** A CPU Space has no model, but with a
   key answering it needs none (`keyedPageLanguageJob` in `lib/fleet/scheduler.ts`,
   `holdForOwnCloud` in `lib/fleet/own-cloud.ts`). It never sees anyone else's job, except on a Space its owner shared (`lib/fleet/shared-space.ts`).
4. **A HighLevel workflow's job** carries a signed `__workflowKey` reference to an agency's or a
   location's key. It runs only on the editor machine the job's signed `__workflowMachine` stamp
   names (that scope's Hugging Face Space, or its Clore or SaladCloud machines), with that key's
   one-job pass: never a tab, never the linked person's own machine and never a machine that is not
   for workflows. A job with the key reference and no machine stamp is refused when it is
   queued (`WORKFLOW_WRITING_NEEDS_MACHINE`, `lib/mcp/relay.ts`) and no machine is offered it
   (`splitOwnKeyJobs`, `keyedPageLanguageJob`, `holdForOwnCloud`). With no pass, or when the key
   fails, the job fails with `workflowKeyNote`: no model on the machine answers it.
5. **A paid workflow run** (`integrations/highlevel-workflows/paid.ts`) can be written for by this
   site's own key (`isHouseKeyRef`). Its reference also names the run (`charge`), where every
   question is counted against what one run may ask, and the key answers only this site's machines
   for paid runs (`workflowKeyAnswersOn`).

With no page up, the job waits until one is.

The row, its args and its result hold no key and nothing made from one.
`generated_by` on social copy, and the model named in clip idea prompts, is the key's model.

A job the person's own tab runs asks the key itself (`here.ts`). `account_clip_ideas` and
`director_ask` do not use a key.

## Keys kept on this device

A key can be kept in the browser instead of on the account: in the vault
(`packages/actioneditor-editor/services/secure-storage.ts`, IndexedDB `openreel-secure`,
PBKDF2 then AES-GCM) behind a master password the person sets. Anyone may do this, signed in or
not. For a guest it is the only kind of key.

- **The key never reaches our server.** `device.ts` reads it from the vault for one request and
  calls the provider from the tab (`completeOnDevice`). There is no route, no usage row and no
  log line. It is in no error either: `vendorLine` strips key-shaped text, as on the server.
- **What is stored where.** The key: encrypted in the vault, under the id `ai-key:<provider>`.
  Its last four characters: the vault record's label, so a locked vault can still name its keys.
  The device's choices (which use has which provider and model) and a "the provider refused this
  key" line: `localStorage` `ec.deviceAiKeys`. They are not secret and have to be readable while
  the vault is locked. The master password is stored nowhere.
- **Which key answers** (`here.ts`): a choice made on the device wins on that device, in that tab.
  A use the device has no choice for goes to the account's choice. A guest has only the device.
  `ownKeyHere(use)` answers from what is loaded, `resolveOwnKeyHere(use, { ask })` waits for both
  places, and both give an `OwnKeyAnswer`: the choice plus `place: "account" | "device"`.
- **Queued jobs never use a device key.** `job-gate.ts` and `job-pass.ts` read the
  account's choice on the server and know nothing of the device. Work that runs with no tab open
  needs a key on the account. The panel says so.
- **A locked vault.** The vault locks on reload and after 30 minutes without use. Work a person
  just started asks for the master password once and goes on: `resolveOwnKeyHere(use, { ask: true })`
  calls `askToUnlock` (`unlock.ts`), and `DeviceKeyUnlock`
  (`packages/actioneditor-editor/components/browser-ai`), which `BrowserAiBoot` mounts once per
  page, draws `MasterPasswordDialog`. The dialog opens the vault itself; the password never passes
  through `unlock.ts`. If the person closes the question the work stops with an `OwnKeyError`
  whose code is `locked`. `acquireLlm` asks exactly where it would ask about a model download
  (`download` mode `"ask"`), so idle and background work never asks: it passes the locked key
  over and goes on as it does with no key. Nothing is asked on a box page, in the AI window or in
  a hidden editor session.
- **While a job runs.** A route on a device key (`openOwnKeyRoute`) holds the vault's inactivity
  lock off (`holdSession`, at most two hours). Lock, a reload and a reset still end it. A prompt
  that then finds the vault locked fails like a removed key (`isOwnKeyGone`), with words that say
  to unlock.
- **Forgot the password.** There is no recovery. `resetDeviceKeys` deletes the vault (every key
  and the password) and the device's choices after a confirm; a new password can then be set.
  It is offered wherever the password is asked for (`DeviceVaultDialogs`).
- **From a browser.** Each provider was checked for calls from a page (docs and a preflight to
  each endpoint, 2026-12-01). Claude needs the header `anthropic-dangerous-direct-browser-access:
  true`, sent only by its `inBrowser` adapter. OpenAI needs nothing more. Gemini answers a
  preflight only without `Api-Revision`, so its `inBrowser` adapter leaves that header off. The
  app sets no `connect-src` policy, so no page needed a change. Requests go with
  `credentials: "omit"` and `referrerPolicy: "no-referrer"`.
- **The AI Director for a guest.** A guest who gave a device key to the Director can pick it in
  the Director's menu. Only who answers changes: a guest's tools and paths stay the browser's,
  and when the key cannot answer the guest's browser model does. Nothing goes to our routes.

## The sealing secret

`CREDENTIALS_KEY` seals. `CREDENTIALS_KEY_PREVIOUS` still opens rows after a rotation: set the old
value there, the new one in `CREDENTIALS_KEY`, and each row is sealed again the next time its key is
used. With no `CREDENTIALS_KEY`, the key is derived from `GHL_SHARED_SECRET`. With neither, the
routes answer 503 and Settings says keys cannot be kept. Losing the secret orphans every stored
key: people would have to paste theirs again.

## Adding a provider

1. Make `integrations/<id>/` with `index.ts` exporting an `OwnKeyProvider` (`provider.ts`):
   `looksLikeKey`, `listModels` and `complete`, written with `providerRequest` and
   `completeWithFallbacks` so errors, the deadline and the retry behave like the others. Plain
   `fetch`, no vendor SDK. Take the key as an argument, send it in a header (never in the URL),
   and never store or log it.
2. Add `manifest.ts` (`kind: "llm"`) and `README.md` (the request shapes and where they come
   from), and list the manifest in `integrations/index.ts`.
3. Add the id to `OWN_KEY_PROVIDER_IDS` in `uses.ts` and the provider to `OWN_KEY_PROVIDERS` in
   `providers.ts`. The tables take any provider id, so no migration is needed.
4. Add its short name to `NAMES` in `here.ts` and `LABELS` in `device.ts`. The settings panel
   (`packages/actioneditor-editor/editor/settings/OwnAiKeysPanel.tsx`) lists whatever the state holds.
5. Check that the provider can be called from a browser before offering it on the device: read its
   docs, and send a preflight (`OPTIONS` with `Origin`, `Access-Control-Request-Method` and
   `Access-Control-Request-Headers` naming every header the adapter sends) to each endpoint. If the
   browser needs different headers, give the provider an `inBrowser` twin, as Claude and Gemini
   have. If it cannot be called from a browser at all, leave it out of the device's list in
   `device.ts` and say so in the panel.
6. Add cases to `test/own-key-providers.test.ts` with a faked `fetch`: the models list, one answer,
   the 400 retry, and that a thrown message never holds the key.

## Tests

`test/credentials-seal.test.ts` (the seal), `test/own-key-store.test.ts` (the account's side
against a fake database and fake providers), `test/own-key-providers.test.ts` (the three adapters against a faked `fetch`),
`test/own-key-job-pass.test.ts` (a queued job's pass: made at the claim, checked against the row),
`test/page-language-jobs.test.ts` (queued jobs handed whole to a page), `test/device-ai-keys.test.ts` (the device's keys, with
the real vault over an in-memory IndexedDB: asked from the tab with no request to our origin, the
browser headers, a guest, which place wins, the locked vault, reset, and that no error holds the
key) and `test/own-ai-keys-panel.test.ts` (the settings panel). All are in `pnpm test:unit`.
