#!/bin/bash
# Python for scripts/face-box.py (YuNet face boxes, AuraFace, CLIP),
# scripts/mouth-state.py and scripts/subject-matte.py (MediaPipe's segmenter
# through LiteRT, Apache-2.0): numpy, onnxruntime, OpenCV and ai-edge-litert,
# apart from Comfy's site-packages. It ran in the
# MuseTalk sidecar's venv until MuseTalk was removed on 2026-12-03 (D14); this
# is that venv's face half and nothing else. A box on an older image keeps
# /opt/musetalk-venv, which face-box.mjs still falls back to.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
VENV="${FACE_VENV:-/opt/face-venv}"
PY311=$("$HERE/ensure-python311.sh")
if [ ! -x "$VENV/bin/python" ]; then
  echo "[face-venv] venv from $PY311"
  "$PY311" -m venv "$VENV"
fi
"$VENV/bin/pip" install --no-cache-dir -U pip wheel
"$VENV/bin/pip" install --no-cache-dir \
  "numpy==1.26.4" "onnxruntime==1.20.1" "opencv-python-headless==4.9.0.80" "ai-edge-litert==2.4.0"
"$VENV/bin/python" -c "import numpy, onnxruntime, cv2, ai_edge_litert.interpreter; print('[face-venv] ready', onnxruntime.__version__, cv2.__version__)"
