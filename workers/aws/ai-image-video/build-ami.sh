#!/bin/bash
# Build the AWS Marketplace AMI on a fresh EC2 GPU instance.
#
# Start from Canonical's Ubuntu 24.04 LTS AMI on a g6e.xlarge (or any NVIDIA
# GPU with 48 GB, such as L40S) with a 400 GB gp3 root volume. Copy this repo
# to the instance (a git checkout of the commit you are publishing), then, as
# root, from the repo root:
#
#   bash workers/aws/ai-image-video/build-ami.sh host     # NVIDIA driver, Docker, NVIDIA Container Toolkit
#   reboot
#   EC_APP_ORIGIN=https://<your Action Editor site> \
#   bash workers/aws/ai-image-video/build-ami.sh build    # the app image, the panel, every model (1-2 h)
#   bash workers/aws/ai-image-video/build-ami.sh verify   # GPU check, panel answers on https://localhost
#   bash workers/aws/ai-image-video/build-ami.sh seal     # keys, logs, history and the repo copy go
#
# `host` and `build` need no GPU: with ALLOW_NO_GPU=1, `build` runs on a CPU
# instance (the images, ComfyUI and every model; nothing there uses the card).
# Save that disk as an image, launch the GPU instance from it, then `verify`
# (which needs the GPU) and `seal`.
#
# Then stop the instance and create the image from the EC2 console.
#
# Nothing here signs in anywhere. The worker image is built with
# OPEN_MODELS_ONLY=1 (no research-only pose models); workers/aws/ai-image-video/prefetch-models.mjs fetches the models and refuses any file on
# third-party/restricted-models.json.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
DRIVER="${NVIDIA_DRIVER:-570-server}"
BASE_TAG="ec-ai-image-video:aws"
PANEL_TAG="ec-panel:aws"
READY_TAG="ec-panel:ready"
# The model weights stay on the instance's disk, mounted into the container
# (workers/aws/ai-image-video/prefetch-models.mjs links ComfyUI's models and the Hugging Face cache
# here); the image holds the code. See ec-panel.service.
MODEL_STORE="/var/lib/ec-models"
STORE_MOUNT="/mnt/ec-models"

need_root() {
	if [ "$(id -u)" != "0" ]; then
		echo "Run as root." >&2
		exit 1
	fi
}

host() {
	export DEBIAN_FRONTEND=noninteractive
	apt-get update -qq
	# Every security update first: AWS Marketplace scans the AMI for known vulnerabilities.
	apt-get -y -o Dpkg::Options::=--force-confold full-upgrade
	apt-get install -y --no-install-recommends \
		ca-certificates curl gnupg docker.io \
		"nvidia-driver-${DRIVER}" "nvidia-utils-${DRIVER}"
	install -d -m 0755 /usr/share/keyrings
	curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
		| gpg --dearmor --yes -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
	curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
		| sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
		> /etc/apt/sources.list.d/nvidia-container-toolkit.list
	apt-get update -qq
	apt-get install -y --no-install-recommends nvidia-container-toolkit
	nvidia-ctk runtime configure --runtime=docker
	systemctl enable docker
	systemctl restart docker
	echo "Host ready. Reboot, then run: bash workers/aws/ai-image-video/build-ami.sh build"
}

