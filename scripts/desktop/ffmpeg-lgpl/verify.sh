#!/usr/bin/env bash
# Checks a packaged FFmpeg (build.sh calls it; it can be run on its own):
# LGPL only, no OpenH264 or x264 encoder code inside, and for Linux no newer C
# library than Ubuntu 20.04's.
# - Desktop: linked to the stand-in by the name Cisco's binary will have.
#   Where the program can run here (Linux natively, Windows under wine) it
#   also proves that libopenh264 is listed but cannot start until Cisco's
#   binary is beside it.
# - Server: no libopenh264 at all, h264_nvenc listed, ffprobe beside ffmpeg,
#   and the shared libraries found beside the programs.
#
#   verify.sh linux-x64|win32-x64|linux-x64-server <folder holding the program>
set -euo pipefail
# Under pipefail, `program | grep -q` fails when grep stops early, so output is
# read into a variable (or the file searched directly) before it is matched.
TARGET="$1"
DIR="$(cd "$2" && pwd)"
fail() { echo "verify: $*" >&2; exit 1; }
MAX_GLIBC=2.31

CONF="$(cat "$DIR/CONFIGURATION.txt")"
case "$CONF" in *--enable-gpl*|*--enable-nonfree*) fail "GPL or non-free parts in: $CONF";; esac
case "$CONF" in *libx264*|*libx265*) fail "x264/x265 in: $CONF";; esac

