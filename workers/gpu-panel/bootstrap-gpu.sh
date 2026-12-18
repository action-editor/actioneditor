#!/bin/bash
# Bring the GPU studio back after Lightning recycles the machine.
# Models and virtualenvs live in the studio folder, which survives sleep.
# /app and /opt paths are bind mounts onto that folder.
set -euo pipefail
STUDIO="${HOME:-/teamspace/studios/this_studio}"
ROOT="$STUDIO/ec-gpu"
PERSIST="$ROOT/persist"
VENV="$ROOT/venv"
LOG="$STUDIO/ec-gpu-bootstrap.log"
NODE_DIR="/system/conda/node/nvm/versions/node/v22.14.0/bin"
NODE="$NODE_DIR/node"
exec >>"$LOG" 2>&1
echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) bootstrap ==="

# Lightning runs .lightning_studio/on_start.sh on every boot. That file is
# what brings this script, and then the panel, back after a stop.
ON_START="$STUDIO/.lightning_studio/on_start.sh"
if [ -f "$ON_START" ] && ! grep -q "# ec-gpu-panel" "$ON_START"; then
  cat >>"$ON_START" <<'EOF'

# ec-gpu-panel
# Recreate tmpfs secret files, then bring the stack and panel back.
HOLD=/dev/shm/ec-secret-hold/ec-gpu-panel
mkdir -p "$HOLD"
PANEL_DIR="${HOME}/ec-gpu-panel"
repair_secret() {
  local name="$1" body="$2"
  local link="$PANEL_DIR/$name"
  if [ -L "$link" ] && [ ! -e "$link" ]; then
    printf '%s\n' "$body" > "$HOLD/$name"
  fi
}
repair_secret keys.json '[]'
repair_secret sessions.json '[]'
repair_secret jobs.json '[]'
repair_secret settings.json '{}'
if [ -L "$PANEL_DIR/panel-password.txt" ] && [ ! -e "$PANEL_DIR/panel-password.txt" ]; then
  : > "$HOLD/panel-password.txt"
fi
if [ -L "$PANEL_DIR/mcp-test-key.txt" ] && [ ! -e "$PANEL_DIR/mcp-test-key.txt" ]; then
  : > "$HOLD/mcp-test-key.txt"
fi
if [ -f "${HOME}/ec-gpu/bootstrap-gpu.sh" ]; then
  python3 - <<'PY'
import os, subprocess
script = os.path.expanduser("~/ec-gpu/bootstrap-gpu.sh")
subprocess.Popen(["bash", script], start_new_session=True)
PY
fi
EOF
fi

mkdir -p \
  "$PERSIST/app" \
  "$PERSIST/models" \
  "$PERSIST/face-venv" \
  "$PERSIST/realesrgan" \
  "$PERSIST/nsfw" \
  "$PERSIST/python311" \
  "$PERSIST/cuda-12.4" \
  "$PERSIST/viseme-align" \
  "$PERSIST/openreel"

bind() {
  local src="$1" dest="$2"
  sudo mkdir -p "$dest"
  if ! mountpoint -q "$dest"; then
    sudo mount --bind "$src" "$dest"
  fi
}

bind "$PERSIST/app" /app
bind "$PERSIST/models" /opt/models
# OmniSVG is gone from the product. Drop an old studio copy so the disk comes back.
for dest in /opt/omnisvg /opt/omnisvg-venv; do
  if mountpoint -q "$dest"; then
    sudo umount "$dest" || true
  fi
done
sudo rm -rf \
  "$PERSIST/omnisvg" \
  "$PERSIST/omnisvg-venv" \
  "$PERSIST/models/OmniSVG1.1_4B" \
  "$PERSIST/models/Qwen2.5-VL-3B-Instruct"
# LatentSync, then MuseTalk (removed 2026-12-03; Wan 2.2 S2V lip-syncs). Drop an old studio copy so the disk comes back.
for dest in /opt/latentsync /opt/latentsync-venv /opt/musetalk /opt/musetalk-venv; do
  if mountpoint -q "$dest"; then
    sudo umount "$dest" || true
  fi
done
sudo rm -rf "$PERSIST/latentsync" "$PERSIST/latentsync-venv" "$PERSIST/musetalk" "$PERSIST/musetalk-venv"
# Trellis and Blender stay on Clore. Older persists may still hold MIA or Hunyuan3D.
for dest in /opt/mia-venv /opt/make-it-animatable /opt/blender; do
  if mountpoint -q "$dest"; then
    sudo umount "$dest" || true
  fi
