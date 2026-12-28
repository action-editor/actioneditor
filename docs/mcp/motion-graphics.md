# Motion graphics

Resource: `action-editor://skills/motion-graphics`. Read before `editor_set_motion`, `editor_set_look`, or inserting a graphic kind with `template_component_insert`.

## The one rule

**A graphic is a kind plus a few enum knobs; geometry lives in the recipe.** You pick a slug from the catalog, fill its slots, and set at most a handful of enum knobs (`enter`, `rest`, `idle`, `exit`, `frame`, `path`, `emphasis`, `speed`, `follow`). You never pass coordinates, keyframes, easing, overshoot, shadow values or paths — `compileMotion` writes every number once, against the canvas, the face box and the beat grid. If you find yourself writing `x: 0.73`, stop: pick a different `rest`.

Every tool here takes the same `MotionSpec` and returns ordinary clips, so a graphic a person clicked in the Graphics panel, one you inserted over MCP and one the Director planned all look the same and all respond to a Look change.

```json
{ "enter": "fly-left", "rest": "pip-tr", "idle": "float", "exit": "fly-back", "frame": "rounded",
  "path": "none", "emphasis": "none", "speed": "normal", "shadow": true, "avoidFace": true,
  "sound": true, "snapToBeat": true }
```

Omit a knob and the kind's default (then the project Look) fills it. `"custom"` instead of a spec marks a clip as hand-animated: a Look change leaves it alone.

## Kinds

`template_component_list { family: "graphic" }` returns these plus your saved kinds, and `motionKnobs` with every enum.

### Media (the core)

| Slug | Slots | Default motion | Seconds | Notes |
|------|-------|----------------|---------|-------|
| `floating_clip` | `MEDIA` | fly-left → pip-tr, float, fly-back, rounded, shadow | 5 | The workhorse picture-in-picture |
| `orbit_clip` | `MEDIA` | orbit → pip-tr, float, fly-back, rounded, path arc | 5 | Arcs around the face into a corner |
| `media_swap` | `MEDIA` ×2–4 | fly-left → pip-tr, fly-back, rounded | 6 | `values.mode`: `push` (default), `stack`, `carousel` |
| `broll_push` | `MEDIA` | none → full, fade, no frame | 4 | Full-frame b-roll with a slow push-in |
| `tracked_clip` | `MEDIA`, `TARGET?` | pop, shrink, circle, follow face | 5 | `TARGET`: `face`, `hand`, or `x,y,w,h` fractions. Not a Director pick |
| `split_vs` | `MEDIA_LEFT`, `MEDIA_RIGHT`, `LABEL?` | fly-left → full, fade | 5 | Exclusive (fills the frame) |
| `phone_frame` | `MEDIA` | spin-in → right, float, fly-back, phone, tilt3d | 6 | Screen recording in a tilted phone |
| `laptop_frame` | `MEDIA` | unfold → center, fade, laptop | 6 | |
| `stack_3d` | `MEDIA` ×2–5 | fly-bottom → right, fade, rounded, flip3d | 6 | One card flips forward per beat. Not a Director pick |
| `circle_bubble` | `MEDIA` | pop → pip-bl, bob, shrink, circle | 4 | A reaction or second speaker |
| `zoom_still` | `MEDIA` | none → center, fade, rounded | 4 | `values.FOCUS`: `tl`, `tr`, `bl`, `br`, `c` (default) |
| `grid_wall` | `MEDIA` ×4–9 | drop → full, fade, rounded | 6 | Exclusive. Not a Director pick |
| `before_after` | `MEDIA_LEFT`, `MEDIA_RIGHT` | none → full, none | 5 | Wipe reveal. Exclusive. Not a Director pick |

### Diagram

| Slug | Slots | Default motion | Seconds | Notes |
|------|-------|----------------|---------|-------|
| `converge` | `MEDIA` ×2–3, `TARGET?`, `LABELS?` | fly-left → center, shrink, rounded | 6 | A + B = C. Exclusive |
| `cycle` | `ITEMS` (text ×n), `MEDIA` ×2–5, `LABELS?` | pop → center, fade, circle | 8 | One item travels the loop per beat. Exclusive |
| `flow` | `ITEMS`, `MEDIA` ×2–5, `LABELS?` | fly-left → center, fade, rounded | 8 | `values.direction`: `lr` (default), `tb`. Exclusive |

### Text and shape

