# SaladCloud Headless AI Worker

A GPU Docker container that runs the **real app in headless Chrome (WebGPU)** so
it can reproduce 100% of the in-browser AI generation server-side:

- **Kokoro TTS**, **Whisper STT**, local **LLM** (wllama/WebLLM), **SVG** generation
- Full **video rendering** (OpenReel WebCodecs / mediabunny / FFmpeg.wasm)

It plugs in three ways:

1. **On-demand relay fallback** — when a user invokes a browser-runtime MCP tool
   with no tab open, the app backend (`dispatchBrowserJob`) triggers this worker
   to open a "server-hosted tab" that drains that user's `mcp_jobs`.
2. **Platform-wide drain loop** (`WORKER_GLOBAL_DRAIN=1`) — the worker
   continuously polls the app for **any** user with stranded pending jobs (tab
   disconnected mid-render, underpowered device, missed on-demand trigger) and
   drains them, up to `WORKER_MAX_CONTEXTS`. Ideal tasks still run on user
   hardware first; this is the platform-wide safety net.
3. **Direct REST API** — a Bearer-key HTTP surface (`/v1/tts`, `/v1/stt`,
   `/v1/llm`, `/v1/svg`, `/v1/render`, `/v1/tool/:name`) for remotely triggered
   generation.
4. **Background work** (`WORKER_BACKGROUND_DRAIN=1`) — leftover idle capacity
   transcribes campaign/project sources (`__background` jobs). Interactive Chrome
   and Comfy work fully preempt it. Background backlog never grows the fleet.
   Instance-counting `WORKER_RESERVE_FOR_USERS` is gone.

The drain loop only claims a user's jobs when they have **no live browser or
worker session** and the jobs are past a short grace window — so it never steals
work a user's own hardware is handling.

Coordination is via the `worker_instances` fleet registry plus
`worker_user_assignments` occupancy leases. `/api/worker/pending` is the only
scheduler: one live occupancy per (user, job class), round-robin by `last_served_at`, yield
after a quantum. `ensureCloudWorker` is keep-alive only. Jobs are claimed
atomically (`mcp_jobs` `UPDATE … WHERE status='pending'`).

**How a box asks for work.** The drain loop asks `/api/worker/pending` every 15 s
and reports to `/api/worker/heartbeat` every 15 s. A box with nothing to do (no
job, no edit open, no ComfyUI prompt, no install or download running, no stream,
and a minute since its last work) adds `quiet=1` and `up=<seconds since its
start>` to the ask, and the app may answer with `quietMs`. For that long the box
sends neither, and looks at itself every 15 s. Its open pages rest with it: they
ask for no work and are not online (`ContextPool.rest`). It asks at once when it
is no longer idle, when something it reports has changed, when the time is over,
and when the app calls `POST /control/wake`; a person the answer names is signed
in again in their page, since a page's sign-in lasts a day at most
(`lib/auth/box-session.ts`). Without `quietMs` in the answer it goes on as before. The rules are in `src/wake-cadence.mjs`; the vision and transcription
servers (`src/salad-job-loop.mjs`), the GPU panel (`../gpu-panel`) and the desktop
app follow the same ones. The write that ends a job is sent again while the app
does not answer, so the app removes a job's staged files only once its row is
written.

See the local-AI inventory at [`docs/mcp/local-ai-inventory.md`](../../docs/mcp/local-ai-inventory.md).

## How it fits together

```
                    ┌──────────────────────── App (TanStack Start) ─────────────────────────────────┐
Remote MCP / ──────▶│  /api/mcp → dispatchBrowserJob (lib/mcp/relay.ts)                              │
backend trigger     │     • enqueues mcp_jobs                                                        │
                    │     • if no tab online AND SALAD_FALLBACK_ENABLED=1:                           │
                    │         ensureSaladWorker() → POST {SALAD_WORKER_CONTROL_URL}/control/…         │
                    │  /worker/authorize (verifies worker token → sets ae_session cookie)          │
                    │  /worker (boots relay + planner, exposes window.__worker bridge)               │
                    └───────────────────────────────────────────────────────────────────────────────┘
                                    ▲  loads over HTTP                     ▲ REST
                                    │                                     │
        ┌───────────────────────── Salad container (this) ───────────────────────────┐
        │ controller.mjs → ContextPool (headless Chrome per user, warm model cache)   │
        │                → REST shim (/control/*, /v1/*)                              │
        └────────────────────────────────────────────────────────────────────────────┘
```

The app-side pieces this depends on (already in the repo):

- `app/(embeds)/worker/authorize/route.ts` — verifies the worker token, sets the signed
  `ae_session` cookie, redirects to `/worker`.
- `app/(embeds)/worker/page.tsx` + `worker-boot.tsx` + `worker-planner-mount.tsx` — boots
  the relay, presence, planner handlers, and the `window.__worker` bridge.
- `lib/mcp/worker-auth.ts` — mints/verifies worker tokens (shared secret).
- `lib/mcp/salad-trigger.ts` + `lib/mcp/fallback-policy.ts` — on-demand fallback.
- `app/api/worker/pending/route.ts` — control-plane endpoint the drain loop polls
  for users with stranded pending jobs (guarded by `SALAD_CONTROL_TOKEN`).

## Prerequisites

- Deployed app reachable at `WORKER_APP_BASE_URL`, exposing `/worker*`.
- A SaladCloud org/project and a container registry.
- Shared secrets set on **both** the app and the container (see below).

## Configuration

Copy `.env.example` and fill it. Critical vars:

