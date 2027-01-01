# Claude (Anthropic)

One of the "your own AI key" providers (`lib/llm/own-keys/README.md`). A person adds their own
Anthropic API key to their account, and the AI Director, clip ideas, writing or SVG graphics are
answered by Claude on that key. A key on the account is sealed on the server and never reaches a
tab or a box. A key kept on a device stays in that browser's vault and is used by the tab itself
(see "From a browser" below).

**Nothing to set up for the provider.** There is no app, platform key or webhook: each person
brings their own key (Settings → Keys), on any plan. The install needs only a secret to seal
stored keys with: `CREDENTIALS_KEY` (and `CREDENTIALS_KEY_PREVIOUS` during a rotation). Without it
the key is derived from `GHL_SHARED_SECRET`; with neither, keys cannot be kept and Settings says so.

A person makes a key at <https://platform.claude.com/settings/keys>. It starts with `sk-ant-`.

## Requests

Plain `fetch` against `https://api.anthropic.com`, with the headers `x-api-key`,
`anthropic-version: 2026-10-21` and `content-type: application/json`. No SDK and no beta header.
The shapes are from the Claude API docs (<https://platform.claude.com/docs>): `api/versioning`,
`api/models/list`, `api/messages/create`, `build-with-claude/structured-outputs` and
`build-with-claude/effort`. They were last read against the docs on 2026-12-01.

**The models a key can use**: `GET /v1/models?limit=1000` (then `after_id=<last_id>` while
`has_more`). The list is newest first and holds active and deprecated models; each has `id` and
`display_name`. Saving a key makes this request first, so a refused key is never stored.

**One answer**: `POST /v1/messages`

```json
{
  "model": "<the chosen model id>",
  "max_tokens": 9216,
  "system": "<system prompt, when there is one>",
  "messages": [{ "role": "user", "content": "<prompt>" }],
  "output_config": {
    "effort": "low",
    "format": { "type": "json_schema", "schema": { } }
  }
}
```

- **No `temperature`.** On API version `2026-10-21` a Messages request that sends `temperature`,
  `top_p` or `top_k` is answered 400 on every model, so a caller's temperature is dropped.
- **`output_config.effort: "low"`** keeps thinking brief. Current models think before they answer
  and thinking counts against `max_tokens`, so 8192 tokens are added to what the caller asked for.
  A model with no effort setting answers 400; the field is then left out, no room is added, and
  that is remembered for the model.
- **`output_config.format`** carries the caller's JSON Schema when there is one. Structured outputs
  refuse some keywords, so the schema is adjusted first: numeric, string and array limits and `not`
  are removed, `minItems` above 1 becomes 1, `oneOf` becomes `anyOf`, and every object gets
  `additionalProperties: false`. A schema that is still refused (recursive, `anyOf` beside `type`,
  more than 24 optional properties) is left out and the request sent again: the prompt already
  asks for JSON and callers parse the answer loosely.
- The answer is the `text` blocks of `content`, joined. `stop_reason: "refusal"` is reported as
  declined whatever text came with it. `stop_reason: "max_tokens"` with no text is reported as
  out of room. Tokens are `usage.input_tokens` and `usage.output_tokens`.
- Nothing is streamed: the largest answer asked for is 8192 tokens.

Not used: server-side refusal fallbacks (they would answer with a model the person did not
choose), prompt caching, tools.

## From a browser

A key kept on the device is used by the tab, which calls `api.anthropic.com` itself. Anthropic
accepts a request that carries an `Origin` header only when it also carries
`anthropic-dangerous-direct-browser-access: true` (Claude API docs, `manage-claude/authentication`,
"Requests sent from a browser"; preflights to `/v1/messages` and `/v1/models` checked 2026-12-01).
`anthropicProvider.inBrowser` is the same adapter with that one header added. The server's adapter
never sends it.

An organization with zero data retention, or a workspace with its own encryption keys, takes no
browser requests: Anthropic answers 401 with a message that begins "CORS requests are not allowed
for this Organization". The person is told to save the key to their account instead.

## Errors

| The provider answers | The person sees | What happens |
|---|---|---|
| 401, 403 | "did not accept this key" with the provider's line | the stored key is marked refused and work falls back until it is replaced |
| 429; 402 (no credit left, a bill to pay); 400 beginning "You have reached your specified API usage limits" (the spend limit the key's owner set) | the provider's line about the limit | nothing is retried here |
| 400 naming the schema, the temperature or the reasoning setting | nothing | that part is left out and the request sent again |
| other 400 | the provider's line | |
| 5xx, no answer, or no answer in 120 s | "not answering right now" | |

A provider's line is cut to one short line and anything key-shaped in it is removed.

A failed request body is `{ "type": "error", "error": { "type", "message" } }`.

## Files

- `index.ts`: `anthropicProvider`, the `OwnKeyProvider` core lists in `lib/llm/own-keys/providers.ts`.
  It is given the key as an argument and uses it for that one request. `anthropicProvider` is
  what the server calls; `anthropicProvider.inBrowser` is what a tab calls with a device key.
- `web-research.ts`: `askTheWeb`, one question Claude answers from the web as JSON (`web_fetch` and
  `web_search`, both run by Anthropic). The site's own key uses it (`lib/site-ai`), and a person's own key
  for a plan of theirs (`askWebForUser`). A paused turn is sent back up to twice. A content plan asks for a
  longer answer, gives each request four minutes and opens pages as they are now (`fresh`: without it
  Anthropic may give a copy it kept). `opened` in the answer is what was read, `seen` also what a search gave,
  which can be old, and `said` what can be read here of each: its title and, once opened, its text (a search's own
  text of a page is sealed, a PDF comes as its file). What Claude has read is cached between its steps (`cache_control`), at a tenth of the price or less. `searchOnly` keeps the search to some sites; when Anthropic refuses some of them, the question is asked again without the ones it names. No refusal fallback model: a refusal is a failed lookup.
- `api.ts`: what every request shares.
- `manifest.ts`: the inventory.

No routes of its own. The key, the uses and the record of calls are core's
(`lib/llm/own-keys`, routes `app/api/user/ai-keys` and `app/api/llm/own-key/complete`, tables in
supabase/schema.sql).
