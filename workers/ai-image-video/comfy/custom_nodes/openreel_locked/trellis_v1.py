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


class PaleProduct(RuntimeError):
	"""The product is too near its backdrop's colour to key: the worker redraws it on black."""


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


# A white product on a light backdrop is near its colour, and the key lets go of most of it: of a white mug only the
# print was left (2027-01-01). Between the two there is still an edge, if a faint one, so what the backdrop reaches
# without crossing an edge gives the outline, and what the key let go of inside it is product. Good cutouts lose up
# to 0.13 of it (soft shadow), white mugs and teapots 0.3 to 0.67. Such a still is drawn again on black: a
# blue backdrop leaves its colour on the rim, and the model then paints the whole back of the product with it.
EATEN_MAX = 0.2
BLACK_BACKDROP = 15.0  # L of a backdrop that is already black: there is no better one to ask for
EATEN_STEP = 1.2  # Lab per pixel of a still brought to about 512 on its long side: steeper is an edge


def eaten_by_key(rgb, mask):
	"""The share of the product that backdrop_mask let go of, 0..1. 0 where scipy is missing."""
	import numpy as np

	try:
		from scipy import ndimage
	except ImportError:
		return 0.0
	rgb = np.clip(np.asarray(rgb, np.float32), 0.0, 1.0)
	k = max(1, round(max(rgb.shape[:2]) / 512))
	small = ndimage.uniform_filter(rgb, (k, k, 1))[k // 2 :: k, k // 2 :: k]
	kept = mask[k // 2 :: k, k // 2 :: k] > 0.5
	lab = ndimage.gaussian_filter(_srgb_to_lab(small), (1, 1, 0))
	slope = np.sqrt(sum(ndimage.sobel(lab[..., c], axis) ** 2 for c in range(3) for axis in (0, 1))) / 8
	band = max(2, min(kept.shape) // 64)
	edge = np.concatenate([p.ravel() for p in (slope[:band], slope[-band:], slope[:, :band], slope[:, -band:])])
	# A backdrop with a grain of its own, such as cloth, is no edge.
	way = (slope < max(EATEN_STEP, 1.5 * float(np.percentile(edge, 99)))) & ~kept
	brush = np.hypot(*np.mgrid[-1:2, -1:2]) < 1.3
	floor = ndimage.binary_dilation(_border_components(ndimage.binary_erosion(way, brush, border_value=1)), brush)
	whole = ndimage.binary_opening(ndimage.binary_fill_holes(~floor), np.ones((5, 5), bool))
	return float((whole & ~kept).sum() / max(1, whole.sum()))


def check_whole(rgb, mask):
	"""Raises PaleProduct where the key let go of much of the product, unless its backdrop is black already."""
	import numpy as np

	rgb = np.clip(np.asarray(rgb, np.float32), 0.0, 1.0)
	band = max(2, min(rgb.shape[:2]) // 64)
	edge = np.concatenate([p.reshape(-1, 3) for p in (rgb[:band], rgb[-band:], rgb[:, :band], rgb[:, -band:])])
	if float(np.median(_srgb_to_lab(edge)[..., 0])) < BLACK_BACKDROP:
		return
	eaten = eaten_by_key(rgb, mask)
	if eaten > EATEN_MAX:
		raise PaleProduct(f"PaleProduct: the product is too near its backdrop's colour, {eaten:.0%} of it would be lost")


# The opening of a handle shows the backdrop but is not joined to the picture's edge, so the key keeps it and the 3D
# model of a cup had a filled handle. A white label on a white backdrop looks much the same, so an opening must match
# the backdrop almost exactly and have product as thin as a handle on one part of its rim, and the thicker product on
# the rest, beside it or below. A label on a bottle is thin on two sides, and one at a product's foot has it above.
# A handle also stands out from the product: a label in the corner of a box leaves the outline full.
OPENING_MATCH = 3.0  # Lab: a print has the light of the product on it
OPENING_SAME = 0.7  # how much of it must match so
OPENING_SHARE = (0.004, 0.5)  # of the product
OPENING_THIN = 1.0  # a handle is no thicker than this many times the radius of its opening
OPENING_FULL = 0.985  # an outline that fills this much of its convex hull has no handle
OPENING_RIM = (0.35, 0.97)  # how much of the rim is handle: a label's margins are thin nowhere, or all round


def _held_from_one_side(hole, rim, thick):
	"""Whether the thick part of an opening's rim is one arc that is not above it. `thick` is per point of `rim`."""
	import numpy as np
	from scipy import ndimage

	cy, cx = ndimage.center_of_mass(hole)
	ys, xs = np.nonzero(rim)
	turn = ((np.arctan2(ys - cy, xs - cx) / (2 * np.pi)) % 1 * 72).astype(int) % 72  # clockwise from the right, 5 degrees each
	count = np.bincount(turn, minlength=72)
	arc = np.bincount(turn, weights=thick, minlength=72) * 2 > count
	if arc.all() or not arc.any():
		return False
	at = int(np.flatnonzero(~arc)[0])
	runs = [len(r) for r in "".join("x" if a else " " for a in np.roll(arc, -at)).split()]
	if sum(n >= 2 for n in runs) != 1:
		return False
	where = np.flatnonzero(arc) * 2 * np.pi / 72
	return np.sin(where).mean() > -0.7 * np.hypot(np.sin(where).mean(), np.cos(where).mean())


def _stands_out(kept, hole):
	"""Whether the product that holds this opening has an outline with something standing out from it."""
	import numpy as np
	from scipy import ndimage
	from scipy.spatial import ConvexHull

	ids, _count = ndimage.label(kept)
	whole = ids == np.bincount(ids[hole]).argmax()
	edge = np.argwhere(whole & ~ndimage.binary_erosion(whole))
	hull = ConvexHull(edge)  # through the middles of its pixels: in 2D `volume` is its area and `area` its length
	return ndimage.binary_fill_holes(whole).sum() < OPENING_FULL * (hull.volume + hull.area / 2 + 1)


def _openings(rgb, mask):
	"""The subject mask with the openings of its handles taken out."""
	import numpy as np
	from scipy import ndimage

	h, w = mask.shape
	lab = _srgb_to_lab(ndimage.uniform_filter(rgb, (3, 3, 1)))
	band = max(2, min(h, w) // 64)
	border = [lab[:band], lab[-band:], lab[:, :band], lab[:, -band:]]
	dist = np.linalg.norm(lab - np.median(np.concatenate([b.reshape(-1, 3) for b in border]), axis=0), axis=2)
	kept = mask > 0.5
	if not kept.any():
		return mask
	reach = ndimage.distance_transform_edt(kept)
	ids, _count = ndimage.label((dist < KEY_FAR) & kept)
	sizes = np.bincount(ids.ravel())
	out = mask
	for piece in np.flatnonzero((sizes >= OPENING_SHARE[0] * kept.sum()) & (sizes <= OPENING_SHARE[1] * kept.sum())):
		if piece == 0:
			continue
		hole = ids == piece
		inner = ndimage.binary_erosion(hole, iterations=2)
		if not inner.any() or (dist[inner] < OPENING_MATCH).mean() < OPENING_SAME:
			continue
		rim = ndimage.binary_dilation(hole) & ~hole
		thick = reach[rim] >= OPENING_THIN * np.sqrt(sizes[piece] / np.pi)
		if OPENING_RIM[0] <= 1 - thick.mean() <= OPENING_RIM[1] and _held_from_one_side(hole, rim, thick) and _stands_out(kept, hole):
			soft = np.clip((dist - KEY_NEAR) / (KEY_FAR - KEY_NEAR), 0.0, 1.0)
			out = np.where(ndimage.binary_dilation(hole), np.minimum(out, soft), out).astype(np.float32)
	return out


# A product's shadow is the backdrop with less light on it, so the key keeps it and the 3D model stands on a
# piece of floor. Sizes are in pixels of a still brought to about 512 on its long side.
SHADOW_OWN_COLOUR = 0.75  # how much of the cutout must have a colour of its own
SHADOW_HUE = (7.0, 30.0)  # how far (Lab) from the backdrop's own colour shadow may be: a coloured product tints it
SHADOW_TINT = 0.38
SHADOW_STEP = 1.8  # steeper per pixel is an edge
SHADOW_BRUSH = 3  # a gap narrower than this is no way in
SHADOW_RIM = 4


def without_shadow(rgb, mask):
	"""The subject mask (backdrop_mask) less the soft shadow a product throws on its backdrop, and less
	the openings of its handles.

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
	mask = _openings(rgb, mask)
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
	return _without_foot(rgb, np.where(full, 0.0, mask).astype(np.float32), backdrop, k, kept)


# Right at the product's foot the floor is dark and takes on the product's own colour, so the rule above stops short of
# it, and the model grew a thin rim of floor (a duck, 2026-12-28). There the cut goes up to the dark line where the two
# meet, or to where the product's own colour begins. Shares are of the product's height, light is Lab's.
FOOT_REACH = 0.12  # the cut goes no further up than this, and begins no higher than twice this above the lowest point
FOOT_OWN = 0.8  # its own colour: at least this share of how coloured the product is
FOOT_FULL = 0.03  # floor in deep shade has almost all of it: there, no more than this under the product's just above
FOOT_FADE = 0.02  # colour that slowly falls this far under it again was tinted floor
FOOT_EDGE = 0.2  # colour that falls by this from one pixel to the next ends at an edge: a stripe on the product
FOOT_RISE = 6.0  # lighter again by this within FOOT_NARROW: past the dark line
FOOT_NARROW = 0.015  # the line is no thicker than this
FOOT_BLACK = 16.0  # darker than this over FOOT_NARROW: a black part of the product, a black sole
FOOT_FALL = 10.0  # where the product colours it strongly, floor still gets this much darker towards the line
FOOT_STEP = 8.0  # darker by this from one pixel to the next: a stripe or a label, not floor
FOOT_SOLE = 0.04  # under something pale (a white sole) a strip of floor is no higher than this
FOOT_LINE = 13  # the cut follows one line: the middle of this many columns


def _without_foot(rgb, mask, backdrop, k, key):
	import numpy as np
	from scipy import ndimage

	def disc(r):
		return np.hypot(*np.mgrid[-r : r + 1, -r : r + 1]) <= r + 0.3

	def colour(part):
		"""How far each pixel is from the backdrop in more or less light: 0 is the backdrop's own colour, 1 the strongest."""
		light = np.where(part <= 0.04045, part / 12.92, ((part + 0.055) / 1.055) ** 2.4)
		tone = ndimage.gaussian_filter(light / np.maximum(backdrop, 1e-3), (0.7, 0.7, 0))
		return 1.0 - tone.min(2) / np.maximum(tone.max(2), 1e-4)

	h, w = mask.shape
	small = ndimage.uniform_filter(rgb, (k, k, 1))[k // 2 :: k, k // 2 :: k]
	kept = mask[k // 2 :: k, k // 2 :: k] > 0.5
	shadow = key & ~kept  # as against plain backdrop, which was never in the cutout
	hued, light = colour(small), ndimage.gaussian_filter(_srgb_to_lab(small)[..., 0], 0.7)
	gone = np.zeros_like(kept)
	own_from = 1.0
	ids, count = ndimage.label(kept)
	for piece in range(1, count + 1):
		body = ids == piece
		rows = np.flatnonzero(body.sum(1) >= 3)
		if not rows.size or body.sum() < 0.05 * kept.sum():
			continue
		base, tall = rows[-1], rows[-1] - rows[0]
		reach, narrow = max(6, int(FOOT_REACH * tall)), max(4, round(FOOT_NARROW * tall))
		own = FOOT_OWN * float(np.percentile(hued[body], 60))
		own_from = min(own_from, own)
		above = body & (hued >= own)
		above[: max(0, base - 3 * reach)] = above[max(0, base - reach) :] = False
		dim, most = (float(np.percentile(light[above], 25)), float(np.percentile(hued[above], 10))) if above.any() else (0.0, own)
		enough = np.where(light < dim, max(own, most - FOOT_FULL), own)
		foot = np.where(body.any(0), body.shape[0] - 1 - np.argmax(body[::-1], axis=0), -1)
		foot[foot < base - 2 * reach] = -1
		line, cut = foot.astype(np.float64), np.zeros(foot.size, bool)
		sure, soft = np.zeros(foot.size, bool), np.full(foot.size, -1)  # a dark line, and the row of one that is not dark enough alone
		for x in np.flatnonzero(foot >= 0):
			low = foot[x]
			if hued[low, x] >= enough[low, x]:
				continue
			mine = dark = end = None  # how far up the product's own part begins, the dark line lies, the piece ends
			tint, black = None, 0  # where a colour began that faded again, and for how many rows it is black
			for up in range(reach + 1):
				y = low - up
				if y < 0 or not body[y, x]:
					end = up if y >= 0 and shadow[y, x] else None
					break
				black = black + 1 if light[y, x] < FOOT_BLACK else 0
				if black == narrow:
					mine = up - narrow + 1 if mine is None else mine
					break
				if mine is None:
					if hued[y, x] >= enough[y, x]:
						# Much lighter where it had faded: a highlight on the product. Tinted floor stays dark.
						shiny = tint is not None and light[y : low - tint, x].max() > light[low - tint, x] + FOOT_FALL
						mine = tint if shiny else up
				elif up > mine + 2 and light[y + 1, x] - light[y, x] > FOOT_STEP:
					break
				elif hued[y, x] < enough[y, x] - FOOT_FADE:
					if hued[y + 1, x] - hued[y, x] > FOOT_EDGE:
						break
					tint, mine = mine, None
				line_at = low - y - 1 - int(np.argmin(light[y + 1 : min(low, y + narrow) + 1, x])) if up else 0
				if light[y, x] >= light[low - line_at, x] + FOOT_RISE:
					first = tint if mine is None else mine
					if first is None or line_at <= first or light[low - first, x] - light[low - line_at, x] >= FOOT_FALL:
						dark = line_at
						break
					if soft[x] < 0:
						soft[x] = low - line_at
			if mine is None and end is None:
				mine = tint
			if dark is not None and (mine is not None or dark <= FOOT_SOLE * tall):
				up = dark
			elif end is not None and (mine is None or light[low - end + 1 : low - mine + 1, x].max() < dim - FOOT_RISE):
				up = end
			elif mine is not None:
				up = mine
			else:
				continue
			line[x], cut[x], sure[x] = low - up, True, up == dark
		# Where it goes on from the column beside it, it counts.
		for xs, back in ((range(1, foot.size), -1), (range(foot.size - 2, -1, -1), 1)):
			for x in xs:
				if soft[x] >= 0 and not sure[x] and sure[x + back] and abs(soft[x] - line[x + back]) <= 2:
					line[x], cut[x], sure[x] = soft[x], True, True
		spans, runs = ndimage.label(foot >= 0)
		for run in range(1, runs + 1):
			xs = np.flatnonzero(spans == run)
			if len(xs) > 2:
				line[xs] = ndimage.median_filter(line[xs], min(FOOT_LINE, len(xs) | 1), mode="nearest")
				line[xs] = ndimage.uniform_filter1d(line[xs], min(5, len(xs) | 1), mode="nearest")
			for x in xs:
				if cut[x] or line[x] < foot[x] - 1:
					gone[int(np.floor(line[x])) + 1 : foot[x] + 1, x] = True
		gone &= kept
		# Thin leftovers along the shadow, and specks the cut parted from the product.
		left, zone = body & ~gone, np.zeros_like(body)
		zone[max(0, base - 2 * reach) :] = True
		pale = left & zone & (hued < enough) & (light >= FOOT_BLACK)
		thin, n = ndimage.label(pale & ~ndimage.binary_opening(pale, disc(4)))
		floor = shadow | gone
		for part in range(1, n + 1):
			strip = thin == part
			rim = ndimage.binary_dilation(strip) & ~strip
			if (rim & floor).sum() > 0.35 * rim.sum():
				gone |= strip
		parts, n = ndimage.label(body & ~gone)
		for part in range(1, n + 1):
			speck = parts == part
			if speck.sum() < 0.02 * body.sum() and not (speck & ~zone).any():
				gone |= speck
	if not gone.any():
		return mask

	def full(part):
		out = np.kron(part, np.ones((k, k), bool))[:h, :w]
		out = np.pad(out, ((0, h - out.shape[0]), (0, w - out.shape[1])), mode="edge")
		return ndimage.gaussian_filter(out.astype(np.float32), 0.75 * k) > 0.5 if k > 1 else out

	# Along the cut, only what has not the product's own colour goes with it: a thin leg keeps its width.
	beside = full(ndimage.binary_dilation(gone, disc(4)) & (gone | ~kept))
	rows = np.flatnonzero(beside.any(1))
	top, bottom = max(0, rows[0] - 4), rows[-1] + 5
	beside[top:bottom] &= colour(rgb[top:bottom]) < own_from
	return np.where(full(gone) | beside, 0.0, mask).astype(np.float32)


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
