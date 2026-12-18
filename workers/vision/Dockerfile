# SaladCloud vision image (`action-editor-vision`). Build context is the repo root.
#
# A thin server (workers/vision/src/server.mjs) on the shared worker modules:
# Qwen3-VL 8B on a CUDA llama-server, the ONNX face/object/text index,
# CLIP ViT-B/32 sentence windows, the Marqo NSFW nudity check, YuNet + AuraFace and the
# app's browser translation models (opus-mt and M2M100 through transformers.js).
# No transcription, no Chrome, no ComfyUI, no runtime pack.
#
# Every weight is baked here: a Salad node can be replaced before a download
# finishes, so nothing is left for after boot (workers/ai-image-video/src/vision-ready.mjs
# lists what /readyz checks). The bake is the first layers so a worker source
# change rebuilds only the tail.
#
# CUDA: the llama.cpp server-cuda images are built on CUDA 12.8.1 / Ubuntu
# 24.04 (.devops/cuda.Dockerfile), so this image uses the same runtime and
# the copied binary finds matching libraries. A 12.x runtime needs driver
# 525.60 or newer (CUDA minor-version compatibility); restrict the
# container group to GPU classes whose nodes report that
# (docs/salad-vision.md). The transcribe image stays on CUDA 11.8 for older
# nodes; this one does not.
#
# The pin is a build number from ghcr.io/ggml-org/llama.cpp's tag list
# (server-cuda-b<build>); b12063 was the newest on 2026-11-03.
ARG LLAMA_CPP_VERSION=b12063
FROM ghcr.io/ggml-org/llama.cpp:server-cuda-${LLAMA_CPP_VERSION} AS llama

# cuDNN 9 rides in the base: onnxruntime-node's CUDA provider loads
# libcudnn.so.9 or refuses, and the index models that ask for the card then
# run on the 4 vCPUs. The CPU path stays the fallback (ort-session.mjs), so
# nothing below fails the build over the card path.
FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04

# The model mirror (<Supabase URL>/storage/v1/object/public/models), passed by the build
# workflow. No default: an empty mirror falls back to huggingface.co.
ARG HF_MIRROR_BASE=""
ENV DEBIAN_FRONTEND=noninteractive \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    HF_MIRROR_BASE=${HF_MIRROR_BASE} \
    EC_TRANSFORMERS_DIR=/opt/translate-js \
    EC_TRANSLATE_MODELS=/opt/translate-models \
    EC_TRANSLATE_OFFLINE=1 \
    LLAMA_SERVER_CUDA_BIN=/opt/llama/llama-server-cuda \
    LLM_CTX=8192 \
    WORKER_IMAGE_FAMILY=vision \
    WORKER_NO_CHROME=1 \
    FLEET_ENABLE_COMFY=0 \
    WORKER_GPU=1 \
    PORT=3000

# Retry: Ubuntu's security pocket can 404 a package that apt-get update just listed.
RUN set -eux; \
    ok=0; \
    for i in 1 2 3; do \
      if apt-get update && apt-get install -y --no-install-recommends \
            python3 python3-pip ca-certificates curl xz-utils unzip; then \
        ok=1; break; \
      fi; \
      echo "apt attempt ${i} failed"; sleep 8; \
    done; \
    test "$ok" = 1; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz \
        | tar -xJ -C /usr/local --strip-components=1
# FFmpeg: our own LGPL build (scripts/desktop/ffmpeg-lgpl, target
# linux-x64-server), not Ubuntu's apt ffmpeg (built with --enable-gpl and
# libx264, which would make this published image ship GPL code). It has no
# software H.264 encoder; H.264, where needed, is the GPU's (h264_nvenc).
# workers/ai-image-video/scripts/check-ffmpeg-lgpl.sh fails the build if this is ever a
# GPL build again.
COPY workers/ai-image-video/vendor/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz workers/ai-image-video/scripts/install-ffmpeg-lgpl.sh /tmp/ffmpeg/
RUN bash /tmp/ffmpeg/install-ffmpeg-lgpl.sh /tmp/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz && rm -rf /tmp/ffmpeg

