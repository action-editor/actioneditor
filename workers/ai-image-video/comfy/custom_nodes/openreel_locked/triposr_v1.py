"""TripoSR (MIT, VAST-AI-Research/TripoSR at 107cefdc) for Product 3D on a
person's own computer: Mac (MPS), AMD, NVIDIA or CPU, with no CUDA-only
extension. The boxes keep TRELLIS v1.

The `tsr` package is vendored unmodified (desktop/vendor/triposr; the app
writes it into this folder's tsr/ with the rest of the pack). What it would
pull in that we do not ship is replaced here, before it is imported:

- torchmcubes (MPL-2.0, a compiled extension) -> PyMCubes (BSD-3, wheels).
- rembg -> nothing: the cutout is our backdrop key (trellis_v1.backdrop_mask); TripoSR's
  own remove_background is never called.
- imageio, only for its preview video -> a stub when it is not installed.
- the DINO ViT config it fetches from Hugging Face -> built in. The DINO
  weights are inside TripoSR's model.ckpt, so that file is the one download.
"""
from __future__ import annotations

import os
import sys
import types

_PACK_DIR = os.path.dirname(os.path.abspath(__file__))
TSR_DIR = os.environ.get("OPENREEL_TRIPOSR_DIR") or _PACK_DIR

MODEL_FOLDER = "triposr"
MODEL_FILE = "model.ckpt"
# TripoSR's run.py defaults.
FOREGROUND_RATIO = 0.85
PLATE = 0.5
CHUNK_SIZE = 8192
MC_RESOLUTION = 256

# stabilityai/TripoSR config.yaml at 5b521936.
TSR_CONFIG = {
	"cond_image_size": 512,
	"image_tokenizer_cls": "tsr.models.tokenizers.image.DINOSingleImageTokenizer",
	"image_tokenizer": {"pretrained_model_name_or_path": "facebook/dino-vitb16"},
	"tokenizer_cls": "tsr.models.tokenizers.triplane.Triplane1DTokenizer",
	"tokenizer": {"plane_size": 32, "num_channels": 1024},
	"backbone_cls": "tsr.models.transformer.transformer_1d.Transformer1D",
	"backbone": {"in_channels": 1024, "num_attention_heads": 16, "attention_head_dim": 64, "num_layers": 16, "cross_attention_dim": 768},
	"post_processor_cls": "tsr.models.network_utils.TriplaneUpsampleNetwork",
	"post_processor": {"in_channels": 1024, "out_channels": 40},
	"decoder_cls": "tsr.models.network_utils.NeRFMLP",
	"decoder": {"in_channels": 120, "n_neurons": 64, "n_hidden_layers": 9, "activation": "silu"},
	"renderer_cls": "tsr.models.nerf_renderer.TriplaneNeRFRenderer",
	"renderer": {"radius": 0.87, "feature_reduction": "concat", "density_activation": "exp", "density_bias": -1.0, "num_samples_per_ray": 128},
}

# facebook/dino-vitb16 config.json at f205d5d8 (Apache-2.0); only its shape is read.
DINO_CONFIG = {
	"architectures": ["ViTModel"],
	"attention_probs_dropout_prob": 0.0,
	"hidden_act": "gelu",
	"hidden_dropout_prob": 0.0,
	"hidden_size": 768,
	"image_size": 224,
	"initializer_range": 0.02,
	"intermediate_size": 3072,
	"layer_norm_eps": 1e-12,
	"model_type": "vit",
	"num_attention_heads": 12,
	"num_channels": 3,
	"num_hidden_layers": 12,
	"patch_size": 16,
}


def marching_cubes(volume, threshold):
	"""torchmcubes.marching_cubes on PyMCubes: same contract (vertices in
	reversed index order, which tsr's isosurface swaps back)."""
	import mcubes
	import numpy as np
	import torch

	vol = volume.detach().float().cpu().numpy().astype(np.float64)
	verts, faces = mcubes.marching_cubes(vol, float(threshold))
	verts = np.ascontiguousarray(verts[:, ::-1], dtype=np.float32)
	return torch.from_numpy(verts), torch.from_numpy(np.ascontiguousarray(faces, dtype=np.int64))


def _missing(name):
	def fail(*_a, **_k):
		raise RuntimeError(f"{name} is not part of Action Editor's TripoSR")

	return fail


