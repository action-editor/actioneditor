#!/bin/bash
# Userspace NVIDIA GL/Vulkan for every Clore image: Chrome on the Playwright
# images, Real-ESRGAN (ncnn-vulkan) on the 3090 image. Never install a
# kernel module. The driver build has to match the rented host, so this runs
# at container start, not during the image build.
#
# Clore mounts CUDA only. nvidia-smi works, /dev/dri is absent, and libglvnd
# only has Mesa, so Chrome and llama.cpp stay on llvmpipe. Copy the matching
# userspace, register the NVIDIA EGL vendor, and create the DRM nodes the
# host already published in sysfs.
DEST=/usr/lib/x86_64-linux-gnu
HOST=/opt/nvidia-gl/host
mkdir -p "$DEST" "$HOST"

have_glx() {
	[ -e "$DEST/libGLX_nvidia.so.0" ] || [ -e "$HOST/libGLX_nvidia.so.0" ]
}

stage_host() {
	if [ -e "$HOST/libGLX_nvidia.so.0" ]; then
		printf '%s\n' '{"file_format_version":"1.0.1","ICD":{"library_path":"/opt/nvidia-gl/host/libGLX_nvidia.so.0","api_version":"1.3.277"}}' > "$HOST/nvidia_icd.json"
		return 0
	fi
	local f
	for f in "$DEST"/*nvidia* "$DEST"/libGLX_nvidia.so* "$DEST"/libGLdispatch.so* "$DEST"/libEGL_nvidia.so*; do
		[ -e "$f" ] || continue
		cp -a "$f" "$HOST/" || true
	done
	if [ -e "$HOST/libGLX_nvidia.so.0" ]; then
		printf '%s\n' '{"file_format_version":"1.0.1","ICD":{"library_path":"/opt/nvidia-gl/host/libGLX_nvidia.so.0","api_version":"1.3.277"}}' > "$HOST/nvidia_icd.json"
	fi
}

link_soname() {
	local dir="$1" prefix="$2" ver
	ver=$(find "$dir" -maxdepth 1 -name "${prefix}.so.*" ! -name "${prefix}.so.0" -printf '%f\n' 2>/dev/null | head -1)
	[ -n "$ver" ] || return 0
	ln -sfn "$ver" "$dir/${prefix}.so.0"
}

# libglvnd loads every EGL vendor. Mesa alone makes the NVIDIA ICD init fail.
register_vendors() {
	link_soname "$DEST" libGLX_nvidia
	link_soname "$DEST" libEGL_nvidia
	# Leave Ubuntu's libglvnd libGLdispatch in place. The .run copy does not
	# export _glapi_tls_Current, and replacing it makes ffmpeg's libGL.so.1 fail.
	if [ -e "$DEST/libnvidia-tls.so."* ]; then
		mkdir -p "$DEST/tls"
		cp -a "$DEST"/libnvidia-tls.so.* "$DEST/tls/" 2>/dev/null || true
	fi
	if [ ! -e "$DEST/libEGL_nvidia.so.0" ] || [ ! -e "$DEST/libGLX_nvidia.so.0" ]; then
		return 0
	fi
	mkdir -p /usr/share/glvnd/egl_vendor.d /usr/share/glvnd/glx_vendor.d /usr/share/vulkan/icd.d
	printf '%s\n' '{"file_format_version":"1.0.0","ICD":{"library_path":"libEGL_nvidia.so.0"}}' > /usr/share/glvnd/egl_vendor.d/10_nvidia.json
	printf '%s\n' '{"file_format_version":"1.0.0","ICD":{"library_path":"libGLX_nvidia.so.0"}}' > /usr/share/glvnd/glx_vendor.d/10_nvidia.json
	printf '%s\n' '{"file_format_version":"1.0.1","ICD":{"library_path":"libGLX_nvidia.so.0","api_version":"1.3.277"}}' > /usr/share/vulkan/icd.d/nvidia_icd.json
	if [ -f /usr/share/glvnd/egl_vendor.d/50_mesa.json ]; then
		mv /usr/share/glvnd/egl_vendor.d/50_mesa.json /usr/share/glvnd/egl_vendor.d/50_mesa.json.bak
	fi
}

# The host loaded nvidia-drm but did not mount the nodes. sysfs still lists them.
ensure_drm_nodes() {
	local dev name spec major minor
	if [ -d /sys/class/drm ]; then
		mkdir -p /dev/dri
		for dev in /sys/class/drm/card* /sys/class/drm/renderD*; do
			[ -e "$dev/dev" ] || continue
			name=$(basename "$dev")
			spec=$(cat "$dev/dev")
			major=${spec%%:*}
			minor=${spec##*:}
			if [ ! -e "/dev/dri/$name" ]; then
				mknod -m 666 "/dev/dri/$name" c "$major" "$minor" || true
			fi
		done
	fi
	if [ ! -e /dev/nvidia-modeset ] && [ -r /proc/devices ]; then
		major=$(awk '$1=="Character"{c=1;next} $1=="Block"{c=0} c && $2=="nvidia-modeset"{print $1; exit}' /proc/devices)
		if [ -n "$major" ]; then
			mknod -m 666 /dev/nvidia-modeset c "$major" 254 || true
		fi
	fi
}

finish_vulkan() {
	stage_host
	register_vendors
	ensure_drm_nodes
	ldconfig >/dev/null 2>&1 || true
}

if ! command -v nvidia-smi >/dev/null 2>&1; then
	exit 0
fi
VER=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1 | tr -d ' ')
if [ -z "$VER" ]; then
	exit 0
fi

if have_glx; then
	finish_vulkan
	exit 0
fi

if [ ! -d /dev/dri ] || [ -z "$(find /dev/dri -mindepth 1 -print -quit 2>/dev/null)" ]; then
	echo "[nvidia-gl] /dev/dri is absent; staging userspace GL for NVIDIA driver $VER"
else
	echo "[nvidia-gl] libGLX_nvidia is missing; staging userspace GL for NVIDIA driver $VER"
fi

# The .run comes from the model mirror first when the box's env names one
# (HF_MIRROR_BASE; mirror-nvidia-driver.yml keeps the fleet's driver versions
# there), then nvidia.com. No built-in mirror: a box built from this repo by
# someone else must not download from another operator's bucket. A download
# that stops half way resumes within the retries instead of starting over.
D=/tmp/nvgl
rm -rf "$D"
mkdir -p "$D"
MIRROR="${HF_MIRROR_BASE:-}"
MIRROR="${MIRROR%/}"
RUN_NAME="NVIDIA-Linux-x86_64-${VER}.run"
fetch_run() {
	curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -C - -o "$D/d.run" "$1"
}
if { [ -n "$MIRROR" ] && fetch_run "${MIRROR}/nvidia/driver/resolve/main/${RUN_NAME}"; } \
	|| { rm -f "$D/d.run"; fetch_run "https://us.download.nvidia.com/XFree86/Linux-x86_64/${VER}/${RUN_NAME}"; }; then
	chmod +x "$D/d.run"
	"$D/d.run" --extract-only --target "$D/x" >/dev/null 2>&1 || true
	if [ -d "$D/x" ]; then
		for f in "$D/x"/*; do
			b=$(basename "$f")
			case "$b" in
				libGLX_nvidia.so.*|libnvidia-glcore.so.*|libnvidia-glvkspirv.so.*|libnvidia-rtcore.so.*|libnvidia-eglcore.so.*|libEGL_nvidia.so.*|libGLESv1_CM_nvidia.so.*|libGLESv2_nvidia.so.*|libnvidia-glsi.so.*|libnvidia-tls.so.*|libnvidia-egl-wayland.so.*|libnvidia-gpucomp.so.*)
					# Host CUDA files are bind-mounted read-only on these paths.
					if [ -e "$DEST/$b" ] && [ ! -w "$DEST/$b" ]; then
						continue
					fi
					cp -a "$f" "$DEST/" || true
					;;
			esac
		done
	fi
fi
rm -rf "$D"
finish_vulkan
exit 0
