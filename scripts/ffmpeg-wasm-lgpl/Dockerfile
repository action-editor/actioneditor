# syntax=docker/dockerfile-upstream:master-labs
#
# LGPL build of ffmpeg.wasm's @ffmpeg/core and @ffmpeg/core-mt: the recipe of
# ffmpegwasm/ffmpeg.wasm v0.12.10 (the release that published core 0.12.6)
# without --enable-gpl, x264, x265 or libpostproc, and without any H.264
# encoder: H.264 in a browser comes from the browser's own encoder (WebCodecs),
# whose patent licence the browser maker holds, and the desktop app uses the
# computer's. Every other library is the same release ffmpeg.wasm uses; all are
# LGPL-compatible (libvpx BSD, LAME LGPL, Ogg/Theora/Vorbis/Opus BSD, zlib,
# libwebp BSD, FreeType FTL, FriBidi LGPL, HarfBuzz MIT, libass ISC, zimg WTFPL).
#
# Run through scripts/ffmpeg-wasm-lgpl/build.sh, not directly.

FROM emscripten/emsdk:3.1.40 AS emsdk-base
ARG EXTRA_CFLAGS
ARG EXTRA_LDFLAGS
ARG FFMPEG_ST
ARG FFMPEG_MT
ENV INSTALL_DIR=/opt
ENV FFMPEG_VERSION=n5.1.4
ENV CFLAGS="-I$INSTALL_DIR/include $CFLAGS $EXTRA_CFLAGS"
ENV CXXFLAGS="$CFLAGS"
ENV LDFLAGS="-L$INSTALL_DIR/lib $LDFLAGS $CFLAGS $EXTRA_LDFLAGS"
ENV EM_PKG_CONFIG_PATH=$EM_PKG_CONFIG_PATH:$INSTALL_DIR/lib/pkgconfig:/emsdk/upstream/emscripten/system/lib/pkgconfig
ENV EM_TOOLCHAIN_FILE=$EMSDK/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake
ENV PKG_CONFIG_PATH=$PKG_CONFIG_PATH:$EM_PKG_CONFIG_PATH
ENV FFMPEG_ST=$FFMPEG_ST
ENV FFMPEG_MT=$FFMPEG_MT
RUN apt-get update && \
      apt-get install -y pkg-config autoconf automake libtool ragel git

# ffmpeg.wasm's own build scripts and bindings, at the pinned release.
FROM emsdk-base AS fw
ADD https://github.com/ffmpegwasm/ffmpeg.wasm.git#v0.12.10 /fw
# libpostproc is GPL-only and is not built without --enable-gpl.
RUN sed -i -e '/-Llibpostproc/d' -e '/-lpostproc/d' /fw/build/ffmpeg-wasm.sh

FROM emsdk-base AS libvpx-builder
ADD https://github.com/ffmpegwasm/libvpx.git#v1.13.1 /src
COPY --from=fw /fw/build/libvpx.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS lame-builder
ADD https://github.com/ffmpegwasm/lame.git#master /src
COPY --from=fw /fw/build/lame.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS ogg-builder
ADD https://github.com/ffmpegwasm/Ogg.git#v1.3.4 /src
COPY --from=fw /fw/build/ogg.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS theora-builder
COPY --from=ogg-builder $INSTALL_DIR $INSTALL_DIR
ADD https://github.com/ffmpegwasm/theora.git#v1.1.1 /src
COPY --from=fw /fw/build/theora.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS opus-builder
ADD https://github.com/ffmpegwasm/opus.git#v1.3.1 /src
COPY --from=fw /fw/build/opus.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS vorbis-builder
COPY --from=ogg-builder $INSTALL_DIR $INSTALL_DIR
ADD https://github.com/ffmpegwasm/vorbis.git#v1.3.3 /src
COPY --from=fw /fw/build/vorbis.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS zlib-builder
ADD https://github.com/ffmpegwasm/zlib.git#v1.2.11 /src
COPY --from=fw /fw/build/zlib.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS libwebp-builder
COPY --from=zlib-builder $INSTALL_DIR $INSTALL_DIR
ADD https://github.com/ffmpegwasm/libwebp.git#v1.3.2 /src
COPY --from=fw /fw/build/libwebp.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS freetype2-builder
ADD https://github.com/ffmpegwasm/freetype2.git#VER-2-10-4 /src
COPY --from=fw /fw/build/freetype2.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS fribidi-builder
ADD https://github.com/fribidi/fribidi.git#v1.0.9 /src
COPY --from=fw /fw/build/fribidi.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS harfbuzz-builder
ADD https://github.com/harfbuzz/harfbuzz.git#5.2.0 /src
COPY --from=fw /fw/build/harfbuzz.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS libass-builder
COPY --from=freetype2-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=fribidi-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=harfbuzz-builder $INSTALL_DIR $INSTALL_DIR
ADD https://github.com/libass/libass.git#0.15.0 /src
COPY --from=fw /fw/build/libass.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS zimg-builder
RUN git clone --recursive -b release-3.0.5 https://github.com/sekrit-twc/zimg.git /src
COPY --from=fw /fw/build/zimg.sh /src/build.sh
RUN bash -x /src/build.sh

FROM emsdk-base AS ffmpeg-base
RUN embuilder build sdl2 sdl2-mt
ADD https://github.com/FFmpeg/FFmpeg.git#$FFMPEG_VERSION /src
COPY --from=libvpx-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=lame-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=opus-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=theora-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=vorbis-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=libwebp-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=libass-builder $INSTALL_DIR $INSTALL_DIR
COPY --from=zimg-builder $INSTALL_DIR $INSTALL_DIR

FROM ffmpeg-base AS ffmpeg-builder
COPY --from=fw /fw/build/ffmpeg.sh /src/build.sh
# No --enable-gpl, no --enable-nonfree: configure then refuses every GPL part.
RUN bash -x /src/build.sh \
      --enable-libvpx \
      --enable-libmp3lame \
      --enable-libtheora \
      --enable-libvorbis \
      --enable-libopus \
      --enable-zlib \
      --enable-libwebp \
      --enable-libfreetype \
      --enable-libfribidi \
      --enable-libass \
      --enable-libzimg

FROM ffmpeg-builder AS ffmpeg-wasm-builder
COPY --from=fw /fw/src/bind /src/src/bind
COPY --from=fw /fw/src/fftools /src/src/fftools
COPY --from=fw /fw/build/ffmpeg-wasm.sh build.sh
ENV FFMPEG_LIBS \
      -lvpx \
      -lmp3lame \
      -logg \
      -ltheora \
      -lvorbis \
      -lvorbisenc \
      -lvorbisfile \
      -lopus \
      -lz \
      -lwebpmux \
      -lwebp \
      -lsharpyuv \
      -lfreetype \
      -lfribidi \
      -lharfbuzz \
      -lass \
      -lzimg
RUN mkdir -p /src/dist/umd && bash -x /src/build.sh \
      ${FFMPEG_LIBS} \
      -o dist/umd/ffmpeg-core.js
RUN mkdir -p /src/dist/esm && bash -x /src/build.sh \
      ${FFMPEG_LIBS} \
      -sEXPORT_ES6 \
      -o dist/esm/ffmpeg-core.js

FROM scratch AS exportor
COPY --from=ffmpeg-wasm-builder /src/dist /dist
