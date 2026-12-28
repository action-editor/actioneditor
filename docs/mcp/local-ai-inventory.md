# Local AI Inventory — browser vs Clore GPU

Reference for what still runs **in the signed-in tab** (WASM / WebGPU / WebCodecs)
versus what the **Clore** fleet runs (Comfy: mesh, Wan (S2V for talking), Qwen-Image,
Real-ESRGAN). Salad is keep-alive / image name for that same worker path — not
the only GPU. The relay bus (`mcp_jobs` + `/api/mcp/jobs`) is the seam.

A signed-in tab is required for editor/session tools. Worker-only tools
(`editor_generate_mesh`, `editor_animate_scene`, `editor_compose_image`,
`editor_upscale_video`) also need a tab **or** `preferContainer` + an occupied
box. Image generation is cloud only: Comfy Qwen-Image on a box with
`comfy_txt2img=pass`. No picture is drawn in the tab.

## Summary table

| Capability | Model / runtime | Runs in browser via | Key files |
|-----------|-----------------|---------------------|-----------|
| TTS (Kokoro) | `onnx-community/Kokoro-82M-v1.0-ONNX` (q8) | `@huggingface/transformers` + ONNX Runtime WASM; phonemes from `lib/speech-g2p` (misaki lexicons + HeadTTS for English, pinyin-pro for Mandarin, kuromoji for Japanese, spelling rules for Spanish, Italian, Brazilian Portuguese, Hindi and French; no eSpeak) | `public/cfs-web/kokoro-engine.js`, `public/cfs-web/cfs-web-ai-worker.js`, `lib/editor/service-bridge.ts` |
| TTS (Chatterbox clones) | `onnx-community/chatterbox-ONNX` (~1.5 GB) | Transformers.js v4 (isolated) | `public/cfs-web/chatterbox-tts.worker.js`, `public/lib/chatterbox/`, `lib/tts/chatterbox-client.ts` |
| TTS voices | 54 Kokoro voices (every one speaks its own language in the tab) + account-level clones (`clone:{uuid}`) | — | `tts-constants.ts`, `tts_cloned_voices` table |
| Vision index (strong desktops) | `Xenova/yolos-tiny` + `Xenova/dinov2-small` (quantized, ~34 MB), YuNet + AuraFace v1 (~250 MB), RapidOCR PP-OCRv4 det/rec + v3 en rec (~25 MB) | `onnxruntime-web` (WebGPU for the face nets, WASM for the rest) in a module worker; weights fetched from the hub into Cache Storage; families `detector`, `dino`, `face-embed`, `ocr` | `lib/source/vision/shared/`, `packages/actioneditor-editor/services/browser-vision-index/`, `lib/browser-ai/families/vision-index.ts`, `lib/mcp/index-route.ts`; still interval `browserAi.indexStillSec` (default 0.5 s) |
| Nudity check (render QC and the media compare in the tab) | Marqo `nsfw-image-detection-384`, ICIJ's ONNX conversion (~22 MB, Apache-2.0; the file the boxes run) | `onnxruntime-web` WASM in a module worker; weights from the model mirror bucket into Cache Storage; family `nudenet`; the level for box-made pictures is under Settings → AI Models (`browserAi.nudenetCloud`, Standard or Strict) | `lib/vision/nudenet-policy.ts`, `packages/actioneditor-editor/services/browser-nudenet/`, `lib/browser-ai/families/nudenet.ts` |
| TTS + visemes | HeadTTS (optional) or Kokoro+Whisper heuristic | `@met4citizen/headtts` (optional) | `lib/speech/headtts-bridge.ts`, `lib/video-template/avatar.ts` |
| STT (Whisper) | `Xenova/whisper-tiny.en` | `@huggingface/transformers` + ORT WASM; FFmpeg.wasm audio extract | `lib/transcript/browser.ts`, `public/cfs-web/cfs-web-ai-worker.js`, `public/cfs-web/cfs-web-ai.js` |
| LLM (default) | GGUF models (Qwen, Phi, Gemma 4) | `@wllama/wllama` (CPU/WebGPU) | `lib/llm/engine.ts`, `lib/llm/backends/model-catalog.ts`, `public/wllama/*` |
| LLM (fallback) | MLC models | `@mlc-ai/web-llm` (WebGPU only) | `lib/llm/backends/webllm-backend.ts` |
| SVG generation | local LLM (`svgGraphics` task) | wllama/WebLLM | `lib/video-template/svg-generator.ts` |
| Video render/export | WebCodecs + mediabunny (+ FFmpeg.wasm fallback, WebGPU compositor) | OpenReel engine | `packages/actioneditor-core/src/export/export-engine.ts`, `packages/actioneditor-core/src/video/*`, `lib/render/export-strategy.ts`, `lib/editor/automation.ts` |
| Background removal / matting | MediaPipe selfie segmenter TFLite (vendored, ~244KB) | `@mediapipe/tasks-vision` WASM (GPU→CPU delegate) | `packages/actioneditor-core/src/ai/segmentation-provider.ts`, `packages/actioneditor-core/src/ai/background-removal-engine.ts`, `lib/media/matting-service.ts` |
| Face detect (reframe, tracking) | BlazeFace TFLite | `@mediapipe/tasks-vision` WASM | `packages/actioneditor-core/src/ai/face-detector-provider.ts` |
| Motion tracking | Pyramidal Lucas-Kanade optical flow, Shi-Tomasi features, median-consensus outlier rejection. No model, no weights — plain arithmetic over decoded frames | Canvas 2D frame reads | `packages/actioneditor-core/src/video/optical-flow.ts`, `motion-tracking-engine.ts`, `packages/actioneditor-editor/services/motion-tracking-frames.ts` |
| Local talking portrait | Kokoro + JoyVASA/LivePortrait ONNX (lite fallback) | WebGPU ORT + mediabunny | `packages/actioneditor-editor/services/browser-talking-portrait/` |
| Local image animation | Geometric warp over the still: the camera move the prompt names (pan, tilt, zoom) or a parallax drift. No model, no weights | Canvas frames drawn on the main thread, muxed to WebM | `packages/actioneditor-editor/services/browser-i2v/` (`client.ts`, `camera-move.ts`, `pipeline/motion-warp.ts`) |
| Translation | `Xenova/opus-mt-{src}-{tgt}` (int8, ~75–110 MB a pair; `en-ROMANCE` / `ROMANCE-en` for Portuguese) or `Xenova/m2m100_418M` (int8, ~610 MB, MIT) for pairs opus-mt lacks (en→ja, hi↔non-English, …) | `@huggingface/transformers` (the vendored `/lib/transformers` bundle) + ORT WASM in a module worker; weights fetched from the hub and kept in Cache Storage | `lib/browser-ai/translate-models.ts`, `packages/actioneditor-editor/services/browser-translate/`, `lib/browser-ai/families/translate.ts` |

