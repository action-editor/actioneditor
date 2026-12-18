# Browser video editor

One Clore image (`action-editor-browser-editor`) that runs the app in headless Chrome so a person or an MCP without a strong computer can edit, export, and get clip ideas. The language model in that Chrome is picked at boot from the card (`workers/ai-image-video/src/llm-tier.mjs`); `POST /v1/llm` calls the same model. The same Chrome is the backup for every backend vision job (`docs/mcp/where-jobs-run.md`).

It does not run Comfy, Wan, or Qwen 27B, and it never mines. Understand and the appearance index run first on the vision image (`docs/salad-browser-editor-vision.md`) and on this Chrome when none is live.

## Tiers

| Tier | Card | Model in Chrome | Downloads after boot |
|---|---|---|---|
| `qwen9b` | ≥ 10 GiB VRAM with `shader-f16` (3060 12 GB) | Qwen 3.5 9B (WebLLM, ~5.1 GB) | 9B shards + wasm, Chatterbox, whisper-small, Argos |
| `qwen4b` | ≥ 6 GiB VRAM with `shader-f16` (8 GB cards) | Qwen 3.5 4B (WebLLM, ~2.5 GB) | 4B shards + wasm, Chatterbox, whisper-small, Argos |
| `gemma270m` | anything else, or no usable WebGPU adapter | Gemma 3 270M (wllama, baked) | whisper-small, Argos |

The probe waits for the GPU gate, reads VRAM from `nvidia-smi` and `shader-f16` from the adapter, writes `/var/lib/openreel/llm-tier.json`, and the heartbeat reports the tier (`worker_fleet`, `worker_status`). `WORKER_LLM_TIER` pins a tier. A gate that fails at boot leaves the box on the 0.6B tier (`gemma270m`: Qwen 3 0.6B since 2026-11-21, Gemma 3 270M before); when the Vulkan heal turns it to pass the controller re-probes, and a tier change re-runs the weight loader (`scripts/load-after-boot.sh`, stamp `/var/lib/openreel/image-payload.json`). Language work (clip ideas, social copy, Director asks) lands on the 9B and 4B tiers only; a Gemma box edits, exports and backs up vision.

Images tagged `browser-editor-light*` (built before 2026-11-03) stay on the smallest tier whatever the card and are not rebuilt; re-rent them on the current image.

## Self-healing boot

The weight loader is a loop, not a one-shot (`workers/ai-image-video/src/image-payload.mjs`): a failed run is retried after 60 s, 2 min, 5 min and then every 10 min until the script exits 0, and a good load is re-verified every 10 min and run again when a file has gone missing. Inside the script every step runs up to five times, and the stamp (`/var/lib/openreel/image-payload.json`) is written only when the tier's file list is complete. `/readyz` shows the loop under `payload` (`state`, `attempt`, `nextRetryAt`, `lastError`, `missing`) and the NVIDIA userspace under `vulkan`. The Vulkan stage (`stage-nvidia-gl.sh`) reads the driver `.run` from the model mirror first (`mirror-nvidia-driver.yml`, versions in the `NVIDIA_DRIVER_VERSIONS` repository variable, from `worker_fleet`'s `driverVersion`) and nvidia.com second, and the GPU gate's heal retries it every 3 min. The loader, the Vulkan stage and `clore-onstart.sh` ship through the runtime pack, so a fix reaches a live box without a re-rent.

## Renting one on Clore

Rent through the app, not the Clore dashboard: `worker_rent { family: "browser-editor" }` (support@) or `POST /api/cron/fleet-rerent { serverIds: ["<id>"], family: "browser-editor" }`. The order then names the pinned `browser-editor-sha-<7>` image under the registry owner in `CLORE_IMAGE`, sets `WORKER_IMAGE_FAMILY=browser-editor` and no `WORKER_IMAGE_TAG`, turns Comfy off, requests SSH (22) and HTTP (3000), and stores a generated SSH password on `worker_instances` (`worker_fleet` shows the `ssh -p <port> root@<host>` line and the password). The image also bakes `/opt/ec/image-family`, so a box built after 2026-11-03 classifies itself correctly whatever the order env says. A box rented by hand before that needs `WORKER_IMAGE_FAMILY=browser-editor` in its env or it reads the Comfy pin's tag and never downloads Qwen.

## Machine

| Resource | Value | Why |
|---|---|---|
| GPU | RTX 3060 (12 GB) | The 9B model uses about 8 GB of VRAM. Fill the class id from Salad's gpu-classes list. |
| vCPU | 4 | Export encodes on the CPU. |
| RAM | 16 GB | Chrome export floor. |
| Disk | 50 GB | The image is about 8 GB. Chrome profiles need the rest. |
| Priority | `low` | Same as the other Salad groups. |

`/readyz` stays 503 until `nvidia-smi` sees a GPU, WebGPU has a real adapter, and the weights of this box's tier are on disk (`family`, `tier` and `problems` are in the body). If the check fails, the worker tries it again every minute. Clore keeps the same rental, so a driver that comes up late still starts serving without a new order.

## What it runs

When this image is heartbeating with `llm_qwen9b=pass` or `llm_qwen4b=pass`:

- Edit and export (`editor_*` except Comfy and SVG, plus `generate_run` and the template renders) land here if the user has no capable tab.
- `clip_generate_ideas` and `generate_social_meta` use the baked 9B here.
- `queue_approve`, `queue_schedule`, and `queue_post_now` stay on the server. They publish through the social accounts already connected to the user.

A 0.6B-tier box does not take them. Clore Chrome does not take them. Kokoro is baked here. Chatterbox (voice clones) is baked here too. A clone is created in this Chrome or in the user's tab. The reference audio is then handed to a Clore Comfy job, which speaks the line with command-line Kokoro or Chatterbox and does not open Chrome to do it. A finished wav can be passed as `speechUrl` and Clore uses that file as-is.

## External Qwen

`POST /v1/llm` with `Authorization: Bearer <WORKER_REST_API_KEYS>` runs the baked 9B inside Chrome (`contentWriting`). There is no llama-server on this image, so the call does not go to Qwen 27B.

Salad does not have a separate secrets object. The portal field is **Environment Variables** on the container group. Set `WORKER_REST_API_KEYS` there, and `SALAD_CONTROL_TOKEN` the same way. Leave both out of git. A replica stays unready while either value is empty or still a `<placeholder>`, so a machine Salad starts later receives the same group env and the same check.

The weights are `mlc-ai/Qwen3.5-9B-q4f16_1-MLC` (~5.1 GB) plus `Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm` on the 9B tier, or `mlc-ai/Qwen3.5-4B-q4f16_1-MLC` plus its wasm on the 4B tier, Kokoro, Chatterbox ONNX (q4f16, not the 0.6B tier), `onnx-community/whisper-small.en_timestamped` (every tier; the image does not bake Whisper tiny, and captions do not fall back to it), and the 0.6B fallback. Kokoro and Qwen 3 0.6B are in the image; the rest downloads after boot from the model mirror (`mirror-models.yml` carries both Qwens and both wasm files). Chrome reads them from disk. The Chatterbox speech encoder is larger than the browser file hook, so Chrome loads it from this container's `/baked-models` route. If the 9B fails to load, Chrome uses the baked 270m instead of downloading a larger model. The first completion in a context is what loads the 9B into VRAM.

`/readyz` lists `problems` when it returns 503: `gpu`, a missing env name, or `missing <path>`.

The 4B GGUF (~2.5 GB) does not fit the in-Chrome loader (the intercept stops around 512 MB), which is why the smaller tiers are the WebLLM 4B build and the 270M file, not a 4B GGUF.
