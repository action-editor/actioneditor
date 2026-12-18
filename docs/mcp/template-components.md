# Template components

Use this skill when a weaker model needs to **pick layouts** instead of inventing coordinates or keyframes. A slideshow the user is still shaping goes through `slide_plan` first (commit false, then revise, then commit true). Do not ask for a source file to start that conversation. Slide formats: `title`, `section`, `bullets`, `title_body`, `two_column`, `quote`, `stat` (with `stat`, the big number), `three_up` (three lines as cards), `text_and_image` (`mediaSide` start or end), `full_image`, `clip` (`fit` contain shows the whole frame), `video`, `lower_third`, `text_and_video`, `video_and_image`, `ai_video`, `cta` (with `cta`, the ask). Each maps to one template component kind, so the model never writes geometry. The plan can add a voice: `narration` `read` speaks the on-slide lines, `explain` speaks each slide's longer `spoken` script, `voiceId` is a Kokoro id or `clone:<id>`, and `karaoke` highlights each spoken word. After commit, `generate_run` with `narrateSlides` true and that `voiceId` speaks it. A slide that needs an AI image calls `editor_generate_image`; an AI video calls `editor_animate_image` or `editor_ai_scene`. Those return a running job and the chat stays free for the next question. When the job finishes, put the URL on `mediaUrl` or `videoUrl` and continue the plan. An `imagePrompt` that names one thing in brackets ("[Coin 1] spinning") is a named asset: it is generated once, every slide that names it shows the same file, and commit binds those slides' `MEDIA` slot to one merge key (`ASSET_COIN_1`) so one merge value swaps the picture on all of them. After `generate_run`, call `queue_qc_render` the way publish does before approve, and fix and render again if `verdict.pass` is false. Commit uses the pipeline brand guide (logo, colors, fonts) when `brandGuide` is omitted. If the pipeline has none, ask about a logo (skip is allowed), then colors, then fonts — the chat shows a color picker and font dropdowns, so do not list hex codes or font names. Template components are PowerPoint-style slide masters (zones + named slots + motion recipes). A video is an ordered list of components. `slideshow` is an expander: it plans inner slides, each an atomic kind.

Read this before `template_component_list`, `template_component_pick`, `template_component_compose`, or `template_component_insert`.

Motion graphic kinds (`floating_clip`, `keyword_pop`, `lower_third`, … — `template_component_list { family: "graphic" }`) are a separate family with enum motion knobs instead of recipes: read `action-editor://skills/motion-graphics` (docs/mcp/motion-graphics.md) before inserting one.

## Do not invent geometry

- Pick a **kind slug** from `template_component_list` (`title`, `title_bullets`, `fitted_media_title_captions`, `slideshow`, …). The slugs named anywhere in this document are examples, not the set — there are 25, including `section`, `stat`, `three_up`, `full_bleed`, `footage_lower_third` and `fitted_media`. `template_component_list` is the only complete enumeration.
- Pick a **motion recipe** from that kind’s `motionOptions`, which lists each choice as `id` + `when`. **The override you send back keys it as `recipe`, not `id`, and its params are flat rather than nested under `params`.** Example: `motion: { BODY: { recipe: "sequence_lines", secondsPerItem: 2, enter: "slide-left", stack: "accumulate" } }`. An override written as `{ id: … }` is ignored without error and the slot keeps that kind's own default motion, so a copied catalog entry looks accepted and does nothing.
- Fill **named slots** (`TITLE`, `BODY`, `MEDIA`, `CLIP_SRC`, `CAPTIONS`, …). `BODY` accepts markdown / newline bullets (capped at 8). `MEDIA` accepts one URL or an array (capped at 8).
- Never pass x/y/w/h or raw keyframes.

## Workflow

1. `template_component_list` — kinds, slots, `motionDefaults`, `motionOptions`.
2. Optional `template_component_pick` — deterministic scene list from source hints (long PDF → `slideshow`; 3+ bullets → `title_bullets`; 5 images → `media_sequence`; mismatched footage → `fitted_media_title_captions`).
3. Two sources → **two** `slideshow` scenes (duplicate the component, different `SOURCE`).
4. `template_component_compose` with `ratios: ["9:16", "16:9"]` (one master per ratio, not one canvas stretched). When `pipelineId` + `groupId` are set, the group keeps those scenes and marks each size auto-update. Then `pipeline_set_generate_section` / `generate_run`.
5. A later missing size: `pipeline_adapt_ratio` (or Save on an auto-update master / Make in the Generate tab). Do not assign only 9:16 and expect `pipeline_set_generate_section` to invent 16:9.
6. Or, in an open editor tab, `template_component_insert` `{ kind, values?, motion?, atTime? }` — same recipes, clips land on the current template. Each piece is its own undo step.

## Compose body

```json
{
  "ratios": ["9:16", "16:9"],
  "name": "Q3 recap",
  "scenes": [
    { "kind": "title", "values": { "TITLE": "Q3 recap" } },
    {
      "kind": "slideshow",
      "values": { "SOURCE": "…chapter 1…", "MEDIA": ["https://…/a.jpg"] },
      "expand": { "slideCount": 5, "includeTitleSlide": false }
    },
    { "kind": "footage", "values": { "CLIP_SRC": "https://…/clip.mp4" } },
    { "kind": "cta", "values": { "TITLE": "Subscribe", "CTA": "…" } }
  ],
  "narration": { "enabled": false },
  "sceneTransition": "crossfade"
}
```

Compose flattens expanders first. Inner title/outro slides default **off** when a neighbor already covers those roles. Merge keys are namespaced (`S1_TITLE`, `S2_BODY_LINE_1`). Fallbacks are baked in so the canvas is watchable; `generate_run` can still swap a row.

`narration.enabled` stamps `AI_VOICEOVER`. Compose places lines with a ~2.5 words/s estimate. Generate measures the real voice and moves each line to the word that says it (Whisper when it is up, otherwise that word's share of the measured duration). A clip's `fromSec`/`toSec` trims the source: the file starts at `fromSec` and plays for `toSec - fromSec`.

## Motion recipes (text)

| id | when |
|---|---|
| `all_at_once` | titles and short labels |
| `stagger_lines` | fast line build (`unit: "line"`, stagger ~0.25s) |
| `sequence_lines` | 3–6 bullets; wait ~2s per line; accumulate = N text tracks |
| `alternate_lr` | kinetic bullets, left then right |
| `with_speech` | narration on; line starts follow the spoken words |

## Motion recipes (media)

| id | when |
|---|---|
| `hold` | single still or clip |
| `ken_burns` | one photo that should feel alive |
| `sequence` | 3–8 photos in one zone |
| `crossfade` | photo slideshow (same track, overlap) |
| `alternate_push` | left, then right, then fade |
| `cover` | matching-ratio footage, crop-to-fill |
| `contain` | mismatched ratio, letterbox/pillarbox |

Fitted-media kinds force `contain`. Title sits in the leftover bar (2–3 lines); karaoke captions sit in the opposite bar.

When Auto karaoke captions will actually be drawn on a scene (or the kind has a `CAPTIONS` slot), authored text is nudged above the bottom caption band. If that scene will not have captions, title / body / CTA may still use the lower frame.

## After compose

Assign the returned `templatesByRatio` on the selected group (`pipeline_set_generate_section`), then `generate_run`. Do not jump to `template_render_video` for a pipeline run. `editor_save_template` of a new canvas also fills other pipeline sizes on that new group; `pipeline_set_generate_section` with a one-ratio map does **not**.
