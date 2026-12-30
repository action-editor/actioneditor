# Template → Publish Workflow

**Use this skill** when the goal is: build a video template, generate videos from it, write social copy, approve, and schedule.

## The model, in one paragraph

A pipeline can have **many template groups**. Each group is one video in every size (at most one template per ratio) plus that group's Merge Data table. Only the **selected** group generates (`pipeline_select_template_group` / `generate_run { groupId }`). The selected group's assigned templates *are* the run — pipeline `reframe.targetRatios` is ignored so a 16:9-only video is not refused for a leftover 9:16. `reframe.outputQuality` stays pipeline-wide. Assign a size with `pipeline_set_template_group` or `pipeline_set_generate_section` (root `templatesByRatio` folds into the named / selected group). After `editor_save_template`, assign into the **selected group's** slot.

What differs between videos is **merge fields**: a clip bound to a `{{KEY}}` takes its content from the table. In the browser, the Merge Data table and CSV/JSON import history live on the group's **Merge fields** modal — not the Generate scroll area. Each supply is a named import; checked imports compose `mergeData`. No bound keys → generate once (authored fallbacks). `editor_set_project bindMergeField` still creates the columns.

### Optional series folders

Folders are optional. Most pipelines never create one. A **video group** may live at root, inside a folder, or inside a subfolder — mixed in the same pipeline. Creating a folder does **not** move existing groups.

To build a training series: `pipeline_set_template_group` with `kind: "folder"` (omit `parentId` for a root folder; pass `parentId` for a subfolder) → create each lesson as a video group with `parentId` → assign sizes and merge rows on the **video** group (`pipeline_set_generate_section` refuses folders) → `generate_run { groupId: folderId }` renders descendant videos only (root videos stay independent). `pipeline_move_template_group` nests or reorders (omit `parentId` to stay under the current parent; `null` moves to root). `pipeline_delete_template_group` on a folder promotes children. CSV / clips / adapt / fork need a video group id.

