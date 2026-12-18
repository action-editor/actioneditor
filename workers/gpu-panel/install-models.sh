#!/bin/bash
# Download the free-studio weights into ~/ec-models. No API keys and no worker token.
set -euo pipefail
ROOT="${HOME}/ec-models"
mkdir -p "$ROOT"
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends ffmpeg
if ! command -v google-chrome >/dev/null 2>&1 && [[ ! -x "${HOME}/.cache/ms-playwright/chromium-"*"/chrome-linux/chrome" ]]; then
  npx --yes playwright install --with-deps chromium
fi
echo "Weights belong in ${ROOT}: whisper-small.en_timestamped, Qwen3.5-9B-Q4_K_M.gguf, Qwen3.5-4B-Q8_0.gguf, Qwen3-VL-8B-Instruct-Q4_K_M.gguf, mmproj, Marqo NSFW 384 (ICIJ ONNX), llama.cpp."
echo "Do not copy ~/ec-link into a community template."
