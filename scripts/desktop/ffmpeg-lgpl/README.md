# FFmpeg for the desktop app on Windows and Linux, and for our servers

`build.sh` makes three archives:
- `linux-x64` and `win32-x64` in `desktop/vendor/ffmpeg/`, which
  `scripts/desktop/fetch-binaries.mjs` checks and unpacks into
  `desktop/resources/bin/<target>/ffmpeg/`, with the source beside them in
  `ffmpeg/source/` (`scripts/desktop/ffmpeg-source.mjs`). The Mac's FFmpeg is
  built by `scripts/desktop/build-native.mjs` instead.
- `linux-x64-server` in `workers/ai-image-video/vendor/ffmpeg/`, which
  `workers/ai-image-video/scripts/install-ffmpeg-lgpl.sh` installs as `/opt/ffmpeg` in
  the GPU, vision and transcription images.

## What is in them

- **FFmpeg 8.1.3, LGPL parts only.** The flags are the same minimal set as the
  Mac build, plus threads and TLS for `rtmps://`:
  - Linux: OpenSSL 3.5, linked statically. OpenSSL is Apache-2.0, so the build
    is configured `--enable-version3` and is LGPL-3.0-or-later.
  - Windows: Schannel, Windows' own TLS. Media Foundation (`h264_mf`) and D3D11
    are enabled too; FFmpeg opens `mfplat.dll` only when that encoder starts,
    so the program still runs on Windows "N".
- **No H.264 encoder of its own.** `--enable-libopenh264` links FFmpeg against
  `openh264-stub.c`. The stand-in is our own (MIT), built against Cisco's
  BSD-2-Clause headers, and its `WelsCreateSVCEncoder` fails.
  - It ships beside the program as `libopenh264.so.8` (found through
    `RUNPATH $ORIGIN`) or `openh264-8.dll`.
  - The app downloads Cisco's own binary onto the user's computer when the
    system has no encoder of its own (`desktop/src/native/openh264.ts`).
  - FFmpeg then loads Cisco's file in the stand-in's place: on Linux through
    `LD_LIBRARY_PATH`, and on Windows from a copy of `ffmpeg.exe` placed beside
    Cisco's DLL.
  - Only Cisco's binary carries Cisco's H.264 patent licence. OpenH264 compiled
    by anyone else, as in BtbN's builds, does not.

## The server build

Same FFmpeg, patch, zlib and OpenSSL, built in the same Ubuntu 20.04 chroot,
with these differences:
- shared libraries, headers and pkg-config files (PyAV is compiled against
  them in the transcription image), and `ffprobe`;
- no OpenH264 at all, and so no software H.264 encoder: H.264 on the workers
  is the GPU's (`h264_nvenc`, through NVIDIA's MIT nv-codec-headers 12.1,
  which needs driver 530 or later);
- dav1d (AV1 decoding), FreeType and HarfBuzz (the `drawtext` filter), linked
  statically along with the C++ runtime HarfBuzz needs.

`verify.sh` fails a build if any of these doesn't hold:
- no GPL or non-free parts;
- no OpenH264 or x264 encoder code;
- the right library names;
- glibc no newer than 2.31;
- no `mfplat.dll` import at start-up;
- desktop: libopenh264 listed but refusing to start;
- server: no libopenh264, `h264_nvenc`, `libdav1d` and `drawtext` listed,
  and every library found beside the programs.

Licence texts in the packages: the LGPL (and on Linux the GPL version 3, which
the LGPL version 3 adds to), OpenSSL's, OpenH264's headers' (desktop), the
MinGW-w64 runtime notice (Windows, from `licenses/`), and on the server
dav1d's, FreeType's, HarfBuzz's, zlib's and the NVENC headers'.

## How the 24 November 2026 archives were built

