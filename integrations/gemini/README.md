# Gemini (Google)

One of the "your own AI key" providers (`lib/llm/own-keys/README.md`). A person adds their own
Gemini API key to their account, and the AI Director, clip ideas, writing or SVG graphics are
answered by Gemini on that key. A key on the account is sealed on the server and never reaches a
tab or a box. A key kept on a device stays in that browser's vault and is used by the tab itself
(see "From a browser" below).

**Nothing to set up for the provider.** There is no app, platform key or webhook: each person
brings their own key (Settings → Keys), on any plan. The install needs only a secret to seal
stored keys with: `CREDENTIALS_KEY` (and `CREDENTIALS_KEY_PREVIOUS` during a rotation). Without it
the key is derived from `GHL_SHARED_SECRET`; with neither, keys cannot be kept and Settings says so.

A person makes a key at <https://aistudio.google.com/apikey>. This is the Gemini API (Google AI
Studio), not Vertex AI.

## Requests

Plain `fetch` against `https://generativelanguage.googleapis.com/v1beta`. The key goes in the
`x-goog-api-key` header, never in the URL, so it is not written to anyone's request log. No SDK.
The shapes are from the Gemini API docs (<https://aistudio.google.com/docs/interactions-overview>
and its "Create interaction" and "List models" references).

**The models a key can use**: `GET /models?pageSize=1000` (then `pageToken`). The list covers every
kind of model, so text chat models are picked by id (`isGeminiChatModel`): the `gemini-` family,
less anything that makes or hears something other than text. Newer families first. A bad key is
answered 400 with reason `API_KEY_INVALID`, not 401, and is read as a refused key. Saving a key
makes this request first, so a refused key is never stored.

**One answer**: `POST /interactions`, with the header `Api-Revision: 2026-05-20`

```json
{
  "model": "<the chosen model id>",
  "input": "<prompt>",
  "system_instruction": "<system prompt, when there is one>",
  "store": false,
  "generation_config": { "max_output_tokens": 9216, "thinking_level": "low" },
  "response_format": { "type": "text", "mime_type": "application/json", "schema": { } }
}
```

- **`store: false`**: Google keeps nothing for later retrieval.
- **`thinking_level: "low"`** keeps thinking brief. Thought tokens count against
  `max_output_tokens`, so 8192 are added to what the caller asked for. A model that refuses the
  setting answers 400; it is then left out, with no added room, and that is remembered for the model.
- **No temperature** is sent: Gemini 3.6 and later ignore it, so a caller's temperature is dropped.
- **`response_format`** carries the caller's JSON Schema when there is one. A refused schema is
  left out and the request sent again.
- The answer is the `text` parts of the `model_output` steps in `steps`, joined.
  `status: "incomplete"` with no text is reported as out of room. Tokens in are
  `usage.total_input_tokens`; tokens out are `usage.total_output_tokens` plus
  `usage.total_thought_tokens`, since thoughts are billed as output.

## From a browser

A key kept on the device is used by the tab, which calls `generativelanguage.googleapis.com`
itself. Google answers a page's preflight to `/v1beta/models` and `/v1beta/interactions` for the
headers `x-goog-api-key` and `content-type`, and refuses it (403) when `Api-Revision` is among
them (checked 2026-12-01). So `geminiProvider.inBrowser` is the same adapter without
`Api-Revision`. The revision that header names has been the API's default since 2026-05-26, and
Google's migration guide says the header is ignored since the older shape was removed, so the
answer has the same shape either way. The server's adapter still sends it.

## Errors

| The provider answers | The person sees | What happens |
|---|---|---|
| 401, 403, or 400 with `API_KEY_INVALID` | "did not accept this key" with the provider's line | the stored key is marked refused and work falls back until it is replaced |
| 429, 402 | the provider's line about the limit | nothing is retried here |
| 400 naming the schema, the temperature or the reasoning setting | nothing | that part is left out and the request sent again |
| other 400 | the provider's line | |
| 5xx, no answer, or no answer in 120 s | "not answering right now" | |

A provider's line is cut to one short line and anything key-shaped in it is removed.

A failed request body is `{ "error": { "code", "message", "status", "details" } }`.

## Files

- `index.ts`: `geminiProvider`, the `OwnKeyProvider` core lists in `lib/llm/own-keys/providers.ts`.
  It is given the key as an argument and uses it for that one request. `geminiProvider` is what
  the server calls; `geminiProvider.inBrowser` is what a tab calls with a device key.
- `manifest.ts`: the inventory.

No routes of its own. The key, the uses and the record of calls are core's
(`lib/llm/own-keys`, routes `app/api/user/ai-keys` and `app/api/llm/own-key/complete`, tables in
supabase/schema.sql).
