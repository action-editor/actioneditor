# OpenAI

One of the "your own AI key" providers (`lib/llm/own-keys/README.md`). A person adds their own
OpenAI API key to their account, and the AI Director, clip ideas, writing or SVG graphics are
answered by an OpenAI model on that key. A key on the account is sealed on the server and never
reaches a tab or a box. A key kept on a device stays in that browser's vault and is used by the
tab itself: OpenAI answers a page's requests to `/v1/responses` and `/v1/models` with no extra
header (preflights checked 2026-12-01), so the tab sends the same requests the server does.

**Nothing to set up for the provider.** There is no app, platform key or webhook: each person
brings their own key (Settings → Keys), on any plan. The install needs only a secret to seal
stored keys with: `CREDENTIALS_KEY` (and `CREDENTIALS_KEY_PREVIOUS` during a rotation). Without it
the key is derived from `GHL_SHARED_SECRET`; with neither, keys cannot be kept and Settings says so.

A person makes a key at <https://platform.openai.com/api-keys>. It starts with `sk-`.

## Requests

Plain `fetch` against `https://api.openai.com/v1`, with `Authorization: Bearer <key>`. No SDK.
The shapes are from the OpenAI API reference (<https://developers.openai.com/api/reference>):
"List models" and "Create a model response" (the Responses API), and its structured outputs guide.

**The models a key can use**: `GET /models`. The list has ids and dates but nothing that says what
a model does, so text chat models are picked by id (`isOpenAiChatModel`): the `gpt-`, `o<digit>`
and `chatgpt-` families, less anything that makes or hears something other than text, less the
retired `gpt-3.5` and first `gpt-4`. A dated snapshot is left out when the plain name is listed
too. Newest first. Saving a key makes this request first, so a refused key is never stored.

**One answer**: `POST /responses`

```json
{
  "model": "<the chosen model id>",
  "input": "<prompt>",
  "instructions": "<system prompt, when there is one>",
  "store": false,
  "reasoning": { "effort": "low" },
  "max_output_tokens": 9216,
  "text": { "format": { "type": "json_schema", "name": "answer", "schema": { }, "strict": false } }
}
```

- **`store: false`**: OpenAI keeps nothing for later retrieval.
- **`reasoning.effort: "low"`** is sent first. Reasoning tokens count against `max_output_tokens`,
  so 8192 are added to what the caller asked for. These models refuse `temperature`, so none is sent.
- A model that does not reason answers 400 naming `reasoning`. The request is sent again without
  it, without the added room, and with the caller's `temperature` (0 to 1). That is remembered for
  the model.
- **`text.format`** carries the caller's JSON Schema when there is one. `strict` is true only when
  the schema already has the shape strict mode needs (every object closed, every property
  required); otherwise the schema is guidance the model follows. A refused schema is left out and
  the request sent again.
- The answer is the `output_text` parts of the `message` items in `output`, joined (the raw
  response has no `output_text` field; that is an SDK convenience). A `refusal` part with no text
  is reported as declined, and `status: "incomplete"` with reason `max_output_tokens` as out of
  room. Tokens are `usage.input_tokens` and `usage.output_tokens`.

## Errors

| The provider answers | The person sees | What happens |
|---|---|---|
| 401, 403 | "did not accept this key" with the provider's line | the stored key is marked refused and work falls back until it is replaced |
| 429, 402 | the provider's line about the limit | nothing is retried here |
| 400 naming the schema, the temperature or the reasoning setting | nothing | that part is left out and the request sent again |
| other 400 | the provider's line | |
| 5xx, no answer, or no answer in 120 s | "not answering right now" | |

A provider's line is cut to one short line and anything key-shaped in it is removed.

A failed request body is `{ "error": { "message", "type", "param", "code" } }`; `param` and
`code` help name the refused part.

## Files

- `index.ts`: `openaiProvider`, the `OwnKeyProvider` core lists in `lib/llm/own-keys/providers.ts`.
  It is given the key as an argument and uses it for that one request, on the server or, for a
  key kept on a device, in the tab.
- `manifest.ts`: the inventory.

No routes of its own. The key, the uses and the record of calls are core's
(`lib/llm/own-keys`, routes `app/api/user/ai-keys` and `app/api/llm/own-key/complete`, tables in
supabase/schema.sql).