## Model runtimes bundled in `public/`

Runtime loaders are vendored; **weights download on first use** (HuggingFace / CDN)
and are browser-cached. See `scripts/sync-extension-assets.mjs`.

- ONNX Runtime Web (WASM): `public/lib/transformers/ort-wasm-simd-threaded*.wasm`, `.mjs`
- Transformers.js: `public/lib/transformers/transformers.min.js`
- Kokoro engine: `public/cfs-web/kokoro-engine.js`; phonemizer bundle and dictionaries: `public/generated/speech-g2p/` (built by `scripts/build-speech-g2p.mjs`)
- wllama runtime: `public/wllama/wllama.wasm`, `wllama.esm.js`, `llm-worker.js`
- FFmpeg core: `public/lib/ffmpeg/ffmpeg-core.wasm`

Runtime-downloaded weights the worker should **pre-warm** into the Chrome profile:

- Kokoro-82M ONNX (`onnx-community/Kokoro-82M-v1.0-ONNX`)
- Whisper tiny EN (`Xenova/whisper-tiny.en`)
- Default GGUF LLM(s) from `lib/llm/backends/model-catalog.ts`

Background removal needs no pre-warm: both TFLite models (BlazeFace and the
selfie segmenter) are vendored under `public/lib/mediapipe/` and served
same-origin, so the worker never fetches them. Motion tracking needs no weights
at all — it is arithmetic over decoded frames.

