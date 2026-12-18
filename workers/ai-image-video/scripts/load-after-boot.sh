#!/bin/bash
# Weights and language packs for the Clore browser-editor image.
#
# That box stays up, so the image itself stays small enough to build. The
# controller runs this once the LLM tier is known (src/llm-tier.mjs) and
# passes WORKER_IMAGE_FAMILY and WORKER_LLM_TIER; by hand, the marker files
# and the stored tier file answer instead. A tier change re-runs it: the
# stamp records family and tier, and the fetcher skips files already present.
#
# The Salad images do not use this script: a Salad machine can be replaced
# before a download finishes, so those images carry everything.
set -euo pipefail

family="${WORKER_IMAGE_FAMILY:-}"
if [ -z "$family" ] && [ -s /opt/ec/image-family ]; then
	family="$(head -n1 /opt/ec/image-family | tr -d '[:space:]')"
fi
tag="${WORKER_IMAGE_TAG:-}"
if [ -z "$tag" ] && [ -s /opt/ec/image-tag ]; then
	tag="$(head -n1 /opt/ec/image-tag | tr -d '[:space:]')"
fi
if [ -z "$family" ]; then
	case "$tag" in
		browser-editor-vision*) family=vision ;;
		browser-editor*) family=browser-editor ;;
	esac
fi

case "$family" in
	browser-editor|vision) ;;
	*)
		echo "[payload] ${family:-no family} (${tag:-untagged}) does not load weights after boot"
		exit 0
		;;
esac

# A runtime-pack apply relaunches the controller (exit 75 in src/boot.mjs) and
# the loader it started keeps running with no parent, so the new controller's
# loader would fetch the same files beside it. Only a parentless loader is
# stopped: this script's own subshells and a run someone started by hand from a
# live shell still have a parent.
stop_tree() {
	local pid="$1" kid kids
	kids="$(pgrep -P "$pid" 2>/dev/null || true)"
	kill -TERM "$pid" 2>/dev/null || true
	for kid in $kids; do
		stop_tree "$kid"
	done
}
stop_orphan_loaders() {
	command -v pgrep >/dev/null 2>&1 || return 0
	local pid parent comm
	for pid in $(pgrep -f 'load-after-boot\.sh' 2>/dev/null || true); do
		[ "$pid" != "$$" ] || continue
		parent="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
		[ "$parent" = 1 ] || continue
		comm="$(ps -o comm= -p "$pid" 2>/dev/null || true)"
		case "$comm" in
			*bash) ;;
			*) continue ;;
		esac
		echo "[payload] stopping leftover loader $pid"
		stop_tree "$pid"
	done
}
stop_orphan_loaders

tier_file="${WORKER_LLM_TIER_FILE:-/var/lib/openreel/llm-tier.json}"
tier="${WORKER_LLM_TIER:-}"
if [ "$family" = browser-editor ]; then
	if [ -z "$tier" ] && [ -s "$tier_file" ]; then
		tier="$(sed -n 's/.*"tier":"\([a-z0-9]*\)".*/\1/p' "$tier_file" | head -n1)"
	fi
	case "$tier" in
		qwen9b|qwen4b|gemma270m) ;;
		*)
			echo "[payload] no tier yet (${tier:-empty}); loading the qwen9b set"
			tier=qwen9b
			;;
	esac
else
	tier=""
fi

root="${WORKER_IMAGE_ROOT:-/app}"
cd "$root"
stamp="${WORKER_PAYLOAD_STAMP:-/var/lib/openreel/image-payload.json}"
if [ -s "$stamp" ] \
	&& grep -q "\"family\":\"$family\"" "$stamp" \
	&& grep -q "\"tier\":\"$tier\"" "$stamp"; then
	echo "[payload] already loaded ($family ${tier:-})"
	exit 0
fi

export HF_MODELS_DIR="${HF_MODELS_DIR:-/opt/models}"
# The model mirror (<your Supabase URL>/storage/v1/object/public/models) when the
# box's env names one (the rent order and the image both pass it); else every
# file comes straight from Hugging Face / GitHub. No built-in default: a box
# built from this repo by someone else must not download from another
# operator's bucket.
export HF_MIRROR_BASE="${HF_MIRROR_BASE:-}"
export ARGOS_PACKAGES_DIR="${ARGOS_PACKAGES_DIR:-/opt/argos-translate/packages}"
export ARGOS_DEVICE_TYPE="${ARGOS_DEVICE_TYPE:-cpu}"
export ARGOS_COMPUTE_TYPE="${ARGOS_COMPUTE_TYPE:-float32}"

