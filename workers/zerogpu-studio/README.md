---
title: Action Editor Studio
emoji: 🎬
colorFrom: gray
colorTo: blue
sdk: gradio
sdk_version: 5.49.1
python_version: "3.12"
app_file: app.py
startup_duration_timeout: 1h
pinned: false
license: apache-2.0
short_description: Image, video, talking clips and street interviews on ZeroGPU
hf_oauth: true
hf_oauth_scopes:
  - write-repos
---

Image and video models on your own ZeroGPU time: Qwen-Image, Qwen Image Edit 2511,
FLUX.2 klein 4B, Wan 2.2 A14B (image to video; from text, klein draws the first frame), Wan 2.2 TI2V 5B,
Wan 2.2 S2V 14B talking clips, and a street interview maker.

3D rooms and object bakes run in Blender 4.2 on the Space's CPU, so they use no GPU minutes: `room` builds a
photo-mapped box from a room's size and wall photos (straighten or fill the photos first with `edit` jobs), and
`object_bake` re-centres, scales or re-exports a `.glb`. Both are API kinds (`/start`). Blender is GPL-3.0 and runs as
a separate program, downloaded from download.blender.org when the Space starts; its source is at
https://download.blender.org/source/.

A product's 3D model (`product_mesh`, the 3D model tab) is made from one photo with TRELLIS, the way Action
Editor's GPU machines make it: clear glass gets a solid stand-in first if you tick it, a small photo is sharpened, a
photo with no plain backdrop is drawn again on one (FLUX.2 klein), then one GPU call of about a minute makes the mesh.
Unwrapping it, baking its texture and closing its back run on the Space's CPU, so they use no GPU minutes. The
result is a `.glb`. Code: microsoft/TRELLIS (MIT, commit `193e050`) with FlexiCubes (Apache-2.0), TRELLIS-image-large
weights (MIT), DINOv2 ViT-L/14-reg (Apache-2.0), spconv (Apache-2.0) and xformers (BSD-3-Clause). Only the mesh is
made: TRELLIS' renderers with non-commercial licences (nvdiffrast, diffoctreerast, diff-gaussian-rasterization) and
kaolin are not installed and are blocked from loading.

Speech in a person's own voice (`voice`) is an API kind too. Action Editor's HighLevel workflows send it, because the
machines they run on have no graphics card. The given text is said in the voice of a short recording, in one GPU call, and
the result is a `.wav`. The engine is Chatterbox by Resemble AI (code and weights MIT). It is set up in the background when
the Space starts, with libraries of its own (one of them, soxr, is LGPL-2.1 or later), and runs in a process of its own.
Every sound it makes carries Resemble AI's inaudible watermark (Perth, MIT). The recording is deleted when the job ends, or
is stopped with `/stop`; that of a job nobody asks for again is deleted by the first call after a day.
Use only a voice whose owner said yes.

Long work runs as many short GPU calls (2.5 s or 5 s of video each), so a
30-second video or a whole interview fits within ZeroGPU's per-call limit.
Each result shows the GPU seconds it used. A long job can be paused after any piece, resumed
(even after reloading the page, with its job id), or stopped with what is finished kept: a
video's finished segments, an interview's finished lines, a talking clip's finished chunks.

A video's pieces show under it, one player each: delete a piece (and restore it), make one
again with a new seed and new text (a piece in the middle is redrawn from its own first frame
to its own last frame with Wan's first-and-last-frame mode, so it still joins its neighbours),
or add more seconds at the end. Pieces are kept for 24 hours, until the Space restarts.

Jobs sent through the API (`/start`, `/step`) keep nothing here for long: a job's inputs are deleted when it
ends and its results an hour later. Download them, or ask for a copy in your own bucket (`save: true`).
With `save: true` the job is written to your bucket (`job.json`, and settings and inputs when asked) before it
starts: if that fails, `/start` refuses the job and no GPU time is used. Each result is saved as it is made, and
`job.json` lists them. If your bucket stops taking files during a job, `/step` answers `save_blocked: true` and makes
nothing more until the results so far are saved; `/stop` ends the job and keeps what is finished.

Signed in with Hugging Face, each job's results are kept in a private bucket in your own
account (`your-name/action-editor-studio`, one folder per job), as each piece is finished;
the inputs and the settings too, if you tick those boxes. Make the bucket once first, at
huggingface.co/new-bucket (name `action-editor-studio`, Private): signing in lets the Space write
to it, not create it. If your GPU minutes run out, the job
pauses with everything kept, and Resume carries on once they refill.

Talking clips and interviews speak in 8 languages (Kokoro's 54 voices: English, Spanish,
French, Italian, Portuguese, Hindi, Japanese, Chinese). Text written in another language
than the voice's is translated first, and the translation shows in an editable box before
any GPU time is used; in an interview each line goes into its own speaker's language.

The models, the LoRAs (lightx2v) and Kokoro-82M speech are Apache-2.0. Speech runs on the
CPU without eSpeak, with Action Editor's own pronunciation rules. Translation runs on the CPU
too: Helsinki-NLP OPUS-MT (CC BY 4.0, Tiedemann & Thottingal, 2020) and M2M100 418M (MIT, Meta).

## An AI machine for Action Editor

[Action Editor](https://actioneditor.com) is a free video editor that runs in your browser:
captions, narration, music, titles, cutting and export for TikTok, Reels and Shorts all happen
on your own device. Its AI (images, video, talking clips, street interviews) needs a powerful
GPU, and you choose whose:

- **Your own computer**, if it has a strong graphics card: the Action Editor desktop app runs
  the AI models on it.
- **A GPU you rent yourself**: your own AWS machine (Settings → My GPU), or RunPod, a Hugging
  Face Space or Modal (Settings → Your own cloud machine). You pay the provider by the minute,
  and Action Editor uses no credits.
- **This Space**: the quickest of all. It runs on your Hugging Face account's ZeroGPU time, so
  there is no machine to rent, start or stop, and you only use GPU time while a picture or
  video is being made.

Make your pictures, videos, talking clips and interviews here, then finish the video in
Action Editor. Either download them here and upload them to Action Editor, or connect your
Hugging Face bucket in Action Editor (Settings, storage: Hugging Face) and work with your
creations there directly, with nothing to download or upload.

## Use it from an AI assistant (MCP)

Claude and other assistants can run the studio's jobs themselves, on your own GPU minutes:

- **Through Hugging Face:** add this Space at huggingface.co/settings/mcp, then connect your assistant to `https://huggingface.co/mcp` and sign in with Hugging Face (works in claude.ai).
- **Straight to the Space:** `claude mcp add --transport http action-editor-studio https://<you>-<space>.hf.space/gradio_api/mcp/ --header "Authorization: Bearer hf_..."` with a token of yours (Read is enough; Write to save results to your bucket).

The tools are start_job, step_job (call until done) and stop_job; the API tab lists the settings.

## Use it from code

Every tab is a job you can start and step through the API (`/start`, then `/step` until done),
with your Hugging Face token so the GPU time is billed to you. See the **API** tab for the
Python example and every setting.
