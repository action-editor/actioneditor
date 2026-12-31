# Salad transcription image

A dedicated Salad container that transcribes one audio or video file at a time and returns word-level timestamps. It does not run Chrome, Comfy, or an LLM.

The app already queues this work as `source_transcribe` and `project_transcribe`, both gated on the `stt_whisper` feature. Today those jobs run Whisper inside headless Chrome. This image takes them when it is up. Chrome remains the fallback when no transcription replica is ready.

## Machine

Salad container group: `workers/transcribe/salad-container-group.json`.

| Resource | Value | Why |
|---|---|---|
| GPU class | GTX 1650 (4GB) | Turing, CUDA, cheapest card that fits Whisper `small`. Fill the class id from Salad's gpu-classes list. Do not guess it. |
| vCPU | 2 | ffmpeg plus one Python process |
| RAM | 8192 MB | 16GB RAM skips these nodes |
| Disk | 20GB | model is ~500MB; a 50–100GB request is what left 8GB pools stuck allocating |
| Priority | `low` | |
| Replicas | 1 | raise later; one file at a time per replica |

Pascal cards (1050 Ti, 1060) are the same price and are out. Float16 Whisper is not usable there.

## Image

Tree: `workers/transcribe/`. Build context is the repo root.

Contents:

- Python, CTranslate2 (CUDA), faster-whisper, ffmpeg
- Whisper `small` (multilingual, `Systran/faster-whisper-small` at a pinned revision, checksum checked) baked at build time into `/opt/whisper/small`; `small.en` until 2026-11-24
- A Node process that heartbeats, polls, and claims

Leave out Chrome, Vulkan/WebGPU, Comfy, and the ONNX Whisper weights. The fp32-encoder rule is a Transformers.js limit. faster-whisper `word_timestamps=True` is the word-level path.

Fetch the model through `HF_MIRROR_BASE` during `docker build`, with Hugging Face as the fallback. Do not download it on the first job. Datacenter IPs get intermittent 403s from Hugging Face, which is why the viseme aligner keeps its model off the request path.

Pin CTranslate2 3.24.0 and faster-whisper 0.10.1 on the CUDA 11.8 image. That is the last pair with CUDA 11 wheels, so the host driver only has to be 450.80 or newer. `compute_type` is `float16`, which needs compute capability 7.0 (GTX 1650). Peak use is about 2GB, so one job fits in 4GB. `language="en"`, `beam_size=1`.

`/readyz` stays 503 until `nvidia-smi` sees a device and a one-second warmup transcription succeeds. A CUDA init failure reallocates the replica. Do not fall through to CPU on a GPU group: that is the slow path this image exists to avoid.

## Job loop

`workers/transcribe/src/server.mjs` runs on the loop every thin Salad server shares, `workers/ai-image-video/src/salad-job-loop.mjs` (the vision image uses the same one; `docs/salad-vision.md`). Control-token calls:

1. Heartbeat `GET /api/worker/heartbeat` every 10 s from its own timer with `family=transcribe`, `imageTag=transcribe`, `maxContexts` (the `WORKER_TRANSCRIBE_CONCURRENCY` env, 2 by default) and `stt=1` once the model is warm. A long chunk never hides the box.
2. Poll `GET /api/worker/pending` every 15 s while it runs nothing, every 45 s while it runs a job and could take another, and once a minute while it could not (`nextPollMs` in `drain-policy.mjs`); the reply's `transcribeJobs` are taken up to the concurrency. A replica that has had nothing to do for a minute adds `quiet=1`, and the reply may tell it to send nothing for up to a minute, heartbeats included (`quietMs`, `lib/fleet/quiet.ts`). It counts as up meanwhile.
3. Claim with `PATCH /api/worker/jobs` (`status: running`, `claimed_by`), naming the previous holder as `adoptFrom` when the app offered the job as an orphan (`args.__adoptFrom`). A claim beat every 12 s keeps the row live. A 401 or any non-2xx on the claim is logged and the job is not taken: the PATCH helper answers `{ ok: false, status }` instead of throwing.
4. Each finished chunk is saved on the row (`chunksDone`, `chunksTotal`, the merged words). The next replica resumes from `args.resume`, skipping the saved chunks.
5. On `done`, patch the job with the transcript; on a real failure, `error`.

Several files can be open at once, but the card takes one chunk at a time: a session asks for a turn before each chunk (`createTurnTaker` in `merge.mjs`) and the next turn alternates between users, so a short file is not stuck behind a long one.

The url is checked before the temp dir exists, and the dir is removed when download or extraction throws. Every fetch has a timeout.

