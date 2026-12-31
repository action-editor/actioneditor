# SaladCloud only. This image carries Whisper and CTranslate2.
# A Salad machine can be replaced before a download finishes, so nothing
# this container needs is left for after boot.
#
# Oldest stack that still runs Whisper small word timestamps on a GPU:
# CUDA 11.8 (host driver >= 450.80) and compute capability >= 7.0 (GTX 1650).
# CTranslate2 4.x wheels are CUDA 12 and need a newer driver. float16 is not
# available below Turing, so Pascal cards are out.
# Build context is the repo root.
FROM nvidia/cuda:11.8.0-cudnn8-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    WHISPER_MODEL_DIR=/opt/whisper/small \
    PORT=3000 \
    WORKER_IMAGE_FAMILY=transcribe \
    WORKER_IMAGE_TAG=transcribe \
    PYTHONUNBUFFERED=1

# Retry: Ubuntu's security pocket can 404 a package that apt-get update just listed.
RUN set -eux; \
    ok=0; \
    for i in 1 2 3; do \
      if apt-get update && apt-get install -y --no-install-recommends \
            python3 python3-pip python3-dev build-essential pkg-config \
            ca-certificates curl xz-utils; then \
        ok=1; break; \
      fi; \
      echo "apt attempt ${i} failed"; sleep 8; \
    done; \
    test "$ok" = 1; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz \
        | tar -xJ -C /usr/local --strip-components=1

# FFmpeg: our own LGPL build (scripts/desktop/ffmpeg-lgpl, target
# linux-x64-server), not Ubuntu's (apt's ffmpeg and libav*-dev are built with
# --enable-gpl and pull in libx264/libx265, which would make this published
# image ship GPL code). One archive gives the ffmpeg/ffprobe binaries
# server.mjs runs and the shared libraries and headers PyAV is compiled
# against (faster-whisper decodes the wav through PyAV).
ENV PKG_CONFIG_PATH=/opt/ffmpeg/lib/pkgconfig
COPY workers/ai-image-video/vendor/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz workers/ai-image-video/scripts/install-ffmpeg-lgpl.sh /tmp/ffmpeg/
RUN bash /tmp/ffmpeg/install-ffmpeg-lgpl.sh /tmp/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz && rm -rf /tmp/ffmpeg

# 3.24.0 is the last CTranslate2 with CUDA 11 wheels. faster-whisper 0.10.1
# is the last release that accepts it and still returns word timestamps.
# faster-whisper 0.10.1 pins av==10.*, but av 10 does not compile against
# FFmpeg 7+ (AVFMT_ALLOW_FLUSH was removed), and there is no av 10 wheel. So
# PyAV 16.0.1 is built from source against the FFmpeg above (--no-binary: its
# wheels bundle their own FFmpeg) and faster-whisper goes in with --no-deps,
# its other requirements listed by hand. faster-whisper only calls av.open,
# the audio resampler and frame decode, which 16.0 still has. 16.0.1 is the
# last PyAV for Python 3.10 (Ubuntu 22.04's); 16.1 needs 3.11.
# Ubuntu 22.04's pip crashes resolving this set (AssertionError in resolvelib).
# --no-build-isolation builds with what is installed, so setuptools must be
# upgraded past Ubuntu's 59.6: PyAV 16 needs 77+ to read its pyproject
# metadata (older setuptools names the package "unknown" and pip rejects it).
RUN python3 -m pip install --upgrade pip \
 && pip3 install --no-cache-dir --upgrade "cython>=3.1,<4" "setuptools>=77" wheel \
 && pip3 install --no-cache-dir --no-build-isolation --no-binary av "av==16.0.1" \
 && pip3 install --no-cache-dir "ctranslate2==3.24.0" "tokenizers>=0.13,<0.16" \
      "huggingface-hub>=0.13" "onnxruntime>=1.14,<2" \
 && pip3 install --no-cache-dir --no-deps "faster-whisper==0.10.1" \
 && python3 -c "import av, faster_whisper; print('av', av.__version__, av.library_versions['libavcodec'])"

COPY workers/ai-image-video/scripts/check-ffmpeg-lgpl.sh /opt/check-ffmpeg-lgpl.sh
RUN bash /opt/check-ffmpeg-lgpl.sh

# The model mirror, passed by the build workflow. No default: empty fetches from huggingface.co.
ARG HF_MIRROR_BASE=""

# Multilingual small (MIT), pinned: Whisper names the language it hears, or
# takes the job's. small.en (English only) until 2026-11-24. Same size and
# speed, so the GTX 1650 floor stands.
ARG WHISPER_REPO=Systran/faster-whisper-small
ARG WHISPER_REVISION=536b0662742c02347bc0e980a01041f333bce120
ARG WHISPER_MODEL_SHA256=3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671
RUN set -eux; \
    dir=/opt/whisper/small; \
    mkdir -p "$dir"; \
    for f in config.json model.bin tokenizer.json vocabulary.txt; do \
      mirror="${HF_MIRROR_BASE%/}/${WHISPER_REPO}/resolve/${WHISPER_REVISION}/${f}"; \
      curl -fsSL --retry 3 -o "${dir}/${f}" "$mirror" \
        || curl -fsSL --retry 3 -o "${dir}/${f}" "https://huggingface.co/${WHISPER_REPO}/resolve/${WHISPER_REVISION}/${f}"; \
      test -s "${dir}/${f}"; \
    done; \
    echo "${WHISPER_MODEL_SHA256}  ${dir}/model.bin" | sha256sum -c -

# The tree keeps the repo's layout, so server.mjs imports the shared job loop
# from ../../ai-image-video/src the same way it does in the checkout. Only the
# files the server imports are copied; the Clore worker's controller is not.
WORKDIR /opt/transcribe/transcribe/src
COPY workers/ai-image-video/src/box-guards.mjs workers/ai-image-video/src/claim-v2-client.mjs workers/ai-image-video/src/wake-cadence.mjs workers/ai-image-video/src/salad-job-loop.mjs workers/ai-image-video/src/job-cancel.mjs workers/ai-image-video/src/drain-policy.mjs /opt/transcribe/ai-image-video/src/
COPY workers/transcribe/src/server.mjs workers/transcribe/src/ready.mjs workers/transcribe/src/merge.mjs workers/transcribe/src/transcribe.py ./

# The family marker is what the box reads (src/image-family.mjs). The sha tag
# is baked last so a new tag does not invalidate the layers above.
ARG WORKER_IMAGE_TAG=transcribe
RUN mkdir -p /opt/ec && echo transcribe > /opt/ec/image-family \
	&& printf '%s\n' "$WORKER_IMAGE_TAG" > /opt/ec/image-tag

EXPOSE 3000
# SaladCloud only: no Clore /root/onstart.sh. SIGTERM from a replica swap
# lands on node, which saves where each file is and exits 0.
STOPSIGNAL SIGTERM
CMD ["node", "server.mjs"]
