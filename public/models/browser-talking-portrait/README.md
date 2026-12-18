# Browser talking-portrait models (Track B)

**Do not commit weight files.** Set `PUBLIC_TALKING_PORTRAIT_MODEL_BASE` to a
**flattened** CDN/blob root (filenames at the base — no `joyvasa/` or
`liveportrait-webgpu/` subdirectories). The worker fetches `{base}/{filename}`
directly. Without this env (and without same-origin weights under
`/models/browser-talking-portrait/`) the UI shows an explicit “neural models not
configured” notice and falls back to lite preview.

## Fetching the pack

```bash
pnpm models:fetch              # ~906MB into this directory (works same-origin for dev)
pnpm models:fetch --dry-run    # list + verify the pinned pack without downloading
pnpm models:fetch --out /tmp/tp # stage a flattened tree to upload to a CDN
```

The script reads `hfRepo`/`revision` from `manifest.json`, downloads both trees at
that pinned revision, flattens them by basename (erroring on any collision),
checks every `required` artifact, and reports the SPADE generator SHA-256 so a
Linux `.so` export cannot be mistaken for the WebGPU-rewritten graph. Re-running
skips files already present at the expected size. Weights are gitignored.

Pinned pack (Timeline Studio lineage) — the two trees flattened into one base:

```
https://huggingface.co/haixin/timeline-studio-onnx-models/resolve/a201b681c8f96672b5c3f624e32d4dc932f150af/joyvasa/
https://huggingface.co/haixin/timeline-studio-onnx-models/resolve/a201b681c8f96672b5c3f624e32d4dc932f150af/liveportrait-webgpu/
```

## Required artifacts

| File | Role |
|------|------|
| `joyvasa-audio.onnx.part-aa` … `ah` | HuBERT audio features |
| `joyvasa-denoiser.onnx` | Motion diffusion |
| `joyvasa-conditioning.bin` / `joyvasa-schedule.bin` | Motion sampler state |
| `joyvasa-motion-template.json` | Coefficient denormalization |
| `liveportrait-appearance_feature_extractor.onnx` | Appearance (once) |
| `liveportrait-motion-extractor.onnx.part-*` | Source motion |
| `liveportrait-stitching.onnx` | Stitch driving KP |
| `liveportrait-generator-*-fp16.onnx.part-*` | **WebGPU-rewritten** SPADE (SHA-256 prefix `5fdb50d2…` preview, `1b4630bf…` quality) |

ORT must use **Asyncify** glue at `/lib/ort-asyncify/ort-wasm-simd-threaded.asyncify.*` (synced via `scripts/sync-extension-assets.mjs`). Plain/JSEP fails with `webgpuInit is not a function`.

Salad: `PREWARM_BROWSER_AI=1` on `salad-worker/scripts/fetch-models.mjs` bakes
`haixin/timeline-studio-onnx-models@a201b681…` into `HF_MODELS_DIR`. Point
`PUBLIC_TALKING_PORTRAIT_MODEL_BASE` at a single tree that contains both
`joyvasa/*` and `liveportrait-webgpu/*` filenames (or a CDN flatten of both).

Without a complete set the UI uses **lite** Kokoro-driven preview.

**License:** Audit LivePortrait (Kwai), JoyVASA, third-party ONNX mirrors before redistributing weights. See `packages/openreel-ui/services/browser-ai/NOTICE.md`.
