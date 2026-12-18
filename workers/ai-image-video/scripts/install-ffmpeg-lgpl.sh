#!/usr/bin/env bash
# Installs our FFmpeg 8.1.3 for servers into /opt/ffmpeg: LGPL parts only,
# with no software H.264 encoder (H.264 comes from the GPU, h264_nvenc).
# Built by scripts/desktop/ffmpeg-lgpl/build.sh linux-x64-server, the same
# recipe as the desktop app's FFmpeg; the archive is kept in this repository.
#
#   install-ffmpeg-lgpl.sh <ffmpeg-8.1.3-linux-x64-server.tar.xz>
#
# Gives /usr/local/bin/ffmpeg and ffprobe, the shared libraries on the
# loader's path, and pkg-config files under /opt/ffmpeg/lib/pkgconfig for
# anything compiled against them (PyAV in salad-transcribe).
set -euo pipefail
ARCHIVE="${1:?usage: install-ffmpeg-lgpl.sh <archive>}"
SHA=0e1de54a34a42307501bf187beb928cc9e0a4c62d84167bfd22008011e1c7cdc
echo "${SHA}  ${ARCHIVE}" | sha256sum -c - >/dev/null || { echo "install-ffmpeg-lgpl: $ARCHIVE is not the pinned $SHA" >&2; exit 1; }
rm -rf /opt/ffmpeg
mkdir -p /opt/ffmpeg
tar -xJf "$ARCHIVE" -C /opt/ffmpeg
echo /opt/ffmpeg/lib >/etc/ld.so.conf.d/ffmpeg-lgpl.conf
ldconfig
ln -sf /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /usr/local/bin/
mkdir -p /usr/local/share/licenses
ln -sfn /opt/ffmpeg /usr/local/share/licenses/ffmpeg
ffmpeg -hide_banner -version | head -n 1
