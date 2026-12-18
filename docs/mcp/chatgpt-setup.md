# ChatGPT Setup

Connect Extensible Content as a ChatGPT developer-mode app (MCP).

## Prerequisites

- ChatGPT **Plus** or **Pro** (Developer mode)
- An Extensible Content API key (`ec_...`) — create under **API Keys & MCP Access**
- For browser tools: keep a signed-in Extensible Content tab open

## 1. Enable Developer mode

1. Open ChatGPT **Settings**
2. Go to **Security and login** (or **Connectors → Advanced**)
3. Turn on **Developer mode**

## 2. Create the app

There is **no store listing** to Search and enable. Create a developer-mode
connector with the URL and key below.

1. Go to ChatGPT **Settings → Connectors** (or **Settings → Apps**)
2. Add a custom MCP connector (Developer mode)
3. Fill in:

| Field | Value |
|-------|-------|
| **Name** | Extensible Content |
| **Description** | Auto-clip videos, manage content pipelines, schedule social posts, and author video templates. Requires a signed-in browser tab for rendering and local AI tools. |
| **MCP server URL** | `https://www.actioneditor.com/api/mcp?key=ec_YOUR_KEY_HERE` |

Replace `ec_YOUR_KEY_HERE` with your full API key.

**Why `?key=` in the URL?** ChatGPT's app UI supports OAuth, No Auth, and Mixed — not always Bearer headers. The server accepts the key as a query parameter for ChatGPT compatibility.

**Security:** Use a **dedicated ChatGPT key**. Query-param keys can appear in logs or history. Revoke immediately if leaked.

### Alternative: API Key auth mode

If your ChatGPT version offers **API Key** authentication:

- **URL:** `https://www.actioneditor.com/api/mcp`
- **Key:** your `ec_...` value (Bearer)

## 3. Verify connection

After creating the app, ChatGPT should list the catalog from [tool-reference](./tool-reference.md) (well over a hundred tools). If connection fails:

- Confirm Developer mode is on
- Check the key is not revoked
- Ensure the URL includes the full `ec_...` key (no truncation)
- Try refreshing the app metadata after server updates

## 4. Enable per conversation

A saved app is **not active** until you enable it in each chat:

1. Open a new chat
2. Click **+** in the message composer
3. **Developer mode → Add sources** (or the composer **+** → connectors)
4. Enable **Extensible Content**

## 5. Using tools

- ChatGPT may ask you to **confirm** each tool call — approve to execute
- Be explicit in prompts: name the tool and provide JSON-shaped inputs
- Read MCP resources before unfamiliar workflows:
  - `action-editor://skills/overview`
  - `action-editor://skills/publish-workflow`
  - `action-editor://skills/clip-pipeline`
  - `action-editor://skills/template-authoring`
  - `action-editor://skills/ai-content`
  - `action-editor://skills/scene3d`
  - `action-editor://skills/choose-a-voice`
  - `action-editor://skills/link-ingestion`
  - `action-editor://skills/media-understand`
  - `action-editor://skills/tool-reference`

Example prompt:

> Read the extensible-content publish-workflow resource, then create 9:16 and 16:9 templates with a CLIP_SRC slot and a HEADLINE merge field, assign them on my pipeline, and generate a review-queue row.

## 6. Browser tools

These require a signed-in Extensible Content browser tab on the same account:

- All `editor_*` tools (`editor_begin`, `editor_open`, add/set/render/save, AI scene/image/photo)
- `source_transcribe`, `source_rechunk`, `provider_browse`
- `clip_generate_ideas`, `ai_load_model`, `ai_preview_voice`
- `generate_run`, `generate_videos_from_clips`, `generate_videos_from_csv`, `generate_social_meta`
- `template_render_image`, `template_render_video`, `template_author`
- `pipeline_generate_ai_content`, `avatar_expand_clip`, `avatar_regenerate_segment`, `avatar_assemble_in_editor`
- `queue_qc_render`, `queue_render_frames`

Open the app, sign in, leave the tab open, then run browser tools from ChatGPT.

## 7. Long-running jobs

Tools like `generate_videos_from_clips` return `{ jobId }`. Follow up with:

```
mcp_job_status { jobId: "..." }
```

Poll until `done: true`. If the job is `paused`, call `mcp_job_resume` then poll again.

Manage the queue from ChatGPT with `mcp_job_list`, `mcp_job_pause` / `mcp_job_resume` (one `jobId` or `all: true`), `mcp_job_reorder`, and `mcp_job_delete`.

## 8. Instruction resources

ChatGPT can read these MCP resources for workflow guidance:

| Resource URI | Public URL |
|--------------|------------|
| `action-editor://skills/overview` | https://www.actioneditor.com/mcp/docs/overview |
| `action-editor://skills/clip-pipeline` | https://www.actioneditor.com/mcp/docs/clip-pipeline |
| `action-editor://skills/publish-workflow` | https://www.actioneditor.com/mcp/docs/publish-workflow |
| `action-editor://skills/template-authoring` | https://www.actioneditor.com/mcp/docs/template-authoring |
| `action-editor://skills/ai-content` | https://www.actioneditor.com/mcp/docs/ai-content |
| `action-editor://skills/scene3d` | https://www.actioneditor.com/mcp/docs/scene3d |
| `action-editor://skills/choose-a-voice` | https://www.actioneditor.com/mcp/docs/choose-a-voice |
| `action-editor://skills/link-ingestion` | https://www.actioneditor.com/mcp/docs/link-ingestion |
| `action-editor://skills/media-understand` | https://www.actioneditor.com/mcp/docs/media-understand |
| `action-editor://skills/tool-reference` | https://www.actioneditor.com/mcp/docs/tool-reference |
| `action-editor://skills/chatgpt-setup` | https://www.actioneditor.com/mcp/docs/chatgpt-setup |
| `action-editor://skills/sets` | https://www.actioneditor.com/mcp/docs/sets |
| `action-editor://skills/product-lab` | https://www.actioneditor.com/mcp/docs/product-lab |
| `action-editor://skills/local-ai-inventory` | https://www.actioneditor.com/mcp/docs/local-ai-inventory |
| `action-editor://skills/where-jobs-run` | https://www.actioneditor.com/mcp/docs/where-jobs-run |

## Troubleshooting

| Issue | Fix |
|-------|-----|
| No Create button | Enable Developer mode first |
| Connection fails | Check URL and key; try `?key=` format |
| Tools not in chat | Enable app per conversation via + menu |
| Browser tool errors | Open signed-in Extensible Content tab |
| Unauthorized on tools | Key revoked or wrong key in URL |

Full docs: https://www.actioneditor.com/mcp/docs