The Salad bake covers all of the above (`workers/ai-image-video/scripts/fetch-models.mjs`),
and `verify-models.mjs` fails the image build if a required weight would not
resolve at the URL the runtime actually requests. That check exists because a
download succeeding says nothing about reachability: the talking-portrait pack was
mirrored in the Hugging Face layout while the loader asked its own origin for flat
filenames, so the pack was present and unusable with a green build.

## Which engine actually ran

The talking portrait has a non-neural fallback that still produces a file: a
mouth driven by the audio envelope. It is a legitimate output, and it is not
what the user asked for. Image animation in a tab is never neural: it is a
camera move or parallax drift over the still, and generated motion is Wan on a
Comfy box.

So the engine is reported, not inferred. `editor_generate_portrait` returns
`mode: "neural" | "lite"` and `editor_animate_image` in a tab returns
`mode: "geometric"`, each with a `note` written to be repeated to a person.
`ai_load_model` with `category: "talkingPortrait"` probes the model
pack and answers `{ ready, missing }` — cheap, since it reads the manifest rather
than downloading gigabytes — which is how an agent finds out *before* promising a
neural result. Its categories are `clipping`, `contentWriting`, `svgGraphics`
and `talkingPortrait`; pictures and generated motion run on Comfy and are not
warmed there.

One model owns the GPU at a time (`browser-ai/gpu-arbitration.ts`), and every
wait during a handover is bounded: a worker wedged inside a WebGPU call is taken
as gone after 20s, and a claim that still can't be made throws `GpuBusyError`
rather than leaving a job at "Loading model…" with nothing to report.

On the Salad worker the portrait fallback is the reason a GPU instance has to
prove itself. The talking-portrait pack is opt-in
(`PREWARM_BROWSER_AI=1`). What the pack does not cover is a node whose GPU is unusable, so
with `WORKER_GPU=1` the container runs the GPU self-test at boot and `/readyz`
answers 503 until it passes: SaladCloud replaces the instance instead of routing
jobs into one that would serve the lite mouth and call it a talking portrait.
`scripts/prewarm.mjs` warms `talkingPortrait` through `ai_load_model` and
prints whether it would fall back.

`briaai/RMBG-1.4` produces better mattes but is **not** used and must not be
added: its weights are gated and licensed for non-commercial use only.
`@imgly/background-removal` is likewise not used — it was once named the primary
backend while never being a dependency, so its rung always threw and every caller
silently fell through to the low-accuracy heuristic.

## Cost model: local AI is unmetered on purpose

Nothing in the table above is metered, and `credits_used: 0` on a browser render
is the correct value, not a missing feature. The work ran on the user's own GPU
against weights their browser cached; there is no vendor invoice to attribute, so
there is nothing to charge for. Anyone tempted to "fix" the zero should first
find the cost it is supposed to represent.

The one genuine cost is the **cloud worker fleet** (Clore.ai autoscaling; Salad
retained but dormant as synthetic machine zero via `SALAD_WORKER_CONTROL_URL`).
It stays a fallback rather than a destination:

- `SALAD_FALLBACK_ENABLED=1` **and** a configured worker (`WORKER_TOKEN_SECRET`
  plus the Salad env pair, `CLORE_API_KEY`, or `FLEET_ENABLED=1`) are both
  required before any job can go there
  (`lib/mcp/fallback-policy.ts` / `isSaladFallbackConfigured()`).
- With the switch off, a browser tool with no tab open returns a 503 telling the
  user to open the app — it does not quietly bill a container instead.
