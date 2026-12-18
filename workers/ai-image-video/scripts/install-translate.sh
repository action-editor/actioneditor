#!/bin/bash
# Translation for a box: the app's in-browser models (Helsinki opus-mt,
# CC-BY-4.0; M2M100 418M, MIT; Xenova's q8 ONNX) through transformers.js on
# the CPU (src/translate-local.mjs). Replaced Argos Translate, whose language
# packs state no licence of their own.
#
# transformers.js goes into its own folder at the app's version, so its
# onnxruntime-node (1.24.x) does not move the worker's. The models are baked:
# a datacenter box cannot count on reaching huggingface.co.
#
# Run from the worker root (src/ and scripts/ beside each other) at image
# build time. The image sets EC_TRANSFORMERS_DIR, EC_TRANSLATE_MODELS and
# EC_TRANSLATE_OFFLINE=1.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
JS_DIR="${EC_TRANSFORMERS_DIR:-/opt/translate-js}"
MODELS="${EC_TRANSLATE_MODELS:-/opt/translate-models}"
VERSION="4.2.0"

mkdir -p "$JS_DIR" "$MODELS"
[ -f "$JS_DIR/package.json" ] || printf '{"private":true}\n' > "$JS_DIR/package.json"
# The CPU runtime only; the box's GPU stays with Comfy, llama-server and the ONNX index.
(cd "$JS_DIR" && ONNXRUNTIME_NODE_INSTALL=skip npm install --omit=dev --no-audit --no-fund "@huggingface/transformers@${VERSION}")
rm -rf /root/.npm

EC_TRANSFORMERS_DIR="$JS_DIR" EC_TRANSLATE_MODELS="$MODELS" EC_TRANSLATE_OFFLINE=0 \
	node "$HERE/fetch-translate-models.mjs"
echo "[install-translate] ready: $JS_DIR, $MODELS"