# Translation: the app's browser models (opus-mt, M2M100) through
# transformers.js (scripts/install-translate.sh). This script reaches boxes
# through the runtime pack before their image is rebuilt; an image from before
# the switch has no install-translate.sh and keeps installing Argos.
install_translation() {
	if [ -f scripts/install-translate.sh ]; then
		retry 5 bash scripts/install-translate.sh
	else
		retry 5 bash scripts/install-argos.sh
	fi
}

# Each step runs up to five times before the script gives up; the controller
# (src/image-payload.mjs) then retries the whole script with backoff. Every
# step skips what is already on disk, so a retry only fetches what is left.
retry() {
	local n=1 max="$1"
	shift
	until "$@"; do
		if [ "$n" -ge "$max" ]; then
			echo "[payload] giving up after $n tries: $*" >&2
			return 1
		fi
		echo "[payload] try $n failed, waiting: $*" >&2
		sleep $((n * 15))
		n=$((n + 1))
	done
}

# BAKE_QWEN9B BAKE_QWEN4B BAKE_CHATTERBOX BAKE_WHISPER_SMALL PREWARM_BROWSER_AI
load_chrome() {
	retry 5 env MODEL_BAKE=core \
		BAKE_QWEN9B="$1" \
		BAKE_QWEN4B="$2" \
		BAKE_CHATTERBOX="$3" \
		BAKE_WHISPER_SMALL="$4" \
		PREWARM_BROWSER_AI="$5" \
		node scripts/fetch-models.mjs
}

# The WebLLM library for a model: the mirror first (when there is one), then
# the mlc-ai release tree.
fetch_wasm() {
	local name="$1" dest="$2"
	if [ -s "$dest" ]; then
		return 0
	fi
	mkdir -p "$(dirname "$dest")"
	if { [ -n "$HF_MIRROR_BASE" ] \
			&& curl -fL --retry 3 --retry-delay 2 -o "${dest}.partial" "${HF_MIRROR_BASE%/}/mlc-wasm/${name}"; } \
		|| curl -fL --retry 5 --retry-delay 2 -o "${dest}.partial" \
			"https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/main/web-llm-models/v0_2_84/base/${name}"; then
		mv "${dest}.partial" "$dest"
	else
		rm -f "${dest}.partial"
		echo "[payload] could not fetch ${name}" >&2
		return 1
	fi
}

case "$family" in
	vision)
		# The Clore vision image built before the Salad vision image. Stays
		# until that image ships (docs/salad-browser-editor-vision.md).
		load_chrome 0 0 1 1 1
		retry 5 env INCLUDE_LLM=1 bash scripts/install-llm.sh
		retry 5 bash scripts/bake-vision-weights.sh
		install_translation
		;;
	browser-editor)
		case "$tier" in
			qwen9b)
				load_chrome 1 0 1 1 1
				retry 5 fetch_wasm Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm \
					"${QWEN9B_WASM:-${HF_MODELS_DIR}/mlc-wasm/Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm}"
				;;
			qwen4b)
				load_chrome 0 1 1 1 1
				retry 5 fetch_wasm Qwen3.5-4B-q4f16_1_cs1k-webgpu.wasm \
					"${QWEN4B_WASM:-${HF_MODELS_DIR}/mlc-wasm/Qwen3.5-4B-q4f16_1_cs1k-webgpu.wasm}"
				;;
			gemma270m)
				load_chrome 0 0 0 1 0
				;;
		esac
		# Translation runs on every tier.
		install_translation
		;;
esac

# The stamp means "nothing left to fetch": the same check /readyz runs. A
# fetch that reported success but left a file out does not stamp, so the
# controller's loop runs the script again instead of trusting it.
if [ "$family" = browser-editor ]; then
	missing="$(PAYLOAD_TIER="$tier" node --input-type=module -e '
		import { browserEditorMissingFiles } from "./src/browser-editor-ready.mjs";
		const m = browserEditorMissingFiles(process.env.HF_MODELS_DIR, { family: "browser-editor", tier: process.env.PAYLOAD_TIER });
		if (m.length) console.log(m.join("\n"));
	' 2>&1)" || true
	if [ -n "$missing" ]; then
		echo "[payload] not stamping; still missing:" >&2
		printf '%s\n' "$missing" >&2
		exit 1
	fi
fi

mkdir -p "$(dirname "$stamp")"
printf '{"family":"%s","tier":"%s","tag":"%s","at":"%s"}\n' \
	"$family" "$tier" "$tag" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$stamp"
echo "[payload] $family ${tier:-} ready"
