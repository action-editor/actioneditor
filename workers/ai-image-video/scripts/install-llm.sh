#!/bin/bash
# Bake llama-server. Weights stay first-boot / prefetch — do not download the
# 17GB GGUF here. INCLUDE_LLM=1 on Clore images.
#
# Default: official Ubuntu Vulkan zip. That binary only uses the 3090 when a
# loadable NVIDIA Vulkan ICD is present (libGLX_nvidia.so.0). Official llama.cpp
# does not ship Linux CUDA zips.
#
# INCLUDE_LLM_CUDA=1 (optional, needs nvcc at bake time) also builds
# /opt/llama/llama-server-cuda. Runtime prefers that file when it exists.
# Leave it off on GitHub runners — the CUDA devel toolchain blows disk.
#
# Pin b10447+ so Qwen3.8 hybrid attention loads.
set -euo pipefail
if [ "${INCLUDE_LLM:-0}" != "1" ]; then
	echo "INCLUDE_LLM!=1 — skipping llama-server."
	exit 0
fi

LLAMA_VER="${LLAMA_CPP_VERSION:-b10447}"
DEST="${LLAMA_BIN_DIR:-/opt/llama}"
ARCHIVE="llama-${LLAMA_VER}-bin-ubuntu-vulkan-x64.tar.gz"
URL="https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_VER}/${ARCHIVE}"

mkdir -p "$DEST"

if [ ! -x "$DEST/llama-server" ]; then
	curl -fsSL -o "/tmp/${ARCHIVE}" "$URL"
	mkdir -p /tmp/llama-extract
	tar -xzf "/tmp/${ARCHIVE}" -C /tmp/llama-extract
	BIN=$(find /tmp/llama-extract -type f -name llama-server | head -n 1)
	if [ -z "$BIN" ]; then
		echo "llama-server missing from ${ARCHIVE}" >&2
		exit 1
	fi
	cp "$BIN" "$DEST/llama-server"
	chmod +x "$DEST/llama-server"
	# Companion libs next to the binary when the tarball ships them.
	# Copy versioned .so files AND the SONAME symlinks (libfoo.so.0 -> libfoo.so.0.1.0).
	# `find -type f` missed those links, so llama-server died with
	# "libllama-common.so.0: cannot open shared object file".
	find /tmp/llama-extract \( -type f -o -type l \) \( -name '*.so' -o -name '*.so.*' \) \
		-exec cp -a {} "$DEST/" \;
	ldconfig -n "$DEST" || true
	rm -rf /tmp/llama-extract "/tmp/${ARCHIVE}"
	echo "INCLUDE_LLM=1 — llama-server ${LLAMA_VER} (Vulkan) -> $DEST/llama-server"
else
	echo "INCLUDE_LLM=1 — llama-server already at $DEST/llama-server"
fi

if [ "${INCLUDE_LLM_CUDA:-0}" != "1" ]; then
	exit 0
fi
if [ -x "$DEST/llama-server-cuda" ]; then
	echo "INCLUDE_LLM_CUDA=1 — llama-server-cuda already at $DEST/llama-server-cuda"
	exit 0
fi
if ! command -v nvcc >/dev/null 2>&1; then
	echo "INCLUDE_LLM_CUDA=1 but nvcc is missing — Vulkan only. Bake from a CUDA devel image."
	exit 0
fi

# Source build. Keep this off CI; the devel image + compile is several GB.
SRC="/tmp/llama.cpp"
git clone --depth 1 --branch "${LLAMA_VER}" https://github.com/ggml-org/llama.cpp.git "$SRC"
cmake -S "$SRC" -B "$SRC/build" -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release
cmake --build "$SRC/build" -j"$(nproc)" --target llama-server
CUDA_BIN=$(find "$SRC/build" -type f -name llama-server | head -n 1)
if [ -z "$CUDA_BIN" ]; then
	echo "llama-server-cuda build produced no binary" >&2
	exit 1
fi
cp "$CUDA_BIN" "$DEST/llama-server-cuda"
chmod +x "$DEST/llama-server-cuda"
find "$SRC/build" \( -type f -o -type l \) \( -name '*.so' -o -name '*.so.*' \) \
	-exec cp -a {} "$DEST/" \;
ldconfig -n "$DEST" || true
rm -rf "$SRC"
echo "INCLUDE_LLM_CUDA=1 — llama-server-cuda ${LLAMA_VER} -> $DEST/llama-server-cuda"
