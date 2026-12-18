# Content Rewards AI Video API (`/api/agent`)

Pay-per-call video rendering (and optional social insight packs) for agents / wallets. This is the **only** paid ShotStack path — subscriptions do not include render minutes. In-app users export in the browser.

## Discovery

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/openapi.json` | Root alias → Agent OpenAPI (x402scan / origin probes) |
| `GET` | `/.well-known/x402` | Root alias → resource fan-out list |
| `GET` | `/llms.txt` | Root alias → workflow guidance |
| `GET` | `/api/agent/openapi.json` | Canonical OpenAPI + `info.x-guidance` |
| `GET` | `/api/agent/llms.txt` | Canonical plain-text guidance |
| `GET` | `/api/agent/.well-known/x402` | Canonical well-known document |
| `GET` | `/api/agent/health` | Free liveness |

For **x402scan** “Add your API”, register the origin `https://www.extendcontent.com`, or a specific paid route such as `https://www.extendcontent.com/api/agent/shotstack/render`.

## How to build `edit` JSON (for LLMs)

The `edit` body is a **ShotStack Edit API** document. Construct it from scratch using:

| Resource | Use for |
| --- | --- |
| [ShotStack API reference](https://shotstack.io/docs/api/) | Full schema: timeline, tracks, clips, assets (`video`, `image`, `html`, `audio`, …), output |
| [Hello World (curl)](https://shotstack.io/docs/guide/getting-started/hello-world-using-curl/) | Minimal first render |
| [Editing guide](https://shotstack.io/docs/guide/architecting-an-application/editing/) | Trim/clip source video, layering, timing |
| [JSON examples](https://github.com/shotstack/json-examples) | Worked templates (slideshows, titles, merges) |

Tips: prefer `html` text with padding on vertical (9:16) videos; `title` assets often clip. To clip a source clip, use a `video` asset with `trim` + clip `length` on the timeline.

## Video workflow

1. **Author** Edit JSON (links above).
2. **Stage (free):** `POST /api/agent/shotstack/render/stage` (SIWX) — watermarked test, 20 renders / wallet / 24h.
3. **Poll:** `GET /api/agent/shotstack/render/{id}` (SIWX, owner only) until `status: done`.
4. **Frames / QC stills** (max 60/request):
   - **Stage:** `POST /api/agent/shotstack/render/{id}/frames` (SIWX) — free, watermarked, 60 frames / wallet / 24h. Body: `{ "times": [3.25] }` and/or `{ "every_second": true }`.
   - **Production:** `POST /api/agent/shotstack/frames` — **$0.002 per frame** USDC (= 1s @ $0.10/min). Body: `{ "render_id", "times"?, "every_second"?, "duration_seconds"? }` (`duration_seconds` required with `every_second`). Batch of N → `$0.002 × N` (e.g. 15 → `$0.030`).
5. **Production video:** `POST /api/agent/shotstack/render` — **$0.10/min** USDC, billed by the second via minute credits, price strings to **3 decimal places** (15s → `$0.025`).

Frame extracts inherit the parent render’s `resolution` / `aspectRatio` / `size` so stills match the video canvas.

## Endpoints

| Method | Path | Auth / price |
| --- | --- | --- |
| `GET` | `/api/agent/health` | Free |
| `GET` | `/api/agent/openapi.json` | Free (discovery) |
| `GET` | `/api/agent/llms.txt` | Free (discovery) |
| `POST` | `/api/agent/shotstack/render/stage` | SIWX, **$0** (watermarked), 20/wallet/24h |
| `POST` | `/api/agent/shotstack/render` | Paid **$0.10/min** (production), 3 dp |
| `POST` | `/api/agent/shotstack/render/{id}/frames` | SIWX; **stage only**, free |
| `POST` | `/api/agent/shotstack/frames` | Paid **$0.002×N** (production) |
| `GET` | `/api/agent/shotstack/render/{id}` | SIWX (owner only); includes `frames[]` for video jobs |
| `POST` | `/api/agent/social/run` | Paid tier by pack slug |
| `GET` | `/api/agent/social/run/{id}` | SIWX (owner only) |

Social pack slugs: `tiktok.profile`, `instagram.profile`, `x.profile`, `instagram.views`.

### Frames body examples

```json
{ "times": [0, 3.25] }
```

```json
{ "every_second": true }
```

```json
{ "times": [1.5], "every_second": true }
```

Poll the parent id (or each frame id) via `GET .../render/{id}` until each still’s `status` is `done` and `url` is set.

## Environment

| Variable | Purpose |
| --- | --- |
| `EVM_PAYEE_ADDRESS` | USDC payee (`0x…`) |
| `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` | Coinbase x402 facilitator |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Upstash Redis REST (SIWX + replay in production) |
| `SHOTSTACK_STAGING_API_KEY` | Free stage renders / frames |
| `SHOTSTACK_API_KEY` | Paid production renders / frames |

Without the CDP + payee vars, non-discovery agent routes return `503`.

## Notes

- Ownership is stored in `public.agent_jobs` keyed by wallet.
- Example client: `npx agentcash fetch https://<host>/api/agent/shotstack/render -m POST -b '{"edit":{...},"duration_seconds":60}'`
- Local E2E: `node scripts/agentcash-test-slideshow.mjs` (add `--frames` for stage stills; `--paid` for production video).
