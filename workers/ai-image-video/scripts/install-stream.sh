#!/bin/bash
# Bake mediaMTX + a program-size slate into the worker image.
# Invoked only when INCLUDE_STREAM=1. FFmpeg is the image's own LGPL build
# (install-ffmpeg-lgpl.sh); never Ubuntu's, which is GPL. Do not combine with
# MODEL_BAKE=all.
set -euo pipefail
if [ "${INCLUDE_STREAM:-0}" != "1" ]; then
	echo "INCLUDE_STREAM!=1 — skipping mediaMTX / slate."
	exit 0
fi

if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
	echo "install-stream: no ffmpeg; install-ffmpeg-lgpl.sh runs first" >&2
	exit 1
fi

MTX_VER="${MEDIAMTX_VERSION:-1.12.2}"
mkdir -p /opt/mediamtx /data/stream/items /data/stream/norm
if [ ! -x /opt/mediamtx/mediamtx ]; then
	curl -fsSL -o /tmp/mediamtx.tar.gz \
		"https://github.com/bluenviron/mediamtx/releases/download/v${MTX_VER}/mediamtx_v${MTX_VER}_linux_amd64.tar.gz"
	tar -xzf /tmp/mediamtx.tar.gz -C /opt/mediamtx
	rm -f /tmp/mediamtx.tar.gz
	chmod +x /opt/mediamtx/mediamtx
fi

if [ -f /app/stream/mediamtx.yml ]; then
	cp /app/stream/mediamtx.yml /opt/mediamtx/mediamtx.yml
fi

W="${LIVESTREAM_WIDTH:-1920}"
H="${LIVESTREAM_HEIGHT:-1080}"
FPS="${LIVESTREAM_FPS:-30}"
SLATE="/data/stream/slate.mp4"
# The slate is H.264, which only the GPU encodes (no GPU while an image is
# built): stream-runtime.mjs ensureSlate() makes it on the box at first use.

echo "INCLUDE_STREAM=1 — mediaMTX ${MTX_VER}; slate ${W}x${H}@${FPS} made at first use"