A clip in To review goes out only when the user approves it: ask, then pass `userApproved: true` ([Who approves](#who-approves)). If Publish → After videos is **Leave in review**, do **not** call `queue_auto_schedule` unless the user asks. Stay a merge row when only cells change; call `pipeline_fork_row` when one row needs edits **beyond** merge fields (layout, extra clips). Do not fork from a generate **instance** — clone the master or existing fork.

There is **no planner timeline and no slides**. A card on the last five seconds is a clip whose timing policy is anchored to the composition's end; footage that decides the video's length is a clip whose length policy is `source`. Both are authored in the editor, not assembled from planner rows. Leftover `videoTemplate.*` JSON on a saved pipeline is ignored by live generate.

Read this **before** calling tools if you are driving branded shorts or bulk variations through the review queue to scheduled posts.

## Prerequisites

1. **API key** + **signed-in browser tab** (same account)
2. **`pipelineId`** — from `pipeline_list` or `pipeline_create`. **Ask the user which pipeline** if they did not name one. `pipeline_list` returns one summary row per pipeline (`id`, `name`, `updated_at`, `selectedGroup.ratios`, `afterVideos`), 25 a page with `nextCursor`; pass `query` to find one by name, and read settings with `pipeline_get_settings`. Pass it on `editor_begin` / `editor_save_template` so Save attaches a group (a headless worker has no Generate tab selected). An unsaved canvas is gone when the tab closes and does not appear in any pipeline.
3. Open the pipeline's **Generate** tab in the browser (so relay handlers are registered)
4. **At least one connected social account** to publish to — check with `social_accounts_list`. If the user has none, share the returned `connectUrl` (or point them at the app's Integrations page) so they connect one. Clips can be generated and approved without an account, but they will never publish.

## Before you render — confirm targets & resolution

The output's **aspect ratio** and **resolution** are pipeline settings, not per-account. Confirm them with the user *before* `generate_run` (once rendered, changing resolution means re-rendering):

- **Target platforms/accounts** → drives which ratios and which social-copy platforms you want. `social_accounts_list`.
- **Aspect ratios** → the selected group's assigned templates (`groups[].templatesByRatio`). Assign with `pipeline_set_generate_section` / `pipeline_set_template_group`. Saving a new template onto a pipeline also fills other pipeline sizes via template-component layout (`pipeline_adapt_ratio`). Writing a one-ratio `templatesByRatio` map does **not** invent siblings. Pipeline `reframe.targetRatios` is a leftover hint and does **not** drive the run.
- **Resolution** → `bulkGenerate.reframe.outputQuality`: `auto` (≈1080p), `720p`, `1080p`, `1440p`, `4k`. Set via `pipeline_update_setting`. Resolution is **independent of the social account** — ask the user if they care; otherwise `auto` is fine.

## The full chain (template-publish)

| Step | Tool | What happens |
|------|------|----------------|
| 1 | `editor_*` / `template_author` | Build a whole-video template per ratio; `bindMergeField` (`key`) + `setTiming` |
| 2 | `pipeline_set_generate_section` | Assign it to its ratio (`templatesByRatio`) and set the Merge Data rows |
| 3 | `generate_run` | Render every row at every ratio → adds to review queue |
| 4 | `mcp_job_status` | Poll until `done: true` (long render) |
| 4.5 | **`queue_qc_render`** (QC pass) | **the NSFW classifier + Qwen layout on the RENDERED output. Do not approve if `verdict.pass` is false.** |
| 5 | `generate_social_meta` | AI writes title/description/hashtags per platform |
| 6 | `queue_approve` | **Once the user said yes** (`userApproved: true`): mark clip approved **and assign social accounts** (`accountIds` from `social_accounts_list`) |
| 7 | `queue_auto_schedule` **or** `queue_schedule` **or** `queue_post_now` | Auto-fill next open slot / pin a specific date-time / publish immediately |

After each successful step, check **`result.nextStep`** (or `mcp_job_status.result.nextStep` when polling). `nextStep` may include:

- **`askUser`** — a question to put to the user before calling the tool (e.g. which account, what time).
- **`alternatives`** — other valid tools for the same step with their own suggested args (e.g. `queue_schedule` / `queue_post_now` alongside the default `queue_auto_schedule`).

## Step 1 — Build templates

Author in the browser editor:

```
editor_begin → editor_add_* → editor_save_template  →  templateId
```

Or use `template_author` for a declarative shortcut. See [Template authoring](./template-authoring.md).

`editor_save_template` returns **`pipelineId`** when Save attached the template to a group; its `nextStep` then has no `tool` and offers `generate_run` under `alternatives`, because a save is not a request for videos. Without `pipelineId`, `nextStep.tool` is `pipeline_list` → assign the template to its aspect ratio.

### template_author (declarative)

One call builds a whole video for one ratio (intro, outro and overlays included, not one slide of a deck) from an element list and saves it as a re-editable template (ShotStack-shaped edit JSON) in a new template group on the pipeline.

- **`pipelineId`** — the pipeline the user chose (`pipeline_list`, then ask, or `pipeline_create`). Omit it only when that pipeline is selected in the open editor; with neither, the call fails. Ask rather than author an unfiled template.
- **Size first.** Every position is a fraction of the canvas decided here, so settle ratio, orientation and resolution with `video_format_resolve` (a platform name is enough). Contradictory input is rejected, not guessed.
- **Elements** draw back-to-front in array order, and `background` is a colour behind all of them. `x` and `y` are 0..1 canvas fractions (0.5 is the centre); `scale` is a 0..1 multiplier of the canvas-fitted size, not a fraction of the canvas width (see the units table in [Template authoring](./template-authoring.md)).
- **Transitions** — text takes any OpenReel preset (fade, slide-up/down/left/right, scale, pop, bounce, blur, flip, typewriter, word-by-word and more); image and video take fade, slide-left, slide-right, slide-up, slide-down, zoom-in and zoom-out. `transitionOut: true` animates out as well.
- Check a few timestamps with `template_render_image` (one mid-transition). The chain ends at the saved template; call `generate_run` when the user wants the videos. Where it runs: the where-jobs-run skill.

### Bind what varies

Anything that changes between videos becomes a merge field. Bind a clip with `editor_set_project { op: "bindMergeField" }` before saving. The argument is **`key`**, not `mergeKey`:

```json
editor_set_project {
  "op": "bindMergeField",
  "clipId": "<clip-id>",
  "key": "HEADLINE"
}
```

Text, video, image and audio clips all bind the same way. The clip's current content stays on as the fallback, so the template still renders on its own — a row that leaves `HEADLINE` blank gets the authored headline rather than an empty frame. Key names are normalized (uppercase, spaces to `_`), so `First Name` and `FIRST_NAME` are the same field.

**Match keys across ratios.** Author 9:16 and 16:9 as separate templates, then bind the *same* keys on both (`HEADLINE`, `CLIP_SRC`, `CTA`). One Merge Data column then fills every size. Binding `HOOK` on 9:16 and `HEADLINE` on 16:9 leaves one of them on its fallback.

To change a field's name later, rename it in the editor's merge table (or the inspector) rather than rebinding one clip: a rename rewrites every ratio template, the table's column, and every row's cell together, while rebinding one clip leaves the old column orphaned. There is no MCP rename op yet.

### Open footage slot (the clip that a row inserts)

A video that should be swapped per row is an ordinary media clip, not a planner band:

1. `editor_add_media { kind: "video", src: "<fallback-url>" }` — the authored clip is the fallback when a cell is blank.
2. `editor_set_project { op: "bindMergeField", clipId, key: "CLIP_SRC" }`
3. `editor_set_project { op: "setTiming", clipId, length: "source" }` — the composition grows to that row's footage. Without this, every row is trimmed to the authored duration, and a clip shorter than that ends early: the video ends with it when nothing else goes on, and otherwise keeps its length with a stretch that has no footage (`videos[].footageWarning` says where, and so does the review card).

The row's clip plays from its first second, in the place the template has its own: titles over the footage stay over it, and what comes after the footage follows its new end.

A title that spans the whole video is `setTiming { length: "fill" }`. A CTA on the last five seconds is `setTiming { anchor: "end", fromEndSec: 5 }` (keep `length` as `fixed` unless you also want it to stretch). Confirm with `editor_get_clip` (`mergeKey`, `timing.length` / `timing.anchor`) before saving.

### Verify before you render

`generate_run` is slow, so confirm the composition cheaply first: render a still with **`template_render_image`** (or `editor_render_preview` while authoring) at a few timestamps and iterate in the editor before moving on. Don't render a full video blind.

Deck and slideshow content (text, shapes, SVG, images, gradient backgrounds) renders fully in a still, and source-video frames are fetched on demand. `hideCaptions` hides caption tracks in the still only. A template still shows the fallbacks; after the render, check the produced video (Step 4.5).

### Captions & narration (offer these)

Short-form social clips retain better with captions and/or narration. Ask the user whether they want:

- **Karaoke captions** → `editor_add_captions` (`animationStyle:"word-highlight"`).
- **Voiceover** (voice only, no presenter) → `editor_add_voiceover` — TTS narration + auto-synced karaoke captions.
- **Presenter/avatar** (voice + on-screen character) → `editor_add_presenter`.

Add these in the editor and re-save the template before generating.

## Step 2 — Assign templates to ratios, and fill the table

```json
pipeline_set_generate_section {
  "pipelineId": "<pipeline-id>",
  "bulkGenerate": {
    "templatesByRatio": {
      "9:16": "<portrait-template-id>",
      "16:9": "<landscape-template-id>"
    },
    "mergeData": {
      "rows": [
        {
          "id": "row-1",
          "values": {
            "HEADLINE": "Ship faster",
            "CTA": "Comment AI",
            "CLIP_SRC": "https://example.com/clip-a.mp4"
          }
        },
        {
          "id": "row-2",
          "values": { "HEADLINE": "Ship safer", "CLIP_SRC": "2" }
        }
      ]
    },
    "clipMatch": { "expand": "rows" }
  }
}
```

- **`templatesByRatio`** — one template per size **on the selected (or passed) group**. Those assigned keys *are* the run. Pipeline `reframe.targetRatios` is ignored. `generate_run` refuses and names a missing slot the group claims. Do not author once and reframe — a 9:16 layout cropped to 16:9 looks wrong.
- **`mergeData.rows`** — one row per output video. `row-2` omits `CTA`, so that video keeps the template's authored CTA. Add `"ignored": true` to park a row without deleting it. Cells are always strings.
- **Per-row AI** — a row can generate its own still or storyline hops before that row's template render starts. Two equivalent inputs: flat `AI_*` columns (`AI_MODE`, `AI_PROMPT`, `AI_IMAGE` / `AI_IMAGE_1`–`3`, `AI_VOICEOVER`, `AI_AVATAR`, `AI_VOICE`, `AI_TARGET`) **or** one `AI_STORYLINE` JSON string (a scenes array, or `{ layout, avatars, objects, targetKey, scenes }`). **`AI_STORYLINE` wins when it parses.** Invalid `AI_STORYLINE` JSON is an error for that row — it does **not** fall through to the flat `AI_*` columns. A library avatar id with no still does not fail the row, because live generate does not run prepareRowAi. `generate_run` still renders the authored template when hops are not ready. It does not wait for every hop, does not concat hops in Comfy, and does not pin that per-row storyline onto the pipeline (`storyline_pin_pipeline` is the Generate Video modal). A row whose hops are not ready is not skipped. In CSV, `AI_STORYLINE` is a JSON string; the flat `AI_*` names are ordinary headers.
- **Media cells** (a bound video/image/audio key) resolve in this order: an `https://` URL in the cell; `clipBindings[KEY]` (a liked-clip id); a clip number or id in the cell (`2`, `CLIP:2`); `clipMatch.defaultClipId`; otherwise the template fallback.
- **`clipMatch`** — `expand: "rows"` (default) is one job per table row. `expand: "clips×rows"` (what `generate_videos_from_clips` sets) multiplies every liked clip against every row. `defaultClipId` / `clipIds` pick the palette.
- **`defaultMergeFields`** — columns always present in the table even when nothing is bound to them yet (`FIRST_NAME`, `LAST_NAME`, `EMAIL`, `ID` are seeded by default).
- **Writing `mergeData`** replaces the group's single selected import, or its Manual import, in place; unchecked imports stay in the history untouched. `addImport: true` with `mergeData` appends a new import instead. `mergeData.columns` keeps columns that exist without a binding (an imported CRM column shows as Unused instead of being stripped). A row can also carry `clipBindings` (merge key → liked-clip id) and `clipIdeas` (a snapshot of each bound idea).
- **Import history** — `mergeImports` replaces the group's whole history (`[{ id, label, source, createdAt, selected, data }]`); `mergeData` is the compose of the selected imports. `selectImportIds` picks which past imports feed generate, and `deleteImportId` removes one.
- **`mergeUploadFolder`** — the Sources folder that media uploaded from the table lands in.
- **`apiExport`** — `{ enabled, endpointUrl, useServerProxy }`, a webhook after each row renders. Older pipelines' `fields` is still accepted.
- **`slides` / `inputMode` / `trackCount`** — retired planner keys. Writing them is rejected.

Omit `mergeData` entirely for a single video: with no rows, `generate_run` renders the template once with every fallback in place.

Returns **`nextStep`** → `generate_run`.

## Step 3 — Generate

```json
generate_run {
  "pipelineId": "<pipeline-id>",
  "mode": "all"
}
```

`mode: "all"` renders every row; `"one"` renders the row at `fromRow` (default 1); `"range"` takes `fromRow`/`toRow` (1-based). **The video count is rows × the selected group's assigned templates.**

Each row renders at every ratio before the next row starts, so a single row's set of sizes lands together in the queue.

`groupId` picks one group (default: the selected one); `slots` or `groupIds` render several, and a folder id renders its descendant videos in tree order. The run fails when a video group has no template or a folder has no video descendants. `narrateSlides` with `voiceId` speaks slideshow groups with Kokoro or a clone voice (omit `voiceId` for the slide plan or kit voice, else `af_heart`). Karaoke word highlighting follows the pipeline's Auto setting `agent.karaokeCaptions` (style on `agent.karaoke`) whenever the video has clip audio or a generated voice.

When the footage should come from liked clip ideas rather than URLs in the table:

```json
generate_videos_from_clips { "pipelineId": "<pipeline-id>" }
```

That sets `clipMatch.expand` to `clips×rows` and fills whichever bound media field has no URL of its own. A single blank row is simply one video per liked clip, at every assigned ratio. The pipeline still needs `templatesByRatio` and a `CLIP_SRC` (or similar) slot on those templates.

To import a spreadsheet and render it in one call:

```json
generate_videos_from_csv {
  "pipelineId": "<pipeline-id>",
  "csv": "HEADLINE,CTA\nShip faster,Comment AI\nShip safer,"
}
```

Or point at a spreadsheet instead of pasting text: `fileUrl` takes a CSV, TSV or Excel file's https address (a file's `url` from `folder_browse` or the pipeline's `selectedFiles`), with `sheet` to pick one (default: the first sheet with rows) and `fileName` when the address hides the extension:

```json
generate_videos_from_csv {
  "pipelineId": "<pipeline-id>",
  "fileUrl": "https://…/Spring%20Leads.xlsx",
  "sheet": "Leads"
}
```

Cells come in as Excel shows them (`$9.00`, `20%`, `12/2/2026`, a formula's saved value); the header is the first row as wide as the table, so a title above it is skipped; rows hidden in Excel are left out. A wrong `sheet` fails with the names of the sheets there are.

Header names are matched to bound merge keys case- and space-insensitively; a column nothing binds is kept but unused. This **adds a new import** and selects only it for the run — previous supplies stay in history (unchecked). New row ids are minted for this import; older imports keep their row forks. Read `groups[].mergeImports` from `pipeline_get_settings`. `generate_run { importIds }` regenerates a past supply without changing checkboxes.

Returns `{ "status": "running", "jobId": "..." }`. Results land in the review queue with `videos[].queueItemId`.

**Do not skip this step** and call `template_render_video` instead — that exports one template with all fallbacks in place, skipping the table entirely. Use it only as an escape hatch.

## Step 4 — Poll the render job

```json
mcp_job_status { "jobId": "<jobId>", "waitMs": 30000 }
```

Loop until `done: true`. Read `result.nextStep` → QC pass, then `generate_social_meta`.

## Step 4.5 — Quality-control pass (before approval)

**A finished render is NOT a finished clip.** Reframing to vertical (9:16) and layout can push text out of the phone's readable area, clip words at transitions, or hide the CTA behind platform UI. A row's own values can also break a layout the fallbacks fit — a long headline wraps to three lines where the authored one took two. Inspect representative frames **before** you approve.

**How to inspect frames**

- **`queue_qc_render` (recommended)** — FFmpeg stills + the NSFW classifier + Qwen layout on the produced MP4. Returns `verdict.pass` / `nsfw` / `issues`. Do not approve if `pass` is false. It checks the file first, before any model loads: a render that is black for most of its length, silent when sound was due (a clip from footage), or shorter than its clip's span fails with that issue in `issues` and in `verdict.render`, and the layout model is skipped for it. `queue_render_frames { queueItemId, times }` remains the manual alternative: stills cut from the produced video (`trimmed_video_url`) for you to inspect. This is the only check that sees a row's actual values and resolved clip lengths; a still of the template shows the fallbacks.
- The template itself (authored at the export ratio): `template_render_image` at the export dimensions (e.g. `width:1080, height:1920`) at several timestamps.
- While still authoring: `editor_render_preview` at multiple times.
- Sample at minimum: the **opening title**, **each segment**, **mid-transition** (to catch text cut off as it animates), and the **final CTA** frame.
- When rows vary a lot in length, QC the **longest and shortest** rows rather than only the first.

**Vertical (9:16) safe-area checklist**

- Keep all critical text within the **center ~80%** of the frame. Reserve **~10–15% at the top** and **~15–20% at the bottom** — platform UI (captions, handle, buttons, "Comment below" chrome) overlaps those edges.
- **Opening title** sits below the top safe margin.
- **Every text element** is inside the safe area and not clipped at the edges — including merge-filled text at its longest row value, not just the authored fallback.
- **Font size + line wrapping**: readable on a phone; no overflow or awkward mid-word breaks.
- **Transition timing**: text is fully on-screen while readable, not cut off entering/leaving.
- **Final CTA** (e.g. "Comment 'AI' below") is placed above the bottom safe margin and clearly visible.

If anything fails, fix the layout in the editor (`editor_set_props` / re-author), **re-save, and re-render** — then re-check. Only proceed to approve once the frames pass.

## Steps 5–7 — Social copy, approve, schedule

Same as the clip pipeline tail:

```
generate_social_meta  →  the user says yes  →  queue_approve (accountIds, userApproved)  →  queue_auto_schedule | queue_schedule | queue_post_now
```

### Who approves

Only approved posts go out. A clip in To review leaves it when the user approves it: show them the video and its text, ask whether it may go out, and on a yes send `queue_approve` (or `queue_schedule`, or `publish`) with `userApproved: true`. Without it these calls change nothing and answer why the clip waits; `publish` stops at `needs_approval`, with the check and the text done. The user can also approve the clip themselves, under To review.

Pass `userApproved: true` only for a yes about these clips. A request to make, check or write something is not one, and neither is a check that passed.

No yes is needed for a clip that was approved before, or where Publish → After videos is an automatic choice and Auto post would let the clip out by itself (below), for the accounts whose Auto post is on.

**QC before you approve.** Approval signals "this clip is good." Don't approve until the Step 4.5 safe-area checklist passes on the rendered output — approving is the wrong place to discover text is off-screen.

**Required text.** Pipeline required-text rules appear once per post, only in their own field and platform. Saves and posting put back any rule text an edit removed. See [Clip pipeline → Required text](./clip-pipeline.md#required-text).

**Assign accounts at approve.** Call `social_accounts_list` to get the account ids, ask the user which to publish to, and pass them as `accountIds` to `queue_approve`. A clip approved with no accounts is saved but publishes nowhere.

**Choose when to post.** Ask the user:

- **Specific date/time** → `queue_schedule` with an ISO 8601 timestamp **including a timezone** — e.g. `2026-07-15T14:30:00Z` (UTC) or `2026-07-15T10:30:00-04:00`. Naive/local times and past times are rejected; convert the user's local time to a `Z` or `±HH:MM` offset.
- **Next open slot** → `queue_auto_schedule` (uses the pipeline's schedule rules).
- **Right now** → `queue_post_now`.

An approved clip with no time does not go out by itself: in a pipeline without posting times it waits. The user finds it in the pipeline under Publish → Approved, with Post now and Pick a time beside it, and the same Post now is in the window that opens when they click a clip in To review.

**With nobody approving.** When Publish → After videos is on an automatic choice and an account has Auto post on, a finished video starts its text and its check by itself, whether the Generate button, an AI app's run or Auto generation made it. The last of the two to finish approves the clip and gives it its time. It stays in To review when Auto post is paused, no posting times are set, the check failed or did not look at the pictures (`quick: true`), its text failed or is `low_confidence`, or the same video already goes to that platform within the hour.

See [Clip pipeline](./clip-pipeline.md) steps 7–9 for detail.

## A client approves on a page

`pipeline_plan_link { pipelineId }` reads the pipeline's page at `/plan/<name>`: its address, what was said of each video (`queueId`), ideas to film and links people left. `op: "connect"` with `name` makes the page. Whoever has the link sees the pipeline's videos, clip ideas and dates and can approve, ask for changes and comment without an account, so end `name` with something hard to guess, and ask the user before you make it or send it.

- An answer there posts and schedules nothing, and a client's approval is not the user's yes. `queue_list` has it as `planAnswer`: tell the user, ask, then `queue_approve` with `userApproved: true`.
- Anyone with the link approves there, unless the pipeline's owner says otherwise: `op: "approvers"` with `approvers: "pipeline"` (only the people it is shared with, signed in) or `"owner"`.
- `op: "rename"` with `name` gives the page another address; links with the old one go on leading to it, but give the user the new one.
- `close` turns the link off, `open` turns it on again, `disconnect` leaves the page to its maker without the pipeline. The user sets its password themselves, in the pipeline's Plan link box.

## Image, text-only and outside video posts

Not every post needs a render. `queue_add_post` puts one straight into a pipeline's To review:

```
queue_add_post { kind: "image" | "text" | "video", mediaUrl?, title?, caption?, hashtags?, pipelineId? }
  →  queue_approve (accountIds, userApproved)  →  queue_auto_schedule | queue_schedule | queue_post_now
```

- `kind: "text"` needs `caption` and no media. `image` and `video` need a hosted https `mediaUrl` (upload first with `source_upload_url` + `source_add_from_url`, and pass the `item.url` it returns).
- The text is saved as General; use `queue_set_social_meta` for a platform's or one account's own text.
- No QC runs on images or text, and Auto post never approves them on its own: they wait for an approval.
- Pick accounts that can take the kind: YouTube takes only video, and so does TikTok through HighLevel. Others are refused at posting with the reason.

## Minimal copy-paste sequence

```
0. social_accounts_list                      → account ids (or connectUrl if none)
1. pipeline_list / pipeline_create           → pipelineId (ask which pipeline)
2. editor_* → bindMergeField (key) → setTiming → editor_save_template { pipelineId }
   (repeat at each ratio; same keys on 9:16 and 16:9). If Save returned pipelineId
   it attached a group: skip to generate_run; if nextStep.tool is pipeline_list,
   the template is unfiled.
3. pipeline_set_generate_section             → nextStep   (only if Save did not attach)
4. generate_run { mode: "all" }              → jobId      (rows × ratios videos)
5. mcp_job_status (loop)                     → videos[].queueItemId, nextStep
5.5 QC: queue_qc_render { queueItemId } → do not approve if verdict.pass is false
6. generate_social_meta                      → nextStep
7. queue_approve { accountIds,               → nextStep   (only after QC passes
     userApproved: true }                                  and the user said yes)
8. queue_auto_schedule                       → scheduled
   └ or queue_schedule { scheduledFor }      → scheduled at a specific time
   └ or queue_post_now                       → posted now
```

## Common mistakes

| Mistake | Fix |
|---------|-----|
| Built a video then told the user it was done without saving onto a pipeline | `pipeline_list` / ask which pipeline, then `editor_save_template { pipelineId }`. An unsaved canvas is invisible in the app. Follow nextStep: `pipeline_list` means unfiled |
| Jumped to `template_render_video` for the real deliverable | That skips the table and renders the fallbacks once. Assign the selected group's `templatesByRatio`, then `generate_run` |
| `generate_run` refused, naming a ratio | That group has no template for that size. Author one at that size and assign it on the selected group — or unassign the empty slot. Do not drop it from `reframe.targetRatios`; that list does not drive the run |
| `generate_run` returned 0 videos | Open the pipeline Generate tab, signed in; check the selected group has assigned templates and the rows are not all `ignored` |
| `generate_run` said this session can't run it | The claiming browser never mounted this pipeline's Generate section (a Clore `editor_begin` session is not enough). Open Generate for that pipeline, or poll `mcp_job_status` for the retry job id the worker re-dispatches. There is no `queueItemId` until a generate actually finishes |
| Passed `mergeKey` to `bindMergeField` | The documented argument is `key`. `mergeKey` is accepted as an alias |
| Bound `HOOK` on 9:16 and `HEADLINE` on 16:9 | Use the same key on every ratio template so one column fills both |
| Footage slot stayed the authored length | `setTiming { length: "source" }` on the bound video clip, then re-save |
| `videos[].footageWarning`: no footage at 3.0–6.0 s | The row's clip is shorter than its place in the template. Tell the user before the video is approved; `setTiming { length: "source" }` on the footage, re-save and run again, or choose a longer clip |
| Wrote `slides` / `inputMode` / a clip-band | Those planner keys are rejected. Put the footage clip on the template and bind it |
| A row rendered the authored text instead of its own | That cell is blank, or its column name doesn't match a bound key. Blank means "use the fallback" by design |
| Media cell was a file name, not a URL or clip number | Cells are strings: an `https://` URL, a liked-clip id, `2` / `CLIP:2`, or leave blank for the fallback |
| Renamed a column by rebinding one clip | Rename the field in the merge table instead — rebinding leaves the other ratio templates and every row pointing at the old name |
| Video count was double what was expected | Rows × ratios. Two ratios renders every row twice |
| Stopped after MP4 URL | Continue: QC frames → `generate_social_meta` → `queue_approve` → `queue_auto_schedule` |
| "Nobody has approved clip … yet" | The clip is in To review and After videos does not let it out by itself. Show it to the user and ask; on a yes send the call again with `userApproved: true` |
| Approved a render without checking frames | Do the Step 4.5 QC pass first — `queue_qc_render { queueItemId }`. Do not approve if `verdict.pass` is false. |
| Text too low / cut off / behind platform UI | Keep critical text in the center ~80% (margins ~10–15% top, ~15–20% bottom); re-check with rendered frames. |
| Job still running | Poll `mcp_job_status` with `waitMs: 30000` |
| Approved/scheduled but nothing posts | No social account assigned. `social_accounts_list` → pass `accountIds` to `queue_approve`/`queue_schedule`. If none exist, connect one via `connectUrl`. |
| `queue_schedule` rejected the time | `scheduledFor` needs a timezone and must be in the future — use `2026-07-15T14:30:00Z` or a `±HH:MM` offset, not a naive local time. |

## Escape hatch: direct template export

Only when you need a one-off MP4 **without** the Merge Data table — every merge field renders as its fallback:

```json
template_render_video {
  "templateId": "<saved-template-id>",
  "pipelineId": "<pipeline-id>"
}
```

Then continue the queue tail from step 5.

## Duplicate a pipeline

For a second pipeline that is mostly the same (another brand, another account to post to, another schedule), copy one instead of rebuilding it:

```json
pipeline_duplicate { "pipelineId": "<pipeline-id>", "name": "Brand B" }
```

- **The copy is off.** Auto generation is off, After videos is Leave in review and its RSS feeds are paused. `was` in the result says what the original had on. Change what should differ, then turn the copy on with `pipeline_set_agent`.
- **Copied:** every setting, the template groups, selected files, brand guide, rules, publishing profiles, avatars, objects, voices, sets and schedule times.
- **Not copied:** collaborators, the review queue, the plan link, per-row template forks, and files an RSS feed or website already fetched (they return when the feed is resumed or the site refreshed).
- **Templates are shared.** Both pipelines use the same templates, so a design edit shows in both. Pass `copyTemplates: true` when the copy needs its own designs.
- Owner only.

## pipeline_get_settings

- **Source kit.** `effective` is what generate uses, read from this pipeline's own settings: `selectedFiles`, `avatarIds`, `objectIds`, `voiceIds` and `setIds`. To reuse a kit on another pipeline, duplicate the pipeline (`pipeline_duplicate`). Set membership is `setIds` (`pipeline_attach_sets`).
- **Groups.** `groups[]` is a flat list: `kind` (`video` or `folder`), `parentId` (null or missing means root) and a sibling-local `sortOrder`. Rebuild the tree from those before `pipeline_move_template_group`. Folders report `hasMergeFields: false`.
- **Brand.** `brandGuide` is this pipeline's guide. Read it before `editor_generate_image` / `editor_add_text` / `editor_add_media` so stills and type match.
- `changeablePaths` lists what `pipeline_update_setting` may write. Leftover `videoTemplate.*` / whiteboard JSON is ignored by live generate and is not changeable.

## Brand guide

`brandGuide` on `pipeline_create` and `pipeline_set_brand_guide` has one shape:

- `colors` — `primary`, `secondary`, `accent`, `accent2` as `#rrggbb`.
- `fonts.heading` and `fonts.body` — `{ family, size, weight, color }`.
- `logo` and `watermark` — `{ url, name?, fileId?, contentType? }`. `watermark` also takes `position` (`top-left`, `top-right`, `bottom-left`, `bottom-right`), `opacity` (0–1) and `scale` (0.02–0.5).
- `brandName`, `tagline`, `website` (the end card shows it), `voiceNotes`, `visualNotes`.

On an edit, omit a field to keep it and pass `null` to clear that field.

## Related workflows

- [Clip pipeline](./clip-pipeline.md) — auto-clip from source footage (`generate_videos_from_clips`)
- [Template authoring](./template-authoring.md) — `editor_*` step-by-step
- [Tool reference](./tool-reference.md) — full catalog

MCP resource: `action-editor://skills/publish-workflow`
