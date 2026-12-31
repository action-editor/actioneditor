# A user's own Hugging Face Docker Space (or any CPU host) running the
# browser-editor image for that user's jobs only (lib/fleet/own-cloud.ts).
#
# Built FROM the published browser-editor image, which is not changed:
# this only adds a non-root owner (HF runs uid 1000), the CPU switches that are
# off everywhere else (workers/ai-image-video/src/own-cloud.mjs), port 7860 and
# an entry that links the box with the user's Action Editor key.
#
# Build context: this folder, after the direct-mode bundle is built and the
# FFmpeg archive copied in:
#   node workers/browser-editor-space/node-direct/build.mjs
#   mkdir -p workers/browser-editor-space/dist/ffmpeg && cp \
#     workers/ai-image-video/vendor/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz \
#     workers/ai-image-video/scripts/install-ffmpeg-lgpl.sh \
#     workers/ai-image-video/scripts/check-ffmpeg-lgpl.sh \
#     workers/browser-editor-space/dist/ffmpeg/
#   docker build -f workers/browser-editor-space/Dockerfile \
#     --build-arg BASE_IMAGE=<your browser-editor image> \
#     --build-arg AE_APP_URL=https://<your Action Editor site> \
#     workers/browser-editor-space
#
# Neither has a default: an image built from this repo must name its own base
# and its own site, not another operator's (build-browser-editor-space.yml
# passes both for the published image).

ARG BASE_IMAGE
FROM ${BASE_IMAGE}

# The site entry.sh links the box to (a Space secret or variable named
# AE_APP_URL overrides it). Empty: entry.sh says so and does not start.
ARG AE_APP_URL=""
ENV AE_APP_URL=${AE_APP_URL}

USER root

# Everything the box writes at run time, owned by uid 1000. Runtime-pack
# updates rewrite /app; weights land in /opt/models; Chrome profiles and logs
# in /data; the tier, rev and payload stamps in /var/lib/openreel; the
# translation packs (scripts/install-translate.sh, install-argos.sh) in /opt.
RUN mkdir -p /var/lib/openreel /data/chrome-profiles /data/logs /opt/models \
		/opt/translate-js /opt/translate-models /opt/argos-translate \
	&& chown -R 1000:1000 /app /opt/models /data /var/lib/openreel \
		/opt/translate-js /opt/translate-models /opt/argos-translate

# The base image's translate install runs again after boot (load-after-boot)
# and ends with `rm -rf /root/.npm`, which uid 1000 may not do; with set -e
# that failed the whole install. npm's cache is under HOME=/home/user here.
RUN sed -i 's#^rm -rf /root/.npm$#rm -rf /root/.npm 2>/dev/null || true#' /app/scripts/install-translate.sh \
	&& grep -q '^rm -rf /root/.npm 2>/dev/null || true$' /app/scripts/install-translate.sh

