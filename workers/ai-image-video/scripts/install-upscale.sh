#!/bin/bash
# Bake realesrgan-ncnn-vulkan (Video2X-style frame upscale) into INCLUDE_COMFY
# images. ~45MB — not a 14B weight. Salad INCLUDE_COMFY=0 skips this so the
# lean pull stays lean. Do not raise the Wan generate size; this is the 2×
# pass after those models unload.
set -euo pipefail
if [ "${INCLUDE_COMFY:-0}" != "1" ]; then
	echo "INCLUDE_COMFY!=1 — skipping Real-ESRGAN sidecar."
	exit 0
fi

DEST="${REALESRGAN_DIR:-/opt/realesrgan}"
# Parent Real-ESRGAN release, not the ncnn-vulkan repo zip: v0.2.0 of the
# ncnn repo ships the binary without models/. This 20220424 ubuntu zip is
# the Video2X-era portable (binary + realesr-animevideov3 x2/x3/x4).
ZIP_URL="${REALESRGAN_ZIP_URL:-https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip}"

if [ -x "$DEST/realesrgan-ncnn-vulkan" ] && [ -f "$DEST/models/realesr-animevideov3-x2.bin" ]; then
	echo "[upscale] already installed at $DEST"
	exit 0
fi

apt-get update
apt-get install -y --no-install-recommends unzip ca-certificates
rm -rf /var/lib/apt/lists/*

mkdir -p "$DEST/models" /tmp/realesrgan-unpack
curl -fsSL -o /tmp/realesrgan.zip "$ZIP_URL"
unzip -qo /tmp/realesrgan.zip -d /tmp/realesrgan-unpack

BIN=$(find /tmp/realesrgan-unpack -name realesrgan-ncnn-vulkan -type f | head -1)
if [ -z "$BIN" ]; then
	echo "[upscale] zip had no realesrgan-ncnn-vulkan binary" >&2
	exit 1
fi
cp "$BIN" "$DEST/realesrgan-ncnn-vulkan"
chmod +x "$DEST/realesrgan-ncnn-vulkan"

MODELS_SRC=$(find /tmp/realesrgan-unpack -type d -name models | head -1)
if [ -n "$MODELS_SRC" ]; then
	cp -a "$MODELS_SRC/." "$DEST/models/"
fi

if [ ! -f "$DEST/models/realesr-animevideov3-x2.bin" ] || [ ! -f "$DEST/models/realesr-animevideov3-x2.param" ]; then
	echo "[upscale] missing realesr-animevideov3-x2 model files" >&2
	exit 1
fi
# The Street Interview sharpens its lines with the photo model (x4plus); a
# box without it falls back to a Lanczos resize and says so on each clip
# (result.lines[].clips[].sharpened). The 20220424 zip carries it; say so
# loudly if a mirror copy ever drops it.
if [ ! -f "$DEST/models/realesrgan-x4plus.bin" ] || [ ! -f "$DEST/models/realesrgan-x4plus.param" ]; then
	echo "[upscale] WARNING: realesrgan-x4plus model files are missing; interview lines will not be sharpened on this box" >&2
fi

rm -rf /tmp/realesrgan.zip /tmp/realesrgan-unpack
echo "[upscale] installed $DEST/realesrgan-ncnn-vulkan"
