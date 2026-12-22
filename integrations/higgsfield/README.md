# Higgsfield

A third-party AI account a person connects with their own key.
Signed-in users on any plan type their Higgsfield API key in Settings → Keys; the app then makes
images and videos in **their** Higgsfield account, paid from **their** Higgsfield balance, and saves
each finished file to their library. A generation on a person's own key costs no credits here.

**Nothing to set up on the install.** There are no env vars, routes or tables of this
integration's own: the key store, the job row, the webhook route and the import belong to core
(`lib/credentials/provider-credentials.ts`, `lib/generators/`). `AI_PROVIDERS` (comma-separated ids) can leave
`higgsfield` out.

Nothing in this folder has been run against a live key. Every request and answer shape was read
from Higgsfield's documentation on 2026-12-01; "Not confirmed" below lists what a first real key
should be used to check.

## What a person needs

- **A Higgsfield API account**, made in the Console (<https://console.higgsfield.ai>), and an API
  key from it. A key is two values, a **key ID** and a **key secret**; both are typed in Settings.
  (The pair pasted whole as `id:secret` into either box also works.)
- **A topped-up prepaid balance in USD.** The API is paid per generation from that balance. A
  subscription to the Higgsfield app does not cover it: "A consumer, Team, or Scale subscription
  does not include API access" (API Terms 1.2). With too little balance a generation is refused
  and the app says so.
- Some features (Soul ID, face and avatar work) are "Protected Features" that Higgsfield may ask
  the account to verify for (API Terms 2.2).

## What works

| | |
|---|---|
| Checking a key | yes: the usage call (`GET /models/usage`), and when that is refused for a reason other than the key, the smallest documented signed read (`GET /v1/text2image/soul-styles/v2`). There is no name or balance call; see "What the account spent" |
| Images | Soul V2, Soul Cinema, Soul, Seedream 5.0 Pro (and edit), Kling Image 4.0 (edit, and both as a series), Qwen Image 3 (and edit), Grok Image 2.0, Ideogram 4.0, Recraft V4.1 / Pro / Utility / Utility Pro, Z-Image Turbo, Marketing Studio Image (plain, Flare, Sunburst), Ads Studio, AI Influencer |
| Videos | Kling 4.0 / 4.0 Flash / 3.0 Pro, Standard, Turbo, 4K / 2.6 Pro / 2.5 Turbo Pro and Standard, Kling O3 and Omni, Kling Motion Control 3.0 and 2.6, Seedance 2.5 / 2.0, Wan 3.0 Prime / 3.0 / 2.7 / 2.6, MiniMax H3, H3 Highspeed, H3 Lite and Hailuo 2.3, PixVerse V6, LTX-2.5 Fast / Pro, HappyHorse 1.1 and 1.0, Grok Imagine Video 1.5, Genjutsu Restyle, Motion Transfer, Object Swap and Light, Cinema Studio 4.0 |
| References, edits, extensions | reference images, videos and audio (`image_urls`, `video_urls`, `audio_urls`), a video to edit or extend (Kling 4.0, O3, Omni, Seedance 2.5), a character picture moved by a video (Motion Control) |
| A person's own library file as an input | yes, when the file is one Higgsfield could not download: it is uploaded to Higgsfield first. See "Inputs" |
| Start and end frames | yes, as "Start image" and "End image"; the adapter sends each model's own field names (`image_url` + `last_image_url`, `image_url` + `end_image_url`, or `first_frame_url` + `last_frame_url`) |
| A price before submitting | yes: Higgsfield's estimate call (`POST /estimate/{model id}`), with the person's own key, so their own discounts apply |
| Browsing the account | Soul IDs (the person's trained characters) and four built-in lists that are inputs to a generation: Soul styles (V1 and V2), Genjutsu Restyle styles, Marketing Studio presets, AI Influencer looks |
| Cancelling | only while the request is still queued at Higgsfield; once work starts it runs on |

## Inputs

An input (a start frame, a reference image, a source video, an audio file) reaches Higgsfield as
an https address it downloads. Which address is sent depends on where the file is kept:

| Where the file is | What is sent |
|---|---|
| HighLevel storage, the public `post-media` bucket (Included storage), any other plain public link | the address as it is. Nothing is read or uploaded |
| This app's private bucket, or one of its signed addresses, under the starter's own folder (`<user id>/…`) | **uploaded.** Core makes a fresh two-minute signed address with the server's own storage access and reads the bytes, so a link that expired while the form was open still works |
| An address that expires: a presigned S3, Google Cloud, Azure or CloudFront address, another account's signed address | **uploaded**, after a read through the same public-only request every copy of a stranger's address uses (`readUrlBytes`). It works only while the address itself still does |
| `local://`, `blob:`, `data:`, plain `http:` | refused with a sentence: the file is in a browser tab or behind a connection the server does not hold. It has to be added to the library first |

The upload is Higgsfield's documented one: `POST /files/generate-upload-url` with the person's
key and `{"content_type": …}`, then a `PUT` of the bytes to the answered `upload_url` with the
answered `upload_headers` and **no** Higgsfield credential, and the answered `public_url` goes in
the request (`uploads.ts`). What decides whether to upload is core's `readInput`
(`lib/generators/input-file.ts`), handed to the adapter on `ProviderSubmitContext`; the adapter
never sees storage. No key is ever put in an address.

Limits a person may meet:

- **File types.** The upload takes JPEG, PNG, WebP and GIF pictures, WAV sound and MP4 video,
  nothing else. A MOV, an MP3 or a HEIC that needs uploading is refused with a sentence before
  any call. (The same file behind a public link is passed on as it is, and the model decides.)
- **Size and time.** One input is at most 100 MB here, and all of a request's reads and uploads
  share 25 seconds, because the route that starts a job runs for at most 60
  (`app/api/providers/[provider]/generate/route.ts`, `maxDuration = 60`). A large video on a slow
  link fails with "took too long"; a public link has no such limit. Higgsfield documents no size
  limit of its own.
- **Uploaded files stay at Higgsfield for up to seven days** (they "are stored independently of
  a single request and are deleted within seven days") and no call lists or deletes one. The
  upload address itself "expires after one hour"; it is used within seconds.

## What the account spent

Higgsfield has no call for a balance or an account name. It has `GET /models/usage`: "the
completed generations of the account the API key belongs to and their estimated cost in USD".
When a key is checked, the adapter asks for the last 30 whole days in day buckets and sums every
`cost`, and `verify` answers `spent: { amount, unit: "USD", days: 30 }`.

**Today a person sees nothing of it.** `ProviderAccount.spent` is new, and two places in core
still drop it: `cleanAccount` in `lib/credentials/provider-credentials.ts` keeps only `accountId`, `label` and
`balance`, and the connect card (`AiAccountsPanel.tsx`) draws only a label and a balance. Once
both pass it on, the card can say "Spent in the last 30 days: $16.18 (Higgsfield's estimate)".
It must not be worded as a balance or a bill: "Usage analytics is not a billing record. Data can
lag behind real time and may not include every request".

The usage page sits under "Enterprise" and does not say whether every account may call it, so a
refusal that is not about the key is not an error: the key is then proved with the style list and
no spend is shown.

## What the API cannot do

- **It cannot list past generations.** Only a request whose id is already known can be read, so
  the app shows what was made through the app and nothing made on higgsfield.ai or elsewhere.
- **It cannot list uploaded files**, Kling elements, folders or the higgsfield.ai app's library.
  Nothing in a Higgsfield account is importable; `resolveImport` answers `unsupported`.
- It has no call for the balance, and none that lists models: the model table in `catalog.ts` is
  fixed and kept by hand (one row per endpoint; see the note at its top).
- Soul IDs can be listed and used, not trained, renamed or deleted from here (see "Found in the
  API and left out").

## The model table, checked 2026-12-01

All 104 rows of `catalog.ts` were compared field by field (endpoint path, required fields, enum
values, defaults, ranges) with two published sources on 2026-12-01: the Console's page for each
endpoint (`https://dash.higgsfield.ai/models/{model id}/llms.txt`, 110 pages fetched) and the
schemas in the docs site's full text (`https://docs.higgsfield.ai/llms-full.txt`, 84 endpoints).
The 56 rows that were there before all matched; 48 rows were added from the same pages. A
**price** is recorded on a row where its Console page publishes one ("Standard self-serve rates"),
and is shown under the model's name as "Higgsfield's list price"; the estimate call, asked with
the person's own key, is still what they are charged.

Changed in that check: Soul (v1) gained `style_strength` (0 to 1, in both sources).

Rows **not confirmed on both sources**:

- **No Console page (404), docs site only:** `higgsfield-ai/soul/cinema`,
  `minimax/h3/text-to-video`, `minimax/h3/image-to-video`, `minimax/h3/reference-to-video`.
  These may have been withdrawn from the Console; a 404 from one of them means remove the row.
- **Console page only, not in the docs site's text:** Seedream 5.0 Pro (both), Kling Image 4.0
  (all four), AI Influencer, Kling 4.0 and 4.0 Flash (all seven), MiniMax H3 Highspeed and H3 Lite
  (all six), Genjutsu Light Motion Transfer.
- **Where the two sources disagree**, the row sends a value both accept, or leaves the field out:
  Soul V2's defaults (docs `1:1` and enhance off, Console `4:3` and enhance on: the form always
  sends its own choice); Soul (v1) `custom_reference_id`, `custom_reference_strength` and
  `image_reference_url` are in the docs schema and not the Console's (kept); Z-Image's prompt
  limit is 800 in the docs and 2,500 on the Console (800 is enforced); Wan 3.0 reference-to-video
  `prompt_extend` is on the Console only (left out); Ads Studio's `3:1` and `1:3` are in the docs
  only (left out).
- **Limits a page states in words and its schema does not**, enforced here from the words:
  HappyHorse reference images 1 to 9; Wan 2.7 references five in all (each list is capped at five,
  the sum is not checked); "at least one reference" on Seedance, Wan 2.7 and MiniMax H3 reference
  endpoints. Kling O3 and Omni image-reference state no limit on `image_urls`: the form offers four.
- **Stricter here than the schema:** a prompt is required on Kling 3.0, O3 and the image-reference
  rows where the schema leaves it optional (the pages say "Always include a non-empty top-level
  prompt"); a start frame is required on rows named "image to video".
- **Fields left out because the form cannot express them:** Kling `elements`, `multi_prompt`,
  `multi_shots` and `shot_type`; Recraft `colors` and `background_color`; Wan 3.0
  reference-to-video `file_url` and `link_url`; Seedance 2.5 `draft`; Marketing Studio
  `moderation`; MiniMax H3 Highspeed and Lite `aigc_watermark`.
- **Not added:** `sand/magi-2/image-to-video` (its page lists it as contact-sales), and the
  legacy `higgsfiled/…` spellings of the Genjutsu endpoints.
- A price is a copy of a page on one day and is not re-read. 63 rows carry one; the rest have
  "Public pricing information is not available" on their page.

## Found in the API and left out

- **Training a Soul ID.** Documented: `POST /v1/custom-references` with `name` (at most 100
  characters), `model_version` (`v1`, `v2` or `cinema`; default `v1`) and `input_images` (1 to 100
  entries of `{"type": "image_url", "image_url": …}`), then `GET /v1/custom-references/{id}` until
  `status` is `completed` or `failed` (`not_ready`, `queued`, `in_progress` on the way); a second
  training at once answers 429. **Its price is not published**, there is no estimate call for it,
  and it is not a generation: it answers no `request_id` and no file. The contract's
  `ExternalStatus` `completed` must carry `outputs` that core copies into the library, so it was
  not built. The smallest contract change that would carry it: let a model declare
  `output: "account_item"`, and let `completed` carry `created: { kind, id, name }[]` with empty
  `outputs`, which core settles without copying anything and shows as "now in your Soul IDs";
  the adapter would use the reference id as the request id and choose the poll path by
  `hint.model`. No webhook and no cancel exist for it. Until the price is known a person should
  also not be offered it without a warning.
- **Deleting a finished request's files** (`DELETE /requests/{request_id}`, "delete any finished
  request immediately"). Documented and simple; `GeneratorProvider` has no method for it and core
  has no moment that would call one.
- **A shorter retention per request** (`Hf-Expires-After` header). Not sent: core copies a result
  within minutes, and a shorter life only risks losing a file a slow copy had not fetched.
- **Speak, lipsync and other audio outputs.** The current documentation and Console list no model
  whose output is audio and no speak or lipsync endpoint; audio is only an input (a reference, or
  a track a Wan video follows).
- **The usage call's breakdowns** (per model, per key, other time ranges). Only the 30-day total
  is read.

## Things a person should know

- **Results are kept 7 days** at Higgsfield ("Retention counts from the moment the request
  finishes"), after which "output URLs stop working". The app copies a result into the person's library as soon as it finishes; a job
  the app could not settle within that time has lost its file.
- **Higgsfield may train on what is sent through the API unless the person opts out.** API Terms
  7.2: "Company may use such content to train, develop, and improve its AI models and related
  technology unless you opt out. You may opt out at any time by turning off the training setting
  in your Workspace settings in the developer dashboard." The setting is Console → Settings →
  "Exclude data from training", and it is off by default. This covers prompts, start frames and
  reference images, faces included. Content sent to a partner model (Kling, Seedance, Wan…) "will
  be transferred to that third party" (API Terms 5.2).
- **What Higgsfield makes is kept out of training here.** Terms of Use 5.2(iv) bars using "the
  Service, any Outputs, or any data derived therefrom to train, fine-tune, distill, or otherwise
  transfer knowledge to any machine-learning model, neural network, or artificial intelligence
  system, whether or not such system competes with the Service". The manifest's `outputPolicy`
  marks every result training-excluded and AI-generated.
- **Refused and failed generations are not charged**: "Requests ending as `failed` or `nsfw` are
  not charged", and a request cancelled while queued is refunded.
- **Real people.** For an identifiable person's face, voice or likeness, API Terms 6.2 says of the
  account holder: "you represent and warrant that you have obtained, and will maintain records
  of, that person's documented consent".
- Limits (how many generations run or wait at once) belong to the person's Higgsfield account and
  are shown only in their Console. One person's load does not affect another's.

## Webhooks

Higgsfield takes a callback address per request (`?hf_webhook=`), and the adapter passes core's
address for the job, which carries its own unguessable token. Higgsfield signs deliveries with
**one secret per Higgsfield account**, and leaves them unsigned until that account's owner has
revealed the secret in their Console. With each person on their own account, this install has no
secret to check a signature with, so **a delivery is treated only as a wake-up**: core finds the
job by the token, asks Higgsfield for the request's status with the person's own key, and trusts
only that answer. Nothing in a delivery's body is used. Higgsfield sends no delivery for a
cancelled request, and refuses a submit whose callback is not https on a public host, so on a
local address the callback is left off and the job is found by the recovery poll.

## Terms an operator should know

**No written permission from Higgsfield exists for this integration.** It rests on a reading of
the public terms, quoted here from the pages as read on 2026-12-01
(<https://higgsfield.ai/terms-of-use-agreement>, "Last updated: October 23, 2026";
<https://open.higgsfield.ai/terms-of-service>, "Last updated: September 2, 2026"). This is not
legal advice. For certainty, ask Higgsfield (support@higgsfield.ai).

- **Keys are for their owner's use.** Terms of Use 11.3: "API Keys are confidential credentials
  issued for your use only. You shall not share, sell, transfer, publish, embed in client-side or
  publicly accessible code, or otherwise expose API Keys to unauthorized parties. You shall store
  API Keys using industry-standard encryption and access controls. You are responsible for all
  activity that occurs using your API Keys, whether or not authorized by you."
- **A third-party tool is allowed only by analogy.** No sentence permits pasting a key into
  another company's product, and none forbids it. The nearest is Terms of Use 11.12: "If you use
  Developer Access to connect the Service to any third-party artificial intelligence agent,
  automation platform, or orchestration tool (including via MCP), you are solely responsible for:
  (i) all actions taken by such agent or tool using your credentials, including any Inputs
  submitted and Outputs generated; (ii) ensuring that such agent or tool operates within the
  restrictions of this Agreement, including Section 5; and (iii) any harm, liability, or costs
  arising from the agent's or tool's use of the Service." A video editor is not literally one of
  the tools it names.
- **No exposing the API to end users, no reselling.** API Terms 4.1: "You shall not expose any of
  the API Service (including API endpoints or API Keys) directly to any End User. End Users may
  interact with the API Service only through a Developer Application that adds material
  functionality beyond merely providing access to the API Service." API Terms 4.2: "You shall not
  resell, lease, rent, sublicense, distribute, or otherwise make the API Service available on a
  standalone basis or as a substantially similar or competing API, model-access, or generation
  service, and shall not use the API Service on a timesharing or service-bureau basis or to
  operate an outsourcing or reselling business, in each case except with Company's prior written
  consent." API Terms 4.4, which would apply if an install served its users with **its own** key:
  "You shall enter into legally enforceable agreements with each of your End Users … that contain
  terms at least as protective of Company, the API Service, and the Models as these API Terms and
  the Terms of Use".
- **Competing products.** Terms of Use 5.1(iii) bars using the Service or Outputs "to develop,
  modify, fine‑tune, distill, or improve any products or services that compete with the Service,
  including any artificial intelligence or machine‑learning algorithms or models of any kind".
- **AI disclosure and provenance marks.** API Terms 12.3: "Where required by applicable law, you
  shall disclose, and shall require your End Users to disclose, that Output is artificially
  generated or manipulated. You shall not remove, alter, or obscure any watermark, content
  credential, metadata, or other provenance signal Company applies to Output". An export re-encodes
  a clip, which drops embedded metadata; whether that counts is not addressed in the terms.

How this integration is built around those clauses: a key is stored encrypted on the server, is
used only for jobs its own account starts, is never pooled or carried to another account, and is
never sent to a browser tab, a worker box or a log. The person pays Higgsfield directly, so
nothing is resold. Do not change it to run several people's jobs on one key: that is the
"service bureau" of API Terms 4.2 and brings in 4.4.

## Not confirmed

None of this could be checked without a key:

1. **Whether a result's address needs the key to download.** The documentation's samples are
   plain CDN links, while API Terms 7.4 calls media URLs "access-controlled and private by
   default". The adapter assumes a plain download works, and adds the `Authorization` header only
   for a file that sits on `api.higgsfield.ai` itself (`downloadHeaders` in `client.ts`). The key
   is never sent to any other host and never put in an address.
2. The fields of a Soul ID in the list beyond `id`, `name` and `status` (a thumbnail and a model
   version are read when present), the list's largest page size (20 is asked, the documented
   default), and whether Soul IDs trained in the higgsfield.ai app appear for an API key.
3. The item shape of a validation error list (`detail` as an array).
4. Whether an estimate is always free to ask for (nothing suggests a charge).
5. Each model row was copied from that model's published schema on one day (2026-12-01).
   Higgsfield changes models without a version in the path; a row that starts answering 422 needs
   re-reading at `https://dash.higgsfield.ai/models/{model id}/llms.txt`. "The model table,
   checked 2026-12-01" lists the rows only one source confirms.
6. **The upload.** The answer's shape (`upload_url`, `upload_headers`, `public_url`,
   `content_type`) and the accepted types are from the documentation; no file has been uploaded.
   Not known: whether `public_url` is readable by partner models at once, any size limit, and
   whether the storage host ever redirects (a redirect is refused here).
7. **The usage call.** Whether a self-serve account may call it, whether `cost` is always a
   decimal string in USD, and whether 30 day-buckets always fit one page (100 are asked for; a
   second page is not read, so a longer answer would under-count).
8. **Which storage addresses Higgsfield can fetch** was reasoned from what the addresses are
   (public and lasting, or not), not observed: no input has been fetched by Higgsfield from this
   app's storage.

## Sources

Read on 2026-12-01:

- <https://docs.higgsfield.ai/llms-full.txt> (the docs site in one file; every page below is in it)
- <https://docs.higgsfield.ai/docs/concepts/file-uploads> (the upload and its types)
- <https://docs.higgsfield.ai/docs/enterprise/usage-and-billing> (`GET /models/usage`)
- <https://docs.higgsfield.ai/docs/models/soul-id/create-character> (training a Soul ID)
- <https://docs.higgsfield.ai/docs/enterprise/data-retention> (`DELETE /requests/{request_id}`, `Hf-Expires-After`, seven-day deletion of uploads)
- <https://docs.higgsfield.ai/docs/authentication>
- `https://dash.higgsfield.ai/models/{model id}/llms.txt` (one page per endpoint: schema, notes, price)
- <https://dash.higgsfield.ai/api/v2/catalog-models/> (the Console's list of models)

## Files

- `manifest.ts`: what a person types, what can be browsed, the output policy.
- `index.ts`: the adapter (`generator`).
- `client.ts`: the fetch wrapper and the one mapping from Higgsfield's errors to `ProviderError`
  (401 and an expired or disabled key → `bad_key`; 403 on a submit → `no_credit`; 429 →
  `rate_limited`; 423, 5xx and timeouts → `unavailable`; 400 and 422 → `invalid_request`).
- `catalog.ts`: the model table. Adding a model is one row.
- `uploads.ts`: sending Higgsfield a file it could not fetch itself, before a submit.
- `requests.ts`: pure mapping: a row as a form, a form as the endpoint's body (strict: a setting
  the row does not list is refused), statuses and the estimate.
- `browse.ts`: the lists.
- Tests: `test/higgsfield-provider.test.ts` and `test/higgsfield-uploads.test.ts`, with recorded
  answers; no test calls Higgsfield. Core's half of an upload is `lib/generators/input-file.ts`.
