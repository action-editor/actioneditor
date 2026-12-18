# HighLevel workflow triggers and actions

Optional building blocks for HighLevel's workflow builder. **Triggers** start a HighLevel workflow
when something happens in Action Editor (a video is ready for review, a post went out, a render
finished…). **Actions** are steps a workflow runs in Action Editor (render a template, generate a
pipeline's videos, post a video…). Nothing happens until someone puts one in a workflow, so a
location that never uses them sees no change.

The 11 triggers and 11 actions, their fields and sample payloads are in `catalog.ts`. Print them
with:

```
pnpm exec tsx scripts/highlevel-workflow-modules.ts https://www.actioneditor.com [--json]
```

## Who runs what (D1, D7, D8)

- A location that installed this site's HighLevel app uses them for the account(s) linked to it.
  An action runs as the account linked to the location (the first one, else the install's owner).
- The site's shared location uses them only with `GHL_WORKFLOWS_ON_SHARED_LOCATION=1`. There an
  action runs as the contact's account (`users.ghl_contact_id`) and triggers fire for every
  account, so its workflows should filter on the contact.
- Actions need a paid plan. A free account's step takes the **Limit reached** branch. Each run also
  uses the account's credits and storage like any other job, and the same plan checks apply.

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
2. The database needs its four tables, which are part of `supabase/schema.sql`
   (`ghl_workflow_subscriptions`, `ghl_workflow_runs`, `ghl_workflow_limits`, `ghl_workflow_sweeps`).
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
   - Submit each for review: HighLevel shows modules to sub-accounts, the developer's own
     included, only once approved. The portal's "Test your request" sends no location, so it is
     refused.
   - This is once per site, not per user: each sub-account installs the app and turns on
     HighLevel's "Workflow LC Premium Triggers & Actions". A separate install (its own AI Studio
     project) has its own marketplace app and registers its own entries for its own address.
4. The install scopes now include `workflows.readonly` (`app/api/ghl/auth/start`). HighLevel cannot
   add scopes to an existing install: a location must uninstall the app and install it again.
5. Long actions (renders, generation, posting) have **Pause execution** on: the workflow waits at the
   step until the job ends, and the site then calls HighLevel's resume address
   (`https://services.leadconnectorhq.com/workflows-marketplace/actions/resume-action`, shown in the
   portal under Pause execution → Show API details) with `success`, `executionResponse` and the call's
   `extras` plus the `branchId` to take. `GHL_WORKFLOW_RESUME_URL` overrides the address; `off` turns
   pausing off, and long actions then answer `done` at once with `status: "running"` and a `jobId`.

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