| Var | Where | Purpose |
|-----|-------|---------|
| `WORKER_APP_BASE_URL` | container | App URL the headless browser loads |
| `WORKER_TOKEN_SECRET` | **app only** | Signs worker tokens and artifact upload URLs. **Never** set this (or `GHL_SHARED_SECRET`) on a rented host — pending mints `authorizeUrl`. |
| `SALAD_CONTROL_TOKEN` | app + per-machine | Guards `/control/*`. Distinct token per Clore machine. |
| `WORKER_REST_API_KEYS` | trusted hosts only | Guards `/v1/*`. Do not set on Clore P2P rentals. |
| `WORKER_DEFAULT_USER_ID` | trusted hosts only | REST identity. Do not set on Clore P2P rentals. |
| `WORKER_GPU` | container | `1` GPU (ANGLE/Vulkan), `0` software. With `1`, readiness is gated on the GPU self-test passing |
| `REQUIRE_GPU_HARDWARE` | container | `0` to let a GPU group pass the boot gate on a software adapter (default: hardware required) |
| `GPU_GATE_DEGRADE_AFTER_MS` | container | Max time from boot an unverified GPU gate (failed *or* hung) stays unready before serving anyway, flagged degraded (default `120000`; `0` = never) |
| `GPU_GATE_ATTEMPT_TIMEOUT_MS` | container | Per-attempt bound on the self-test, so a hung driver still yields a verdict (default `45000`) |
| `GPU_GATE_RETRY_DELAY_MS` | container | Pause between self-test attempts; skipped when it would not fit in the remaining window (default `15000`) |
| `GPU_SELFTEST_PROBE_TIMEOUT_MS` | container | Bound on each WebGPU/WebCodecs probe — `page.evaluate` has none of its own (default `20000`) |
| `WORKER_GLOBAL_DRAIN` | container | `1` to enable the platform-wide drain loop (needs `SALAD_CONTROL_TOKEN`) |
| `WORKER_BACKGROUND_DRAIN` | container | `1` to also drain reserve-gated background jobs (campaign transcription) |
| `WORKER_INSTANCE_ID` | container | Override the reserve id (defaults to `SALAD_MACHINE_ID`, else hostname+random) |
| `WORKER_MAX_CONTEXTS` | container | Optional pin. Leave unset: every image sizes users from container RAM, and Comfy stays at one user |

