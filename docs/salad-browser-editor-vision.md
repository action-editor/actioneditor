# Browser video editor, vision

**No longer built.** The `browser-editor-vision` workflow and Dockerfile were removed on 2026-11-03; the tag stays pullable and a box running it still classifies as the `vision` family. Its replacement is the SaladCloud vision image (`action-editor-vision`, a thin server with every weight baked: `docs/salad-vision.md`), and the browser-editor image's Chrome backs up every vision job (`docs/mcp/where-jobs-run.md`).

A Clore image for a 12 GB GPU. Headless Chrome uses Qwen 3 0.6B. Understand, layout QC, and the appearance index use Qwen3-VL 8B plus DINOv2 and YOLOS. It indexes no faces: the index finds them with YuNet and tells them apart with AuraFace, and this image's weight script fetches neither. It does not run Qwen 3.5 9B or Qwen 27B.

Clip ideas and social copy stay on the Qwen 9B editor image. This image still edits and exports in Chrome. Chrome and llama-server share the one GPU: a vision job stops Chrome, and an edit stops llama-server.

Sentence search uses CLIP ViT-B/32 baked under `/opt/vision-index`: the 8-bit picture ONNX, the 8-bit text ONNX and the tokenizer file, the same three a browser tab loads, at one pinned revision (`workers/ai-image-video/scripts/bake-vision-weights.sh`). Cosmos-Embed1 did this until 2026-11-14.

the NSFW classifier is not in the image. The box fetches it from the model mirror on first boot, because the public GitHub file is a login page. Layout QC still runs from the baked Qwen3-VL if that download has not finished.

Order it on Clore. It does not replace `CLORE_IMAGE` (the Comfy 3090) and it is not a Salad group.

| Resource | Value |
|---|---|
| GPU | 12 GB NVIDIA |
| vCPU | 4 |
| RAM | 16 GB |
| Disk | 50 GB |