done
sudo rm -rf \
  "$PERSIST/mia-venv" \
  "$PERSIST/make-it-animatable" \
  "$PERSIST/blender" \
  "$PERSIST/cache/blender-4.2.9-linux-x64.tar.xz" \
  "$PERSIST/app/comfy/ComfyUI/models/trellis" \
  "$PERSIST/app/comfy/ComfyUI/models/trellis2" \
  "$PERSIST/app/comfy/ComfyUI/models/dinov3" \
  "$PERSIST/app/comfy/ComfyUI/models/BiRefNet" \
  "$PERSIST/app/comfy/ComfyUI/models/diffusion_models/hunyuan3d-dit-v2-mini.safetensors" \
  "$PERSIST/app/comfy/ComfyUI/models/diffusion_models/hunyuan3d-dit-v2-mini.config.yaml" \
  "$PERSIST/app/comfy/ComfyUI/models/diffusers/hunyuan3d-paint-v2-0-turbo" \
  "$PERSIST/app/comfy/ComfyUI/custom_nodes/ComfyUI-Hunyuan3DWrapper" \
  "$PERSIST/app/comfy/ComfyUI/custom_nodes/ComfyUI-UniRig"
bind "$PERSIST/face-venv" /opt/face-venv
bind "$PERSIST/realesrgan" /opt/realesrgan
bind "$PERSIST/nsfw" /opt/nsfw
bind "$PERSIST/python311" /opt/python311
# The nudity check: Marqo/nsfw-image-detection-384, ICIJ's ONNX conversion
# (both Apache-2.0), pinned by revision and sha256 (stack-plan.mjs nsfw-384).
NSFW="$PERSIST/nsfw/marqo-nsfw-384.onnx"
NSFW_SHA256=50256dde930a4ceeb8953246ba7345158e02cc0a201a173402ab3e6e3a76f40a
if ! echo "$NSFW_SHA256  $NSFW" | sha256sum -c - >/dev/null 2>&1; then
  echo "fetching the Marqo NSFW model"
  # From the model mirror when HF_MIRROR_BASE names one, else from Hugging Face.
  NSFW_REL="ICIJ/nsfw-image-detection-384-onnx/resolve/4f63fac119fb24a9d98393e57549b1427530ca52/marqo-nsfw-384.onnx"
  if { { [ -n "${HF_MIRROR_BASE:-}" ] && curl -fsSL -o "$NSFW.partial" "${HF_MIRROR_BASE%/}/$NSFW_REL"; } \
      || curl -fsSL -o "$NSFW.partial" "https://huggingface.co/$NSFW_REL"; } \
    && echo "$NSFW_SHA256  $NSFW.partial" | sha256sum -c - >/dev/null 2>&1; then
    mv "$NSFW.partial" "$NSFW"
  else
    echo "the Marqo NSFW model did not download or did not match its sha256; the nudity check stays off"
    rm -f "$NSFW.partial"
  fi
fi
# Text-to-image gates stills through the nudity check. The ONNX file is not enough;
# nudenet.mjs imports onnxruntime-node from salad-worker.
if [ -f "$STUDIO/salad-worker/package.json" ] && [ ! -d "$STUDIO/salad-worker/node_modules/onnxruntime-node" ]; then
  echo "installing onnxruntime-node"
  # The nudity check runs on CPU. The 1.22 CUDA extra looks for a Windows path inside the Linux package and fails.
  (cd "$STUDIO/salad-worker" && ONNXRUNTIME_NODE_INSTALL=skip "$NODE_DIR/npm" install --omit=dev --no-save onnxruntime-node@1.22.0)
fi
# Translation is the app's in-browser models (opus-mt, M2M100) through
# transformers.js on the CPU (workers/ai-image-video/src/translate-local.mjs), in its own
# folder at the app's version. The models land in ~/ec-models/translate on first use.
TRANSLATE_JS="$PERSIST/translate-js"
if [ ! -f "$TRANSLATE_JS/node_modules/@huggingface/transformers/package.json" ]; then
  echo "installing transformers.js for translation"
  mkdir -p "$TRANSLATE_JS"
  [ -f "$TRANSLATE_JS/package.json" ] || printf '{"private":true}\n' > "$TRANSLATE_JS/package.json"
  (cd "$TRANSLATE_JS" && ONNXRUNTIME_NODE_INSTALL=skip "$NODE_DIR/npm" install --omit=dev --no-audit --no-fund @huggingface/transformers@4.2.0) \
    || echo "transformers.js did not install; translation stays off"
