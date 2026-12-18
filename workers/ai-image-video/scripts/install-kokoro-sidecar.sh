#!/bin/bash
# thewh1teagle kokoro-onnx graph (int64 tokens). Not the Transformers.js q8
# bake — tts-synth.py will not speak Adam from that file.
set -euo pipefail
DEST="${KOKORO_ONNX_DIR:-/opt/models/kokoro-onnx}"
BASE="https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
mkdir -p "$DEST"
pull() {
  local url="$1" dest="$2" name="$3"
  if [ -f "$dest/$name" ] && [ "$(stat -c%s "$dest/$name" 2>/dev/null || echo 0)" -gt 1000000 ]; then
    return 0
  fi
  if command -v aria2c >/dev/null 2>&1; then
    aria2c -x 8 -s 8 -c --file-allocation=none --timeout=60 --max-tries=8 \
      -d "$dest" -o "$name" "$url"
  else
    curl -fL --retry 8 -o "$dest/$name" "$url"
  fi
}
pull "$BASE/kokoro-v1.0.onnx" "$DEST" kokoro-v1.0.onnx
pull "$BASE/voices-v1.0.bin" "$DEST" voices-v1.0.bin
sz=$(stat -c%s "$DEST/kokoro-v1.0.onnx")
[ "$sz" -ge 200000000 ] || { echo "[kokoro-sidecar] model too small: $sz" >&2; exit 1; }
[ -f "$DEST/voices-v1.0.bin" ] || { echo "[kokoro-sidecar] voices-v1.0.bin missing" >&2; exit 1; }
echo "[kokoro-sidecar] ready $DEST"
