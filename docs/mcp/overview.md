# Action Editor MCP — Overview

Use this skill when driving the Action Editor platform via MCP: content pipelines, auto-clipping, review queue, social scheduling, template authoring, and bulk generation.

## What this MCP does

The Action Editor MCP server exposes tools for end-to-end short-form video workflows:

- **Pipelines** — create and configure clip/generation settings
- **Sources** — import media from URLs, folders, or uploads
- **Clips** — transcribe, generate clip ideas, choose/edit bounds
- **Generation** — render Merge Data rows (and liked clips into bound footage slots) in the browser
- **Queue & schedule** — approve, set social copy, schedule, or post now
- **Templates & editor** — author OpenReel templates one operation at a time (saved as ShotStack-shaped edit JSON)
- **Product Lab** — plan a $7–27 digital product, build files, zip a listing kit (`product_lab_*`; no checkout)

Endpoint: `https://www.actioneditor.com/api/mcp`

## Prerequisites

1. **API key** — create one in the app under **Settings → Connect AI apps**. Keys look like `ec_<64 hex chars>` and are shown only once.
2. **Signed-in browser tab** — many tools run in the user's browser (local AI, WebCodecs render, Whisper transcription). Keep an Action Editor tab open and signed in to the same account as the API key.
3. **No experience id** — tools take no `experienceId`. The id came from Whop; no tool reads one, and a value a caller sends is ignored.

## Authentication

**Claude Desktop / Cursor (recommended):**

```
Authorization: Bearer ec_...
```

**ChatGPT:**

```
https://www.actioneditor.com/api/mcp?key=ec_...
```

Use a dedicated key for ChatGPT. Query-param keys can appear in logs or browser history — revoke immediately if leaked.

## Without an account, or without a key

Everything above is the account's MCP: `/api/mcp`, a key, and our servers in between. Four other ways reach the editor directly on the person's own computer. None of them uses a key, and for a guest none of them sends a tool call, a result or a file through our servers. All four are found in the editor under **Settings → Connect AI apps**.

| Way | Who it is for | What the AI app is given |
|---|---|---|
| The editor's page itself (`window.actionEditorTools`) | An AI that works in the same browser: Claude in Chrome | Nothing to install. It runs `await actionEditorTools.help()` in the page; the person presses Allow there |
| The bridge program (`npx -y action-editor-mcp`) | An AI app on the same computer as a browser tab of the editor: Claude Desktop, Claude Code, Cursor | A command. It opens the editor with a one-time code; the person presses Allow |
| The desktop app's own address | An AI app on the same computer as the Action Editor app | `http://127.0.0.1:47632/<key>/mcp`, shown in the app once "Let AI apps on this computer use this editor" is on |
| The desktop app's shared address | An AI on the web (claude.ai, ChatGPT), with the app open | `https://<random>.trycloudflare.com/<key>/mcp`, shown once "Share with an AI on the web" is on |

**What runs.** The editor runs each call as its own AI chat would. A guest gets the tools the editor can run by itself: the project, clips, text, captions, sound, files on This computer (search, `source_transcribe`, clip ideas), previews and exports, and what the browser keeps: pipelines with their settings, brand guide, template groups and Merge Data rows (`pipeline_get_settings`, `pipeline_update_setting`, `pipeline_set_generate_section` and the group tools; sharing, the agent's schedule and copies stay with an account), saved templates (`template_get`, `template_clone`, `template_rename`, `template_delete`), Generate (`generate_run` and its two siblings render in the tab) and the videos it made (`queue_list`, `queue_set_social_meta`, `queue_delete`). `editor_compose_image` and `editor_animate_scene` run only on compute the person connected themselves (their Hugging Face account or GPU machine, or the desktop app's Local AI) and otherwise answer with what to connect. A tool that needs our servers answers that it needs a free account. A signed-in editor runs the call as the account and is offered the tools the page runs itself; tools that run only on our servers still go through `/api/mcp` with a key.

**The editor's page.** For an AI that sees the tab and can run a line of script in it, or click and type. `help()` says what there is, and the page's own list of tools comes with it.

```js
await actionEditorTools.video();
await actionEditorTools.run([
  ["editor_set_text", { clipId: "text-1", color: "#e5484d" }],
  ["editor_edit_clip", { op: "delete", clipId: "clip-3" }],
]);
```

