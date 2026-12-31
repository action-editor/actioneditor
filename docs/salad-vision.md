# Vision image for SaladCloud

`ghcr.io/<owner>/action-editor-vision:vision` (immutable `vision-sha-<7>`), built by `.github/workflows/build-vision.yml` from `workers/vision/Dockerfile`. The `vision` family (`lib/fleet/image-family.ts`).

A thin server (`workers/vision/src/server.mjs`) on the shared worker modules. It runs every backend vision job first; the browser-editor image's Chrome is the slower backup for each one (`docs/mcp/where-jobs-run.md`), and the ai-image-video box's Qwen3-VL prefetch is a third option nothing prefers.

| Work | How |
|---|---|
| `media_understand` (describe, ask, objects, OCR, compare, scene timeline) | Qwen3-VL 8B Q4 on a CUDA llama-server, `LLM_CTX=8192` |
| `queue_qc_render` | Qwen3-VL + the NSFW classifier (Marqo 384) + PP-OCRv4 |
| `source_index_vision` | DINOv2-small, YOLOS-tiny, YuNet + AuraFace v1 (face vectors saved as `auraface_v1`), PP-OCR, on the card when it can and on the CPU when it cannot (ONNX on the card, below). Stills one a second up to 1,800 (30 minutes), then evenly wider, never more than 2 s apart (`indexStrideSec` in `vision-density.mjs`) |
| `source_index_moments` | Qwen3-VL captions per keyframe |
| `source_index_segments`, `source_search_vision` | CLIP ViT-B/32, the 8-bit ONNX files a browser tab loads, at one pinned revision, always on the CPU (`workers/ai-image-video/src/segment-embed.mjs`): the same weights, the same input recipe (`clip-input.mjs`) and the frame a browser would show, so a window made here matches one made in a tab (0.995 median, 2026-11-14). `/readyz` `clip` says whether the sessions opened; the heartbeat's `segmentsClip` is what lets the scheduler hand this box sentence work. Cosmos-Embed1 did this until 2026-11-14. |
| `source_index_speakers` (who is talking) | pyannote segmentation 3.0 + NeMo TitaNet small through `sherpa-onnx-node` on the CPU, in a child process (`workers/ai-image-video/src/speakers.mjs`); the people count from AuraFace on stills sets the voice count, and mouth motion in solo clips matches each voice to a face. Reported as the `speakers` heartbeat feature; only this image has the models, so no other box takes it and an editor box's Chrome is never its backup. The user's own tab can run it (the same separator built for the browser, `packages/actioneditor-editor/services/browser-speakers/`) when the Vision index setting sends index work there. A file longer than about six minutes is separated in five-minute pieces, each heard with 30 s of sound either side and separated by likeness alone; the people count and each piece are saved as they are done (`source_speaker_parts`, through the job PATCH's `speakerPart` or the tab's persist route, read back from `/api/worker/speaker-parts`), so a box or a tab that picks the file up again continues from the first piece not saved. The pieces' voices are told apart across pieces by TitaNet voiceprints, where the face count is applied (`stitchVoices`). A shorter file is separated whole, as before |
| `editor_compare_media` | `POST /control/compare` (the NSFW classifier, then AuraFace face cosine plus a histogram body score), picked through the `face_compare` feature (AuraFace on disk) |
| Translation | `POST /control/translate` (Argos packs) |

No Chrome, no ComfyUI, no runtime pack. Everything is baked at build (`workers/ai-image-video/src/vision-ready.mjs` lists what `/readyz` checks): a Salad node can be replaced before a download finishes, so nothing is left for after boot. Salad has no runtime pack either, so a `workers/ai-image-video/src` change rebuilds this image; the weight layers come first in the Dockerfile and are cached in the registry, so that rebuild pushes only the source tail.

## Without a card or llama-server

`/readyz` fails only when a baked file is missing. It reports `gpu` and `llmServing` as status, and `llm.backend` says where llama-server runs.

- **llama-server down:** the heartbeat sends `vision=0`, so captions, describes and the QC go to other machines. The replica still takes the index, OCR, sentence windows (CLIP), the NSFW classifier and compare.
- **The card keeps failing:** after two failed starts llama-server stays off for five minutes, then tries the card again.
- **Captions on the CPU:** off by default. `VISION_CPU_CAPTIONS=1` on the container group turns them on when there is no usable card. The same binary runs them with no device visible, because the llama.cpp CUDA image carries every CPU backend beside `libggml-cuda.so`.

## ONNX on the card

Index and OCR run on the card here (`VISION_ONNX_CUDA`, set by `boot.mjs`; `0` keeps them on the CPU). CLIP stays on the CPU whatever this says: its 8-bit files give a tab's numbers only there. onnxruntime-node cannot limit its GPU arena, so each session needs free VRAM to open on the card, every session gives the card back after a pass, and a run that fails on the card runs again on the CPU. `/readyz` `onnx` says where each session runs and why one last left the card.

## Interruptible work

Salad replaces a node without notice. The contract (`workers/ai-image-video/src/salad-job-loop.mjs`):

