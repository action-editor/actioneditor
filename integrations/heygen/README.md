# HeyGen

A signed-in person types their own HeyGen API key in Settings (AI accounts). The app then shows
what is in that HeyGen account, copies its files into their library, and makes videos and pictures
there on their key. A generation on their key costs them no credits here; HeyGen bills them.

There is no env var and nothing for an installer to set up. Without a key the card shows
"not connected" and nothing else changes. `AI_PROVIDERS` (see `lib/generators/registry.ts`) can
leave HeyGen out of an install.

Built on HeyGen's v3 API only. v1 and v2 were retired on 2026-10-31 and answer `410`.
Docs: https://developers.heygen.com (spec: https://developers.heygen.com/openapi/external-api.json).

## What a person needs

- **An API key**, made at https://platform.heygen.com/api-keys (shown once). It is sent only as
  the `X-Api-Key` header, from the server.
- **Prepaid API credits.** API billing is separate from a HeyGen web plan: a Creator or Team
  subscription does not pay for API calls. A key with no API credit connects and can list
  everything, but every generation answers `402` (shown as "not enough credit"). HeyGen has given
  no free API credits since February 2026.
- A key can be scoped. Listing needs `account:read`, `avatars:read`, `voices:read`,
  `templates:read`, `videos:read`, `assets:read`, `brand:read`, `translations:read`; generating
  needs `videos:write`, and `translations:write` or `images:write` for those models. A read-only
  key, a key without `videos:write`, and a key that expires within 14 days are said on the connect
  card. A call the key's scopes do not allow fails with HeyGen's own message naming the scope; it
  does not mark the key as refused.

## What works

Browse (`provider.browse` in `manifest.ts`):

| List | What it shows | Copy to library | Pick for a generation |
|---|---|---|---|
| Avatars | The person's avatar groups, plus a "HeyGen avatars" folder (the public library). A group opens into its looks; a look's id is the `avatar_id`. | no | yes |
| Voices | The person's voices, plus a "HeyGen voices" folder. Typed text searches HeyGen's public library (HeyGen cannot filter private voices). | no | yes |
| Templates | Templates with variables. | no | each is a model |
| Videos | Every video in the account; typed text filters by title. | yes | no |
| Translations | Translated videos (or the audio track, for audio-only ones). | yes | no |
| Lipsyncs | Lipsync results. | yes | no |
| Files | Assets uploaded to the account. Beta at HeyGen: "may change with a few days' notice". | yes | no |
| Brand kits | Name, logo and colors. The logo is what is copied. | yes | no |

Generate (`models.ts`):

- **Avatar video from a script** and **from your audio** (`POST /v3/videos`, `type: "avatar"`).
  Before sending, the look is read once: an engine the look does not support, a look that is not
  ready, or a script with no voice and no default voice is refused here with a plain sentence,
  before HeyGen charges for a render that would fail.
- **Talking photo** (`type: "image"`): a picture with a face speaks a script or an audio file.
- **Translate a video** (`POST /v3/video-translations`), one language per job.
- **HeyGen Video 1** text to video and picture to video (`POST /v3/models/videos`).
- **HeyGen Image 1** (`POST /v3/models/images`): a person from pictures placed into the scene of
  another picture. It has no text prompt. HeyGen requires a paid key for it.
- **One model per template** (`template:<id>`, the first 20 templates): the template's variables
  are the form. A text variable left as it is sends the template's own text.

Limits checked before anything is sent: script 5,000 characters, prompt 16,000, a template text
10,000, HeyGen Video 1 length 5 to 30 whole seconds (and only 16:9 or 9:16 from text at 1080p and
2k), 1 to 5 pictures, files given as https addresses.

