#!/usr/bin/env bash
# Builds the LGPL FFmpeg WebAssembly cores that replace the GPL @ffmpeg/core
# 0.12.6 files in public/ (see Dockerfile in this folder for what is in them):
#
#   scripts/ffmpeg-wasm-lgpl/build.sh <out dir>
#
# writes <out dir>/st/{esm,umd}/ffmpeg-core.{js,wasm} (single-threaded, the
# @ffmpeg/core layout) and <out dir>/mt/{esm,umd}/ffmpeg-core.{js,wasm,worker.js}
# (threaded, @ffmpeg/core-mt), then runs verify.sh over them and writes
# SHA256SUMS. Needs Docker with buildx and network access to github.com and
# Docker Hub. Takes a long while: every library is compiled twice.
#
# CI runs it in .github/workflows/build-ffmpeg-wasm.yml. To put a build in
# place: scripts/ffmpeg-wasm-lgpl/install.sh <out dir>.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:?out dir}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

PROD_CFLAGS="-O3 -msimd128"
MT_FLAGS="-sUSE_PTHREADS -pthread"

docker buildx build "$HERE" \
	--build-arg FFMPEG_ST=yes \
	--build-arg EXTRA_CFLAGS="$PROD_CFLAGS" \
	-o "$OUT/st-export"
docker buildx build "$HERE" \
	--build-arg FFMPEG_MT=yes \
	--build-arg EXTRA_CFLAGS="$PROD_CFLAGS $MT_FLAGS" \
	-o "$OUT/mt-export"

rm -rf "$OUT/st" "$OUT/mt"
mv "$OUT/st-export/dist" "$OUT/st"
mv "$OUT/mt-export/dist" "$OUT/mt"
rm -rf "$OUT/st-export" "$OUT/mt-export"

bash "$HERE/verify.sh" "$OUT"
(cd "$OUT" && find st mt -type f | sort | xargs sha256sum > SHA256SUMS)
echo "LGPL FFmpeg wasm cores in $OUT"