- **Save as you go.** The index persists each still batch (`visionChunk`) and each finished file; the sentence windows persist every `SEGMENT_SAVE_EVERY` (12) windows (`segmentChunk` with `incremental`, the file's last one `complete`); moments persist each caption chunk (`momentChunk`). The index and segment passes record `doneFiles` on the job's running result, and the segment pass the starts saved inside the current file as `doneWindows`.
- **Pick up where it left off.** A running vision job whose holder has not heartbeated for 60 s (`VISION_ORPHAN_AFTER_MS`, `lib/fleet/vision-replica.ts`) is offered to the next vision replica with `__adoptFrom` and `args.resume` (the files already saved, and `windows`: the starts saved inside the file in flight). `vision-dispatch.mjs` skips those files and reports them as `resumed`; `segment-embed.mjs` skips the saved windows and reports `resumedWindows`. Moments resume from the rows already saved for the file.
- **No transcripts on this box.** The image carries no Whisper, and the scheduler never offers it a transcript or an orphaned one. They go to the transcribe image, a tab or the 9B editor's Chrome.
- **Hand-off.** The claim names the dead holder (`adoptFrom`); `workerJobWriteGate` lets that write through while the dead box still holds the row, and refuses every other non-holder.
- **Die cleanly.** On SIGTERM the loop stops polling, stops llama-server and exits 0 without writing `error`; the row stays `running` for the next box. Heartbeats run on their own 10 s timer, but for the minute an idle replica was told to be quiet (`docs/salad-transcribe.md`, Job loop); each open job beats every 12 s with `claimed_by`.
- **Idempotent writes.** A chunk saved twice during a hand-off race rewrites the same rows (the segment persist deletes that model's rows for the file first; the vision index's first chunk of a file carries `replace`).

A plain understand, a QC and a search finish in minutes and start over on the next box.

## Container group

`workers/vision/salad-container-group.json` is the template. 12 GB GPU class, 4 vCPU, 16 GB RAM, 50 GB disk. The llama.cpp `server-cuda` image is CUDA 12.8 on Ubuntu 24.04, and this image uses the same runtime, so restrict the group to GPU classes whose nodes run driver 525.60 or newer (570 for a full 12.8 driver); the transcribe image stays on CUDA 11.8 for older nodes. Networking on (http 3000) so the app can reach `/control/compare` and `/control/translate`; set `WORKER_CONTROL_URL` to the group's access domain and the box reports it on its heartbeat (`control_url` on the row, `salad-` instances only).

Env: `WORKER_APP_BASE_URL`, `SALAD_CONTROL_TOKEN`, `WORKER_CONTROL_URL`, `WORKER_IMAGE_FAMILY=vision`. The instance id is `salad-vision-<SALAD_MACHINE_ID>`.

## Build

`vars.SALAD_BUILD_RUNNER` picks the runner; the bake is about 13 GB of weights, and the workflow reclaims toolchains on a standard runner first. `secrets.HF_TOKEN` is optional (a mounted build secret). The three CLIP files come from Hugging Face at the revision `CLIP_WEIGHTS_REVISION` names (`Xenova/clip-vit-base-patch32`, about 155 MB; the 4.8 GB Cosmos export is no longer baked), the NSFW classifier from the models bucket at `notAI-tech/the NSFW classifier/resolve/v3.4-weights/320n.onnx` there too. The pin `vision-image.json` in the bucket records which immutable tag the floating tag points at.

## Cut-over

1. Create the group from the template, confirm `worker_fleet` lists it with `llm_qwen38_vision=pass`, `vision_index=pass`, and `face_compare=pass`.
2. Run a `media_understand` describe, a `queue_qc_render`, an `editor_compare_media` and a 10-file `source_index_vision` through it with the Clore vision box cordoned.
3. Stop the replica from the portal mid-index: the replacement's log shows `claimed … adopt from salad-vision-<old>` and `resume: skipping N indexed file(s)`, and the job never shows `error`.
4. `fleet-rerent {cancelOnly}` the Clore vision order.

Not yet run on a node: Salad's driver floor and the whole loop live. The CUDA llama-server tag is pinned to a build number from GHCR's tag list (`server-cuda-b12063` on 2026-11-03; `b10447` never existed and the first build failed on it). `worker_fleet` now reports `coverageGaps` (`lib/fleet/coverage.ts`) so a fleet with no vision home says so.

## Where an index pass spends its time

Every file on a `source_index_vision` result carries `timing`: `wallMs`, `otherMs` (the wall time no step covers) and `steps`, each `{ ms, count }` (`workers/ai-image-video/src/step-timer.mjs`). `still.extract` is the one ffmpeg process per still (`workers/ai-image-video/src/still-image.mjs`), `*.resize` and `*.crop` run in-process on that decoded copy, `*.infer`, `ocr.detect` and `ocr.read` are model runs, `session.load` is opening the model sessions, `ocr.frame` is the wait for ffmpeg's next frame, and `video.probe`, `video.write` and `progress.wait` are the file's setup and last progress patch. Progress patches do not hold up the next still. A job killed part way reports nothing, so read it from a finished run.
