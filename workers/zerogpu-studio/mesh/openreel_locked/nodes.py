"""Locked workflow nodes: TrellisProductMesh, SubjectMask, ImageToVideo, SaveVideo.

TrellisProductMesh and SubjectMask run in-process (trellis_v1.py, mesh_bake.py).
The rest invoke the installed wrapper (kijai Wan, VHS)
by NODE_CLASS_MAPPINGS name. Missing wrappers still register so Comfy starts;
execute() then raises with the names we looked for. A talking clip is Wan 2.2
S2V on Comfy's native nodes (SpeechToVideo).
"""

from __future__ import annotations

import importlib.util
import os
import sys
import urllib.request


def h264_args(cq, encoder="h264_nvenc"):
    """H.264 arguments. On our boxes h264_nvenc: our FFmpeg has no software H.264
    encoder (x264 is GPL; see workers/ai-image-video/src/h264-encode.mjs); -cq is on
    x264's -crf scale. On a person's own ComfyUI (D9) whatever their FFmpeg has
    that works there (_h264_encoder); never x264, which is GPL
    (test/worker-h264-encode.test.ts)."""
    if encoder == "h264_nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", str(cq), "-b:v", "0"]
    if encoder == "h264_videotoolbox":
        return ["-c:v", "h264_videotoolbox", "-b:v", "12M", "-allow_sw", "1"]
    if encoder == "h264_mf":
        return ["-c:v", "h264_mf", "-b:v", "12M", "-hw_encoding", "0"]
    return ["-c:v", encoder, "-b:v", "12M"]


# On a person's own ComfyUI every path and
# program comes from ComfyUI's folder_paths, an environment variable, or what
# their computer has; the box defaults stay first so the boxes do not change.
_PACK_DIR = os.path.dirname(os.path.abspath(__file__))
_H264_ORDER = ("h264_nvenc", "h264_videotoolbox", "h264_amf", "h264_qsv", "libopenh264", "h264_mf")
_FFMPEG = None
_ENCODER = None


def _ffmpeg_exe():
    """OPENREEL_FFMPEG, else ffmpeg on PATH (the boxes), else the one imageio-ffmpeg
    ships (VideoHelperSuite installs it), else plain "ffmpeg" for the error."""
    global _FFMPEG
    if _FFMPEG:
        return _FFMPEG
    import shutil

    found = (os.environ.get("OPENREEL_FFMPEG") or "").strip() or shutil.which("ffmpeg")
    if not found:
        try:
            import imageio_ffmpeg

            found = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            found = None
    _FFMPEG = found or "ffmpeg"
    return _FFMPEG