### Replaced replica

Salad replaces a node without notice. On SIGTERM the loop stops polling, writes the chunk counts once more for every open file, removes the temp dirs and exits 0. It never writes `error`: the row stays `running`, and once the dead box's heartbeat is 3 minutes old (`TRANSCRIBE_ORPHAN_AFTER_MS`) the pending route offers the job to the next replica with `__adoptFrom` and the saved chunks in `resume`. A cancel from the app (`cancelled: true` on a PATCH reply) kills the ffmpeg or Python child of that job.

### Language

`transcribe.py <wav> [language]` takes the job's `args.language` (`pt-BR` is sent as `pt`). With none (`auto`), Whisper names the language it hears in the first chunk with speech, and the rest of the file is transcribed in that language. The stored document reports the language used. Chinese, Japanese, Thai, Lao, Khmer and Myanmar come back one word per character or token, an English name inside them as whole words, and the text has no spaces next to those scripts. An English-only model in `WHISPER_MODEL_DIR` transcribes English whatever is asked.

App-side routing (`lib/fleet/transcribe-replica.ts`):

- Image-tag prefix `transcribe`.
- First heartbeat inserts a Salad machine row.
- While a transcription replica is `ready` and `stt_whisper` passes, `source_transcribe` and `project_transcribe` are offered only to it.
- Any other machine, including Clore and the Chrome worker, keeps those jobs when no transcription replica is in the presence window.

The container does not get `SUPABASE_SERVICE_ROLE_KEY`. It returns the transcript on the job result. `app/api/worker/jobs/route.ts` persists it, the same way a done `source_index_vision` job is written from that route.

## Transcript

ffmpeg writes 16kHz mono wav to disk (`-vn -ac 1 -ar 16000`). The video is not held in memory. Word times are seconds on that wav, which match the source as long as the extract does not trim.

Drop a word unless `text` is non-empty and `end` is greater than `start`.

Stored document, same shape `lib/transcript/browser.ts` already saves:

```json
{
  "model": "Systran/faster-whisper-small",
  "language": "en",
  "text": "hello there",
  "words": [{ "text": "hello", "start": 0.12, "end": 0.48 }],
  "duration_sec": 120.4,
  "version": 1
}
```

`tiny.en` is not this model. `isTinyTranscriptModel` must stay false for this id.

Where it is written, from the job args:

| Tool | Destination |
|---|---|
| `source_transcribe` | `external_media_transcripts` (`provider`, `provider_file_id`) |
| `project_transcribe` | project media transcripts (`projectId`, `itemId`) |

Mark `processing` on claim, `done` with `transcript_json` and `transcript_text` on success, `failed` with `transcript_error` on error. The job result the poller sees stays the existing preview: `wordCount`, `durationSec`, and `textPreview` (first 500 characters). The full word list lives on the transcript row.

### Split sources

`source_transcribe` args may include `parts` (`url`, `startSec`, `overlapSec`) and `totalDurationSec`. Transcribe one part at a time. Offset each word by that part's `startSec`. Drop a word whose global start falls inside the region the previous part already covered (the overlap tolerance in `mergeTranscriptParts` is 0.15s). The earlier part wins. After each part, patch `chunksDone` / `chunksTotal` and the merged-so-far transcript so a retry does not restart from part 1.

faster-whisper chunks long audio itself. Do not apply the ONNX `chunk_length_s: 29` workaround. That limit is specific to the timestamped ONNX export overflowing at 30 seconds.

## Tests

- Word filter and multi-part merge match `mergeTranscriptParts` (global seconds, overlap dropped).
- Scheduler holds the three transcribe tools for a ready `transcribe` replica and releases them when none is present.
- The jobs route writes each of the three destinations and records `failed` without a transcript body.
- A missing GPU leaves `/readyz` at 503, and one warmup is shared between `/readyz` and the loop.
- Turns alternate between users; a bad url fails before a temp dir exists; the Dockerfile has no Clore `onstart.sh` and copies the shared loop (`test/salad-transcribe.test.ts`).

## Deploy

`workers/transcribe/salad-container-group.json` is a template. Strip underscore keys, set the 1650 class id, and set `WORKER_APP_BASE_URL` plus `SALAD_CONTROL_TOKEN`. The image is SaladCloud only: it has no Clore `/root/onstart.sh`, and the family marker `/opt/ec/image-family` says `transcribe`. Gateway on port 3000 is only for `/healthz` and `/readyz`. The image pulls jobs; it does not accept transcription POSTs.