App-side fallback vars (set in the app's environment):

| Var | Purpose |
|-----|---------|
| `SALAD_FALLBACK_ENABLED` | `1` to allow the container fallback at all |
| `SALAD_WORKER_CONTROL_URL` | Synthetic "machine zero" while Salad is dormant / before registry rows exist |
| `SALAD_CONTROL_TOKEN` | Fallback control token when a row has none |
| `WORKER_TOKEN_SECRET` | Dedicated signing secret. No `GHL_SHARED_SECRET` fallback. |
| `WORKER_APP_BASE_URL` / `PUBLIC_APP_URL` | Base URL put into the authorize link |
| `FLEET_ADMIN_TOKEN` | Guards `GET/POST /api/fleet/machines` and `scripts/fleet.mjs` |
| `CRON_SECRET` | Secures worker-monitor and transcribe-scan crons |

## Multi-machine Clore fleet

Salad stays in the tree but dormant. Clore machines are rented by hand.

Chrome XOR ComfyUI XOR llama-server on each box (`gpuMode` chrome|comfy|llm|idle).
Comfy stays at one user; every other image sizes its pool from RAM. Comfy jobs return on `comfyJobs` with a job-scoped
`uploadUrl`; the Chrome `/worker` page must not claim them.

Mesh jobs post-process **outside** Comfy's Torch 2.6 process: the built-in biped
rig (`src/biped-autorig.mjs`) then facial morphs: speech
`aa/ih/ou/ee/oh` + `jawOpen`, plus blink/look/brow/smile when MediaPipe finds those
regions. 2D `editor_animate_scene` is Wan 2.2 14B I2V (walk a still) or T2V
(`backend: t2v`) for a silent scene; every speaking scene is Wan 2.2 S2V 14B,
motion and lip-sync in one pass (a line longer than one 77-frame chunk chains up
to 4 chunks, 20 s) — pixel dubbing, not the 3D object. The 14B pairs
live on the Comfy box. The inventory is one list (`src/stack-plan.mjs`): browser
bake, Comfy code, and first-boot bundles (unet + VAE + text encoder + sidecar).
`install-comfy.sh` runs on the **rented box at first boot** (`comfy-install.mjs`),
not in the GitHub image bake — three CUDA venvs ENOSPC the 2-core runner.
It installs Python 3.11 (uv), aria2c, sidecar Kokoro ONNX
(`/opt/models/kokoro-onnx/`, not the browser q8 bake), and `/opt/face-venv`
(`install-face-venv.sh`: numpy, onnxruntime, OpenCV for `face-box.py`; MuseTalk,
whose venv it used to share, was removed 3 December 2026). Chrome stays up; Comfy jobs wait for `/var/lib/openreel/comfy-install.ok`.
Large checkpoints (Qwen-Image, TRELLIS) pull after that
stamp. After a pull that skipped weights:

```
COMFY_FETCH_WEIGHTS=1 node scripts/fetch-comfy-weights.mjs
node scripts/verify-comfy-stack.mjs
```

Wan 14B is opt-in for a *manual* `fetch-comfy-weights.mjs` (`--bundle wan-i2v-14b`
or `--all`). The worker itself starts that pull at boot (`comfy-prefetch.mjs`)
and leaves Chrome up: `/readyz` is Chrome-ready while aria2c spends hours on the
14B pairs. At boot the Comfy image queues the NSFW classifier
Marqo NSFW 384 (`nsfw-384`, ~22MB) and does not queue Qwen 3.8 27B or Qwen3-VL. That
image has no llama-server (`INCLUDE_LLM=0`) and `switchToLlm` refuses. Qwen3-VL
stays on the vision image. The 17GB text GGUF stays off `FIRST_BOOT_BACKGROUND_ORDER`;
`qwen3vl-8b` is early in that list (after `realesrgan`) for an image that does run llama-server.
Both stay in `FIRST_BOOT_SKIP_DEFAULT` so a CLI `fetch-comfy-weights` still
skips them. Comfy first-boot order is then Qwen3-VL 8B → ambient-beds (tiny CC loops under speech; also baked into
`INCLUDE_COMFY=1` images at `/opt/ambient-beds`) → trellis → mia → qwen-image → qwen-image-edit → qwen-image-21, **then** Wan I2V 14B,
Wan S2V 14B (every speaking scene) and Wan T2V 14B. A feature is not enabled until its
closed bundle is on disk — `/readyz.comfyPrefetch`, heartbeat `comfy_prefetch`,
and MCP `worker_status` all expose that matrix. `worker_prefetch` / `POST
/control/prefetch` asks the box to pull or retry a bundle (no SSH). Existing
boxes that already finished first-boot will not see `trellis` until asked.

### TRELLIS packshot backfill (existing boxes)

`clore-sha-9ecac22` (2026-08-29 fleet) finished first-boot without `trellis`.
`comfy_trellis` stays missing until this recipe runs.

1. **Deploy this app** so idle boxes pull the runtime pack (`src/stack-plan.mjs`,
   `src/comfy-jobs.mjs`, `comfy/workflows/trellis_product.json`). The box writes
   files and exits 75; `boot.mjs` relaunches. Do not SIGTERM Node.
2. **`openreel_locked/nodes.py` does not ride the pack** on `clore-sha-9ecac22`
   — that image rejects the path and aborts apply. SSH-copy `TrellisProductMesh`
   (or wait for the next Clore image).
3. **SSH when the image lacks the TRELLIS code** (`POST /control/sshd`,
   Clore `ssh_key`). Run the TRELLIS block of `install-comfy.sh`: pinned
   `microsoft/TRELLIS` @ `193e0502b5cb3eb5997ec457d5340e95d09b158e` (with
   submodules) and `facebookresearch/dinov2` @
   `85a24602099d397264d5b30461ad7f3bfd726ca1` under `/app/comfy/vendor`, then
   spconv-cu124, xformers (`--no-deps`), onnxruntime, xatlas,
   fast-simplification. Never install nvdiffrast, diffoctreerast or
   diff-gaussian-rasterization (non-commercial). Leave Node running.
4. Then `worker_prefetch { bundle: "trellis" }` (or `POST /control/prefetch`)
   on every ready control URL. Prefetch id is the **bundle**, not `comfy_trellis`.
5. Poll `worker_status` until `comfy_trellis=pass` (TrellisProductMesh import **and**
   weights). Packshot stays refused until that box reports pass.

Set
`COMFY_PREFETCH=0` to disable the Comfy boot pull; `WORKER_PREFETCH_QWEN38=0` skips the boot Qwen queue. Verify refuses an orphan unet. Pass
`INSTALL_COMFY_RIG=1` is always on the Clore image so room and object jobs have headless Blender 4.2.

### Staged bring-up

1. Deploy the app (registry, leases, capability gating). Env-pair machine zero
   keeps working. Until a machine has `comfy_txt2img=pass`, image generation has
   no box to run on and its jobs wait.
2. Build/push the **ai-image-video** image (push to `workers/ai-image-video/**` or `workflow_dispatch` **Build AI Image Video Worker**): Comfy-on-boot, Mixamo Blender. Package `action-editor-ai-image-video`, tags `:ai-image-video` / `ai-image-video-sha-*` (it was `extensible-content-salad-worker:clore` before 2026-11). Keep `MODEL_BAKE=core`. There is no Salad bake. Set
   `CLORE_IMAGE=…/action-editor-ai-image-video:ai-image-video` (the app reads only the registry owner from it; the package follows the family being rented).
   `create_order` maps HTTP 3000 + SSH 22 (`autossh_entrypoint`), always sends a generated per-rental `ssh_password` (stored on the row, shown by `worker_fleet`), and adds `CLORE_SSH_PUBLIC_KEY` when set.
3. Rent one machine through the app (`worker_rent { family: "ai-image-video" }` or
   `POST /api/cron/fleet-rerent { serverIds, family }`), not the Clore dashboard, so
   the order carries the family env and the SSH password. Run the battery, confirm
   a Chrome render, a Comfy still, and a TRELLIS GLB.

### Runbook

| Incident | Action |
|---|---|
| Cordon a machine | `FLEET_ADMIN_TOKEN=… node scripts/fleet.mjs cordon <instanceId>` |
| Force re-probe | `node scripts/fleet.mjs probe <instanceId>` |
| Kill the autoscaler | Unset `CLORE_AUTOSCALE_ENABLED` (or `0`) on the app. Dry-run can stay on. |
| Floor breached, no passing offers | Relax `FLEET_MIN_GPU_ARCH` or `FLEET_COUNTRY_DENYLIST` deliberately. Do not discover this during an outage. |
| Wallet runway low | `FLEET_MIN_RUNWAY_HOURS` blocks *new* rentals. Top up the Clore wallet — an empty wallet terminates every order in ~5 minutes. |
| Why did this job go to the cloud? | `/api/fleet/machines` capability matrix + `mcp_jobs.instance_id`. |

## Runtime JS pack (no image rebuild)

After the next Clore image that ships `src/boot.mjs` as CMD, worker JS
and locked workflow JSON refresh from the app:

1. Next deploy (or `pnpm dev`) serves `GET /api/worker/runtime` (control token).
2. `/api/worker/pending` includes `runtimeRev`.
3. An idle box pulls the pack, writes `/app/src` + `/app/comfy/workflows`, exits 75.
4. `boot.mjs` relaunches `controller.mjs`.

Torch, Wan, and first-boot Comfy stay in the image. `face-box.py` is in
this pack so a Next deploy refreshes it without a Clore rebuild.
Locked Comfy nodes (`openreel_locked`) are not. Boxes on an older image still
need that one rebuild (or an SSH scp) to gain `boot.mjs`.

## Image contract (must be in git before the next build)

Do not scp these onto a rented host and call the image done. `COPY src ./src`
is **below** `install-comfy.sh` so a source-only rebuild picks them up. The
app-side halves deploy with Next, not the GPU image. After `boot.mjs` is on
the box, JS-only rows below land via the runtime pack instead.

| Fix | Where | Why a new image / app deploy needs it |
|-----|--------|----------------------------------------|
| `stillHoldMp4` scale + even pad | `src/ffmpeg-media.mjs` | Odd or huge stills die in yuv420p (`width not divisible by 2`). Pearl Earring is 4095×4794. |
| Unique talking filenames | `src/comfy-jobs.mjs` `talkingInputNames` | Comfy caches `scene.mp4` / `speech.wav` by name. The next product job returns the previous clip. |
| `backend` on I2V | `src/comfy-runtime.mjs` `WORKFLOW_INPUTS.i2v` + locked `ImageToVideo` | Live Node ignores `backend`. A worker `t2v` job still runs Wan I2V. |
| Signed artifact PUT | `src/artifact-upload.mjs` + `GET /api/worker/artifact` | Rigged human GLBs are ~13MB. A POST through the app is capped ≈4.5MB, so `glbUrl` stays null after a successful auto-rig. |
| Comfy stall window | `lib/mcp/job-staleness.ts` `COMFY_STALE_AFTER_MS` (30m) + 30s heartbeat in `controller.mjs` | The 2-minute Chrome idle cutoff re-dispatches a live Wan job and can spawn a second Comfy on 8188. |
| Livestream sidecar | `INCLUDE_STREAM=1` → mediaMTX + slate; `src/stream-runtime.mjs` | Always on this image. Probe/`/readyz` report `livestream` only when `/opt/mediamtx/mediamtx` exists. |
| Qwen 3.8 27B | Not on the Comfy image. `INCLUDE_LLM=0`. `switchToLlm` refuses while Comfy is enabled. Qwen3-VL stays on the vision image. |
| Real-ESRGAN sidecar | `INCLUDE_COMFY=1` → `install-upscale.sh` (~45MB ncnn + animevideov3); `src/upscale-job.mjs` | Video2X-style 2×/4× after Wan unloads. Probe/`/readyz` report `comfy_upscale` only when `/opt/realesrgan/realesrgan-ncnn-vulkan` exists. Do not raise Wan generate size. |
| First-boot Comfy | `src/comfy-install.mjs` + `install-comfy.sh` | Torch / face venv / Blender / Chatterbox install on the box after pull. GHA never bakes them. |

`editor_animate_scene` `backend: t2v` is already on the locked node. It is not a product-path test until the new Node image applies `backend` in `applyWorkflowInputs`.

## Build & push

CI is the normal path: `.github/workflows/build-ai-image-video.yml` builds on an
amd64 runner and pushes to GHCR, passing both build args below. Locally:

```bash
cd workers/ai-image-video
docker build \
  --build-arg HF_TOKEN=hf_...            `# optional, for HF rate limits` \
  --build-arg PREWARM_BROWSER_AI=1       `# +0.95GB: bakes the talking-portrait pack` \
  -t REGISTRY/action-editor-ai-image-video:ai-image-video .
docker push REGISTRY/action-editor-ai-image-video:ai-image-video
```

Both are ARGs because `scripts/fetch-models.mjs` reads them from the environment
and a build has no environment beyond its ARGs. Omitting `PREWARM_BROWSER_AI`
leaves the JoyVASA/LivePortrait pack out, and `editor_generate_portrait` then
reports that no model pack is installed — the verifier treats an unrequested pack
as a deployment choice, so that image still builds green. Once passed, an
incomplete pack fails the build instead.

**CI defaults to baking it** (`PREWARM_BROWSER_AI` repository variable falls back
to `1`; workflow_dispatch defaults the checkbox on). Set the variable to `0` if
you need a leaner pull. Previously CI shipped without it, via the `PREWARM_BROWSER_AI` repository
variable set to `0`, because the pack is 0.95GB of a 6.2GB image and every Salad
node pays that on its image pull. Set the variable to `1` when talking portraits
are wanted in production; a `workflow_dispatch` run can override per build.

Leaving it out costs a slow first use rather than the feature, provided a mirror
is configured — see [Mirroring the weights](#mirroring-the-weights). The bake
always writes `_packs/manifest.json`, and `src/local-models.mjs` uses it to pull an
unbaked pack file through the mirror and cache it on local disk. Without a mirror
the pack really is gone: those URLs have no other source, and the feature reports
that no model pack is installed. `verify-models.mjs` fails the build if a pack is
neither baked nor resolvable through the manifest, so the two cases can't be
confused.

### Why the Dockerfile copies twice

`fetch-models.mjs`, `verify-models.mjs`, and `src/local-models.mjs` are copied on
their own above the bake; all of `src/` and `scripts/` is copied again below it.
That is deliberate and load-bearing, not redundancy.

Downloading the weights is the whole build: 9–15 minutes of the ~20, depending on
how Hugging Face feels. Docker rebuilds a layer whenever any input copied above it
changes, so while the broad `COPY src ./src` sat above the bake, editing the
worker's request handler — or `soak-test.mjs`, which the bake never opens — threw
away all 5.5GB and fetched it again. Splitting the copies means a change to worker
code reuses the weights layer and rebuilds in a couple of minutes.

`verify-models.mjs` imports `src/local-models.mjs`, on purpose: it resolves every
required weight through the same mapping the runtime uses, so a pack baked in a
layout the loader never asks for fails the build instead of shipping a feature that
reports "no model installed". That is why one runtime file is copied early.

The cache those rebuilds read is the previously pushed image — `cache-to:
type=inline` writes the cache manifest into the image already going to GHCR, which
costs 0.5s and never expires. Do not switch this back to `type=gha`: a repository's
Actions cache holds 10GB in total and the weights layer alone is ~5.5GB, so every
export evicted the previous one, and cost ~8 minutes per build writing a cache that
could never be read. `test/salad-model-bake.test.ts` asserts both arrangements.

## Deploy on SaladCloud

Use `salad-container-group.json` as a template (strip the `_note` key, set real
`gpu_classes` IDs from the Salad API/portal), then create the group via the
SaladCloud portal or API. Key choices baked into the template:

- **GPU**: an RTX 3090/4090-class node (WebGPU + wllama + WebCodecs decode).
- **Container Gateway**: inbound HTTP on port `3000`; its public URL becomes the
  app's `SALAD_WORKER_CONTROL_URL` and the REST `WORKER_ENDPOINT`.
- **Probes**: `/healthz` (startup/liveness), `/readyz` (readiness).
- **Storage**: ~50GB for the model cache profiles.
- **Priority**: `low` (portal "Low") — one step above Lowest; less mid-pull
  snatching than `batch`, still cheaper than medium/high.
- **Replicas**: `2` — a second replica keeps the gateway from going dark when one
  node is replaced.
- Interruptible nodes are fine — the relay's stale-job watchdog re-queues work.

### Priority and replicas

We run at `low` with **2 replicas**. Higher-priority workloads can still preempt
a Low instance, but less often than Lowest (`batch`). Keep `replicas >= 2` and
`image_caching: true` so a replacement node does not re-download the whole image
from scratch.

The priority field is asymmetric in the API — nested under `container` on write,
returned at the top level on read:

```bash
base=https://api.salad.com/api/public/organizations/$ORG/projects/$PROJECT/containers/$GROUP
curl -s -X PATCH "$base" -H "Salad-Api-Key: $SALAD_API_KEY" \
  -H 'Content-Type: application/merge-patch+json' \
  -d '{"container":{"priority":"low"},"replicas":2}' | jq '{priority, replicas}'
```

A top-level `{"priority":"low"}` also returns `200`, and changes nothing.

### An image update is discarded while a deploy is in flight

This is the one to know about, because it makes a green build lie. PATCH the `image`
while the group already has an update running and Salad answers **`200` with the old
image still set**. The field is dropped, the response body is a perfectly normal
group, and nothing in it says the change went nowhere. That is how the group ran
`sha-d56baaf` through three commits whose CI summaries all said "deployed".

Send a *fuller* container object in that same window and the API is candid about it:

```json
{ "type": "pending_update_in_progress", "title": "Bad Request", "status": 400 }
```

So the signal to wait on is the top-level `pending_change` flag, and the only proof a
deploy happened is reading `container.image` back:

```bash
curl -s "$base" -H "Salad-Api-Key: $SALAD_API_KEY" | jq '{pending_change, image: .container.image}'
```

`scripts/deploy-salad.mjs` does exactly that — waits for `pending_change` to clear,
patches, reads the image back, and retries if it did not stick — and the build
workflow calls it. The same patch keeps `priority: low`, `replicas: 2` (override
with `SALAD_REPLICAS`), and `image_caching: true`.

The GHCR package is **public** while the git repository stays private — repo and
package visibility are independent on GitHub. Salad therefore pulls anonymously; no
`registry_authentication` / `GHCR_PULL_TOKEN` is required on the container group.
(If you ever make the package private again, send a classic PAT with `read:packages`
as `container.registry_authentication.basic` — and re-send it on every stop/start,
because Salad drops credentials that are not in the next patch.)

### Reading the group's state when it will not boot

```bash
curl -s "$base" -H "Salad-Api-Key: $SALAD_API_KEY" \
  | jq '{status: .current_state.status, counts: .current_state.instance_status_counts,
         priority, image: .container.image}'
