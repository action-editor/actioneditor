#!/bin/bash
# Clore runs this on every container start, including the first, at the same
# time as the one-shot create command. That command's text can mention this
# worker. Only a real node process counts as already running.
cd /app

node_is_worker() {
	local pid comm args
	for pid in /proc/[0-9]*; do
		comm=$(cat "$pid/comm" 2>/dev/null) || continue
		[ "$comm" = node ] || continue
		args=$(tr '\0' ' ' < "$pid/cmdline" 2>/dev/null) || continue
		case "$args" in
			*"src/boot.mjs"*) return 0 ;;
		esac
	done
	return 1
}

if node_is_worker; then
	exit 0
fi

# Clore mounts CUDA only, so no image has host GL or Vulkan until this runs.
# The 3090 image (WORKER_NO_CHROME) needs it too: realesrgan-ncnn-vulkan dies
# with "vkCreateInstance failed -9" without libGLX_nvidia and the EGL vendor.
if [ -f /app/scripts/stage-nvidia-gl.sh ]; then
	bash /app/scripts/stage-nvidia-gl.sh || true
fi

exec node src/boot.mjs