build() {
	# The prefetch uses no GPU; ALLOW_NO_GPU=1 builds on a CPU instance (see the top).
	local gpus=(--gpus all)
	if [ "${ALLOW_NO_GPU:-0}" = "1" ]; then
		gpus=()
		echo "ALLOW_NO_GPU=1: building without a GPU; run verify on a GPU instance."
	else
		nvidia-smi >/dev/null || { echo "No GPU driver yet: run 'host' and reboot first (or ALLOW_NO_GPU=1 on a CPU instance)." >&2; exit 1; }
	fi
	cd "$REPO"
	# A prefetch that failed part-way leaves its container: resume it with the
	# repo's current scripts instead of rebuilding and downloading ~100 GB again.
	if docker container inspect ec-prefetch >/dev/null 2>&1; then
		echo "Resuming the stopped ec-prefetch container with the current scripts."
		tar -C workers/ai-image-video/scripts -cf - . | docker cp - ec-prefetch:/app/scripts/
		tar -C workers/ai-image-video/src -cf - . | docker cp - ec-prefetch:/app/src/
		docker cp workers/aws/ai-image-video/. ec-prefetch:/opt/ec-panel/workers/aws/ai-image-video/
		docker start -a ec-prefetch
		finish_build
		return
	fi
	# The app's ai-image-video image, as build-ai-image-video.yml builds it, except:
	# OPEN_MODELS_ONLY=1, and no Blender rig (the panel does not rig).
	docker build \
		--build-arg INCLUDE_COMFY=1 \
		--build-arg INSTALL_COMFY_RIG=0 \
		--build-arg INCLUDE_STREAM=0 \
		--build-arg INCLUDE_LLM=0 \
		--build-arg MODEL_BAKE=none \
		--build-arg PREWARM_BROWSER_AI=0 \
		--build-arg OPEN_MODELS_ONLY=1 \
		--build-arg WORKER_IMAGE_TAG="aws-$(git rev-parse --short HEAD 2>/dev/null || echo local)" \
		-f workers/ai-image-video/Dockerfile -t "$BASE_TAG" workers/ai-image-video
	# The Action Editor site the panel links an API key to and signs in with
	# (EC_APP_ORIGIN, e.g. https://www.actioneditor.com). Set it in the
	# environment: the panel has no built-in site.
	if [ -z "${EC_APP_ORIGIN:-}" ]; then
		echo "Set EC_APP_ORIGIN to your Action Editor site (https://...) and run build again." >&2
		exit 1
	fi
	docker build -f workers/aws/ai-image-video/panel.Dockerfile --build-arg BASE="$BASE_TAG" \
		--build-arg EC_APP_ORIGIN="$EC_APP_ORIGIN" -t "$PANEL_TAG" .
	# Every model goes into the image once, here, so a buyer's instance fetches nothing.
	install -d "$MODEL_STORE"
	docker run --name ec-prefetch "${gpus[@]}" --shm-size=16g \
		-v "$MODEL_STORE:$STORE_MOUNT" -e EC_MODEL_STORE="$STORE_MOUNT" \
		"$PANEL_TAG" node /opt/ec-panel/workers/aws/ai-image-video/prefetch-models.mjs
	finish_build
}

finish_build() {
	docker commit \
		--change 'CMD ["node", "--experimental-websocket", "/opt/ec-panel/workers/gpu-panel/gpu-panel.mjs"]' \
		ec-prefetch "$READY_TAG"
	docker rm ec-prefetch
	# Only the finished image stays on the disk the AMI is cut from.
	docker image rm "$PANEL_TAG" "$BASE_TAG" >/dev/null 2>&1 || true
	docker builder prune -af >/dev/null
	install -d /opt/ec-panel
	install -m 0644 workers/aws/ai-image-video/README.md /opt/ec-panel/README.md
	install -m 0644 workers/aws/ai-image-video/ec-panel.service /etc/systemd/system/ec-panel.service
	install -m 0644 workers/aws/ai-image-video/ec-warm.service /etc/systemd/system/ec-warm.service
	install -m 0644 workers/aws/ai-image-video/ec-panel-first-password.service /etc/systemd/system/ec-panel-first-password.service
	systemctl daemon-reload
	systemctl enable ec-panel ec-warm ec-panel-first-password
	echo "Built $READY_TAG. Run: bash workers/aws/ai-image-video/build-ami.sh verify"
}

verify() {
	docker run --rm --gpus all "$READY_TAG" nvidia-smi
	# Vulkan the way ec-panel.service runs the image: Real-ESRGAN must find the GPU.
	docker run --rm --runtime=nvidia -e NVIDIA_VISIBLE_DEVICES=all -e NVIDIA_DRIVER_CAPABILITIES=all "$READY_TAG" sh -c \
		'cd /tmp && python3 -c "from PIL import Image; Image.new(\"RGB\", (32, 32), (200, 50, 50)).save(\"v.png\")" && /opt/realesrgan/realesrgan-ncnn-vulkan -i v.png -o v4.png >/dev/null 2>&1 && test -s v4.png' \
		|| { echo "Real-ESRGAN found no Vulkan GPU in the panel container." >&2; exit 1; }
	# The weights are on the host: ComfyUI's models folder must resolve through the mount.
	docker run --rm -v "$MODEL_STORE:$STORE_MOUNT" "$READY_TAG" sh -c 'test -L /app/comfy/ComfyUI/models && test -n "$(ls /app/comfy/ComfyUI/models/)"'
	docker run --rm "$READY_TAG" sh -c 'test -f /opt/ec/open-models-only && test ! -e /opt/pose && test ! -e /opt/argos-translate && test -f /opt/ec/models-manifest.json && test -f /app/comfy/ComfyUI/main.py'
	# Translation reads only the baked models (EC_TRANSLATE_OFFLINE=1): an opus-mt pair and an M2M100 pair.
	docker run --rm "$READY_TAG" node -e 'import("/app/src/translate-local.mjs").then(async (m) => { for (const t of ["es", "pt"]) console.log(t, await m.translateText({ text: "Good morning. We make a short video today.", source: "en", target: t })); })'
	systemctl restart ec-panel
	for _ in $(seq 1 60); do
		if curl -ksf -o /dev/null https://localhost/; then
			echo "Panel answers on https://localhost/."
			echo "Sign in with the password in /var/lib/ec-panel/panel-password.txt, run one job of each kind, then: bash workers/aws/ai-image-video/build-ami.sh seal"
			return 0
		fi
		sleep 5
	done
	journalctl -u ec-panel -n 80 --no-pager
	echo "The panel did not answer." >&2
	exit 1
}

