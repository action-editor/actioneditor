#!/usr/bin/env bash
# Builds the browser copy of the voice separator the vision boxes run
# (sherpa-onnx OfflineSpeakerDiarization, the same release as the boxes'
# sherpa-onnx-node): public/lib/sherpa-speakers/sherpa-speakers.{js,wasm}.
#
# sherpa-onnx's own browser build packs two models into a .data file. This one
# packs none: the tab fetches the same two files a box holds (pyannote
# segmentation 3.0, NeMo TitaNet small) and writes them into the module's
# file system (packages/actioneditor-editor/services/browser-speakers/), so the build
# exports FS and is a factory function (createSherpaSpeakers) a worker can load.
# It also exports the voiceprint extractor (SpeakerEmbeddingExtractor): a long
# file is separated in pieces, and each piece's voices are told apart across
# pieces by their voiceprints (lib/source/vision/shared/speakers-core.ts).
#
# Needs git, cmake, make or ninja (CMAKE_GENERATOR=Ninja), python3 and about
# 3 GB of disk. Linux or macOS.
#   scripts/build-speakers-wasm.sh <work dir> <out dir>
set -euo pipefail

SHERPA_REF="${SHERPA_REF:-v2.0.1}"
EMSDK_VERSION="${EMSDK_VERSION:-4.0.23}"
WORK="${1:?work dir}"
OUT="${2:?out dir}"
mkdir -p "$WORK" "$OUT"
WORK="$(cd "$WORK" && pwd)"
OUT="$(cd "$OUT" && pwd)"

if [ ! -d "$WORK/emsdk" ]; then
	git clone --depth 1 https://github.com/emscripten-core/emsdk.git "$WORK/emsdk"
fi
"$WORK/emsdk/emsdk" install "$EMSDK_VERSION"
"$WORK/emsdk/emsdk" activate "$EMSDK_VERSION"
# shellcheck disable=SC1091
source "$WORK/emsdk/emsdk_env.sh"

if [ ! -d "$WORK/sherpa-onnx" ]; then
	git clone --depth 1 --branch "$SHERPA_REF" https://github.com/k2-fsa/sherpa-onnx.git "$WORK/sherpa-onnx"
fi
cd "$WORK/sherpa-onnx"
git checkout -- wasm/speaker-diarization/CMakeLists.txt

# The build refuses to start without the two model files it would pack; with
# the packing line gone they are never read.
mkdir -p wasm/speaker-diarization/assets
: > wasm/speaker-diarization/assets/segmentation.onnx
: > wasm/speaker-diarization/assets/embedding.onnx

python3 - <<'EOF'
import re
p = "wasm/speaker-diarization/CMakeLists.txt"
s = open(p).read()
packed = 'string(APPEND MY_FLAGS "--preload-file ${CMAKE_CURRENT_SOURCE_DIR}/assets@. ")\n'
assert s.count(packed) == 1, "the packing line moved"
s = s.replace(packed, 'string(APPEND MY_FLAGS " -sMODULARIZE=1 -sEXPORT_NAME=createSherpaSpeakers -sENVIRONMENT=web,worker ")\n')
methods = "'ccall','stringToUTF8'"
assert s.count(methods) == 1, "the exported methods moved"
s = s.replace(methods, "'FS','ccall','stringToUTF8'")
# The voiceprint extractor and the stream it reads sound from.
last = "  SherpaOnnxOfflineSpeakerDiarizationSetConfig\n"
assert s.count(last) == 1, "the exported functions moved"
s = s.replace(last, last + "".join(f"  {name}\n" for name in [
    "SherpaOnnxCreateSpeakerEmbeddingExtractor",
    "SherpaOnnxDestroySpeakerEmbeddingExtractor",
    "SherpaOnnxSpeakerEmbeddingExtractorDim",
    "SherpaOnnxSpeakerEmbeddingExtractorCreateStream",
    "SherpaOnnxSpeakerEmbeddingExtractorIsReady",
    "SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding",
    "SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding",
    "SherpaOnnxOnlineStreamAcceptWaveform",
    "SherpaOnnxOnlineStreamInputFinished",
    "SherpaOnnxDestroyOnlineStream",
]))
# Only the module itself is wanted, not the demo page beside it.
s = re.sub(r'\n    "index.html"\n', "\n", s)
s = re.sub(r'\n    "app-speaker-diarization.js"\n', "\n", s)
s = re.sub(r'\n    "\$<TARGET_FILE_DIR:sherpa-onnx-wasm-main-speaker-diarization>/sherpa-onnx-wasm-main-speaker-diarization.data"\n', "\n", s)
open(p, "w").write(s)
EOF

export SHERPA_ONNX_IS_USING_BUILD_WASM_SH=ON
EMSCRIPTEN="$(dirname "$(command -v emcc)")"
mkdir -p build-wasm-speakers
cd build-wasm-speakers
cmake \
	-DCMAKE_INSTALL_PREFIX=./install \
	-DCMAKE_BUILD_TYPE=Release \
	-DCMAKE_TOOLCHAIN_FILE="$EMSCRIPTEN/cmake/Modules/Platform/Emscripten.cmake" \
	-DSHERPA_ONNX_ENABLE_PYTHON=OFF \
	-DSHERPA_ONNX_ENABLE_TESTS=OFF \
	-DSHERPA_ONNX_ENABLE_CHECK=OFF \
	-DBUILD_SHARED_LIBS=OFF \
	-DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF \
	-DSHERPA_ONNX_ENABLE_JNI=OFF \
	-DSHERPA_ONNX_ENABLE_C_API=ON \
	-DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF \
	-DSHERPA_ONNX_ENABLE_GPU=OFF \
	-DSHERPA_ONNX_ENABLE_WASM=ON \
	-DSHERPA_ONNX_ENABLE_WASM_SPEAKER_DIARIZATION=ON \
	-DSHERPA_ONNX_ENABLE_BINARY=OFF \
	-DSHERPA_ONNX_LINK_LIBSTDCPP_STATICALLY=OFF \
	..
cmake --build . --target sherpa-onnx-wasm-main-speaker-diarization -j "${JOBS:-4}"

BIN="$(find . -name 'sherpa-onnx-wasm-main-speaker-diarization.js' | head -1)"
DIR="$(dirname "$BIN")"
# The glue asks for the .wasm by its built name; the worker hands it the real
# address through locateFile, so only the file names change here.
cp "$DIR/sherpa-onnx-wasm-main-speaker-diarization.js" "$OUT/sherpa-speakers.js"
cp "$DIR/sherpa-onnx-wasm-main-speaker-diarization.wasm" "$OUT/sherpa-speakers.wasm"
ls -l "$OUT"