| Slug | Slots | Default motion | Seconds | Notes |
|------|-------|----------------|---------|-------|
| `keyword_pop` | `TEXT` ≤24 | pop → top, shrink | 1.8 | One word for a beat |
| `callout_box` | `TEXT` ≤60, `LABEL?` ≤16 | fly-left → left, fly-back | 3 | |
| `lower_third` | `NAME` ≤40, `ROLE?` ≤60 | fly-left → bottom, fly-back | 4 | Once per 30 s |
| `number_counter` | `STAT` ≤16 (has a digit), `LABEL?` ≤40 | pop → top, fade | 3 | Counts up |
| `step_list` | `ITEMS` ×2–5 ≤40 | fly-left → left, fade | 6 | Lines accumulate |
| `chapter_card` | `TITLE` ≤40, `NUMBER?` ≤4 | none → full, fade, no shadow | 1.5 | Over a dip to black. Exclusive |
| `quote_card` | `QUOTE` ≤140, `ATTRIBUTION?` ≤40 | fly-bottom → bottom, fade | 5 | |
| `arrow_pointer` | `TARGET` | fly-left → center, bob, fade | 2.5 | Draws on to a target. Not a Director pick |
| `highlight_box` | `TARGET` | none → center, fade | 3 | `values.shape`: `rect` (default), `circle`. Dims the rest |
| `url_bar` | `URL` ≤60 | fly-bottom → bottom, fade | 4 | Sits above the caption band. Not a Director pick |
| `sticker` | `EMOJI?` ≤8, `SVG?` | pop → pip-tl, sway, shrink | 2.5 | |
| `progress_bar` | — | none → bottom, fade | 5 | Not a Director pick |

### Particles

| Slug | Default motion | Seconds | Notes |
|------|----------------|---------|-------|
| `confetti` | none → full, fade | 3 | Not a Director pick |
| `sparkle` | none → full, fade | 3 | Not a Director pick |
| `smoke` | none → full, fade | 4 | Not a Director pick |

### Bring your own

| Slug | Slots | Default motion | Seconds | Notes |
|------|-------|----------------|---------|-------|
| `custom_lottie` | `LOTTIE` (url, mediaId or inline JSON), `TEXT?` ≤40 | pop → pip-tr, fade | 3 | Your After Effects / LottieFiles export with the same knobs |

## Knobs

| Knob | Values |
|------|--------|
| `enter` | `none`, `fade`, `fly-left`, `fly-right`, `fly-top`, `fly-bottom`, `drop`, `pop`, `orbit`, `spin-in`, `unfold` |
| `rest` | `pip-tl`, `pip-tr`, `pip-bl`, `pip-br`, `left`, `right`, `top`, `bottom`, `center`, `full` |
| `idle` | `none`, `float`, `bob`, `breathe`, `sway`, `drift` |
| `exit` | `none`, `fly-back`, `shrink`, `fade`, `drop-out`, `spin-out` |
| `frame` | `none`, `rounded`, `circle`, `pill`, `phone`, `laptop`, `polaroid`, `glass` |
| `path` | `none`, `arc`, `spiral`, `figure8`, `bounce`, `zigzag` |
| `emphasis` | `none`, `shake`, `pulse`, `glow`, `tilt3d`, `flip3d` |
| `speed` | `slow`, `normal`, `fast` |
| `follow` | `face`, `hand`, `custom` (tracked attach instead of a fixed rest) |
| booleans | `shadow`, `avoidFace`, `sound`, `snapToBeat` |

A `frame` goes round a graphic's pictures. Its own words and plate get none, whatever the Look; `editor_set_motion { clipId, motion: { frame } }` puts one round a single text or shape.

## Inserting

`template_component_insert { kind, values, motion?, durationSec?, atTime? }` — one undo step for the whole graphic, sounds on the SFX track. Returns `{ ok, kind, clipIds, clipCount, trackCount }`.

```json
{ "kind": "floating_clip", "values": { "MEDIA": "https://…/product.mp4" }, "atTime": 12.4 }
{ "kind": "orbit_clip", "values": { "MEDIA": "<mediaId>" }, "motion": { "rest": "pip-tl" } }
{ "kind": "media_swap", "values": { "MEDIA": ["<a>", "<b>", "<c>"], "mode": "carousel" }, "durationSec": 8 }
{ "kind": "broll_push", "values": { "MEDIA": "https://…/city.mp4" }, "atTime": 30 }
{ "kind": "tracked_clip", "values": { "MEDIA": "<mediaId>", "TARGET": "hand" } }
{ "kind": "split_vs", "values": { "MEDIA_LEFT": "<a>", "MEDIA_RIGHT": "<b>", "LABEL": "VS" } }
{ "kind": "phone_frame", "values": { "MEDIA": "https://…/screen.mp4" }, "motion": { "idle": "none" } }
{ "kind": "laptop_frame", "values": { "MEDIA": "<mediaId>" } }
{ "kind": "stack_3d", "values": { "MEDIA": ["<a>", "<b>", "<c>"] } }
{ "kind": "circle_bubble", "values": { "MEDIA": "<reaction mediaId>" }, "motion": { "rest": "pip-br" } }
{ "kind": "zoom_still", "values": { "MEDIA": "https://…/dashboard.png", "FOCUS": "tr" } }
{ "kind": "grid_wall", "values": { "MEDIA": ["<1>", "<2>", "<3>", "<4>"] } }
{ "kind": "before_after", "values": { "MEDIA_LEFT": "<before>", "MEDIA_RIGHT": "<after>" } }
```

