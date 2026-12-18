# Choosing a voice (Kokoro + Chatterbox clones)

Narration uses **Kokoro** (built-in free TTS) or **Chatterbox** account-level
voice clones. Both `editor_add_voiceover` and `editor_add_presenter` take a
`voiceId`:

- Kokoro: `am_adam`, `af_heart` (default), etc.
- Clones: `clone:{uuid}` from the user's library (owned or shared)

## 1. List the voices

Call **`ai_list_voices`**. It returns Kokoro voices plus the caller's owned and
shared clones (`engine: "chatterbox"`, optional `shared: true`). Most entries
include a stable **`previewUrl`**.

```json
{
  "voices": [
    { "id": "af_heart", "name": "Heart", "gender": "female", "language": "en-US", "engine": "kokoro", "previewUrl": "https://…/af_heart.wav" },
    { "id": "clone:…", "name": "My brand voice", "language": "en-US", "engine": "chatterbox", "shared": false, "previewUrl": "https://…" }
  ],
  "defaultVoiceId": "af_heart"
}
```

Filter with `language` and/or `gender`. When suggesting voices, **link each name
to its `previewUrl`**.

## 2. Create a clone (optional)

Use **`ai_create_cloned_voice`** (the user's open tab, or the browser video editor) with `name` + `sampleUrls`. A talking scene that speaks with the clone synthesizes it on Clore with the lip-sync. A clone uses about
**10s** of clean speech and **caps at ~15s**. Mint **`account_record_link`** with
`purpose: "voice-clone"` when the user must record: that page locks to the mic
and **refuses a take under 12s**. Do not quote 5–10s. First use may download
~1.5 GB Chatterbox (cached after). Returns `{ voiceId: "clone:…", previewUrl }`.

`ai_list_voices` returns each clone's stored **`exaggeration`** (0–1.5). Pass
the same field on `editor_add_voiceover` / `editor_add_presenter` /
`editor_generate_portrait` / `editor_ai_scene`. Owner: `voice_update` to change
the stored default; `voice_share` to add a collaborator.

Emotion/paralinguistic tags like `[laugh]` are **not** supported on clones.

## 3. Audition

Prefer `previewUrl` from `ai_list_voices`. Fall back to **`ai_preview_voice`**
for a custom line or missing preview (works for Kokoro and `clone:` ids).

## 4. Use the chosen voice

- `editor_add_voiceover` — `{ "script": "…", "voiceId": "am_adam" }` or `"clone:…"`
- `editor_add_presenter` — same `voiceId` field
- Optional `exaggeration` (0–1.5) when `voiceId` is a clone

Long clone narrations are automatically chunked (Chatterbox ~5–10s per call).

## 5. A script in another language

Kokoro voices are one language each (`af_heart` is English, `ef_dora` is Spanish).
When the script is a different language, call **`translate`** with `text` and
`voiceId`. Pass the result as `translation` on `editor_add_voiceover` or
`editor_add_presenter` (and on a storyline line). The script stays the original
wording. The voice reads `translation`, and captions follow those words. Edit
`translation` before you pass it when the wording should change. Omit it and the
tab asks a GPU to translate. A `clone:` voice is not translated.

---

MCP resource: `action-editor://skills/choose-a-voice`
