#!/bin/bash
# Install ComfyUI + PyTorch (CUDA wheels) on the rented GPU box.
# Do not run this during the GitHub image bake — three CUDA venvs ENOSPC
# the runner. First boot: src/comfy-install.mjs. INCLUDE_COMFY=1 required.
#
# Inventory is src/stack-plan.mjs (one list). This script is the image-code
# phase only: git clones + pip. Checkpoints are first-boot bundles — pull a
# whole bundle or none (scripts/verify-comfy-stack.mjs). Do not add a weight
# here without adding every companion on the same bundle id.
set -euo pipefail
if [ "${INCLUDE_COMFY:-0}" != "1" ]; then
  echo "INCLUDE_COMFY!=1 — skipping ComfyUI/PyTorch."
  exit 0
fi
STAMP="${COMFY_INSTALL_STAMP:-/var/lib/openreel/comfy-install.ok}"
COMFY_MAIN="${COMFY_DIR:-/app/comfy/ComfyUI}/main.py"
if [ -f "$STAMP" ] && [ -f "$COMFY_MAIN" ]; then
  echo "[install-comfy] already installed ($STAMP)"
  exit 0
fi
HERE=$(cd "$(dirname "$0")" && pwd)
# Clore's host cloud-init often holds the dpkg lock for `apt install openssh-server`
# at the same moment first-boot Comfy starts. Exit 100 is that race — wait and retry.
apt_with_retry() {
  local n=0
  until "$@"; do
    n=$((n + 1))
    if [ "$n" -ge 12 ]; then
      echo "[install-comfy] apt failed after ${n} attempts" >&2
      return 1
    fi
    echo "[install-comfy] apt lock/race, retry ${n}/12 in 10s"
    sleep 10
  done
}
# No apt ffmpeg: Ubuntu's is GPL (x264). The image carries ours in /opt/ffmpeg
# (scripts/install-ffmpeg-lgpl.sh).
apt_with_retry apt-get update
apt_with_retry apt-get install -y --no-install-recommends \
  python3 python3-pip python3-venv python3-dev git curl xz-utils aria2 \
  libgl1 libopengl0 libegl1 libglib2.0-0 build-essential \
  libxi6 libxrender1 libsm6 libxext6 libgomp1 libsndfile1