Text and shape kinds take their text in `values` the same way (`{ "kind": "keyword_pop", "values": { "TEXT": "Free" } }`). A target is `face`, `hand` or `x,y,w,h` as canvas fractions.

### Where things rest

- **The caption band.** When captions are drawn, nothing rests below `0.78` of the canvas height. `pip-bl` / `pip-br` / `bottom` resolve to just above the band, and `url_bar` always sits above it. Pass `editor_captions_from_audio` first if the video will have captions, so the rests are right the first time.
- **Ratio-aware rests.** On 16:9 the `pip-*` rests are corners beside the speaker. On 9:16 and 4:5 there is no room beside a face, so the same rests become bands above or below the face (`top` / `bottom`), and `left` / `right` fall back to a band on the free side.
- **The face.** With `avoidFace` (default on) the rest and the path are resolved against the detected face box, inflated 15 %, so nothing covers the speaker; `follow: "face"` attaches to it instead.

## Per-clip motion

`editor_set_motion { clipId, motion }` applies a spec to **any** clip on any track — footage, a text clip, a shape, a Lottie. It replaces the clip's keyframes, mask and props in one undo step and returns `{ ok, clipId, applied, soundClipIds }`. `motion: "custom"` keeps hand-made keyframes and takes the clip out of Look recompiles. On a clip that has a motion already, a part of a graphic for one, it stays in its place unless you pass `rest`; a clip pinned to a tracked object stays pinned.

## Looks

`editor_set_look { look, recompile? }` — `clean` (default), `punchy`, `playful`, `corporate`, `cinematic`. A Look decides colours, weights, timing, sound and caption style on top of the knobs; with `recompile` (default true) every non-custom clip is recompiled in one undo step. Each stays where it is and a graphic's sound plays once, as before. A graphic already on the timeline takes the new Look's colours, font and weight; a colour picked by hand stays, and a part with hand-made keyframes keeps them and takes the colours.

## The loop

```
editor_open { templateId }
editor_captions_from_audio                    → words with times (the beats)
   pick the moments with the user: a keyword, a chapter, a b-roll push
template_component_insert { kind, values, atTime }   → one graphic per moment
editor_graphics_contact_sheet { timeline: true }   → one strip, every graphic's midpoint
editor_render_preview { time }               → any frame that looked off
editor_export_video / editor_save_template
```

There is no automatic graphics pass for now, over MCP or in the editor: place each graphic yourself. Asking the Director chat to "add graphics" is an ordinary edit.

### Sounds

Every kind has a default sound on enter and exit (whoosh, pop, hit, riser, tick, click, shimmer, swish). They land on the project's **SFX track**, one sound clip per hit, and come back in `soundClipIds`. The project setting *Graphics sounds* and the spec's `sound` turn them off; legacy projects (no motion version stamp) start with sounds off.

### Beats

With a music bed on the timeline, `snapToBeat` (default on) moves each enter to the nearest beat within ±250 ms.

## My graphics (user kinds)

`template_component_save { clipIds, name }` turns clips on the timeline into a kind with slug `user_<id>`: media clips become `MEDIA`, `MEDIA_2`, …, text clips `TEXT_1`, `TEXT_2`, …, sounds and other clips that hold a file stay fixed pieces; the first clip's spec is the default motion. A piece keeps its words or file, the part of the file it plays, its volume, its place and size, a text's font and colours, its motion and its timing; one saved standing still comes back standing still, and a sound saved with it always comes along. Its crop, speed, effects and word animations are not kept, and shapes, drawings, stickers and 3D clips cannot be saved this way. Signed in it is stored on the account (`template_component_put` is the server half); a guest keeps it in this browser under `ec.guest.graphics`. User kinds appear in `template_component_list { family: "graphic" }` with `user: true`, `template_component_get { id: "user_…" }` reads one with its pieces, and `template_component_insert { kind: "user_…" }` puts it on the timeline (`durationSec` stretches every piece in proportion, `motion` replaces those knobs on each). `template_component_share { slug, teamWide? }` lets the people on the owner's team insert it. The Director's enum stays at 40 kinds: the builtin picks plus the freshest user kinds, oldest unused dropped first.
