"""A 3D model of a product from one photo: TRELLIS v1, as the GPU boxes make it.

The files under mesh/ are the boxes' own, copied byte for byte (test/studio-space-mesh.test.ts):
mesh/openreel_locked (the TrellisProductMesh node, trellis_v1.py, mesh_bake.py) and the four .mjs files the
box runs on the model afterwards. This module only puts them on this Space:

- the node runs here unchanged (the backdrop key, the plate, the crop, crack caps, decimation, the texture bake,
  the GLB), on the CPU, and only its model call (trellis_v1.generate) goes to the lent card (gpu_mesh). ZeroGPU
  bills the seconds inside that call, so unwrapping and baking the texture cost the visitor nothing;
- mesh/mesh-post.mjs runs the box's steps after the node with Node, as its own process.

microsoft/TRELLIS (MIT) and DINOv2 (Apache-2.0) at the commits the boxes pin; TRELLIS-image-large weights
(MIT). trellis_v1.py blocks nvdiffrast, diffoctreerast and diff-gaussian-rasterization (non-commercial) from
importing, and nothing here installs them.
"""

import spaces  # ZeroGPU: app.py imports it first, before torch

import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
MESH_DIR = os.path.join(HERE, "mesh")
VENDOR = os.path.join(HERE, "vendor")
# The boxes' pins (workers/ai-image-video/scripts/install-comfy.sh).
TRELLIS_REPO = ("https://github.com/microsoft/TRELLIS.git", "193e0502b5cb3eb5997ec457d5340e95d09b158e")
DINOV2_REPO = ("https://github.com/facebookresearch/dinov2.git", "85a24602099d397264d5b30461ad7f3bfd726ca1")
DINOV2_WEIGHTS = "https://dl.fbaipublicfiles.com/dinov2/dinov2_vitl14/dinov2_vitl14_reg4_pretrain.pth"
WEIGHTS_REPO = "microsoft/TRELLIS-image-large"
# The four models a mesh needs (trellis_v1.load_pipeline); the Gaussian and radiance-field decoders are never fetched.
WEIGHT_KEYS = ("sparse_structure_decoder", "sparse_structure_flow_model", "slat_flow_model", "slat_decoder_mesh")

# The box's own words (workers/ai-image-video/src/comfy-jobs.mjs). Positive wording only in the backdrop one:
# a "no background" prompt draws one.
PLAIN_BACKDROP_PROMPT = (
    "The same product, unchanged in shape, colour, label and size, centred on a seamless plain light grey studio backdrop, "
    "evenly lit, the whole product in view with clear space around it."
)
# For a product the key cannot tell from a light backdrop (trellis_v1.PaleProduct): white on white.
BLACK_BACKDROP_PROMPT = (
    "Replace the whole background, floor and shadow included, with one flat, solid, even black colour, edge to edge, "
    "like a cut-out pasted on black paper. The product stays exactly as it is: same place, same size, same shape, "
    "same label, same colours, its white parts pure white."
)
GLASS_STANDIN_PROMPT = (
    "Replace clear or see-through packaging with opaque frosted plastic of the same silhouette. Keep the printed label, cap, "
    "and outline. Do not show the background or contents through the container."
)
# A source still is sharpened first unless its long side is already this (upscale-job.mjs TRELLIS_SKIP_LONG).
TRELLIS_SKIP_LONG = 1536
UPSCALE_MAX_LONG = 3840
# The plate's subject brightness under which a flat result is tried once more on the other plate (buildTrellisMesh).
DARK_SUBJECT_MEDIAN = 80
MAX_CALL_S = 240
MESH_SEED = 42  # TrellisProductMesh's
STATE = {"ready": False, "error": None}