```

`creating` with `running_count: 0` for more than ~15 minutes is a pull that is not
completing, not a container that crashed — the container has not started yet, so
there are no logs to read and `/readyz` tells you nothing about the worker. Salad's
`/instances` endpoint returns `500` often enough that it is not worth relying on;
the counts above are.

Distinguish the two 503s. Salad's gateway serves an HTML page when no instance is
running; the worker serves JSON. `curl -s "$WORKER_URL/readyz" | head -c 40` is
enough to tell you which one you are looking at, and therefore whether the problem
is the deployment or the GPU gate.

### A GPU group proves its GPU before it serves

With `WORKER_GPU=1`, the container runs the GPU self-test at boot (`src/gpu-gate.mjs`)
and `/readyz` answers `503` until it passes — so SaladCloud replaces the instance
instead of routing jobs to it. This is not belt-and-braces: every generative
feature degrades rather than fails, so a node with an unusable GPU answers an
image-animation job with a camera move over the still and a talking portrait with
a mouth-only render. Both look like successes. Set `REQUIRE_GPU_HARDWARE=0` if you
deliberately want a software-adapter group to serve.

The gate reports itself in the probe body, so a group that never goes ready says
why:

```bash
curl -s "$WORKER_URL/readyz" | jq .gpu
# { "status": "fail", "failures": ["REQUIRE_GPU_HARDWARE=1 but adapter is software: …"] }
```

#### …but it does not stay unready forever

Failing readiness is how an instance asks to be replaced, and SaladCloud grants the
request. That is the right trade when *this* node's GPU is broken and the next one's
is not. It is the wrong trade when every node fails the test, because the request is
then granted forever: each replacement pulls the multi-GB image again, runs the same
failing probe, and asks again. The group never becomes routable, the Container
Gateway answers `503` because it has nothing to route to, and no work gets done — the
symptom is instances that cycle through downloading → starting → downloading.

So the unready window is bounded by `GPU_GATE_DEGRADE_AFTER_MS`, measured **from
process start** and defaulting to 120s. Both details matter. Instances were observed
being recycled as early as 180s, so the deadline has to be under that to ever arrive;
and the self-test itself burns three Chromium launches plus two 15s retry delays, so a
window measured from the *failure* would land past 210s and never be reached. After the
deadline the instance serves with every generative feature on its non-GPU fallback and
says so:

```bash
curl -s "$WORKER_URL/readyz" | jq .gpu
# { "status": "fail", "servingDegraded": true, "failures": [...] }
```

`servingDegraded` is the flag to alert on: the group looks healthy from the outside
while image animation quietly returns a camera move over the still. Set
`GPU_GATE_DEGRADE_AFTER_MS=0` to keep the old behaviour for a group that must never
serve degraded output — accepting that it can cycle indefinitely if no node passes.

#### A hung probe is not a failed probe

The window above covers `status: "pending"` as well as `"fail"`, and that took a
second outage to get right. A broken GPU stack does not report an error, it stops
answering: `requestDevice()` and `mapAsync()` were both seen never settling, and they
run inside `page.evaluate`, which has no default timeout. The gate therefore had no
verdict — not a pass, not a fail — so a bound written against "the self-test failed"
never applied. On 2026-08-09 a restarted group produced a container that answered
`/healthz` but returned `503` from `/readyz` for over twenty minutes, and was recycled
into the same download → start → download loop the bound was meant to end.

Two things stop it now. Every probe is bounded (`GPU_SELFTEST_PROBE_TIMEOUT_MS`,
default 20s) and so is each whole attempt (`GPU_GATE_ATTEMPT_TIMEOUT_MS`, default
45s), so the loop always reaches a verdict; and the loop stops retrying once
`GPU_GATE_RETRY_DELAY_MS` (default 15s) would not fit in what remains of the window,
so the verdict lands before the deadline it is measured against. On top of that,
`pending` past the deadline serves degraded anyway — a backstop for anything that
hangs where no timeout was thought to be needed.

A wedged browser can also ignore `close()`, and the self-test is retried, so a hung
close is escalated to `SIGKILL` (`GPU_SELFTEST_CLOSE_TIMEOUT_MS`, default 10s) rather
than leaking a Chrome and its VRAM per attempt on a node already in trouble.

#### When the adapter is software on a node you paid a GPU for

`gpu-selftest` reports what Chromium got. It cannot tell you *why*, and the two
explanations have opposite fixes: the host never passed a GPU into the container
(placement — nothing in this repo helps), or the device is there and Chromium cannot
reach it (a missing Vulkan ICD, driver libraries the loader cannot see, wrong flags —
ours to fix). `/control/gpu-diag` probes underneath the browser and names which:

```bash
curl -s -H "Authorization: Bearer $SALAD_CONTROL_TOKEN" \
  "$WORKER_URL/control/gpu-diag" | jq '.verdict, .dri, .vulkan.icdManifests'