fi
bind "$PERSIST/cuda-12.4" /opt/cuda-12.4
bind "$PERSIST/viseme-align" /opt/viseme-align
sudo mkdir -p /var/lib/openreel
bind "$PERSIST/openreel" /var/lib/openreel
if [ -f "$PERSIST/python311-path" ]; then
  sudo cp "$PERSIST/python311-path" /opt/python311-path
fi

export DEBIAN_FRONTEND=noninteractive
if [ ! -x "$VENV/bin/python" ]; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends python3-venv python3-pip
  /usr/bin/python3 -m venv "$VENV"
fi
# shellcheck disable=SC1091
source "$VENV/bin/activate"
export PATH="$VENV/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/cuda-12.4/bin:/usr/local/bin:${PATH:-}"
export CUDA_HOME=/opt/cuda-12.4
export TORCH_CUDA_ARCH_LIST=8.9
if [ ! -x /opt/cuda-12.4/bin/nvcc ]; then
  echo "fetching CUDA 12.4 compiler"
  sudo mkdir -p /opt/cuda-12.4
  base=https://developer.download.nvidia.com/compute/cuda/redist
  for spec in \
    "cuda_nvcc/linux-x86_64/cuda_nvcc-linux-x86_64-12.4.131-archive.tar.xz" \
    "cuda_cudart/linux-x86_64/cuda_cudart-linux-x86_64-12.4.127-archive.tar.xz" \
    "cuda_cccl/linux-x86_64/cuda_cccl-linux-x86_64-12.4.127-archive.tar.xz"
  do
    curl -fsSL "$base/$spec" | sudo tar -xJ -C /opt/cuda-12.4 --strip-components=1
  done
  if [ -d /opt/cuda-12.4/lib ] && [ ! -e /opt/cuda-12.4/lib64 ]; then
    sudo ln -sfn /opt/cuda-12.4/lib /opt/cuda-12.4/lib64
  fi
fi
export INCLUDE_COMFY=1
export INSTALL_COMFY_RIG=0
export COMFY_FETCH_WEIGHTS=0

if [ ! -f /app/scripts/install-comfy.sh ]; then
  echo "worker tree is not in /app yet"
  exit 1
fi

run_root() {
  sudo env \
    PATH="$VENV/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/cuda-12.4/bin:/usr/local/bin" \
    CUDA_HOME=/opt/cuda-12.4 \
    TORCH_CUDA_ARCH_LIST=8.9 \
    INCLUDE_COMFY=1 \
    INSTALL_COMFY_RIG=0 \
    COMFY_FETCH_WEIGHTS=0 \
    DEBIAN_FRONTEND=noninteractive \
    HOME=/root \
    bash "$@"
}

if [ ! -f /var/lib/openreel/comfy-install.ok ] || [ ! -f /app/comfy/ComfyUI/main.py ]; then
  run_root /app/scripts/install-comfy.sh
  run_root /app/scripts/install-upscale.sh
fi
if [ -d /app/comfy/ComfyUI ]; then
  sudo -n mkdir -p /app/comfy/ComfyUI/input /app/comfy/ComfyUI/output /app/comfy/ComfyUI/temp /app/comfy/ComfyUI/user
  sudo -n chown -R "$(id -u):$(id -g)" /app/comfy/ComfyUI/input /app/comfy/ComfyUI/output /app/comfy/ComfyUI/temp /app/comfy/ComfyUI/user /app/comfy/ComfyUI/custom_nodes /app/comfy/ComfyUI/models
fi
# uv drops CPython under /root. That directory is not readable by the panel
# user and Lightning discards it on sleep, so lip sync stays red until the
# tree is copied onto the persistent studio disk.
src=$(sudo -n readlink -f /root/.local/share/uv/python/cpython-3.11-linux-x86_64-gnu/bin/python3.11 2>/dev/null || true)
if [ -n "$src" ] && [ ! -x /opt/python311/cpython-3.11/bin/python3.11 ]; then
  base=$(dirname "$(dirname "$src")")
  sudo -n rm -rf /opt/python311/cpython-3.11
  sudo -n cp -a "$base" /opt/python311/cpython-3.11
  sudo -n chmod -R a+rX /opt/python311/cpython-3.11
