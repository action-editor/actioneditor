# Action Editor Video API (`/api/agent`)

Pay-per-call video rendering for agents / wallets, and translations by the site itself where its owner sells them. This is the **only** paid ShotStack path — subscriptions do not include render minutes. In-app users export in the browser.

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

The documents name the site's address: the one its owner set, or the one they are asked at when none is set. They say what a translation costs now, for a language and, on a site that asks it, once for the order, and leave it out while the site does not sell it or has nothing that works to make it with. A copy of a document may be up to 65 minutes old: the price in the `402` answer is the one that counts.

For **x402scan** “Add your API”, register your site's address (`https://<host>`), or a specific paid route such as `https://<host>/api/agent/shotstack/render`.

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

## Translations

`POST /api/agent/runs/translate`, paid in USDC over x402:

```json
{ "text": "Watch how we fix a leaking tap in ten minutes.", "languages": ["es", "fr"], "source": "en" }
```

- `text`: its characters times the languages it is translated into may be 5,000 at most. So 5,000 characters into one language, or 1,250 into four. One without a word in it, such as an emoji or an address, is answered `400`.
- `languages`: one or more of `en`, `es`, `fr`, `hi`, `it`, `ja`, `pt`, `zh`. Each one is paid for; one that is named twice is paid for once.
- `source` (optional): the language the text is in, one of the same. Left out, it is found; a text of a few words may not be enough to tell, and is answered `400` with the request to name it. When it is one of `languages` too, the text comes back as it is for that one, and that one is not paid for.

The answer has every language, or there is an error and no text:

```json
{ "runId": "0b0f8a5e-…", "results": [{ "language": "es", "text": "Mira cómo…" }, { "language": "fr", "text": "Regardez…" }] }
```

The price for a language is what the site's owner set in `/admin` → Paid workflow runs. The owner may also have set a small amount for the order itself, which is asked once, however many languages it has. The `402` answer asks one amount for everything, and the documents above name both. A request without a body is quoted for one language.

Wait for the answer for up to five minutes. The site's own machine makes the translation while you wait: a few seconds for a short text, up to four minutes for a long one. After a quiet time the machine has to wake up first. When that takes too long you are answered `503`, nothing is charged, and the next order finds it awake.

The payment is checked first, and collected only when the translation is there. If your connection ends before that, the run is let go and nothing is charged. The answer comes once and is not kept: if your connection ends after the payment was collected, it cannot be asked for again.

### What the answers mean

Only a `200` has the translation. A payment pays for one run, so sending the same request with the same payment again never runs or charges anything a second time: it is the way to find out what became of a payment.

| Status | What it means | What to do |
| --- | --- | --- |
| `400` | The body does not fit, or the payment can be read in more than one way: its `payload` has to have exactly one of `authorization`, `permit2Authorization` and `transaction`, with one `from` and one `nonce`. `error` says which. Nothing was charged | Correct it |
| `402`, you sent no payment | The price, in the `PAYMENT-REQUIRED` header | Sign a payment for it |
| `402`, you sent one | The payment was not taken, and nothing was run. `reason` says why, and the header has the price of now | See below |
| `404` | Translations are not sold on this site | |
| `408` | The connection ended before the payment was collected. Nothing was charged | As after `503` |
| `409` | The payment was used for a run on this site already. Nothing was run again | `payment` says what became of it: see below |
| `429` | 5 runs of this wallet are going on, or 5 of its runs in the last 24 hours gave nothing or were not paid for, and it did not pay for more than those. Nothing was charged | `error` says which. Wait until a run has ended, or a day |
| `500`, `error` is `Settlement failed` | The translation was made, but the payment was not confirmed, so you do not get it. The payment may have been made all the same | Send the same request with the same payment again before you sign another one: `409` says what became of it |
| `500`, anything else | The payment could not be checked. Nothing was run or charged | Send the same request with the same payment again in a minute |
| `503` | Nothing was charged. `error` says why: the translation failed or was not finished in time, the machine did not begin in time, this site has nothing that works to make it with, something could not be read, or this site starts no more runs because too many are going on or were not paid for | When `error` says that the text was too long, order a shorter one or fewer languages. Else try again, now when it says so and otherwise later, with the same payment. `409` with `not_collected` says that it takes a new one |
| None, your connection ended | The translation may have been made and paid for | Send the same request with the same payment again. `409` says what became of it. If the first one had not arrived, the run is made now |

A `402` to a request with a payment, by its `reason`:

- `requirements_mismatch`: the price changed since you signed, or the payment was signed for another order. Sign one for the price in the header.
- one that ends in `nonce_already_used`: the payment was made before, but not for a run on this site. Look at the wallet before you sign another one.
- any other, `insufficient_funds` for example: the payment cannot be made as it is.

A `409` has `payment`, and `runId`, the run it was used for:

| `payment` | What became of it | What to do |
| --- | --- | --- |
| `in_progress` | The run is not over. Its answer goes to the request that started it | Wait for that. If its connection ended, ask again later: after half an hour at the latest it is one of the others |
| `collected` | It was collected. The answer was sent once and is not kept | If no answer reached you, ask the site's owner for the money back and name the `runId` |
| `not_collected` | It was not collected, and it will not be | Sign a new payment for another run |
| `unknown` | The payment service did not say whether it was made | Look at the wallet before you sign another one |

The run's id is also in the `X-Request-ID` header of the answer that ended it, `500` and `503` included.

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
| `POST` | `/api/agent/runs/translate` | Paid for each language, at the site's price, and on some sites a little for the order; only where it is sold |
| `POST` | `/api/agent/checkout` | Paid: a plan of the site, `{ "productId", "email" }`. A monthly plan is a prepaid month |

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

- Ownership of a render is stored in `public.agent_jobs` keyed by wallet. A translation is a row of `public.paid_runs`, which `/admin` → Paid workflow runs lists.
- Which runs of the site's own machines and AI are sold here, and how to add one: `docs/developers/selling-runs.md`.
- Example client: `npx agentcash fetch https://<host>/api/agent/shotstack/render -m POST -b '{"edit":{...},"duration_seconds":60}'`
- Local E2E: `node scripts/agentcash-test-slideshow.mjs` (add `--frames` for stage stills; `--paid` for production video).