# ── The "Fast Start" image: the same container, the weights downloaded on the
# first boot from our S3 bucket in the buyer's Region (workers/aws/ai-image-video/ec-models-fetch.py,
# signed links from workers/aws/model-links). Steps, on the builder that has the weights:
#   MODELS_BUCKET=ec-models-us-east-1-<acct> bash workers/aws/ai-image-video/build-ami.sh upload-models
#   MODELS_BUCKET=... MODELS_REGIONS="us-east-2 ..." bash workers/aws/ai-image-video/build-ami.sh replicate-models
#   BUILD_BUCKET=ec-ami-build-<acct> bash workers/aws/ai-image-video/build-ami.sh save-image
# then on a new instance with a 200 GB disk: host, reboot, and
#   BUILD_BUCKET=... MODELS_BUCKET=... MODELS_LINK_URL=https://... bash workers/aws/ai-image-video/build-ami.sh s3-finish
# Both need the AWS CLI and an instance role that can read and write those buckets
# (s3:GetObject, PutObject, GetObjectTagging, PutObjectTagging, ListBucket: the
# cross-Region copy of large files reads and writes object tags).
MODELS_VERSION="${MODELS_VERSION:-v1}"

need_aws() {
	command -v aws >/dev/null || snap install aws-cli --classic
}

