"""TRELLIS v1 image -> mesh for the locked packshot node.

microsoft/TRELLIS (MIT) code pinned by install-comfy.sh, TRELLIS-image-large
weights (MIT), DINOv2 ViT-L/14-reg (Apache-2.0) from a pinned dinov2 checkout
and a pinned weight file; the cutout is a backdrop key with no model (backdrop_mask).

Mesh format only: sparse-structure flow + decoder, SLat flow, mesh decoder
(FlexiCubes with vertex colours). The Gaussian / radiance-field decoders and
every renderer stay unloaded. nvdiffrast, diffoctreerast and
diff-gaussian-rasterization (all non-commercial) are blocked from importing,
as are TRELLIS' postprocessing_utils / render_utils, which pull them in.
"""

from __future__ import annotations

import importlib.abc
import json
import os
import sys
import types

_PACK_DIR = os.path.dirname(os.path.abspath(__file__))


def _vendor(name):
	"""The box's vendor folder, else one beside this pack (a person's own ComfyUI, D9)."""
	box = os.path.join("/app/comfy/vendor", name)
	return box if os.path.isdir(box) else os.path.join(_PACK_DIR, "vendor", name)


TRELLIS_DIR = os.environ.get("OPENREEL_TRELLIS_DIR") or _vendor("TRELLIS")
DINOV2_DIR = os.environ.get("OPENREEL_DINOV2_DIR") or _vendor("dinov2")
IMAGE_SIZE = 518

_BLOCKED = (
	"nvdiffrast",
	"diffoctreerast",
	"diff_gaussian_rasterization",
	"trellis.utils.postprocessing_utils",
	"trellis.utils.render_utils",
	"trellis.renderers.",
)


class _Block(importlib.abc.MetaPathFinder):
	def find_spec(self, name, path=None, target=None):
		for b in _BLOCKED:
			if name == b or name.startswith(b if b.endswith(".") else b + "."):
				raise ImportError(f"{name} is not permitted (non-commercial licence)")
		return None


def _check_tensor(tensor, shape=None, dtype=None, device=None, throw=True):
	"""Our own shape/dtype/device check, the one thing FlexiCubes takes from
	kaolin (NVIDIA Source Code License: non-commercial, never installed)."""
	problem = None
	if shape is not None:
		if tensor.dim() != len(shape) or any(s is not None and s != d for s, d in zip(shape, tensor.shape)):
			problem = f"shape {tuple(tensor.shape)} is not {shape}"
	if problem is None and dtype is not None and tensor.dtype != dtype:
		problem = f"dtype {tensor.dtype} is not {dtype}"
	if problem is None and device is not None and tensor.device != device:
		problem = f"device {tensor.device} is not {device}"
	if problem is None:
		return True
	if throw:
		raise ValueError(f"tensor {problem}")
	return False


def _install_kaolin_check_tensor():
	# flexicubes.py does `from kaolin.utils.testing import check_tensor` at
	# import. Always ours, even if a kaolin wheel were somehow present.
	kaolin = types.ModuleType("kaolin")
	utils = types.ModuleType("kaolin.utils")
	testing = types.ModuleType("kaolin.utils.testing")
	testing.check_tensor = _check_tensor
	utils.testing = testing
	kaolin.utils = utils
	sys.modules["kaolin"] = kaolin
	sys.modules["kaolin.utils"] = utils
	sys.modules["kaolin.utils.testing"] = testing


def _install_guards():
	if not any(isinstance(f, _Block) for f in sys.meta_path):
		sys.meta_path.insert(0, _Block())
	# Imported at module top by TRELLIS files on the path we use, but never
	# called for a mesh: the text pipeline (open3d), the image pipeline's own
	# cutout (rembg), Gaussian PLY io (plyfile, GPL) and utils3d quaternions.
	for name in ("open3d", "rembg", "plyfile", "utils3d"):
		if name not in sys.modules:
			try:
				__import__(name)
			except Exception:
				mod = types.ModuleType(name)
				if name == "plyfile":
					mod.PlyData = mod.PlyElement = None
				if name == "open3d":
					# trellis_text_to_3d.py annotates with o3d.geometry.TriangleMesh
					# at class definition, so the names must resolve on import.
					mod.geometry = types.SimpleNamespace(TriangleMesh=object, VoxelGrid=object)
					mod.utility = types.SimpleNamespace(Vector3dVector=None)
					mod.io = types.SimpleNamespace()
				sys.modules[name] = mod
	_install_kaolin_check_tensor()
	if "easydict" not in sys.modules:
		try:
			import easydict  # noqa: F401
		except Exception:
			mod = types.ModuleType("easydict")

			class EasyDict(dict):
				def __getattr__(self, k):
					try:
						return self[k]
					except KeyError as e:
						raise AttributeError(k) from e

				def __setattr__(self, k, v):
					self[k] = v

			mod.EasyDict = EasyDict
			sys.modules["easydict"] = mod
	os.environ.setdefault("SPARSE_BACKEND", "spconv")
	os.environ.setdefault("ATTN_BACKEND", "xformers")
	os.environ.setdefault("SPCONV_ALGO", "native")
	for p in (TRELLIS_DIR, DINOV2_DIR):
		if p not in sys.path:
			sys.path.insert(0, p)


