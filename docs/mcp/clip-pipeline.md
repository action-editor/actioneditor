# Clip Pipeline Workflow

End-to-end workflow for auto-clipping source videos, generating shorts, reviewing, and scheduling posts.

## Overview

```
Source → pipeline config → transcribe → clip ideas → generate → queue → schedule/post
```

Documents, photos, and RSS also mint template groups via Auto / `pipeline_plan_from_sources` / Generate Ideas Now (slideshow outline + stills, or AI storyline T2V→I2V). Photos are not inert — leftover stills become album groups and count toward `brandIdeasPerRun`.

A slideshow or an AI video does not start here. Do not ask for `provider` and `fileId`, and do not call `clip_list_ideas`. Draft the slideshow with `slide_plan` (`commit` false): ordered slides, each `bullets`, `text_and_image`, `full_image`, `clip`, or `video`. Show that plan and revise it from the user's answers. A voice can read the slides or explain more than the lines (`narration` `read` or `explain`, `voiceId` a Kokoro id or `clone:<id>`, `karaoke` true for word highlighting, and `spoken` on each slide when explaining). `commit` true builds it, then `generate_run` with `narrateSlides` true and that `voiceId` speaks it. Start AI images and videos with `editor_generate_image` or `editor_animate_image` and keep answering; insert the URL when the job finishes. Then `queue_qc_render` and fix the edit if `verdict.pass` is false. An AI talking video with no slides is `pipeline_generate_ai_content` or `editor_ai_scene`. Read `action-editor://skills/template-components` and `action-editor://skills/ai-content`.

Most steps use **server** tools. Transcription, clip-idea generation, and video rendering use **browser** tools — keep a signed-in tab open. Storyline hops need a Comfy box.

## 1. Discover or create a pipeline

```
pipeline_list          → find existing pipelines: summary rows (id, name, selectedGroup, afterVideos), 25 a page; query filters by name
pipeline_create        → create new pipeline (empty Default group)
pipeline_get_settings  → groups, selectedGroupId, hasMergeFields
pipeline_update_setting → change one setting by dot-path (`outputQuality` is pipeline-wide)
pipeline_set_template_group / pipeline_set_generate_section → assign a wrap template (usually 9:16 + CLIP_SRC)
```

Key settings (use `pipeline_get_settings` first):

- Selected group's assigned templates (`groups[].templatesByRatio`) — those keys *are* the run
- `bulkGenerate.reframe.outputQuality` (pipeline-wide). `reframe.targetRatios` is ignored
- Publishing profiles (`pipeline_set_publishing_profiles`) — drawer source of truth
- AI settings for social copy
- Selected source files

Author a wrap template with a `CLIP_SRC` footage slot (`editor_set_project bindMergeField`). Only the selected group generates; pass `groupId` on `generate_videos_from_clips` / `generate_run` to choose another.

Author captions and a backdrop **on the template** (`editor_add_captions`, a
full-canvas graphics clip). `pipeline_update_setting` rejects leftover
`background.*` and `subtitles.*`. Auto generate karaoke is
`agent.karaokeCaptions` plus `agent.karaoke` style (preset, colors, font) —
word highlighting when the video has clip audio or a generated voice.
Leftover `videoTemplate.*` JSON in a saved pipeline is ignored by live generate.

Configure the Generate section — one whole-video template per aspect ratio **on the
selected group** plus that group's Merge Data table. Liked clips fill a bound footage
slot (usually `CLIP_SRC`) on those templates; they are not stacked as planner bands:

```
pipeline_set_template_group / pipeline_select_template_group
pipeline_set_generate_section   → that group's templatesByRatio + mergeData / clipMatch
```

Author the templates first (`editor_begin` at each ratio → `editor_add_media` fallback
→ `bindMergeField` with `key: "CLIP_SRC"` → `setTiming { length: "source" }` →
`editor_save_template`). See [Publish workflow](./publish-workflow.md).

## 2. Add sources

**From an RSS or Atom feed:**

```
source_add_rss_feed              → subscribe (historyLimit 0–100 on first sync)
source_list_rss_feeds            → cadence, paused, next due, last fetch via
source_check_rss_feed            → manual poll (paused feeds error)
source_update_rss_feed           → pause / resume (resume catch-up has no 100 cap)
source_get_rss_item              → article text + media URL
source_delete_rss_feed           → drop subscription (kit keys unselected)
```

