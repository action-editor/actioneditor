#!/usr/bin/env bash
# Fails unless every FFmpeg wasm core under <dir> is an LGPL build without an
# H.264 encoder: the configure line FFmpeg embeds in libavutil must carry no
# --enable-gpl, --enable-nonfree, libx264, libx265 or libopenh264. H.264 in a
# browser comes from the browser's own encoder (WebCodecs).
#
#   scripts/ffmpeg-wasm-lgpl/verify.sh <dir>     (e.g. public/lib or a build)
set -euo pipefail
DIR="${1:?dir}"
found=0
fail=0
while IFS= read -r -d '' wasm; do
	found=$((found + 1))
	conf="$(strings -n 8 "$wasm" | grep -m1 -- '--target-os=none' || true)"
	if [ -z "$conf" ]; then
		echo "FAIL $wasm: no FFmpeg configure line found"
		fail=1
		continue
	fi
	for bad in --enable-gpl --enable-nonfree --enable-libx264 --enable-libx265 --enable-libopenh264; do
		if grep -q -- "$bad" <<<"$conf"; then
			echo "FAIL $wasm: built with $bad"
			fail=1
		fi
	done
	[ "$fail" = 0 ] && echo "ok   $wasm"
done < <(find "$DIR" -name 'ffmpeg-core.wasm' -print0)
if [ "$found" = 0 ]; then
	echo "FAIL: no ffmpeg-core.wasm under $DIR"
	exit 1
fi
exit "$fail"