- `preferContainer` is an explicit per-call opt-in (or an explicit
  `SALAD_PREFER_CONTAINER_TOOLS` list). It is not a performance default, and
  routing there habitually converts free local work into paid GPU minutes. It is
  declared on `editor_begin` / `editor_open` plus the voice tools
  (`ai_preview_voice`, `ai_create_cloned_voice`).
  Creating or auditioning a clone stays on the user's tab, then the browser video editor image. It does not open Chrome on Clore.
  A talking scene that speaks with that clone synthesizes it on Clore with the
  lip-sync. The
  rest of an editor session follows whichever device claims the first call.
  `editor_generate_mesh` is worker-only (no in-browser path), as is
  `editor_animate_scene` (Wan 2.2 14B I2V/T2V; every speaking scene on S2V).
- Clore machines are commissioned (`POST /control/capability-probe`) before they
  take user work. Autoscaling is off until `CLORE_AUTOSCALE_ENABLED=1`; dry-run
  is on by default. The floor (`FLEET_MIN_READY_MACHINES`) is make-before-break.
  A Salad GPU group is still gated on `gpu-selftest` passing
  (`workers/ai-image-video/scripts/gpu-selftest.mjs`, `.github/workflows/gpu-tests.yml`).
- **Capability routing** (`lib/mcp/device-capability-routing.ts`) is the one path
  that sends a job to the container without anyone asking, so it is deliberately
  narrow. It fires only when *every* connected device has positively reported that
  it cannot do the job: no WebGPU adapter for the generative tools, or below the
  4-core / 4GB / non-mobile bar for batch renders. Everything else — including
  `source_transcribe`, which runs on WASM at any tier — stays local, because slower
  and free beats faster and billed. An unknown or unreported capability counts as
  capable, so the absence of telemetry can never move work onto our GPUs, and the
  worker's own presence row is excluded via `headless` so it is never mistaken for
  a device that could have done the job itself.

  The reason it exists is that the alternative was worse, not cheaper: without it a
  device that could not finish the job still received it, spent minutes failing, and
  reached the container anyway through the retry path — one paid GPU run either way,
  plus the wasted local attempt.

ShotStack production is the Agent API at $0.10/min (x402), not a subscription credit.

## Browser AI manager (`lib/browser-ai/`)

Every family above is now registered with one in-tab model manager rather than loading itself:

| Piece | What it does |
|---|---|
| `device-probe.ts` | One cached probe per realm: cores, `deviceMemory`, heap limit, WebGPU adapter and limits (software adapters detected), wasm features, mobile, the layered RAM estimate (extension exact figure → heap-limit class → GPU-name floor → crowd prior → idle staircase → proven ceiling). |
| `model-manager.ts` + `budget.ts` + `model-sizes.ts` | The byte ledger. `acquire(family, …)` returns a lease; eviction is LRU + priority + pin and never touches a leased family. Budget: RAM from the estimate, VRAM from the GPU class. Policy per device: `pin` (strong), `balanced`, `free` (weak: short idle TTLs, no preload). Enforce mode `observe → soft → enforce`, default observe. |
| `pressure-monitor.ts` | Heap free ratio, long tasks, GPU OOM/device-lost reports, extension free RAM → `ok / elevated / critical`. Critical evicts idle families and pauses idle work. |
| `crash-guard.ts` | Breadcrumbs in `sessionStorage` before every load; a reload with live crumbs and no `pagehide` is a renderer crash: the family is blocked for a day and the proven ceiling shrinks. |
| `llm-session.ts` | The one LLM entry: `acquireLlm / withLlm / holdLlm`. Resolves the user's one preference (`browserAi` in the settings store, mirrored to `device_ai_preferences.browser_ai`) with per-task overrides, loads through the manager, holds the model for the whole run. `switchLlmModel()` unloads after the last lease, never mid-generation. |
| `work-gate.ts` | One heavy job per tab across realms (`navigator.locks`): LLM generation, STT, Chatterbox, diffusion, render, index. Kokoro overlaps LLM; a model load waits for a render. Idle runners use `ifAvailable`. |
| `preload.ts` | Preload the primary writing model on an idle, visible desktop whose weights are already cached (never a download); re-warm the model a page navigation dropped. |
| `telemetry.ts` | Batched events (`probe`, `load`, `evict`, `decision`, `pressure`, `unexpected-reload`, …) to `browser_ai_telemetry`; `browser_ai_device_ceiling` holds proven ceilings per device group for the crowd prior. |
| `ai-window-protocol.ts`, `ai-window.ts`, `ai-window-host.ts` | The isolated pop-out (`/ai-window`, COOP/COEP on that route only). Tab side opens the window on a click, hands it a `MessagePort`, runs a small RPC (`llm.load / llm.complete / llm.status / llm.unload / storage.estimate / caches.clear / memory.measure`) with a 5 s heartbeat; `lib/llm/backends/ai-window-backend.ts` makes the engine run the LLM there while connected (wllama threads = `min(cores − 1, 8)`, exact memory). Lost → the tab unloads its LLM entry and loads locally again. |
| `gpu-arbitration.ts` (actioneditor-editor) | Kept as a wrapper for the five ORT families; the LLM is disposed only when the budget says it does not fit and nothing leases it. |