Before the first step, or before it moves the preview, the editor asks the person in the tab. Their answer holds for that tab until they take it back or somebody else signs in there. Steps are checked before the first one runs, several go in one script (also `editor_begin` and what is to go into the new video), and the answer names what is new on the timeline. Answers are short lines, because the script tool of such an AI cuts long ones, and come within about half a minute: a longer step goes on, and `result()` waits for it. An AI that cannot run scripts types the same steps into the box under **Settings → Connect AI apps**.

**Chrome's own list of a page's tools (WebMCP).** Chrome is trying out `document.modelContext`, where a page registers its tools and an AI in the browser finds them by itself. Where a browser has it, the editor registers its short list there. The tools are the same, and so is the question before the first step. A tool that could not do its work answers `{ "ok": false, "error": "..." }` and does not throw, because Chrome tells the AI nothing of an error but that there was one. Chrome switches the list on for the visitors of a site that sends the token its owner registered for: **/admin → Site → Chrome trials**. It means to give every site the list later, without a token, as `window.toolManager`; the editor registers there where the trial's is missing.

**The bridge program.** It is a local (stdio) server: a command, not a web address, so it goes in the AI app's config file and not in a "custom connector" box.

```json
{
  "mcpServers": {
    "action-editor": { "command": "npx", "args": ["-y", "action-editor-mcp", "--origin", "https://www.actioneditor.com"] }
  }
}
```

Claude Code: `claude mcp add action-editor -- npx -y action-editor-mcp --origin https://www.actioneditor.com`. The first tool to call is `editor_connect`. Chrome asks the person once whether the site may connect to devices on the local network; that is the bridge.

`--origin` (version 0.1.4 or later) names the Action Editor site whose editor the bridge opens, and the bridge answers that site's pages only. Without it the bridge opens actioneditor.com. The panel on each site shows the command with that site's address.

**The desktop app.** The app is the MCP server, so nothing is installed beside it and no browser question appears. The long part of the address is the key: anyone on the computer who has it can edit, and "Make a new address" replaces it. An AI app that takes an HTTP address uses it as it is (`claude mcp add --transport http action-editor <address>`). One that can only start a command uses the bridge program to pass everything on: `npx -y action-editor-mcp --app <address>`.

**The shared address.** The app starts a Cloudflare quick tunnel to its own address. It needs no Cloudflare account. The app downloads Cloudflare's `cloudflared` the first time (checked against a pinned SHA-256) and stops it when sharing is switched off or the app closes. Know its limits: Cloudflare documents quick tunnels as for testing and development, with no uptime promise; the address is new every time sharing is switched on, so the connector is added again each session; and it carries no event stream. The app asks the person before the first AI comes in through a new address. In claude.ai add it as a custom connector with no sign-in; in ChatGPT, as a developer-mode connector with No authentication.

**Long work.** Over the desktop app's address every request gets one JSON answer. A call that takes longer than a minute answers `{ "status": "running", "jobId": "job_3" }` and keeps running; `editor_job { jobId }` waits for it again, and `{ jobId, stop: true }` stops it.

**Model downloads.** When a step needs an AI model that is not on the computer, nothing downloads until the person agrees. An AI app that can show a question does (the bridge program, MCP elicitation); otherwise the answer is `{ "status": "needs_permission", "askUser": "...", "retry": { ... } }`: put `askUser` to the person and, on a yes, call `retry.tool` with `retry.args`. The person can keep that decision in the editor only, with a switch in the same panel.

## Server vs browser tools

| Runtime | Where it runs | Examples |
|---------|---------------|----------|
| `server` | The app's API + Supabase | `pipeline_list`, `queue_approve`, `pipeline_create` |
| `browser` | Connected browser tab | `editor_*`, `source_transcribe`, `generate_videos_from_clips` |

If a browser tool fails with "no connected browser" or relay errors, open the app in a tab and retry.

### Cost

Browser tools run on the user's own machine: text, speech, transcription, image
generation, motion tracking, and video rendering are **unmetered** and consume no
credits (a browser render records `credits_used: 0` because that is what it cost).
Use them freely — steering a user toward fewer local renders saves them nothing.