Ingestible audio/video enclosures are copied into storage and selected as `provider: "Rss"` sources. Article text is stored as a text source (not Whisper-transcribed). A scheduled check prefers the owner's idle Chrome extension (residential IP); if that tab is missing, busy, or blocked, the server fetches. When someone gives the chat a new RSS/Atom URL, call `source_add_rss_feed`. A website uses `source_add_website` (`source_refresh_website` later). Both add the new items to Sources. Asking for a video from a website plans that video from the site's pages and images. Show me adds the site if it is new and opens Sources → Websites with that site highlighted. An RSS link does the same under RSS feeds.

**From your library:**

```
folder_browse                    → navigate library folders
source_add_from_url              → import URL into your library
source_upload_url                → upload address in My Files for local files
source_select_for_pipeline       → attach to pipeline (starts no vision index)
queue_set_source_spans           → record which source spans a rendered clip came from
source_index_vision              → poll mcp_job_status; then source_list_objects / source_list_characters
```

**Large files:**

```
source_rechunk                   → split in browser, register as one logical source
```

Both `source_rechunk` and `source_transcribe` stage the whole source on the browser's
disk first, so they check for room before downloading and fail up front — naming what
they need against what is free — rather than dying partway through. Pass `sizeBytes`
when you already know it (the file's host, or a prior listing) so the check works
even when the host refuses a `HEAD`. `folder_browse` does not return `sizeBytes`.

## 3. Transcribe (browser)

```
source_transcribe                → Whisper, word-level timestamps
mcp_job_status                   → poll if handed off
source_get_transcript            → full plain text (`format: "text"`) or `{ text, start, end }[]` (`format: "words"`)
source_edit_transcript           → personal save / apply for everyone / revert
```

Transcription is required before clip ideas. `source_transcribe` only returns a 500-character preview; read or correct the whole transcript with the two server tools above. Personal `save` is only visible to you — clip ideas and search keep using the shared Whisper row until `op: "apply"`.

`source_transcribe` downloads the media, extracts the audio and runs chunked Whisper, streaming progress, and saves the transcript to `external_media_transcripts`. A logical multi-part source (`source_rechunk`) is transcribed part by part into one transcript on the whole source's timeline. Where it runs: the where-jobs-run skill, Transcription.

## 4. Generate clip ideas (browser)

```
ai_load_model                    → warm local AI model (optional: outline + bullets in this tab)
clip_generate_ideas              → LLM detects clips from transcript
clip_list_ideas                  → list persisted ideas with scores (requires provider + fileId)
clip_choose_ideas                → mark liked/unliked by index
clip_edit_bounds                 → extend/trim word-by-word
clip_get_context                 → surrounding transcript words
clip_add_idea                    → add idea manually by word/time range
pipeline_plan_from_sources       → Auto / Now: docs + photos + RSS → slice_* groups
```

`ai_load_model` is for **outline and bullets in this tab**. Auto and Generate Ideas Now also run on the fleet. AI storyline hops need Comfy (`editor_animate_scene`).

## 5. Generate videos (browser)

```
generate_videos_from_clips       → each liked clip × every Merge Data row × every assigned group size
generate_videos_from_csv         → add a CSV as a new merge import, then render it
generate_run                     → render the Merge Data rows (all/one/range)
mcp_job_status                   → poll long renders
```

`generate_videos_from_clips` needs the selected (or passed) group's `templatesByRatio`
already set. Optional `groupId` defaults to `selectedGroupId`. It turns
`clipMatch.expand` to `clips×rows` and drops each liked clip into whichever bound
media field has no URL of its own. With a single blank row that is one video per
liked clip, at every assigned ratio. `generate_run` is the same renderer when the
table already holds URLs or clip numbers (`2`, `CLIP:2`).

Resolution follows `bulkGenerate.reframe.outputQuality` (`pipeline_update_setting`): `720p` for fast previews, `1080p` for social, `1440p` or `4k` for hero content (slower, larger files); `auto` is about 1080p. Bitrate scales with the size, and the encoder is probed up front and steps down when the device cannot encode the size asked for. Progress streams as `{ phase, message, progress }` through reframe → transcribe → timeline → render → queued, and the browser keeps rendering whether or not you poll. `progress` follows the reframe and export percentages, so "Rendering footage 90%" no longer sits at 0.

A composed wrap (footage slide + CTA, the template composed for a clip idea group that had none) plays the whole clip: its footage slide (`S1_CLIP_SRC`) takes the clip and stretches to the reframed footage's length, and the slides after it move back. A hand-authored template with a fixed-length video beside other clips still cuts the footage to that length, and names the stretch a shorter clip leaves empty (`videos[].footageWarning`).

**Render check before the queue.** Each finished file is checked in the tab before it is uploaded or queued: its real duration, a sample of frames, and its sound. A video that came out black for most of its length, has no sound when the clip had sound, or is shorter than its clip (or the slot the template cuts it to), or does not match the length the exporter encoded, is not uploaded or queued. It is listed in the result's `errors[]` with the reason, e.g. `Render … · 9:16: render came out black for the whole video (8 of 8 sampled frames); render has no sound (the audio track is silent); render is 13.1 s, expected 40.6 s (the clip's span)`. `videos[].durationSec` is the measured file length (it used to be the last transcript word's time). The queue item keeps the measurements as `social_meta.render_check`, and `queue_qc_render` holds the file to the same expectations.

## 6. Social copy

`generate_social_meta` is **browser**. The queue/pipeline copy tools are **server**.

```
generate_social_meta             → AI platform-specific copy per clip (browser)
queue_get_social_meta            → inspect saved copy (server)
queue_set_social_meta            → set exact text for all platforms, one platform or one account (server)
queue_set_platform_settings      → post type, privacy, toggles of this clip on one platform (server)
pipeline_set_required_text_rules → mandatory disclaimers/links merged into copy (server)
pipeline_set_publishing_profiles → drawer source of truth for per-account/platform publish settings (privacy, post type, Auto post) + AI copy (server)
pipeline_set_ai_platform_override → per-platform AI tone overrides (server; shown on the platform's card)
```

### Privacy, post type and the other settings of a post

They are put together when the post is sent to the posting service, the later one winning: what the text writer filled in → the pipeline's Publish settings for the platform → the ones for the account (`pipeline_set_publishing_profiles`) → what was chosen on this clip (`queue_set_platform_settings`, or the review card). So a clip nobody chose anything on follows the pipeline, whoever or whatever approved it. When the pipeline's settings cannot be read, nothing is sent. A privacy level the platform does not have is refused, never taken for public.

On Instagram `trialReel: true` posts the reel as a trial reel, shown to people who do not follow the account first. `trialReelShare` says what comes next: `auto` (the default) lets Instagram share it with the followers if it does well, `manual` leaves that to the person in the Instagram app. It works through HighLevel and Upload-Post (`lib/posting/trial-reels.ts`); through a service that cannot post trial reels it goes out as an ordinary reel. Instagram allows it only on a public account with enough followers and refuses the post otherwise; that one is not sent again as an ordinary reel.

### Required text

How `pipeline_set_required_text_rules` rules land in a post:

- **Once per post, in its own field.** A rule names a field (`title`, `description` or `hashtags`) and a platform or account. Its text appears exactly once in that field, and the match ignores case and spacing. A `description` rule goes in `description` (and in `youtube_description` on YouTube). It never goes in `call_to_action`.
- **What is posted.** The post body is the description (or the reviewer's per-account copy), then a line of hashtags. The title is the platform title. `call_to_action` and `youtube_description` are never posted. A `hashtags` rule tag that is already in the caption is not repeated in the hashtag line.
- **Not shown to the model.** The text is added after generation. The model only learns that a fixed line will follow its copy. Hashtags or phrases it builds from rule words the clip never says are removed (for example `#QAretest` from "QA retest rule 3").
- **Saves and posting put it back.** `queue_set_social_meta` and review saves (PATCH `/api/pipeline-queue`) re-apply the clip's rules. The result's `note` / `requiredTextNote` lists what was added back. Posting (`queue_post_now`, `queue_schedule`, auto-schedule) applies them once more to the exact text sent.
- **Titles.** Each title has a platform limit: 100 characters on YouTube and Pinterest, 58 on Google Business, 90 on TikTok (a TikTok video post has no title; only the caption is posted), 100 elsewhere. The model is told the limit, less any required title text. A longer title ends at its last sentence or clause that fits, and is asked for again when it has none. A title is never cut mid-sentence.
- **Grounding.** If the clip's own transcript is empty or no speech, the copy is written from the source transcript over the clip's span. If that is also missing, it is written from the words the video shows (the texts on its own template, then the slides planned for it) after the clip idea's title and summary. That is `lowConfidence` only when those words are fewer than eight, or when they lie over footage whose speech could not be read. The title and summary alone always are. If there is nothing, no copy is written, text that was there stays, and `note` says so: a call to action alone is not what a video is about. Aspect ratios in queue titles ("· 9:16") are removed before the title reaches the model.
- **Little to go on.** Text marked `low_confidence` is never posted by itself: After videos leaves the clip in To review until someone writes General, or the text is written again with more behind it.

## 7. Review queue

```
social_accounts_list             → list connectable accounts (ids) + connectUrl if none
queue_list                       → filter by status (reviewing, approved, scheduled, posted)
queue_approve                    → once the user said yes (userApproved: true): approve + assign social accounts (accountIds)
queue_reject                     → reject and cancel GHL posts
queue_delete                     → delete any status
```

**The user approves.** A clip in review goes out only with their yes: show them the clip and its text, ask, then pass `userApproved: true`. `queue_approve` and `queue_schedule` refuse it otherwise, and `queue_reorder` gives it no time. The exception is a pipeline that posts by itself. See [Publish workflow → Who approves](./publish-workflow.md#who-approves).

**Already on its way.** Where the pipeline posts by itself, a clip can be faster than you. `queue_approve` leaves a clip that has its time as it is and answers `status: "scheduled"` (for other accounts its scheduled post is cancelled, and it waits for a new time). An account gets a clip once: `queue_approve`, `queue_schedule` and `queue_reorder` refuse one that has been posted, is being posted, or whose time has passed. HighLevel does not report back, so such a clip can still read `scheduled`. If one of its accounts never got it, a new time sends it to that account only. To post the same video to an account again, add it as a new clip (`queue_add_video`).

**QC before approving.** A finished render isn't a finished clip. Use `queue_qc_render { queueItemId }` (the NSFW classifier + Qwen layout) and do not `queue_approve` if `verdict.pass` is false. Before any model loads, QC checks the file itself: black for most of the video, silent when the clip had sound, or shorter than the clip's span each fail QC as an issue (`verdict.render.issues`), and the layout model is not loaded for that file (a black file skips the NSFW classifier too). `queue_render_frames` is the manual still-frame alternative. For 9:16, keep critical text in the center ~80% (margins ~10–15% top, ~15–20% bottom for platform UI). See [Publish workflow → Step 4.5](./publish-workflow.md#step-45--quality-control-pass-before-approval).

Call `social_accounts_list` first and ask the user which account(s) to post to; pass the ids as `accountIds` on `queue_approve`. If they have none, share the returned `connectUrl` so they connect one — a clip approved with no account never publishes.

## 8. Schedule and post

```
schedule_get_rules               → read cadence (posts/day, slots, timezone, active days)
schedule_set_rules               → set cadence
queue_auto_schedule              → fill next open slots from rules
queue_schedule                   → schedule a specific time (ISO 8601 WITH timezone, future only)
queue_post_now                   → immediate post via GHL Social Planner
```

Ask the user *when* to post: a specific date/time → `queue_schedule` with e.g. `2026-07-15T14:30:00Z` or `2026-07-15T10:30:00-04:00` (naive/past times are rejected); the next open slot → `queue_auto_schedule`; or right now → `queue_post_now`.

## Example sequence (minimal)

1. `pipeline_list` — get `pipelineId`
2. `source_select_for_pipeline` — attach a source
3. `source_transcribe` → `mcp_job_status` until done
4. Optional: `source_get_transcript { format: "text" }` (or `"words"`) to read it; `source_edit_transcript` to correct it
5. `clip_generate_ideas` → `clip_list_ideas { provider, fileId }` → `clip_choose_ideas`
6. Assign the selected group's `templatesByRatio` (9:16 / 16:9 templates with a `CLIP_SRC` slot)
7. `generate_videos_from_clips` → `mcp_job_status` until done
8. `queue_list` (status: reviewing)
9. QC: `queue_qc_render` on each clip; do not approve if `verdict.pass` is false
10. `generate_social_meta` for each clip
11. `queue_approve` with account IDs and `userApproved: true` (only after QC passes and the user said yes)
12. `queue_auto_schedule` or `queue_schedule`

## Common errors

| Error | Fix |
|-------|-----|
| No connected browser | Open signed-in Action Editor tab |
| Transcribe before clip ideas | Run `source_transcribe` first |
| generate_videos_from_clips refused a ratio | Assign that group's `templatesByRatio` first, with a bound `CLIP_SRC` (or similar) slot on each template |
| "No video was made: …" | A run that makes nothing fails, and the message says what is missing: no file selected on the pipeline (`source_select_for_pipeline`), no clip ideas (`clip_generate_ideas`), none liked (`clip_choose_ideas`), a chosen clip that is not a liked one, or a row that is not in the table |
| `errors[]`: render came out black / has no sound / is N s, expected M s | The render check refused the file and it was not queued. Check the template's footage slot binds `CLIP_SRC` (`template_get`) and the source plays in this browser, then render again |
| Job still running | Poll `mcp_job_status` with returned `jobId` |

See [overview](./overview.md) for auth and [tool-reference](./tool-reference.md) for the full catalog.