All three were built on a Clore 3060 box (`clore-ac3b8b012c65`, Ubuntu 24.04
container, no Docker), cordoned during the build. The desktop archives were
rebuilt the same day to carry the GPL-3.0 text (Linux) and the MinGW-w64
runtime notice (Windows); the programs in them are fresh builds, not copies,
since the compiler's output is not byte-identical from one build to the next.

1. Host packages: `mingw-w64 nasm patch gcc libc6-dev xz-utils patchelf binutils curl pkg-config make perl wine64`.
2. Linux (desktop and server), so the programs run on older systems: inside Ubuntu 20.04.
   - Unpack Ubuntu's official base tarball
     (`cdimage.ubuntu.com/ubuntu-base/releases/20.04/release/`, checked against
     its `SHA256SUMS`) into `focal/`.
   - Copy `/etc/resolv.conf` into it.
   - `mknod` the `null`, `zero`, `random` and `urandom` devices.
   - Inside the chroot, `apt-get install build-essential nasm pkg-config curl ca-certificates xz-utils patchelf perl ninja-build python3`.
   - Run `chroot focal ./build.sh linux-x64 /build/work /build/out` and
     `chroot focal ./build.sh linux-x64-server /build/work-server /build/out-server`.
   - Ubuntu 20.04's NASM and Meson are too old, so `build.sh` builds the pinned
     NASM 2.16.03 and runs the pinned Meson 1.5.2 from its source folder.
   - The chroot has no `/proc`, so the loader cannot resolve `$ORIGIN` there,
     and `verify.sh` skips running the programs inside it. Run `verify.sh`
     again outside the chroot.
3. Windows, cross-compiled on the host: `./build.sh win32-x64 work-win out`. `verify.sh` runs the program under wine.

The resulting checksums:
- linux-x64: `bb45406c…efa84d`, pinned in `fetch-binaries.mjs`;
- win32-x64: `2622b771…c1c9ff`, pinned in `fetch-binaries.mjs`;
- linux-x64-server: `0e1de54a…1c7cdc`, pinned in `workers/ai-image-video/scripts/install-ffmpeg-lgpl.sh`.

Each archive's file order, owner and times are fixed, so the same programs
pack to the same bytes.

## What was tested on the box

Desktop:
- Each program with only the stand-in: libopenh264 is listed and its two-frame probe fails, so the app passes it over.
- Cisco's OpenH264 2.6.0 binary in place (Linux through `LD_LIBRARY_PATH`;
  Windows under wine, as `openh264-8.dll` beside a copy of `ffmpeg.exe`): a
  5 s 1280×720 H.264 + AAC MP4 encodes and decodes without errors in both.
- The app's own logic, bundled from `lib/desktop/node/openh264.ts`, run on
  Linux (before this rebuild): it decides to download, downloads from Cisco,
  both checksums match, it unpacks with seek-bzip, and it picks `libopenh264`.
- `h264_mf` cannot be tested under wine, which has no H.264 encoder of its own. Untested on real Windows.

Server, unpacked as `/opt/ffmpeg` by `install-ffmpeg-lgpl.sh` (then removed again):
- `verify.sh` with the programs running, and `workers/ai-image-video/scripts/check-ffmpeg-lgpl.sh`.
- NVENC on the RTX 3060 (driver 595) with the worker's settings: 1080p H.264
  from lavfi and from a PNG sequence, and the livestream settings into FLV.
- AV1 decoding through dav1d, `drawtext` with a TrueType font, `loudnorm`, and
  an `https://` input read by ffprobe.
- PyAV 16.1.0 compiled from source against it (as the transcription image
  does): it decodes the H.264, AV1 and AAC test files.
- The worker's own functions (`stillHoldMp4`, `trimMp4`, `cropMp4`,
  `sideCropMp4`, `bustCropMp4`, `scaleMinSideMp4`, `interviewSettleTrimArgs`)
  run with this FFmpeg first on the path.

Cisco's Linux binary needs glibc 2.34 (Ubuntu 22.04 or later). On older systems FFmpeg won't start with it, so the app tries once and leaves it out.
