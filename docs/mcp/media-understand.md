# Visual understanding (`media_understand`)

Qwen3-VL 8B on a GPU box looks at stills (or sampled video frames) and answers in
JSON. Read this before calling **`media_understand`**.

This is **not** a publish gate and **not** a face matcher. Vision is **optional**
for a talking reel — a failed describe (`could not decode a frame`) is not a
missing ffmpeg binary and must not block generate.

| Need | Tool |
|------|------|
| the NSFW classifier + 9:16 layout pass/fail before approve | `queue_qc_render` |
| Same face/body as a reference (AuraFace cosine) | `editor_compare_media` |
| Persist COCO tags + character clusters on selected sources | `source_index_vision` |
| What is in the picture / OCR / a question / compare in language | `media_understand` |

## Modes

`describe` (default), `objects`, `ocr`, `ask`, `compare`. One VLM call for the
whole batch. Labels only — no bounding boxes.

- `ask` requires `question`
- `compare` requires **at least two** `images` (not a single video)

## Inputs (exactly one)

- `images` — 1–4 http(s) still URLs
- `videoUrl` + optional `times` (seconds; default opening / mid / CTA, cap 4)
- `queueItemId` — uses that clip’s `trimmed_video_url`

Canvas stills: `editor_render_preview` or `template_render_image` first, then
pass the returned `imageUrl`. Do not expect this tool to render the playhead.

A YouTube / Vimeo / folder link is refused. Mint **`account_upload_link`** and
hand the user the URL (same as any other ingest).

## Fleet

Needs `llm_qwen38_vision` (Qwen3-VL 8B Instruct Q4_K_M + F16 mmproj). Clore takes it once `qwen3vl-8b` is on the box. Text SVG
stays on Qwen 3.8 27B; that GGUF is not the vision model. The job **enqueues
even if `qwen3vl-8b` is still downloading** and stays pending until a box
reports that feature. If it sits: `worker_status`, then `worker_prefetch`
`qwen3vl-8b`. Poll `mcp_job_status`.

Child-related `question` text is rejected. If a frame is clearly a minor, the
model sets `structured.minor` and does not describe the body.

MCP resource: `action-editor://skills/media-understand`
