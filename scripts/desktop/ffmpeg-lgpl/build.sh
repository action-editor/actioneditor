#!/usr/bin/env bash
# FFmpeg 8.1.3, LGPL parts only, for the desktop app on Linux and Windows and
# for our servers. None of them holds an H.264 encoder of its own:
# - Desktop: libopenh264 is linked against a stand-in (openh264-stub.c), so
#   the app can load Cisco's own OpenH264 binary, the only copy with a patent
#   licence, once the user's computer has downloaded it
#   (desktop/src/native/openh264.ts).
# - Server: no OpenH264 at all. H.264 comes from the GPU (h264_nvenc), whose
#   maker licenses it.
#
#   build.sh linux-x64         [work dir] [out dir]   on Linux, in the oldest system it should run on
#   build.sh win32-x64         [work dir] [out dir]   on Linux, with mingw-w64 (cross-compiled)
#   build.sh linux-x64-server  [work dir] [out dir]   on Linux, in the oldest system it should run on
#
# Writes <out>/ffmpeg-8.1.3-<target>.tar.xz and prints its sha256:
# - desktop: the program, the stand-in and the licences, for
#   scripts/desktop/fetch-binaries.mjs;
# - server: /opt/ffmpeg as the worker images install it (bin/ffmpeg,
#   bin/ffprobe, the shared libraries, headers and pkg-config files that
#   PyAV is compiled against, and the licences), for
#   workers/ai-image-video/vendor/ffmpeg.
# README.md in this folder says where they were built and how they were tested.
set -euo pipefail

TARGET="${1:?usage: build.sh linux-x64|win32-x64|linux-x64-server [work dir] [out dir]}"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mkdir -p "${2:-$PWD/work-$TARGET}" && cd "${2:-$PWD/work-$TARGET}" && pwd)"
OUT="$(mkdir -p "${3:-$PWD/out}" && cd "${3:-$PWD/out}" && pwd)"
JOBS="$(nproc 2>/dev/null || echo 4)"
PREFIX="$WORK/prefix"
SRC="$WORK/src"
mkdir -p "$PREFIX/include/wels" "$PREFIX/lib/pkgconfig" "$PREFIX/bin" "$SRC"

# Sources, each pinned to a checksum. FFmpeg's matches scripts/desktop/build-native.mjs (the Mac build).
FFMPEG_URL=https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz
FFMPEG_SHA=7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3
OPENH264_URL=https://github.com/cisco/openh264/archive/refs/tags/v2.6.0.tar.gz
OPENH264_SHA=558544ad358283a7ab2930d69a9ceddf913f4a51ee9bf1bfb9e377322af81a69
ZLIB_URL=https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz
ZLIB_SHA=9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23
OPENSSL_URL=https://github.com/openssl/openssl/releases/download/openssl-3.5.9/openssl-3.5.9.tar.gz
OPENSSL_SHA=603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a
# Server only: AV1 decoding (sources from phones and YouTube), drawtext (FreeType
# and HarfBuzz), and NVENC. dav1d's checksum is VideoLAN's own .sha256;
# FreeType's matched SourceForge's copy; HarfBuzz's matched two downloads from
# different networks; Meson's is PyPI's. Meson runs from its source folder.
DAV1D_URL=https://downloads.videolan.org/pub/videolan/dav1d/1.5.1/dav1d-1.5.1.tar.xz
DAV1D_SHA=401813f1f89fa8fd4295805aa5284d9aed9bc7fc1fdbe554af4292f64cbabe21
FREETYPE_URL=https://download.savannah.gnu.org/releases/freetype/freetype-2.13.3.tar.xz
FREETYPE_SHA=0550350666d427c74daeb85d5ac7bb353acba5f76956395995311a9c6f063289
HARFBUZZ_URL=https://github.com/harfbuzz/harfbuzz/releases/download/10.1.0/harfbuzz-10.1.0.tar.xz
HARFBUZZ_SHA=6ce3520f2d089a33cef0fc48321334b8e0b72141f6a763719aaaecd2779ecb82
MESON_URL=https://files.pythonhosted.org/packages/source/m/meson/meson-1.5.2.tar.gz
MESON_SHA=f955e09ab0d71ef180ae85df65991d58ed8430323de7d77a37e11c9ea630910b
# 12.1 needs NVIDIA driver 530 or later, the same as Ubuntu 24.04's own FFmpeg.
NVCODEC_URL=https://github.com/FFmpeg/nv-codec-headers/releases/download/n12.1.14.0/nv-codec-headers-12.1.14.0.tar.gz
NVCODEC_SHA=62b30ab37e4e9be0d0c5b37b8fee4b094e38e570984d56e1135a6b6c2c164c9f
# The assembler, built here when the system's is older than FFmpeg 8.1 accepts (Ubuntu 20.04 has 2.14).
# nasm.us publishes no checksum; this one matched two downloads from different networks.
NASM_URL=https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/nasm-2.16.03.tar.xz
NASM_SHA=1412a1c760bbd05db026b6c0d1657affd6631cd0a63cddb6f73cc6d4aa616148