A price is shown only for HeyGen Image 1 ($0.28 a picture, HeyGen's pricing page of 2026-11-09).
The others are charged by the seconds made or the source's length, so no figure is known up front.

Not built:

- **Text to speech.** HeyGen's endpoint answers in the same request and gives no job id to ask
  about later, which the submit-then-poll contract needs.
- **Cancel.** HeyGen has none: "Jobs run to completion once submitted".
- Voice engine settings. HeyGen advises naming the voice engine on every request; the voice list
  does not say which engine a voice uses, so none is sent and HeyGen picks it at render time. Its
  docs say such a video "can fail after it is created".
- Studio (multi-scene) videos, cinematic avatars, Video Agent, lipsync jobs, proofreading,
  creating avatars, looks or voice clones, uploads to HeyGen's asset store, registered webhooks.

## What it leaves in the person's HeyGen account

- Every video, translation and picture made here stays in their HeyGen account. Nothing is
  deleted there.
- **Files passed by address are saved there too.** HeyGen: "Files passed to other endpoints as a
  `url` or base64 are also saved as assets in your workspace, but those calls do not return the
  new `asset_id`." Every picture, sound or clip a person uses as an input is given to HeyGen as an
  https address, so a copy stays in their HeyGen files and this app cannot delete it.
- Under HeyGen's terms, content uploaded on a non-Enterprise account may be used by HeyGen to
  train its own models (section 3 of the terms).
- No webhook endpoint is registered in the account. Each request carries a per-request
  `callback_url` instead (core's `/api/providers/webhook/<token>`). HeyGen does not sign that
  callback and tries it once, so it is only a hint: the job is always read again with the key, and
  the recovery cron finds any job whose callback never came.

## The polling cap an install shares

HeyGen limits status reads to 500 a minute per user **and 600 a minute per IP address**. Every
user's status reads leave from this install's server addresses, so the 600 is shared by all of
them. The callback above keeps reads low; if an install grows past that, the fix is HeyGen's batch
read (`GET /v3/videos/statuses`, 100 ids per call), which this adapter does not use yet. Opening
the generate form reads the template list, up to 20 templates and the translation languages (22
reads at most) against the per-user limit of 300 reads a minute.

A HeyGen account also runs at most 10 jobs at once on Pay-As-You-Go, counting what the person
runs in HeyGen's own app; past that HeyGen answers `429`.

## Terms an operator should read

From HeyGen's Terms of Service, https://www.heygen.com/terms (last updated 2026-10-16, read
2026-12-01). There is no separate API terms page. This is a reading, not legal advice, and **no
written permission from HeyGen exists for this integration.**

- Authorizing third parties (section 2): "If applicable to You, You may authorize your employees,
  affiliates and contractors to use the Services on your behalf, however, you may not authorize
  third parties to use the Services, and in every case, you are responsible for your account's
  compliance with these Terms". The terms never mention API keys, and do not say whether an app
  acting on the person's instruction with their own key is a "third party". The person stays
  responsible for everything done with their key.
- Competing products (section 2): "Use any portion of the Services to build any products or
  services that are competitive to any portion of the Services or to create similar ideas,
  features, or functions of any portion of the Services". HeyGen's own product includes a video
  editor, captions, translation and clipping, which overlap with this app. That is an exposure for
  the operator and for the person whose account is used.
- Interfaces (section 2): "Frame, replicate, or develop an interface to access the Services
  without going directly to the Website (e.g., via an API and/or by white-labeling any portion of
  the Services), unless we explicitly make such functionality available to you". HeyGen publishes
  the API and its docs tell builders to use an API key, but nothing says whose key.
- AI disclosure (section 2): "if you distribute your User Output to others, to the extent required
  by applicable law, you must proactively disclose that such User Output was created using
  artificial intelligence technologies". Output from HeyGen is marked AI-made here
  (`outputPolicy.aiDisclosure`).
- Training: the terms have no clause that permits training a model on HeyGen output, and the
  competing-products clause stands against it. Output is kept out of training
  (`outputPolicy.trainingExcluded`; only a reviewed change to
  `test/provider-descriptors.test.ts` can alter that).
- Free plan output "may not be sold, sublicensed, redistributed, monetized, or used in connection
  with commercial activities" (section 4). The terms do not say which rule covers a person with no
  web plan who bought API credits.
- HeyGen says it adds invisible watermarks and provenance metadata to AI-made content (EU AI Act,
  by 2026-12-02), and its voice terms say "Do not remove or defeat authenticity labels or technical
  safeguards provided by HeyGen". This app re-encodes video on export, which may drop metadata.

## Files

`client.ts` (fetch wrapper and the one error mapping), `account.ts` (verify), `browse.ts` (lists
and fresh downloads), `models.ts` (the forms), `requests.ts` (pure: checks, request bodies, status
mapping, price), `generate.ts` (submit and poll). Tests: `test/heygen-provider.test.ts`, with
recorded answers and no real call.