Surfaces: `BrowserAiStatus` (chip in the automation bar and Director header, full panel in Settings → AI Models: per-family rows, budget bars, pressure, blocked list, clear caches, policy and budget overrides, the AI window row with Open/Close, its thread count and measured memory, and the on-start preference), `BrowserAiBoot` next to the relay mount, `AiWindowHost` as the body of `/ai-window`. Routing: the presence heartbeat carries `loadedBytes / budgetBytes / pressure / ready / llmBytes`; see "Browser AI budget" in `where-jobs-run.md`.

## MCP tool → browser handler map

Browser-runtime tools are enqueued by the server (`lib/mcp/relay.ts`
`dispatchBrowserJob`) and drained by a tab
(`packages/actioneditor-editor/services/mcp-relay-client.ts`).

- Always-available handlers (`defaultMcpRelayHandlers` in
  `packages/actioneditor-editor/services/mcp-relay-handlers.ts`): `source_transcribe`,
  `source_rechunk`, `clip_generate_ideas`, `generate_social_meta`, `ai_load_model`,
  `translate` (opus-mt / M2M100 in the tab; the server's `translate` tool sends a
  short script here when a capable desktop is connected, Argos on a box otherwise),
  `source_index_vision` (the vision-index models in the tab; the relay routes it
  here only for a strong desktop and stamps `__browserIndex`, see
  `docs/mcp/where-jobs-run.md`),
  `template_author`, `template_render_image`, `template_render_video`, and the full
  `editor_*` suite (`editor_captions_from_audio`,
  `editor_render_preview`, `editor_add_presenter`, `editor_save_template`, …).
