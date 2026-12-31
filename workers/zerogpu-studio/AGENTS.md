# zerogpu-studio

The source of the Hugging Face Space `actioneditor/action-editor-studio` (Gradio 5.49 on ZeroGPU,
ComfyUI inside). Image, edit, video, talking clips and street interviews on the visitor's own
ZeroGPU time. Nothing in the app imports it and no workflow builds it: it ships by uploading these
files to the Space (huggingface.co/spaces/actioneditor/action-editor-studio/upload/main), which
restarts it. Keep the Space's files (all but this one) the same as here.

Pitfalls found while building it (2026-12-05):

- ZeroGPU bills the visitor through a token the huggingface.co page attaches to each request; it
  lasts about two minutes. Long jobs therefore run one GPU call per browser request (`wire`,
  `starter`, `stepper`), and the API is `/start` then `/step` until `done`.
- Calls sent straight to `*.hf.space` carry no identity and use the tiny visitor quota ("exceeded
  your ZeroGPU runs limit"). API callers pass a token: `Client(src, token=...)` in gradio_client
  2.x (`hf_token=` in 1.x).
- Kokoro must run in its own process (`tts_worker.py`, CPU): loaded in the app process it broke
  later GPU workers ("No CUDA GPUs are available").
- A chunk sampled across several GPU calls uses euler; uni_pc resumed mid-schedule gives noise.
- `LatentConcat` is patched to move both latents to one device before joining talking chunks.
- Every reservation carries ~75 s for loading weights from the Space's disk (billed when cold).
- Markdown estimates say "about", not "~": two tildes render as strikethrough.
- Pause, Resume and Stop (2026-12-06): `Run.stop` makes the next `Run.gpu` raise `Stopped` (the budget
  raises it too). `make_video`, `talk` and `interview` catch it and keep what is finished; a talking clip
  decodes its finished chunks (`s2v_decode_graph`, `force=True` past the stop) and puts the speech under
  them with ffmpeg. One step at a time per job (`job["lock"]`): Resume or Stop during a GPU step must not
  run the generator twice. The job id is a visible box so a reloaded page can Resume. API: `/stop`.
- Saving to the visitor's bucket (2026-12-06): README `hf_oauth: true` + `hf_oauth_scopes`; `start(request, ...)`
  reads `request.session["oauth_info"]` (Gradio puts a `gr.Request` first argument in, not `*args`
  keyword ones), API callers' `Authorization: Bearer hf_...`. `Saver` writes with `HfApi.batch_bucket_files`
  (huggingface_hub 1.x; a user token works, no S3 keys) to `<user>/action-editor-studio`, private.
- Out of minutes (2026-12-06): `Run.gpu` raises `OutOfMinutes`; jobs call `yield from run.gpu_wait(...)`,
  which yields `Waiting` and retries the same call on Resume. A plain `run.gpu` in a generator would end it.
- write-repos cannot create a bucket (403, tested live 2026-12-06) but writes into one that exists. The
  owner chose to keep write-repos: `NeedBucket` → the status links huggingface.co/new-bucket, and the
  saver keeps retrying (settings, inputs, outputs) until the visitor has made it.
- Past jobs tab (2026-12-07, live-tested 5648069): lists the picked bucket's folders `YYYY-MM-DD/HHMMSS-<kind>-<id>/`
  (`list_bucket_tree`, newest 50), reads each `job.json` (kind, state, gpu_seconds added up across Add more, title),
  and Open in its tab refills the form from `settings.json` by English label (`FORMS`, registered by `wire` and
  `saving_click`; a file box is `{"file": "inputs/<n>-<name>"}`). A video also saves `pieces/` (every clip and last
  frame, its own `pieces_saved` set: a clip is a result too) and `video.json`; reopening rebuilds it in `VIDEOS`
  under a new job id whose saver writes into the same folder. Jobs saved before this have no `job.json`.
- Look and languages (2026-12-06): `look.py` is a Gradio theme from the editor's Radix steps and green brand
  (checked against the worker page's `theme.ts` by `test/space-page-theme.test.ts`); `i18n.json` holds the
  page's words in the editor's 8 languages (`gr.I18n`, `launch(i18n=T)`; checked by `test/space-page-text.test.ts`).
  Keys start `ae_`: Gradio's own keys `image`, `video`, … are groups, and a key named like one shows
  "[object Object]". Gradio translates labels, buttons and Markdown in the browser but not choices, so
  `tchoices` starts them in English and `translate_choices` (page load) swaps them by Accept-Language;
  a label sent in an update is not translated either (`bucket_choices` sends it in the browser's language).
  Gradio 5.49 does not translate a Markdown given `T("key")` at all (checked 2026-12-07 with a real ja-JP browser:
  English), so `tmd(T("key"))` makes it in English and the page load sends it in the browser's language.
- Job messages (2026-12-07): what the studio writes while it works (estimates, job and piece status, bucket notes,
  errors) goes through `say("English {part}", part=...)`, with `messages.json` holding each English text in the other
  7 languages (same `{parts}`; numbers are passed already formatted). Every page handler calls `hear(request)` first, so
  the text follows that request's Accept-Language; the API (`/start`, `/step`, `/stop`) stays English. Code never tests a
  message's words (`OutOfMinutes.anonymous`, `job["note"]` instead). Estimates and the pieces line are refreshed on page
  load so they start in the browser's language. Upload `messages.json` with `app.py`.
  Upload `look.py` and `i18n.json` with `app.py`.
- Sign-in button and footer (2026-12-07): never subclass a Gradio component (`class X(gr.LoginButton)`): Gradio takes
  it for a custom component, looks for its frontend, and the whole page answers 500. The sign-in label is translated
  by swapping `gr.LoginButton.activate` / `_check_login_status`; the click script accepts the label in every language,
  because Gradio's own script sends any label other than the English one to /logout. A component made inside a
  request has no `.value` to read back. The footer (`developed_by()`) is sent in the browser's language on load.
- Voices in 8 languages and translation (2026-12-07): the 54 Kokoro voices of the editor (`VOICES`, checked against
  lib/tts/voice-previews.ts by `test/studio-speech.test.ts`). English voices use Kokoro's own English rules; every other
  voice speaks phonemes from the editor's lib/speech-g2p (no eSpeak) through `speech.mjs`, a Node helper bundled by
  `node workers/zerogpu-studio/speech/build.mjs` (gitignored, with `speech-data.json`: data URLs + SHA-256, downloaded on
  the Space on first use). Build it and upload both with `app.py`. Node is the one Gradio SSR already runs on (no apt
  package). Text in another language than the voice's is translated first (`talk_page`, `interview_page`): routes and
  sentence cutting come from lib/browser-ai/translate-models.ts through `speech.mjs`; `translate_worker.py` runs the
  opus-mt / M2M100 PyTorch weights on the CPU in its own long-lived process. The page shows the translation in an
  editable box (`tk_spoken`, `iv_spoken`) on text blur or voice/language change; a hidden box (`made_from`) keeps what it
  was made from, so a job uses the shown text, with edits, only while the script and voices are unchanged. API: `language`
  (auto) and `translate` (true). First use of a pair downloads its model (opus-mt ~300 MB, M2M100 ~1.9 GB).
- Sizes and video pieces (2026-12-07): `SIZES` are the editor's picture shapes (lib/image/compose.ts: 9:16, 2:3, 4:5, 3:4,
  1:1, 3:2, 4:3, 16:9, 21:9) near 1 MP. Edit defaults to `SAME_SIZE` (picture 1's shape: Qwen draws over picture 1, klein
  gets `same_size_as`); a chosen ratio works for Qwen too (`qwen_edit_graph(size=)` starts from an empty latent, the
  pictures still references). Add more has its own text box (empty: the last piece's text) and starts only from its
  **Generate the added seconds** button; Make again uses the clicked piece's own text box. `frame_to_start` puts a
  video's first or last frame (ffmpeg) in Start picture: an uploaded video, the video made here, or the clicked piece.
- Accessibility (2026-12-07, live f5ee3f8): `look.HEAD` (a script in `gr.Blocks(head=)`) mends what Gradio 5.49 draws:
  avatar alt, the hidden duplicate tab strip made inert, empty boxes as role img, dropdown inputs as combobox, footer
  icon alt. Light-mode fields and radios have 1px gray-8 borders. Live axe on the hf.space page then finds only
  Hugging Face's own header links (outside our page).
- Guests and cleanup (2026-12-09): `_fetch` also takes files sent to `/gradio_api/upload` (Gradio's upload folder,
  `_uploads_dir`), so a caller with nowhere else to put a picture (the editor's guests, calling with their own token)
  can use one. An API job's downloaded or uploaded inputs are deleted when it ends (not while its bucket copy still
  waits for them), its results `RESULTS_KEEP_S` (an hour) later, and anything in `zg/` or the upload folder after a day
  (`_sweep`, on each `/start` and `/step`). Page jobs keep their 24 hours.
- Storage before generation (2026-12-10): with `save`, `api_start` refuses a job whose `job.json` (and settings and
  inputs) could not be written to the bucket, before any GPU call. `Saver.outputs` writes `job.json` (with `outputs`)
  alongside each batch of results. `api_step` saves unsaved results first and, still failing, answers `save_blocked`
  without advancing (not when the job is being stopped). Results that never reached the bucket are left to the day's
  leftover sweep, not deleted after the hour. The editor tries three times 15 s apart, then stops the job and brings
  what is finished into the library (`hf-studio-runner.ts`).
- Blender (2026-12-17): `blender.py` downloads Blender 4.2.9 in a background thread
  at start (`BOOT["blender"]`), runs each job as its own `blender --background` process, two at once, 5-minute deadline.
  `set-cuboid.py` and `object-bake.py` must stay byte-identical to `workers/ai-image-video/scripts/`
  (`test/space-blender.test.ts`): upload them with `app.py`, `blender.py` and `packages.txt` (Blender's X/GL libraries).
  `room` and `object_bake` are in `CPU_KINDS` and make no GPU call; a room's wall edits are separate `edit` jobs.
- A cloned voice (first real runs 2026-12-31: ready 57 s after the Space's start; 18 s of card time for 46 characters, 24 s
  for 366, which are 20 s of speech): the kind `voice` is Chatterbox, the engine the editor and the GPU boxes use for the
  same voices. It wants other versions of transformers and numpy than ComfyUI, so `voice_clone.py`
  installs its libraries with `--no-deps` into `voice-libs/`, fetches the weights into `voice-weights/` (4 GB in all) and runs
  `voice_worker.py` as a process of its own inside the GPU call. The card is lent to the container and named in the call's
  `CUDA_VISIBLE_DEVICES`, which the helper inherits; it dies with the call's process (`end_with`), and answers its errors,
  because an exception out of a GPU call arrives as its class name alone. When the Space starts, `check()` tries the
  libraries and the watermark without the card, so a broken install says so before anybody's minutes are used. A set-up
  that failed is started again by a job that comes `RETRY_S` later; why it failed is in the log, never in a job's answer.
  A job that comes before the engine is ready waits `WAIT_S` a `/step`, because `/step` has eight places for everybody.
  A job whose preparations may be long yields `NextStep`: its GPU call then comes with a fresh `/step`, and with it a fresh
  token. `test/studio-voice.test.ts` runs all of it against a stand-in engine. Upload both files with `app.py`.
