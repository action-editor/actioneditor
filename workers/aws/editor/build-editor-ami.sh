#!/bin/bash
# Build the Action Editor AMI (the self-hosted editor) on a fresh EC2 instance.
#
# One image for GPU and CPU instances: llama.cpp's Vulkan build uses an NVIDIA
# card when there is one (g4dn, g6) and the processor otherwise (c7i), and the
# server picks the captions and language model sizes from what it finds
# (workers/aws/editor/hardware.ts).
#
# Start from Canonical's Ubuntu 24.04 LTS AMI on a c7i.4xlarge (or larger)
# with a 100 GB gp3 root volume. Copy this repo to the instance (a checkout of
# the commit you are publishing), then, as root, from the repo root:
#
#   bash workers/aws/editor/build-editor-ami.sh host     # Node, build tools, NVIDIA driver, Vulkan loader
#   reboot
#   bash workers/aws/editor/build-editor-ami.sh build    # the editor, its programs, models and fonts (30-60 min)
#   bash workers/aws/editor/build-editor-ami.sh verify   # the server answers; captions, FFmpeg and the model run
#   bash workers/aws/editor/build-editor-ami.sh seal     # keys, logs, history and the repo copy go
#
# Then stop the instance and create the image from the EC2 console. Launch it
# once on a g4dn to check the GPU path before submitting.
#
# Nothing here signs in anywhere, and the image holds no key, password or
# account: the first password is made on the buyer's instance at first start.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
DRIVER="${NVIDIA_DRIVER:-570-server}"
NODE_VERSION="${NODE_VERSION:-22.21.1}"
# llama.cpp's Vulkan build for Linux, the same release the desktop app pins (scripts/desktop/fetch-binaries.mjs).
LLAMA_TAG="$(grep -oE 'LLAMA_TAG = "[^"]+"' "$REPO/scripts/desktop/fetch-binaries.mjs" | cut -d'"' -f2)"
OUT=/opt/ae-editor
RES="$OUT/resources"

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
		ca-certificates curl gnupg git xz-utils unzip openssl \
		build-essential cmake pkg-config nasm python3 \
		libvulkan1 vulkan-tools mesa-vulkan-drivers \
		"nvidia-driver-${DRIVER}" "nvidia-utils-${DRIVER}"
	# Node from nodejs.org, checked against its published SHA-256 list.
	local arch=x64 tmp
	tmp="$(mktemp -d)"
	curl -fsSLo "$tmp/node.tar.xz" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz"
	curl -fsSLo "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
	(cd "$tmp" && grep " node-v${NODE_VERSION}-linux-${arch}.tar.xz\$" SHASUMS256.txt | sed 's/node-v.*/node.tar.xz/' | sha256sum -c -)
	tar -C /usr/local --strip-components=1 -xJf "$tmp/node.tar.xz"
	rm -rf "$tmp"
	corepack enable
	id ae-editor >/dev/null 2>&1 || useradd --system --home-dir /var/lib/ae-editor --shell /usr/sbin/nologin ae-editor
	echo "Host ready. Reboot, then run: bash workers/aws/editor/build-editor-ami.sh build"
}