# { "gpuVisibleToContainer": false,
#   "summary": "No DRM device in /dev/dri: the host did not pass a GPU into this container…" }
```

It answers `200` even when the news is bad — "this node has no GPU" is a successful
diagnosis, and a `503` would be indistinguishable from the endpoint being broken. The
report also carries the Chromium flags actually in use, so it stands alone.

`.github/workflows/gpu-tests.yml` runs the same self-test against a deployed
group on demand and weekly, which is how a GPU verdict reaches CI at all —
GitHub's runners have no GPU.

## Phase 1 — GPU spike (validate first)

Before wide rollout, confirm WebGPU + WebCodecs actually accelerate on the node:

```bash
WORKER_APP_BASE_URL=https://your-app WORKER_TOKEN_SECRET=… \
SPIKE_USER_ID=<internal-user-id> [SPIKE_PIPELINE_ID=<pipeline-id>] \
node scripts/spike-webgpu.mjs
```

It prints the WebGPU adapter, whether `VideoEncoder` reports hardware support,
and times TTS/STT/LLM (and a full `generate_run` if a pipeline is given). Run
once with `WORKER_GPU=1` and once with `WORKER_GPU=0` to compare encode paths.
If hardware encode is unavailable in headless Chrome, the app's export strategy
(`lib/export-strategy.ts`) still falls back to CPU/FFmpeg.wasm — correct, slower.

## Baked model weights

`scripts/fetch-models.mjs` runs during `docker build` and mirrors the weights the
in-browser engines request, because SaladCloud datacenter IPs get intermittent
`403`s from huggingface.co. It covers Kokoro, Whisper, Chatterbox and the GGUF
LLMs. No image model is among them: pictures are drawn by ComfyUI on a box.

Two different layouts are involved, which is worth knowing before adding a model:

- **Hugging Face layout.** Most engines fetch `huggingface.co/<repo>/resolve/<rev>/<path>`.
  `src/hf-cache.mjs` intercepts those and serves the mirrored path.
- **Flat, same-origin layout.** The talking-portrait loader asks its own
  origin for `/models/<pack>/<filename>` with the filename flat. Mirroring the
  Hugging Face repo alone does nothing for it: the files land under `joyvasa/`
  and `liveportrait-webgpu/`, the runtime asks for a URL that was never mirrored,
  and `resolvePackKind` reports that no pack is installed — with every download
  having succeeded. So the bake also copies the pack into
  `$HF_MODELS_DIR/_packs/<pack>/` and `src/local-models.mjs` serves that.

`scripts/verify-models.mjs` runs straight after the bake and resolves every
required file through those same mappings, failing the build on anything the
runtime could not reach. Run it by hand against an existing tree with:

```bash
HF_MODELS_DIR=/opt/models npm run verify-models
```

### How much to bake: `MODEL_BAKE`

Baking everything is not free, and the cost is not disk — it is availability. The
image is pulled on every node allocation, Salad allocates constantly, and at Salad's
own guidance of ~2 minutes per GB a 6.2GB image is a ~12-minute pull before the
container runs a line of code. A node that has not finished pulling is a node that
gets reallocated, so on a busy day the image never lands at all (see "Priority is
what decides whether the image ever finishes downloading").

So the bake is a cache, not a dependency, and `MODEL_BAKE` (`src/model-plan.mjs`)
chooses how much of it to carry:

| Tier | Carries | Weights | Streams |
| --- | --- | --- | --- |
| `core` (default) | Kokoro, Whisper, the 270m GGUF | ~0.4GB | Qwen-Coder, Chatterbox, the pack |
| `all` | every repo in the table | ~2.5GB | nothing |
| `none` | nothing | 0GB | everything |

`core` is chosen so that a node pays for what nearly every job opens and nothing
else. The heavy two are ~2GB between them and each serves one feature:
Qwen-Coder (1GB) AI SVG, Chatterbox (~1GB) voice
cloning. A node that never runs those jobs used to download all of it anyway.

Streaming is not a downgrade in reachability, only in latency: `hf-cache.mjs` and
`local-models.mjs` both fall through `model-mirror.mjs` — the bucket, then the app's
`/api/model-proxy` — and write what they fetch to local disk, so the first job on a
node that needs Chatterbox pays one download and every later job on that node does not.

Two consequences worth keeping straight:

- **The mirror workflow always fetches `all`.** The bucket's job is to carry what the
  image omits, so `mirror-models.yml` pins `MODEL_BAKE: all` regardless of what the
  image ships. Leaning out the mirror would leave the streamed weights with no source
  but huggingface.co, which is the `403` all of this exists to route around.
- **The build proves the stream.** `verify-models.mjs` holds a streamed weight to the
  same standard as a baked one, against the bucket rather than the disk, by asking for
  its first byte. "The runtime will fetch it" is a claim about a bucket, and this is
  the one moment when checking it costs a range request instead of a customer's job.
  The build workflow passes `HF_MIRROR_BASE` for exactly this; without it those files
  are reported as *unproven* rather than OK.

`PREWARM_BROWSER_AI=1` still adds the ~1GB talking-portrait pack, and deliberately
overrides the tier — a flag that asks for something has to get it, or it is back to
being the dead code that left `editor_generate_portrait` reporting "no pack
installed" for months.

### Mirroring the weights

Anything not baked has to come from somewhere the datacenter IP can reach.
`src/model-mirror.mjs` is that single fallback, shared by both interceptors, and it
expects the Hugging Face layout under one base:

```
{HF_MIRROR_BASE}/<repo>/resolve/<rev>/<path>
```

One layout serves both: `hf-cache.mjs` passes an intercepted pathname straight
through, and `local-models.mjs` translates a flat pack filename to its repo path
through `_packs/manifest.json`. Whatever comes back is written to local disk, so a
given file is fetched once per node rather than once per request — which matters
because Salad instances live for hours.

Publish a bucket and point the worker at it:

```bash
SUPABASE_URL=https://<ref>.supabase.co \
SUPABASE_SERVICE_ROLE_KEY=… \
HF_MODELS_DIR=/opt/models \
  node scripts/mirror-models.mjs          # --dry-run to preview, --force to re-send