fi
if [ -x /opt/python311/cpython-3.11/bin/python3.11 ]; then
  [ -d /opt/face-venv/bin ] && sudo -n ln -sfn /opt/python311/cpython-3.11/bin/python3.11 /opt/face-venv/bin/python3.11
  printf '%s\n' /opt/python311/cpython-3.11/bin/python3.11 | sudo -n tee /opt/python311-path >/dev/null
  cp /opt/python311-path "$PERSIST/python311-path"
  for cfg in /opt/face-venv/pyvenv.cfg; do
    [ -f "$cfg" ] || continue
    sudo -n sed -i 's|^home = .*|home = /opt/python311/cpython-3.11/bin|' "$cfg"
    sudo -n sed -i 's|^executable = .*|executable = /opt/python311/cpython-3.11/bin/python3.11|' "$cfg"
  done
fi

if [ ! -x "$VENV/bin/hf" ]; then
  python -m pip install --no-cache-dir "huggingface_hub>=0.30"
fi

# Compose is FLUX.2 klein 4B everywhere.
BUNDLES=(
  realesrgan
  ambient-beds
  qwen-image
  flux2-klein
  wan-i2v-14b
  wan-s2v-14b
  wan-t2v-14b
  wan-draft-lora
)
SENTINEL="/app/comfy/ComfyUI/models/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors"
if [ ! -f "$SENTINEL" ] || [ ! -f /opt/models/kokoro-onnx/kokoro-v1.0.onnx ]; then
  for b in "${BUNDLES[@]}"; do
    avail=$(df -B1 --output=avail "$STUDIO" | awk 'NR==2{print int($1/1024/1024/1024)}')
    echo "=== bundle $b (${avail}G free) ==="
    if [ "$avail" -lt 40 ]; then
      echo "stopping: ${avail}G free"
      exit 1
    fi
    sudo env PATH="$VENV/bin:/usr/bin:/bin:/opt/cuda-12.4/bin:/usr/local/bin:$NODE_DIR" \
      "$NODE" /app/scripts/fetch-comfy-weights.mjs --bundle="$b" --no-compile
  done
fi

# Lightning's public HTTPS door is an endpoint, not a listener. The studio
# proxy only forwards https://<port>-<studio>.cloudspaces.litng.ai after this
# endpoint exists. Lightning injects the API key; nothing is written to disk.
if [ -n "${LIGHTNING_API_KEY:-}" ] && [ -n "${LIGHTNING_CLOUD_PROJECT_ID:-}" ] && [ -n "${LIGHTNING_CLOUD_SPACE_ID:-}" ]; then
  python3 - << 'PY' || echo "panel port publish skipped"
import json, os, urllib.request, urllib.error
key = os.environ["LIGHTNING_API_KEY"]
project = os.environ["LIGHTNING_CLOUD_PROJECT_ID"]
space = os.environ["LIGHTNING_CLOUD_SPACE_ID"]
port = os.environ.get("EC_PANEL_PORT", "8787")
base = f"https://api.lightning.ai/v1/projects/{project}/endpoints"
headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
req = urllib.request.Request(f"{base}?cloudspaceId={space}", headers=headers)
with urllib.request.urlopen(req, timeout=30) as res:
    existing = json.loads(res.read().decode()).get("endpoints") or []
if any(port in (ep.get("ports") or []) for ep in existing):
    raise SystemExit(0)
body = {
    "name": "gpu-panel",
    "ports": [port],
    "cloudspace": {
        "cloudspaceId": space,
        "port": port,
        "type": "ENDPOINT_PLUGIN_PORT",
        "autoStart": False,
    },
}
req = urllib.request.Request(base, data=json.dumps(body).encode(), method="POST", headers=headers)
urllib.request.urlopen(req, timeout=30).read()
print(f"published https://{port}-{os.environ.get('LIGHTNING_CLOUDSPACE_HOST', space + '.cloudspaces.litng.ai')}")
PY
fi

IGNORE="$STUDIO/.lightningignore"
touch "$IGNORE"
if [ -f "$ROOT/template-private.txt" ]; then
  while IFS= read -r entry; do
    [ -z "$entry" ] && continue
    case "$entry" in \#*) continue ;; esac
    grep -qxF "$entry" "$IGNORE" || printf '%s\n' "$entry" >>"$IGNORE"
  done <"$ROOT/template-private.txt"
fi

if ! pgrep -f "gpu-panel.mjs" >/dev/null 2>&1; then
  EC_PYTHON="$VENV/bin/python" EC_PANEL_DIR="$STUDIO/ec-gpu-panel" EC_APP_ROOT=/app EC_TRANSFORMERS_DIR="$TRANSLATE_JS" \
    nohup "$NODE" "$ROOT/gpu-panel.mjs" >>"$STUDIO/ec-gpu-panel.log" 2>&1 &
  echo "panel pid $!"
fi
echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) bootstrap idle ==="
