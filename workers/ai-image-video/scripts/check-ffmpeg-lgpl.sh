#!/usr/bin/env bash
# Fails when the ffmpeg on PATH (or $FFMPEG / $FFPROBE) is not an LGPL build.
# Run at image build time by workers/vision/Dockerfile,
# workers/transcribe/Dockerfile and workers/ai-image-video/Dockerfile: a published image is distribution, and an
# FFmpeg with libx264 in it is GPL.
#
# Beyond the configure line and the encoder list, it does one real encode to
# .mp4 with no -c:v: that is the case that silently picks libx264 when it is
# present, so the check proves which encoder such a command gets.
set -euo pipefail

FFMPEG="${FFMPEG:-ffmpeg}"
FFPROBE="${FFPROBE:-ffprobe}"
fail() { echo "check-ffmpeg-lgpl: $*" >&2; exit 1; }

version="$("$FFMPEG" -hide_banner -version)" || fail "$FFMPEG -version failed"
"$FFPROBE" -hide_banner -version >/dev/null || fail "$FFPROBE -version failed"
config="$(printf '%s\n' "$version" | sed -n 's/^configuration://p')"
case "$config" in
  *--enable-gpl*|*--enable-nonfree*) fail "built with --enable-gpl or --enable-nonfree: $config" ;;
esac
"$FFMPEG" -hide_banner -L | grep -q "GNU Lesser General Public" || fail "does not state the LGPL as its licence"

encoders="$("$FFMPEG" -hide_banner -encoders)"
if printf '%s\n' "$encoders" | grep -Eq '^ *V\S* +(libx264|libx264rgb|libx265)\b'; then
  fail "lists a GPL encoder (libx264/libx265)"
fi
# OpenH264 compiled in by anyone but Cisco has no H.264 patent licence; the
# workers' H.264 is the GPU's (h264_nvenc, workers/ai-image-video/src/h264-encode.mjs).
if printf '%s\n' "$encoders" | grep -Eq '^ *V\S* +libopenh264\b'; then
  fail "lists libopenh264 (compiled-in OpenH264 has no patent licence)"
fi
printf '%s\n' "$encoders" | grep -Eq '^ *V\S* +h264_nvenc\b' || fail "no h264_nvenc, the workers' only H.264 encoder"

# No GPL codec library anywhere in the image either: Ubuntu's libavcodec
# packages pull in libx264/libx265 (and libpostproc is GPL-only), and a
# Python package linked against them ships GPL code even when the ffmpeg
# binary is clean. LGPL_SCAN_ROOTS replaces the directories searched (for
# running this outside an image); the ldconfig cache is then not read, since
# it describes the host.
roots="${LGPL_SCAN_ROOTS:-/lib /lib64 /usr/lib /usr/lib64 /usr/local/lib /opt}"
gpl_libs='libx264*.so*|libx265*.so*|libpostproc*.so*'
found=""
for root in $roots; do
  [ -d "$root" ] || continue
  found+="$(find "$root" \( -name 'libx264*.so*' -o -name 'libx265*.so*' -o -name 'libpostproc*.so*' \) 2>/dev/null || true)"
done
if [ -z "${LGPL_SCAN_ROOTS:-}" ] && command -v ldconfig >/dev/null; then
  found+="$(ldconfig -p | grep -E 'libx26[45]|libpostproc' || true)"
fi
[ -z "$found" ] || fail "GPL libraries present ($gpl_libs): $found"

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
log="$("$FFMPEG" -hide_banner -nostdin -y -f lavfi -i testsrc=size=320x240:rate=10 \
  -f lavfi -i sine=frequency=440 -t 1 "$dir/out.mp4" 2>&1)" || fail "default .mp4 encode failed: $log"
chosen="$(printf '%s\n' "$log" | grep -F 'Stream #0:0 -> #0:0' | head -1 | sed 's/^ *//')"
[ -n "$chosen" ] || fail "could not read the chosen video encoder from: $log"
case "$chosen" in *libx264*|*libx265*) fail "default .mp4 encode used a GPL encoder: $chosen" ;; esac
"$FFPROBE" -v error -show_entries stream=codec_name -of csv=p=0 "$dir/out.mp4" >/dev/null || fail "ffprobe cannot read the encode"

echo "check-ffmpeg-lgpl: ok: $(printf '%s\n' "$version" | head -1); default .mp4 video: $chosen"