```

It creates the public bucket if needed, skips objects already present at the right
size, and prints the `HF_MIRROR_BASE` to set on the container group. It walks the
Hugging Face tree only — `_packs/` is skipped because every byte in there is a hard
link to a file the same walk already uploads, and the manifest maps the flat names
back onto them.

Two bases are tried in order — the bucket, then the app's own `/api/model-proxy`,
which streams from Hugging Face over the app server's IP. Setting `HF_MIRROR_BASE` therefore
*adds* a faster, cheaper source rather than replacing the working one, so an empty or
half-filled bucket degrades to the proxy instead of to `huggingface.co`, which is the
IP block being routed around. It is worth being clear that the proxy alone is enough
to make every feature work, flat packs included, because the manifest turns their
filenames back into Hugging Face paths; the bucket exists because proxied bytes are
billed as app bandwidth and bounded by the function timeout, which is tight for a 1GB
GGUF.

A malformed `HF_MIRROR_BASE` is rejected by `assertConfig` at startup rather than on
first use — pointing it at a single object instead of the bucket prefix is an easy
mistake, the worker appends `/<repo>/resolve/<rev>/<path>` to whatever it is given,
and a mirror miss falls through silently by design. Shape only, so an unreachable
bucket still boots.

Two things to know about Supabase specifically: the project's global upload limit
defaults to 50MB and these files run to ~1GB, so raise it or `ensureBucket` fails
with a size error; and objects are uploaded `immutable`, so `--force` over an
existing key can serve stale bytes from the CDN for a short window.

### The bucket also serves ordinary browsers

The mirror is not only for this worker. The talking portrait loads its weights in
the user's own browser from `/models/browser-talking-portrait`, and the app vendors no
weights there, only a README and a manifest. So the feature had no source at
all outside this worker and quietly fell back to a mouth-kit
preview for every real user.

`modelBaseCandidates` in `packages/openreel-ui/services/browser-ai/model-bases.ts`
now tries same-origin first and then the bucket, deriving the bucket URL from
`PUBLIC_SUPABASE_URL` so no new variable is needed. That is why
`mirror-models.mjs` uploads `_packs/` even though every byte in it is a hard link to a
file already uploaded in the Hugging Face layout: the worker can translate a flat name
back to a repo path through the manifest, and a browser cannot. It costs duplicate
storage, which is cents, and no extra egress.

Two consequences worth knowing. `resolveModelBase` caches only successes, so a pack
mirrored after a page loaded is still picked up on the next attempt. And an explicit
`PUBLIC_TALKING_PORTRAIT_MODEL_BASE` suppresses
both candidates rather than joining them — it is the private-CDN escape hatch, and
falling back off a misconfigured one would hide the mistake.

`MIRROR_EXTRAS=1`, which only the mirror workflow sets, fetches weights that are
deliberately never baked — currently the Chatterbox `q4` WASM language model pruned
from the image. Pruning a variant only holds up if the fallback path has somewhere to
go, and for a file in neither the image nor the bucket that somewhere is
`huggingface.co`.

## Prewarm the model cache

Bake a warm Chrome profile so cold contexts don't re-download weights:

```bash
WORKER_APP_BASE_URL=https://your-app WORKER_TOKEN_SECRET=… \
PREWARM_USER_ID=<internal-user-id> CHROME_TEMPLATE_PROFILE=/data/chrome-template \
node scripts/prewarm.mjs
```

Then either commit `/data/chrome-template` into the image (add a `COPY` in the
Dockerfile) or mount it from a Salad volume. `ContextPool` copies it per user.

Prewarm also warms the generative category (`talkingPortrait`)
through the same path `ai_load_model` uses, and prints `ready` or the missing
files — so a deployment that would quietly serve the fallback render
says so here rather than in a customer's clip. `PREWARM_GENERATIVE=0` skips that
part when you only want the small models warm.

## Phase 5 — Soak test, then enable

```bash
WORKER_ENDPOINT=https://<gateway-host> WORKER_REST_KEY=<key> \
SOAK_USER_ID=<internal-user-id> [SOAK_PIPELINE_ID=<pipeline-id> SOAK_RENDER=1] \
SOAK_ITERATIONS=20 SOAK_CONCURRENCY=2 \
node scripts/soak-test.mjs
```

When latency/error rates look good, flip the app flag `SALAD_FALLBACK_ENABLED=1`
so no-tab MCP jobs transparently route to the container.

## Endpoints

| Method | Path | Auth | Body |
|--------|------|------|------|
| GET | `/healthz` | — | — |
| GET | `/readyz` | — | — |
| POST | `/control/ensure-worker` | `SALAD_CONTROL_TOKEN` | `{ userId, authorizeUrl?, pipelineId? }` |
| POST | `/control/wake` | `SALAD_CONTROL_TOKEN` | — → `{ received: true, instanceId }`; the box asks for work at once |
| POST | `/control/recycle` | `SALAD_CONTROL_TOKEN` | `{ force?: true }` drops leftover Chrome including sticky `activeJobs`; 409 if livestream live or `gpuMode=llm`; no-op if `gpuMode=comfy` |
| POST | `/control/selftest` | `SALAD_CONTROL_TOKEN` | `{ kind: txt2img\|i2v\|t2v }` locked Comfy smoke; 409 if live compositor or bundle not enabled |
| POST | `/control/llm` | `SALAD_CONTROL_TOKEN` | `{ enabled: boolean }` pin Qwen / llama-server |
| POST | `/control/llm/complete` | `SALAD_CONTROL_TOKEN` | smoke prompt → `prompt_tok/s` / `predicted_tok/s` |
| POST | `/control/reload-pages` | `SALAD_CONTROL_TOKEN` | `page.reload()` on `/worker` contexts; 409 if livestream live or `gpuMode=llm` |
| POST | `/control/stream/rtmp` | `SALAD_CONTROL_TOKEN` | `{ url, key }` outbound dest (YouTube/Twitch ingest). Persists `/data/stream/rtmp.json`. Restarts outbound if already live |
| POST | `/control/gpu-selftest` | `SALAD_CONTROL_TOKEN` | `{ requireHardware? }` → `503` when a check fails |
| GET | `/control/gpu-diag` | `SALAD_CONTROL_TOKEN` | — → host-level GPU facts + a verdict |

The drain loop additionally calls one **app-side** endpoint (not on the
container): `GET {WORKER_APP_BASE_URL}/api/worker/pending` (Bearer
`SALAD_CONTROL_TOKEN`) → `{ users: [{ userId, pipelineId, pendingCount }] }`.
| POST | `/v1/tts` | REST key | `{ userId?, text, voiceId?, speed?, referenceAudioUrl?, exaggeration? }` → `{ audioBase64, mime, duration }` (`voiceId` may be a Kokoro id or `clone:{uuid}` with `referenceAudioUrl`) |
| POST | `/v1/stt` | REST key | `{ userId?, url? \| audioBase64?, mime? }` → `{ words }` |
| POST | `/v1/llm` | REST key | `{ userId?, prompt, task?, systemPrompt?, maxTokens?, temperature?, json? }` → `{ text }` |
| POST | `/v1/svg` | REST key | `{ userId?, svg: { concept, settings, theme } }` → `{ svg }` |
| POST | `/v1/render` | REST key | `{ userId?, templateId, pipelineId? }` (→ `template_render_video`) |
| POST | `/v1/tool/:name` | REST key | `{ userId?, pipelineId?, args }` (any registered relay tool) |

## Notes & limitations

- **One user per context**: contexts are isolated per user (own cookie + storage).
  The pool is capped by the box's RAM (about 3 GB per user after 6 GB reserved)
  and by one user when Comfy is on. Leave
  `WORKER_MAX_CONTEXTS` unset; setting it pins that container for its whole
  life. A single GPU still renders one heavy video at a time, so a full box
  queues the next user behind an in-flight render.
- **No mid-render eviction**: the pool checks in-page relay activity
  (`window.__workerActiveJobs`) before idle-sweeping or LRU-evicting, so a
  long render is never killed to make room; `ensure()` returns 503 instead when
  all contexts are busy.
- **Drain fairness**: the loop skips users with any live session (real tab or an
  already-running worker) and only claims jobs past a grace window, so user
  hardware always gets first crack.
- **Planner tools** (`generate_run`, `generate_videos_from_csv`,
  `generate_videos_from_clips`) require a `pipelineId` so the planner mounts.
  `generate_videos_from_clips` also expects liked-clip context to already exist.
- **Security**: `/worker/authorize` only sets the cookie for a valid worker
  token; never expose `WORKER_TOKEN_SECRET` / `SALAD_CONTROL_TOKEN` to browsers.
