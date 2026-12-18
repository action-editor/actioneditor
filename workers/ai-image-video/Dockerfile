# Clore 3090 worker. ComfyUI. No Chromium.
#
# The container loads the app over HTTP (WORKER_APP_BASE_URL). It does not
# bundle the app's source and it does not bake in-Chrome weights.
#
# Ubuntu 24.04, not Debian. Clore's restart entrypoint only accepts Ubuntu,
# CentOS, Rocky, or RHEL, and a Debian base exits before SSH or the worker
# starts. Chromium is not in this pull.

FROM ubuntu:24.04

RUN apt-get update \
	&& DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
		ca-certificates \
		curl \
		git \
		procps \
		python3 \
		xz-utils \
	&& curl -fsSL https://nodejs.org/dist/v20.20.2/node-v20.20.2-linux-x64.tar.xz \
		| tar -xJ -C /usr/local --strip-components=1 \
	&& rm -rf /var/lib/apt/lists/*

# FFmpeg: our own LGPL build (scripts/desktop/ffmpeg-lgpl, target
# linux-x64-server), the same recipe as the desktop app's. No software H.264
# encoder: H.264 comes from the GPU (src/h264-encode.mjs). install-comfy.sh no
# longer installs Ubuntu's ffmpeg, which is GPL (x264).
COPY vendor/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz scripts/install-ffmpeg-lgpl.sh scripts/check-ffmpeg-lgpl.sh /tmp/ffmpeg/
RUN bash /tmp/ffmpeg/install-ffmpeg-lgpl.sh /tmp/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz \
	&& bash /tmp/ffmpeg/check-ffmpeg-lgpl.sh && rm -rf /tmp/ffmpeg

# Let the GPU runtime expose the NVIDIA driver (graphics + compute + video).
ENV NVIDIA_DRIVER_CAPABILITIES=all \
	NVIDIA_VISIBLE_DEVICES=all \
	NODE_ENV=production \
	CHROME_TEMPLATE_PROFILE=/data/chrome-template \
	CHROME_PROFILES_ROOT=/data/chrome-profiles \
	HF_MODELS_DIR=/opt/models \
	PORT=3000

WORKDIR /app

# Do not download a browser. This image never opens Chrome.
COPY package.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev

# Only the files the bake below reads. Docker invalidates a layer when anything
# copied above it changes, and the bake costs ~7GB of download and ~18 minutes —
# so copying all of src/ and scripts/ here meant that editing the worker's request
# handler, or a soak-test script the bake never opens, threw away every weight and
# re-downloaded it. verify-models.mjs deliberately resolves through
# src/local-models.mjs, which is why those runtime files come along — including
# everything local-models.mjs imports, or the verify step fails to resolve a module
# that only arrives with `COPY src ./src` below.
COPY scripts/fetch-models.mjs scripts/verify-models.mjs ./scripts/
COPY src/local-models.mjs src/model-mirror.mjs src/model-plan.mjs src/stack-plan.mjs ./src/

# Bake AI model weights (Kokoro/Whisper/GGUF) into the image so the worker never
# depends on huggingface.co at request time — SaladCloud datacenter IPs get
# intermittent 403s from HF, which otherwise fails TTS/STT/LLM jobs mid-flight.
# This RUN needs network (GitHub Actions' IP is not blocked); pass a build-time
# HF_TOKEN if you hit rate limits, as a BuildKit secret (never a build arg: an arg
# stays readable in the pushed image's history): `--secret id=hf_token,env=HF_TOKEN`.
#
# MODEL_BAKE decides how much lands here: `core` (the default, ~0.4GB) carries the
# weights nearly every job opens and streams the rest from the mirror; `all` is the
# historical ~5GB image. Lean is the default because the image is pulled on every
# node allocation and Salad reallocates constantly — a 6.2GB pull is ~12 minutes
# during which a slow node is replaced by another slow node, which is how the group
# spent 89 minutes creating instances and running none. See src/model-plan.mjs.
#
# PREWARM_BROWSER_AI=1 additionally bakes the ~1GB talking-portrait pack
# (JoyVASA + LivePortrait). It has to be an ARG to be settable at all: the script
# reads it from the environment, and a build has no environment but the one the
# ARGs declare, so without this line the pack could never be baked and
# editor_generate_portrait would report "no model installed" on every Salad node.
ARG PREWARM_BROWSER_AI=""
ARG MODEL_BAKE="none"
RUN --mount=type=secret,id=hf_token \
	if [ "$MODEL_BAKE" = "none" ]; then \
		echo "[fetch-models] MODEL_BAKE=none — skipping in-Chrome weights"; \
	else \
		if [ -s /run/secrets/hf_token ]; then export HF_TOKEN="$(cat /run/secrets/hf_token)"; fi; \
		PREWARM_BROWSER_AI="$PREWARM_BROWSER_AI" \
			MODEL_BAKE="$MODEL_BAKE" \
			node scripts/fetch-models.mjs; \
	fi

# A successful download does not mean the runtime can find the file. Resolve every
# required weight through the same mapping the worker's routes use, so a repo that
# moved a path — or a pack baked in a layout the loader doesn't ask for — fails the
# build instead of shipping a feature that silently reports "no model installed".
#
# HF_MIRROR_BASE is what extends that guarantee to the weights this tier did NOT
# bake: the verifier HEADs each one on the bucket, so "the runtime will stream it"
# is checked here rather than discovered when a customer's job falls through to
# huggingface.co. Without it the streamed files are reported as unproven, and a lean
# image is a hope instead of a promise.
ARG HF_MIRROR_BASE=""
RUN if [ "$MODEL_BAKE" = "none" ]; then \
		echo "[verify-models] MODEL_BAKE=none — nothing to verify"; \
	else \
		PREWARM_BROWSER_AI="$PREWARM_BROWSER_AI" MODEL_BAKE="$MODEL_BAKE" \
			HF_MIRROR_BASE="$HF_MIRROR_BASE" \
			node scripts/verify-models.mjs; \
	fi

# Comfy installer scripts + locked nodes. Do NOT run install-comfy.sh here —
# three CUDA venvs blow the GitHub runner disk (ENOSPC on every Clore bake).
# The rented box runs it on first boot (src/comfy-install.mjs).
COPY scripts/install-comfy.sh scripts/ensure-python311.sh scripts/torch-pep585-schema.py \
	scripts/install-face-venv.sh \
	scripts/install-kokoro-sidecar.sh ./scripts/
COPY comfy ./comfy
ARG INCLUDE_COMFY="0"
ARG INSTALL_COMFY_RIG="0"

COPY stream ./stream
COPY scripts/install-stream.sh ./scripts/
# mediaMTX + program slate. Off on the 3090 Comfy image (INCLUDE_STREAM=0).
ARG INCLUDE_STREAM="0"
RUN INCLUDE_STREAM="$INCLUDE_STREAM" bash scripts/install-stream.sh

# llama-server binary only. Do not bake the 17GB Qwen GGUF (Clore pull timeout).
# INCLUDE_LLM_CUDA=1 needs nvcc (CUDA devel image). Leave 0 on GitHub runners.
COPY scripts/install-llm.sh ./scripts/
ARG INCLUDE_LLM="0"
ARG INCLUDE_LLM_CUDA="0"
RUN INCLUDE_LLM="$INCLUDE_LLM" INCLUDE_LLM_CUDA="$INCLUDE_LLM_CUDA" bash scripts/install-llm.sh

# Real-ESRGAN ncnn (~45MB). Own layer so upscale-script edits do not rebuild
# Torch or mediaMTX. INCLUDE_COMFY=0 Salad images skip it.
COPY scripts/install-upscale.sh ./scripts/
ARG INCLUDE_COMFY="0"
RUN INCLUDE_COMFY="$INCLUDE_COMFY" bash scripts/install-upscale.sh

# Every image is open-models-only (D17, 2026-12-03): no model whose weights or
# training data forbid commercial use. The body-pose pair (YOLOX-m HumanArt,
# RTMPose-m body7) is gone for that reason; posture is read from box shapes.
# The marker is what the AMI checks (workers/aws/ai-image-video/build-ami.sh).
RUN mkdir -p /opt/ec && touch /opt/ec/open-models-only && rm -rf /opt/pose

# Translation: the app's in-browser models (opus-mt CC-BY-4.0, M2M100 MIT)
# through transformers.js on the CPU, baked (about 2.1 GB of models and
# 0.4 GB of packages); src/translate-box.mjs answers /control/translate with
# them. Replaced Argos Translate. Own layer, before the worker JS.
ENV EC_TRANSFORMERS_DIR=/opt/translate-js \
	EC_TRANSLATE_MODELS=/opt/translate-models \
	EC_TRANSLATE_OFFLINE=1
COPY scripts/install-translate.sh scripts/fetch-translate-models.mjs ./scripts/
COPY src/translate-local.mjs src/translate-plan.mjs ./src/
RUN bash scripts/install-translate.sh

# Worker JS last so drain edits do not re-download Torch.
# A new clore-sha-* bakes this COPY — SSH-copy of a file onto a live box is drift.
COPY src ./src
COPY scripts ./scripts
# Clore runs /root/onstart.sh on every restart. The create command does not.
RUN cp scripts/clore-onstart.sh /root/onstart.sh && chmod 755 /root/onstart.sh
# Ambient beds shipped in the tree (waves.ogg, cut from a public-domain recording).
COPY assets ./assets
# Small CC0 / public-domain loops under speech. After COPY src so this does not rebuild Torch.
# INCLUDE_COMFY=0 Salad images skip it; first-boot prefetch still fills a gap.
ARG INCLUDE_COMFY="0"
RUN if [ "$INCLUDE_COMFY" = "1" ]; then \
		node scripts/fetch-comfy-weights.mjs --bundle=ambient-beds --no-compile; \
	fi

# Persistent Chrome profiles (Cache Storage / IndexedDB for model weights).
#
# These stay empty in the image. `npm run prewarm` is what fills the template
# profile, and it cannot run here: it needs WORKER_TOKEN_SECRET and a reachable
# deployment to authorize against. A Salad volume also mounts over /data, so a
# profile baked into this layer would be shadowed the moment one is attached.
# Warm it on the node after deploy, against the volume that will keep it.
RUN mkdir -p /data/chrome-profiles /data/chrome-template

# Livestream follows INCLUDE_STREAM. The 3090 image passes 0.
ARG INCLUDE_STREAM="0"
ENV LIVESTREAM_ENABLED=${INCLUDE_STREAM} \
	WORKER_NO_CHROME=1 \
	WORKER_NO_LIVESTREAM=1

# Bake the immutable tag last so a new sha tag does not rebuild weights. The
# family marker is what the box reads (src/image-family.mjs); an order env
# naming another family's tag no longer changes what this box is.
ARG WORKER_IMAGE_TAG=""
ENV WORKER_IMAGE_TAG=$WORKER_IMAGE_TAG
RUN mkdir -p /opt/ec && echo ai-image-video > /opt/ec/image-family \
	&& printf '%s\n' "$WORKER_IMAGE_TAG" > /opt/ec/image-tag

EXPOSE 3000

# Basic container healthcheck (Salad also gets a readiness probe from its config).
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:'+ (process.env.PORT||3000) +'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# boot.mjs relaunches controller after a JS runtime-pack apply (exit 75).
CMD ["node", "src/boot.mjs"]