Browser tools stay **unmetered**. The live GPU fleet is **Clore** (`worker_status`
/ `worker_use`); Salad is keep-alive / image name, not the only paid path.
ShotStack production cloud render is the Agent API at $0.10/min (x402), not a subscription credit. Worker-only tools (`editor_generate_mesh`, `editor_generate_product_mesh`,
`editor_animate_scene`, `editor_compose_image`, `editor_upscale_video`) still need
a signed-in tab (or `preferContainer` + an occupied box) — they do not run
silently when no tab is open. The honest answer to "no connected browser" is to
ask the user to open the app.

## Long-running jobs

These browser tools return `{ status: "running", jobId }` instead of blocking:

- `source_transcribe`
- `source_rechunk`
- `generate_videos_from_clips`
- `generate_videos_from_csv`
- `generate_run`
- `template_render_video`, `template_render_gif`, `template_render_audio`
- `editor_export_video`, `editor_export_audio`, `editor_render_gif` — the open
  project to a file without saving a template first. Size with a `quality` tier
  or exact pixels; **one axis is enough**, the other follows the project ratio.
  GIF is capped at 15s because the format is indexed-colour and intra-only.
- `editor_prepare_export_sources` — persist-upscale timeline footage that is
  below the export size (Real-ESRGAN on a GPU box), once per source, and
  re-point the clips at the sharp copies. `editor_list_export_sources` is the
  read-only preview of what it would cost and is not long-running.
- `editor_graphics_contact_sheet` — render one strip of frames at each
  graphic's midpoint on the timeline. Read
  `action-editor://skills/motion-graphics`.
- `editor_add_presenter`, `editor_add_voiceover` — TTS and avatar synthesis
- `editor_generate_image` — Qwen-Image on a ComfyUI box, from the prompt alone. Nothing is drawn in the tab; the job waits for a box
- `editor_compose_image` — 1–3 reference images + prompt → one still on Clore. Prefers Qwen-Image-2.1, else Qwen-Image-Edit-2511. `keepScene` defaults to true (edit the person, then outpaint or redraw the background). `removeBackground` is opt-in.
- `editor_import_pptx` — a .pptx deck → a new saved template, every item its own clip; with `narrateNotes`, Kokoro speaks each slide's notes first. Minutes for a long deck with narration. Then `editor_open`.
- `queue_qc_render` — FFmpeg stills + the NSFW classifier + Qwen layout on a rendered queue clip
- `media_understand` — Qwen3-VL 8B on stills or sampled frames (`describe` / `objects` / `ocr` / `ask` / `compare`). Needs `llm_qwen38_vision` (`qwen3vl-8b`). Not a publish gate.
- `source_index_vision` — vision 3060 index: faces, objects, and sentence windows. Not `media_understand`. Not the Qwen 3.5 9B box.
- `source_search_vision` — search one video's stored sentence windows and return timestamps. Long-running. Does not write clip bounds.
- `editor_animate_image`, `editor_generate_portrait` — image → video and photo +
  script → talking head. In a tab `editor_animate_image` uses no model: it draws
  the camera move the prompt names, or a parallax drift, over the still
  (`mode: "geometric"`); generated motion is Wan on a Comfy box. The portrait
  carries a non-neural fallback, so read the returned `mode` before telling the
  user what they got, or warm with `ai_load_model`
  (`category: "talkingPortrait"`) to find out in advance