if [ "$TARGET" = linux-x64-server ]; then
	case "$CONF" in *openh264*) fail "OpenH264 in: $CONF";; esac
	case "$CONF" in *--enable-nvenc*) ;; *) fail "no NVENC: $CONF";; esac
	[ -f "$DIR/licenses/COPYING.GPLv3.txt" ] || fail "no GPLv3 text beside the LGPLv3"
	for file in "$DIR"/bin/ffmpeg "$DIR"/bin/ffprobe "$DIR"/lib/*.so.*.*; do
		[ -f "$file" ] || fail "missing $file"
		if grep -qaE 'WelsInitEncoderExt|CWelsH264SVCEncoder|WelsEncoderEncodeExt|x264_encoder_open' "$file"; then
			fail "$(basename "$file") holds H.264 encoder code"
		fi
		needed="$(readelf -d "$file" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort | tr '\n' ' ')"
		for lib in $needed; do
			case "$lib" in
				libc.so.6|libm.so.6|libpthread.so.0|libdl.so.2|librt.so.1|ld-linux-x86-64.so.2) ;;
				libavcodec.so.*|libavformat.so.*|libavutil.so.*|libavfilter.so.*|libavdevice.so.*|libswscale.so.*|libswresample.so.*) ;;
				*) fail "$(basename "$file") needs $lib (needs: $needed)";;
			esac
		done
	done
	[[ "$(readelf -d "$DIR/bin/ffmpeg")" =~ RUNPATH.*\[\$ORIGIN/\.\./lib\] ]] || fail "ffmpeg has no RUNPATH \$ORIGIN/../lib"
	newest="$(objdump -T "$DIR"/bin/ffmpeg "$DIR"/bin/ffprobe "$DIR"/lib/*.so.*.* | grep -oE 'GLIBC_[0-9.]+' | sed 's/GLIBC_//' | sort -V | tail -1)"
	[ "$(printf '%s\n%s\n' "$newest" "$MAX_GLIBC" | sort -V | tail -1)" = "$MAX_GLIBC" ] ||
		fail "needs glibc $newest; the floor is $MAX_GLIBC"
	echo "verify: glibc $newest or later"
	if [ ! -e /proc/self/exe ]; then
		echo "verify: no /proc here, so the programs were not run"
	else
		[[ "$("$DIR/bin/ffmpeg" -hide_banner -L 2>&1)" == *"GNU Lesser General Public"* ]] || fail "does not state the LGPL"
		"$DIR/bin/ffprobe" -hide_banner -version >/dev/null || fail "ffprobe does not start"
		encoders="$("$DIR/bin/ffmpeg" -hide_banner -encoders 2>&1)"
		grep -qE '^\s*V\S*\s+h264_nvenc\s' <<<"$encoders" || fail "h264_nvenc is not listed"
		if grep -qE '^\s*V\S*\s+(libopenh264|libx264|libx264rgb|libx265)\s' <<<"$encoders"; then
			fail "lists a software H.264/H.265 encoder"
		fi
			decoders="$("$DIR/bin/ffmpeg" -hide_banner -decoders 2>&1)"
		filters="$("$DIR/bin/ffmpeg" -hide_banner -filters 2>&1)"
		grep -qE '^\s*V\S*\s+libdav1d\s' <<<"$decoders" || fail "no AV1 decoder (libdav1d)"
		grep -qE '\sdrawtext\s' <<<"$filters" || fail "no drawtext filter"
		echo "verify: h264_nvenc, libdav1d and drawtext listed; no software H.264 encoder"
	fi
	echo "verify: $TARGET ok"
	exit 0
fi
case "$CONF" in *--enable-libopenh264*) ;; *) fail "not linked to libopenh264: $CONF";; esac

if [ "$TARGET" = linux-x64 ]; then
	PROGRAM="$DIR/ffmpeg"
	STUB="$DIR/libopenh264.so.8"
else
	PROGRAM="$DIR/ffmpeg.exe"
	STUB="$DIR/openh264-8.dll"
fi
[ -f "$PROGRAM" ] || fail "no program in $DIR"
[ -f "$STUB" ] || fail "no stand-in in $DIR"

# OpenH264's encoder names its own functions in its log lines; neither file may hold them.
for file in "$PROGRAM" "$STUB"; do
	if grep -qaE 'WelsInitEncoderExt|CWelsH264SVCEncoder|WelsEncoderEncodeExt|x264_encoder_open' "$file"; then
		fail "$(basename "$file") holds H.264 encoder code"
	fi
done

if [ "$TARGET" = linux-x64 ]; then
	needed="$(readelf -d "$PROGRAM" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort | tr '\n' ' ')"
	for lib in $needed; do
		case "$lib" in
			libc.so.6|libm.so.6|libpthread.so.0|libdl.so.2|librt.so.1|ld-linux-x86-64.so.2|libopenh264.so.8) ;;
			*) fail "needs $lib, which not every Linux has (needs: $needed)";;
		esac
	done
	case " $needed " in *" libopenh264.so.8 "*) ;; *) fail "does not name libopenh264.so.8 (needs: $needed)";; esac
	[[ "$(readelf -d "$PROGRAM")" =~ RUNPATH.*\[\$ORIGIN\] ]] || fail "no RUNPATH \$ORIGIN"
	[ -f "$DIR/COPYING.GPLv3.txt" ] || fail "no GPLv3 text beside the LGPLv3"
	newest="$(objdump -T "$PROGRAM" "$STUB" | grep -oE 'GLIBC_[0-9.]+' | sed 's/GLIBC_//' | sort -V | tail -1)"
	[ "$(printf '%s\n%s\n' "$newest" "$MAX_GLIBC" | sort -V | tail -1)" = "$MAX_GLIBC" ] ||
		fail "needs glibc $newest; the floor is $MAX_GLIBC"
	echo "verify: needs $needed; glibc $newest or later"
	RUN=("$PROGRAM")
	# The loader finds the stand-in through $ORIGIN, which it reads from /proc:
	# a chroot without /proc cannot run the program (run this again outside it).
	if [ ! -e /proc/self/exe ]; then
		echo "verify: no /proc here, so the program was not run"
		RUN=()
	fi
else
	imports="$(x86_64-w64-mingw32-objdump -p "$PROGRAM" | sed -n 's/.*DLL Name: //p' | tr 'A-Z' 'a-z' | sort -u | tr '\n' ' ')"
	case " $imports " in *" openh264-8.dll "*) ;; *) fail "does not name openh264-8.dll (imports: $imports)";; esac
	case " $imports " in *" mfplat.dll "*) fail "imports mfplat.dll at start-up, so it would not open on Windows N";; esac
	case " $imports " in *libwinpthread*|*libgcc*|*libstdc*) fail "needs a MinGW runtime DLL (imports: $imports)";; esac
	[ -f "$DIR/COPYING.MinGW-w64-runtime.txt" ] || fail "no MinGW-w64 runtime notice"
	echo "verify: imports $imports"
	RUN=()
	if command -v wine >/dev/null; then RUN=(wine "$PROGRAM"); fi
fi

if [ "${#RUN[@]}" -gt 0 ]; then
	export WINEDEBUG=-all
	[[ "$("${RUN[@]}" -hide_banner -L 2>&1)" == *"GNU Lesser General Public"* ]] || fail "does not state the LGPL"
	encoders="$("${RUN[@]}" -hide_banner -encoders 2>&1)"
	grep -qE '^\s*V\S*\s+libopenh264\s' <<<"$encoders" || fail "libopenh264 is not listed"
	if [ "$TARGET" = win32-x64 ]; then
		grep -qE '^\s*V\S*\s+h264_mf\s' <<<"$encoders" || fail "h264_mf is not listed"
	fi
	# The app's probe (lib/desktop/node/media-operations.ts h264ProbeArgs) must fail with the stand-in.
	if "${RUN[@]}" -hide_banner -loglevel error -nostdin -f lavfi -i color=c=black:s=320x240:r=30:d=0.1 \
		-frames:v 2 -c:v libopenh264 -b:v 1M -f null - >/dev/null 2>&1; then
		fail "libopenh264 encoded with only the stand-in beside it"
	fi
	echo "verify: libopenh264 listed and refuses to start with the stand-in, as it should"
elif [ "$TARGET" = win32-x64 ]; then
	echo "verify: wine is not installed, so the Windows program was not run"
fi
echo "verify: $TARGET ok"
