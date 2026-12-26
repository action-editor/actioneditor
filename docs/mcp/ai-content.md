# AI content / talking scenes

Use this skill before `pipeline_generate_ai_content`, `editor_ai_scene`,
`editor_animate_scene`, or any `avatar_*` generate. Three paths exist; pick one.

## Brand guide

Read `pipeline_get_settings` → `brandGuide` before `pipeline_generate_ai_content`,
`editor_generate_image`, or `editor_ai_scene`. Use those colors, fonts, logo, and
watermark on stills and on-canvas type (`editor_add_text` / `editor_add_media`).
Motion prompts and image jobs also append a Brand guide block when one is set.

## Stills

`editor_compose_image` defaults to `keepScene: true`: edit the person at the photo's size, then outpaint or redraw the background. Pass `keepScene: false` for one full-frame edit. A sit, lie, or stand-up change is refused only on that full-frame edit. `removeBackground: true` saves a transparent PNG of the salient foreground. The worker prefers Qwen-Image-2.1 and falls back to Qwen-Image-Edit-2511.

More on `editor_compose_image`:

- **Models.** Qwen-Image-2.1 runs when that bundle is on disk (7B INT8, `<image1>` tags, native resolution). Otherwise Qwen-Image-Edit-2511 with the 4-step Lightning LoRA. The box needs `comfy_image_edit=pass`. A same-pose clothes or scene change holds the body.
- **Pictures.** Without `backgroundImage`, Picture 1 is the person lock, and a people-free photo in `images` can still be chosen as the place. With `backgroundImage`, the people and objects in `images` are added onto that photo one at a time. Prefer the same ratio as Picture 1. `width` + `height` snap to multiples of 16 and cap near 1 MP.
- **Pose.** A refused full-frame pose change returns `skipped: "pose-change"` with `nextStep` `editor_add_object3d` action lie / sit / stand. A new camera (full-body, overhead) still runs, stamps `composePoseRisk`, and keeps the silhouette lock. The silhouette lock fights a new pose: it is skipped automatically when the prompt sits, lies down, or stands up; pass `skipComposeBodyLock: true` yourself for other pose changes.
- **skipLightning.** Without the LoRA the worker runs CFG 4 / 28 steps / denoise 0.86. Passing 28 steps / CFG 4 while Lightning is still wired gives a blotchy sepia grade. A live box that has not applied the pack should use steps 4, cfg 1, denoise 0.86.
- Child-related prompts are rejected.

## Cast and stills first

Generate is disabled until every selected avatar and object has a still. Create
or update the library (`avatar_*` / `object_*`), pick stills, then generate.

- `speakerAvatarId` is whose mouth Wan S2V drives.
- A wide two-shot stays the finished frame; do not crop to the speaker.

## Which tool

| Surface | Tool | Use when |
|---------|------|----------|
| Pipeline Generate tab / storyboard | `pipeline_generate_ai_content` then `avatar_expand_clip` | Server call. Queues Wan on Clore. No editor tab. Two or more stills are collaged first. |
| Open editor canvas | `editor_ai_scene` | Timeline hops that move as one block and keep the recipe. `generate` / `regenerate` with `generationId` or `storylineId` run on the server (no tab). |
| Primitive flags only | `editor_animate_scene` | `videoUrl`, `speechStartSec`, `framing`, `bed`, `endImage`, idle close-up — flags the wrappers omit |

Do **not** start from `editor_animate_scene` for a normal talking scene.

## Length

- Wan I2V/T2V: **~5s** per hop (81 frames)
- Talking line: **~12 words** at 2.5 wps (one line per hop). Leftover words become the next scenes.
- Typical talking hop on a 3090: **16–21 min GPU**. Do **not** pass `instanceId` from `editor_begin` / `worker_use` on `editor_animate_scene` or other Comfy tools.

## Speech start

Storyboard hops **force** `speechStartSec: 0`. `avatar_expand_clip` /
`avatar_regenerate_segment` accept the field and ignore it. Pad with empty
scenes if you need silence first.

`editor_animate_scene` honors `speechStartSec` (offset into existing audio or
the generated line).

## closeUp + talkingError

`closeUp`+`script` with an empty motion prompt draws an idle head-and-shoulders take (`SPEAKING_IDLE_PROMPT`) with Wan S2V. Every speaking scene runs on one-pass Wan S2V whatever `backend` says (the default since 2026-12-03, what production ran from 2026-11-03; MuseTalk was removed 3 December 2026). A speaking scene needs a start still and cannot take an `endImage`: the worker refuses with a message saying so. A failed S2V pass fails the hop; there is no second lip-sync to fall back on.

`result.talkingError` (or `jobLipSyncFailed`) means the voice muxed but the
mouth failed. `mode === "talking_scene"` means lips landed. Read both before
telling the user they have a talking clip.

## editor_animate_scene