- `editor_generate_mesh` — TRELLIS image → Mixamo-rigged **character** GLB with speech and idle face morphs on the cloud worker; no in-browser path. Then `editor_add_presenter`. Call `worker_status` first — not enabled until `comfy_trellis` is downloaded.
- `editor_generate_product_mesh` — TRELLIS packshot (plain-backdrop cutout; a busy photo is redrawn on a plain backdrop first, vertex colours baked to a base-colour atlas, no Mixamo). On a GPU box it refuses until `comfy_trellis`, and `clearGlass` also needs `comfy_image_edit`. With My Hugging Face ahead of the site in Where work runs → Product 3D (or `runOn: hf`), a tab of the person's makes it on their own Hugging Face instead. Then `editor_add_object3d`.
- `object_bake_blender` — import an owner's stored GLB through Blender (`kind: import` only), recenter/unit-scale, add it to a library object. Refuses until `comfy_set_cuboid`.
- `object_edit_mesh` — named Blender ops on the model an object uses (`model_url`); the result is added beside it. Unknown ops refused. Refuses if TRELLIS is already filing that object.
- An object keeps the model it uses: only its first one becomes `model_url`, a later one (`object_generate_mesh`, a bake, an edit) is added beside it. The result says which happened (`objectUsesThisModel`, `modelNote`); `object_update { objectId, modelUrl }` switches, and the other model stays on the object.
- `editor_animate_scene` — Wan 2.2 14B I2V (walk a still) or T2V (`backend: t2v`) for a silent scene; with `script` or `cast` every scene is Wan 2.2 S2V 14B, motion and lip-sync in one pass, whatever `backend` says (it needs the start still and takes no `endImage`). One clip is ~5s of Wan motion (81 frames); chain `continueFrom` for longer (minutes per hop). Typical talking hop on a 3090: **16–21 min GPU** (TTS + Wan S2V). Motion-only Wan is shorter. Do not pass a Chrome `instanceId` from `editor_begin` / `worker_use` — Comfy ignores that pin. Size cap 832×480 / 480×832 / 480×480 (`ratio` / `orientation` / `width`+`height`). Do not ask for 720p here. Call `worker_status` first; a backend whose download has not finished is not enabled. `closeUp`+`script` with an empty motion prompt draws an idle head-and-shoulders take with S2V. `quality: draft` is the sampler tier, not a smaller frame. Read `mode` and `talkingError`. The finished clip is copied into this MCP account's **My Files** (HighLevel); Supabase `fleet/` is only worker staging.
- `editor_ai_scene` — the timeline wrapper around the above: a run of generated clips that move as one block and keep the recipe behind them. `generate` / `regenerate` / `composeStill` hand off to the same worker, so they return `jobs[]` to poll; the finished MP4s land on their clips and `lastFrameUrl` is stamped so the next segment chains seamlessly. `mode: "local"` is the fallback for when no worker is free: a camera/parallax move over the segment's start still, drawn in the page that has the edit (the user's tab, or their own machine's page). It needs `startFrameUrl` and no graphics card, invents nothing and does not lip-sync, but it costs seconds and returns no job to poll: `generate` comes back with `status: "done"` and the clip filled, or fails with the reason. Tune it with `localMotion` (`strengthX` / `strengthY` in pixels, `fps`).
- `editor_ai_image` — a generated still with its recipe kept for regeneration (`t2i` / `i2i` / `compose`). Compose prefers Qwen-Image-2.1 on Clore, so it polls.
- `editor_upscale_video` — Real-ESRGAN 2× (default) or 4× on a finished clip after Wan unloads. Pass the scene `url`. 832×480 → ~1664×960 in ~1–2 min. Needs `comfy_upscale` on a Clore INCLUDE_COMFY image.
- `editor_interview` — a Street Interview: two people (description or photo each) on a described or photographed place, speaking `beats` in turn with a reporter's mic between them. Each line is its own Wan clip, upscaled 2× and joined with one ambient bed; the camera alternates two-shot / single on the speaker. Options: `openingSec` (establishing shot of the empty place), `jcut` (default on), `plateCandidates` (default 3, scored by the face layout check), `parallel` (lines across every live interview box, default on). About an hour for three lines on one 3090. Returns `url`, `captionsUrl` (an SRT, one cue per spoken chunk — `editor_captions_io op:import` takes its text) and the `stills`.
- `ai_load_model` — a cold text model or generative model is a multi-GB download
- `editor_set_crop` (with `autoReframe`), `editor_set_audio` (with `ducking`),
  `editor_auto_edit`, `editor_track_motion` — these decode the clip's video or audio
- `ai_preview_voice`, `ai_create_cloned_voice`
- `pipeline_generate_ai_content` — server call that queues Wan on Clore. No editor tab. Two or more stills are collaged first. Poll `mcp_job_status`.
- `pipeline_plan_from_sources` — Qwen 3.8 27B planner: selected documents (PDF, spreadsheets, Word, PowerPoint, RTF, text), RSS `body_text`, and footage → JSON plan, merge rows, sibling jobs (OCR / SVG / T2V / `generate_run`). Does not emit editor JSON. Unpin before Comfy.
- `ai_content_generate_scenes` — a Storyline's scenes in order in one server call (first scene starts the generation, later ones expand or regenerate). Takes `scheduledFor` to run later. Poll `mcp_job_status`.
- `ai_content_compose_still` — Generate Image → From images as a server call (same preparation as the panel). Takes `scheduledFor`. Poll `mcp_job_status`.
- `avatar_expand_clip` — new hop as its own MP4 from the last frame (or custom start/end stills). Server — no editor tab. Queues if the previous hop is still rendering.
- `avatar_regenerate_segment` — new version of one hop only (optional startFrameUrl / endFrameUrl / videoUrl). Server — no editor tab.
- `avatar_assemble_in_editor` — place finished hops on the open timeline; render the join in Chrome.

