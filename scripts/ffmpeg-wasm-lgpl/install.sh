#!/usr/bin/env bash
# Puts an LGPL build from build.sh (it replaced the GPL
# @ffmpeg/core 0.12.6 files) into the places the app serves it from:
#   <build>/st/esm  -> public/lib/ffmpeg-core/st   (FFmpegFallback, single-threaded)
#   <build>/mt/esm  -> public/lib/ffmpeg-core/mt   (FFmpegFallback, threaded)
#   <build>/st/umd  -> public/lib/ffmpeg           (FFmpegLocal, public/shared/ffmpeg-local.js)
#
#   scripts/ffmpeg-wasm-lgpl/install.sh <build dir>
#
# The app was switched to this build on 22 November 2026: the asset sync no
# longer downloads the npm cores, third-party/assets.json records these as
# LGPL-2.1-or-later. Since 24 November 2026 the build has no H.264 encoder
# (OpenH264 was dropped: the browser's own encoder makes H.264), and
# FFmpegFallback / ffmpeg-local.js refuse H.264 up front. A rebuild just reruns this and commits the files, then runs
# pnpm licenses:generate if the versions in assets.json change.
set -euo pipefail
BUILD="${1:?build dir}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
bash "$(dirname "$0")/verify.sh" "$BUILD"
(cd "$BUILD" && sha256sum -c SHA256SUMS)
cp "$BUILD/st/esm/ffmpeg-core.js" "$BUILD/st/esm/ffmpeg-core.wasm" "$ROOT/public/lib/ffmpeg-core/st/"
cp "$BUILD/mt/esm/ffmpeg-core.js" "$BUILD/mt/esm/ffmpeg-core.wasm" "$BUILD/mt/esm/ffmpeg-core.worker.js" "$ROOT/public/lib/ffmpeg-core/mt/"
cp "$BUILD/st/umd/ffmpeg-core.js" "$BUILD/st/umd/ffmpeg-core.wasm" "$ROOT/public/lib/ffmpeg/"
bash "$(dirname "$0")/verify.sh" "$ROOT/public/lib"
echo "Installed. Now do the follow-ups listed at the top of this script."
