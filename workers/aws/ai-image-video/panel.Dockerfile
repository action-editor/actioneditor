# The AWS Marketplace image: the app's ai-image-video worker image with the
# GPU panel (workers/gpu-panel/gpu-panel.mjs) as its process instead of the
# fleet controller. The panel calls the worker's own job code (still-job,
# comfy-jobs, interview-job) from /app, so a job here is the job the app runs.
#
# Built by workers/aws/ai-image-video/build-ami.sh from the repo root:
#   docker build -f workers/aws/ai-image-video/panel.Dockerfile --build-arg BASE=ec-ai-image-video:aws -t ec-panel:aws .
# BASE must be workers/ai-image-video/Dockerfile built with INCLUDE_COMFY=1
# and OPEN_MODELS_ONLY=1; the first RUN refuses anything else. ComfyUI itself
# is not in that image (a rented box installs it on first boot); the AMI
# build installs it with workers/aws/ai-image-video/prefetch-models.mjs, as the box would.

ARG BASE=ec-ai-image-video:aws
FROM ${BASE}

# Ubuntu's security updates: AWS Marketplace scans the image for known vulnerabilities.
RUN apt-get update \
	&& DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confold upgrade \
	&& rm -rf /var/lib/apt/lists/*

RUN test -f /opt/ec/open-models-only && test -f /app/scripts/install-comfy.sh \
	|| { echo "BASE must be built with INCLUDE_COMFY=1 OPEN_MODELS_ONLY=1" >&2; exit 1; }

# /opt/ec-panel keeps the repo's layout, so the panel's ../ai-image-video/src/*.mjs
# imports resolve as in the checkout: workers/ai-image-video is the worker tree (/app).
COPY workers/gpu-panel /opt/ec-panel/workers/gpu-panel
RUN rm -rf /opt/ec-panel/workers/gpu-panel/__pycache__ \
	&& ln -sfn /app /opt/ec-panel/workers/ai-image-video

# The 3D viewer the page shows a GLB with, served by the panel itself (/vendor,
# panel-host.mjs pageAssets): the AWS page loads nothing from outside the
# instance. @google/model-viewer 3.5.0 (Apache-2.0, with three.js, MIT), the
# same bundle the Lightning page takes from jsDelivr.
RUN mkdir -p /tmp/model-viewer /opt/ec-panel/workers/gpu-panel/vendor /opt/ec-panel/licenses \
	&& cd /tmp/model-viewer \
	&& npm pack --silent @google/model-viewer@3.5.0 \
	&& tar -xzf google-model-viewer-3.5.0.tgz \
	&& cp package/dist/model-viewer.min.js /opt/ec-panel/workers/gpu-panel/vendor/ \
	&& cp package/LICENSE /opt/ec-panel/licenses/model-viewer-LICENSE \
	&& cd / && rm -rf /tmp/model-viewer /root/.npm

# The licence gate and the prefetch the AMI build runs once.
COPY workers/aws/ai-image-video/prefetch-models.mjs /opt/ec-panel/workers/aws/ai-image-video/prefetch-models.mjs
COPY third-party/restricted-models.json /opt/ec-panel/third-party/restricted-models.json
COPY scripts/licenses/restricted-models.mjs /opt/ec-panel/scripts/licenses/restricted-models.mjs
COPY THIRD-PARTY-LICENSES.txt docs/third-party-licenses.md /opt/ec-panel/licenses/

# The Action Editor site the panel links an API key to and signs in with
# (build-ami.sh passes it). No default: a panel built without it says so
# instead of calling another operator's site.
ARG EC_APP_ORIGIN=""
ENV EC_APP_ORIGIN=${EC_APP_ORIGIN}

ENV EC_PANEL_HOST=aws \
	EC_PANEL_DIR=/var/lib/ec-panel \
	EC_PANEL_PORT=443 \
	EC_APP_ROOT=/app \
	EC_PYTHON=/usr/bin/python3 \
	EC_OPEN_MODELS_ONLY=1 \
	OPEN_MODELS_ONLY=1 \
	COMFY_DIR=/app/comfy/ComfyUI
# Node 20 has WebSocket only behind this flag; the panel needs it for
# ComfyUI's progress socket and for the Chrome session (chrome-session.mjs).
ENV NODE_OPTIONS=--experimental-websocket

EXPOSE 443 80
HEALTHCHECK NONE
CMD ["node", "/opt/ec-panel/workers/gpu-panel/gpu-panel.mjs"]