- **Models.** Wan 2.2 I2V 14B keeps the character's clothes and face. T2V 14B (`backend: "t2v"`) ignores the still. Every scene with a script or cast runs Wan 2.2 S2V 14B, which generates motion and lip-sync together in one audio-conditioned pass whatever `backend` is set; it needs a box with `comfy_s2v=pass`. `backend` only chooses for silent scenes (`auto`/`wan` = I2V 14B, `t2v` = T2V 14B). A line longer than one 77-frame chunk (4.8 s at 16 fps) continues in more chunks, up to 4 (20 s).
- **Length.** One Wan clip is 81 frames (~5 s at 16 fps). `durationSec` up to 12 is the finished file, not new motion: extra speech is trimmed to the take, never looped. For a longer scene call again with `continueFrom` (it extracts that clip's last frame and generates new motion) and place the clips in order. `videoUrl` is a silent clip used as is: a voice cannot be put on an existing clip, so with a script and a still the worker draws the clip again from the still with S2V (the same for `wanPlateUrl` and `reuseMotion`), and a script with no still is refused.
- **Time.** A talking hop on a 24GB 3090 is 16–21 min of GPU (TTS + Wan S2V) plus queue time; tell the user before chaining many. Motion-only Wan is shorter.
- **Size.** 832×480 (16:9), 480×832 (9:16) or 480×480 (1:1). I2V follows the still when `ratio`, `orientation` and `width`/`height` are omitted; T2V defaults to 16:9. Do not ask for 720p: a 1280×720 request is scaled down. For more pixels, run `editor_upscale_video { video: result.url, scale: 2 }` after the job: Real-ESRGAN (Video2X sidecar) once Wan has unloaded, ~1–2 min, 832×480 → 1664×960.
- **Voice.** `voiceId` is a Kokoro id or `clone:{uuid}` (Chatterbox TTS on the worker CPU sidecar; the first clone may download weights). Clones come from `ai_create_cloned_voice` in the browser.
- **Look.** `talkingStyle: "auto"` classifies the start still, not the Wan frames; `photo` closes an open mouth with an image edit before S2V; `stylized` leaves a drawn still as it is. `framing: "auto"` keeps the still (a walk with a script crops only to find the mouth). `bed` is not a GPU audio model: `auto` reads the motion prompt, else CLIP on a frame, else `room` on a close-up, and the short CC loop is mixed in after the talking pass.
- **Seed.** Omitted, it is derived per take, so a regenerate varies.
- **Output.** Pixel video, not the 3D rig: a talkable mesh is `editor_generate_mesh` + `editor_add_presenter`. The finished clip is copied into the account's My Files (the per-user HighLevel folder); Supabase `fleet/` is only the worker's staging path.

## editor_ai_scene

One op per call. Every op addresses the scene by `sceneId` or any `clipId` in it.

| op | What it does |
|----|--------------|
| `get` | The recipe plus `clipIds`. |
| `create` | A new one-segment scene on a video track at `start`, mode `t2v`, `i2v` or `local`. |
| `set` | Patches the scene (`mode`, `localMotion`, `layout`, `voiceId`, `selectedAvatars`, `selectedObjects`) and, when a segment is named with `clipId` or `hopIndex`, that segment's `motionPrompt`, `script`, `speakerAvatarId`, `startFrameUrl`, `endFrameUrl`, `hopVoiceId`, `durationSec`. Recipe only; nothing renders. |
| `add_hop` | Appends a segment, or inserts at `sortOrder`. Its start still defaults to the previous segment's last frame, so the cut is invisible. |
| `remove_hop` | Deletes the clip and closes the gap. |
| `reorder_hops` | `clipIds` in the new order. |
| `import` | Places already-rendered `hops[]` (a past generation's segment URLs or a joined output's `clipUrls`) as a linked scene. |
| `composeStill` | Builds a still from the scene's avatar and object stills plus a prompt (Qwen-Image-Edit) and writes it onto a segment's start or end frame. |
| `generate` / `regenerate` | Renders the pending segments, or re-renders one. |

Finished MP4s land on their clips automatically and `lastFrameUrl` is stamped for chaining. `local` is the fallback mode: the still is the shot, moved by a camera/parallax drift in the page that has the edit (the user's tab, or their own machine's page: it needs no graphics card). `generate` waits for it: `status: "done"`, or an error with the reason. Its frame budget is fixed, so the segment cap is that budget divided by `fps` (4 s at the default 12). Library CRUD is elsewhere: `avatar_create` / `avatar_update`, `object_create` / `object_update`, `ai_list_voices` / `ai_create_cloned_voice`.

## Assemble in Chrome

Do not concat hops in Comfy. When every hop is done:

1. `avatar_assemble_in_editor` (or `avatar_assemble_clips`) — hops land as **one AI Scene** so the inspector shows the recipe, start/end stills, regenerate, and insert-between
2. `editor_render_preview` in the signed-in tab
3. `editor_save_template` if it should persist

## Storylines

`storyline_*` holds the draft. Pin one with `storyline_pin_pipeline` so Generate
reopens it. Write/reorder scenes with `storyline_set_scenes`. Until scenes are
written, leftover hops go through `avatar_expand_clip` (server; queues if the
previous hop is still running). Identical script + start still + motion reuses
the existing take.

Merge Data rows can drive a **separate per-row storyline** (`AI_STORYLINE` JSON
or flat `AI_*` columns). `generate_run` creates that storyline, waits for every
hop, then places sequential clips on the bound merge key. Do **not** pin those
row storylines onto the pipeline — `storyline_pin_pipeline` is only the Generate
Video / storyboard modal.

## Uniqueness

Checked at **post** time against `avatar_content_posts` (avatars only). Preview
with `avatar_uniqueness_preview`; policy is `pipeline_set_avatars`.

## Voice clones

`account_record_link` `purpose: "voice-clone"` refuses under **12s**. The clone
uses about **10s** and **caps at ~15s**. Do not quote 5–10s. See
[choose-a-voice](./choose-a-voice.md).

MCP resource: `action-editor://skills/ai-content`