rm -rf /var/lib/apt/lists/*
PY311=$("$HERE/ensure-python311.sh")
echo "[install-comfy] python3.11=$PY311"
if [ -z "${COMFY_FETCH_WEIGHTS:-}" ]; then
  if [ -f /.dockerenv ]; then
    COMFY_FETCH_WEIGHTS=0
  elif command -v nvidia-smi >/dev/null 2>&1; then
    COMFY_FETCH_WEIGHTS=1
  else
    COMFY_FETCH_WEIGHTS=0
  fi
fi
export COMFY_FETCH_WEIGHTS
# Pin a known cu124 pair and let pip fetch nvidia-cudnn from PyPI. An unpinned
# `torch torchvision` on --index-url cu124 walks every wheel, then fails because
# nvidia-cudnn-cu12==9.1.0.70 is not on download.pytorch.org.
python3 -m pip install --break-system-packages --no-cache-dir \
  torch==2.6.0 torchvision==0.21.0 torchaudio==2.6.0 \
  --index-url https://download.pytorch.org/whl/cu124 \
  --extra-index-url https://pypi.org/simple
if [ -d /app/comfy/ComfyUI ] && [ ! -f /app/comfy/ComfyUI/main.py ]; then
  echo "[install-comfy] removing incomplete ComfyUI tree"
  rm -rf /app/comfy/ComfyUI
fi
if [ ! -d /app/comfy/ComfyUI ]; then
  git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git /app/comfy/ComfyUI
fi
python3 -m pip install --break-system-packages --no-cache-dir \
  -r /app/comfy/ComfyUI/requirements.txt
# TextEncodeQwenImage21 / QwenImage21Cache import comfy_aimdo.storage.
python3 -m pip install --break-system-packages --no-cache-dir \
  "comfy-aimdo>=0.5.5" \
  || echo "[install-comfy] comfy-aimdo failed — Qwen-Image-2.1 nodes will not import"
# ComfyUI requirements pull a current torchaudio that wants libcudart.so.13.
# Re-pin the cu124 trio so import matches the Torch we actually baked.
python3 -m pip install --break-system-packages --no-cache-dir \
  torch==2.6.0 torchvision==0.21.0 torchaudio==2.6.0 \
  --index-url https://download.pytorch.org/whl/cu124 \
  --extra-index-url https://pypi.org/simple
# comfy-kitchen 0.2.x uses list[int] / float|None; torch 2.6 infer_schema only
# knows typing.List / Optional. Without this alias, ComfyUI exits on import.
SITE=$(python3 -c "import sysconfig; print(sysconfig.get_path('purelib'))")
cp /app/scripts/torch-pep585-schema.py "$SITE/torch_pep585_schema.py"
printf 'import torch_pep585_schema\n' > "$SITE/torch_pep585_schema.pth"

CUSTOM=/app/comfy/ComfyUI/custom_nodes
mkdir -p "$CUSTOM"
# Locked-workflow aliases (TrellisProductMesh, WanImageToVideo, TalkingHeadRun, …).
if [ -d /app/comfy/custom_nodes/openreel_locked ]; then
  ln -sfn /app/comfy/custom_nodes/openreel_locked "$CUSTOM/openreel_locked"
fi
if [ -d /app/comfy/custom_nodes/0_openreel_compat ]; then
  ln -sfn /app/comfy/custom_nodes/0_openreel_compat "$CUSTOM/0_openreel_compat"
fi

clone_node() {
  local url="$1"
  local dest="$2"
  local required="${3:-0}"
  local sha="${4:-}"
  # A failed clone leaves an empty dir; later retries skip and fail instantly.
  if [ -d "$dest" ] && [ ! -d "$dest/.git" ]; then
    echo "[install-comfy] removing incomplete clone $dest"
    rm -rf "$dest"
  fi
  if [ ! -d "$dest" ]; then
    if [ -n "$sha" ]; then
      if [ "$required" = "1" ]; then
        git clone "$url" "$dest"
        git -C "$dest" checkout --detach "$sha"
      else
        git clone "$url" "$dest" && git -C "$dest" checkout --detach "$sha" \
          || echo "[install-comfy] skip $url"
      fi
    elif [ "$required" = "1" ]; then
      git clone --depth 1 "$url" "$dest"
    else
      git clone --depth 1 "$url" "$dest" || echo "[install-comfy] skip $url"
    fi
  elif [ -n "$sha" ] && [ -d "$dest/.git" ]; then
    git -C "$dest" fetch --depth 1 origin "$sha" 2>/dev/null \
      || git -C "$dest" fetch origin "$sha" 2>/dev/null \
      || true
    git -C "$dest" checkout --detach "$sha" || echo "[install-comfy] could not pin $dest to $sha"
  fi
  if [ -f "$dest/requirements.txt" ]; then
    # flash-attn needs a GPU at build. Keep Comfy's own diffusers pin, not a
    # wrapper's.
    grep -viE '^(flash.?attn|flash_attn|diffusers)([=<>!~[:space:]]|$)' \
      "$dest/requirements.txt" > /tmp/openreel-req-safe.txt
    if [ "$required" = "1" ]; then
      python3 -m pip install --break-system-packages --no-cache-dir \
        -r /tmp/openreel-req-safe.txt
    else
      python3 -m pip install --break-system-packages --no-cache-dir \
        -r /tmp/openreel-req-safe.txt \
        || echo "[install-comfy] optional requirements failed for $dest"
    fi
  fi
}

clone_node https://github.com/kijai/ComfyUI-WanVideoWrapper.git "$CUSTOM/ComfyUI-WanVideoWrapper" 1
clone_node https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite.git "$CUSTOM/ComfyUI-VideoHelperSuite" 1
# face-box.py's Python (YuNet, AuraFace, CLIP). MuseTalk was removed 2026-12-03.
bash "$HERE/install-face-venv.sh"
# TRELLIS v1 packshot (stack-plan trellis bundle: trellis-v1-code, dinov2-code).
# Not a Comfy node pack: openreel_locked/trellis_v1.py imports the pinned
# microsoft/TRELLIS (MIT) tree from /app/comfy/vendor. --recursive pulls the
# FlexiCubes submodule (Apache-2.0) at the commit TRELLIS pins. Nothing here
# installs nvdiffrast, diffoctreerast, diff-gaussian-rasterization, kaolin,
# pymeshfix or plyfile (non-commercial or GPL); trellis_v1.py blocks the first three.
VENDOR=/app/comfy/vendor
mkdir -p "$VENDOR"
pin_repo() {
  local url="$1" dest="$2" sha="$3"
  if [ -d "$dest" ] && [ ! -d "$dest/.git" ]; then rm -rf "$dest"; fi
  if [ ! -d "$dest" ]; then git clone "$url" "$dest"; fi
  git -C "$dest" fetch origin "$sha" 2>/dev/null || true
  git -C "$dest" checkout --detach "$sha"
  git -C "$dest" submodule update --init --recursive
}
pin_repo https://github.com/microsoft/TRELLIS.git "$VENDOR/TRELLIS" 193e0502b5cb3eb5997ec457d5340e95d09b158e
# dinov2 after 2025-12 adds Cell-DINO (CC BY-NC) / XRay-DINO code. Keep this pin.
pin_repo https://github.com/facebookresearch/dinov2.git "$VENDOR/dinov2" 85a24602099d397264d5b30461ad7f3bfd726ca1
# spconv (Apache-2.0) sparse conv, xformers (BSD-3) attention for torch 2.6/cu124.
# --no-deps on xformers so it cannot move the pinned torch trio.
python3 -m pip install --break-system-packages --no-cache-dir spconv-cu124 \
  || echo "[install-comfy] spconv failed — TRELLIS packshot will not run"
python3 -m pip install --break-system-packages --no-cache-dir --no-deps \
  xformers==0.0.29.post3 --index-url https://download.pytorch.org/whl/cu124 \
  || echo "[install-comfy] xformers failed — TRELLIS packshot will not run"
python3 -m pip install --break-system-packages --no-cache-dir \
  onnxruntime xatlas fast-simplification scipy safetensors scikit-image

python3 -m pip install --break-system-packages --no-cache-dir \
  mediapipe trimesh pillow numpy soundfile opencv-python-headless \
  kokoro-onnx
# Viseme forced alignment (scripts/tts-visemes.py). These belong to THIS
# interpreter, not a sidecar venv: tts-synth.py — where the wav is
# rendered and the timeline is written — is spawned as plain `python3`
# (src/comfy-jobs.mjs synthOne). Installing them in the sidecar venv instead
# would leave every job silently falling back to the energy guess.
python3 -m pip install --break-system-packages --no-cache-dir \
  faster-whisper g2p_en \
  || echo "[install-comfy] viseme alignment deps failed — visemes fall back to energy"
# Pull both corpora now, on the box, while network is known good. g2p_en fetches
# nltk data and faster-whisper fetches a CT2 model on FIRST USE otherwise, and a
# TTS job is the wrong place to find out a datacenter IP is 403'd by huggingface.
python3 - <<'PY' || echo "[install-comfy] viseme model prefetch failed — first use will retry online"
import os
try:
    import nltk
    for pkg in ("averaged_perceptron_tagger_eng", "averaged_perceptron_tagger", "cmudict"):
        try:
            nltk.download(pkg, quiet=True)
        except Exception as e:
            print(f"[install-comfy] nltk {pkg}: {e}")
except Exception as e:
    print(f"[install-comfy] nltk unavailable: {e}")
try:
    from faster_whisper import WhisperModel
    root = os.environ.get("WORKER_VISEME_WHISPER_DIR") or "/opt/viseme-align"
    name = os.environ.get("WORKER_VISEME_WHISPER_MODEL") or "base.en"
    os.makedirs(root, exist_ok=True)
    WhisperModel(name, device="cpu", compute_type="int8", download_root=root)
    print(f"[install-comfy] viseme aligner ready ({name})")
except Exception as e:
    print(f"[install-comfy] faster-whisper prefetch: {e}")
PY
python3 -m pip install --break-system-packages --no-cache-dir \
  chatterbox-tts
bash "$HERE/install-kokoro-sidecar.sh"
if [ "${INSTALL_COMFY_RIG:-0}" = "1" ] && [ ! -x /opt/blender/blender ]; then
  mkdir -p /opt/blender
  curl -fsSL "https://download.blender.org/release/Blender4.2/blender-4.2.9-linux-x64.tar.xz" \
    | tar -xJ -C /opt/blender --strip-components=1
  ln -sfn /opt/blender/blender /usr/local/bin/blender
fi

# Translation is not installed here: the image bakes the app's browser
# translation models (scripts/install-translate.sh), which replaced Argos.

# Re-pin Comfy torch after custom-node requirements.
python3 -m pip install --break-system-packages --no-cache-dir \
  torch==2.6.0 torchvision==0.21.0 torchaudio==2.6.0 \
  --index-url https://download.pytorch.org/whl/cu124 \
  --extra-index-url https://pypi.org/simple

# SageAttention (INT8 attention) for the Wan wrapper. Pin v1.0.6 deliberately:
# sageattn dispatches by compute capability, and on sm_86 (3090) it picks the
# Triton kernel in every version — so v2 would compile CUDA extensions this
# image cannot build (no nvcc, see INCLUDE_LLM_CUDA in the Dockerfile) to reach
# a path a 3090 never takes. Triton itself rides along with the cu124 torch wheel.
# --no-deps so it cannot pull a different torch/triton over the pinned trio.
# Inert until WORKER_WAN_ATTENTION=sageattn; nodes.py falls back to sdpa if this
# install failed, so a failure here is a slow box, not a broken one.
python3 -m pip install --break-system-packages --no-cache-dir --no-deps \
  sageattention==1.0.6 \
  || echo "[install-comfy] sageattention failed — WORKER_WAN_ATTENTION=sageattn will fall back to sdpa"

if [ "$COMFY_FETCH_WEIGHTS" = "1" ]; then
  python3 -m pip install --break-system-packages --no-cache-dir huggingface-hub
  node "$HERE/fetch-comfy-weights.mjs"
else
  echo "[install-comfy] skipped first-boot weights (set COMFY_FETCH_WEIGHTS=1 on the GPU box)."
fi
# Drop pip/tmp leftovers so the layer and the GHA builder stay smaller.
python3 -m pip cache purge >/dev/null 2>&1 || true
rm -rf /root/.cache /tmp/pip-* /tmp/openreel-req-safe.txt
STAMP="${COMFY_INSTALL_STAMP:-/var/lib/openreel/comfy-install.ok}"
mkdir -p "$(dirname "$STAMP")"
date -u +"%Y-%m-%dT%H:%M:%SZ" > "$STAMP"
echo "ComfyUI installed. First-boot bundles: node scripts/fetch-comfy-weights.mjs && node scripts/verify-comfy-stack.mjs"
