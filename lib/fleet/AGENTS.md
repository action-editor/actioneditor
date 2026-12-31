# lib/fleet — worker fleet (server side)

The repo map and the import rules are in `docs/ARCHITECTURE.md`.

This folder is the app's side of the worker fleet: rented GPU boxes (Clore, through `providers/clore.ts`), Salad replicas (transcribe, vision, browser editor) and a user's own AWS GPU machine (`own-gpu.ts`: provider `own_gpu`, ids `gpu-aws-…`, image tag `own-gpu`; it runs only its owner's image, video and compare jobs) or their signed-in desktop app (ids `gpu-desktop-…`: only the plain stills whose `local_*` feature its heartbeat reports ready). It decides which machine may take which job, answers the routes those machines poll, records heartbeats, rents and recycles boxes, and builds the worker runtime pack. What runs on a box is not here: the worker process is `workers/ai-image-video/` (`workers/ai-image-video/src/*.mjs`, Comfy workflows in `workers/ai-image-video/comfy/`), with image builds in `workers/browser-editor/`, `workers/vision/` and `workers/transcribe/`. The Chrome page a box opens is `app/(embeds)/worker/` (`page.tsx`, `worker-boot.tsx`, `worker-bridge.ts`). The job queue itself and lane mapping live in `lib/mcp/` (`job-lanes.ts`, `job-queue.ts`, `job-leases.ts`, `job-staleness.ts`), and the support-only MCP tools in `lib/mcp/tools/worker.ts` and `lib/mcp/tools/worker-fleet.ts`.

## Entry points

Routes machines call (`app/api/worker/*/route.ts`):

- `pending` (GET): the main poll. Uses `scheduler.ts`, `pending-scan.ts`, `registry.ts`, `features.ts`, `claim-v2-flags.ts`, `quiet-wake.ts` and returns `runtimeRev` from `worker-runtime-pack.ts`.
- `claim` (POST): the v2 leased claim, `claim-v2.ts` over the `claim_mcp_jobs_v2` RPC.
- `jobs` (PATCH): status and results for a claimed job (`job-claim.ts`, `transcribe-persist.ts`, `capability-outcome.ts`).
- `heartbeat` (GET): `worker-heartbeat.ts`. `runtime` (GET): serves the runtime pack.
- `text-llm`, `artifact`, `moments`, `speaker-parts`, `catalog-files`, `catalog-staging`, `aws-gpu-link`.
- `app/(embeds)/worker/authorize/route.ts`: box page sign-in (`authorize.ts`).

No crons. A machine learns of work in two ways only: its own HTTP polls (`pending`, and `claim` on v2), and the site calling it. A new job is sent to the machines that can run it (`job-offer.ts`: `POST <controlUrl>/control/wake`, the machine answers `received: true` with its own id and claims it). A silent machine whose call gets lost is called once more; with no answer then it is marked unhealthy, and the upkeep pass calls it again while a job waits for it. Code that writes a row into `mcp_jobs` itself uses `insertJob`, or `callForNewJobs()` after its own insert, so that silent machines hear of it. A HighLevel workflow's job for a pool or Space with nothing up has one started at once (`startWorkflowMachine` in `integrations/highlevel-workflows`). A machine the site has no address for (the AWS GPU panel, the desktop app, a Salad transcribe replica, a Salad vision replica without `WORKER_CONTROL_URL`) hears of a job on its next poll. A Hugging Face Space is called at the address on its owner's connection, with a pass from their sign-in (`controlCallFor` in `job-offer.ts`). No machine opens a socket to the site or to Supabase. A running job checks in every 10 s (claim beat or lease renew); after two missed check-ins (`MACHINE_SILENCE_MS` in `lib/mcp/job-staleness.ts`) the machine is asked whether it still answers, the job is retried once elsewhere, then failed. That check, the stranded-row sweep and the own-cloud holds run on traffic: `upkeep.ts` `runUpkeepSoon`, called from `pending`, `claim`, the tabs' `GET /api/mcp/jobs` and an AI app's `POST /api/mcp`, at most every 15 s per server process. Fleet agent schedules and pipeline agents (`agent-dispatch.ts`, `runDuePipelineAgents`) have no trigger for now. `app/api/cron/fleet-rerent` is not a cron; it is called from `lib/mcp/tools/worker-fleet.ts`.

**Idle machines are quiet.** A machine with nothing to do adds `quiet=1` and `up=<seconds since it started>` to its ask (`quiet: true, up` to a claim). When nothing waits for it, the answer carries `quietMs`, and it sends nothing for that long, no heartbeat either, unless the site calls it or something on it changes. A machine that never says `quiet=1` is answered as if none of this existed. The rules are in `quiet.ts` (no I/O); `quiet-wake.ts` reads, writes and calls by them:

- **How long:** five minutes when a call of the site has reached this very machine since it started (`reached_at`), one minute otherwise or when it is turned off, and never past the next Run later call. A Salad replica always gets one minute: any machine of its group answers at the group's address.
- **What keeps it asking** (`waitsFor`, `takesJob`): any waiting job it could be given, now or once a tab's time for it is over. Not one that it is never given: work that the scheduler keeps from its kind (`runnerKindsFor`), an edit for the page that has it open (`forAnOpenPage`: that page asks by itself), or, on a machine that is not the person's own, work that neither their plan nor credits nor a key of theirs covers (`withMarks`; `jobsForSharedMachines` in `entitlement-gate.ts`, which spends nothing). Such work can wait for a tab for ever, so a scan that comes back full brings the last touched jobs too. The upkeep pass calls quiet machines by the same rule (`wakeQuietMachines`): for jobs written by code that does not call `offerJob`, jobs whose time for a tab is over, failed jobs that get their second try, and work a dead machine left. Change the two together, or a machine is called, finds nothing and goes quiet again, over and over.
- **Is it up?** `quiet_until` on its row counts as being heard of. Read when a machine was last heard of from `asMachine` or `lastHeardAt`, never from `last_seen_at` alone. Any ask that is not answered with `quietMs` clears it, so a machine that dies with a job is missed as fast as ever.
- **One that died still counts as up, for minutes.** Code that names one machine for a job, or answers by whether one is up, makes sure of a quiet choice first (`machinesStillThere` in `job-offer.ts` calls it, and leaves it out when it is gone). The name of a machine that turns out to be gone is taken off a waiting job, and the job goes to any other (`offerToOthers`), unless it belongs there: an open edit, a test of that machine, a HighLevel workflow's step, or a person's own machine.
- **Its open pages are quiet with it**, and not online then (`rest` in `workers/ai-image-video/src/context-pool.mjs`): its next answer names the people that work waits for, instead of leaving the work to their page. A page that an AI app is editing in stays online and goes on asking: an edit that was never begun is in its memory alone, and the site sends the next call there for half an hour (`EDITOR_SESSION_WINDOW_MS`). A job that no scan of the machine brings (`pending-scan.ts`) does not call it, so it does not reach its page either.
- **A free Space must be able to fall asleep:** it is called for work, and once in the minutes after its start, never just to see whether it is there.
- **The owner's switch** (the setting `quietMachines`, in /admin → Machines, on by default): off, no rest is granted, and within five minutes every machine asks every 15 s. Turn it off five minutes before a version of the site from before all this is put back: that one goes by `last_seen_at` alone and takes a quiet machine for dead.

## Layout

- `scheduler.ts`: source of truth for who gets what; job classes per box, occupancy, fair queueing.
- `registry.ts`: `listReadyMachines`, `pickMachine`, `markUnhealthy`.
- `pending-scan.ts`: per-task-type pending scans so one backlog cannot hide another.
- `features.ts`: tool to machine-feature map (what a box must report before it gets a tool).
- `claim-v2.ts`, `claim-v2-flags.ts`, `job-claim.ts`, `retry-pin.ts`: claiming, leases, pins.
- `lane-liveness.ts`: whether anything that is up could run a pending job.
- `job-offer.ts`: calls machines, for a new job those that can run it. `quiet.ts`, `quiet-wake.ts`: when an idle machine may stop asking, and which quiet ones a waiting job calls. `upkeep.ts`: stalled jobs, stranded rows, own-cloud holds and quiet machines, run on traffic.
- `worker-heartbeat.ts`, `worker-status.ts`, `worker-auth.ts`, `authorize.ts`: identity and liveness.
- `*-replica.ts`, `editor-slots.ts`, `editor-vision-fallback.ts`, `vision-wait.ts`: per-image-family routing.
- `rent.ts`, `selection.ts`, `autoscale.ts`, `recycle-policy.ts`, `clore-image.ts`, `image-family.ts`, `gpu-arch.ts`, `perf.ts`, `env.ts`: renting and scoring boxes.
- `dedicated.ts`, `dedicated-assign.ts`, `entitlement-gate.ts`, `own-gpu.ts`: who may use which machine.
- `own-cloud.ts`, `own-cloud-hosts.ts`, `providers/runpod.ts`: a user's own RunPod pod, Hugging Face Space or Modal app running the browser-editor image for their jobs only (providers `runpod`, `hf_space`, `modal`). It is a dedicated box that does not hold its owner; jobs it can run are pinned to it and it is woken, and `sweepOwnCloudHolds` (run by `upkeep.ts`) gives them back after 5 min. See `docs/own-cloud-machines.md`.
- `ops.ts`, `ops-types.ts`: operator actions behind the worker MCP tools.
- `worker-runtime-pack.ts` and `generated/`: the runtime pack (below).

## Making a change safely

**Runtime pack.** Files matching `isAllowedWorkerRuntimePath` in `worker-runtime-pack.ts` (`workers/ai-image-video/src/*.mjs`, `comfy/workflows/*.json`, the two locked Comfy node folders, and a named list of `scripts/*.py`, `*.sh` and `fetch-models.mjs`) ship to running boxes through `GET /api/worker/runtime` without an image roll. Adding a path means three edits that must match:

1. the regex in `lib/fleet/worker-runtime-pack.ts`;
2. the box-side copy in `workers/ai-image-video/src/runtime-pack.mjs` (a box skips a path its own list does not allow, with a warning);
3. a `"!workers/ai-image-video/..."` exclusion in `.github/workflows/build-ai-image-video.yml`, so editing that file does not rebuild the image.

`test/worker-runtime-pack.test.ts` checks the paths, the workflow exclusions, and that `workerRuntimePendingFields` (which reads `generated/worker-runtime-rev.json` first) equals the freshly built rev. After changing any pack file, rerun `pnpm exec tsx scripts/build-worker-runtime-pack.ts` or that test fails on a stale sidecar. The two files in `generated/` are gitignored; `pnpm dev` and `pnpm build` regenerate them.

Other images bake `workers/ai-image-video` files too: `build-vision.yml` triggers on `workers/ai-image-video/src/**`, and `build-transcribe.yml` and `build-browser-editor.yml` list specific `salad-worker` files. A change there reaches those replicas only by an image roll.

**Lanes and the claim RPC.** `lib/mcp/job-lanes.ts` is the TypeScript twin of the lanes SQL in `supabase/schema.sql` (the `mcp_jobs` lane functions and trigger), and `claim_mcp_jobs_v2` is defined there too. Change a rule with a new migration that redefines the function, and update the TypeScript in the same change. `test/job-lanes.test.ts`, `test/claim-rpc-migration.test.ts` and `test/mcp-jobs-lanes-migration.test.ts` read the SQL as text and fail on drift.

**Flags.** Read at call time from the environment, so tests can swap `process.env`:

- `JOB_CLAIM_V2_FAMILIES`: who uses `POST /api/worker/claim`; empty means nobody, and the pending reply has no `claimV2` key.
- `JOB_EXPIRY_V2=1`: expire pending jobs by lane liveness (`JOB_EXPIRE_NO_RUNNER_MS`) instead of a fixed hour. Off by default.
- `CLORE_AUTOSCALE_DRY_RUN` and the `FLEET_*` limits are parsed in `env.ts`.

**Client bundles.** `worker-runtime-pack.ts` imports `node:fs`. Never import fleet modules from a `"use client"` file; `pnpm check:client` catches it.

## Tests

All of these are in the hand-written `test:unit` chain in `package.json`. A new `test/*.test.ts` file runs only after you add it there. Most fleet tests use `node:test` and appear as `tsx --test test/<name>.test.ts`; run one the same way with `pnpm exec tsx --test test/<name>.test.ts`.

- Pack: `worker-runtime-pack`.
- Routing and claims: `fleet-scheduler`, `fleet-registry`, `fleet-selection`, `pending-scan`, `job-lanes`, `job-routing-fixes`, `lane-liveness`, `claim-v2`, `claim-v2-client`, `controller-claim-v2`, `claim-rpc-migration`, `mcp-jobs-lanes-migration`, `mcp-relay-claim-v2`, `soft-pins`, `worker-select`, `worker-assignment`, `editor-session-routing`, `editor-vision-fallback`.
- Machines: `quiet-machines` (the site's side of idle machines), `quiet-worker` (the machines' side), `machine-page-rest` (their open pages), `job-offer`, `upkeep`, `worker-heartbeat-quiet`, `worker-status`, `worker-token-scope`, `person-session` (the box page's one-hour session and what the shared Salad token may name), `wake-cadence` (the worker's wakeable poll loop), `fleet-capability`, `fleet-dedicated`, `fleet-entitlement-gate`, `fleet-perf`, `fleet-rent-family`, `fleet-cron-schedule`, `fleet-agent-allowlist`, `image-family`, `clore-image-features`, `salad-transcribe`, `salad-vision`.

## Traps (from comments in the code)

- Never interrupt in-flight work; background jobs never grow the fleet (`scheduler.ts` header).
- `pickMachine` is a helper the pending scheduler calls; `dispatchBrowserJob` must not grab a box (`registry.ts`).
- A Chrome lease must not swallow Comfy jobs, and Chrome must not start while Comfy holds the card (`scheduler.ts`).
- `media_understand` and `queue_qc_render` are left out of the Comfy scan: claiming them switches the box to its language model and it gets stuck outside ComfyUI (`pending-scan.ts`).
- A job a box cannot run is skipped, never claimed and put back (`claim-v2.ts`).
- A HighLevel workflow machine (id `wf-…`: an agency's, a location's, or this site's own for paid runs) takes only jobs stamped for it (`workflow-stamp.ts`). `loadMachines` lists it with the rest, since a look-up by id needs every row: code that picks a machine for any other work passes over `isWorkflowMachineId`, and code that counts other machines, seats or pages for a machine counts those that `sharesWorkWith` it (`machine-owner.ts`).
- The entitlement check fails open: an outage must not stop paying users' jobs (`entitlement-gate.ts`).
- The shared `SALAD_CONTROL_TOKEN` acts only as a machine with no `control_token` of its own, never a person's own or a workflow machine (`worker-auth.ts`, `sharedTokenMayActAs`). A box page's session lasts an hour and is kept by its own heartbeat (`lib/auth/box-session.ts`); what it may never ask for is in `lib/auth/person-session.ts`.
- `terminated` with `enabled` false means a rented machine that was given back, to somebody who may have kept its token: `rentalIsOver` (`worker-auth.ts`) refuses it at every worker route and its page's session, and a late report does not bring it back. Write it only once the provider confirmed the end (`endCloreOrder` in `rent.ts`): one that goes on running would be paid for unseen.
- Never send `controlUrl` / `controlToken` to the browser (`ops.ts`). The rented container never holds `WORKER_TOKEN_SECRET` (`authorize.ts`).
- Clore replaces the ports object on a box; port 3000 must stay mapped (`providers/clore.ts`).
- Fleet-wide recycle must not kill live Chrome sessions (`recycle-policy.ts`).
- The box page (`/worker`) runs editor plugins only for a cloud render, and only the ones the site's owner approved (`pluginCloudRender`, `lib/site/plugin-cloud-render.ts`). It fetches them itself from the site's plugin directory, same origin as the page, so nothing about plugins is baked into an image or the runtime pack. Do not add another way for plugin code to reach a box.
