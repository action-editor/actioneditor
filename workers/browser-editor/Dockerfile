# Browser video editor for Clore. One image for every card.
#
# Headless Chrome for edit, clip ideas, export, social copy and the vision
# backup. The language model is picked at boot from the card
# (src/llm-tier.mjs): Qwen 3.5 9B on a 12 GB card with shader-f16, Qwen 3.5
# 4B on 8 GB, the baked Qwen 3 0.6B otherwise. The tier's weights,
# Chatterbox, Whisper, Kokoro, and the translation models (the app's
# browser models through transformers.js) download after
# boot (scripts/load-after-boot.sh). /readyz stays 503 until they are on
# disk. Clore keeps the box while that runs. This image does not go on
# SaladCloud.
#
# WORKER_MAX_CONTEXTS is deliberately unset. The pool pins three users
# (workers/ai-image-video/src/config.mjs). A fourth pauses the one who has had a turn.
# Chrome stays up so the Qwen can answer with no editor job.
#
# Build context is the repo root.

FROM mcr.microsoft.com/playwright:v1.61.1-noble

RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		libvulkan1 \
		vulkan-tools \
		mesa-vulkan-drivers \
		ca-certificates \
		curl \
		fontconfig \
		python3 \
		python3-pip \
	&& rm -rf /var/lib/apt/lists/*

# The model mirror (<Supabase URL>/storage/v1/object/public/models), passed by the build
# workflow. No default: an empty mirror falls back to huggingface.co.
ARG HF_MIRROR_BASE=""
ENV NVIDIA_DRIVER_CAPABILITIES=all \
	NVIDIA_VISIBLE_DEVICES=all \
	NODE_ENV=production \
	CHROME_TEMPLATE_PROFILE=/data/chrome-template \
	CHROME_PROFILES_ROOT=/data/chrome-profiles \
	HF_MODELS_DIR=/opt/models \
	HF_MIRROR_BASE=${HF_MIRROR_BASE} \
	QWEN9B_WASM=/opt/models/mlc-wasm/Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm \
	QWEN4B_WASM=/opt/models/mlc-wasm/Qwen3.5-4B-q4f16_1_cs1k-webgpu.wasm \
	EC_TRANSFORMERS_DIR=/opt/translate-js \
	EC_TRANSLATE_MODELS=/opt/translate-models \
	EC_TRANSLATE_OFFLINE=1 \
	PORT=3000 \
	WORKER_GPU=1 \
	WORKER_GLOBAL_DRAIN=1 \
	WORKER_REQUIRE_NVIDIA_SMI=1 \
	REQUIRE_GPU_HARDWARE=1 \
	LIVESTREAM_ENABLED=0

WORKDIR /app

COPY workers/ai-image-video/package.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev

COPY workers/ai-image-video/src ./src
COPY workers/ai-image-video/scripts ./scripts
RUN cp scripts/clore-onstart.sh /root/onstart.sh && chmod 755 /root/onstart.sh
# The editor's font catalog (lib/font-categories.ts) as system fonts, so a
# template's "Inter" or "Bebas Neue" is a real face in headless Chrome whether
# or not the page fetched it from Google. Fails the build if a family is missing.
RUN node scripts/install-fonts.mjs

RUN mkdir -p /data/chrome-profiles /data/chrome-template

# The family marker is what the box reads (src/image-family.mjs). The sha tag
# is baked last so a new tag does not invalidate the layers above.
ARG WORKER_IMAGE_TAG=browser-editor
RUN mkdir -p /opt/ec && echo browser-editor > /opt/ec/image-family \
	&& printf '%s\n' "$WORKER_IMAGE_TAG" > /opt/ec/image-tag

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:'+ (process.env.PORT||3000) +'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/boot.mjs"]