# Ubuntu 24.04's pip (24.0) stays as packaged: upgrading it fails with
# "Cannot uninstall pip 24.0, RECORD file not found" (Build Vision #3).

# The CUDA llama-server and its libraries. llm-runtime.mjs prefers
# /opt/llama/llama-server-cuda; the plain name is the path the shared
# readiness list knows.
COPY --from=llama /app /opt/llama-stage
RUN set -eux; \
    mkdir -p /opt/llama; \
    mv /opt/llama-stage/llama-server /opt/llama/llama-server-cuda; \
    find /opt/llama-stage \( -type f -o -type l \) \( -name '*.so' -o -name '*.so.*' \) -exec cp -a {} /opt/llama/ \;; \
    rm -rf /opt/llama-stage; \
    ln -s llama-server-cuda /opt/llama/llama-server; \
    ldconfig -n /opt/llama || true; \
    /opt/llama/llama-server-cuda --version 2>&1 | head -n 2 || true

WORKDIR /app/ai-image-video
COPY workers/ai-image-video/package.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev
# Best effort for the card path: onnxruntime-node fetches its CUDA
# provider from NuGet at install (script/install.js; linux/x64 defaults to
# the manifest it calls cuda12). The package is pinned to 1.26.0 in
# workers/ai-image-video/package.json: from 1.27 the default GPU package is built for
# CUDA 13, and on this CUDA 12.8 base that provider is on disk but cannot
# load (vision-sha-9ee8c42 ran on the CPU that way, 2026-11-04).
# When the install left it out, one more try, then a log line either way.
# Never fails the build: without the provider or the base image's cuDNN,
# the index runs on the CPU as before, and /readyz reports it with the error.
RUN ORT_CUDA=node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so; \
    if [ ! -s "$ORT_CUDA" ]; then \
      ONNXRUNTIME_NODE_INSTALL=cuda12 npm rebuild onnxruntime-node || true; \
    fi; \
    ls -l "$ORT_CUDA" /usr/lib/x86_64-linux-gnu/libcudnn.so.9 \
      || echo "WARN: onnxruntime CUDA provider or cuDNN missing; the ONNX index will run on the CPU"

# Only the scripts the steps below run. The whole folder comes after the
# weights (with the worker source): copied here, an edit to any script in it
# rebuilt every weight layer below on the next build.
COPY workers/ai-image-video/scripts/check-ffmpeg-lgpl.sh workers/ai-image-video/scripts/install-translate.sh workers/ai-image-video/scripts/fetch-translate-models.mjs workers/ai-image-video/scripts/bake-vision-weights.sh ./scripts/
RUN bash scripts/check-ffmpeg-lgpl.sh

# Translation: the app's in-browser models (opus-mt CC-BY-4.0, M2M100 MIT)
# through transformers.js on the CPU, in its own folder so its
# onnxruntime-node does not move the index's (workers/ai-image-video/src/translate-box.mjs).
# Replaced the Argos packs.
COPY workers/ai-image-video/src/translate-local.mjs workers/ai-image-video/src/translate-plan.mjs ./src/
RUN bash scripts/install-translate.sh

# Qwen3-VL 8B, the ONNX index, PP-OCR, CLIP ViT-B/32, YuNet and AuraFace.
# HF_TOKEN is optional (a mounted secret, never a layer).
RUN --mount=type=secret,id=hf_token \
    set -eux; \
    if [ -s /run/secrets/hf_token ]; then export HF_TOKEN="$(cat /run/secrets/hf_token)"; fi; \
    bash scripts/bake-vision-weights.sh