os.environ.setdefault("OPENREEL_TRELLIS_DIR", os.path.join(VENDOR, "TRELLIS"))
os.environ.setdefault("OPENREEL_DINOV2_DIR", os.path.join(VENDOR, "dinov2"))
# The node's "free the card" lines are for a box that keeps the model in its own process: here the model
# lives only inside the GPU call.
os.environ["OPENREEL_TRELLIS_KEEP_LOADED"] = "1"
# DINOv2 runs in float32, and xformers has no float32 attention for the ZeroGPU card (capability 12.0):
# its own switch gives it torch's attention. The fp16 TRELLIS models use xformers as on the boxes.
os.environ["XFORMERS_DISABLED"] = "1"

if MESH_DIR not in sys.path:
    sys.path.insert(0, MESH_DIR)


def still_scale(width, height):
    """stillScaleForTrellis: 4 times larger when that fits, else 2, else None (large enough, or too small to read)."""
    long = max(int(width or 0), int(height or 0))
    if long < 8 or long >= TRELLIS_SKIP_LONG:
        return None
    if long * 4 <= UPSCALE_MAX_LONG:
        return 4
    return 2 if long * 2 <= UPSCALE_MAX_LONG else None


def models_root(comfy_dir):
    return os.path.join(comfy_dir, "models")


def _pin_repo(url, dest, sha):
    if not os.path.isdir(os.path.join(dest, ".git")):
        shutil.rmtree(dest, ignore_errors=True)
        subprocess.run(["git", "clone", "-q", url, dest], check=True)
    subprocess.run(["git", "-C", dest, "checkout", "-q", "--detach", sha], check=True)
    subprocess.run(["git", "-C", dest, "submodule", "update", "-q", "--init", "--recursive"], check=True)


def setup(comfy_dir):
    """The pinned code and the weights, once, onto this Space's disk. Sets STATE; never raises."""
    from huggingface_hub import hf_hub_download

    try:
        t = time.time()
        os.makedirs(VENDOR, exist_ok=True)
        _pin_repo(TRELLIS_REPO[0], os.path.join(VENDOR, "TRELLIS"), TRELLIS_REPO[1])
        _pin_repo(DINOV2_REPO[0], os.path.join(VENDOR, "dinov2"), DINOV2_REPO[1])
        root = os.path.join(models_root(comfy_dir), "trellis")
        large = os.path.join(root, "TRELLIS-image-large")
        hf_hub_download(WEIGHTS_REPO, "pipeline.json", local_dir=large)
        with open(os.path.join(large, "pipeline.json"), encoding="utf-8") as f:
            models = json.load(f)["args"]["models"]
        for key in WEIGHT_KEYS:
            for ext in (".json", ".safetensors"):
                hf_hub_download(WEIGHTS_REPO, models[key] + ext, local_dir=large)
        dino = os.path.join(root, "dinov2_vitl14_reg4_pretrain.pth")
        if not os.path.isfile(dino):
            urllib.request.urlretrieve(DINOV2_WEIGHTS, dino + ".part")
            os.replace(dino + ".part", dino)
        STATE.update(ready=True, error=None, seconds=round(time.time() - t, 1), root=models_root(comfy_dir))
    except Exception as err:  # noqa: BLE001
        STATE.update(ready=False, error=str(err)[-300:])
        print(f"[studio] TRELLIS setup failed: {err}", flush=True)
    return STATE


# ── the box's node, with its one model call sent to the card ─────────────────────────────────────────────

_LOCAL = threading.local()
_REAL = {}
_NODES = None


class _NeedsCard(Exception):
    """Raised in place of the model call on the first pass: carries the picture the model is to see."""

    def __init__(self, cond, seed):
        super().__init__("needs the card")
        self.cond = cond
        self.seed = seed


def _nodes():
    """mesh/openreel_locked, loaded once, with trellis_v1's two model functions answered from here."""
    global _NODES
    if _NODES is None:
        import openreel_locked.nodes as nodes
        from openreel_locked import trellis_v1

        _REAL["load_pipeline"] = trellis_v1.load_pipeline
        _REAL["generate"] = trellis_v1.generate

        def load_pipeline(_models_root, _device):
            return None  # the model is loaded inside the GPU call

        def generate(_pipe, image, seed=MESH_SEED):
            arrays = getattr(_LOCAL, "arrays", None)
            if arrays is None:
                raise _NeedsCard(image, seed)
            return arrays

        trellis_v1.load_pipeline = load_pipeline
        trellis_v1.generate = generate
        _NODES = nodes
    return _NODES