def install_shims():
	"""Put the stand-ins in sys.modules; a real installed module is left alone
	except torchmcubes, which is always ours."""
	shim = types.ModuleType("torchmcubes")
	shim.marching_cubes = marching_cubes
	sys.modules["torchmcubes"] = shim
	try:
		import rembg  # noqa: F401
	except Exception:
		stub = types.ModuleType("rembg")
		stub.remove = _missing("rembg")
		stub.new_session = _missing("rembg")
		sys.modules["rembg"] = stub
	try:
		import imageio  # noqa: F401
	except Exception:
		stub = types.ModuleType("imageio")
		stub.get_writer = _missing("imageio")
		sys.modules["imageio"] = stub
	if TSR_DIR not in sys.path:
		sys.path.insert(0, TSR_DIR)


def _dino_config_path():
	import json
	import tempfile

	path = os.path.join(tempfile.gettempdir(), "openreel-dino-vitb16-config.json")
	text = json.dumps(DINO_CONFIG)
	try:
		with open(path, encoding="utf8") as f:
			if f.read() == text:
				return path
	except OSError:
		pass
	with open(path, "w", encoding="utf8") as f:
		f.write(text)
	return path


def model_path(models_root, registered=None):
	"""ComfyUI's registered folder first (the app links ours in), then models/triposr."""
	if registered:
		found = registered(MODEL_FOLDER, MODEL_FILE)
		if found:
			return found
	return os.path.join(models_root, MODEL_FOLDER, MODEL_FILE)


_MODEL = None


def load_model(weights, device):
	global _MODEL
	import torch

	if _MODEL is not None:
		_MODEL.to(device)
		return _MODEL
	if not os.path.isfile(weights):
		raise RuntimeError(f"TripoSR weights missing at {weights} (download Product 3D in Local AI)")
	install_shims()
	from omegaconf import OmegaConf

	import tsr.models.tokenizers.image as image_tokenizer
	from tsr.system import TSR

	config = _dino_config_path()
	image_tokenizer.hf_hub_download = lambda repo_id=None, filename=None, **_k: config
	model = TSR(OmegaConf.create(TSR_CONFIG))
	# A plain state dict: weights_only refuses any pickled code.
	state = torch.load(weights, map_location="cpu", weights_only=True)
	model.load_state_dict(state)
	model.renderer.set_chunk_size(CHUNK_SIZE)
	model.eval()
	_MODEL = model.to(device)
	return _MODEL


def unload():
	global _MODEL
	_MODEL = None


def crop_square(rgb, mask):
	"""TripoSR's run.py preprocessing on our matte: the subject's box squared,
	padded so it fills FOREGROUND_RATIO, composited on a mid-gray plate.
	rgb HxWx3 and mask HxW floats 0..1 -> float32 NxNx3."""
	import numpy as np

	ys, xs = np.nonzero(mask > 0.5)
	if ys.size == 0:
		raise RuntimeError("cutout found no subject")
	y1, y2, x1, x2 = ys.min(), ys.max(), xs.min(), xs.max()
	rgba = np.concatenate([rgb[y1:y2, x1:x2], mask[y1:y2, x1:x2, None]], axis=-1).astype(np.float32)
	h, w = rgba.shape[:2]
	side = max(h, w)
	full = max(int(side / FOREGROUND_RATIO), side)
	out = np.zeros((full, full, 4), np.float32)
	top, left = (full - h) // 2, (full - w) // 2
	out[top : top + h, left : left + w] = rgba
	alpha = out[..., 3:4]
	return out[..., :3] * alpha + (1.0 - alpha) * PLATE


# TripoSR's frame -> glTF's (y up, the photo's front facing +z), as a
# row-vector matrix: (x, y, z) -> (y, z, x). Its own to_gradio_3d_orientation
# stands it up but leaves the front facing -z (checked on four renders, 2026-12-03).
TSR_TO_GLTF = (
	(0.0, 0.0, 1.0),
	(1.0, 0.0, 0.0),
	(0.0, 1.0, 0.0),
)


def generate(model, image, device, resolution=MC_RESOLUTION):
	"""float32 NxNx3 plate image -> (verts Nx3 glTF frame, faces Mx3 outward, colors Nx3 0..1)."""
	import numpy as np
	import torch

	with torch.no_grad():
		scene_codes = model([image], device=str(device))
		mesh = model.extract_mesh(scene_codes, True, resolution=resolution)[0]
	verts = np.asarray(mesh.vertices, dtype=np.float64) @ np.asarray(TSR_TO_GLTF)
	faces = np.asarray(mesh.faces, dtype=np.int64)
	colors = np.asarray(mesh.visual.vertex_colors, dtype=np.float64)[:, :3] / 255.0
	if signed_volume(verts, faces) < 0:
		faces = faces[:, ::-1].copy()
	return verts, faces, colors


def signed_volume(verts, faces):
	"""Positive when the faces wind outward (the divergence sum)."""
	import numpy as np

	if len(faces) == 0:
		return 0.0
	a, b, c = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
	return float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6.0)