SERVER=0
case "$TARGET" in
	linux-x64)
		CC=gcc
		HOST_ARGS=()
		;;
	linux-x64-server)
		CC=gcc
		HOST_ARGS=()
		SERVER=1
		;;
	win32-x64)
		CROSS=x86_64-w64-mingw32-
		CC=${CROSS}gcc
		HOST_ARGS=(--enable-cross-compile --target-os=mingw32 --arch=x86_64 "--cross-prefix=$CROSS")
		;;
	*)
		echo "unknown target $TARGET" >&2
		exit 1
		;;
esac

fetch() { # url sha256 -> unpacked folder name on stdout
	local url="$1" sha="$2" file
	file="$SRC/$(basename "$url")"
	[ -f "$file" ] || curl -fsSL --retry 3 -o "$file.partial" "$url"
	[ -f "$file" ] || mv "$file.partial" "$file"
	if [ "$(sha256sum "$file" | cut -d' ' -f1)" != "$sha" ]; then
		rm -f "$file"
		echo "$url: checksum is not the pinned $sha; the file was deleted" >&2
		exit 1
	fi
	local top
	top="$(tar -tf "$file" | sed -n 1p | cut -d/ -f1)"
	rm -rf "${SRC:?}/$top"
	tar -xf "$file" -C "$SRC"
	echo "$SRC/$top"
}

nasm_ok() { # 2.16 or later
	local v
	v="$(nasm -v 2>/dev/null | sed -n 's/^NASM version \([0-9.]*\).*/\1/p')"
	[ -n "$v" ] && [ "$(printf '%s\n2.16\n' "$v" | sort -V | sed -n 1p)" = 2.16 ]
}
if ! nasm_ok; then
	echo "== NASM (the system's is too old)"
	N="$(fetch "$NASM_URL" "$NASM_SHA")"
	(cd "$N" && ./configure --prefix="$WORK/tools" >/dev/null && make -j"$JOBS" >/dev/null && make install >/dev/null)
	export PATH="$WORK/tools/bin:$PATH"
	nasm_ok || { echo "NASM did not build" >&2; exit 1; }
fi