def _tensor(path):
    import numpy as np
    import torch
    from PIL import Image

    rgb = np.asarray(Image.open(path).convert("RGB"), np.float32) / 255.0
    return torch.from_numpy(rgb)[None]


def _node(plate):
    node = _nodes().TrellisProductMesh()
    node._plate_override = str(plate or "").strip().lower()
    node._plate_stats = None
    return node


def has_plain_backdrop(path):
    """Whether the node can key the subject off this still's backdrop (trellis_v1.backdrop_mask)."""
    import numpy as np
    from PIL import Image

    from openreel_locked import trellis_v1

    try:
        trellis_v1.backdrop_mask(np.asarray(Image.open(path).convert("RGB"), np.float32) / 255.0)
        return True
    except trellis_v1.NoPlainBackdrop:
        return False


def is_pale_product(path):
    """Whether the key would let go of much of the product: white on a light backdrop (trellis_v1.check_whole)."""
    import numpy as np
    from PIL import Image

    from openreel_locked import trellis_v1

    rgb = np.asarray(Image.open(path).convert("RGB"), np.float32) / 255.0
    try:
        trellis_v1.check_whole(rgb, trellis_v1.backdrop_mask(rgb))
        return False
    except trellis_v1.PaleProduct:
        return True
    except trellis_v1.NoPlainBackdrop:
        return False


def conditioned(path, plate=""):
    """The node's first half: the 518² picture the model sees. Raises trellis_v1.NoPlainBackdrop."""
    _LOCAL.arrays = None
    try:
        _node(plate)._generate(_tensor(path), watertight=True, character=False)
    except _NeedsCard as need:
        return need.cond, need.seed
    raise RuntimeError("the mesh node never asked for its model")


def build_glb(path, plate, arrays, dest):
    """The node's second half, on the CPU: floaters, crack caps, decimation, the texture bake, the GLB at dest."""
    node = _node(plate)
    _LOCAL.arrays = arrays
    try:
        mesh = node._generate(_tensor(path), watertight=True, character=False)
    finally:
        _LOCAL.arrays = None
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    mesh.export(dest, include_normals=True)
    node._stamp_plate(dest)
    return dest


def _mesh_duration(cond, seed, gpu_s):
    return int(max(20, min(MAX_CALL_S, gpu_s)))


@spaces.GPU(duration=_mesh_duration)
def gpu_mesh(cond, seed, gpu_s):
    """The model call on the lent card: load the four models, make the mesh. Returns (verts, faces, colors, seconds)."""
    import gc

    import torch

    _nodes()
    from openreel_locked import trellis_v1

    t = time.time()
    try:
        pipe = _REAL["load_pipeline"](STATE["root"], torch.device("cuda"))
        verts, faces, colors = _REAL["generate"](pipe, cond, seed=seed)
    finally:
        trellis_v1.unload()
        gc.collect()
        torch.cuda.empty_cache()
    return verts, faces, colors, round(time.time() - t, 1)


def post(op, source, dest, node_exe):
    """mesh/mesh-post.mjs: `solidify` or `finish`. Returns what it printed, as a dict."""
    done = subprocess.run([node_exe, os.path.join(MESH_DIR, "mesh-post.mjs"), op, source, dest],
                          capture_output=True, text=True, timeout=300, check=False)
    if done.returncode != 0 or not os.path.isfile(dest):
        raise RuntimeError((done.stderr or done.stdout or "mesh-post.mjs failed").strip()[-400:])
    return json.loads(done.stdout.strip().splitlines()[-1] or "{}")