Poll with `mcp_job_status` until `done: true` or `status: "error"`. If `status` is `paused`, call `mcp_job_resume` (same `jobId`) instead of waiting. Manage the live queue with `mcp_job_list`, `mcp_job_pause` / `mcp_job_resume` (`all: true` for every job), `mcp_job_reorder`, and `mcp_job_delete` (cascades to dependents by default; `mcp_job_cancel` is single-job).

## Recommended reading order

1. [Publish workflow](./publish-workflow.md) — template per ratio + Merge Data rows → render → QC → social copy → approve → schedule (**start here for any bulk generation**)
2. [Clip pipeline workflow](./clip-pipeline.md) — sources → clips → queue → schedule
3. [Template authoring](./template-authoring.md) — `editor_*` step-by-step
4. [Template components](./template-components.md) — pick layouts + motion recipes, then compose or insert
5. [AI content](./ai-content.md) — storyboard vs `editor_ai_scene` vs `editor_animate_scene`; clone length
6. [Choose a voice](./choose-a-voice.md) — list + audition Kokoro + Chatterbox clones (12s record-link minimum)
7. [3D scenes](./scene3d.md) — metres, `take`, `speech`
8. [Link ingestion](./link-ingestion.md) — which URLs can be fetched
9. [Visual understanding](./media-understand.md) — `media_understand` vs QC vs face compare
10. [Media search](./media-search.md) — `media_search` / `media_find_similar`: files and moments by what is said, seen or written
11. [Where jobs run](./where-jobs-run.md) — Salad, Clore, and the user's tab

Human pages (not MCP resources): [Tool reference](./tool-reference.md) (generated from the registry), [ChatGPT setup](./chatgpt-setup.md), [Local AI inventory](./local-ai-inventory.md).

## Structured output

Results come back as compact JSON in `content[0].text` and as the same object in `structuredContent`. `outputSchema` is **not** advertised in `tools/list` by default (it was a third of the list; the server still validates every result against its registry copy). Each tool description's `Returns { ... }` line states the shape.

- Publish/clip-workflow tools include an optional **`nextStep`** object (see below).
- Long-running tools may return `{ status: "running", jobId }` instead of the final result. Poll `mcp_job_status` (or `check_status`) and read `result` when `done: true`.

## Arguments are repaired, then rejected with a retry

Before a tool runs, its arguments pass a repair step: a near-miss key is renamed to the declared one (`mergeKey` → `key`, `waypoints` → `path`, `template_id` → `templateId`), an enum spelling is snapped (`fast` → `draft`, `Full` → `standard`), and `"3"` becomes `3`. The result says what was corrected ("Corrected arguments: …") — use the corrected spelling next time. A call that is still invalid returns `{ ok: false, error, missing, retry: { tool, args } }`: send `retry.args` with the `missing` fields filled in.

Generation tools accept `idempotencyKey` (any string you choose). A repeated call with the same key within 24 hours returns the job that was already started instead of rendering twice.

## Guided catalog

Connect with `?catalog=guided` appended to the MCP URL to see about 45 tools instead of about 370: eight macro tools plus the primitives they hand back. Use it for a small model, or for any client that caps the tool count (the OpenAI API refuses more than 128 tools).

| Macro | Does |
|---|---|
| `capabilities_find` | "Which tool does this?" — a few words in, matching recipes and tools with their arguments out |
| `check_status` | Wait up to 55 s for a running job and return its result |
| `narrate` | Voiceover + synced karaoke captions on the open template |
| `add_captions` | Captions from a clip's audio or from text |
| `talking_scene` | Make a still talk (Wan 2.2 S2V on a GPU box) |
| `publish` | QC → social copy → approve (when the user said yes), then review / auto-schedule / post now |
| `video_from_clips` | Clip ideas → pick → render on a pipeline |
| `undo` | Undo the last editor change |