- Generate-context handlers (registered by `BulkGenerateSection` in
  `packages/actioneditor-editor/editor/BulkGenerateSection.tsx`): `generate_run`,
  `generate_videos_from_csv`, `generate_videos_from_clips`. These need the pipeline's
  Generate tab mounted, so the Salad worker mounts that section headlessly via
  `app/(embeds)/worker/worker-planner-mount.tsx` (the filename is leftover; there is no
  planner — it hydrates the selected group's `templatesByRatio` + Merge Data + liked clips).

## Morphs vs skeleton vs 2D talking scene

Mouth **morphs** and a character **rig** are different, and both can live on the
same glTF mesh (morph then skin). Three.js runs `AnimationMixer` and
`morphTargetInfluences` together.

| Piece | What it is | What it drives |
|-------|------------|----------------|
| **Rig** | Mixamo-named bones + skinning (built-in biped rig) | Walk, idle, pose, head turn |
| **Speech morphs** | glTF targets `aa/ih/ou/ee/oh` + `jawOpen` (additive: viseme on lips, jaw separately) | Lip-sync from the viseme timeline |
| **Idle face morphs** | blinks, look, brows, smile, cheek squint when MediaPipe found those regions | Blink pulse, rest smile, look wander — not speech |
| **2D talking scene** | Pixels drawn by Wan 2.2 S2V from a still (`editor_animate_scene`) | Street-scene / character-walk dub, not the 3D object |

`editor_generate_mesh` returns `{ glbUrl, visemeMorphs, faceMorphs, rigged, animations }`.
`editor_generate_product_mesh` is a separate TRELLIS packshot path (no Mixamo).
`visemeMorphs` is the five vowel names present; `faceMorphs` is the full baked set.
Generated mouths are often closed with no cavity — puppet lips, no teeth. A landmark
miss leaves `visemeMorphs: []` / `faceMorphs: []` but still returns the rig when we have one.
Three.js applies speech weights, then idle face, without zeroing blinks during talk.
Real VRMs still use `expressionManager`; generated GLBs fall back to morphs.
`editor_generate_portrait` (JoyVASA in Chrome) is unchanged.

## Local vs cloud (for contrast)

| Feature | Local (browser / Salad worker) | Cloud |
|---------|-------------------------------|-------|
| TTS | Kokoro in the tab; Chatterbox clones on the user's tab or the browser video editor | A talking scene synthesizes a `clone:` voice on Clore with Wan S2V. There is no Piper API |
| STT | Whisper in the user's tab, or a Salad transcribe replica | No separate cloud STT URL. Clore does not take transcription |
| LLM / SVG / clips | The calling agent writes copy and ideas when no tab or language box can. SVG stays in the tab | The Clore language box |
| Image generation and editing | — (no picture is drawn in the tab) | ComfyUI Qwen-Image (txt2img) / Qwen-Image-2.1 with Edit-2511 fallback (compose) on Clore |
| Image-to-3D | — (no in-browser mesh) | ComfyUI TRELLIS (v1) → Mixamo rig + speech/idle face morphs (`editor_generate_mesh`). |
| Photo-room cuboid | Server Node GLB (`encodeCuboidGlb`) fallback when Blender is not on the box | Enqueues Blender sidecar (`/opt/blender/blender` + `scripts/set-cuboid.py`) when `comfy_set_cuboid=pass`. When `comfy_image_edit=pass`, Qwen-Image-Edit flattens each uploaded wall and locks edges to neighbors, fills missing walls, and paints floor/ceiling surfaces, then Blender, then free GPU. `usedBlender` is true only after Blender wrote the GLB. No new weight bundle. Salad images without the rig stay fail |
| Object Blender bake | None (TRELLIS stays the photo-to-mesh path) | `object_bake_blender` / `object_edit_mesh` sidecar (`scripts/object-bake.py`) when `comfy_set_cuboid=pass`. Import an owner's stored https GLB; named ops only (`recenter`, `unitScale`, `flipY`, `decimate`, `reexport`). No free `bpy`. HighLevel rejects `.glb`; the model is filed on the object (`user_objects.model_url`, or beside it when the object has one) |
| 2D talking scene | — | Wan 2.2 S2V 14B, motion and lip-sync in one pass (`editor_animate_scene`; `script` or `cast`) |
| Video upscale | — | Real-ESRGAN ncnn 2×/4× after Wan unloads (`editor_upscale_video`; Clore INCLUDE_COMFY bake) |
| Video render | WebCodecs/mediabunny/FFmpeg.wasm | ShotStack (optional); worker Chrome export |

Fleet ops (cordon, re-probe, register a hand-rented box): `scripts/fleet.mjs`.
Env knobs and the always-on floor: `workers/ai-image-video/README.md` (Multi-machine Clore
fleet) and `.env.example`.

**The only key a person brings is their own Claude, OpenAI or Gemini key**
(`lib/llm/own-keys/README.md`, Settings → Keys). It answers the AI Director,
clip ideas, writing and SVG graphics when the person chooses it, and is kept on
the account or only in the browser's vault. Speech is Kokoro or a Chatterbox
clone in the tab. With no key chosen, text work runs on Built In AI or the
in-browser model chosen per task in Settings → AI Models: one of the app's, or
a GGUF file the person added there (`lib/browser-ai/own-model-*.ts`), which is
offered for the jobs it passed in a short quality test. The old service
registry in the settings store is gone since ElevenLabs was retired.
