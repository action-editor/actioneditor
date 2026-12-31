---
title: Action Editor worker
emoji: 🎬
colorFrom: indigo
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
hf_oauth: true
hf_oauth_scopes:
  - write-repos
---

# Your own Action Editor machine

You need a Hugging Face PRO plan ($9 a month): Hugging Face runs Docker Spaces only for paid accounts. Duplicate this Space to your account, keep the free CPU Basic hardware, and add one secret:

- `AE_API_KEY`: an Action Editor API key (Action Editor → Settings → Connect AI apps).

If your Action Editor site is not www.actioneditor.com, leave `AE_API_KEY` empty while you duplicate. First add a variable, then the secret:

- `AE_APP_URL`: the address of your site (`https://…`). Without it, your copy sends the key to www.actioneditor.com.

Then paste your Space address (`https://<you>-<space>.hf.space`) in Action Editor → Settings → Your own cloud machine.

While it runs, your editor sessions, exports and narration from your phone, an AI assistant (MCP) or a slower computer run here, on your Space, instead of on Action Editor's cloud. CPU Basic works, but exports are slower than on a GPU and the AI Director's larger model does not run on it.

This Space runs only jobs for the account whose key it has. Nobody else's work runs on it.

## This Space's page

Open your Space and sign in with Hugging Face to see its control page: whether it is running, a few jobs you can run right here (narrate a script, captions from audio, translate, a PowerPoint deck to video, a GIF, and a message to the AI Director, which runs Qwen 3.5 4B on the Space: a 2.7 GB download the first time, and minutes per answer on CPU Basic), your recent jobs with their files, and a live view of the Space's editor while it works. Only you, the Space's owner, can use it; anyone else sees only that this is an Action Editor worker. To let someone else in, add a variable `AE_PANEL_USERS` with their Hugging Face names, comma separated.

Files made here stay on the Space only until it restarts. To keep them, pick a private bucket in your own Hugging Face account on the page:

1. Sign in on your Space's page. Hugging Face asks you to let the Space write to your repositories: that lets it save into a bucket of yours. It cannot make or delete one.
2. Under **Your Hugging Face bucket**, pick one of your buckets and press **Save to this bucket**. No bucket yet? Make one at [huggingface.co/new-bucket](https://huggingface.co/new-bucket) (choose Private), then press ↻.

Then every file a job makes here is saved to that bucket, in a folder per day, and so is the list of recent jobs, so both are still there after a restart. The files go from the Space straight to your bucket, never through Action Editor. After a restart the Space needs you to open its page once before it can save again (it keeps your sign-in only in memory and in your browser).

To save even when nobody has opened the page since a restart, use S3 keys instead: at [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens), open a write token's menu and choose **Generate S3 credentials**, then add the secrets `AE_HF_BUCKET` (such as `my-videos`), `AE_HF_S3_ACCESS_KEY_ID` and `AE_HF_S3_SECRET_ACCESS_KEY` (optional: `AE_HF_BUCKET_FOLDER`) and restart. With these secrets the page shows that bucket and no picker.

## Connect an AI assistant (MCP)

Claude and other AI assistants can run the page's jobs on your Space directly, over MCP: they talk to your Space only, never to Action Editor. On the page, under **Connect an AI assistant**, make a key and copy the address it shows (once). Then:

- **Claude (claude.ai or the desktop app):** Settings → Connectors → Add custom connector, and paste the address.
- **Claude Code:** `claude mcp add --transport http my-space <the address>`.
- **Other assistants:** the address, or `https://<you>-<space>.hf.space/mcp` with the header `Authorization: Bearer <key>`.

The assistant gets one tool per form (narrate, captions from audio, translate, export a deck, make a GIF, ask the Director) and `job_status`, `list_jobs` and `cancel_job`. It hands in files as an https link or, for small ones, as base64, and gets download links back (and the files land in your bucket). Anyone with the address can run jobs on your Space, so keep it like a password and revoke it on the page if it gets out. Keys are kept in your bucket, so they survive a restart; after a restart they work again once you have opened the page (with a sign-in bucket) or right away (with S3-key secrets). Keep the Space public so assistants can reach it: its page and the MCP address are locked either way.