The full catalog carries the macros too, so a large model can take the short path when it wants to. `capabilities_find` works on both.

## Workflow chaining (`nextStep`)

**Workflow tools** include a **`nextStep`** object (not every result — sync tools such as `editor_state` usually omit it):

```json
{
  "nextStep": {
    "workflow": "template-publish",
    "step": 4,
    "label": "QC the rendered clip before writing social copy",
    "tool": "queue_qc_render",
    "args": { "queueItemId": "..." },
    "remaining": "generate_social_meta → queue_approve → queue_auto_schedule",
    "workflowDoc": "action-editor://skills/publish-workflow"
  }
}
```

After each successful step, **read `nextStep` and call its `tool`**. A `nextStep` without `tool` ends the chain: give the user what `askUser` names (a file URL, a question) and stop. Its `alternatives` are for when the user asks for more, such as videos for the review queue or posting. A save, an export or a render with `addToReviewQueue: false` never leads to `generate_run`, the queue or posting on its own; whether a save filed the template is `result.pipelineId`, not the next tool. Long-running browser tools: poll `mcp_job_status` until `done: true`, then read `result.nextStep`.

`nextStep` may also carry:

- **`askUser`** — a question to put to the user before calling the tool (e.g. *may this clip go out?* *which social account?* *what date/time?*). Ask, then proceed with their answer.
- **`alternatives`** — other valid tools for the same step, each with suggested args. At scheduling, the default `tool` is `queue_auto_schedule`, with `queue_schedule` (specific date/time) and `queue_post_now` (immediate) as alternatives.

## Social accounts

Publishing goes through the user's connected social accounts. Call **`social_accounts_list`** to get account ids, then pass them as `accountIds` to `queue_approve` / `queue_schedule` / `queue_post_now`. If the user has **no** accounts, the tool returns a **`connectUrl`** — share it (or point them to the app's Integrations page) so they connect one; a clip approved without an account never publishes. A clip in To review goes out only when the user approves it: ask, then pass `userApproved: true` (`action-editor://skills/publish-workflow#who-approves`).

Ratios and resolution are pipeline settings (not per-account): confirm the **selected group's** assigned templates (`groups[].templatesByRatio`) and `bulkGenerate.reframe.outputQuality` with the user **before** rendering. Pipeline `reframe.targetRatios` is a leftover hint and does not drive the run. Changing resolution after render requires re-rendering. Author groups with `pipeline_set_template_group` / `pipeline_set_generate_section` (`action-editor://skills/publish-workflow`). Optional `kind: folder` groups nest a series — `generate_run` on a folder renders descendant videos only; video-only writes still need a video group id.

## MCP resources

These instruction docs are also available as MCP resources:

| URI | Topic |
|-----|-------|
| `action-editor://skills/overview` | This document |
| `action-editor://skills/publish-workflow` | Template groups + Merge Data → publish |
| `action-editor://skills/clip-pipeline` | Auto-clip workflow |
| `action-editor://skills/template-authoring` | Editor authoring |
| `action-editor://skills/template-components` | Layout kinds + motion recipes → compose / insert |
| `action-editor://skills/motion-graphics` | Motion graphic kinds + enum knobs, Looks, plan → apply |
| `action-editor://skills/ai-content` | Talking scenes / storyboard vs canvas |
| `action-editor://skills/choose-a-voice` | List + audition narration voices (Kokoro + Chatterbox clones) |
| `action-editor://skills/scene3d` | 3D scenes (`take`, `speech`) |
| `action-editor://skills/link-ingestion` | Which media links ingest |
| `action-editor://skills/media-understand` | Qwen vision (`media_understand`) |
| `action-editor://skills/media-search` | Find files and moments (`media_search`, `media_find_similar`) |
| `action-editor://skills/livestream` | Support@-only RTMP sidecar (playlist + live compositor) |
| `action-editor://skills/sets` | Photo-mapped rooms |
| `action-editor://skills/product-lab` | Digital product kits |
| `action-editor://skills/where-jobs-run` | Which machine runs a job |

Public URLs: `https://www.actioneditor.com/mcp/docs/<slug>`

Read the relevant resource **before** calling tools on an unfamiliar workflow. Append `#<heading>` to a URI to read one section (`action-editor://skills/template-authoring#captions`), which is a few KB instead of the whole file; an unknown heading returns the section list.
