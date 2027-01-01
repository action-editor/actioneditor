# Template Authoring Workflow

Stateful, one-operation-at-a-time template authoring in the connected browser editor. Build an OpenReel template edit-by-edit (persisted as ShotStack-shaped edit JSON), verify with preview renders, then save.

**Requires:** signed-in browser tab. All `editor_*` tools are **browser** runtime.

If the open pipeline has a brand guide (`pipeline_get_settings` → `brandGuide`),
use those fonts and colors on `editor_add_text` / `editor_set_text`, and place
the logo or watermark with `editor_add_media`. Image generation appends the
guide automatically when the pipeline is open.

Turning an uploaded still into a template group is a different path. Read
[Image to template](./image-to-template.md) first. The model names slots. It does not
invent coordinates.

## Mental model

- `editor_begin` starts a **fresh** project (empty canvas)
- `editor_open { templateId }` loads a **saved** template into the same store (does not create a new project)
- Each subsequent `editor_*` call mutates the same in-browser project while the tab stays open
- `editor_state` / `editor_get_clip` inspect current timeline
- `editor_render_preview` exports a still image at a time — use to verify
- `editor_save_template` persists as a re-editable template. Without `templateId` it saves onto the template this session opened (`editor_open`) or last saved, so saving again updates the same template instead of adding another; a fresh `editor_begin` project creates a row on its first save (in a tab with the editor open, the editor makes that save itself a few seconds after the first change). `asNew: true` makes a new row and leaves the opened one alone; `templateId` names a row to overwrite (clone builtins first with `template_clone`). The result says which happened in `saved` (`created` or `overwrote`). A save over a version someone else saved since this session loaded it (the user's open editor, another session) is refused: `editor_open` it again, save `asNew`, or pass `force: true` to overwrite. Pass `pipelineId` so Save attaches a group — a canvas that is never saved onto a pipeline is invisible in the app.

### One session per template

Each template is its own editor session, shown as a tab. `editor_begin` and `editor_open` return `sessionId`. Later `editor_*` calls bind to the session this connection already holds, so two agents on one API key do not write into each other's timelines. When more than one template is open, pass that `sessionId` (or the `templateId`) so the call cannot be ambiguous.

A session that sits idle is saved and hibernated. The next edit wakes it and loads the template again — you do not start over. One that was never saved becomes a template of its own name on its pipeline, beside the one the pipeline generates from. Until then it lives only in the realm that holds it; if that realm is gone, the call says so and you `editor_begin` again. `editor_save_template` is still the durable checkpoint: `editor_state` returns `unsavedEdits: true` while edits exist only in the session. If the template was saved elsewhere meanwhile, the idle save keeps the newer save and files this session's edits as a new template "{name} (unsaved edits)" in Unfiled.

## Hard rule: visual media must be on the timeline

Hook text / captions alone are **not** a finished clip. After every `editor_add_media` (and before `editor_save_template` or any generate):

1. Call `editor_state`
2. Require `hasFootage: true` — `videoClipCount >= 1` for a video build, or `imageClipCount >= 1` for an image/slideshow build. Images land on a `type: "image"` track, so a finished slideshow legitimately reports `videoClipCount: 0`
3. If `warnings` is present or `hasFootage` is false — **stop**. Re-add media when the tab is idle (do not save text-on-black)
4. Sample `editor_render_preview` at a **mid** timestamp (not only `0`) and confirm real footage, not a black plate

`{ ok: true, clipId }` from `editor_add_media` is not enough — the editor host or a generate run can wipe the shared store right after a successful add.

## Step-by-step authoring

### 1. Begin project

**Ask which pipeline first.** `pipeline_list` (or `pipeline_create` if they want a new one), then pass that `pipelineId` on `editor_begin`, `editor_save_template`, and `template_author`. A headless worker has no Generate tab selected, so Save will not auto-attach unless you pass the id or the open editor already has one selected. `template_author` adds the new template as a template group on that pipeline and fails if neither is set. Do not tell the user the video is done until `editor_save_template` returns a `pipelineId` (already on a pipeline); if `nextStep.tool` is `pipeline_list`, the template is unfiled.

```
editor_begin
  name: "My Template"
  pipelineId: "<from pipeline_list>"
  ratio: "9:16"                # the shape; implies the orientation
  resolution: "4k"             # 720p | 1080p | 1440p | 4k (short side), default 4k
  orientation: "portrait"      # optional; contradicting `ratio` is an error
  background: "#000000"        # optional solid hex
```

Or `platform: "tiktok"` instead of a ratio, or `width`/`height` for an exact
off-preset canvas.

**Settle the size before you build.** The canvas is fixed here and every later
position is a fraction of it, so a wrong guess about portrait-vs-landscape is a
rebuild rather than a setting to change. Three things decide it — aspect ratio,
orientation, resolution — and they overlap, so a request can contradict itself.

- Unsure what the user meant? Call **`video_format_resolve`** first: it takes any
  mix of `ratio` / `orientation` / `resolution` / `width` / `height` / `platform`
  and returns exact pixels, or the question to ask with suggested answers. With
  no arguments it lists every supported combination with its pixel size.
- **Ask where it's going, not what ratio they want.** "YouTube Shorts" settles the
  shape and the resolution at once (9:16 at 4k). That's a question people can
  answer; "what aspect ratio do you want" often isn't. Unanswered, the size
  resolves to 9:16 at 4k — pass a lower `resolution` for a faster render.
- `editor_begin` rejects contradictory input (`16:9` + `portrait`) instead of
  picking a winner, and returns a `format` block naming anything it had to
  assume. If that block carries `askUser`, ask — don't let 9:16 at 4k stand by
  default just because nobody objected.

### 2. Inspect state

```
editor_state              → tracks, clips, timing
editor_get_clip           → full Inspector detail for one clipId
```

### 3. Add content

```
editor_add_track          → explicit track (most add_* auto-create); index 0 = front
editor_add_media          → image/video/audio from URL
editor_add_text           → text clip (position 0..1 of the canvas; scale multiplies its size)
editor_add_svg            → raw SVG markup
editor_add_lottie         → Lottie/Bodymovin animation (url, mediaId or inline JSON), seeked per frame
editor_generate_image     → worker still from a prompt: Qwen-Image on a ComfyUI box (to change a picture, use editor_compose_image)
editor_compose_image      → worker still: Qwen-Image-2.1, else Qwen-Image-Edit-2511. keepScene defaults true
editor_ai_image           → generated still that keeps its recipe (t2i / i2i / compose)
editor_photo              → layered photo edit, then export into the library
editor_compare_media      → face keep/discard vs a reference
editor_generate_portrait  → photo + script → talking head (persist recipe; fps 8–30 default 12)
editor_animate_image      → still → short clip (or use editor_ai_scene / editor_animate_scene for Wan)
editor_ai_scene           → timeline wrapper: hops that move as one block (prefer this on an open canvas)
editor_generate_mesh      → worker TRELLIS character GLB (Mixamo rig + speech/idle face morphs) → editor_add_presenter
editor_generate_product_mesh → worker TRELLIS packshot (no Mixamo) → editor_add_object3d
editor_animate_scene      → worker Wan 2.2 14B I2V (walk) or T2V (`backend: t2v`) for silent scenes; with `script`/`cast` Wan 2.2 S2V (motion + lip-sync in one pass, needs the start still) — 2D, not the 3D rig. ~5s motion per clip (81 frames); continueFrom last frame to chain. talking hop typically 16–21 min GPU on a 3090 (do not pass Chrome instanceId). ratio 16:9 / 9:16 / 1:1 under 832×480 cap. Do not raise generate size for sharpness.
editor_upscale_video      → worker Real-ESRGAN (Video2X sidecar) 2×/4× after Wan unloads. Pass the scene url. 832×480 → ~1664×960 in ~1–2 min.
editor_add_sound          → built-in music + SFX catalog: say what it is to sound like, no id is needed
editor_add_scene3d / editor_add_object3d → live Three.js world (metres). Prefer op:'take' for corners; op:'speech' for existing audio
editor_add_shape          → rectangle/circle/ellipse/triangle/arrow/line/polygon/star, or an emoji
editor_add_captions       → word-timed karaoke captions (explicit words or plain text)
editor_captions_from_audio → Whisper STT from existing clip (best-effort)
editor_captions_io        → import/export SRT, edit or restyle individual cues, take them along with clips that changed (retime)
editor_add_voiceover      → narration voiceover (Kokoro / clone) + auto karaoke captions, NO presenter
editor_add_presenter      → AI presenter/avatar narrates script — voice + on-screen character
editor_add_particle       → particle effect on clip (best-effort)
editor_add_marker         → label a point on the timeline (chapters, beats, cues)
```

**Layer order.** `editor_state` lists tracks front to back: `tracks[].index` 0 is
the front (the timeline's top row) and higher indexes sit behind it. A tool that
makes a track for its clip puts that track at index 0, so the newest layer is in
front; `editor_add_track` does the same unless you pass `position`. A duplicate
(`editor_edit_clip` `op: "duplicate"`) gets a new track directly in front of its
original. To move a
layer, use `editor_edit_track` `op: "reorder"` with `position` (0 = front). Three
things ignore the order: a `background` track is drawn behind everything wherever
it sits, captions are drawn over everything, and an adjustment layer grades the
whole frame.

**Captions & narration (encouraged for social).** Short-form clips retain better with on-screen captions and/or narration. Offer these to the user:

- **Karaoke captions** → `editor_add_captions` (pass explicit `words:[{text,start,end}]` for tight sync, or plain `text` + `start`/`duration` to auto-distribute; `animationStyle:"word-highlight"` for karaoke).
- **Voiceover only** → `editor_add_voiceover` (TTS narration audio + Whisper-aligned karaoke captions by default, no visible presenter).
- **Presenter/avatar** → `editor_add_presenter` (adds a talking character on screen too).

**Voiceover (`editor_add_voiceover`).** Use it to narrate a slideshow or deck, or to
put a voice on a social clip. Pick the Kokoro voice with `voiceId` (default
`af_heart`) after auditioning with `ai_list_voices` + `ai_preview_voice`; `speed`
is 0.5–2. Caption word timing is Whisper-aligned to the TTS audio by default,
which matches Kokoro's pacing; `transcribeForSync: false` is a faster even split.
The caption **text** is always your script — Whisper supplies timing only, so an
unusual name it mishears is still spelled the way you wrote it. Adding captions
replaces any existing caption tracks and subtitles (the result's
`clearedCaptionCount`), so stale source-transcript karaoke cannot drift against
the new narration; `captions: false` is voice only. Model load, synthesis,
Whisper sync and upload take a while: progress is streamed and a long job comes
back as a running job to poll with `mcp_job_status`.

**Presenter (`editor_add_presenter`).** It synthesizes the script with Kokoro,
bakes a talking-presenter video, and inserts three synced layers — the presenter
video on the top presenter track, the narration audio, and karaoke captions — and
saves the config so it round-trips and can be re-edited in the Inspector.
`mode: "talking-object"` (default) builds a 2.5D puppet from an AI subject
(`talkingObjectSubject`, e.g. "a friendly robot mascot") or an uploaded character
(`talkingObjectSource: "upload"` + `uploadedCharacterUrl`); `mode: "avatar"` uses a
3D VRM/GLB (`avatarPresetId` or `avatarCustomGlbUrl`). A TRELLIS mesh from
`editor_generate_mesh` has puppet lips and no teeth. `position`
(corner/side/center/full) and `size` (0..1) place it. The bake is transparent and
composites over whatever is beneath it: the alpha is packed into the frames,
since no browser encoder has an alpha channel. `background` (default `#0b0b12`) is
only the card colour for the rare browser that cannot pack it — leave it unset
unless you want a picture-in-picture card. Model load, WebGL bake and upload are
slow; heartbeats keep the job alive and a long one returns a running job to poll.
Two characters talking in one shot is `placement: "in-scene"`, one call per line —
see `action-editor://skills/scene3d`.

**Character meshes.** `editor_generate_mesh` has no in-browser path. On the
worker it runs TRELLIS (v1) on the source still (not the upscale: low-res plus
watertight gives the better silhouette), cuts the subject out (MediaPipe's person segmenter onto a plain
backdrop, then a colour key) on a
black plate as for objects, caps small cracks except the mouth (left open
for visemes), splits fused inner legs so a walk does not stretch the calves,
seals each leg, shrinks the TRELLIS hair helmet and armpit webbing, then paints
the Real-ESRGAN still onto the TRELLIS charts (islands off). The rig is the
worker's built-in Mixamo-named biped, and the morphs sit on the actual mouth,
not the neck.
Packshot tools skip Mixamo and visemes. HighLevel rejects `.glb`, so the durable
file is the worker URL filed on the avatar. In the result, `visemeMorphs` is the
five speech names present and `faceMorphs` the full baked set; mouth morphs
drive lip-sync, idle blink and smile run separately, and the skeleton drives
idle, walk and head turns.

**Caption size follows the canvas.** Karaoke `fontSize` is in **canvas pixels**. When you omit it, `editor_add_captions` / `editor_add_voiceover` / `editor_captions_from_audio` default to ~**4.4% of the shorter side** (≈ **48px at 1080p**, ≈ **96px at 4K**). A size under 4% of the shorter side is replaced by that default and reported as `fontSizeCorrected` in the result, so `fontSize: 24` on a 4K project comes out at ~96px. If you set `fontSize` yourself, scale with resolution the same way (roughly double 1080p sizes for 4K). Verify with `editor_render_preview` at export size before saving.

**Generating and editing images.** `editor_generate_image` is the same path as
the editor **Generate Image** window. It always runs Comfy Qwen-Image on a box
with `comfy_txt2img=pass` (strong text-in-image) and waits for one; nothing is
drawn in the browser tab. A plan without AI generation is refused once its free
credits are spent. `editor_compose_image` is worker-only and waits
for `comfy_image_edit=pass`. It prefers Qwen-Image-2.1 when that bundle is on
disk, otherwise Qwen-Image-Edit-2511. `keepScene` defaults to true: edit the
person at the photo's size, then outpaint or redraw the background. Pass
`keepScene: false` for one full-frame edit; a sit / lie / stand-up pose change
is refused only on that full-frame edit. `removeBackground: true` saves a
transparent PNG of the salient foreground. `seed` (1 to 4294967295) repeats a
result with the same inputs; omit it for a new picture each time. With `count`,
each next still takes the next seed. The prompt is saved
(`ai_list_image_prompts`) and attached to each keeper. Keepers land in this
account's My Files. Pass `saveToLibrary: true`
to also add them to the library; optional
`folderId`, otherwise folder **Generated**. Use a kept `url` as `startFrameUrl` /
`endFrameUrl` on `avatar_expand_clip`.

`editor_generate_image` draws from the prompt alone. To change a picture you
already have, or redraw it in a new style, call `editor_compose_image` with
that picture in `images` and the result you want as the prompt. A call that
passes `initImage` or `restyle` to `editor_generate_image` is refused with that
advice.

The still is Qwen-Image fp8 on the worker (20 steps). `provider: "chrome"` is
read as no choice and goes to Comfy.
`count` runs that many generations one after another. the NSFW classifier runs before any
Storage upload: exposed genitals or anus are discarded with no URL; mid-confidence
exposed breasts (swimwear, cleavage) and lingerie or implied nudity are kept as
`nsfw:true`; a high-confidence breast hit still fails unless a covered-breast
detection is similar or stronger. Child-related prompts are rejected. My Files is
the account's HighLevel storage. With `removeBackground`, a failed matte keeps the
opaque still.

### 4. Style and animate

```
editor_set_props          → transform, alignment, blending, 3D, emphasis — and pipPreset
editor_set_text           → restyle an existing text clip (typography, stroke, shadow, spacing, runs: words in their own style)
editor_set_effects        → filter chain, colour grading, 3D LUT, chroma key, background removal
editor_set_mask           → mask a clip (shape or bezier, feather, expansion, invert)
editor_set_crop           → crop by its edges or to a ratio, or autoReframe to follow the subject into a new ratio
editor_set_speed          → base speed, reverse, speed ramps, freeze frames
editor_set_audio          → volume, pan, fades, EQ/compressor/reverb/delay, automation, ducking
editor_auto_edit          → cut silence, detect beats, split or sync to the beat
editor_track_motion       → track an object, then pin a clip to it so it follows
editor_set_transition     → entry/exit presets (text vs media differ)
editor_set_keyframes      → raw keyframes (text, media, **and graphics**)
editor_set_motion_path    → waypoint-based motion (text, media, and graphics)
editor_animate_text       → text animation presets
```

**Words in their own style.** `runs` on `editor_add_text` / `editor_set_text` styles some words of a title differently from the rest, in the same clip: colour, weight (`bold`), `italic`, another `fontFamily`, a bigger or smaller `fontSize`, `underline`, `strike`, `highlight`. Name the words with `match` (exact text; `occurrence: n` or `"all"`) or with `start`/`end` offsets:

```json
{ "text": "Save time, save money", "runs": [{ "match": "time", "color": "#ff5a1f", "bold": true }, { "match": "money", "fontFamily": "Lora", "italic": true }] }
```

On `editor_set_text`, `runs` replaces the clip's word styles (`[]` or `null` clears them). Changing only `text` keeps them on their words where it can. Prefer one clip with runs to several clips placed side by side: it wraps, centres and animates as one title.

**Note:** Graphics clips take keyframes and motion paths too, but their position keyframes are 0..1 of the canvas like text, where media's are pixels from the centre (pass `units` to write either; see [Position and scale](#position-and-scale)). `editor_set_transition` is the preset in/out path, not the only way to animate SVG.

**Taking something off again.** `editor_set_transition` with `type: "none"` and both clips of the cut removes the transition between them; `entry: "none"` or `exit: "none"` removes how one clip or title comes in or goes away and leaves the other side. `editor_set_keyframes { clipId, keyframes: [], clear: ["scale.x", "scale.y"] }` ends a zoom (add `"position.x"`, `"position.y"` for a pan) and leaves entrances and exits. `editor_set_text` takes `null` for `shadowColor`, `strokeColor` and `backgroundColor`. The first two answer with an error when there was nothing of that kind to take off, so do not report a removal then. To change only how long something takes, say `"same"`: `type: "same"` for a cut, `entry: "same"` or `exit: "same"` for one side, with the new `duration`.

**Motion tracking.** Two calls: `editor_track_motion { op: "track", clipId, x, y, width, height }`
analyses the clip, then `{ op: "attach", elementId, offsetX, offsetY }` pins another clip to
the resulting path. The region is in **source pixels of the video**, not canvas fractions —
read the media's `width`/`height` from `editor_get_clip` first. It has to be a region with
visible detail; a patch of sky or a plain wall has nothing to lock onto, and the call says so
instead of returning a path that doesn't follow anything. Use `algorithm: "face"` when the
subject is a face: it re-detects every frame, so it can't drift and it survives the subject
turning away and back. Tracking decodes every frame, so it is long-running and `maxSeconds`
(default 10) is the cost control. Check `averageConfidence` in the result before attaching —
below about 0.5 the path drifted and pinning to it will look wrong — usually the region was
too small (under about 24 px), too flat, or the object left the frame. `smoothing` of 2–4
frames removes jitter without visibly lagging. Tracks are saved with the project, so analyse
once and attach as many clips as you like afterwards.

`attach` takes any clip that is on screen together with the tracked part: text, a shape, a
drawing, a picture, footage, a Lottie. Its centre rides on the object's, through the footage's
own crop, fit, zoom and speed. `offsetX`/`offsetY` set it beside the object, in canvas pixels,
and `applyScale` / `applyRotation` (both on by default) make it grow and turn with the object;
`follows` in the result says which of the three the object's path gave it. The path is written
on the pinned clip as keyframes, in place of its own position keyframes, so attach it again
after moving or trimming either clip. A new canvas size, and a new crop, fit, place or zoom of
the footage, take the pinned clip along by themselves. `detach` puts it back where it was.

**Picture-in-picture.** `editor_set_props { pipPreset: "bottom-right" }` sets position
and scale together — corner scale is 0.3 with a 0.35 offset from center, plus the four half-canvas splits,
`center-small`, `center-medium` and `fullscreen`. Pass `x`/`y`/`scale` alongside it to
adjust from there. This is the layout to reach for when putting a talking head over a
screen recording.

**Blending and 3D (`editor_set_props`).** `blendOpacity` takes 0..1 or 0..100.
Blend mode, blend opacity, transform, alignment, opacity, emphasis and 3D rotation
all render in exported stills and video, and 3D renders the same in the preview as
in the export: `rotateX` / `rotateY` foreshorten the layer (cosine), `rotateZ`
rotates it in-plane, and `perspective` is the camera distance in pixels. A smaller
`perspective` magnifies a rotated layer, because part of it is nearer the camera,
and it does nothing without a `rotateX` / `rotateY` (as in CSS). There is no
vanishing-point or trapezoid distortion.

**Effect parameters (`editor_set_effects`).** `effects` is the filter chain, applied in
the order given, as `[{ type, params, enabled? }]`, e.g.
`[{ "type": "contrast", "params": { "value": 1.2 } }, { "type": "vignette", "params": { "amount": 40 } }]`.
It replaces the clip's chain unless `replaceEffects: false`. Param names and ranges:

| type | params |
|---|---|
| brightness, temperature, tint | `value` -100..100 |
| contrast, saturation | `value` 0..2 |
| hue | `rotation` -180..180 |
| blur | `radius` 0..100 |
| sharpen | `amount` 0..200 |
| vignette | `amount` 0..100, `midpoint` 0..1, `feather` 0..1 |
| grain | `amount` 0..100, `size` 0.5..5 |
| tonal | `shadows` / `midtones` / `highlights` -1..1 |
| shadow | `offsetX`, `offsetY`, `blur`, `opacity` 0..1, `color` |
| glow | `radius`, `intensity` 0..3, `color` |
| motion-blur | `angle` 0..360, `distance` 0..100 |
| radial-blur | `amount` 0..100, `centerX` 0..100, `centerY` 0..100 |
| chromatic-aberration | `amount` 0..50, `angle` 0..360 |

A LUT is `{ cube: "<text of a .cube or .3dl file>" }` (`.3dl` is sniffed from the text) or
`{ url }`; several 64³ cubes will exceed the template save limit, so prefer 33³. Chroma key
fields you leave out take the green-screen key (`#00ff00`, tolerance 0.3, edge softness 0.1,
spill suppression 0.5). The result's `segmentationMethod` tells a real ML matte
(`mediapipe`) from the low-accuracy fallback (`heuristic`).

**Audio chain (`editor_set_audio`).** `effects` is the DSP chain, applied in order, and
replaces the clip's chain unless `replaceEffects: false`. Params:

- `eq` — `bands: [{ type: lowshelf|highshelf|peaking|lowpass|highpass|notch, frequency: 20..20000, gain: -24..24 dB, q: 0.1..18 }]`
- `compressor` — `threshold` -60..0 dB, `ratio` 1..20, `attack` 0..1 s, `release` 0..1 s, `knee` 0..40
- `reverb` — `roomSize`, `damping`, `wetLevel`, `dryLevel`, each 0..1
- `delay` — `time` 0..2 s, `feedback` 0..0.95, `wetLevel` 0..1
- `noiseReduction` — `threshold` -80..0 dBFS, `reduction` 0..1. A broadband cut weighted
  toward the low bands where hum and rumble sit, so it cleans up room tone on a talking
  take; it is a fixed curve, not a gate, which is why there is no attack or release.

A clean-up chain for a talking take:
`[{ "type": "noiseReduction", "params": { "reduction": 0.4 } }, { "type": "eq", "params": { "bands": [{ "type": "highpass", "frequency": 90, "gain": 0, "q": 0.7 }] } }, { "type": "compressor", "params": { "threshold": -18, "ratio": 3 } }]`.
`ducking` decodes the whole trigger track, so it is slow and may come back as a running
job; it writes the volume envelope, so it wins over a `volumeAutomation` in the same call.

**Speed ramps (`editor_set_speed`).** `keyframes` are speed points measured from the
clip's start, e.g. a slow-motion dip:
`[{ "time": 0, "speed": 1 }, { "time": 1.5, "speed": 0.25, "easing": "ease-in-out" }, { "time": 3, "speed": 1, "easing": "ease-in-out" }]`.
Changing speed resizes the clip on the timeline (10 s at 2x becomes 5 s).

### 4b. Rearrange the timeline

```
editor_edit_clip          → one op per call, via `op`:
                              delete / rippleDelete  leave a hole, or close the gap on that track
                              split / duplicate      cut at a time, or copy in place
                              move / trim            reposition, or change in/out points
                              trimToPlayhead         trim head or tail to a time
                              slip / slide / roll    adjust source, neighbours, or the shared cut
                              separateAudio          detach a video's audio to its own track
                              copy / paste           across tracks
                              setVolume / setPan     clip fader and stereo position
                              nest                   group clips into a compound clip
                            delete, rippleDelete, setVolume and setPan take several clips
                            in one call: clipIds, one undo step, all of them or none
editor_edit_track         → one op per call, via `op`:
                              delete / rename / reorder
                              lock / hide / mute / solo   (pass enabled:false to undo)
                              setVolume / setPan          track fader and pan
                              addAdjustmentLayer          grades the whole frame
```

```
editor_set_project        → one op per call, via `op`:
                              updateSettings   canvas ratio/orientation/resolution, or width/height, plus fps
                              rename           the project's name
                              bindMergeField   bind a text or media clip to a {{ KEY }} (`key`, not mergeKey)
                              setTiming        length source|fill|fixed and anchor start|end|after
                              listMedia        the in-project library, and which clips use each item
                              renameMedia / replaceMedia / deleteMedia
```

Both are single undoable steps, so `editor_history` reverses exactly one op.

`listMedia` and friends manage the **in-project** media library — the account-wide
Sources library is `folder_browse` / `source_delete`. `replaceMedia` fetches a URL into
the same media id, so clips already on the timeline pick up the new content.
`deleteMedia` refuses while clips still use the item unless you pass `force: true`.

**Resizing the canvas is not free.** `updateSettings` rescales text and graphics to
keep the layout, so choose the aspect ratio in `editor_begin` and only resize
deliberately. When you do, name what's changing rather than computing pixels —
`ratio: "16:9"`, `orientation: "landscape"` or `resolution: "4k"` — and the half you
leave out is carried over from the current canvas.

**Which shift do you want?** `move` changes only this clip's start time. `slip`
keeps the clip where it is and changes which part of the source plays. `slide`
moves the clip and absorbs the difference into its neighbours. `roll` moves the
cut between two adjacent clips, leaving the pair's total length unchanged.

**Which delete do you want?** `delete` removes the clip and leaves a hole — later
clips stay at their times. `rippleDelete` removes the clip and pulls every later
clip on **that same track** left by the deleted duration, so the hole closes.
Other tracks do not move, so a caption or B-roll on another lane can fall out of
sync. Use `delete` when you want to keep timing; use `rippleDelete` when you are
cutting something out of a sequence. After `rippleDelete`, later clips on that
track have new start times — re-read `editor_state` before addressing them.

**Captions do not go along with a clip** that is moved, trimmed, copied or played
at another speed. Say afterwards where each stretch is heard now:
`editor_captions_io { op: "retime", parts: [{ from: 0, to: 6, start: 0, end: 3 }] }`
for a first clip of 6 s that plays twice as fast. The words keep their place in
it, a stretch without `start` and `end` loses its captions, one that is named
twice has them twice, and what is in no part stays. Do it before you cut out the
time that is left over with `rippleDeleteRange`, which takes the captions in it away.

To take a stretch of **time** out of the whole video, use `rippleDeleteRange`
with `start` and `end` in seconds (no `clipId`). Every track moves together:
clips inside the range go, clips across an edge are cut at the right source
point, a video or audio clip lying across the whole range becomes two clips (the
second one's new id is in `cut[].newClipId`), and captions, markers, keyframes
and volume/pan automation follow. An image, text or shape across the range just
gets shorter. A transition stays while both its clips survive and is removed
(listed in `transitionsRemoved`) with a clip the range removes. It is one undo
step. A locked track with content after `start` refuses the whole edit and is
named in the error: unlock it, or pass `trackIds` to cut only some tracks
(markers then stay put). The background is re-fitted afterwards. In the editor
the same edit is the clip menu's "Ripple Delete All Tracks", which removes the
time that clip covers, and Alt+Shift+Delete, which removes the time the selected
clips cover.

**Trimming a sharpened clip.** A clip that export prepare upscaled holds only the
slice that was cut from the original, so a `trim` can ask for footage the file does
not contain. Without `extend: true` the op returns `{ ok: false, needsExtend: true }`
with the available and requested lengths and changes nothing; with it, a wider window
is cut from the long parent and upscaled on a GPU box (minutes) before the trim lands.

### 4c. Undo, redo, and reading what changed

```
editor_history            → one op per call, via `op`:
                              list           every edit in the order it was made
                              undo / redo    steps: N history entries (default 1)
                              snapshot       name: "before the CTA rewrite"
                              listSnapshots  the named points you can go back to
                              restore        snapshotId, or index from `list`
```

Your edits and the user's are recorded identically, so `list` is the honest answer
to "what changed?" — including edits made in the tab while you were working. Each
row carries a timestamp, a description, whether it is still applied, and which one
is the current position. Three things to know when reading it:

- **One call is one step**, whatever it changes and however soon the next call comes.
  Only what takes a while (a file, a narration, an AI job) can be several.
- **A grouped edit is one entry.** `editor_auto_edit { op: "cutSilence" }` may touch
  forty clips and still counts as a single `steps`, labelled "Cut silence".
- **`source: "clip"`** marks an edit to something that lives in an engine rather
  than on the timeline — a title, shape, SVG, sticker, mask, speed ramp, or the
  marker and caption lists. It is a different stack internally, but the same
  chronology, so indices and `steps` cross both.

Prefer undo over rebuilding. If a styling pass went wrong, `undo` puts back exactly
what was there; re-applying by hand rarely does. Take a `snapshot` before anything
speculative — a restyle sweep, a reframe, a bulk caption change — and `restore` if
it doesn't land. Nothing past the target is destroyed by a restore: it stays
redoable until your next edit replaces that future.

### 5. Verify

```
editor_state              → must show hasFootage (videoClipCount >= 1 for video, imageClipCount >= 1 for slideshows)
editor_render_preview
  time: 2.5               # seconds into timeline (also sample mid-clip, not only 0)
  hideCaptions: false      # optional
```

Returns a public image URL. Repeat after major changes, and sample **several** timestamps — the opening title, each slide/segment, **mid-transition** (text can be cut off while animating), and the **final CTA** — not just `time: 0`. For vertical output, render at the export size (e.g. `1080×1920` via `template_render_image` width/height) so you see what the phone will show. Text-only frames on a black background usually mean the video clip was never on the track (or was wiped) — fix with `editor_add_media` + `editor_state`, do not proceed.

### Mobile safe area (vertical video)

Platform UI (captions, handle, buttons, "comment below" chrome) overlaps the top and bottom of 9:16 video. Keep **all critical text within the center ~80%** of the frame: reserve roughly **10–15% at the top** and **15–20% at the bottom**. Put titles below the top margin and CTAs above the bottom margin. Verify this on rendered frames before saving/approving — text that looks fine on a wide canvas often ends up too low or clipped once reframed to vertical.

### 6. Save

```
editor_save_template
  pipelineId: "<same pipeline>"
```

Returns `templateId`. If a pipeline is selected (or you passed `pipelineId`), Save attaches a new group automatically and the result carries that `pipelineId`. The chain ends there: `nextStep` has no `tool`, and `generate_run` is in its `alternatives` for when the user asks for the videos. If `nextStep.tool` is `pipeline_list`, the template is unfiled — ask which pipeline and attach it with `pipeline_set_generate_section`. Use `template_render_image` to verify a frame.
A template that is already in a group is left in place; if its size has Auto-update on,
the other checked sizes are rebuilt from it. Follow `nextStep` rather than calling
`pipeline_set_generate_section` yourself, and do not jump to `template_render_video` —
that is an escape hatch for one-off exports that skip the Merge Data table.

The save also writes the edit history and the OpenReel-only data that ShotStack has
no field for — masks, particles, speed ramps, colour grades, motion tracks — into the
template, so reopening it restores everything you built rather than just the clips.
That data shares one request body with the template, so a save can come back with
`Saved editor data is 3.4MB, over the 2.9MB a template save can carry. Largest:
motionTracking 3.1MB`. It names the bucket because that is the actionable part:
shorten or drop tracked regions (a track is one keyframe per frame), or reduce the
number of clips carrying a LUT (~144KB each), then save again.

### 7. Export video and publish

`editor_export_video` exports what the session holds — mp4, webm or mov at any size —
without saving a template first; `editor_export_audio` exports only the mix, and
`editor_render_gif` a short silent loop (15 s at most). `prepareSources` (on by default
when footage qualifies and a GPU box is up) persist-upscales footage below the export
size with Real-ESRGAN before encoding. It runs once per source, so later caption or text
edits do not re-run it; `false` encodes now with the softer per-frame Lanczos fallback.
`editor_list_export_sources` reports that cost first. The encoder has a ceiling:
vp9/av1/h265 encode at up to 1080p, and any timeline over 2 minutes exports at up to
1080p30 whatever the codec. A larger request comes back at the ceiling with
`requestedWidth` / `requestedHeight` / `cappedReason` set. These are one-off exports; the
publish path is a template group, its Merge Data table, and `generate_run`.

See [Publish workflow](./publish-workflow.md) or `action-editor://skills/publish-workflow`.

## Saved template tools (server)

After saving, these run on the server or browser as noted:

```
template_list             → server — list (`kind` default `authoring` = masters + forks; `instance` = generate outputs)
template_get              → server — inspect layers
template_rename           → server
template_sources_list     → server — the site's starter templates and approved template packs, a page of items (`requires` names plugin clip kinds)
template_from_source      → server — a copy of one of those as your own template; then `editor_open` it
template_delete           → server
template_render_image     → browser — single-frame still for verification
template_render_video     → browser — export saved template to MP4 (long-running)
template_author           → browser editor — declarative authoring; pass pipelineId (or the editor's selected pipeline) so it joins a template group
```

## PowerPoint

`editor_import_pptx` turns a .pptx deck into a **new saved template**, then
`editor_open` opens it (the import leaves the project open in the editor alone).

- **The deck:** `localFileId` for a file on This computer, `url` for a Sources file
  or any address the browser can download.
- **What comes in:** one scene per slide, laid end to end (`slideSeconds`, default
  5; a slide with its own auto-advance keeps it). Every text box (one clip per run of
  same-looking paragraphs), picture, shape, table cell, video, sound and background is
  its own clip, at its place on the slide. Clip names are the deck's own (`Title 1`,
  `Picture 3`; grouped items `Group 2 / Picture 3`), so "animate slide 2's title"
  is a lookup in `scenes[].items`. Hidden slides are skipped unless `includeHidden`.
- **Not brought in:** PowerPoint's own animations. Charts and SmartArt come in as
  their picture when the deck has one; `report.notes` says what changed, item by item.
- **Size:** `deck` follows the slide shape; `landscape`, `vertical` and `square` fit the
  slide inside, the slide background filling the rest.
- **Narration:** `narrateNotes: true` speaks each slide's speaker notes (Kokoro,
  `voiceId`, `speed`) on a Narration track and lengthens the scene to the speech;
  `scenes[].narrationSeconds` says how long. No captions: add them after with
  `editor_captions_from_audio`. Without it, `scenes[].notes` holds the notes for a
  voiceover you write.

The usual next steps, after `editor_open`: per scene, `editor_animate_text` on the
titles and bullets (stagger by a few tenths of a second inside the scene, never past its
end), `editor_set_motion` on pictures, `editor_set_transition` between scenes, then
captions and music. Keep every change inside its scene's `start` / `length`.

## One template is one whole video

A template is not a slide of a larger deck: it is the finished video for one aspect
ratio, intro and outro and lower-third included, built as ordinary clips on the
timeline. Sequential segments are clips laid end to end; a CTA over the tail is a clip
whose timing is anchored to the composition's end.

Multiple **ratios** are the one thing that needs multiple templates — author 9:16 and
16:9 separately at their own sizes and assign each with
`pipeline_set_generate_section` / `pipeline_set_template_group` on the **selected
group**, rather than authoring once and letting a reframe crop the layout.

`editor_save_template` of a **new** canvas on a selected pipeline creates a group and
fills other pipeline sizes with template-component layouts (`pipeline_adapt_ratio`).
Custom sizes are `w:h` ids (e.g. `2:3`); pixels follow `bulkGenerate.reframe.outputQuality` (`auto` ≈ 1080p).
Uncheck Auto-update on a size (or skip `pipeline_adapt_ratio`) to keep a hand layout.
`pipeline_set_generate_section` with only `{"9:16": "tpl"}` still means 9:16-only.

Or use `template_author` for a declarative element list in one shot.

## Clip timing when the length isn't known yet

A clip whose content arrives at generate time can't have a fixed length authored into
it. Instead each clip carries a **timing policy**, set with
`editor_set_project { op: "setTiming", clipId, ... }` (or the Inspector's Clip Timing
section) **before** `editor_save_template`:

- **`length: "fixed"`** — the authored `startTime` and `duration`. The default.
- **`length: "source"`** — as long as its footage. Use this on a video clip bound to
  `CLIP_SRC` (or similar) so each row can be a different length. A composition with
  one of these has no total length until a row supplies the clip, which is what the
  `//` gutters in the editor's ruler stand for.
- **`length: "fill"`** — spans the whole resolved video (a backdrop, a bed track, a
  lower-third).
- **`anchor: "end"`** + **`fromEndSec`** — pinned to the composition's tail. This is
  how you get a CTA on the last five seconds without knowing how long the video will
  be. Drawn over the footage it stays over it; placed after the footage it adds its
  own seconds.
- **`anchor: "after"`** + **`afterClipId`** — sits after another `source`-length clip, and
  after its last piece when a row's footage comes in several.

Lay the template out as one of its videos should look: a row's footage takes the place
the template's own clip has. A title over its opening is over the opening of every video,
an intro before it plays first, and a card after it follows its end. A `fixed` clip over
the footage keeps its own time, so a logo or a caption that should last as long as the
video is a `fill`. Over a row's shorter footage a clip stops where the footage does, and
one the footage no longer reaches is left out.

`editor_get_clip` reports `timing` and `mergeKey`. `editor_state` includes them on a
clip row when they are set. Titles take these as readily as media clips — a
lower-third that spans the whole video is a `fill` title, not a special overlay track.

## Position and scale

A media clip stores its position in **pixels from the canvas centre**; text and
graphics store **0..1 of the canvas** (`0.5` = centre). Which unit a number is in
depends on where it goes:

| Where | x / y | scale |
|---|---|---|
| `editor_add_media`, `editor_add_text`, `editor_add_svg`, `editor_set_props`, `editor_set_motion_path`, `template_author` | 0..1 of the canvas; the tool converts | media: a multiplier of the fitted size (below); text: a multiplier of its drawn size; SVG and emoji shapes: a fraction of canvas width |
| `editor_set_keyframes` | raw, what the clip stores: media px from the centre, text and graphics 0..1 | the stored multiplier (an SVG's is of its viewBox, not a width fraction) |
| `editor_set_keyframes` with `units` | `"fraction"`: 0..1 of the canvas; `"px"`: px from the centre; converted to the clip's own | the stored multiplier, not converted |
| Saved template JSON | an anchor (`position`: `top`, `bottomRight`…) plus `offset` in canvas fractions, offset y pointing **up** | the multiplier |
| Inspector, Transform | px from the centre, every kind | % of the multiplier |

- **The fitted size.** A media clip's `scale` multiplies the size its source is first
  fitted to the canvas at: whole inside it (contain) for a still on any track, and the
  clip's own fit for footage on a video track (`editor_add_media` sets cover, which fills
  the canvas and crops the overflow). One number is a different size on each canvas: a
  1024×1024 still at `scale: 0.4074` is **440 px** wide on 1080×1920 and on 1920×1080
  alike (0.41 of the first canvas's width, 0.23 of the second's), and 16:9 footage at
  `scale: 1` on 9:16 is 3413 px wide. For a width fraction `f`:
  `scale = f × canvas width ÷ fitted width`
- **Read the result in pixels.** `editor_add_media` and `editor_set_props` return `box`,
  the picture's `{ x, y, width, height }` in canvas px from the top-left, before
  rotation; `editor_set_keyframes` returns `boxAt` (media) or `pointAt` (text and
  graphics) at the first and last keyframe it set. A cropped clip's box is that of the
  part it keeps. `editor_set_props` gives none while keyframes move the clip.
  `editor_get_clip` reports a media clip's `positionPx` and `positionNorm`
- **Saved JSON.** As a fraction from the centre, `x = ax + offset.x` and
  `y = ay − offset.y`, where `ax`/`ay` are −0.5 for left/top, +0.5 for right/bottom and
  0 otherwise; a title 15% down from the top saves as `top` with `offset.y: -0.15`
- Other `editor_add_shape` kinds take `size`, not `scale`
- `editor_set_crop` is the exception: its x/y are the crop's **top-left**, not a centre
- **3D is the other exception:** a `scene3d` viewport is normalized like everything else,
  but the world inside it is **metres**, ground at `y = 0`. See
  `action-editor://skills/scene3d` before `editor_add_scene3d` / `editor_add_object3d`

## Bulk generation: binding merge fields

To make one saved template produce many videos, bind the clips that should change per
row before saving:

```
editor_set_project  op: "bindMergeField"  clipId: "clip-…"  key: "CLIP_SRC"
editor_set_project  op: "setTiming"       clipId: "clip-…"  length: "source"
editor_save_template
  # repeat at 16:9 with the SAME keys
generate_run   → each Merge Data row supplies its own CLIP_SRC
```

Binding registers the key in the template's merge list and keeps the clip's current
content as the **fallback**. That is the important part: a blank cell renders the
authored content, so the template is still a complete video on its own and a
half-filled spreadsheet produces finished videos rather than black frames. Text, video,
image and audio clips all bind the same way. The argument name is **`key`** — do not
pass `mergeKey`.

Keys are upper-cased with spaces turned into underscores and other characters stripped,
so `hook video` and `HOOK_VIDEO` are the same field. Use that same spelling on every
ratio template so one table column fills 9:16 and 16:9 together.

To change a key's name, **rename** it in the Generate merge table rather than binding
the clip to a new one: a rename rewrites every ratio template, the table column, and
every row's cell together, where rebinding one clip leaves the rest pointing at a
name nothing fills.

See [Publish workflow](./publish-workflow.md) for the table itself, media-cell
resolution (URL / liked-clip id / `CLIP:2`), and the run.

Stay a merge row when only cells change. Call `pipeline_fork_row` when a row
needs edits **beyond** merge fields (layout, extra clips, a unique hook). That
copies the group masters, applies the row as fallbacks, and keeps `{{KEY}}`
bindings. Save on the fork (`editor_save_template`), then `generate_run` when the user asks for that row's video — do
**not** assign the fork as the group master. `template_list` defaults to
authoring (`master` + `fork`); generate instances stay off that list. Do not
fork from an instance.

## Common mistakes

| Mistake | Correct approach |
|---------|------------------|
| Calling `editor_begin` mid-build | State persists — only `begin` when starting fresh |
| Built a video without asking which pipeline | `pipeline_list` first, pass `pipelineId` on `editor_begin` / `editor_save_template`. If save `nextStep` is `pipeline_list`, the template is unfiled |
| Assuming graphics cannot keyframe | `editor_set_keyframes` / `editor_set_motion_path` work on graphics; transitions are the preset in/out |
| Skipping preview | `editor_render_preview` before `editor_save_template` |
| Several templates open and a call does not say which | Pass `sessionId` from `editor_begin` / `editor_open` (or `templateId`). Guessing would edit the wrong tab |
| Tab closed between calls, template never saved | That session had nowhere to wake from — `editor_begin` again |
| Tab closed between calls, template was saved | The next `editor_*` for that session wakes it. Pass `sessionId` if other templates are also open |
| Addressing clip ids after `cutSilence` / `splitOnBeats` | Those ops restructure the timeline — re-read `editor_state` first |
| Resizing the canvas late in a build | `updateSettings` rescales text and graphics; pick the ratio in `editor_begin` |
| Letting the default 9:16 stand because nobody said otherwise | The `format` block on `editor_begin` / `template_author` names what was assumed — ask, or resolve it up front with `video_format_resolve` |
| `deleteMedia` on an item still in use | Delete the clips first, or accept `force: true` and its gaps |
| Passed `mergeKey` to `bindMergeField` | The documented argument is `key` (`mergeKey` is accepted as an alias) |
| Bound footage but left length `fixed` | `setTiming { length: "source" }` so the row can change the video's duration, and a clip shorter than its place leaves no empty stretch |
| Different keys on the 9:16 and 16:9 templates | Bind the same names on both — that is how one table column matches them up |

See [tool-reference](./tool-reference.md) for all `editor_*` parameters.