# FFmpeg: our own LGPL server build (the same pinned archive as
# workers/ai-image-video, scripts/desktop/ffmpeg-lgpl). Direct mode converts an
# export's Opus sound to AAC with it (node-direct/aac-audio.ts): Chromium has no
# AAC encoder. The workflow copies the archive and scripts into dist/ffmpeg/.
# The licence check scans only /opt/ffmpeg: the base image is Microsoft's.
COPY dist/ffmpeg/ /tmp/ffmpeg/
RUN apt-get update \
	&& apt-get install -y --no-install-recommends xz-utils \
	&& rm -rf /var/lib/apt/lists/* \
	&& bash /tmp/ffmpeg/install-ffmpeg-lgpl.sh /tmp/ffmpeg/ffmpeg-8.1.3-linux-x64-server.tar.xz \
	&& LGPL_SCAN_ROOTS=/opt/ffmpeg bash /tmp/ffmpeg/check-ffmpeg-lgpl.sh \
	&& ffmpeg -hide_banner -encoders | grep -Eq '^ *A\S* +aac ' \
	&& rm -rf /tmp/ffmpeg

# Blender 4.2.9 (the GPU boxes' version, install-comfy.sh) for its owner's set rooms and object
# bakes. It builds geometry and exports a .glb with no
# rendering, so this CPU Space runs it; the room's wall photo fixes go to the owner's Studio Space
# on their ZeroGPU minutes (workers/ai-image-video/src/studio-edit.mjs). The box reports
# comfy_set_cuboid once /opt/blender/blender is here (capability-probe.mjs), and only then is
# handed that work. GPL-3.0, run as a separate program; source: https://download.blender.org/source/
ARG BLENDER_VERSION=4.2.9
ARG BLENDER_SHA256=dfbc127a7d28f9c2175b23bf9d6701b2855f31eedfb391f9a6e60adb24572846
RUN apt-get update \
	&& apt-get install -y --no-install-recommends curl xz-utils libgl1 libegl1 libx11-6 libxi6 \
		libxxf86vm1 libxfixes3 libxrender1 libxext6 libxkbcommon0 libsm6 \
	&& rm -rf /var/lib/apt/lists/* \
	&& curl -fsSL -o /tmp/blender.tar.xz \
		"https://download.blender.org/release/Blender${BLENDER_VERSION%.*}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" \
	&& echo "${BLENDER_SHA256}  /tmp/blender.tar.xz" | sha256sum -c - \
	&& mkdir -p /opt/blender \
	&& tar -xJf /tmp/blender.tar.xz -C /opt/blender --strip-components=1 \
	&& rm /tmp/blender.tar.xz \
	&& ln -sfn /opt/blender/blender /usr/local/bin/blender \
	&& /opt/blender/blender --version | head -1 \
	&& test -f /app/scripts/set-cuboid.py

COPY entry.sh /usr/local/bin/own-cloud-entry.sh
RUN chmod 755 /usr/local/bin/own-cloud-entry.sh

# Direct mode (AE_NODE_MODE=direct, off unless set): node-direct/main.ts bundled
# by node-direct/build.mjs into dist/ before this build (the workflow does it).
COPY dist/node-direct.mjs /app/node-direct.mjs

# Hugging Face's own JavaScript library (MIT), for the control page's saves to
# the owner's bucket through their sign-in (panel/hub-bucket.ts): buckets take
# Xet uploads only. Installed apart from /app so the base image's packages stay as they are.
RUN npm install --prefix /opt/hf-hub --no-save --no-audit --no-fund --omit=dev @huggingface/hub@2.18.1 \
	&& rm -rf /root/.npm \
	&& test -f /opt/hf-hub/node_modules/@huggingface/hub/dist/index.mjs
ENV AE_HF_HUB_PATH=/opt/hf-hub/node_modules/@huggingface/hub/dist/index.mjs

# Model files come from Hugging Face itself: the base image names the copy of whoever built it, which
# is not for machines in other people's accounts. (The address layout is the one the box asks a copy for.)
ENV HF_MIRROR_BASE=https://huggingface.co

ENV PORT=7860 \
	WORKER_GPU=0 \
	REQUIRE_GPU_HARDWARE=0 \
	WORKER_REQUIRE_NVIDIA_SMI=0 \
	WORKER_CPU_EDITOR=1 \
	WORKER_LLM_TIER=gemma270m \
	WORKER_IMAGE_FAMILY=browser-editor \
	WORKER_GLOBAL_DRAIN=1 \
	WORKER_BACKGROUND_DRAIN=1 \
	FLEET_ENABLE_COMFY=0 \
	INSTALL_COMFY_ON_BOOT=0 \
	LIVESTREAM_ENABLED=0 \
	OWN_CLOUD_HOST=hf_space \
	WORKER_FULFILL_MAX_BYTES=64000000 \
	HOME=/home/user

RUN mkdir -p /home/user && chown 1000:1000 /home/user

USER 1000
WORKDIR /app
EXPOSE 7860

CMD ["/usr/local/bin/own-cloud-entry.sh"]