build() {
	cd "$REPO"
	pnpm install --frozen-lockfile
	# The editor: the desktop app's bundled copy (PUBLIC_DESKTOP=1), a TanStack Start server
	# (Nitro's node-server). The host reads its shape off the files (desktop/src/server.ts).
	node scripts/desktop/build-web.mjs
	# Fonts, the voice model and both captions models, as the desktop installers carry them.
	node scripts/desktop/fetch-fonts.mjs
	node scripts/desktop/fetch-core-models.mjs --whisper
	# llama-server (replaced below), the LGPL FFmpeg, and whisper-cli built from pinned source.
	node scripts/desktop/fetch-binaries.mjs
	node scripts/desktop/build-native.mjs
	node scripts/desktop/check-binaries.mjs
	node workers/aws/editor/build.mjs

	rm -rf "$OUT"
	install -d "$RES"
	cp -a .output-desktop "$RES/server"
	cp -a desktop/resources/fonts "$RES/fonts"
	cp -a desktop/resources/models "$RES/models"
	cp -a desktop/resources/bin/linux-x64 "$RES/bin"
	# llama.cpp's Vulkan build in place of the CPU one: the card when there is one, the processor when not.
	local tmp
	tmp="$(mktemp -d)"
	local base="https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/llama-${LLAMA_TAG}-bin-ubuntu-vulkan-x64"
	install -d "$tmp/llama"
	if curl -fsSLo "$tmp/llama.tar.gz" "${base}.tar.gz"; then
		echo "llama.cpp ${LLAMA_TAG} Vulkan: $(sha256sum "$tmp/llama.tar.gz" | cut -d' ' -f1)"
		tar -C "$tmp/llama" -xzf "$tmp/llama.tar.gz"
	else
		curl -fsSLo "$tmp/llama.zip" "${base}.zip"
		echo "llama.cpp ${LLAMA_TAG} Vulkan: $(sha256sum "$tmp/llama.zip" | cut -d' ' -f1)"
		unzip -q "$tmp/llama.zip" -d "$tmp/llama"
	fi
	rm -rf "$RES/bin/llama"
	install -d "$RES/bin/llama"
	cp -a "$(dirname "$(find "$tmp/llama" -name llama-server -type f | head -1)")/." "$RES/bin/llama/"
	rm -rf "$tmp"
	# The language and picture models the editor runs on this machine.
	pnpm exec tsx workers/aws/editor/fetch-models.ts "$RES"
	install -m 0644 workers/aws/editor/dist/server.cjs "$OUT/server.cjs"
	install -m 0644 workers/aws/editor/README.md "$OUT/README.md"
	install -m 0644 THIRD-PARTY-LICENSES.txt "$OUT/THIRD-PARTY-LICENSES.txt"
	chown -R root:root "$OUT"
	install -m 0644 workers/aws/editor/ae-editor.service /etc/systemd/system/ae-editor.service
	install -m 0644 workers/aws/editor/ae-editor-first-password.service /etc/systemd/system/ae-editor-first-password.service
	install -m 0755 workers/aws/editor/ae-warm.sh "$OUT/ae-warm.sh"
	install -m 0644 workers/aws/editor/ae-warm.service /etc/systemd/system/ae-warm.service
	systemctl daemon-reload
	systemctl enable ae-editor ae-editor-first-password ae-warm
	echo "Built $OUT. Run: bash workers/aws/editor/build-editor-ami.sh verify"
}

verify() {
	test -x "$RES/bin/llama/llama-server" && test -x "$RES/bin/whisper/whisper-cli" && test -x "$RES/bin/ffmpeg/ffmpeg"
	"$RES/bin/llama/llama-server" --version
	systemctl restart ae-editor
	for _ in $(seq 1 60); do
		if curl -ksf -o /dev/null https://localhost/__ae/login; then
			echo "The editor answers on https://localhost/."
			test -s /var/lib/ae-editor/first-password.txt || { echo "No first password was made." >&2; exit 1; }
			echo "Sign in with /var/lib/ae-editor/first-password.txt, open a project, caption a clip and export it, then: bash workers/aws/editor/build-editor-ami.sh seal"
			return 0
		fi
		sleep 5
	done
	journalctl -u ae-editor -n 80 --no-pager
	echo "The editor did not answer." >&2
	exit 1
}

seal() {
	systemctl stop ae-editor || true
	# The builder's projects, password, sessions and TLS keys: a buyer's instance makes its own.
	rm -rf /var/lib/ae-editor /var/lib/private/ae-editor
	# A buyer's instance reads its disk from the snapshot again: warm it there.
	rm -f /var/lib/ae-warm.done
	bash "$REPO/aws/seal-instance.sh"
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
	*)
		echo "Usage: bash workers/aws/editor/build-editor-ami.sh host|build|verify|seal" >&2
		exit 2
		;;
esac
