# HighLevel workflow triggers and actions

Optional building blocks for HighLevel's workflow builder. **Triggers** start a HighLevel workflow
when something happens in Action Editor (a video is ready for review, a post went out, a render
finished…). **Actions** are steps a workflow runs in Action Editor (render a template, generate a
pipeline's videos, post a video…). Nothing happens until someone puts one in a workflow, so a
location that never uses them sees no change.

The 11 triggers and 11 actions, their fields and sample payloads are in `catalog.ts`. Print them
with:

```
pnpm exec tsx scripts/highlevel-workflow-modules.ts https://<your site's address> [--json]
```

## Who runs what (D1, D7, D8)

- A location that installed this site's HighLevel app uses them for the account(s) signed in there.
  An action runs as the location's own account (`ghl_locations.user_id`): the one that connected it,
  or the first one signed in there. Where it has none, it runs as the one of its agency's own install, or
  as the first account that was signed in there and is still linked.
  Triggers fire for that account and for the others that were signed in at the location.
- The clients of one agency do not see each other: which account may use which location is one rule
  (`lib/ghl/location-access.ts`; `docs/highlevel-app.md` says it in words), for workflows, files, posting
  and the settings page alike. The agency's own people may use all of its locations. That alone does
  not make a location's triggers fire for them.
- Disconnecting an account at a location takes it off that location, not off the agency's others; in
  the agency's own view it takes it off all of them (`lib/ghl/disconnect-account.ts`). The locations whose
  workflows ran as that account get the next one at once: the one of the agency's own install, else the
  person who removed it, else another account that was signed in there. Where there is none, the steps
  fail until somebody signs in at the location.
- The site's shared location uses them only with `GHL_WORKFLOWS_ON_SHARED_LOCATION=1`. There an
  action runs as the contact's account (`users.ghl_contact_id`) and triggers fire for every
  account, so its workflows should filter on the contact.
- Every plan may run actions. Their work runs only on what the location or its agency connected:
  an AI key, a Hugging Face account, Clore or SaladCloud machines (or the scope's own site). A step
  with nothing connected for its work takes the **Limit reached** branch. A run never uses this
  site's machines, keys or storage, and spends no credits or trial.
- Translation needs only an AI key. Captions (write social copy) and clip ideas need an AI key
  **and** a machine; a Hugging Face Space on CPU Basic is enough (Hugging Face runs it on PRO or team accounts). With only a key the step takes
  **Limit reached**.

### What keeps a run off this site's bill

- A stamped job goes to the stamp's machine only. A page open on another machine (one of this
  site's boxes, the person's own tab) may not claim it (`POST /api/mcp/jobs`), and a stamp that no
  longer verifies is handed to no machine.
- A writing job that carries the scope's AI key but no verified machine stamp is refused where it is
  queued (`WORKFLOW_WRITING_NEEDS_MACHINE`). It is never offered to this site's boxes and never
  held for a person's own cloud machine.
- Their machines download models from Hugging Face itself (`WORKFLOW_MODEL_SOURCE`): our images
  name this site's storage as their mirror, so `HF_MIRROR_BASE` is set on every Clore and SaladCloud
  machine and as a variable of the scope's Space.
- A stamped job waits for its own machines (a pool brings one up for up to three hours), so the
  queue's plain one-hour expiry and its retry-in-a-tab do not apply to it; its retry is not held for
  the person's own machine either.

### Their machines are theirs to be billed for, so nothing is written off unconfirmed

- A Clore rental is marked gone only when Clore took the cancel or no longer lists the order. A
  SaladCloud group's machines are marked gone only when the group's delete was taken. Otherwise the
  machine stays, turned off and marked `cancel not confirmed`; upkeep asks again every 5 minutes
  (`CANCEL_RETRY_MS`) and the Workflows card says so (`cancelError`).
- A machine that is marked gone is somebody else's computer: its token, its sign-in links and its page's
  session are refused (`rentalIsOver` in `lib/fleet/worker-auth.ts`).
- A rental Clore refused is not asked for again for 10 minutes (`RENT_RETRY_MS`); the card keeps the
  reason (`rentError`), and no machine row is left for it.
- A pool whose key can no longer be opened fails its waiting steps with the reason and shows a note.
- Uninstall (`forgetWorkflowInstall`, `uninstall.ts`; a location, or the whole agency when the
  webhook names no location): the scope's pools are closed and its Space paused with its own keys,
  then its connections are removed. A Clore or SaladCloud connection whose close was not confirmed is
  kept, marked `closing` and unusable for new steps; upkeep finishes the close and then removes it.

## Who pays

The agency chooses, in the **Workflows** card of the HighLevel settings page ("Who pays for
workflow runs"), for all its locations and, if it wants, for one location differently:

- `agency` (the default, and how it worked before the setting): a location may run on the
  agency's connections as well as its own. The agency absorbs the cost.
- `location`: a location runs only on connections it made itself. The sub-account pays; the
  agency's are never used for it.

The rules are rows of `ghl_workflow_payers` (one with no location for the agency's default, one per
location set differently), read and written in `policy.ts`. `payerRows` in `backends.ts` applies
the rule: it drops the agency's rows before anything picks a backend. Only an agency admin may
change it (`PUT /api/highlevel-workflows/settings` with `{ scope: "company" | "location", payer:
"agency" | "location" | null }`; null removes the rule). A failed read refuses the run; it never guesses.

## A step's own choices

Three optional fields on a step in HighLevel's builder say whose connection it uses:

| Field | Key | Options source (`options.ts`) | Values |
|---|---|---|---|
| AI key | `aiKey` | `ai_keys` | `auto`, `location:<provider>`, `company:<provider>`, or a named key as `<scope>:<provider>:<key id>` |
| Where it runs | `runOn` | `run_on` | `auto`, `location:<provider>`, `company:<provider>`, or a named key as `<scope>:<provider>:<key id>` |
| Where to save | `saveTo` | `save_to` | `highlevel`, `location:huggingface`, `company:huggingface` |

Left empty (or `auto`), a step uses the location's own connection when it has one, else the
agency's when the agency pays. The lists offer only what the location may use, so a location whose
agency bills sub-accounts never sees the agency's. A connection a step names is used, or the step
is refused; it is never replaced with another.

## Where files are saved

A file a workflow makes goes to the media library of the workflow's own location in HighLevel
(`highlevel`, the default) or to a Hugging Face bucket of the location's or the agency's. It never
goes to this site's storage or its shared HighLevel location. The choice travels with the job as a
signed `__workflowSave` stamp (`lib/fleet/workflow-stamp.ts`), made by this server
with the workflow secret; one that does not verify counts as no stamp.

## Where the keys are added

The keys workflows run on (an AI key, Hugging Face, Clore, SaladCloud, or the scope's own site) are added, shared
and removed in the **Keys** card at the top of the HighLevel settings page (`KeysPanel`). An admin can run the location's or the agency's workflows on their own key on
the account there (`keys.ts`, `linkKeyToWorkflow`): a link, not a copy, read at each run (`openRowSecret`). When a scope forwards to its own site, that site's
`POST /api/highlevel-workflows/keys` (`routes/keys.ts`, workflow secret only) reports the keys it keeps, which the
card lists read-only. The **Workflows** card shows what each kind of work runs on and sizes Clore and SaladCloud pools.

An AI key picks its model per job (clip ideas, writing, translation: `model:<job>` in the row's details, chosen in
the Keys card; `saveWorkflowKeyModel` in `settings.ts`), and every answered call is recorded in `provider_usage`
with `billed_to` `workflow:<scope>:<id>` (`completeWithWorkflowKey`), which the Keys card sums over 30 days. A key with no choice for a job runs on Claude's newest Opus, or another provider's first
listed model (`lib/llm/own-keys/default-model.ts`); any model the key lists can be picked.

## Billing and limits (D3–D6)

HighLevel charges each run to the sub-account through **LC Premium Triggers & Actions**, which the
location must turn on. Agencies can rebill it with HighLevel's own rebilling. On top of that,
the HighLevel settings page's **Workflows** card sets monthly limits on action runs:

- for the location in total, or for one account (by email) at the location: an admin of the location;
- for the whole agency, which wins over the location's total: an agency admin.

A refused run answers on the **Limit reached** branch and is recorded with status `limit`.

## Setup

1. Set `GHL_WORKFLOW_ACTION_SECRET` (any long random string). It is also the on switch: unset,
   every call is refused (401) and the sweep does nothing.
2. The database needs its six tables (`ghl_workflow_subscriptions`, `ghl_workflow_runs`,
   `ghl_workflow_limits`, `ghl_workflow_sweeps`, `ghl_workflow_backends`, `ghl_workflow_payers`):
   part of `supabase/schema.sql`, or a change in `supabase/migrations/` when made since.
3. In the HighLevel developer portal, open the app → Modules → Workflows and add each trigger and
   action. **Admin → Webhooks** (`/admin?tab=webhooks`, `src/screens/admin-webhooks.tsx`) lists
   every entry for this site's own address with copy buttons, makes a secret value in the browser,
   and shows refused calls; `scripts/highlevel-workflow-modules.ts` prints the same list
   (`integrations/highlevel-workflows/modules.ts`). Each entry carries the header
   `X-AE-Workflow-Secret` with the secret as its value: the subscription URL, every action URL
   and every dynamic field's options URL. The header is the only proof the routes take
   (`auth.ts`). HighLevel does not sign workflow module calls (its docs describe only the headers
   you add; its test calls arrive unsigned, checked 2026-12-10), and a valid `X-GHL-Signature`
   (`lib/ghl/webhook-signature.ts`) is **not** accepted in its place: HighLevel signs for every
   marketplace app and every location with the same key, and a workflow body names no app, no
   time and no delivery id, so a signature cannot say the call was meant for this site. A refused
   call that names a connected location anywhere in its body is recorded with the reason, the
   header names it carried (never their values) and the body's shape; a signed call without the
   header says so there.
   - After the header, a trigger is kept only when its key is in the catalog and its location is
     one this site is connected to (the shared location only with
     `GHL_WORKFLOWS_ON_SHARED_LOCATION=1`); a removal only takes a trigger of the location the
     call names. Actions and options check the location the same way.
   - Trigger subscription URL: `<site>/api/highlevel-workflows/subscriptions`.
   - Action URL: `<site>/api/highlevel-workflows/actions?action=<key>`, branches `done`,
     `limit_reached`, `failed`.
   - Dynamic fields: `<site>/api/highlevel-workflows/options?source=<source>`.
   - The three fields of "A step's own choices" must be added by hand to each action's entry in
     the portal, also on entries made before they existed. Each is a Dynamic field: type Select,
     option type External API, the options URL above with its source, and the secret header.
     - `render_template`: `runOn`, `saveTo`
     - `add_source`: `runOn` (label "Where transcribing runs"), `saveTo`
     - `write_social_copy`: `aiKey`, `runOn`
     - `generate_clip_ideas`: `aiKey`, `runOn`
     - `narrate`: `runOn`, `saveTo`
     - `translate`: `aiKey`
     - `run_saved_call`: `aiKey`, `runOn`, `saveTo`
   - Submit each for review: HighLevel shows modules to sub-accounts, the developer's own
     included, only once approved. The portal's "Test your request" sends no location, so it is
     refused.
   - This is once per site, not per user: each sub-account installs the app and turns on
     HighLevel's "Workflow LC Premium Triggers & Actions". A separate install (its own AI Studio
     project) has its own marketplace app and registers its own entries for its own address.
4. The install scopes include `workflows.readonly` and `workflows.write` (`app/api/ghl/auth/start`). HighLevel cannot
   add scopes to an existing install: a location must uninstall the app and install it again.
5. Long actions (renders, generation, posting) have **Pause execution** on: the workflow waits at the
   step until the job ends, and the site then calls HighLevel's resume address
   (`https://services.leadconnectorhq.com/workflows-marketplace/actions/resume-action`, shown in the
   portal under Pause execution → Show API details) with `success`, `executionResponse` and the call's
   `extras` plus the `branchId` to take. `GHL_WORKFLOW_RESUME_URL` overrides the address; `off` turns
   pausing off, and long actions then answer `done` at once with `status: "running"` and a `jobId`.
   The portal shows the call with no sign-in, but the address asks for one and HighLevel documents
   neither the token nor a scope. The location's token is sent first and, when refused, the agency's
   (`sendResume`). A call HighLevel did not take is sent again up to 8 times over about an hour
   (`attempts`); the run's `error` keeps both answers, and `result.resumedAs` says whose token worked.

## How triggers fire

There is no hook in each code path. `runWorkflowUpkeep` (called from `lib/fleet/upkeep.ts`, which
runs on traffic at most every 15 s) sweeps what changed since the last sweep, per source
(`ghl_workflow_sweeps`): review queue rows, finished jobs, new feed items, plan changes, upcoming
posts and storage (every 30 min). Only accounts linked to a location with a subscription are read.
Each event goes to the matching subscriptions once (`ghl_workflow_runs` unique on subscription and
event), with up to 3 tries. A rejected video is deleted from the queue, so rejection fires straight
from the two delete paths (`app/api/pipeline-queue` DELETE and the `queue_reject`/`queue_delete`
tools). Fires only go to HighLevel's own https addresses.

Uninstalling the app forgets the location's subscriptions.

## Not checked live yet (stage 0)

How HighLevel authenticates a trigger fire (we send the location's OAuth token), the resume
address, the dynamic options format, timeouts, request signing and the per-run price. Check them
with one test trigger and one test action on the shared location before submitting the app.