def weights_root(models_root):
	return os.path.join(models_root, "trellis", "TRELLIS-image-large")


def dinov2_weights(models_root):
	return os.path.join(models_root, "trellis", "dinov2_vitl14_reg4_pretrain.pth")


class NoPlainBackdrop(RuntimeError):
	"""The still has no plain backdrop to key: the worker redraws it on one first."""


# Backdrop key (D18, 2026-12-03): U²-Net is gone because its training set
# (DUTS) has no commercial licence. A product still is keyed off a plain
# backdrop instead, with no model: the backdrop colour is read from the border,
# and what is near it AND joined to the border is background. The worker makes
# sure a still has such a backdrop before it gets here (a klein redraw when the
# photo has none). The same rule as scripts/subject-matte.py backdrop_alpha.
BORDER_SPREAD_MAX = 12.0
# A subject cut off by the frame covers part of the border; 70% of it plain is a backdrop.
BORDER_PLAIN_SHARE = 0.7
KEY_NEAR = 10.0
KEY_FAR = 22.0


def _srgb_to_lab(rgb):
	"""HxWx3 float 0..1 sRGB -> HxWx3 CIE Lab (D65)."""
	import numpy as np

	c = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
	m = np.array(
		[[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.0721750], [0.0193339, 0.1191920, 0.9503041]],
		np.float32,
	)
	xyz = c @ m.T / np.array([0.95047, 1.0, 1.08883], np.float32)
	f = np.where(xyz > 216 / 24389, np.cbrt(xyz), (24389 / 27 * xyz + 16) / 116)
	return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def _border_components(near):
	"""Bool HxW: pixels of `near` joined (4-connected) to the picture's edge."""
	import numpy as np

	try:
		from scipy import ndimage

		labels, _count = ndimage.label(near)
	except ImportError:
		import cv2

		_count, labels = cv2.connectedComponents(near.astype(np.uint8), connectivity=4)
	edge = np.unique(np.concatenate([labels[0], labels[-1], labels[:, 0], labels[:, -1]]))
	edge = edge[edge != 0]
	return np.isin(labels, edge) if edge.size else np.zeros_like(near, dtype=bool)


