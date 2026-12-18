# Browser AI — license & isolation checklist

## Runtime isolation

| Track | Owner key | ORT instance | Notes |
|-------|-----------|--------------|-------|
| B Talking portrait | `talking-portrait` | Dedicated Asyncify WebGPU (`ort-wasm-simd-threaded.asyncify.*`) | Serial `InferenceSession.create`; terminate on GPU handoff |

`gpu-arbitration.ts` ensures at most one heavy owner; acquire terminates the previous track’s worker or disposes WebLLM. Tracks A (local image, SD-Turbo through `web-txt2img`) and C (SD-Turbo motion) were removed 2026-11-21; in-tab animation is now a canvas warp with no model.

## Weights (never vendored in git)

- Host via `PUBLIC_TALKING_PORTRAIT_MODEL_BASE` or same-origin `/models/...`
- Pin revision + SHA256 in `public/models/*/manifest.json`

## Attributions

- **JoyVASA** — jdh-algo; **LivePortrait** — Kwai VGI — audit upstream + third-party ONNX mirrors (e.g. Timeline Studio / `dyicnc/Live-Portrait-ONNX`) before redistributing weights; **do not** vendor weights in this repo
- **ONNX Runtime Web** — Microsoft (Asyncify WebGPU glue for Track B)
- **Kokoro TTS** — already vendored in ExtensibleContentApp