# The nudity check: Marqo/nsfw-image-detection-384 as ICIJ's ONNX conversion
# (both Apache-2.0, unmodified), from the models bucket, else Hugging Face,
# pinned by revision and sha256 (workers/ai-image-video/src/stack-plan.mjs, nsfw-384).
ARG NSFW_REPO=ICIJ/nsfw-image-detection-384-onnx
ARG NSFW_REV=4f63fac119fb24a9d98393e57549b1427530ca52
ARG NSFW_FILE=marqo-nsfw-384.onnx
ARG NSFW_SHA256=50256dde930a4ceeb8953246ba7345158e02cc0a201a173402ab3e6e3a76f40a
RUN set -eux; \
    mkdir -p /opt/nsfw; \
    rel="${NSFW_REPO}/resolve/${NSFW_REV}/${NSFW_FILE}"; \
    curl -fL --retry 5 --retry-delay 2 -o /opt/nsfw/marqo-nsfw-384.onnx "${HF_MIRROR_BASE}/${rel}" \
      || curl -fL --retry 5 --retry-delay 2 -o /opt/nsfw/marqo-nsfw-384.onnx "https://huggingface.co/${rel}"; \
    echo "${NSFW_SHA256}  /opt/nsfw/marqo-nsfw-384.onnx" | sha256sum -c -

# Who is talking (workers/ai-image-video/src/speakers.mjs): pyannote segmentation 3.0
# (MIT, CNRS) and NeMo TitaNet small (CC-BY-4.0, NVIDIA), both as sherpa-onnx
# exports, pinned by checksum. The archive opens with Python (no bzip2 in the
# apt layer, and adding it would rebuild the whole bake). sherpa-onnx-node itself comes with the npm
# install above. Without these files the box reports speakers=0 and the app
# sends the pass elsewhere, so a failed download fails the build here.
ARG SPEAKER_SEGMENTATION_URL=https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2
ARG SPEAKER_SEGMENTATION_SHA=24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488
ARG SPEAKER_EMBEDDING_URL=https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx
ARG SPEAKER_EMBEDDING_SHA=ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e
RUN set -eux; \
    mkdir -p /opt/speakers /tmp/seg; \
    curl -fL --retry 5 --retry-delay 2 -o /tmp/seg.tar.bz2 "$SPEAKER_SEGMENTATION_URL"; \
    echo "${SPEAKER_SEGMENTATION_SHA}  /tmp/seg.tar.bz2" | sha256sum -c -; \
    python3 -c "import tarfile; tarfile.open('/tmp/seg.tar.bz2').extractall('/tmp/seg', filter='data')"; \
    mv "$(find /tmp/seg -name model.onnx | head -1)" /opt/speakers/pyannote-segmentation-3-0.onnx; \
    rm -rf /tmp/seg /tmp/seg.tar.bz2; \
    curl -fL --retry 5 --retry-delay 2 -o /opt/speakers/nemo_en_titanet_small.onnx "$SPEAKER_EMBEDDING_URL"; \
    echo "${SPEAKER_EMBEDDING_SHA}  /opt/speakers/nemo_en_titanet_small.onnx" | sha256sum -c -; \
    [ -s /opt/speakers/pyannote-segmentation-3-0.onnx ]

# sherpa-onnx-node in its own layer after the weights, not in package.json:
# a package.json change would rebuild the npm layer and every weight layer
# after it, and the Clore images would pull a package they have no models for.
# It carries its own ONNX Runtime, so speakers.mjs runs it in a child process.
RUN npm install --omit=dev --no-save --no-audit --no-fund sherpa-onnx-node@2.0.1 \
 && node -e "require('sherpa-onnx-node')"

# Worker source and the rest of the scripts last: a change here rebuilds only
# these layers and the next.
COPY workers/ai-image-video/scripts ./scripts
COPY workers/ai-image-video/src ./src
RUN rm -f scripts/load-after-boot.sh scripts/stage-nvidia-gl.sh scripts/clore-onstart.sh
COPY workers/vision/src /app/vision/src

# The family marker is what the box reads (src/image-family.mjs); the
# no-language-mode marker refuses the 27B text mode this image never has.
ARG WORKER_IMAGE_TAG=vision
RUN mkdir -p /opt/ec && echo vision > /opt/ec/image-family \
 && printf '%s\n' "$WORKER_IMAGE_TAG" > /opt/ec/image-tag \
 && : > /opt/ec/no-language-mode

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+ (process.env.PORT||3000) +'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/vision/src/boot.mjs"]