def _h264_encoder(ffmpeg):
    """OPENREEL_H264_ENCODER, else the first in _H264_ORDER this FFmpeg has that
    encodes a tiny clip here (a build can list NVENC with no NVIDIA card)."""
    global _ENCODER
    if _ENCODER:
        return _ENCODER
    import subprocess

    chosen = (os.environ.get("OPENREEL_H264_ENCODER") or "").strip()
    # Our boxes (the image's /app/comfy): NVENC as always, no probe that a busy card could fail.
    if not chosen and os.path.isdir("/app/comfy"):
        chosen = "h264_nvenc"
    if not chosen:
        try:
            listed = subprocess.run([ffmpeg, "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=30).stdout
        except Exception:
            listed = ""
        for name in _H264_ORDER:
            if (" %s " % name) not in listed:
                continue
            probe = [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=16:d=0.2"]
            probe += h264_args(23, name) + ["-pix_fmt", "yuv420p", "-f", "null", "-"]
            try:
                if subprocess.run(probe, capture_output=True, timeout=60).returncode == 0:
                    chosen = name
                    break
            except Exception:
                continue
    _ENCODER = chosen or "h264_nvenc"
    return _ENCODER


def _first_existing(*paths):
    for path in paths:
        if path and os.path.exists(path):
            return path
    return paths[0]


def _comfy_base():
    try:
        import folder_paths

        return folder_paths.base_path
    except Exception:
        return os.environ.get("COMFY_DIR", "/app/comfy/ComfyUI")

# NVENC refuses frames under 146x50 or over 4096 a side (see
# workers/ai-image-video/src/h264-encode.mjs). This scale, the same as nvencFitFilter()
# there, leaves a frame NVENC takes as it is (made even) and enlarges or shrinks
# any other just enough, keeping its shape.
_NV_UP = "max(146/iw,50/ih)"
_NV_DOWN = "min(4096/iw,4096/ih)"


def _nv_side(d):
    return "if(gt(%s,1),ceil(%s*%s/2)*2,if(lt(%s,1),trunc(%s*%s/2)*2,trunc(%s/2)*2))" % (_NV_UP, d, _NV_UP, _NV_DOWN, d, _NV_DOWN, d)


NVENC_FIT_FILTER = "scale=w='%s':h='%s'" % (_nv_side("iw"), _nv_side("ih"))


def with_nvenc_fit(chain=""):
    """A -vf chain with the NVENC fit at its end; empty is the fit alone."""
    return "%s,%s" % (chain, NVENC_FIT_FILTER) if chain else NVENC_FIT_FILTER

# Wan 2.2 14B only: I2V (still → walk) and T2V (prompt → clip). Dual high/low
# fp8 experts. Fun InP 1.3B / official T2V-1.3B are not used. TI2V 5B is the
# caller's fast choice since 2026-12-07 (`model="wan-5b"`, _run_wan_ti2v_5b, native nodes).
# Filenames must stay in workers/ai-image-video/src/stack-plan.mjs (one inventory).
WAN_REPO_22 = "Comfy-Org/Wan_2.2_ComfyUI_Repackaged"
# Wan-AI's own Apache-2.0 release. Its bf16 T5, cast to fp8 at load, gives the
# same tensors bit for bit as Kijai's umt5-xxl-enc-fp8_e4m3fn (untagged repo)
# that this path used before 2026-11-24.
WAN_REPO_T5 = "Wan-AI/Wan2.2-I2V-A14B"
WAN_REVISION = "main"
# (folder, dest_filename, repo, hf_path)
WAN_I2V14_FILES = (
	(
		"diffusion_models",
		"wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
		WAN_REPO_22,
		"split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
	),
	(
		"diffusion_models",
		"wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
		WAN_REPO_22,
		"split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
	),
)
WAN_T2V14_FILES = (
	(
		"diffusion_models",
		"wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
		WAN_REPO_22,
		"split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
	),
	(
		"diffusion_models",
		"wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
		WAN_REPO_22,
		"split_files/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
	),
)
# Both from Apache-2.0 repos. The VAE is the same 194 tensors as Kijai's
# Wan2_1_VAE_bf16 (and the file S2V loads). No CLIP vision: the Wan 2.2 A14B
# experts have no image cross-attention, so the wrapper ignored its embeds.
WAN_FILES = (
	(
		"vae",
		"wan_2.1_vae.safetensors",
		WAN_REPO_22,
		"split_files/vae/wan_2.1_vae.safetensors",
	),
	(
		"text_encoders",
		"models_t5_umt5-xxl-enc-bf16.pth",
		WAN_REPO_T5,
		"models_t5_umt5-xxl-enc-bf16.pth",
	),
)
WAN_NEG = (
	"blurry, morphing, extra limbs, distorted face, watermark, text, "
	"low quality, jitter, morphing clothes, turning away from camera, "
	"back of head, backwards cap, melting feet, extra fingers, "
	"camera orbit, profile view, standing still, frozen pose, waving, "
	"hand on face, hand covering mouth, finger on lips"
)
# Body volume is asserted positively here and deliberately absent from WAN_NEG:
# naming body terms in the negative is what pulled toward an average build in
# af2d402c. Wan has no body lock of its own, so with CFG above 1.0 on the final
# tier this phrasing is what keeps a heavy or very thin character from drifting
# toward the model's idealized prior.
# Mirrored in workers/ai-image-video/src/comfy-jobs.mjs; the two must move together.
DEFAULT_WALK_PROMPT = (
	"the same character lowers the waving hand, then walks slowly from left to "
	"right across the frame, camera locked, stays facing the camera, hat brim "
	"in front, arms swing gently and slowly at his sides, no waving, no fast "
	"hand motion, full body visible, feet plant on the floor, same clothes and face, "
	"same body size and build, same weight, same body proportions"
)
END_FRAME_PROMPT = (
	"the same character standing on the right side of the frame, still "
	"facing the camera, hat brim in front, walking pose with the waving "
	"hand lowered, full body visible, same clothes and face, white studio"
)

# The body-volume clause above only survives when nobody writes a prompt, since
# a caller-supplied motion_prompt REPLACES DEFAULT_WALK_PROMPT rather than
# extending it — and in the pipeline a prompt is always supplied. So on every
# image-conditioned path the clause is appended instead of defaulted, or a heavy
# or very thin character drifts toward the model's idealized prior within a
# single take. Not used for t2v: there is no source body to hold on to.
# Stays out of WAN_NEG on purpose (af2d402c): naming body terms in the negative
# is what pulled toward an average build.
BODY_LOCK_SUFFIX = "same body size and build, same weight, same body proportions"


def _turn_negative():
	"""Quarter-turn clips may show a side. Every other Wan job keeps WAN_NEG."""
	drop = {"camera orbit", "profile view", "turning away", "back of head"}
	kept = [part.strip() for part in WAN_NEG.split(",") if part.strip().lower() not in drop]
	return ", ".join(kept)


def _with_body_lock(prompt):
	"""Append the body-volume clause unless the prompt already asserts it."""
	text = (prompt or "").strip()
	if not text:
		return DEFAULT_WALK_PROMPT
	if "body proportions" in text.lower() or "same body size" in text.lower():
		return text
	return f"{text.rstrip(' ,.')}, {BODY_LOCK_SUFFIX}"

_MAPS_CACHE = None


def _installed_mappings():
	"""Comfy's global registry (already loaded). Sibling scan is a fallback only."""
	global _MAPS_CACHE
	if _MAPS_CACHE is not None:
		return _MAPS_CACHE
	out = {}
	try:
		import nodes as comfy_nodes

		maps = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", None)
		if isinstance(maps, dict) and maps:
			_MAPS_CACHE = dict(maps)
			return _MAPS_CACHE
	except Exception:
		pass
	here = os.path.dirname(os.path.abspath(__file__))
	custom = os.path.dirname(here)
	if custom not in sys.path:
		sys.path.insert(0, custom)
	for name in os.listdir(custom):
		if name.startswith(".") or name == "openreel_locked":
			continue
		pkg = os.path.join(custom, name)
		init = os.path.join(pkg, "__init__.py")
		if not os.path.isfile(init):
			continue
		try:
			mod_name = "openreel_sib_" + name.replace("-", "_").replace(".", "_")
			spec = importlib.util.spec_from_file_location(mod_name, init)
			if spec is None or spec.loader is None:
				continue
			mod = importlib.util.module_from_spec(spec)
			sys.modules[mod_name] = mod
			spec.loader.exec_module(mod)
			maps = getattr(mod, "NODE_CLASS_MAPPINGS", None)
			if isinstance(maps, dict):
				out.update(maps)
		except Exception:
			continue
	_MAPS_CACHE = out
	return out


def _bhw_mask(mask):
	"""Comfy MASK is [B,H,W]. Accept NCHW [B,1,H,W] / [B,H,W,1] too.

	Slicing that last axis as a channel keeps one row. The plate then
	indexes luma [1,H,W] with a mask [1,1,W] and Comfy aborts the mesh.
	"""
	if not hasattr(mask, "dim"):
		return mask
	if mask.dim() == 4 and int(mask.shape[1]) == 1 and int(mask.shape[-1]) > 1:
		return mask[:, 0]
	if mask.dim() == 4 and int(mask.shape[-1]) == 1:
		return mask[..., 0]
	return mask


def _invoke(cls, **kwargs):
	fn_name = getattr(cls, "FUNCTION", None)
	if not fn_name:
		fn_name = "execute" if hasattr(cls, "execute") else "run"
	fn = getattr(cls, fn_name)
	try:
		result = fn(**kwargs)
	except TypeError:
		result = fn(cls(), **kwargs)
	return _as_tuple(result)


class _FoldedSteps:
	"""Present several inner ProgressBars as one monotonic count.

	Kijai's WanVideoSampler builds a fresh ProgressBar per call, so a
	dual-expert run reports 1/10 twice and the client's bar restarts halfway
	through. Fold each inner bar into segment `n` of `passes`, and once the
	folded count is full hold it there — trailing bars (VAE tiling) are sized
	differently and would otherwise rewind the count.
	"""

	def __init__(self, passes=1):
		self.passes = max(1, int(passes))
		self.index = 0
		self.last = 0
		self.span = 0
		self._prev = None
		self._utils = None

	def __enter__(self):
		try:
			import comfy.utils as _utils

			if _utils.PROGRESS_BAR_HOOK is None:
				return self
			self._utils = _utils
			self._prev = _utils.PROGRESS_BAR_HOOK
			_utils.set_progress_bar_global_hook(self._hook)
		except Exception:
			self._prev = None
		return self

	def _hook(self, value, total, preview_image, prompt_id=None, node_id=None):
		folded_value, folded_total = value, total
		try:
			v, t = int(value), int(total)
			if self.span == 0 and t > 0:
				self.span = t
			total_steps = self.span * self.passes
			if t == self.span and self.span > 0:
				if v < self.last and self.index + 1 < self.passes:
					self.index += 1
				self.last = v
				folded_value = min(self.index * self.span + v, total_steps)
				folded_total = total_steps
			elif self.span > 0:
				folded_value, folded_total = total_steps, total_steps
		except Exception:
			pass
		return self._prev(
			folded_value, folded_total, preview_image, prompt_id=prompt_id, node_id=node_id
		)

	def __exit__(self, *_exc):
		if self._prev is not None and self._utils is not None:
			try:
				self._utils.set_progress_bar_global_hook(self._prev)
			except Exception:
				pass
		return False


def _as_tuple(result):
	if isinstance(result, tuple):
		return result
	args = getattr(result, "args", None)
	if isinstance(args, tuple):
		return args
	if isinstance(args, list):
		return tuple(args)
	return (result,)


def _output_ui(path, keys=("files", "glb", "mesh")):
	"""Comfy /view wants filename + subfolder relative to the output dir."""
	rel = str(path).replace("\\", "/")
	try:
		import folder_paths

		out_dir = folder_paths.get_output_directory().replace("\\", "/").rstrip("/")
		if out_dir and rel.startswith(out_dir + "/"):
			rel = rel[len(out_dir) + 1 :]
	except Exception:
		pass
	rel = rel.lstrip("/")
	meta = {
		"filename": os.path.basename(rel),
		"subfolder": os.path.dirname(rel),
		"type": "output",
	}
	if meta["subfolder"] in (".",):
		meta["subfolder"] = ""
	return {"ui": {k: [meta] for k in keys}}


def _first_class(maps, names):
	for n in names:
		if n in maps:
			return n, maps[n]
	return None, None


def _models_root():
	try:
		import folder_paths

		return folder_paths.models_dir
	except Exception:
		return os.path.join(os.environ.get("COMFY_DIR", "/app/comfy/ComfyUI"), "models")


def _hf_url(repo, filename):
	mirror = (os.environ.get("HF_MIRROR_BASE") or "").rstrip("/")
	if mirror:
		return f"{mirror}/{repo}/resolve/{WAN_REVISION}/{filename}"
	endpoint = (os.environ.get("HF_ENDPOINT") or "https://huggingface.co").rstrip("/")
	return f"{endpoint}/{repo}/resolve/{WAN_REVISION}/{filename}"


def _hf_urls(repo, filename):
	"""Mirror first (400 until the pack is published), then Hugging Face."""
	urls = []
	mirror = (os.environ.get("HF_MIRROR_BASE") or "").rstrip("/")
	if mirror:
		urls.append(f"{mirror}/{repo}/resolve/{WAN_REVISION}/{filename}")
	endpoint = (os.environ.get("HF_ENDPOINT") or "https://huggingface.co").rstrip("/")
	hf = f"{endpoint}/{repo}/resolve/{WAN_REVISION}/{filename}"
	if hf not in urls:
		urls.append(hf)
	return urls


def _hf_local(repo, filename):
	# The boxes' baked weights; elsewhere (no HF_MODELS_DIR, no /data/models) a path that is not there.
	root = os.environ.get("HF_MODELS_DIR") or "/data/models"
	return os.path.join(root, repo, "resolve", WAN_REVISION, filename)


def _registered(folder, filename):
	"""The file where ComfyUI already finds it: its own models folder or any
	extra model path (a desktop links our own folder that way, D8), else None."""
	try:
		import folder_paths

		return folder_paths.get_full_path(folder, filename)
	except Exception:
		return None


def _download(url, dest):
	os.makedirs(os.path.dirname(dest), exist_ok=True)
	tmp = dest + ".part"
	req = urllib.request.Request(url, headers={"User-Agent": "OpenReel-worker"})
	with urllib.request.urlopen(req, timeout=600) as src, open(tmp, "wb") as out:
		while True:
			chunk = src.read(1024 * 1024)
			if not chunk:
				break
			out.write(chunk)
	os.replace(tmp, dest)


def _place_weight(folder, filename, repo, hf_path, min_bytes=1_000_000):
	root = _models_root()
	dest = os.path.join(root, folder, filename)
	if os.path.isfile(dest) and os.path.getsize(dest) > min_bytes:
		return dest
	known = _registered(folder, filename)
	if known and os.path.isfile(known) and os.path.getsize(known) > min_bytes:
		return known
	os.makedirs(os.path.dirname(dest), exist_ok=True)
	baked = _hf_local(repo, hf_path)
	if os.path.isfile(baked) and os.path.getsize(baked) > min_bytes:
		try:
			os.link(baked, dest)
		except OSError:
			import shutil

			shutil.copy2(baked, dest)
		return dest
	last = None
	for url in _hf_urls(repo, hf_path):
		try:
			_download(url, dest)
			last = None
			break
		except Exception as e:
			last = e
	if last is not None:
		raise last
	return dest


def _ensure_wan_weights():
	"""Place I2V 14B (if already on disk or reachable) plus VAE + T5.

	T2V 14B is pulled separately (aria2c) so this does not race a live download.
	"""
	for spec in WAN_I2V14_FILES:
		dest = os.path.join(_models_root(), spec[0], spec[1])
		if os.path.isfile(dest + ".aria2"):
			continue
		try:
			_place_weight(*spec, min_bytes=10_000_000_000)
		except Exception as e:
			print(f"[openreel] 14B I2V weight skipped ({spec[1]}): {e}", flush=True)
	for spec in WAN_FILES:
		_place_weight(*spec)
	return _models_root()


def _pick_file(kind, needles):
	import folder_paths

	names = list(folder_paths.get_filename_list(kind) or [])
	if not names:
		return None
	norm = lambda s: str(s).lower().replace("-", "_").replace(".", "_")
	want = [norm(n) for n in needles]
	def _ok(name):
		if str(name).endswith(".part"):
			return False
		try:
			import folder_paths as _fp

			full = _fp.get_full_path(kind, name)
			if full and os.path.isfile(full) and os.path.getsize(full) < 1_000_000:
				return False
		except Exception:
			pass
		return True

	for name in names:
		if not _ok(name):
			continue
		n = norm(name)
		if all(w in n for w in want):
			return name
	for name in names:
		if not _ok(name):
			continue
		n = norm(name)
		if any(w in n for w in want):
			return name
	return None


def _wan_size(image, multiple=16, max_side=832, allow_upscale=False):
	# IMAGE is BHWC in Comfy. Wan 2.2 5B VAE is 16x; snap to 32 for latents.
	h = int(image.shape[-3])
	w = int(image.shape[-2])
	step = max(16, int(multiple))
	long_side = max(h, w, 1)
	scale = max_side / long_side
	if not allow_upscale:
		scale = min(1.0, scale)
	nh = max(step, int(h * scale) // step * step)
	nw = max(step, int(w * scale) // step * step)
	return nw, nh


SCENE_MAX_LONG = 832
SCENE_MAX_SHORT = 480
SCENE_PRESETS = {
	"16:9": (832, 480),
	"9:16": (480, 832),
	"1:1": (480, 480),
}


def _snap16(n):
	return max(16, int(n) // 16 * 16)


def _clamp_scene_wh(width, height):
	w = max(1.0, float(width))
	h = max(1.0, float(height))
	long, short = max(w, h), min(w, h)
	scale = min(SCENE_MAX_LONG / long, SCENE_MAX_SHORT / short, 1.0)
	return _snap16(w * scale), _snap16(h * scale)


def _norm_scene_ratio(raw):
	s = str(raw or "").strip().replace(" ", "").replace("/", ":")
	if s in ("16:9", "1.777", "widescreen"):
		return "16:9"
	if s in ("9:16", "0.5625", "vertical"):
		return "9:16"
	if s in ("1:1", "1", "square"):
		return "1:1"
	return ""


def _norm_scene_orientation(raw):
	s = str(raw or "").strip().lower()
	if s in ("portrait", "vertical"):
		return "portrait"
	if s in ("landscape", "horizontal"):
		return "landscape"
	if s == "square":
		return "square"
	return ""


def _resolve_scene_size(
	width=0,
	height=0,
	orientation="",
	ratio="",
	image=None,
	default_t2v=False,
):
	"""832×480 cap. Explicit pixels / ratio / orientation win; else still or T2V 16:9."""
	try:
		w = int(width or 0)
		h = int(height or 0)
	except (TypeError, ValueError):
		w, h = 0, 0
	if w >= 16 and h >= 16:
		return _clamp_scene_wh(w, h)
	preset = _norm_scene_ratio(ratio)
	if preset:
		return SCENE_PRESETS[preset]
	ori = _norm_scene_orientation(orientation)
	if ori == "portrait":
		return SCENE_PRESETS["9:16"]
	if ori == "square":
		return SCENE_PRESETS["1:1"]
	if ori == "landscape":
		return SCENE_PRESETS["16:9"]
	if default_t2v or image is None:
		return SCENE_PRESETS["16:9"]
	return _wan_size(image, multiple=16, max_side=832, allow_upscale=False)


def _cover_resize(image, width, height):
	"""Center-crop to the target aspect, then resize (BHWC)."""
	x = image
	if x.dim() == 3:
		x = x.unsqueeze(0)
	ih, iw = int(x.shape[1]), int(x.shape[2])
	if iw == width and ih == height:
		return x
	target = width / max(height, 1)
	src = iw / max(ih, 1)
	if src > target:
		nw = max(1, int(round(ih * target)))
		x0 = max(0, (iw - nw) // 2)
		x = x[:, :, x0 : x0 + nw, :]
	elif src < target:
		nh = max(1, int(round(iw / max(target, 1e-6))))
		y0 = max(0, (ih - nh) // 2)
		x = x[:, y0 : y0 + nh, :, :]
	return _resize_bhwc(x, width, height)


def _resize_bhwc(image, width, height):
	import torch.nn.functional as F

	x = image
	if x.dim() == 3:
		x = x.unsqueeze(0)
	if int(x.shape[1]) == height and int(x.shape[2]) == width:
		return x
	t = x.permute(0, 3, 1, 2)
	t = F.interpolate(t, size=(height, width), mode="bilinear", align_corners=False)
	return t.permute(0, 2, 3, 1)


def _wan_num_frames(duration_sec, fps):
	raw = max(1, int(round(float(duration_sec) * int(fps))))
	raw = min(raw, 81)
	return ((raw - 1) // 4) * 4 + 1


def _wan_quality_steps(quality):
	"""draft 12, standard 20, final 30 dual-expert steps.

	`fast`/`full` are the original names for draft/standard and still arrive
	from older callers, so they stay as aliases rather than a migration.
	"""
	q = str(quality or "full").strip().lower()
	if q in ("fast", "draft", "motion"):
		return 12
	if q in ("final", "best", "max"):
		return 30
	return 20


def _wan_seed(raw):
	"""Explicit seed when given, otherwise random.

	The old constant 1234567 meant regenerating a scene with unchanged inputs
	reproduced the identical clip, which reads as a broken button. Callers pass a
	seed derived from the segment so a take stays reproducible on purpose rather
	than by accident; 0/None keeps the random path for direct graph use.
	"""
	try:
		value = int(raw)
	except (TypeError, ValueError):
		value = 0
	if value > 0:
		return value % (2**32)
	import random

	return random.randrange(1, 2**32)


def _note_recipe(kind, seed, width, height, steps=None, cfg=None):
	"""Record the seed and pixels already chosen. Never an input to the sampler."""
	try:
		pointer = "/tmp/openreel-recipe-path"
		if not os.path.isfile(pointer):
			return
		with open(pointer, "r", encoding="utf-8") as handle:
			path = handle.read().strip()
		if not path.startswith("/tmp/openreel-recipe-"):
			return
		payload = {
			"kind": kind,
			"seed": int(seed),
			"width": int(width),
			"height": int(height),
		}
		if steps is not None:
			payload["steps"] = int(steps)
		if cfg is not None:
			payload["cfg"] = float(cfg)
		import json

		with open(path, "w", encoding="utf-8") as handle:
			json.dump(payload, handle)
	except Exception:
		return


def _wan_quality_cfg(quality):
	"""Guidance scale. Above 1.0 only on `final`.

	These are full fp8 dual-expert models, not distilled ones, so CFG 1.0 leaves
	the negative prompt encoded but never applied — no steering away from the
	invented background people WAN_NEG names. The catch is that CFG > 1.0 doubles
	the forward passes per step, and it sharpens adherence to the positive prompt
	generally, which can pull physique toward an average build when the prompt
	says nothing about body volume. So it is confined to the tier that opts into
	longer renders, and DEFAULT_WALK_PROMPT asserts body volume positively.
	Body terms deliberately stay out of WAN_NEG: naming them there is what pulled
	toward an average build in af2d402c.
	"""
	q = str(quality or "full").strip().lower()
	if q in ("final", "best", "max"):
		return 3.5
	return 1.0


# Wan 2.2 A14B switches experts at a fixed *sigma*, not at a step index. These
# are the boundary_ratio values from the official configs.
WAN_BOUNDARY_I2V = 0.900
WAN_BOUNDARY_T2V = 0.875


def _wan_step_split(steps, shift=8.0, boundary=WAN_BOUNDARY_I2V):
	"""Step index where the high-noise expert hands off to the low-noise one.

	This used to be steps // 2. That is only correct when sigma falls linearly,
	and it does not: the flow-matching schedule is warped by `shift`, which is
	8.0 here. At shift 8 the true boundary sits near 0.53 of the steps for T2V
	and 0.47 for I2V, so a 50/50 split ran the wrong expert for one to two
	steps at 20 and two to three at 30 — the high-noise expert kept going into
	the range where the low-noise one should be refining detail, which shows up
	as mushy texture rather than as an obvious artifact.

	sigma(s) = shift*s / (1 + (shift - 1)*s) over s = 1 -> 0, so the crossing is
	s* = boundary / (shift - (shift - 1)*boundary), and the step index is the
	first i with s_i below that.
	"""
	n = max(4, int(steps))
	sh = float(shift) if shift and float(shift) > 0 else 1.0
	b = float(boundary)
	denom = sh - (sh - 1.0) * b
	frac = 0.5 if denom <= 0 else 1.0 - (b / denom)
	mid = int(round(n * frac))
	# Both experts must get at least one step; otherwise one model is loaded,
	# offloaded, and never sampled with.
	mid = max(1, min(n - 1, mid))
	return n, mid


def _layout_end_frame(image, shift=0.28):
	"""Slide the still right and fill the left with the corner color.

	Fun InP interpolates start→end. Without a last frame the 1.3B model
	turns the character away and invents the back of the head. The user
	does not supply this — it is derived from the start still.
	"""
	import torch

	x = image
	if x.dim() == 3:
		x = x.unsqueeze(0)
	_b, _h, w, _c = x.shape
	dx = max(16, (int(w * shift) // 16) * 16)
	dx = min(dx, w - 16)
	corner = x[:, :8, :8, :].reshape(x.shape[0], -1, x.shape[-1]).mean(dim=1)
	corner = corner.view(x.shape[0], 1, 1, x.shape[-1])
	out = corner.expand_as(x).contiguous().clone()
	out[:, :, dx:, :] = x[:, :, : w - dx, :]
	return out


def _last_frame(frames):
	if frames is None:
		return None
	if getattr(frames, "dim", lambda: 0)() == 4:
		return frames[-1:]
	return frames


def _text_embeds(needed, t5_name, t5_quant, prompt, negative=None):
	return _invoke(
		needed["WanVideoTextEncodeCached"],
		model_name=t5_name,
		precision="bf16",
		positive_prompt=prompt,
		negative_prompt=negative or WAN_NEG,
		quantization=t5_quant,
		use_disk_cache=True,
		device="gpu",
	)[0]


def _sample_fun(
	needed,
	model,
	vae,
	text_embeds,
	image,
	end_image,
	clip_embeds,
	width,
	height,
	num_frames,
	steps,
	cfg,
	seed,
	fun_or_fl2v=True,
):
	enc_kwargs = {
		"width": width,
		"height": height,
		"num_frames": num_frames,
		"noise_aug_strength": 0.02,
		"start_latent_strength": 1.0,
		"end_latent_strength": 1.0,
		"force_offload": True,
		"vae": vae,
		"start_image": image,
		"fun_or_fl2v_model": bool(fun_or_fl2v),
	}
	if end_image is not None and fun_or_fl2v:
		enc_kwargs["end_image"] = end_image
	if clip_embeds is not None:
		enc_kwargs["clip_embeds"] = clip_embeds
	image_embeds = _invoke(needed["WanVideoImageToVideoEncode"], **enc_kwargs)[0]
	samples = _invoke(
		needed["WanVideoSampler"],
		model=model,
		image_embeds=image_embeds,
		steps=steps,
		cfg=cfg,
		shift=5.0,
		seed=seed,
		force_offload=True,
		scheduler="unipc",
		riflex_freq_index=0,
		text_embeds=text_embeds,
		rope_function="comfy",
	)[0]
	return _invoke(
		needed["WanVideoDecode"],
		vae=vae,
		samples=samples,
		enable_vae_tiling=False,
		tile_x=272,
		tile_y=272,
		tile_stride_x=144,
		tile_stride_y=128,
	)[0]


def _sample_ti2v(
	needed,
	model,
	vae,
	text_embeds,
	image,
	width,
	height,
	num_frames,
	steps,
	cfg,
	seed,
):
	"""Wan 2.2 TI2V 5B is 48-ch. Kijai ImageToVideoEncode concatenates y onto
	noise (48+48=96) and the patch embed rejects it. Empty embeds + extra
	latents put the start frame into the same 48-ch tensor instead."""
	resized = _resize_bhwc(image, width, height)
	encoded = _invoke(
		needed["WanVideoEncode"],
		vae=vae,
		image=resized,
		enable_vae_tiling=False,
		tile_x=272,
		tile_y=272,
		tile_stride_x=144,
		tile_stride_y=128,
		noise_aug_strength=0.05,
		latent_strength=0.75,
	)[0]
	# Official 5B I2V WIP: Encode → EmptyEmbeds.extra_latents (B,C,T,H,W so
	# sampler reads T at dim 2). Do not squeeze to 4D.
	image_embeds = _invoke(
		needed["WanVideoEmptyEmbeds"],
		width=width,
		height=height,
		num_frames=num_frames,
		extra_latents=encoded,
	)[0]
	samples = _invoke(
		needed["WanVideoSampler"],
		model=model,
		image_embeds=image_embeds,
		steps=steps,
		cfg=cfg,
		shift=8.0,
		seed=seed,
		force_offload=True,
		scheduler="flowmatch_pusa",
		riflex_freq_index=0,
		text_embeds=text_embeds,
		rope_function="comfy",
	)[0]
	return _invoke(
		needed["WanVideoDecode"],
		vae=vae,
		samples=samples,
		enable_vae_tiling=False,
		tile_x=272,
		tile_y=272,
		tile_stride_x=144,
		tile_stride_y=128,
	)[0]


# Quantization modes worth comparing on Ampere. The wrapper also exposes `_fast`
# variants, which are deliberately absent: those do the matmul in fp8 and need
# compute capability >= 8.9, so on a 3090 (sm_86) they are not selectable.
_WAN_QUANTS = (
	"disabled",
	"fp8_e4m3fn",
	"fp8_e4m3fn_scaled",
	"fp8_e5m2",
	"fp8_e5m2_scaled",
)
_WAN_QUANT_CACHE = None


def _wan_quant_override():
	"""WORKER_WAN_QUANT. Empty (the default) derives the mode from the filename."""
	global _WAN_QUANT_CACHE
	if _WAN_QUANT_CACHE is not None:
		return _WAN_QUANT_CACHE
	mode = (os.environ.get("WORKER_WAN_QUANT") or "").strip().lower()
	if mode and mode not in _WAN_QUANTS:
		print(
			f"[openreel] WORKER_WAN_QUANT={mode!r} is not a known mode, deriving from weights",
			flush=True,
		)
		mode = ""
	_WAN_QUANT_CACHE = mode
	if mode:
		print(f"[openreel] wan quantization override={mode}", flush=True)
	return _WAN_QUANT_CACHE


def _quant_for(name):
	n = str(name).lower()
	override = _wan_quant_override()
	if override:
		# The override exists to compare quantization modes against *unquantized*
		# weights, which is the only way the comparison means anything: the
		# wrapper quantizes at load, so pointing e5m2 at a file already stored as
		# e4m3fn would be a second lossy pass over already-lossy weights rather
		# than a different encoding of the same tensor. Scaled modes need the
		# per-tensor scales the fp16 files do not carry either way.
		if "fp8" in n:
			print(
				f"[openreel] WORKER_WAN_QUANT ignored for {name}: already fp8 on disk",
				flush=True,
			)
		else:
			return override
	if "fp8" in n and "scaled" in n:
		return "fp8_e4m3fn_scaled"
	if "fp8" in n:
		return "fp8_e4m3fn"
	return "disabled"


# Attention backend for the Wan wrapper. Read from the environment rather than
# hardcoded because this file is outside the runtime-pack allowlist
# (lib/fleet/worker-runtime-pack.ts): a constant would cost an image build to
# change and a second one to roll back, so the A/B could not be run per box.
#
# sdpa stays the default. sageattn is worth testing on Ampere specifically:
# the fp8 weights buy VRAM but no speed on sm_86 (no fp8 tensor cores), whereas
# SageAttention quantizes to INT8 and does run natively there. Its outputs are
# not bit-identical to sdpa — upstream reports occasional extra limbs from the
# INT8 quantization — so anatomy is worth re-checking before making it default.
_WAN_ATTENTION_IMPORTS = {
	"sageattn": "sageattention",
	"flash_attn_2": "flash_attn",
	"flash_attn_3": "flash_attn",
}
_WAN_ATTENTION_CACHE = None


def _wan_attention():
	"""WORKER_WAN_ATTENTION, falling back to sdpa when unset or unusable."""
	global _WAN_ATTENTION_CACHE
	if _WAN_ATTENTION_CACHE is not None:
		return _WAN_ATTENTION_CACHE
	mode = (os.environ.get("WORKER_WAN_ATTENTION") or "sdpa").strip().lower()
	if mode and mode != "sdpa":
		package = _WAN_ATTENTION_IMPORTS.get(mode)
		if package is None:
			print(
				f"[openreel] WORKER_WAN_ATTENTION={mode!r} is not a known mode, using sdpa",
				flush=True,
			)
			mode = "sdpa"
		elif importlib.util.find_spec(package) is None:
			# The pip install is best-effort in install-comfy.sh, so a box can be
			# opted in without the package present. Falling back here keeps that
			# a slow box rather than every Wan job failing at model load.
			print(
				f"[openreel] WORKER_WAN_ATTENTION={mode!r} but {package} is not installed, using sdpa",
				flush=True,
			)
			mode = "sdpa"
	_WAN_ATTENTION_CACHE = mode or "sdpa"
	print(f"[openreel] wan attention_mode={_WAN_ATTENTION_CACHE}", flush=True)
	return _WAN_ATTENTION_CACHE


# Schedulers WanVideoSampler accepts that are worth comparing here. dpm++_sde
# injects fresh noise at every step, which is what makes it a suspect for
# temporal flicker on video; the other two are deterministic given the seed.
_WAN_SCHEDULERS = ("dpm++_sde", "dpm++", "unipc", "flowmatch_causvid", "euler")
_WAN_SCHEDULER_CACHE = None


def _wan_scheduler():
	"""WORKER_WAN_SCHEDULER, falling back to dpm++_sde when unset or unknown."""
	global _WAN_SCHEDULER_CACHE
	if _WAN_SCHEDULER_CACHE is not None:
		return _WAN_SCHEDULER_CACHE
	name = (os.environ.get("WORKER_WAN_SCHEDULER") or "dpm++_sde").strip().lower()
	if name not in _WAN_SCHEDULERS:
		print(
			f"[openreel] WORKER_WAN_SCHEDULER={name!r} is not a known scheduler, using dpm++_sde",
			flush=True,
		)
		name = "dpm++_sde"
	_WAN_SCHEDULER_CACHE = name
	print(f"[openreel] wan scheduler={_WAN_SCHEDULER_CACHE}", flush=True)
	return _WAN_SCHEDULER_CACHE


_WAN_END_LATENT_CACHE = None


def _wan_end_latent_strength():
	"""WORKER_WAN_END_LATENT_STRENGTH, default 1.0.

	The wrapper multiplies the last conditioning latent by this before sampling,
	and its own tooltip says lower values allow more motion. It matters because
	Wan 2.2 I2V A14B was never trained on last-frame conditioning — Wan 2.1
	shipped FLF2V as a separate checkpoint — so an end frame is an out-of-
	distribution signal the model tends to read as "return to this" rather than
	"travel to this". At 1.0 the end frame is pinned harder than the start, which
	is already at 0.85.

	Env-driven so the A/B runs on a live box without re-renting one.
	"""
	global _WAN_END_LATENT_CACHE
	if _WAN_END_LATENT_CACHE is not None:
		return _WAN_END_LATENT_CACHE
	raw = (os.environ.get("WORKER_WAN_END_LATENT_STRENGTH") or "").strip()
	value = 1.0
	if raw:
		try:
			parsed = float(raw)
		except ValueError:
			parsed = None
		if parsed is None or not 0.0 <= parsed <= 2.0:
			print(
				f"[openreel] WORKER_WAN_END_LATENT_STRENGTH={raw!r} is not a number in 0..2, using 1.0",
				flush=True,
			)
		else:
			value = parsed
	_WAN_END_LATENT_CACHE = value
	print(f"[openreel] wan end_latent_strength={_WAN_END_LATENT_CACHE}", flush=True)
	return _WAN_END_LATENT_CACHE


# 4-step cfg-step-distill LoRAs, draft tier only.
#
# These collapse a 20-step render into about 4, which is the whole point of a
# preview. They are also why `standard` and `final` must never load them: the
# distillation flattens expression and degrades lip sync, and it pins CFG at
# 1.0, so the negative prompt stays inert exactly where `final` wants it live.
#
# Wan 2.2 A14B is a dual-expert model, so the LoRA comes as a HIGH/LOW pair and
# both halves must be present — loading one would leave the other expert
# sampling at full strength against a 4-step schedule.
_WAN_DRAFT_LORA_NEEDLES = {
	# I2V: lightx2v/Wan2.2-Distill-Loras (Apache-2.0), the 1022 rank-64 pair.
	# "noise" keeps Kijai's older Wan_2_2_I2V_A14B_*_lightx2v files (no license
	# tag) from matching while a box still holds them. T2V: the same release's
	# 1217 pair (no bundle shipped the old Wan22-Lightning names).
	"i2v": (
		["i2v", "high_noise", "lightx2v"],
		["i2v", "low_noise", "lightx2v"],
	),
	"t2v": (
		["t2v", "high_noise", "lightx2v"],
		["t2v", "low_noise", "lightx2v"],
	),
}
_WAN_DRAFT_LORA_STEPS = 4


def _draft_lora_enabled():
	"""WORKER_WAN_DRAFT_LORA=0 forces the ordinary 12-step draft path."""
	raw = (os.environ.get("WORKER_WAN_DRAFT_LORA") or "").strip().lower()
	return raw not in ("0", "false", "off", "no")


def _is_draft(quality):
	return str(quality or "full").strip().lower() in ("fast", "draft", "motion")


def _draft_loras(maps, kind, quality):
	"""(high, low) WANVIDLORA objects for the draft tier, or (None, None).

	Missing weights are not an error. A box that has not pulled the bundle
	renders draft on the ordinary 12-step path, which is slower but correct —
	the same degradation strategy `_wan_attention` uses for sageattention.
	"""
	if not _is_draft(quality) or not _draft_lora_enabled():
		return None, None
	select = maps.get("WanVideoLoraSelect")
	if select is None:
		return None, None
	high_needles, low_needles = _WAN_DRAFT_LORA_NEEDLES.get(kind, (None, None))
	if not high_needles:
		return None, None
	# Strict: the any-needle fallback would take Kijai's old pair, or the same
	# file for both halves.
	high_name = _pick_file_strict("loras", high_needles)
	low_name = _pick_file_strict("loras", low_needles)
	if not high_name or not low_name:
		return None, None
	try:
		# unique_id is a hidden input with no default in getlorapath; passing
		# None skips the node's PromptServer metadata preview.
		high = _invoke(select, lora=high_name, strength=1.0, unique_id=None)[0]
		low = _invoke(select, lora=low_name, strength=1.0, unique_id=None)[0]
	except Exception as e:
		print(f"[openreel] draft LoRA load failed ({e}), using full steps", flush=True)
		return None, None
	print(f"[openreel] draft LoRA {kind}: {high_name} + {low_name}", flush=True)
	return high, low


def _load_wan_diffusion(needed, name, lora=None):
	base = (
		"fp16"
		if "fp16" in str(name).lower() and "fp8" not in str(name).lower()
		else "bf16"
	)
	kwargs = {
		"model": name,
		"base_precision": base,
		"quantization": _quant_for(name),
		"load_device": "offload_device",
		"attention_mode": _wan_attention(),
	}
	# Only pass it when there is one: older wrapper builds predate the input,
	# and an explicit lora=None would still fail their signature check.
	if lora is not None:
		kwargs["lora"] = lora
	return _invoke(needed["WanVideoModelLoader"], **kwargs)[0]


def _decode_wan(needed, vae, samples):
	return _invoke(
		needed["WanVideoDecode"],
		vae=vae,
		samples=samples,
		enable_vae_tiling=False,
		tile_x=272,
		tile_y=272,
		tile_stride_x=144,
		tile_stride_y=128,
	)[0]


def _sample_i2v14(
	needed,
	high_name,
	low_name,
	vae,
	text_embeds,
	image,
	clip_embeds,
	width,
	height,
	num_frames,
	seed,
	end_image=None,
	steps=20,
	cfg=1.0,
	lora_high=None,
	lora_low=None,
):
	"""Wan 2.2 I2V A14B: dual high/low noise experts, official I2V encode (36-ch)."""
	steps, mid = _wan_step_split(steps, shift=8.0, boundary=WAN_BOUNDARY_I2V)
	enc_kwargs = {
		"width": width,
		"height": height,
		"num_frames": num_frames,
		"noise_aug_strength": 0.05,
		"start_latent_strength": 0.85,
		"end_latent_strength": _wan_end_latent_strength(),
		"force_offload": True,
		"vae": vae,
		"start_image": image,
		"fun_or_fl2v_model": False,
	}
	if end_image is not None:
		enc_kwargs["end_image"] = end_image
	if clip_embeds is not None:
		enc_kwargs["clip_embeds"] = clip_embeds
	image_embeds = _invoke(needed["WanVideoImageToVideoEncode"], **enc_kwargs)[0]
	with _FoldedSteps(passes=2):
		high_model = _load_wan_diffusion(needed, high_name, lora=lora_high)
		high = _invoke(
			needed["WanVideoSampler"],
			model=high_model,
			image_embeds=image_embeds,
			steps=steps,
			cfg=cfg,
			shift=8.0,
			seed=seed,
			force_offload=True,
			scheduler=_wan_scheduler(),
			riflex_freq_index=0,
			text_embeds=text_embeds,
			rope_function="comfy",
			start_step=0,
			end_step=mid,
		)[0]
		del high_model
		try:
			import gc

			import torch

			gc.collect()
			torch.cuda.empty_cache()
		except Exception:
			pass
		low_model = _load_wan_diffusion(needed, low_name, lora=lora_low)
		low = _invoke(
			needed["WanVideoSampler"],
			model=low_model,
			image_embeds=image_embeds,
			steps=steps,
			cfg=cfg,
			shift=8.0,
			seed=seed,
			force_offload=True,
			scheduler=_wan_scheduler(),
			riflex_freq_index=0,
			text_embeds=text_embeds,
			rope_function="comfy",
			samples=high,
			start_step=mid,
			end_step=-1,
		)[0]
	return _decode_wan(needed, vae, low)


def _pick_file_strict(kind, needles):
	"""Like _pick_file but with no any-of fallback.

	_pick_file degrades to "matches any needle", which is right when the needles
	describe one known file and wrong when they are choosing between variants of
	the same model — there it would happily return the fp16 weights for an fp8
	request.
	"""
	import folder_paths

	names = list(folder_paths.get_filename_list(kind) or [])
	norm = lambda s: str(s).lower().replace("-", "_").replace(".", "_")
	want = [norm(n) for n in needles]
	for name in names:
		if str(name).endswith(".part"):
			continue
		if all(w in norm(name) for w in want):
			return name
	return None


def _wan_weights_variant():
	"""WORKER_WAN_WEIGHTS, e.g. `fp16`. Empty keeps the shipped fp8_scaled pair.

	Only useful together with WORKER_WAN_QUANT: holding unquantized weights is
	what lets the wrapper quantize at load, which is the only way to compare
	e4m3fn against e5m2 over the same tensors on Ampere.
	"""
	return (os.environ.get("WORKER_WAN_WEIGHTS") or "").strip().lower()


def _wan_pair(needles_high, needles_low):
	import folder_paths as _fp

	def _bytes(name):
		p = _fp.get_full_path("diffusion_models", name)
		return os.path.getsize(p) if p and os.path.isfile(p) else 0

	def _sized(high, low):
		if not high or not low:
			return None, None
		if _bytes(high) > 10_000_000_000 and _bytes(low) > 10_000_000_000:
			return high, low
		return None, None

	variant = _wan_weights_variant()
	if variant:
		high, low = _sized(
			_pick_file_strict("diffusion_models", [*needles_high, variant]),
			_pick_file_strict("diffusion_models", [*needles_low, variant]),
		)
		if high and low:
			print(f"[openreel] wan weights variant={variant}", flush=True)
			return high, low
		# Both halves or neither: an fp16 high expert paired with an fp8 low one
		# would be a meaningless measurement rather than a degraded one.
		print(
			f"[openreel] WORKER_WAN_WEIGHTS={variant!r} incomplete on disk, using default weights",
			flush=True,
		)

	# Pin the default explicitly. Once fp16 weights are pulled for the dtype A/B
	# they match the bare needles too, and selecting them by accident would
	# double VRAM and silently change what every ordinary render runs on.
	high, low = _sized(
		_pick_file_strict("diffusion_models", [*needles_high, "fp8_scaled"]),
		_pick_file_strict("diffusion_models", [*needles_low, "fp8_scaled"]),
	)
	if high and low:
		return high, low
	return _sized(
		_pick_file("diffusion_models", needles_high),
		_pick_file("diffusion_models", needles_low),
	)


def _wan_support():
	"""VAE and T5 for the wrapper's Wan path, by exact name.

	A box may still hold Kijai's copies or the S2V umt5_xxl_fp8_e4m3fn_scaled
	(which also matches "umt5" and which the wrapper refuses); neither is picked.
	The T5 is bf16 on disk and cast to fp8 at load, as the old file was stored.
	"""
	import folder_paths

	vae_name = WAN_FILES[0][1]
	t5_name = WAN_FILES[1][1]
	have_vae = vae_name in (folder_paths.get_filename_list("vae") or [])
	have_t5 = t5_name in (folder_paths.get_filename_list("text_encoders") or [])
	if not have_vae or not have_t5:
		raise RuntimeError(
			f"Wan support weights missing (vae={vae_name!r}: {have_vae}, "
			f"t5={t5_name!r}: {have_t5})"
		)
	return vae_name, t5_name, "fp8_e4m3fn"


def _wan_needed(maps):
	needed = {
		"WanVideoModelLoader": None,
		"WanVideoVAELoader": None,
		"WanVideoTextEncodeCached": None,
		"WanVideoImageToVideoEncode": None,
		"WanVideoEmptyEmbeds": None,
		"WanVideoEncode": None,
		"WanVideoSampler": None,
		"WanVideoDecode": None,
	}
	for name in list(needed):
		needed[name] = maps.get(name)
	missing = [n for n, c in needed.items() if c is None]
	if missing:
		raise RuntimeError(
			"Wan needs kijai/ComfyUI-WanVideoWrapper nodes: " + ", ".join(missing)
		)
	return needed


def _run_wan_i2v(image, motion_prompt, duration_sec, fps, width=None, height=None, end_image=None, quality="full", seed=0, turntable=False):
	maps = _installed_mappings()
	needed = _wan_needed(maps)
	_ensure_wan_weights()
	high14, low14 = _wan_pair(["i2v", "high", "14"], ["i2v", "low", "14"])
	if not high14 or not low14:
		raise RuntimeError(
			"Wan 2.2 I2V 14B high/low experts missing "
			"(wan2.2_i2v_*_14B_fp8_scaled.safetensors)"
		)
	vae_name, t5_name, t5_quant = _wan_support()
	prompt = (motion_prompt or "").strip() or DEFAULT_WALK_PROMPT
	if prompt.lower() in ("slow camera push in", "still", "hold", "no motion"):
		prompt = DEFAULT_WALK_PROMPT
	prompt = _with_body_lock(prompt)
	negative = _turn_negative() if turntable else None
	if not width or not height:
		width, height = _wan_size(image, multiple=16, max_side=832, allow_upscale=False)
	num_frames = _wan_num_frames(duration_sec, fps)
	seed = _wan_seed(seed)
	vae = _invoke(needed["WanVideoVAELoader"], model_name=vae_name, precision="bf16")[0]
	walk_embeds = _text_embeds(needed, t5_name, t5_quant, prompt, negative)
	lora_high, lora_low = _draft_loras(maps, "i2v", quality)
	steps = _WAN_DRAFT_LORA_STEPS if lora_high else _wan_quality_steps(quality)
	# The distill is trained at CFG 1.0; raising it here would both slow the
	# preview and fight the LoRA. _wan_quality_cfg already returns 1.0 for
	# draft, so this only documents that the pairing is deliberate.
	cfg = 1.0 if lora_high else _wan_quality_cfg(quality)
	print(
		f"[openreel] I2V backend=wan14 {width}x{height} {num_frames}f quality={quality} "
		f"steps={steps} cfg={cfg} seed={seed} draft_lora={bool(lora_high)}",
		flush=True,
	)
	_note_recipe("i2v", seed, width, height, steps, cfg)
	return _sample_i2v14(
		needed,
		high14,
		low14,
		vae,
		walk_embeds,
		image,
		None,
		width,
		height,
		num_frames=num_frames,
		seed=seed,
		end_image=end_image,
		steps=steps,
		cfg=cfg,
		lora_high=lora_high,
		lora_low=lora_low,
	)


def _sample_t2v14(
	needed,
	high_name,
	low_name,
	vae,
	text_embeds,
	width,
	height,
	num_frames,
	seed,
	steps=20,
	cfg=1.0,
	lora_high=None,
	lora_low=None,
):
	"""Wan 2.2 T2V A14B: empty video embeds, dual high/low experts."""
	steps, mid = _wan_step_split(steps, shift=8.0, boundary=WAN_BOUNDARY_T2V)
	image_embeds = _invoke(
		needed["WanVideoEmptyEmbeds"],
		width=width,
		height=height,
		num_frames=num_frames,
	)[0]
	with _FoldedSteps(passes=2):
		high_model = _load_wan_diffusion(needed, high_name, lora=lora_high)
		high = _invoke(
			needed["WanVideoSampler"],
			model=high_model,
			image_embeds=image_embeds,
			steps=steps,
			cfg=cfg,
			shift=8.0,
			seed=seed,
			force_offload=True,
			scheduler=_wan_scheduler(),
			riflex_freq_index=0,
			text_embeds=text_embeds,
			rope_function="comfy",
			start_step=0,
			end_step=mid,
		)[0]
		del high_model
		try:
			import gc

			import torch

			gc.collect()
			torch.cuda.empty_cache()
		except Exception:
			pass
		low_model = _load_wan_diffusion(needed, low_name, lora=lora_low)
		low = _invoke(
			needed["WanVideoSampler"],
			model=low_model,
			image_embeds=image_embeds,
			steps=steps,
			cfg=cfg,
			shift=8.0,
			seed=seed,
			force_offload=True,
			scheduler=_wan_scheduler(),
			riflex_freq_index=0,
			text_embeds=text_embeds,
			rope_function="comfy",
			samples=high,
			start_step=mid,
			end_step=-1,
		)[0]
	return _decode_wan(needed, vae, low)


def _run_wan_t2v(motion_prompt, duration_sec, fps, width=832, height=480, quality="full", seed=0):
	maps = _installed_mappings()
	needed = _wan_needed(maps)
	_ensure_wan_weights()
	high14, low14 = _wan_pair(["t2v", "high", "14"], ["t2v", "low", "14"])
	if not high14 or not low14:
		raise RuntimeError(
			"Wan 2.2 T2V 14B high/low experts missing "
			"(wan2.2_t2v_*_14B_fp8_scaled.safetensors still downloading?)"
		)
	vae_name, t5_name, t5_quant = _wan_support()
	prompt = (motion_prompt or "").strip() or DEFAULT_WALK_PROMPT
	num_frames = _wan_num_frames(duration_sec, fps)
	seed = _wan_seed(seed)
	vae = _invoke(needed["WanVideoVAELoader"], model_name=vae_name, precision="bf16")[0]
	text_embeds = _text_embeds(needed, t5_name, t5_quant, prompt)
	lora_high, lora_low = _draft_loras(maps, "t2v", quality)
	steps = _WAN_DRAFT_LORA_STEPS if lora_high else _wan_quality_steps(quality)
	cfg = 1.0 if lora_high else _wan_quality_cfg(quality)
	print(
		f"[openreel] T2V backend=wan14 {width}x{height} {num_frames}f quality={quality} "
		f"steps={steps} cfg={cfg} seed={seed} draft_lora={bool(lora_high)}",
		flush=True,
	)
	_note_recipe("t2v", seed, width, height, steps, cfg)
	return _sample_t2v14(
		needed,
		high14,
		low14,
		vae,
		text_embeds,
		width,
		height,
		num_frames=num_frames,
		seed=seed,
		steps=steps,
		cfg=cfg,
		lora_high=lora_high,
		lora_low=lora_low,
	)


# ── Wan 2.2 TI2V 5B (Apache-2.0), the fast choice ──────────────────────
# One model for image to video and text to video on ComfyUI's own nodes
# (Wan22ImageToVideoLatent + one KSampler), as ComfyUI's TI2V template, the
# Studio Space (wan5b_graph) and the desktop (lib/desktop/comfy/wan-5b.ts) run
# it: uni_pc / simple, CFG 5, shift 8, 24 fps, at most 121 frames (5 s). No end
# frame and no speech: those stay on the 14B. Files: stack-plan bundle wan-ti2v-5b.
TI2V5B_UNET = "wan2.2_ti2v_5B_fp16.safetensors"
TI2V5B_VAE = "wan2.2_vae.safetensors"
TI2V5B_CLIP = "umt5_xxl_fp8_e4m3fn_scaled.safetensors"
TI2V5B_FPS = 24
TI2V5B_MAX_FRAMES = 121
TI2V5B_CFG = 5.0
TI2V5B_MULTIPLE = 32


def _want_5b(model):
	m = str(model or "").strip().lower().replace("-", "").replace("_", "").replace(" ", "")
	return m in ("wan5b", "5b", "ti2v5b", "wan22ti2v5b")


def _ti2v5b_frames(duration_sec):
	"""4n+1 frames at 24 fps (the first frame plus the seconds'), at most 121."""
	raw = max(1, int(round(float(duration_sec or 3) * TI2V5B_FPS)) + 1)
	raw = min(raw, TI2V5B_MAX_FRAMES)
	return ((raw - 1) // 4) * 4 + 1


def _snap5b(v):
	return max(TI2V5B_MULTIPLE, (int(v) // TI2V5B_MULTIPLE) * TI2V5B_MULTIPLE)


def _run_wan_ti2v_5b(image, motion_prompt, duration_sec, width, height, quality="full", seed=0):
	maps = _installed_mappings()
	names = (
		"UNETLoader", "CLIPLoader", "VAELoader", "ModelSamplingSD3", "CLIPTextEncode",
		"Wan22ImageToVideoLatent", "KSampler", "VAEDecode",
	)
	needed = {n: maps.get(n) for n in names}
	missing = [n for n, c in needed.items() if c is None]
	if missing:
		raise RuntimeError("Wan 2.2 TI2V 5B needs native Comfy nodes: " + ", ".join(missing))
	width, height = _snap5b(width), _snap5b(height)
	frames = _ti2v5b_frames(duration_sec)
	seed = _wan_seed(seed)
	steps = _wan_quality_steps(quality)
	prompt = (motion_prompt or "").strip() or DEFAULT_WALK_PROMPT
	if image is not None:
		prompt = _with_body_lock(prompt)
		image = _cover_resize(image, width, height)
	print(
		f"[openreel] {'I2V' if image is not None else 'T2V'} backend=wan5b {width}x{height} {frames}f "
		f"quality={quality} steps={steps} cfg={TI2V5B_CFG} seed={seed}",
		flush=True,
	)
	_note_recipe("i2v" if image is not None else "t2v", seed, width, height, steps, TI2V5B_CFG)
	model = _invoke(needed["UNETLoader"], unet_name=TI2V5B_UNET, weight_dtype="default")[0]
	model = _invoke(needed["ModelSamplingSD3"], model=model, shift=8.0)[0]
	clip = _invoke(needed["CLIPLoader"], clip_name=TI2V5B_CLIP, type="wan")[0]
	vae = _invoke(needed["VAELoader"], vae_name=TI2V5B_VAE)[0]
	positive = _invoke(needed["CLIPTextEncode"], clip=clip, text=prompt)[0]
	negative = _invoke(needed["CLIPTextEncode"], clip=clip, text=WAN_NEG)[0]
	latent_args = dict(vae=vae, width=width, height=height, length=frames, batch_size=1)
	if image is not None:
		latent_args["start_image"] = image
	latent = _invoke(needed["Wan22ImageToVideoLatent"], **latent_args)[0]
	samples = _invoke(
		needed["KSampler"],
		model=model,
		seed=seed,
		steps=steps,
		cfg=TI2V5B_CFG,
		sampler_name="uni_pc",
		scheduler="simple",
		positive=positive,
		negative=negative,
		latent_image=latent,
		denoise=1.0,
	)[0]
	return _invoke(needed["VAEDecode"], samples=samples, vae=vae)[0]


def _free_cuda():
	try:
		import gc

		import torch

		try:
			import comfy.model_management as mm

			mm.unload_all_models()
			mm.soft_empty_cache()
		except Exception:
			pass
		gc.collect()
		if torch.cuda.is_available():
			torch.cuda.empty_cache()
	except Exception:
		pass


def _shift_crop_for_mouth(y, crop_h, frame_h, mouth_y):
	"""Keep in sync with shiftCropForMouth in speaker-face.mjs."""
	if mouth_y is None:
		return int(y)
	margin = max(8, int(crop_h * 0.12))
	limit = int(y) + int(crop_h) - margin
	if float(mouth_y) <= limit:
		return int(y)
	overshoot = float(mouth_y) - limit
	if overshoot > int(crop_h) * 0.22:
		return int(y)
	shifted = min(int(frame_h) - int(crop_h), max(0, int(round(float(mouth_y) - int(crop_h) + margin))))
	return (shifted // 16) * 16


def _shift_crop_for_subject(y, crop_h, frame_h, subject_top):
	"""Keep in sync with shiftCropForSubject in speaker-face.mjs."""
	if subject_top is None:
		return int(y)
	pad = max(8, int(crop_h * 0.04))
	target = max(0, int(subject_top) - pad)
	if target <= int(y):
		return int(y)
	shifted = min(int(frame_h) - int(crop_h), target)
	return (shifted // 16) * 16


def _subject_top_from_image(image):
	"""First content row on a flat backdrop. None keeps the top-anchored crop.

	A full-bleed plate (outdoor garden, a face that touches the top) has
	textured or disagreeing corners, so the close crop does not move.
	"""
	try:
		import numpy as np

		frame = image
		if hasattr(frame, "detach"):
			frame = frame.detach().float().cpu().numpy()
		if getattr(frame, "ndim", 0) == 4:
			frame = frame[0]
		if frame.dtype != np.uint8:
			frame = np.clip(frame * 255.0, 0, 255).astype(np.uint8)
		if frame.shape[-1] >= 4:
			frame = frame[..., :3]
		rgb = np.ascontiguousarray(frame[..., :3])
		h, w = int(rgb.shape[0]), int(rgb.shape[1])
		if w < 32 or h < 32:
			return None
		corner = 8

		def patch(x0, y0):
			block = rgb[y0 : y0 + corner, x0 : x0 + corner]
			if block.size < 3:
				return None
			flat = np.sort(block.reshape(-1, 3), axis=0)
			med = flat[flat.shape[0] // 2].astype(np.float32)
			spread = max(float(np.max(block[..., c]) - np.min(block[..., c])) for c in range(3))
			return med, spread

		corners = (
			patch(0, 0),
			patch(w - corner, 0),
			patch(0, h - corner),
			patch(w - corner, h - corner),
		)
		if any(c is None or c[1] > 18 for c in corners):
			return None
		for i in range(4):
			for j in range(i + 1, 4):
				if float(np.max(np.abs(corners[i][0] - corners[j][0]))) > 24:
					return None
		bg = sum(c[0] for c in corners) / 4.0
		top = None
		for y in range(h):
			row = rgb[y].astype(np.float32)
			dist = np.max(np.abs(row - bg), axis=1)
			if float((dist <= 28).mean()) < 0.96:
				top = y
				break
		if top is None:
			return None
		if top < h * 0.06 or top > h * 0.72:
			return None
		return int(top)
	except Exception as e:
		print(f"[openreel] subject crop skipped: {e}", flush=True)
		return None


def _place_head_crop(frame_w, frame_h, crop_h, head):
	"""Keep in sync with placeHeadCrop in speaker-face.mjs."""
	fw = max(16, int(frame_w))
	fh = max(16, int(frame_h))
	side = max(16, min(fw, fh, int(crop_h)))
	pad = max(8, int(side * 0.04))
	hx = int(head.get("x") or 0)
	hy = int(head.get("y") or 0)
	hw = max(1, int(head.get("w") or 1))
	x = hx - (side - hw) // 2 if hw <= side else hx + (hw - side) // 2
	y = max(0, hy - pad)
	x = max(0, min(fw - side, x))
	y = max(0, min(fh - side, y))
	x = (x // 16) * 16
	y = (y // 16) * 16
	if x + side > fw:
		x = max(0, fw - side)
	if y + side > fh:
		y = max(0, fh - side)
	return {"x": int(x), "y": int(y), "w": int(side), "h": int(side)}


def _head_on_plain_backdrop(image):
	"""Head box before the shoulders widen. None keeps the top-anchored crop.

	Same corner gate as `_subject_top_from_image`: a full-bleed plate
	(outdoor garden, a room) does not move. Keep in sync with
	`headOnPlainBackdrop` in speaker-face.mjs.
	"""
	try:
		import numpy as np

		frame = image
		if hasattr(frame, "detach"):
			frame = frame.detach().float().cpu().numpy()
		if getattr(frame, "ndim", 0) == 4:
			frame = frame[0]
		if frame.dtype != np.uint8:
			frame = np.clip(frame * 255.0, 0, 255).astype(np.uint8)
		if frame.shape[-1] >= 4:
			frame = frame[..., :3]
		rgb = np.ascontiguousarray(frame[..., :3])
		h, w = int(rgb.shape[0]), int(rgb.shape[1])
		if w < 32 or h < 32:
			return None
		corner = 8

		def patch(x0, y0):
			block = rgb[y0 : y0 + corner, x0 : x0 + corner]
			if block.size < 3:
				return None
			flat = np.sort(block.reshape(-1, 3), axis=0)
			med = flat[flat.shape[0] // 2].astype(np.float32)
			spread = max(float(np.max(block[..., c]) - np.min(block[..., c])) for c in range(3))
			return med, spread

		corners = (
			patch(0, 0),
			patch(w - corner, 0),
			patch(0, h - corner),
			patch(w - corner, h - corner),
		)
		if any(c is None or c[1] > 18 for c in corners):
			return None
		for i in range(4):
			for j in range(i + 1, 4):
				if float(np.max(np.abs(corners[i][0] - corners[j][0]))) > 24:
					return None
		bg = sum(c[0] for c in corners) / 4.0
		rows = []
		content = 0
		for y in range(h):
			dist = np.max(np.abs(rgb[y].astype(np.float32) - bg), axis=1)
			xs = np.flatnonzero(dist > 28)
			n = int(xs.size)
			content += n
			if n > w * 0.02:
				left = int(xs[0])
				right = int(xs[-1])
				rows.append((y, left, right, right - left))
		if len(rows) < 8 or content > w * h * 0.72:
			return None
		subject_top = rows[0][0]
		subject_bot = rows[-1][0]
		subject_h = max(1, subject_bot - subject_top)
		crown = [r for r in rows if r[0] < subject_top + subject_h * 0.12]
		crown_span = sum(r[3] for r in crown) / float(max(1, len(crown)))
		head = []
		prev = crown_span
		for row in rows:
			if row[0] < subject_top:
				continue
			if len(head) > 4 and row[3] > prev * 1.45 and row[3] - prev > w * 0.12:
				break
			head.append(row)
			prev = prev * 0.85 + row[3] * 0.15
		if len(head) < 4:
			return None
		x0 = min(r[1] for r in head)
		x1 = max(r[2] for r in head)
		return {"x": int(x0), "y": int(head[0][0]), "w": int(x1 - x0), "h": int(head[-1][0] - head[0][0])}
	except Exception as e:
		print(f"[openreel] head crop skipped: {e}", flush=True)
		return None


def _crop_placed_head(image, keep, head):
	x = image
	if x.dim() == 3:
		x = x.unsqueeze(0)
	h = int(x.shape[1])
	w = int(x.shape[2])
	nh = max(32, int(h * float(keep)) // 16 * 16)
	nh = min(nh, h, w)
	placed = _place_head_crop(w, h, nh, head)
	y0 = int(placed["y"])
	x0 = int(placed["x"])
	side = int(placed["h"])
	y0 = max(0, min(y0, h - side))
	x0 = max(0, min(x0, w - side))
	return x[:, y0 : y0 + side, x0 : x0 + side, :].contiguous()




_YUNET_ONNX = os.environ.get("FACE_YUNET_ONNX") or _first_existing(
	"/opt/vision-index/yunet.onnx",
	os.path.join(_models_root(), "face", "yunet.onnx"),
)
_YUNET_RUN = None


def _yunet_outputs(blob):
	"""YuNet's outputs by name, through onnxruntime where Comfy's Python has it, OpenCV otherwise."""
	global _YUNET_RUN
	if _YUNET_RUN is None:
		try:
			import onnxruntime as ort

			sess = ort.InferenceSession(_YUNET_ONNX, providers=["CPUExecutionProvider"])
			names = [o.name for o in sess.get_outputs()]
			feed = sess.get_inputs()[0].name
			_YUNET_RUN = lambda b: dict(zip(names, sess.run(None, {feed: b})))
		except Exception:
			import cv2

			net = cv2.dnn.readNetFromONNX(_YUNET_ONNX)
			names = [f"{k}_{s}" for k in ("cls", "obj", "bbox", "kps") for s in (8, 16, 32)]

			def run(b):
				net.setInput(b)
				return dict(zip(names, net.forward(names)))

			_YUNET_RUN = run
	return _YUNET_RUN(blob)


def _yunet_mouth_y(bgr, thresh=0.3):
	"""Lip line of the largest face YuNet finds, in the frame's pixels; None when it finds none.
	Decoded as scripts/face-box.py decodes it: score sqrt(cls*obj), size exp(value) strides,
	the mouth corners the fourth and fifth of the five points."""
	import cv2
	import numpy as np

	h, w = bgr.shape[:2]
	scale = min(640.0 / w, 640.0 / h)
	nw, nh = max(2, min(640, int(round(w * scale)))), max(2, min(640, int(round(h * scale))))
	canvas = np.zeros((640, 640, 3), np.float32)
	canvas[:nh, :nw] = cv2.resize(bgr, (nw, nh), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR)
	out = _yunet_outputs(np.ascontiguousarray(canvas.transpose(2, 0, 1)[None]))
	raw = []
	for stride in (8, 16, 32):
		cls = np.asarray(out[f"cls_{stride}"]).reshape(-1)
		obj = np.asarray(out[f"obj_{stride}"]).reshape(-1)
		bbox = np.asarray(out[f"bbox_{stride}"]).reshape(-1, 4)
		kps = np.asarray(out[f"kps_{stride}"]).reshape(-1, 10)
		score = np.sqrt(np.clip(cls, 0, 1) * np.clip(obj, 0, 1))
		cols = 640 // stride
		for i in np.nonzero(score >= thresh)[0]:
			col, row = int(i % cols), int(i // cols)
			cx, cy = (col + float(bbox[i, 0])) * stride, (row + float(bbox[i, 1])) * stride
			bw, bh = float(np.exp(bbox[i, 2])) * stride, float(np.exp(bbox[i, 3])) * stride
			mouth = (float(kps[i, 7]) + float(kps[i, 9]) + 2 * row) / 2.0 * stride / scale
			raw.append((float(score[i]), cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, mouth))
	# The best-scored box of each face (overlapping ones dropped), then the largest face.
	raw.sort(key=lambda r: -r[0])
	kept = []
	for r in raw:
		clear = True
		for k in kept:
			iw = max(0.0, min(r[3], k[3]) - max(r[1], k[1]))
			ih = max(0.0, min(r[4], k[4]) - max(r[2], k[2]))
			union = (r[3] - r[1]) * (r[4] - r[2]) + (k[3] - k[1]) * (k[4] - k[2]) - iw * ih
			if union > 0 and iw * ih / union > 0.3:
				clear = False
				break
		if clear:
			kept.append(r)
	if not kept:
		return None
	return max(kept, key=lambda r: (r[3] - r[1]) * (r[4] - r[2]))[5]


def _mouth_y_from_image(image):
	"""Lip line in source pixels. None keeps the top-anchored crop."""
	try:
		import numpy as np

		frame = image
		if hasattr(frame, "detach"):
			frame = frame.detach().float().cpu().numpy()
		if getattr(frame, "ndim", 0) == 4:
			frame = frame[0]
		if frame.dtype != np.uint8:
			frame = np.clip(frame * 255.0, 0, 255).astype(np.uint8)
		if frame.shape[-1] >= 4:
			frame = frame[..., :3]
		bgr = np.ascontiguousarray(frame[..., ::-1])
		# YuNet (MIT). Without its file the crop stays top-anchored.
		if not os.path.isfile(_YUNET_ONNX):
			return None
		return _yunet_mouth_y(bgr)
	except Exception as e:
		print(f"[openreel] mouth crop skipped: {e}", flush=True)
		return None


def _upper_body_crop(image, keep=0.62, mouth_y=None, subject_top=None):
	x = image
	if x.dim() == 3:
		x = x.unsqueeze(0)
	h = int(x.shape[1])
	w = int(x.shape[2])
	nh = max(32, int(h * float(keep)) // 16 * 16)
	nh = min(nh, h)
	y = _shift_crop_for_subject(0, nh, h, subject_top)
	y = _shift_crop_for_mouth(y, nh, h, mouth_y)
	y = max(0, min(y, h - nh))
	# Drop empty side margins on a full-body studio still.
	margin = int(w * 0.18) // 16 * 16
	if w - 2 * margin >= 64:
		return x[:, y : y + nh, margin : w - margin, :].contiguous()
	return x[:, y : y + nh, :, :].contiguous()


def _want_t2v(backend):
	b = str(backend or "auto").strip().lower().replace("-", "").replace("_", "")
	return b in ("t2v", "want2v", "want2v14", "text")


def _free_gpu():
	try:
		import gc
		import torch

		gc.collect()
		if torch.cuda.is_available():
			torch.cuda.empty_cache()
			torch.cuda.ipc_collect()
	except Exception:
		pass
	try:
		import comfy.model_management as mm

		mm.unload_all_models()
		mm.soft_empty_cache()
	except Exception:
		pass


# ── Wan 2.2 S2V-14B (audio-driven) ──────────────────────────────────────
# One audio-conditioned pass draws the motion and the speaking mouth. Since
# 2026-12-03 it is the only lip-sync (MuseTalk removed, D14). A line longer
# than one 77-frame chunk goes on in more chunks (WanSoundImageToVideoExtend
# on the motion so far, joined with LatentConcat on time), as ComfyUI's own
# S2V template and the desktop port (lib/desktop/comfy/wan-s2v-builtin.ts) do.
# Built on the *native* Comfy nodes (AudioEncoderLoader + WanSoundImageToVideo)
# rather than Kijai's wrapper, so it is less exposed to that repo's churn. It
# shares the I2V path's VAE file; its text encoder is the scaled-fp8 Comfy-Org
# file, which the wrapper refuses, so I2V keeps Wan-AI's bf16 T5.
S2V_UNET = "wan2.2_s2v_14B_fp8_scaled.safetensors"
S2V_AUDIO_ENCODER = "wav2vec2_large_english_fp16.safetensors"
S2V_CLIP = "umt5_xxl_fp8_e4m3fn_scaled.safetensors"
S2V_VAE = "wan_2.1_vae.safetensors"
# Official S2V recipe: 77-frame chunks at 16fps, 20 steps, CFG 6, no Lightning.
S2V_CHUNK_FRAMES = 77
# Each Extend moves the audio on by 80 frames (20 latents x 4).
S2V_CHUNK_AUDIO_FRAMES = 80
S2V_MAX_CHUNKS = 4
S2V_CFG = 6.0


def _s2v_needed(maps):
	needed = {
		"UNETLoader": None,
		"CLIPLoader": None,
		"VAELoader": None,
		"CLIPTextEncode": None,
		"AudioEncoderLoader": None,
		"AudioEncoderEncode": None,
		"WanSoundImageToVideo": None,
		"KSampler": None,
		"VAEDecode": None,
		"LoadAudio": None,
	}
	for name in list(needed):
		needed[name] = maps.get(name)
	missing = [n for n, c in needed.items() if c is None]
	if missing:
		raise RuntimeError(
			"Wan S2V needs native Comfy nodes: " + ", ".join(missing)
		)
	return needed


def _s2v_num_frames(duration_sec, fps):
	"""S2V samples in 77-frame chunks; anything longer is a second pass."""
	raw = max(1, int(round(float(duration_sec) * int(fps))))
	raw = min(raw, S2V_CHUNK_FRAMES)
	return ((raw - 1) // 4) * 4 + 1


def _s2v_chunks(duration_sec, fps):
	"""Each chunk's frames: full 77s, the last cut to what is left of the line."""
	fps = int(fps)
	seconds = min(S2V_MAX_CHUNKS * S2V_CHUNK_AUDIO_FRAMES / fps, max(1.0 / fps, float(duration_sec or 0)))
	needed = max(1, int(round(seconds * fps)))
	count = min(S2V_MAX_CHUNKS, max(1, -(-needed // S2V_CHUNK_AUDIO_FRAMES)))
	chunks = []
	for i in range(count):
		left = needed - i * S2V_CHUNK_AUDIO_FRAMES
		chunks.append(S2V_CHUNK_FRAMES if i < count - 1 else _s2v_num_frames(left / fps, fps))
	return chunks


def _run_wan_s2v(
	image,
	audio,
	motion_prompt,
	duration_sec,
	fps,
	width=None,
	height=None,
	quality="standard",
	seed=0,
):
	maps = _installed_mappings()
	needed = _s2v_needed(maps)
	if audio is None:
		raise RuntimeError("Wan S2V needs speech audio; use backend=auto for silent scenes")
	if not width or not height:
		width, height = _wan_size(image, multiple=16, max_side=832, allow_upscale=False)
	chunks = _s2v_chunks(duration_sec, fps)
	num_frames = chunks[0]
	if len(chunks) > 1:
		for name in ("WanSoundImageToVideoExtend", "LatentConcat"):
			needed[name] = maps.get(name)
			if needed[name] is None:
				raise RuntimeError(f"Wan S2V past one chunk needs the native Comfy node {name}")
	seed = _wan_seed(seed)
	steps = _wan_quality_steps(quality)
	prompt = _with_body_lock((motion_prompt or "").strip() or DEFAULT_WALK_PROMPT)
	print(
		f"[openreel] S2V backend=wan22s2v {width}x{height} chunks={chunks} "
		f"quality={quality} steps={steps} cfg={S2V_CFG} seed={seed}",
		flush=True,
	)
	_note_recipe("s2v", seed, width, height, steps, S2V_CFG)
	model = _invoke(needed["UNETLoader"], unet_name=S2V_UNET, weight_dtype="default")[0]
	clip = _invoke(needed["CLIPLoader"], clip_name=S2V_CLIP, type="wan")[0]
	vae = _invoke(needed["VAELoader"], vae_name=S2V_VAE)[0]
	positive = _invoke(needed["CLIPTextEncode"], clip=clip, text=prompt)[0]
	negative = _invoke(needed["CLIPTextEncode"], clip=clip, text=WAN_NEG)[0]
	encoder = _invoke(
		needed["AudioEncoderLoader"], audio_encoder_name=S2V_AUDIO_ENCODER
	)[0]
	audio_embeds = _invoke(
		needed["AudioEncoderEncode"], audio_encoder=encoder, audio=audio
	)[0]
	cond = _invoke(
		needed["WanSoundImageToVideo"],
		positive=positive,
		negative=negative,
		vae=vae,
		width=width,
		height=height,
		length=num_frames,
		batch_size=1,
		audio_encoder_output=audio_embeds,
		ref_image=image,
	)
	def sample(c):
		return _invoke(
			needed["KSampler"],
			model=model,
			seed=seed,
			steps=steps,
			cfg=S2V_CFG,
			sampler_name="uni_pc",
			scheduler="simple",
			positive=c[0],
			negative=c[1],
			latent_image=c[2],
			denoise=1.0,
		)[0]

	latent = sample(cond)
	for length in chunks[1:]:
		more = _invoke(
			needed["WanSoundImageToVideoExtend"],
			positive=positive,
			negative=negative,
			vae=vae,
			length=length,
			video_latent=latent,
			audio_encoder_output=audio_embeds,
			ref_image=image,
		)
		latent = _invoke(needed["LatentConcat"], samples1=latent, samples2=sample(more), dim="t")[0]
	return _invoke(needed["VAEDecode"], samples=latent, vae=vae)[0]


class SpeechToVideo:
	"""Wan 2.2 S2V-14B: still + speech -> a talking clip in one pass.

	Gated behind the comfy_s2v capability: a box without the weights never
	receives a speaking scene.
	"""

	@classmethod
	def INPUT_TYPES(cls):
		return {
			"required": {
				"audio_path": ("STRING", {"default": "speech.wav"}),
			},
			"optional": {
				"image": ("IMAGE",),
				"motion_prompt": ("STRING", {"default": DEFAULT_WALK_PROMPT}),
				"duration_sec": ("FLOAT", {"default": 4.0, "min": 1.0, "max": 20.0}),
				"fps": ("INT", {"default": 16, "min": 8, "max": 30}),
				"width": ("INT", {"default": 0, "min": 0, "max": 832}),
				"height": ("INT", {"default": 0, "min": 0, "max": 832}),
				"quality": ("STRING", {"default": "standard"}),
				"seed": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFF}),
			},
		}

	RETURN_TYPES = ("IMAGE",)
	FUNCTION = "run"
	CATEGORY = "OpenReel/locked"

	def run(
		self,
		audio_path="speech.wav",
		image=None,
		motion_prompt=DEFAULT_WALK_PROMPT,
		duration_sec=4.0,
		fps=16,
		width=0,
		height=0,
		quality="standard",
		seed=0,
	):
		maps = _installed_mappings()
		needed = _s2v_needed(maps)
		audio = _invoke(needed["LoadAudio"], audio=audio_path)[0]
		tw, th = _resolve_scene_size(
			width=width,
			height=height,
			image=image,
		)
		return (
			_run_wan_s2v(
				image,
				audio,
				motion_prompt,
				duration_sec,
				fps,
				width=tw,
				height=th,
				quality=quality,
				seed=seed,
			),
		)


class ImageToVideo:
	"""Wan 2.2 14B I2V (default) or T2V when backend=t2v."""

	@classmethod
	def INPUT_TYPES(cls):
		return {
			"required": {
				"motion_prompt": ("STRING", {"default": DEFAULT_WALK_PROMPT}),
			},
			"optional": {
				"image": ("IMAGE",),
				"duration_sec": ("FLOAT", {"default": 2.0, "min": 1.0, "max": 12.0}),
				"fps": ("INT", {"default": 16, "min": 8, "max": 30}),
				"backend": ("STRING", {"default": "auto"}),
				"framing": ("STRING", {"default": "auto"}),
				"width": ("INT", {"default": 0, "min": 0, "max": 832}),
				"height": ("INT", {"default": 0, "min": 0, "max": 832}),
				"orientation": ("STRING", {"default": ""}),
				"ratio": ("STRING", {"default": ""}),
				"end_image": ("IMAGE",),
				"quality": ("STRING", {"default": "full"}),
				"seed": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFF}),
				"turntable": ("BOOLEAN", {"default": False}),
				# "wan-14b" (default) or "wan-5b" (TI2V 5B: 24 fps, 5 s, no end frame).
				"model": ("STRING", {"default": "wan-14b"}),
			},
		}

	RETURN_TYPES = ("IMAGE",)
	FUNCTION = "run"
	CATEGORY = "OpenReel/locked"

	def run(
		self,
		motion_prompt=DEFAULT_WALK_PROMPT,
		image=None,
		duration_sec=2.0,
		fps=16,
		backend="auto",
		framing="auto",
		width=0,
		height=0,
		orientation="",
		ratio="",
		end_image=None,
		quality="full",
		seed=0,
		turntable=False,
		model="wan-14b",
	):
		t2v = _want_t2v(backend)
		frame = str(framing or "auto").strip().lower()
		if (not t2v) and image is not None and frame in ("bust", "close", "closeup", "close-up"):
			keep = 0.42 if frame in ("close", "closeup", "close-up") else 0.58
			# Close on a cutout sits the square on the head. A full-bleed
			# plate (garden) has no head box, so it stays the top crop.
			head = _head_on_plain_backdrop(image) if keep <= 0.5 else None
			if head is not None:
				image = _crop_placed_head(image, keep, head)
			else:
				image = _upper_body_crop(
					image,
					keep=keep,
					mouth_y=_mouth_y_from_image(image),
					subject_top=_subject_top_from_image(image),
				)
			walkish = (motion_prompt or "").strip() in ("", DEFAULT_WALK_PROMPT)
			if walkish:
				motion_prompt = DEFAULT_IDLE_PROMPT
		tw, th = _resolve_scene_size(
			width=width,
			height=height,
			orientation=orientation,
			ratio=ratio,
			image=None if t2v else image,
			default_t2v=t2v,
		)
		if _want_5b(model):
			if end_image is not None:
				print("[openreel] wan5b has no end frame; drawing from the start frame only", flush=True)
			return (_run_wan_ti2v_5b(None if t2v else image, motion_prompt, duration_sec, tw, th, quality=quality, seed=seed),)
		if not t2v:
			image = _cover_resize(image, tw, th)
		if t2v:
			return (_run_wan_t2v(motion_prompt, duration_sec, fps, width=tw, height=th, quality=quality, seed=seed),)
		return (_run_wan_i2v(image, motion_prompt, duration_sec, fps, width=tw, height=th, end_image=end_image, quality=quality, seed=seed, turntable=bool(turntable)),)


class SaveVideo:
	@classmethod
	def INPUT_TYPES(cls):
		return {
			"required": {
				"filename_prefix": ("STRING", {"default": "openreel_i2v"}),
			},
			"optional": {
				"video": ("IMAGE",),
				"images": ("IMAGE",),
				"fps": ("INT", {"default": 16}),
				"audio_path": ("STRING", {"default": ""}),
			},
		}

	RETURN_TYPES = ()
	FUNCTION = "run"
	CATEGORY = "OpenReel/locked"
	OUTPUT_NODE = True

	def run(self, filename_prefix="openreel_i2v", video=None, images=None, fps=16, audio_path=""):
		frames = video if video is not None else images
		if frames is None:
			raise RuntimeError("SaveVideo needs video or images")
		try:
			import subprocess
			import tempfile

			import folder_paths
			import numpy as np
			from PIL import Image

			out_dir = folder_paths.get_output_directory()
			arr = frames.detach().cpu().numpy() if hasattr(frames, "detach") else np.asarray(frames)
			if arr.ndim == 3:
				arr = arr[None, ...]
			if arr.ndim != 4:
				raise RuntimeError(f"SaveVideo expected NHWC frames, got {arr.shape}")
			os.makedirs(out_dir, exist_ok=True)
			path = os.path.join(out_dir, f"{filename_prefix}_00001_.mp4")
			tmp = tempfile.mkdtemp(prefix="openreel_vid_")
			try:
				for i, frame in enumerate(arr):
					pix = (np.clip(frame, 0, 1) * 255).astype("uint8")
					if pix.shape[-1] == 4:
						pix = pix[..., :3]
					Image.fromarray(pix).save(os.path.join(tmp, f"{i:08d}.png"))
				rate = max(1, int(fps) or 16)
				ffmpeg = _ffmpeg_exe()
				encoder = _h264_encoder(ffmpeg)
				cmd = [
					ffmpeg,
					"-y",
					"-framerate",
					str(rate),
					"-i",
					os.path.join(tmp, "%08d.png"),
				]
				speech = str(audio_path or "").strip()
				if speech and os.path.isfile(speech):
					cmd.extend(["-i", speech, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "128k", "-shortest"])
				cmd.extend([
					"-vf",
					# NVENC's size limits on the boxes; elsewhere even sides, which every H.264 encoder takes.
					with_nvenc_fit() if encoder == "h264_nvenc" else "scale=trunc(iw/2)*2:trunc(ih/2)*2",
					*h264_args(16, encoder),
					"-pix_fmt",
					"yuv420p",
					"-movflags",
					"+faststart",
					path,
				])
				r = subprocess.run(cmd, capture_output=True, text=True)
				if r.returncode != 0 or not os.path.isfile(path):
					raise RuntimeError((r.stderr or r.stdout or "ffmpeg failed")[-400])
			finally:
				import shutil

				shutil.rmtree(tmp, ignore_errors=True)
			meta = {
				"filename": os.path.basename(path),
				"subfolder": "",
				"type": "output",
			}
			return {"ui": {"gifs": [meta], "videos": [meta], "files": [meta]}}
		except Exception as e:
			raise RuntimeError(f"SaveVideo failed: {e}") from e


class TrellisProductMesh:
	"""Product still → backdrop key → TRELLIS v1 mesh (vertex colours baked to a
	UV base-colour atlas) → GLB. No Mixamo. Heavy lifting is in trellis_v1.py and
	mesh_bake.py; nothing here may import a non-commercial renderer."""

	MAX_FACES = 200_000
	TEXTURE_SIZE = 2048
	# Unit-cube units. Cracks only: a missing back is capped in mesh-solidify.mjs,
	# which leaves a camera-facing opening (a mug, a bowl) alone.
	CRACK_PERIMETER = 0.02
	FLOATER_FRACTION = 0.001

	@classmethod
	def INPUT_TYPES(cls):
		return {
			"required": {"image": ("IMAGE",)},
			"optional": {
				# Kept so older callers validate; the bake colours come from the mesh.
				"texture_image": ("IMAGE",),
				"watertight": ("BOOLEAN", {"default": False}),
				"character": ("BOOLEAN", {"default": False}),
				"plate": ("STRING", {"default": ""}),
			},
		}

	RETURN_TYPES = ()
	FUNCTION = "run"
	CATEGORY = "OpenReel/locked"
	OUTPUT_NODE = True

	def run(self, image, texture_image=None, watertight=False, character=False, plate=""):
		self._plate_override = str(plate or "").strip().lower()
		self._plate_stats = None
		mesh = self._generate(image, watertight=watertight is True, character=character is True)
		return self._export(mesh)

	def _adaptive_plate(self, image, mask):
		"""Black plate when the subject is light enough to read. A dark subject
		goes on light gray, or the encoder sees an empty frame. A vivid red, blue
		or purple subject scores dark on luma (green carries 72% of it) yet reads
		well on black, and on gray it came out as a flat shell: its strongest
		channel decides for it."""
		import torch
		import torch.nn.functional as F

		img = image
		alpha = _bhw_mask(mask)
		if hasattr(alpha, "dim") and alpha.dim() == 3:
			alpha = alpha.unsqueeze(-1)
		if hasattr(alpha, "to"):
			alpha = alpha.to(img.device if hasattr(img, "device") else "cpu")
		if alpha.shape[-1] != 1:
			alpha = alpha[..., :1]
		squeezed = img.dim() == 3
		if alpha.dim() == 3:
			alpha = alpha.unsqueeze(0)
		hard = (alpha > 0.5).to(dtype=alpha.dtype)
		dilated = F.max_pool2d(hard.permute(0, 3, 1, 2), kernel_size=5, stride=1, padding=2)
		hard = dilated.permute(0, 2, 3, 1)
		rgb = img[..., :3]
		if rgb.dim() == 3:
			rgb = rgb.unsqueeze(0)
		covered = hard[..., 0] > 0.5
		luma = rgb[..., 0] * 0.2126 + rgb[..., 1] * 0.7152 + rgb[..., 2] * 0.0722
		vals = luma[covered]
		coverage = float(covered.float().mean()) if covered.numel() else 0.0
		median = 0.0 if vals.numel() == 0 else float(vals.median())
		median255 = median * 255.0 if median <= 1.0 else median
		peaks = rgb.max(dim=-1).values[covered]
		peak = 0.0 if peaks.numel() == 0 else float(peaks.median())
		peak255 = peak * 255.0 if peak <= 1.0 else peak
		override = getattr(self, "_plate_override", "") or ""
		use_black = median255 >= 80.0 or peak255 >= 128.0
		if override == "black":
			use_black = True
		elif override == "gray":
			use_black = False
		elif override == "flip":
			use_black = not use_black
		plate = 0.0 if use_black else 0.847
		composited = rgb * hard + plate * (1.0 - hard)
		if squeezed:
			composited = composited[0]
			hard = hard[0]
		stats = {
			"foregroundMedian": round(median255, 2),
			"foregroundPeak": round(peak255, 2),
			"coverage": round(coverage, 4),
			"plate": "black" if use_black else "gray",
		}
		print(
			f"[openreel] plate median={stats['foregroundMedian']} peak={stats['foregroundPeak']} "
			f"coverage={stats['coverage']} plate={stats['plate']}",
			flush=True,
		)
		self._plate_stats = stats
		return composited, hard, use_black

	def _stamp_plate(self, rel):
		stats = getattr(self, "_plate_stats", None)
		if not stats or not rel:
			return
		try:
			import json
			import struct

			import folder_paths

			path = rel if os.path.isabs(str(rel)) else os.path.join(
				folder_paths.get_output_directory(), str(rel)
			)
			if not os.path.isfile(path):
				return
			with open(path, "rb") as f:
				data = f.read()
			if data[:4] != b"glTF":
				return
			off = 12
			json_len, json_type = struct.unpack_from("<II", data, off)
			if json_type != 0x4E4F534A:
				return
			doc = json.loads(data[off + 8 : off + 8 + json_len])
			extras = doc.setdefault("asset", {}).setdefault("extras", {})
			extras["openreelPlate"] = stats
			raw = json.dumps(doc, separators=(",", ":")).encode("utf-8")
			pad = (4 - (len(raw) % 4)) % 4
			raw += b" " * pad
			rest = data[off + 8 + json_len :]
			total = 12 + 8 + len(raw) + len(rest)
			out = struct.pack("<4sII", b"glTF", 2, total)
			out += struct.pack("<II", len(raw), 0x4E4F534A) + raw + rest
			with open(path, "wb") as f:
				f.write(out)
		except Exception as e:
			print(f"[openreel] plate stamp skipped: {e}", flush=True)

	def _is_mouth_loop(self, verts, loop, mins, maxs):
		import numpy as np

		span = maxs - mins
		pts = verts[list(loop)]
		c = pts.mean(axis=0)
		head = c[1] > mins[1] + 0.8 * span[1]
		front = c[2] > mins[2] + 0.48 * span[2]
		mid = abs(c[0] - (mins[0] + maxs[0]) * 0.5) < 0.14 * span[0]
		radius = float(np.linalg.norm(pts - c, axis=1).max())
		return head and front and mid and radius < 0.09 * span[1]

	def _drop_floaters(self, verts, faces):
		import numpy as np
		import trimesh

		labels = trimesh.graph.connected_component_labels(
			trimesh.graph.face_adjacency(faces), node_count=len(faces)
		)
		counts = np.bincount(labels)
		keep = counts[labels] >= max(1, int(self.FLOATER_FRACTION * len(faces)))
		return faces[keep]

	def _generate(self, image, watertight=False, character=False):
		import numpy as np
		import torch

		from . import mesh_bake, trellis_v1

		img = image[0] if image.dim() == 4 else image
		rgb = img[..., :3].detach().float().cpu().numpy()
		mask = trellis_v1.backdrop_mask(rgb)
		if not character:
			trellis_v1.check_whole(rgb, mask)
			mask = trellis_v1.without_shadow(rgb, mask)
		_comp, hard, use_black = self._adaptive_plate(
			img[None, ..., :3].cpu(), torch.from_numpy(mask)[None]
		)
		hard_np = hard[0, ..., 0].numpy() if hard.dim() == 4 else hard[..., 0].numpy()
		cond = trellis_v1.crop_square(rgb, hard_np, 0.0 if use_black else 0.847)
		try:
			import comfy.model_management as mm

			mm.unload_all_models()
			mm.soft_empty_cache()
			device = mm.get_torch_device()
		except Exception:
			device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
		pipe = trellis_v1.load_pipeline(_models_root(), device)
		verts, faces, colors = trellis_v1.generate(pipe, cond, seed=42)
		if os.environ.get("OPENREEL_TRELLIS_KEEP_LOADED") != "1":
			pipe.to(torch.device("cpu"))
			trellis_v1.unload()
			torch.cuda.empty_cache() if torch.cuda.is_available() else None
		verts = verts.astype(np.float64) @ mesh_bake.Z_UP_TO_Y_UP
		src_verts, src_colors, src_faces = verts, colors, faces
		faces = self._drop_floaters(verts, faces)
		if watertight:
			mins, maxs = verts.min(axis=0), verts.max(axis=0)
			skip = None
			if character:
				skip = lambda v, loop: self._is_mouth_loop(v, loop, mins, maxs)  # noqa: E731
			verts, faces, capped = mesh_bake.cap_loops(verts, faces, self.CRACK_PERIMETER, skip=skip)
			print(f"[openreel] watertight: capped {capped} cracks", flush=True)
		verts, faces = mesh_bake.simplify(verts, faces, self.MAX_FACES)
		verts, faces, uvs, rgb_tex = mesh_bake.bake_vertex_colors(
			verts, faces, src_verts, src_colors, texture_size=self.TEXTURE_SIZE, src_faces=src_faces
		)
		print(
			f"[openreel] TRELLIS v1 mesh: {len(src_verts)} src verts -> {len(verts)} verts, "
			f"{len(faces)} faces, {self.TEXTURE_SIZE}² atlas",
			flush=True,
		)
		return mesh_bake.textured_trimesh(verts, faces, uvs, rgb_tex)

	def _export(self, mesh):
		try:
			import folder_paths

			path = os.path.join(
				folder_paths.get_output_directory(), f"openreel_packshot_{os.getpid()}_{id(mesh)}.glb"
			)
			mesh.export(path, include_normals=True)
			self._stamp_plate(path)
			return _output_ui(path)
		except Exception as e:
			raise RuntimeError(f"TRELLIS packshot export failed: {e}") from e


class TripoSRProductMesh(TrellisProductMesh):
	"""Product 3D on a person's own computer (Mac, AMD, NVIDIA, CPU): TripoSR
	(MIT, triposr_v1.py) in place of TRELLIS, which needs CUDA-only extensions.
	Same cutout, crack caps, decimation, CPU bake and GLB as the box's node."""

	TEXTURE_SIZE = 1024

	def _generate(self, image, watertight=False, character=False):
		import numpy as np
		import torch

		from . import mesh_bake, triposr_v1, trellis_v1

		img = image[0] if image.dim() == 4 else image
		rgb = img[..., :3].detach().float().cpu().numpy()
		mask = trellis_v1.backdrop_mask(rgb)
		if not character:
			trellis_v1.check_whole(rgb, mask)
			mask = trellis_v1.without_shadow(rgb, mask)
		_comp, hard, _black = self._adaptive_plate(img[None, ..., :3].cpu(), torch.from_numpy(mask)[None])
		if self._plate_stats:
			self._plate_stats["plate"] = "mid-gray"
		hard_np = hard[0, ..., 0].numpy() if hard.dim() == 4 else hard[..., 0].numpy()
		cond = triposr_v1.crop_square(rgb, hard_np)
		try:
			import comfy.model_management as mm

			mm.unload_all_models()
			mm.soft_empty_cache()
			device = mm.get_torch_device()
		except Exception:
			device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
		model = triposr_v1.load_model(triposr_v1.model_path(_models_root(), _registered), device)
		verts, faces, colors = triposr_v1.generate(model, cond, device)
		if os.environ.get("OPENREEL_TRIPOSR_KEEP_LOADED") != "1":
			model.to(torch.device("cpu"))
			triposr_v1.unload()
			try:
				import comfy.model_management as mm

				mm.soft_empty_cache()
			except Exception:
				pass
		src_verts, src_colors, src_faces = verts, colors, faces
		faces = self._drop_floaters(verts, faces)
		if watertight:
			mins, maxs = verts.min(axis=0), verts.max(axis=0)
			skip = None
			if character:
				skip = lambda v, loop: self._is_mouth_loop(v, loop, mins, maxs)  # noqa: E731
			verts, faces, capped = mesh_bake.cap_loops(verts, faces, self.CRACK_PERIMETER, skip=skip)
			print(f"[openreel] watertight: capped {capped} cracks", flush=True)
		verts, faces = mesh_bake.simplify(verts, faces, self.MAX_FACES)
		verts, faces, uvs, rgb_tex = mesh_bake.bake_vertex_colors(
			verts, faces, src_verts, src_colors, texture_size=self.TEXTURE_SIZE, src_faces=src_faces
		)
		print(
			f"[openreel] TripoSR mesh: {len(src_verts)} src verts -> {len(verts)} verts, "
			f"{len(faces)} faces, {self.TEXTURE_SIZE}² atlas",
			flush=True,
		)
		return mesh_bake.textured_trimesh(np.asarray(verts), faces, uvs, rgb_tex)


class SubjectMask:
	"""Subject matte keyed off a plain backdrop (no model, D18). Comfy MASK out.
	A still with a busy background fails here; people are matted by the worker's
	scripts/subject-matte.py (MediaPipe's segmenter) instead."""

	@classmethod
	def INPUT_TYPES(cls):
		return {"required": {"image": ("IMAGE",)}}

	RETURN_TYPES = ("MASK",)
	FUNCTION = "run"
	CATEGORY = "OpenReel/locked"

	def run(self, image):
		import torch

		from . import trellis_v1

		masks = [
			torch.from_numpy(trellis_v1.backdrop_mask(img[..., :3].detach().float().cpu().numpy()))
			for img in image
		]
		return (torch.stack(masks),)


NODE_CLASS_MAPPINGS = {
	"TrellisProductMesh": TrellisProductMesh,
	"TripoSRProductMesh": TripoSRProductMesh,
	"OpenReelSubjectMask": SubjectMask,
	"ImageToVideo": ImageToVideo,
	"WanImageToVideo": ImageToVideo,
	"SpeechToVideo": SpeechToVideo,
	"WanSpeechToVideo": SpeechToVideo,
	"OpenReelSaveVideo": SaveVideo,
}

NODE_DISPLAY_NAME_MAPPINGS = {
	"TrellisProductMesh": "OpenReel TRELLIS packshot",
	"TripoSRProductMesh": "OpenReel TripoSR packshot",
	"OpenReelSubjectMask": "OpenReel Subject Mask",
	"ImageToVideo": "OpenReel Image To Video",
	"WanImageToVideo": "OpenReel Wan Image To Video",
	"SpeechToVideo": "OpenReel Speech To Video",
	"WanSpeechToVideo": "OpenReel Wan Speech To Video",
	"OpenReelSaveVideo": "OpenReel Save Video",
}