update_panel() {
	# The panel's own files from this checkout into the ready image (both images use it).
	local c
	c="$(docker create "$READY_TAG")"
	for f in "$REPO"/workers/gpu-panel/*.mjs "$REPO"/workers/gpu-panel/*.html "$REPO"/workers/gpu-panel/*.json; do
		docker cp "$f" "$c:/opt/ec-panel/workers/gpu-panel/$(basename "$f")"
	done
	# The worker module the panel imports that an older image may lack or carry
	# stale (/opt/ec-panel/workers/ai-image-video is /app).
	for f in wake-cadence.mjs; do
		docker cp "$REPO/workers/ai-image-video/src/$f" "$c:/app/src/$f"
	done
	docker commit --change 'CMD ["node", "--experimental-websocket", "/opt/ec-panel/workers/gpu-panel/gpu-panel.mjs"]' "$c" "$READY_TAG" >/dev/null
	docker rm "$c" >/dev/null
	# Fast Start: the downloader runs on the host, beside the container, and talks to
	# the panel through files (.wanted.json, .busy.json), so it changes with the panel.
	if [ -f /opt/ec-panel/ec-models-fetch.py ]; then
		install -m 0755 "$REPO/workers/aws/ai-image-video/ec-models-fetch.py" /opt/ec-panel/ec-models-fetch.py
	fi
	echo "Panel files updated in $READY_TAG."
}

upload_models() {
	need_aws
	: "${MODELS_BUCKET:?set MODELS_BUCKET}"
	local manifest="$REPO/workers/aws/ai-image-video/models-manifest.json"
	docker run --rm -v "$MODEL_STORE:/m:ro" -v "$REPO:/r:ro" "$READY_TAG" \
		node /r/workers/aws/ai-image-video/models-manifest.mjs /m "$MODELS_VERSION" > "$manifest"
	echo "Manifest: $(grep -c '"sha256"' "$manifest") files."
	aws s3 cp --recursive --no-follow-symlinks --exclude '.*' --exclude '*.part' \
		"$MODEL_STORE/" "s3://$MODELS_BUCKET/models/$MODELS_VERSION/"
	aws s3 cp "$manifest" "s3://$MODELS_BUCKET/models/$MODELS_VERSION/manifest.json"
	echo "Uploaded to s3://$MODELS_BUCKET/models/$MODELS_VERSION/"
}

replicate_models() {
	need_aws
	: "${MODELS_BUCKET:?set MODELS_BUCKET}" "${MODELS_REGIONS:?set MODELS_REGIONS}"
	local src_region="${MODELS_BUCKET_REGION:-us-east-1}" acct r
	acct="${MODELS_BUCKET##*-}"
	# Server-side copies (nothing passes through this machine), every Region at once:
	# one at a time ran ~36 MB/s, about an hour per Region.
	aws configure set default.s3.max_concurrent_requests 32
	local pids=() failed=0
	for r in $MODELS_REGIONS; do
		aws s3 sync "s3://$MODELS_BUCKET/models/$MODELS_VERSION/" "s3://ec-models-$r-$acct/models/$MODELS_VERSION/" \
			--source-region "$src_region" --region "$r" --only-show-errors &
		pids+=("$!")
	done
	for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
	[ "$failed" = 0 ] || { echo "A Region's copy failed; run replicate-models again (it skips what is there)." >&2; exit 1; }
	echo "Copied to: $MODELS_REGIONS"
}

save_image() {
	need_aws
	: "${BUILD_BUCKET:?set BUILD_BUCKET}"
	docker save "$READY_TAG" | aws s3 cp - "s3://$BUILD_BUCKET/images/ec-panel-ready.tar" --expected-size 60000000000
	echo "Saved $READY_TAG to s3://$BUILD_BUCKET/images/ec-panel-ready.tar"
}

s3_finish() {
	need_aws
	: "${BUILD_BUCKET:?set BUILD_BUCKET}" "${MODELS_BUCKET:?set MODELS_BUCKET}" "${MODELS_LINK_URL:?set MODELS_LINK_URL}"
	aws s3 cp "s3://$BUILD_BUCKET/images/ec-panel-ready.tar" - | docker load
	install -d /opt/ec-panel "$MODEL_STORE"
	aws s3 cp "s3://$MODELS_BUCKET/models/$MODELS_VERSION/manifest.json" /opt/ec-panel/models-manifest.json
	install -m 0755 "$REPO/workers/aws/ai-image-video/ec-models-fetch.py" /opt/ec-panel/ec-models-fetch.py
	printf '{"linkUrl": "%s"}\n' "$MODELS_LINK_URL" > /opt/ec-panel/models-s3.json
	install -m 0644 "$REPO/workers/aws/ai-image-video/README.md" /opt/ec-panel/README.md
	for unit in ec-panel ec-warm ec-panel-first-password ec-models; do
		install -m 0644 "$REPO/workers/aws/ai-image-video/$unit.service" "/etc/systemd/system/$unit.service"
	done
	systemctl daemon-reload
	systemctl enable ec-panel ec-warm ec-panel-first-password ec-models
	echo "Fast Start image ready to verify: the weights download on the first boot."
}

seal() {
	systemctl stop ec-panel || true
	# The builder's panel data: a buyer's instance makes its own random first
	# password, keys and TLS pair on first boot.
	rm -rf /var/lib/ec-panel
	# A buyer's instance reads its disk from the snapshot again: warm it there.
	rm -f /var/lib/ec-warm.done
	# The Fast Start image carries no weights: a buyer's instance downloads them.
	if [ -f /opt/ec-panel/models-s3.json ]; then
		systemctl stop ec-models || true
		find "$MODEL_STORE" -mindepth 1 -delete
		snap remove aws-cli >/dev/null 2>&1 || true
	fi
	bash "$REPO/workers/aws/ai-image-video/seal-instance.sh"
	# The repo copy last; this script is inside it.
	if [ "${KEEP_REPO:-0}" != "1" ]; then
		cd /
		rm -rf "$REPO"
	fi
	echo "Sealed. Stop the instance and create the image."
}

need_root
case "${1:-}" in
	host) host ;;
	build) build ;;
	verify) verify ;;
	seal) seal ;;
	update-panel) update_panel ;;
	upload-models) upload_models ;;
	replicate-models) replicate_models ;;
	save-image) save_image ;;
	s3-finish) s3_finish ;;
	*)
		echo "Usage: bash workers/aws/ai-image-video/build-ami.sh host|build|verify|seal|update-panel|upload-models|replicate-models|save-image|s3-finish" >&2
		exit 2
		;;
esac