def backdrop_mask(rgb):
	"""rgb: HxWx3 float 0..1 -> HxW float 0..1 subject mask keyed off a plain backdrop.

	Raises NoPlainBackdrop when the border is not one plain colour or the key
	leaves almost nothing (or almost everything)."""
	import numpy as np

	rgb = np.clip(np.asarray(rgb, np.float32), 0.0, 1.0)
	h, w = rgb.shape[:2]
	lab = _srgb_to_lab(rgb)
	band = max(2, min(h, w) // 64)
	border = np.concatenate(
		[lab[:band].reshape(-1, 3), lab[-band:].reshape(-1, 3), lab[:, :band].reshape(-1, 3), lab[:, -band:].reshape(-1, 3)]
	)
	colour = np.median(border, axis=0)
	if float(np.percentile(np.linalg.norm(border - colour, axis=1), BORDER_PLAIN_SHARE * 100)) > BORDER_SPREAD_MAX:
		raise NoPlainBackdrop("the still's border is not one plain colour")
	dist = np.linalg.norm(lab - colour, axis=2)
	joined = _border_components(dist < KEY_FAR)
	soft = np.clip((dist - KEY_NEAR) / (KEY_FAR - KEY_NEAR), 0.0, 1.0)
	mask = np.where(joined, soft, 1.0).astype(np.float32)
	share = float((mask > 0.5).mean())
	if share < 0.005 or share > 0.98:
		raise NoPlainBackdrop(f"the key kept {share:.1%} of the still")
	return mask


# A product's shadow is the backdrop with less light on it, so the key keeps it and the 3D model stands on a
# piece of floor. Sizes are in pixels of a still brought to about 512 on its long side.
SHADOW_OWN_COLOUR = 0.75  # how much of the cutout must have a colour of its own
SHADOW_HUE = (7.0, 30.0)  # how far (Lab) from the backdrop's own colour shadow may be: a coloured product tints it
SHADOW_TINT = 0.38
SHADOW_STEP = 1.8  # steeper per pixel is an edge
SHADOW_BRUSH = 3  # a gap narrower than this is no way in
SHADOW_RIM = 4


def without_shadow(rgb, mask):
	"""The subject mask (backdrop_mask) less the soft shadow a product throws on its backdrop.

	Shadow is what has the backdrop's colour in less light, is reached from the backdrop without crossing an
	edge, and lies in the lower part. A white or grey product looks like that itself, so a product without a
	colour of its own keeps its mask as it was, and so does every still where scipy is missing."""
	import numpy as np

	try:
		from scipy import ndimage
	except ImportError:
		return mask

	def disc(r):
		return np.hypot(*np.mgrid[-r : r + 1, -r : r + 1]) <= r + 0.3

	rgb = np.clip(np.asarray(rgb, np.float32), 0.0, 1.0)
	h, w = rgb.shape[:2]
	k = max(1, round(max(h, w) / 512))
	small = ndimage.uniform_filter(rgb, (k, k, 1))[k // 2 :: k, k // 2 :: k]
	kept = mask[k // 2 :: k, k // 2 :: k] > 0.5
	light = np.where(small <= 0.04045, small / 12.92, ((small + 0.055) / 1.055) ** 2.4)
	band = max(2, min(kept.shape) // 64)
	border = [light[:band], light[-band:], light[:, :band], light[:, -band:]]
	backdrop = np.median(np.concatenate([b.reshape(-1, 3) for b in border]), axis=0)
	share = np.clip(light @ backdrop / max(float(backdrop @ backdrop), 1e-6), 0.0, 1.3)
	shade = np.clip(share[..., None] * backdrop, 0.0, 1.0)
	shade = np.where(shade <= 0.0031308, shade * 12.92, 1.055 * shade ** (1 / 2.4) - 0.055)
	lab = _srgb_to_lab(small)
	off = np.linalg.norm(lab - _srgb_to_lab(shade.astype(np.float32)), axis=2)
	strong = off[kept & (off > 12)]
	hue = min(SHADOW_HUE[1], max(SHADOW_HUE[0], SHADOW_TINT * float(np.median(strong)))) if strong.size else SHADOW_HUE[0]
	like = (off < hue) & (share > 0.06)
	own = kept & ~like
	if own.sum() < SHADOW_OWN_COLOUR * kept.sum():
		return mask

	soft = ndimage.gaussian_filter(lab, (1, 1, 0))
	slope = np.sqrt(sum(ndimage.sobel(soft[..., c], axis) ** 2 for c in range(3) for axis in (0, 1))) / 8
	way = (like & (slope < SHADOW_STEP)) | ~kept
	reached = _border_components(ndimage.binary_erosion(way, disc(SHADOW_BRUSH), border_value=1))
	shadow = ndimage.binary_dilation(reached, disc(SHADOW_BRUSH)) & way & kept
	# On the floor only: a white cap at the top stays.
	rows = np.flatnonzero(own.any(1))
	ids, count = ndimage.label(shadow)
	if count:
		lowest = ndimage.maximum(np.arange(kept.shape[0])[:, None] * np.ones_like(ids), ids, np.arange(1, count + 1))
		shadow = np.isin(ids, 1 + np.flatnonzero(lowest >= rows[0] + 0.6 * (rows[-1] - rows[0])))
	if not shadow.any():
		return mask
	# What is left of its outer edge: a thin strip, and specks away from the product.
	rest = kept & ~shadow & like
	strip = rest & ~ndimage.binary_opening(rest, disc(SHADOW_RIM)) & ndimage.binary_dilation(~kept, disc(SHADOW_RIM + 1))
	shadow |= ndimage.binary_dilation(shadow, disc(2 * SHADOW_RIM)) & (strip | ~kept)
	ids, count = ndimage.label(kept & ~shadow)
	if count > 1:
		mine = ndimage.mean(~like, ids, np.arange(1, count + 1)) > 0.5
		shadow |= np.isin(ids, 1 + np.flatnonzero(~mine)) & like
	full = np.kron(shadow, np.ones((k, k), bool))[:h, :w]
	full = np.pad(full, ((0, h - full.shape[0]), (0, w - full.shape[1])), mode="edge")
	return np.where(full, 0.0, mask).astype(np.float32)


_PIPE = None


def load_pipeline(models_root, device):
	global _PIPE
	if _PIPE is not None:
		return _PIPE
	_install_guards()
	import torch
	from torchvision import transforms

	from trellis import models as tmodels
	from trellis.pipelines import samplers
	from trellis.pipelines.trellis_image_to_3d import TrellisImageTo3DPipeline

	root = weights_root(models_root)
	with open(os.path.join(root, "pipeline.json")) as f:
		args = json.load(f)["args"]
	want = ("sparse_structure_decoder", "sparse_structure_flow_model", "slat_flow_model", "slat_decoder_mesh")
	loaded = {k: tmodels.from_pretrained(os.path.join(root, args["models"][k])) for k in want}
	pipe = TrellisImageTo3DPipeline()
	pipe.models = loaded
	pipe.sparse_structure_sampler = getattr(samplers, args["sparse_structure_sampler"]["name"])(
		**args["sparse_structure_sampler"]["args"]
	)
	pipe.sparse_structure_sampler_params = args["sparse_structure_sampler"]["params"]
	pipe.slat_sampler = getattr(samplers, args["slat_sampler"]["name"])(**args["slat_sampler"]["args"])
	pipe.slat_sampler_params = args["slat_sampler"]["params"]
	pipe.slat_normalization = args["slat_normalization"]
	pipe.rembg_session = None

	# Pinned local dinov2 checkout + pinned weights; no torch.hub download.
	name = args.get("image_cond_model", "dinov2_vitl14_reg")
	dino = torch.hub.load(DINOV2_DIR, name, source="local", pretrained=False)
	wpath = dinov2_weights(models_root)
	if not os.path.isfile(wpath):
		raise RuntimeError(f"DINOv2 weights missing at {wpath} (prefetch bundle=trellis)")
	dino.load_state_dict(torch.load(wpath, map_location="cpu", weights_only=True))
	dino.eval()
	pipe.models["image_cond_model"] = dino
	pipe.image_cond_model_transform = transforms.Compose(
		[transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225])]
	)
	for m in pipe.models.values():
		m.eval()
	pipe.to(device)
	_PIPE = pipe
	return pipe


def unload():
	global _PIPE
	_PIPE = None


def crop_square(rgb, mask, plate):
	"""Composite on the plate, crop to the mask bbox * 1.2 (upstream
	preprocess_image), resize to 518. Returns a PIL RGB image."""
	import numpy as np
	from PIL import Image

	ys, xs = np.nonzero(mask > 0.5)
	if ys.size == 0:
		raise RuntimeError("cutout found no subject")
	comp = rgb * mask[..., None] + plate * (1.0 - mask[..., None])
	cy, cx = (ys.min() + ys.max()) / 2.0, (xs.min() + xs.max()) / 2.0
	size = int(max(ys.max() - ys.min(), xs.max() - xs.min()) * 1.2) + 1
	img = Image.fromarray((np.clip(comp, 0, 1) * 255).astype(np.uint8))
	box = (int(cx - size // 2), int(cy - size // 2), int(cx - size // 2) + size, int(cy - size // 2) + size)
	fill = tuple(int(plate * 255) for _ in range(3))
	canvas = Image.new("RGB", (size, size), fill)
	canvas.paste(img, (-box[0], -box[1]))
	return canvas.resize((IMAGE_SIZE, IMAGE_SIZE), Image.LANCZOS)


def generate(pipe, image, seed=42):
	"""PIL 518² conditioned image -> (verts Nx3 z-up, faces Mx3, colors Nx3 0..1)."""
	import torch

	with torch.no_grad():
		out = pipe.run(
			image,
			seed=seed,
			formats=["mesh"],
			preprocess_image=False,
		)
	mesh = out["mesh"][0]
	if not getattr(mesh, "success", True):
		raise RuntimeError("TRELLIS mesh decode produced no surface")
	verts = mesh.vertices.detach().float().cpu().numpy()
	faces = mesh.faces.detach().long().cpu().numpy()
	attrs = mesh.vertex_attrs
	if attrs is None:
		raise RuntimeError("TRELLIS mesh decoder returned no vertex colours")
	colors = attrs[:, :3].detach().float().clamp(0, 1).cpu().numpy()
	return verts, faces, colors