H264_ARGS=()
if [ "$SERVER" = 0 ]; then
echo "== OpenH264 headers and the stand-in"
OH="$(fetch "$OPENH264_URL" "$OPENH264_SHA")"
cp "$OH"/codec/api/wels/*.h "$PREFIX/include/wels/"
cp "$OH/LICENSE" "$WORK/LICENSE.openh264-headers.txt"
if [ "$TARGET" = linux-x64 ]; then
	$CC -O2 -fPIC -shared -Wl,-soname,libopenh264.so.8 -I"$PREFIX/include" \
		-o "$PREFIX/lib/libopenh264.so.8" "$HERE/openh264-stub.c"
	ln -sf libopenh264.so.8 "$PREFIX/lib/libopenh264.so"
	STUB="$PREFIX/lib/libopenh264.so.8"
else
	# The import library is named like a static one so a -static link takes it;
	# the program then names openh264-8.dll, the file name the app gives Cisco's DLL.
	$CC -O2 -shared -static-libgcc -I"$PREFIX/include" \
		-o "$PREFIX/bin/openh264-8.dll" "$HERE/openh264-stub.c" \
		-Wl,--out-implib,"$PREFIX/lib/libopenh264.a"
	STUB="$PREFIX/bin/openh264-8.dll"
fi
cat >"$PREFIX/lib/pkgconfig/openh264.pc" <<PC
prefix=$PREFIX
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: OpenH264
Description: stand-in for Cisco's OpenH264 (openh264-stub.c)
Version: 2.6.0
Libs: -L\${libdir} -lopenh264
Cflags: -I\${includedir}
PC
H264_ARGS=(--enable-libopenh264 --disable-decoder=libopenh264)
fi

echo "== zlib"
Z="$(fetch "$ZLIB_URL" "$ZLIB_SHA")"
if [ "$TARGET" != win32-x64 ]; then
	(cd "$Z" && CFLAGS="-O2 -fPIC" ./configure --static --prefix="$PREFIX" >/dev/null && make -j"$JOBS" >/dev/null && make install >/dev/null)
else
	(cd "$Z" && make -f win32/Makefile.gcc PREFIX="$CROSS" -j"$JOBS" libz.a >/dev/null)
	cp "$Z/libz.a" "$PREFIX/lib/"
	cp "$Z/zlib.h" "$Z/zconf.h" "$PREFIX/include/"
fi

TLS_ARGS=()
if [ "$TARGET" != win32-x64 ]; then
	echo "== OpenSSL (TLS for rtmps://)"
	S="$(fetch "$OPENSSL_URL" "$OPENSSL_SHA")"
	(cd "$S" && ./Configure linux-x86_64 no-shared no-tests no-docs no-apps no-module \
		--prefix="$PREFIX" --libdir=lib --openssldir=/etc/ssl -O2 >/dev/null &&
		make -j"$JOBS" >/dev/null && make install_sw >/dev/null)
	cp "$S/LICENSE.txt" "$WORK/LICENSE.openssl.txt"
	# OpenSSL 3 is Apache-2.0, which goes with the LGPL version 3, not 2.1.
	TLS_ARGS=(--enable-openssl --enable-version3)
else
	# TLS by Windows' own Schannel: a system library, nothing added to the program.
	TLS_ARGS=(--enable-schannel)
fi

SERVER_ARGS=()
if [ "$SERVER" = 1 ]; then
	echo "== nv-codec-headers (NVENC; the driver's library is opened at run time)"
	NV="$(fetch "$NVCODEC_URL" "$NVCODEC_SHA")"
	make -C "$NV" PREFIX="$PREFIX" install >/dev/null
	MESON_DIR="$(fetch "$MESON_URL" "$MESON_SHA")"
	meson() { python3 "$MESON_DIR/meson.py" "$@"; }
	echo "== dav1d (AV1 decoding)"
	D="$(fetch "$DAV1D_URL" "$DAV1D_SHA")"
	(cd "$D" && meson setup build --prefix="$PREFIX" --libdir=lib --buildtype=release \
		-Ddefault_library=static -Db_staticpic=true -Denable_tools=false -Denable_tests=false >/dev/null &&
		ninja -C build >/dev/null && ninja -C build install >/dev/null)
	cp "$D/COPYING" "$WORK/LICENSE.dav1d.txt"
	echo "== FreeType (drawtext)"
	T="$(fetch "$FREETYPE_URL" "$FREETYPE_SHA")"
	(cd "$T" && PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" PKG_CONFIG_PATH="" CPPFLAGS="-I$PREFIX/include" \
		LDFLAGS="-L$PREFIX/lib" CFLAGS="-O2 -fPIC" ./configure --prefix="$PREFIX" --enable-static --disable-shared \
		--with-zlib=yes --with-bzip2=no --with-png=no --with-harfbuzz=no --with-brotli=no >/dev/null &&
		make -j"$JOBS" >/dev/null && make install >/dev/null)
	cp "$T/docs/FTL.TXT" "$WORK/LICENSE.freetype.txt"
	echo "== HarfBuzz (drawtext needs it with FreeType since FFmpeg 6.1)"
	HB="$(fetch "$HARFBUZZ_URL" "$HARFBUZZ_SHA")"
	(cd "$HB" && PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" PKG_CONFIG_PATH="" meson setup build --prefix="$PREFIX" --libdir=lib \
		--buildtype=release -Ddefault_library=static -Db_staticpic=true -Dfreetype=enabled -Dglib=disabled \
		-Dgobject=disabled -Dcairo=disabled -Dicu=disabled -Dchafa=disabled -Dtests=disabled -Ddocs=disabled \
		-Dutilities=disabled -Dintrospection=disabled >/dev/null &&
		ninja -C build >/dev/null && ninja -C build install >/dev/null)
	cp "$HB/COPYING" "$WORK/LICENSE.harfbuzz.txt"
	SERVER_ARGS=(--enable-ffnvcodec --enable-nvenc --enable-libdav1d --enable-libfreetype --enable-libharfbuzz)
fi

echo "== FFmpeg"
F="$(fetch "$FFMPEG_URL" "$FFMPEG_SHA")"
(cd "$F" && patch -p1 -i "$HERE/../patches/ffmpeg-securetransport-nonblock.patch" >/dev/null)
PLATFORM_ARGS=()
LDFLAGS="-L$PREFIX/lib"
if [ "$TARGET" != win32-x64 ]; then
	PLATFORM_ARGS=(--enable-pthreads)
	# HarfBuzz is C++: its runtime goes inside too, so no libstdc++ is needed on the system.
	LDFLAGS="$LDFLAGS -static-libgcc -static-libstdc++"
else
	# Media Foundation: Windows' own H.264 encoder (h264_mf). FFmpeg opens
	# mfplat.dll only when that encoder starts, so the program still runs on
	# Windows "N" editions, which have none. FFmpeg 8.1's encoder there is
	# written against Direct3D 11 (in every edition), so that is enabled too.
	PLATFORM_ARGS=(--enable-w32threads --enable-mediafoundation --enable-d3d11va)
	LDFLAGS="$LDFLAGS -static"
fi
if [ "$SERVER" = 1 ]; then
	# Shared libraries (PyAV links them) and ffprobe, installed under /opt/ffmpeg.
	LINK_ARGS=(--prefix=/opt/ffmpeg --enable-shared --disable-static --enable-pic --enable-ffprobe)
else
	LINK_ARGS=(--prefix="$WORK/install" --enable-static --disable-shared --disable-ffprobe)
fi
(
	cd "$F"
	PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" PKG_CONFIG_PATH="" ./configure \
		"${HOST_ARGS[@]}" \
		--pkg-config=pkg-config \
		--pkg-config-flags=--static \
		"${LINK_ARGS[@]}" \
		--disable-doc \
		--disable-debug \
		--disable-ffplay \
		--disable-autodetect \
		--enable-zlib \
		"${H264_ARGS[@]}" \
		"${SERVER_ARGS[@]}" \
		"${TLS_ARGS[@]}" \
		"${PLATFORM_ARGS[@]}" \
		--extra-cflags="-I$PREFIX/include" \
		--extra-ldflags="$LDFLAGS" \
		>"$WORK/configure.log" 2>&1 || { tail -40 "$WORK/configure.log"; tail -60 ffbuild/config.log; exit 1; }
	if [ "$SERVER" = 1 ]; then
		make -j"$JOBS" >"$WORK/make.log" 2>&1 || { tail -60 "$WORK/make.log"; exit 1; }
	else
		make -j"$JOBS" "ffmpeg$([ "$TARGET" = win32-x64 ] && echo .exe)" >"$WORK/make.log" 2>&1 || { tail -60 "$WORK/make.log"; exit 1; }
	fi
)

echo "== Package"
PKG="$WORK/pkg"
rm -rf "$PKG"
mkdir -p "$PKG"
if [ "$SERVER" = 1 ]; then
	make -C "$F" install DESTDIR="$WORK/destdir" >/dev/null
	cp -a "$WORK/destdir/opt/ffmpeg/." "$PKG/"
	rm -rf "$PKG/share"
	strip "$PKG/bin/ffmpeg" "$PKG/bin/ffprobe"
	strip --strip-unneeded "$PKG"/lib/*.so.*.*
	# Each program finds the libraries beside it wherever the folder is unpacked.
	patchelf --set-rpath '$ORIGIN/../lib' "$PKG/bin/ffmpeg" "$PKG/bin/ffprobe"
	for lib in "$PKG"/lib/*.so.*.*; do patchelf --set-rpath '$ORIGIN' "$lib"; done
	mkdir -p "$PKG/licenses"
	cp "$F/COPYING.LGPLv3" "$PKG/LICENSE.txt"
	# The LGPL version 3 is a set of additions to the GPL version 3, so both texts go with it.
	cp "$F/COPYING.GPLv3" "$PKG/licenses/COPYING.GPLv3.txt"
	cp "$WORK/LICENSE.openssl.txt" "$PKG/licenses/LICENSE.openssl.txt"
	cp "$WORK/LICENSE.dav1d.txt" "$PKG/licenses/LICENSE.dav1d.txt"
	cp "$WORK/LICENSE.freetype.txt" "$PKG/licenses/LICENSE.freetype.txt"
	cp "$WORK/LICENSE.harfbuzz.txt" "$PKG/licenses/LICENSE.harfbuzz.txt"
	cp "$Z/LICENSE" "$PKG/licenses/LICENSE.zlib.txt"
	# The NVENC headers' MIT notice is the comment at the top of each header.
	sed -n '1,/\*\//p' "$NV/include/ffnvcodec/nvEncodeAPI.h" >"$PKG/licenses/LICENSE.nv-codec-headers.txt"
	grep -o 'FFMPEG_CONFIGURATION "[^"]*"' "$F/config.h" | sed 's/^FFMPEG_CONFIGURATION //' >"$PKG/CONFIGURATION.txt"
	cat >"$PKG/SOURCE.txt" <<'TXT'
FFmpeg 8.1.3, LGPL-3.0-or-later, built by scripts/desktop/ffmpeg-lgpl/build.sh
(target linux-x64-server) from https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz
with scripts/desktop/patches/ffmpeg-securetransport-nonblock.patch, statically
linked with zlib, OpenSSL 3.5.9, dav1d 1.5.1, FreeType 2.13.3 (FreeType
Project License) and HarfBuzz 10.1.0. CONFIGURATION.txt is the configure line.
TXT
elif [ "$TARGET" = linux-x64 ]; then
	cp "$F/ffmpeg" "$PKG/ffmpeg"
	strip "$PKG/ffmpeg"
	# The stand-in beside the program; LD_LIBRARY_PATH (Cisco's copy) is searched before this.
	patchelf --set-rpath '$ORIGIN' "$PKG/ffmpeg"
	cp "$STUB" "$PKG/libopenh264.so.8"
	strip "$PKG/libopenh264.so.8"
	cp "$F/COPYING.LGPLv3" "$PKG/LICENSE.txt"
	# The LGPL version 3 is a set of additions to the GPL version 3, so both texts go with it.
	cp "$F/COPYING.GPLv3" "$PKG/COPYING.GPLv3.txt"
	cp "$WORK/LICENSE.openssl.txt" "$PKG/LICENSE.openssl.txt"
else
	cp "$F/ffmpeg.exe" "$PKG/ffmpeg.exe"
	${CROSS}strip "$PKG/ffmpeg.exe"
	cp "$STUB" "$PKG/openh264-8.dll"
	${CROSS}strip "$PKG/openh264-8.dll"
	cp "$F/COPYING.LGPLv2.1" "$PKG/LICENSE.txt"
	# MinGW-w64's C runtime start-up code is linked into the program; its notice asks to go with it.
	cp "$HERE/licenses/COPYING.MinGW-w64-runtime.txt" "$PKG/COPYING.MinGW-w64-runtime.txt"
fi
if [ "$SERVER" = 0 ]; then
	cp "$WORK/LICENSE.openh264-headers.txt" "$PKG/LICENSE.openh264-headers.txt"
	cp "$HERE/openh264-stub.c" "$PKG/openh264-stub.c"
	grep -o 'FFMPEG_CONFIGURATION "[^"]*"' "$F/config.h" | sed 's/^FFMPEG_CONFIGURATION //' >"$PKG/CONFIGURATION.txt"
fi

"$HERE/verify.sh" "$TARGET" "$PKG"

ARCHIVE="$OUT/ffmpeg-8.1.3-$TARGET.tar.xz"
# Same bytes from the same inputs: fixed order, owner and time.
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$PKG" -cf - . | xz -9e -T1 >"$ARCHIVE"
echo "$(sha256sum "$ARCHIVE" | cut -d' ' -f1)  $(basename "$ARCHIVE")" | tee -a "$OUT/SHA256SUMS"
