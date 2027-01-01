"""
Action Editor Studio on ZeroGPU.

Runs on Hugging Face ZeroGPU with each visitor's own GPU time: a PRO account
gets 40 minutes a day, a free account a few minutes. The node graphs are the
ones Action Editor's ComfyUI machines run. ComfyUI runs inside this process.

Images: Qwen-Image, FLUX.2 klein 4B, Qwen Image Edit 2511.
Video:  Wan 2.2 A14B image to video (from text: klein draws the first frame), Wan 2.2 TI2V 5B.
Talking: Wan 2.2 S2V 14B, a still and speech make a talking clip.
Street interview: two people and a place, a script, a voice per person.

Long work is split so that each GPU call stays short:
- a video longer than one clip is drawn in segments of 2.5 s or 5 s, each
  segment starting from the last frame of the one before;
- a talking clip is drawn in chunks, each chunk extending the one before,
  and a slow chunk can be split into several calls by its sampler steps.
Each piece is one GPU call. ZeroGPU charges the seconds a call uses.

The picture and video models are Apache-2.0; TRELLIS (a product's 3D model) and
Chatterbox (a cloned voice, voice_clone.py) are MIT. Speech is Kokoro-82M (Apache-2.0)
on the CPU, with no eSpeak: a word missing from Kokoro's dictionary is skipped.
"""

import spaces  # first: ZeroGPU patches torch before anything imports it

import asyncio
import contextvars
import glob
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import types
import uuid

import gradio as gr
from huggingface_hub import HfApi, hf_hub_download

import blender as BLENDER
import product_mesh as MESH
import voice_clone as VOICE
from look import CSS as LOOK_CSS
from look import HEAD as LOOK_HEAD
from look import theme as look_theme

# The page's words in Action Editor's languages (en, es, fr, it, pt, hi, ja, zh), keyed by id: Gradio translates them in
# the browser, following the visitor's language (or the one picked in the page's Settings). Choices show translated
# words but keep their English values, which the code and the API compare. test/space-page-text.test.ts checks the
# file: every language has every key, and every T("…") here is one of them.
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "i18n.json"), encoding="utf-8") as _f:
    TEXT = json.load(_f)
T = gr.I18n(**TEXT)


def label_text(c, i):
    """An input's label in English, for settings.json (a translated label is a key, not text)."""
    label = getattr(c, "label", None)
    key = getattr(label, "key", None)
    return TEXT["en"].get(key, key) if key else (label or f"input {i + 1}")


CHOICE_KEYS = {}  # a choice's English words -> its key, for translate_choices


def tchoices(*pairs):
    """Choices for a Radio or Dropdown: (translation key, English value) pairs. Gradio does not translate choices in the
    browser, so they start in English and translate_choices swaps in the visitor's language when the page loads."""
    out = []
    for k, v in pairs:
        CHOICE_KEYS[TEXT["en"][k]] = k
        out.append((TEXT["en"][k], v))
    return out


def lang_choices():
    """The script-language picker: Detect (translated), then each language by its own name."""
    return tchoices(("ae_lang_auto", "auto")) + [(name, code) for code, name in LANG_NAMES.items()]


def developed_by(lang="en"):
    """The footer in a language (its words are i18n.json keys; braces in the SVG paths are not format fields)."""
    t = TEXT[lang]
    return (DEVELOPED_BY.replace("{developed_by}", t["ae_developed_by"]).replace("{book_call}", t["ae_book_call"])
            .replace("{email}", t["ae_email_support"]))


# Gradio's sign-in button in the visitor's language. Gradio's own button tells "sign in" from "sign out" by comparing
# its text with the English label, so a translated label would send a click to /logout: the click accepts the label in
# every language. The methods are swapped on gr.LoginButton itself: a subclass would be a custom component, whose
# missing frontend makes the whole page answer 500 (seen 2026-12-07).
def _login_activate(self):
    from gradio.components.login_button import _js_handle_redirect

    labels = json.dumps(sorted({TEXT[lang]["ae_sign_in_hf"] for lang in TEXT}), ensure_ascii=False)
    js = _js_handle_redirect.replace("buttonValue === BUTTON_DEFAULT_VALUE", f"{labels}.includes(buttonValue)")
    assert js != _js_handle_redirect, "Gradio's login button script changed"
    self.click(fn=None, inputs=[self], outputs=None, js=js.replace("REDIRECT_URL", self.page))
    self.attach_load_event(self._check_login_status, None)


def _login_status(self, request: gr.Request):
    """Gradio's own check (gradio/components/login_button.py, 5.49.1), with the label in the visitor's language. (A
    LoginButton made inside a request has no .value to read back, so the check is done here, not wrapped.)"""
    t = TEXT[page_lang(request)]
    session = getattr(request, "session", None) or getattr(getattr(request, "request", None), "session", None)
    info = session.get("oauth_info") if session is not None and "oauth_info" in session else None
    if info and info.get("expires_at") is not None and info["expires_at"] < time.time():
        session.pop("oauth_info", None)  # expired: signed out, as Gradio does
        info = None
    if not info:
        return gr.LoginButton(t["ae_sign_in_hf"], interactive=True)
    return gr.LoginButton(f"{t['ae_sign_out']} ({info['userinfo']['preferred_username']})", interactive=True)


gr.LoginButton.activate = _login_activate
gr.LoginButton._check_login_status = _login_status


MD_KEYS = []  # (Markdown block, key): Gradio 5.49 shows a translated Markdown in English, so the page load sends it


def tmd(text, **kw):
    """A Markdown block of translated text (a T() of a key): English at first, the browser's language once the page loads."""
    box = gr.Markdown(TEXT["en"][text.key], **kw)
    MD_KEYS.append((box, text.key))
    return box


def page_lang(request):
    """The visitor's language from the browser's Accept-Language, if the page has it, else English."""
    header = (getattr(request, "headers", None) or {}).get("accept-language", "") if request else ""
    for part in header.split(","):
        code = part.split(";")[0].strip().lower().split("-")[0]
        if code in TEXT:
            return code
    return "en"

# Messages the studio writes while it works (estimates, job and piece status, bucket notes, errors): messages.json holds
# each English text in the other languages, with the same {parts}. Every page handler calls hear(request) first, so
# say() answers in the browser's language; API calls stay in English (their status is read by programs).
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "messages.json"), encoding="utf-8") as _f:
    MESSAGES = json.load(_f)
LANG = contextvars.ContextVar("lang", default="en")


def hear(request):
    """Answer this request in its browser's language (English with no request: the API)."""
    LANG.set(page_lang(request) if request is not None else "en")


def say(text, **parts):
    """text (an English template from messages.json) in the current request's language, with its {parts} filled in."""
    return MESSAGES.get(LANG.get(), {}).get(text, text).format(**parts)


logging.basicConfig(level=logging.INFO, format="[studio] %(message)s")
log = logging.getLogger("studio")

ROOT = os.path.dirname(os.path.abspath(__file__))
COMFY = os.path.join(ROOT, "ComfyUI")
COMFY_SHA = "8c0b9b2e2c908dc4c708eae46b65b08ee90a9d6a"
BOOT = {}


def _space_has_gpu():
    """A ZeroGPU Space (the card is attached inside each @spaces.GPU call, so torch sees none out here) or a Space
    with its own GPU. Without one the Space starts with no models (they come to ~131 GB, a CPU Space has 50 GB of
    disk) and only sharpens, on its CPU."""
    if os.environ.get("SPACES_ZERO_GPU"):
        return True
    import torch

    return torch.cuda.is_available()


HAS_GPU = _space_has_gpu()
BOOT["gpu"] = HAS_GPU

WAN22 = ("Comfy-Org/Wan_2.2_ComfyUI_Repackaged", "5df3a4a3ed0628002308022198249dbbbd045d09")
QWEN_IMAGE = ("Comfy-Org/Qwen-Image_ComfyUI", "1f12b17be14c89b026c51a91d67c32f84bb047bc")
WAN_LORAS = ("lightx2v/Wan2.2-Distill-Loras", "57adea585d1d21085e2dfc91ce3c7b646cdd9345")


def _w22(path, folder):
    return (WAN22[0], WAN22[1], "split_files/" + path, folder, os.path.basename(path))


def _wl(name):
    return (WAN_LORAS[0], WAN_LORAS[1], name, "loras", name)


# repo, revision, file in repo, ComfyUI models folder, name there
MODELS = [
    # FLUX.2 klein 4B
    ("black-forest-labs/FLUX.2-klein-4b-fp8", "5b4408e59397a4a37ccb46afe426d8ed86379441",
     "flux-2-klein-4b-fp8.safetensors", "diffusion_models", "flux-2-klein-4b-fp8.safetensors"),
    ("Comfy-Org/z_image_turbo", "6fc90a3b1b653e935a0d175e260736de25b84df5",
     "split_files/text_encoders/qwen_3_4b.safetensors", "text_encoders", "qwen_3_4b.safetensors"),
    ("Comfy-Org/flux2-klein-4B", "5b3abca5c0dc1ecd4eaf3340868d09063fc1c965",
     "split_files/vae/flux2-vae.safetensors", "vae", "flux2-vae.safetensors"),
    # Qwen-Image (text to image) and Qwen Image Edit 2511, each with lightx2v's 4-step Lightning LoRA
    (QWEN_IMAGE[0], QWEN_IMAGE[1], "split_files/diffusion_models/qwen_image_fp8_e4m3fn.safetensors",
     "diffusion_models", "qwen_image_fp8_e4m3fn.safetensors"),
    ("lightx2v/Qwen-Image-Lightning", "d468c534b360e0754c6bf9e38ed49e1e09cd2e2a",
     "Qwen-Image-fp8-e4m3fn-Lightning-4steps-V1.0-bf16.safetensors", "loras",
     "Qwen-Image-fp8-e4m3fn-Lightning-4steps-V1.0-bf16.safetensors"),
    ("Comfy-Org/Qwen-Image-Edit_ComfyUI", "f68ace85e60b4a02a323e394253731947657b7d2",
     "split_files/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors", "diffusion_models",
     "qwen_image_edit_2511_fp8mixed.safetensors"),
    ("lightx2v/Qwen-Image-Edit-2511-Lightning", "107d238d68b8387e32843d0b4a2e24ceb0d3ad86",
     "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors", "loras",
     "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors"),
    (QWEN_IMAGE[0], QWEN_IMAGE[1], "split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
     "text_encoders", "qwen_2.5_vl_7b_fp8_scaled.safetensors"),
    (QWEN_IMAGE[0], QWEN_IMAGE[1], "split_files/vae/qwen_image_vae.safetensors", "vae", "qwen_image_vae.safetensors"),
    # Wan 2.2: shared text encoder and VAEs
    _w22("text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors", "text_encoders"),
    _w22("vae/wan_2.1_vae.safetensors", "vae"),
    _w22("vae/wan2.2_vae.safetensors", "vae"),
    # Wan 2.2 TI2V 5B
    _w22("diffusion_models/wan2.2_ti2v_5B_fp16.safetensors", "diffusion_models"),
    # Wan 2.2 A14B image to video + 4-step pair
    _w22("diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors", "diffusion_models"),
    _w22("diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors", "diffusion_models"),
    _wl("wan2.2_i2v_A14b_high_noise_lora_rank64_lightx2v_4step_1022.safetensors"),
    _wl("wan2.2_i2v_A14b_low_noise_lora_rank64_lightx2v_4step_1022.safetensors"),
    # No Wan A14B text-to-video pair: a Space has 150 GB and every model here comes to ~131 GB (the cloned voice
    # and its libraries, voice_clone.py, to 4 GB more).
    # Text to video with A14B draws the first frame with klein, then animates it.
    # Wan 2.2 S2V 14B + its audio encoder, and lightx2v's step/CFG distill LoRA for the fast mode
    _w22("diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors", "diffusion_models"),
    _w22("audio_encoders/wav2vec2_large_english_fp16.safetensors", "audio_encoders"),
    ("lightx2v/Wan2.1-I2V-14B-480P-StepDistill-CfgDistill-Lightx2v", "9bedb7ceaf40d43b47d892382612ff157ca15c52",
     "loras/Wan21_I2V_14B_lightx2v_cfg_step_distill_lora_rank64.safetensors", "loras",
     "Wan21_I2V_14B_lightx2v_cfg_step_distill_lora_rank64.safetensors"),
]


def setup():
    t = time.time()
    if not os.path.exists(os.path.join(COMFY, "main.py")):
        subprocess.run(["git", "clone", "--filter=blob:none", "https://github.com/comfyanonymous/ComfyUI.git", COMFY], check=True)
        subprocess.run(["git", "-C", COMFY, "checkout", "-q", COMFY_SHA], check=True)
    BOOT["clone_s"] = round(time.time() - t, 1)
    # Kokoro without eSpeak: both packages without their dependencies, whose
    # English extra pulls in the eSpeak library (GPL). requirements.txt has the rest.
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-deps", "kokoro==0.9.4", "misaki==0.9.4"], check=False)
    t = time.time()
    BOOT["model_errors"] = {}
    for repo, rev, path, folder, name in MODELS if HAS_GPU else []:
        try:
            src = hf_hub_download(repo_id=repo, filename=path, revision=rev)
        except Exception as err:  # noqa: BLE001
            BOOT["model_errors"][name] = str(err)[-300:]
            log.error("model failed: %s: %s", name, err)
            continue
        dest_dir = os.path.join(COMFY, "models", folder)
        os.makedirs(dest_dir, exist_ok=True)
        dest = os.path.join(dest_dir, name)
        if not os.path.exists(dest):
            os.symlink(src, dest)
    BOOT["models_s"] = round(time.time() - t, 1)


# The cloned-voice engine (voice_clone.py), where there is a card to run it: in the background, beside the models, so
# that it is ready about when they are.
if HAS_GPU:
    VOICE.start_setup()
    BOOT["voice"] = VOICE.STATE
setup()
# Rooms and object bakes run Blender on this Space's CPU (blender.py): it downloads in the background.
BLENDER.start_download()
BOOT["blender"] = BLENDER.STATE
# A product's 3D model (TRELLIS v1, product_mesh.py): its pinned code and weights, where there is a card to run it.
if HAS_GPU:
    BOOT["mesh"] = MESH.setup(COMFY)

sys.path.insert(0, COMFY)
os.chdir(COMFY)


def _patch_device_properties():
    """Outside a GPU call ZeroGPU answers get_device_properties without is_integrated, which ComfyUI reads at import."""
    import torch

    real = torch.cuda.get_device_properties

    def props(*a, **k):
        p = real(*a, **k)
        if not hasattr(p, "is_integrated"):
            try:
                p.is_integrated = False
            except Exception:  # noqa: BLE001
                pass
        return p

    torch.cuda.get_device_properties = props


if HAS_GPU:
    _patch_device_properties()

import comfy.options  # noqa: E402

comfy.options.enable_args_parsing()
_ARGV = sys.argv
sys.argv = [
    _ARGV[0],
    "--disable-async-offload",
    "--disable-pinned-memory",
    "--disable-dynamic-vram",
    "--disable-cuda-malloc",
    "--disable-nvml-pressure",
    "--disable-all-custom-nodes",
    # xformers is installed for TRELLIS (product_mesh.py) alone: ComfyUI would take it for every model's attention,
    # and it has no float32 attention for the ZeroGPU card. ComfyUI keeps torch's own, as before.
    "--disable-xformers",
    "--gpu-only" if HAS_GPU else "--cpu",
    "--cache-none",
    # No prompt or workflow written inside the pictures and videos it saves: a shared file would carry it.
    "--disable-metadata",
]
import comfy.cli_args  # noqa: E402,F401

sys.argv = _ARGV
COMFY_MODULES = {}


def load_comfy():
    if COMFY_MODULES:
        return COMFY_MODULES
    import execution  # noqa: E402
    import folder_paths  # noqa: E402
    import nodes  # noqa: E402

    asyncio.run(nodes.init_extra_nodes(init_custom_nodes=False, init_api_nodes=False))
    COMFY_MODULES.update(execution=execution, folder_paths=folder_paths, nodes=nodes)
    return COMFY_MODULES


load_comfy()


def _patch_latent_concat():
    """A talking clip's later chunks join the chunks so far (LoadLatent: on the CPU) to the one just
    sampled (on the GPU); ComfyUI's LatentConcat expects both on one device. Move the earlier ones over."""
    cls = COMFY_MODULES["nodes"].NODE_CLASS_MAPPINGS.get("LatentConcat")
    if cls is None or getattr(cls, "_studio_patched", False):
        return
    orig = cls.execute.__func__ if hasattr(cls.execute, "__func__") else cls.execute

    def execute(c, *args, **kwargs):
        names = ("samples1", "samples2")
        vals = list(args[:2]) + [kwargs.get(n) for n in names[len(args[:2]):]]
        s1, s2 = vals[0], vals[1]
        if s1 is not None and s2 is not None:
            dev = s2["samples"].device
            s1 = {**s1, "samples": s1["samples"].to(dev)}
            if len(args) >= 1:
                args = (s1,) + tuple(args[1:])
            else:
                kwargs["samples1"] = s1
        return orig(c, *args, **kwargs)

    cls.execute = classmethod(execute)
    cls._studio_patched = True


_patch_latent_concat()
OUT = COMFY_MODULES["folder_paths"].get_output_directory()
INP = COMFY_MODULES["folder_paths"].get_input_directory()
os.makedirs(os.path.join(OUT, "zg"), exist_ok=True)
os.makedirs(INP, exist_ok=True)
log.info("boot: %s", json.dumps(BOOT))
try:
    import huggingface_hub as _hfh

    log.info("huggingface_hub %s (buckets: %s)", _hfh.__version__, hasattr(HfApi, "batch_bucket_files"))
except Exception:  # noqa: BLE001
    pass


class Server:
    client_id = None
    last_node_id = None
    sockets_metadata = {}

    def send_sync(self, event, data, sid=None):
        pass

    def queue_updated(self):
        pass


# ── GPU ─────────────────────────────────────────────────────────────────────

MAX_CALL_S = 240  # the longest single GPU call this Space asks ZeroGPU for


def _gpu_duration(graph, outputs, gpu_s):
    return int(max(20, min(MAX_CALL_S, gpu_s)))


def _mem(tag):
    """RAM of this process and its container, and what torch holds on the card, in GB, to the log."""
    try:
        import psutil
        import torch

        rss = psutil.Process().memory_info().rss / 1e9
        cg = None
        for f in ("/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"):
            if os.path.exists(f):
                cg = int(open(f).read().strip()) / 1e9
                break
        cuda = torch.cuda.memory_allocated() / 1e9 if torch.cuda.is_available() else 0
        print(f"[studio] mem {tag}: rss {rss:.1f} GB, container {cg if cg is None else round(cg, 1)} GB, cuda {cuda:.1f} GB", flush=True)
    except Exception as err:  # noqa: BLE001
        print(f"[studio] mem {tag}: {err}", flush=True)


def _execute(graph, outputs):
    ex = COMFY_MODULES["execution"]
    e = ex.PromptExecutor(Server(), cache_type=ex.CacheType.NONE, cache_args={"lru": 0, "ram": 0, "ram_inactive": 0})
    e.execute(graph, str(uuid.uuid4()), {}, outputs)
    return e.success, e.status_messages[-3:]


class GraphFailed(Exception):
    """A ComfyUI graph that ran and failed: not worth retrying."""


@spaces.GPU(duration=_gpu_duration)
def gpu_graph(graph, outputs, gpu_s):
    """Run one ComfyUI graph on the lent card. Returns the seconds it took."""
    import gc

    import comfy.model_management as mm
    import torch

    _mem("start")
    t = time.time()
    try:
        ok, status = _execute(graph, outputs)
    finally:
        # ZeroGPU keeps a call's CUDA tensors in RAM until the next call, and ComfyUI keeps
        # loaded models for the next prompt. Models differ from call to call here, so kept
        # ones pile up past the container's RAM (99 GB): the executor is gone by now (it
        # lived in _execute), so dropping ComfyUI's list frees the weights.
        mm.unload_all_models()
        mm.current_loaded_models.clear()
        gc.collect()
        torch.cuda.empty_cache()
        _mem("end")
    if not ok:
        print("[studio] graph failed: " + json.dumps(status, default=str)[-2000:], flush=True)
        raise GraphFailed("ComfyUI failed: " + json.dumps(status, default=str)[-2000:])
    return round(time.time() - t, 1)


class Stopped(Exception):
    """A run stopped between GPU calls: by Stop, or by its budget. kept: what was done is in the last output."""

    def __init__(self, message, kept=False):
        super().__init__(message)
        self.kept = kept


class OutOfMinutes(Exception):
    """ZeroGPU refused a call: the visitor's GPU minutes are used up (or the call needs more than is left).
    anonymous: refused because this browser is not signed in to Hugging Face (the short anonymous limit)."""

    def __init__(self, message, anonymous=False):
        super().__init__(message)
        self.anonymous = anonymous


class NextStep:
    """Yielded by a job whose preparations may take long: its GPU call then comes with a request of its own. The token
    that says whose minutes pay is the request's, and lasts about two minutes."""


class Waiting:
    """Yielded by a job whose next GPU call was refused for lack of minutes: the job pauses there, and the
    same call runs again on Resume."""

    def __init__(self, message, anonymous=False):
        self.message = message
        self.anonymous = anonymous


class Run:
    """One button press: a job id for its files, and the GPU seconds it has used."""

    def __init__(self, budget_min=None):
        self.id = uuid.uuid4().hex[:10]
        self.used = 0.0
        self.calls = 0
        self.budget_s = float(budget_min) * 60 if budget_min else None
        self.log = []
        self.stop = False  # set by Stop: the next GPU call raises Stopped instead of running

    def prefix(self, step):
        return f"zg/{self.id}_{step}"

    def gpu(self, graph, outputs, estimate_s, step, force=False, call=None):
        """force: the call that saves what a stopped run has done (it runs past Stop and the budget).
        call: a GPU function of its own instead of a ComfyUI graph, given the reservation in seconds (the upscaler)."""
        if not force and self.stop:
            raise Stopped(say("Stopped."))
        if not force and self.budget_s is not None and self.used + estimate_s * 0.6 > self.budget_s:
            raise Stopped(say("Stopped: this run has used {used} of its {budget} GPU minutes.",
                              used=f"{self.used / 60:.1f}", budget=f"{self.budget_s / 60:.0f}"))
        # A reservation is a hard limit: a call past it is cut off. Loading weights from this
        # Space's disk takes up to ~60 s when they are not in the file cache (Qwen edit: 50 s),
        # so every reservation carries that. ZeroGPU charges the seconds used, not reserved.
        reserve = min(MAX_CALL_S, int(estimate_s * 1.3 + 75))
        for attempt in range(3):
            try:
                took = call(reserve) if call else gpu_graph(graph, outputs, reserve)
                break
            except gr.Error:
                raise
            except Exception as err:  # noqa: BLE001
                msg = str(err)
                if "larger than the maximum allowed" in msg or "IllegalDuration" in type(err).__name__:
                    # Not signed in to Hugging Face in this browser (or not PRO): ZeroGPU caps each call short.
                    raise OutOfMinutes(say(NOT_SIGNED_IN) + " " + msg[-200:], anonymous=True) from err
                if "quota" in msg.lower() or "GPU" in msg and "exceed" in msg.lower():
                    raise OutOfMinutes(say("Your ZeroGPU time is used up, or this call asks for more than is left.") + " " + msg[-300:]) from err
                # ZeroGPU sometimes hands out a card its worker cannot open ("No CUDA GPUs are
                # available" in worker_init, reported here only as "RuntimeError"). Our own graph
                # failures raise GraphFailed, so a bare RuntimeError is the platform: ask again.
                if type(err).__name__ == "ZeroGPUTaskException" and msg.strip() == "RuntimeError" and attempt < 2:
                    log.warning("%s: ZeroGPU worker failed to start (%s), retrying", step, msg)
                    time.sleep(5)
                    continue
                raise
        self.used += took
        self.calls += 1
        self.log.append(f"{step}: {took:.0f} s")
        return took

    def gpu_wait(self, graph, outputs, estimate_s, step, force=False, call=None):
        """run.gpu inside a job (yield from it): out of minutes, the job yields Waiting and pauses here;
        Resume tries the same call again. Returns the seconds the call took."""
        while True:
            try:
                return self.gpu(graph, outputs, estimate_s, step, force=force, call=call)
            except OutOfMinutes as err:
                yield Waiting(f"{err} (before {step})", anonymous=err.anonymous)

    def summary(self):
        # A Space with no GPU runs its calls on the CPU: the same count, under its own name.
        words = "GPU used: {secs} s ({mins} min) in {calls} calls" if HAS_GPU else "CPU time: {secs} s ({mins} min) in {calls} calls"
        return say(words, secs=f"{self.used:.0f}", mins=f"{self.used / 60:.1f}", calls=self.calls)


def files(prefix, ext=""):
    found = sorted(glob.glob(os.path.join(OUT, prefix + "*" + ext)), key=os.path.getmtime)
    if not found:
        raise RuntimeError(f"No output for {prefix}")
    return found


def stage(path, ext=None):
    """Copy a file into ComfyUI's input folder; returns its name there."""
    if not path:
        raise gr.Error(say("A picture is missing."))
    ext = ext or os.path.splitext(path)[1] or ".png"
    name = "zg_" + uuid.uuid4().hex[:10] + ext
    shutil.copy(path, os.path.join(INP, name))
    return name


def snap16(n):
    return max(16, int(round(n / 16)) * 16)


# ── graphs ──────────────────────────────────────────────────────────────────

def klein_graph(text, seed, w, h, prefix, refs=()):
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "flux-2-klein-4b-fp8.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_3_4b.safetensors", "type": "flux2", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "flux2-vae.safetensors"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": text}},
        "5": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}},
        "13": {"class_type": "EmptyFlux2LatentImage", "inputs": {"width": w, "height": h, "batch_size": 1}},
        "14": {"class_type": "Flux2Scheduler", "inputs": {"steps": 4, "width": w, "height": h}},
        "15": {"class_type": "RandomNoise", "inputs": {"noise_seed": seed}},
        "16": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler"}},
        "18": {"class_type": "VAEDecode", "inputs": {"samples": ["17", 0], "vae": ["3", 0]}},
        "19": {"class_type": "SaveImage", "inputs": {"filename_prefix": prefix, "images": ["18", 0]}},
    }
    pos, neg = ["4", 0], ["5", 0]
    for i, name in enumerate(refs):
        b = 100 + i * 10
        g[str(b)] = {"class_type": "LoadImage", "inputs": {"image": name}}
        g[str(b + 1)] = {"class_type": "ImageScaleToTotalPixels", "inputs": {"image": [str(b), 0], "upscale_method": "lanczos", "megapixels": 1.0, "resolution_steps": 16}}
        g[str(b + 2)] = {"class_type": "VAEEncode", "inputs": {"pixels": [str(b + 1), 0], "vae": ["3", 0]}}
        g[str(b + 3)] = {"class_type": "ReferenceLatent", "inputs": {"conditioning": pos, "latent": [str(b + 2), 0]}}
        g[str(b + 4)] = {"class_type": "ReferenceLatent", "inputs": {"conditioning": neg, "latent": [str(b + 2), 0]}}
        pos, neg = [str(b + 3), 0], [str(b + 4), 0]
    g["12"] = {"class_type": "CFGGuider", "inputs": {"model": ["1", 0], "positive": pos, "negative": neg, "cfg": 1}}
    g["17"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["15", 0], "guider": ["12", 0], "sampler": ["16", 0], "sigmas": ["14", 0], "latent_image": ["13", 0]}}
    return g, ["19"]


def qwen_t2i_graph(text, negative, seed, w, h, prefix):
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "qwen_image_fp8_e4m3fn.safetensors", "weight_dtype": "default"}},
        "11": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": "Qwen-Image-fp8-e4m3fn-Lightning-4steps-V1.0-bf16.safetensors", "strength_model": 1.0}},
        "2": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["11", 0], "shift": 3.1}},
        "3": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_2.5_vl_7b_fp8_scaled.safetensors", "type": "qwen_image", "device": "default"}},
        "4": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_vae.safetensors"}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"text": text, "clip": ["3", 0]}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"text": negative or "", "clip": ["3", 0]}},
        "7": {"class_type": "EmptySD3LatentImage", "inputs": {"width": w, "height": h, "batch_size": 1}},
        "8": {"class_type": "KSampler", "inputs": {"seed": seed, "steps": 4, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0,
                                                   "model": ["2", 0], "positive": ["5", 0], "negative": ["6", 0], "latent_image": ["7", 0]}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["4", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"filename_prefix": prefix, "images": ["9", 0]}},
    }
    return g, ["10"]


def qwen_edit_graph(image_names, text, seed, prefix, megapixels=1.0, size=None):
    """Qwen Image Edit 2511 on up to 3 pictures. Without a size it draws over picture 1 (its shape); with (w, h) it
    starts from an empty picture that size, the pictures still guiding it as references."""
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "qwen_image_edit_2511_fp8mixed.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors", "strength_model": 1.0}},
        "3": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["2", 0], "shift": 3.1}},
        "4": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_2.5_vl_7b_fp8_scaled.safetensors", "type": "qwen_image", "device": "default"}},
        "5": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_vae.safetensors"}},
    }
    pos = {"clip": ["4", 0], "vae": ["5", 0], "prompt": text}
    neg = {"clip": ["4", 0], "vae": ["5", 0], "prompt": ""}
    for i, name in enumerate(image_names[:3]):
        b = 30 + i * 2
        g[str(b)] = {"class_type": "LoadImage", "inputs": {"image": name}}
        g[str(b + 1)] = {"class_type": "ImageScaleToTotalPixels", "inputs": {"image": [str(b), 0], "upscale_method": "lanczos", "megapixels": megapixels if i == 0 else 1.0, "resolution_steps": 16}}
        pos[f"image{i + 1}"] = [str(b + 1), 0]
        neg[f"image{i + 1}"] = [str(b + 1), 0]
    g["8"] = {"class_type": "TextEncodeQwenImageEditPlus", "inputs": pos}
    g["9"] = {"class_type": "TextEncodeQwenImageEditPlus", "inputs": neg}
    g["20"] = {"class_type": "FluxKontextMultiReferenceLatentMethod", "inputs": {"conditioning": ["8", 0], "reference_latents_method": "index_timestep_zero"}}
    g["21"] = {"class_type": "FluxKontextMultiReferenceLatentMethod", "inputs": {"conditioning": ["9", 0], "reference_latents_method": "index_timestep_zero"}}
    if size:
        g["10"] = {"class_type": "EmptySD3LatentImage", "inputs": {"width": size[0], "height": size[1], "batch_size": 1}}
    else:
        g["10"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["31", 0], "vae": ["5", 0]}}
    g["11"] = {"class_type": "KSampler", "inputs": {"model": ["3", 0], "positive": ["20", 0], "negative": ["21", 0], "latent_image": ["10", 0],
                                                    "seed": seed, "steps": 4, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0}}
    g["12"] = {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["5", 0]}}
    g["13"] = {"class_type": "SaveImage", "inputs": {"images": ["12", 0], "filename_prefix": prefix}}
    return g, ["13"]


WAN_NEG = ("blurry, morphing, extra limbs, distorted face, watermark, text, low quality, jitter, "
           "morphing clothes, melting feet, extra fingers")


def _video_tail(g, images, frames, prefix, skip_first, fps=16, audio=None):
    """Save the clip (without its first frame when it continues a segment) and its last frame."""
    src = images
    if skip_first:
        g["90"] = {"class_type": "ImageFromBatch", "inputs": {"image": images, "batch_index": 1, "length": frames - 1}}
        src = ["90", 0]
    g["91"] = {"class_type": "CreateVideo", "inputs": {"images": src, "fps": fps}}
    if audio:
        g["91"]["inputs"]["audio"] = audio
    g["92"] = {"class_type": "SaveVideo", "inputs": {"video": ["91", 0], "filename_prefix": prefix, "format": "auto", "codec": "auto"}}
    g["93"] = {"class_type": "ImageFromBatch", "inputs": {"image": images, "batch_index": frames - 1, "length": 1}}
    g["94"] = {"class_type": "SaveImage", "inputs": {"images": ["93", 0], "filename_prefix": prefix + "_last"}}
    return ["92", "94"]


def wan14_graph(mode, text, seed, w, h, frames, prefix, start_name=None, skip_first=False, end_name=None):
    """Wan 2.2 A14B, two experts, lightx2v 4-step pair, cfg 1, shift 8, euler (sharper than dpmpp_2m_sde here).
    end_name (with start_name): the clip also ends on that picture (WanFirstLastFrameToVideo, the same i2v experts)."""
    kind = "i2v" if start_name else "t2v"
    lora_tag = "1022" if kind == "i2v" else "1217"
    steps, mid = 4, 2

    def sampler(model, latent, start, end, first):
        return {"class_type": "KSamplerAdvanced", "inputs": {
            "model": [model, 0], "add_noise": "enable" if first else "disable", "noise_seed": seed,
            "steps": steps, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple",
            "positive": cond_pos, "negative": cond_neg, "latent_image": latent,
            "start_at_step": start, "end_at_step": end,
            "return_with_leftover_noise": "enable" if first else "disable"}}

    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": f"wan2.2_{kind}_high_noise_14B_fp8_scaled.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "UNETLoader", "inputs": {"unet_name": f"wan2.2_{kind}_low_noise_14B_fp8_scaled.safetensors", "weight_dtype": "default"}},
        "16": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": f"wan2.2_{kind}_A14b_high_noise_lora_rank64_lightx2v_4step_{lora_tag}.safetensors", "strength_model": 1.0}},
        "17": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["2", 0], "lora_name": f"wan2.2_{kind}_A14b_low_noise_lora_rank64_lightx2v_4step_{lora_tag}.safetensors", "strength_model": 1.0}},
        "3": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["16", 0], "shift": 8.0}},
        "4": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["17", 0], "shift": 8.0}},
        "5": {"class_type": "CLIPLoader", "inputs": {"clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "type": "wan", "device": "default"}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["5", 0], "text": text}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["5", 0], "text": WAN_NEG}},
        "8": {"class_type": "VAELoader", "inputs": {"vae_name": "wan_2.1_vae.safetensors"}},
    }
    if start_name and end_name:
        g["10"] = {"class_type": "LoadImage", "inputs": {"image": start_name}}
        g["14"] = {"class_type": "LoadImage", "inputs": {"image": end_name}}
        g["9"] = {"class_type": "WanFirstLastFrameToVideo", "inputs": {"positive": ["6", 0], "negative": ["7", 0], "vae": ["8", 0], "width": w, "height": h,
                                                                        "length": frames, "batch_size": 1, "start_image": ["10", 0], "end_image": ["14", 0]}}
        cond_pos, cond_neg, latent = ["9", 0], ["9", 1], ["9", 2]
    elif start_name:
        g["10"] = {"class_type": "LoadImage", "inputs": {"image": start_name}}
        g["9"] = {"class_type": "WanImageToVideo", "inputs": {"positive": ["6", 0], "negative": ["7", 0], "vae": ["8", 0], "width": w, "height": h,
                                                               "length": frames, "batch_size": 1, "start_image": ["10", 0]}}
        cond_pos, cond_neg, latent = ["9", 0], ["9", 1], ["9", 2]
    else:
        g["9"] = {"class_type": "EmptyHunyuanLatentVideo", "inputs": {"width": w, "height": h, "length": frames, "batch_size": 1}}
        cond_pos, cond_neg, latent = ["6", 0], ["7", 0], ["9", 0]
    g["11"] = sampler("3", latent, 0, mid, True)
    g["12"] = sampler("4", ["11", 0], mid, 10000, False)
    g["13"] = {"class_type": "VAEDecode", "inputs": {"samples": ["12", 0], "vae": ["8", 0]}}
    return g, _video_tail(g, ["13", 0], frames, prefix, skip_first)


def wan5b_graph(text, seed, w, h, frames, steps, prefix, start_name=None, skip_first=False):
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.2_ti2v_5B_fp16.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "type": "wan", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "wan2.2_vae.safetensors"}},
        "4": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["1", 0], "shift": 8.0}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": text}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": WAN_NEG}},
        "7": {"class_type": "Wan22ImageToVideoLatent", "inputs": {"vae": ["3", 0], "width": w, "height": h, "length": frames, "batch_size": 1}},
        "8": {"class_type": "KSampler", "inputs": {"model": ["4", 0], "positive": ["5", 0], "negative": ["6", 0], "latent_image": ["7", 0],
                                                   "seed": seed, "steps": steps, "cfg": 5.0, "sampler_name": "uni_pc", "scheduler": "simple", "denoise": 1.0}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
    }
    if start_name:
        g["10"] = {"class_type": "LoadImage", "inputs": {"image": start_name}}
        g["7"]["inputs"]["start_image"] = ["10", 0]
    return g, _video_tail(g, ["9", 0], frames, prefix, skip_first, fps=24)


S2V_NEG = ("blurry, morphing, extra limbs, distorted face, watermark, text, low quality, jitter, morphing clothes, "
           "extra fingers, hand on face, hand covering mouth, finger on lips")


def s2v_graph(p):
    """One GPU call of a talking clip: chunk k, sampler steps [a, b).

    p: image, audio, prompt, seed, w, h, frames (this chunk), k, prev (all chunks so far, a .latent in input/),
       partial (this chunk part-sampled, or None), a, b, steps, fast, prefix, final.
    The conditioning is rebuilt in every call from the same inputs, so a chunk split
    across calls samples exactly as it would in one.
    """
    fast = p["fast"]
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.2_s2v_14B_fp8_scaled.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "type": "wan", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "wan_2.1_vae.safetensors"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": p["prompt"]}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": S2V_NEG}},
        "6": {"class_type": "AudioEncoderLoader", "inputs": {"audio_encoder_name": "wav2vec2_large_english_fp16.safetensors"}},
        "7": {"class_type": "LoadAudio", "inputs": {"audio": p["audio"]}},
        "8": {"class_type": "AudioEncoderEncode", "inputs": {"audio_encoder": ["6", 0], "audio": ["7", 0]}},
        "9": {"class_type": "LoadImage", "inputs": {"image": p["image"]}},
    }
    model = ["1", 0]
    if fast:
        g["40"] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": model, "lora_name": "Wan21_I2V_14B_lightx2v_cfg_step_distill_lora_rank64.safetensors", "strength_model": 1.0}}
        g["41"] = {"class_type": "ModelSamplingSD3", "inputs": {"model": ["40", 0], "shift": 8.0}}
        model = ["41", 0]
    common = {"positive": ["4", 0], "negative": ["5", 0], "vae": ["3", 0], "length": p["frames"],
              "audio_encoder_output": ["8", 0], "ref_image": ["9", 0]}
    if p["k"] == 0:
        g["10"] = {"class_type": "WanSoundImageToVideo", "inputs": {**common, "width": p["w"], "height": p["h"], "batch_size": 1}}
    else:
        g["11"] = {"class_type": "LoadLatent", "inputs": {"latent": p["prev"]}}
        g["10"] = {"class_type": "WanSoundImageToVideoExtend", "inputs": {**common, "video_latent": ["11", 0]}}
    latent = ["10", 2]
    if p["partial"]:
        g["12"] = {"class_type": "LoadLatent", "inputs": {"latent": p["partial"]}}
        latent = ["12", 0]
    steps, a, b = p["steps"], p["a"], p["b"]
    done = b >= steps
    cfg = 1.0 if fast else 6.0
    sampler = p.get("sampler", "uni_pc")
    if a == 0 and done:
        g["13"] = {"class_type": "KSampler", "inputs": {"model": model, "seed": p["seed"], "steps": steps, "cfg": cfg, "sampler_name": sampler, "scheduler": "simple",
                                                        "positive": ["10", 0], "negative": ["10", 1], "latent_image": latent, "denoise": 1.0}}
    else:
        g["13"] = {"class_type": "KSamplerAdvanced", "inputs": {
            "model": model, "add_noise": "enable" if a == 0 else "disable", "noise_seed": p["seed"], "steps": steps, "cfg": cfg,
            "sampler_name": sampler, "scheduler": "simple", "positive": ["10", 0], "negative": ["10", 1], "latent_image": latent,
            "start_at_step": a, "end_at_step": b, "return_with_leftover_noise": "disable" if done else "enable"}}
    if not done:
        g["14"] = {"class_type": "SaveLatent", "inputs": {"samples": ["13", 0], "filename_prefix": p["prefix"] + "_part"}}
        return g, ["14"]
    whole = ["13", 0]
    if p["k"] > 0:
        g["15"] = {"class_type": "LatentConcat", "inputs": {"samples1": ["11", 0], "samples2": ["13", 0], "dim": "t"}}
        whole = ["15", 0]
    g["16"] = {"class_type": "SaveLatent", "inputs": {"samples": whole, "filename_prefix": p["prefix"] + "_all"}}
    outs = ["16"]
    if p["final"]:
        g["17"] = {"class_type": "VAEDecode", "inputs": {"samples": whole, "vae": ["3", 0]}}
        g["18"] = {"class_type": "CreateVideo", "inputs": {"images": ["17", 0], "fps": 16, "audio": ["7", 0]}}
        g["19"] = {"class_type": "SaveVideo", "inputs": {"video": ["18", 0], "filename_prefix": p["prefix"] + "_video", "format": "auto", "codec": "auto"}}
        outs.append("19")
    return g, outs


def s2v_decode_graph(prev, prefix):
    """A stopped talking clip: decode the chunks finished so far (prev, a .latent in input/) to a silent video."""
    g = {
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "wan_2.1_vae.safetensors"}},
        "11": {"class_type": "LoadLatent", "inputs": {"latent": prev}},
        "17": {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}},
        "18": {"class_type": "CreateVideo", "inputs": {"images": ["17", 0], "fps": 16}},
        "19": {"class_type": "SaveVideo", "inputs": {"video": ["18", 0], "filename_prefix": prefix + "_video", "format": "auto", "codec": "auto"}},
    }
    return g, ["19"]


def with_audio(video, wav, dest):
    """The video with the speech under it, cut to the video's length."""
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", video, "-i", wav, "-map", "0:v", "-map", "1:a", "-c:v", "copy",
                    "-c:a", "aac", "-b:a", "192k", "-shortest", dest], check=True)
    return dest


# ── GPU time estimates ─────────────────────────────────────────────────────
# Measured on ZeroGPU (RTX PRO 6000 Blackwell MIG 2g.48gb), 2026-12-05:
# klein 4.4 s; Qwen edit 2511 19.7 s; Wan 5B 49 frames 20 steps 73-79 s;
# Wan A14B 4 steps 81 frames 480p 68-72 s, 720p 186 s. S2V: first guess, refined by runs.

REF_TOKENS = 832 * 480 * 81


def est_wan14(w, h, frames):
    r = (w * h * frames) / REF_TOKENS
    return 22 + 48 * r ** 1.4


def est_wan5b(w, h, frames, steps):
    r = (w * h * frames) / (1280 * 704 * 49)
    return 20 + 55 * r ** 1.2 * steps / 20


def est_s2v_pass(w, h, frames):
    # one model pass of S2V for this chunk, motion frames included.
    # Measured 2026-12-05: 480x832, 77 frames, 8.3 s a step at cfg 1 (one pass); kept ~15% above that.
    r = (w * h * (frames + 19 * 4)) / REF_TOKENS
    return 4.4 * r ** 1.25


S2V_LOAD_S = 30


def s2v_plan(audio_s, chunk_frames, w, h, fast, std_steps=20):
    """Chunks (frames each) and the GPU calls each needs."""
    per_chunk_audio = ((chunk_frames - 1) // 4 + 1) * 4  # frames of audio a chunk covers at 16 fps
    need = max(1, int(math.ceil(audio_s * 16)))
    n = max(1, int(math.ceil(need / per_chunk_audio)))
    chunks = []
    for i in range(n):
        left = need - i * per_chunk_audio
        lt = max(2, int(math.ceil(left / 4)))
        f = chunk_frames if i < n - 1 else min(chunk_frames, (lt - 1) * 4 + 1)
        chunks.append(f)
    steps = 4 if fast else std_steps
    passes_per_step = 1 if fast else 2
    plan = []
    for f in chunks:
        per_step = est_s2v_pass(w, h, f) * passes_per_step
        room = (MAX_CALL_S - 75) / 1.3 - S2V_LOAD_S
        step_per_call = max(1, min(steps, int(room // max(per_step, 0.1))))
        if fast:
            step_per_call = steps  # 4 steps are ~40 s: never split a fast chunk
        parts = []
        a = 0
        while a < steps:
            b = min(steps, a + step_per_call)
            parts.append((a, b, S2V_LOAD_S + per_step * (b - a)))
            a = b
        plan.append({"frames": f, "steps": steps, "parts": parts})
    return plan


def s2v_plan_seconds(plan):
    return sum(p[2] for c in plan for p in c["parts"]) + 20


# ── speech (Kokoro on the CPU, no eSpeak) ──────────────────────────────────

# Kokoro v1.0's voices, the same 54 as the editor (lib/tts/voice-previews.ts). The first letter is the language:
# a/b English (US/UK), e Spanish, f French, h Hindi, i Italian, j Japanese, p Portuguese (Brazil), z Chinese.
VOICES = ["af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole", "af_nova", "af_river", "af_sarah",
          "af_sky", "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx", "am_puck", "am_santa",
          "bf_alice", "bf_emma", "bf_isabella", "bf_lily", "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
          "ef_dora", "em_alex", "em_santa", "ff_siwis", "hf_alpha", "hf_beta", "hm_omega", "hm_psi", "if_sara", "im_nicola",
          "jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo", "pf_dora", "pm_alex", "pm_santa",
          "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi", "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang"]
VOICE_LANG = {"a": "en", "b": "en", "e": "es", "f": "fr", "h": "hi", "i": "it", "j": "ja", "p": "pt", "z": "zh"}
# Each language by its own name: the same in every page language, so no translation keys.
LANG_NAMES = {"en": "English", "es": "Español", "fr": "Français", "it": "Italiano", "pt": "Português", "hi": "हिन्दी",
              "ja": "日本語", "zh": "中文"}
ACCENTS = {"a": "English (US)", "b": "English (UK)", "p": "Português (BR)"}
VOICE_CHOICES = [(f"{ACCENTS.get(v[0], LANG_NAMES[VOICE_LANG[v[0]]])} · {v.split('_', 1)[1].capitalize()} ({v})", v) for v in VOICES]
HERE = os.path.dirname(os.path.abspath(__file__))
TTS_WORKER = os.path.join(HERE, "tts_worker.py")


def voice_lang(voice):
    return VOICE_LANG.get(str(voice or "a")[:1], "en")


class LineWorker:
    """One long-lived helper process that answers a JSON line with a JSON line marked "@@ " (speech.mjs, and
    translate_worker.py). Started on first use, again if it died; one request at a time."""

    def __init__(self, name, cmd, env=None):
        self.name, self.cmd, self.env = name, cmd, env
        self.proc = None
        self.lock = threading.Lock()

    def ask(self, timeout=900, **req):
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self.proc = subprocess.Popen(self.cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
                                             encoding="utf-8", env={**os.environ, **(self.env or {})}, cwd=HERE)
            box = {}

            def read():
                for line in self.proc.stdout:
                    if line.startswith("@@ "):
                        box["out"] = json.loads(line[3:])
                        return

            self.proc.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
            reader = threading.Thread(target=read, daemon=True)
            reader.start()
            reader.join(timeout)
            if "out" not in box:
                self.proc.kill()
                self.proc = None
                raise RuntimeError(f"{self.name}: no answer")
        if "error" in box["out"]:
            raise RuntimeError(f"{self.name}: {box['out']['error']}")
        return box["out"]


# Node is the one Gradio's server-side rendering already runs on (Spaces images have it; GRADIO_NODE_PATH if set).
SPEECH = LineWorker("speech", [os.environ.get("GRADIO_NODE_PATH") or shutil.which("node") or "node", os.path.join(HERE, "speech.mjs")])
TRANSLATOR = LineWorker("translation", [sys.executable, os.path.join(HERE, "translate_worker.py")], {"CUDA_VISIBLE_DEVICES": ""})

# Words that are common in one of the Latin-script languages and rare in the others, for guess_lang.
_COMMON = {
    "en": "the and is are you this that with for of to it what my your we have was not hi hello how do i".split(),
    "es": "el los las y es está que por para con pero muy hola qué mi tu esto una un del se como no".split(),
    "fr": "le les et est je vous nous pour avec pas qui dans ce c'est bonjour très une un des du sur".split(),
    "it": "il lo gli e è di che per con non sono questo ciao molto della una un del mi ti come".split(),
    "pt": "o os e é de que um uma para com não eu você isso olá muito do da em mas como".split(),
}
_HINTS = {"es": "ñ¿¡", "fr": "çœêèëàâîôû", "pt": "ãõç", "it": "ìò"}


def guess_lang(text):
    """The language a script is written in, for translating it to the voice's: by its letters for Japanese, Chinese
    and Hindi, else by common words. English when nothing stands out."""
    t = text or ""
    if re.search(r"[\u3040-\u30ff]", t):
        return "ja"
    if re.search(r"[\u4e00-\u9fff]", t):
        return "zh"
    if re.search(r"[\u0900-\u097f]", t):
        return "hi"
    words = re.findall(r"[a-zà-ÿœ']+", t.lower())
    score = {lang: sum(w in common for w in words) * 2 for lang, common in _COMMON.items()}
    for lang, letters in _HINTS.items():
        score[lang] += sum(t.lower().count(c) for c in letters)
    best = max(score, key=score.get)
    return best if score[best] > score["en"] else "en"


def translate_text(text, source, target):
    """text from one of the 8 languages to another: the editor's routes (some pairs go through English), one sentence
    at a time, on the CPU."""
    if not text.strip() or source == target or source not in LANG_NAMES or target not in LANG_NAMES:
        return text
    plan = SPEECH.ask(op="route", source=source, target=target, text=text)
    texts = [c["text"] for c in plan["chunks"]]
    for step in plan["steps"]:
        texts = TRANSLATOR.ask(texts=texts, **step)["out"]
    return SPEECH.ask(op="join", chunks=plan["chunks"], translated=texts)["text"]


def speak(text, voice, speed=1.0, tail_s=0.7):
    """Kokoro on the CPU, in its own process (see tts_worker.py for why). English voices use Kokoro's own English
    rules; the other languages are spoken from the editor's phonemes (speech.mjs)."""
    path = os.path.join(OUT, "zg", f"tts_{uuid.uuid4().hex[:10]}.wav")
    env = {**os.environ, "CUDA_VISIBLE_DEVICES": ""}
    job = {"text": text, "voice": voice, "speed": speed, "tail_s": tail_s, "out": path}
    if voice_lang(voice) != "en":
        job["phonemes"] = SPEECH.ask(op="phonemes", text=text, voice=voice)["chunks"]
    r = subprocess.run([sys.executable, TTS_WORKER], input=json.dumps(job, ensure_ascii=False),
                       capture_output=True, text=True, env=env, timeout=600)
    lines = [ln for ln in r.stdout.splitlines() if ln.startswith("{")]
    if r.returncode != 0 or not lines:
        log.error("speech failed: %s", r.stderr[-2000:])
        raise gr.Error(say("Speech failed: {why}", why=(r.stderr.strip().splitlines() or ["no output"])[-1][-300:]))
    out = json.loads(lines[-1])
    if "error" in out:
        raise gr.Error(say("No speech came out for: {text}", text=text[:60]))
    return path, float(out["seconds"])


def audio_seconds(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
                         capture_output=True, text=True, check=False).stdout.strip()
    try:
        return float(out)
    except ValueError:
        raise gr.Error(say("Could not read that audio file.")) from None


def to_wav(path):
    dest = os.path.join(OUT, "zg", f"in_{uuid.uuid4().hex[:10]}.wav")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", path, "-ac", "1", "-ar", "24000", dest], check=True)
    return dest


def join(paths, dest):
    lst = dest + ".txt"
    with open(lst, "w") as f:
        for p in paths:
            f.write(f"file '{p}'\n")
    r = subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", dest], capture_output=True, text=True)
    if r.returncode != 0:
        # streams that differ (a clip without sound): re-encode
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c:v", "libx264", "-crf", "16",
                        "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", dest], check=True)
    return dest


# ── features ───────────────────────────────────────────────────────────────

# The editor's picture shapes (lib/image/compose.ts), each near 1 megapixel and in steps of 16.
SIZES = {
    "Portrait 9:16": (720, 1280),
    "Portrait 2:3": (832, 1248),
    "Portrait 4:5": (896, 1120),
    "Portrait 3:4": (864, 1152),
    "Square 1:1": (1024, 1024),
    "Landscape 3:2": (1248, 832),
    "Landscape 4:3": (1152, 864),
    "Landscape 16:9": (1280, 720),
    "Cinematic 21:9": (1456, 624),
}
SAME_SIZE = "Same as picture 1"


def same_size_as(path, pixels=1024 * 1024):
    """Picture 1's shape near 1 megapixel, in steps of 16 (klein's size when the edit keeps the picture's shape)."""
    from PIL import Image
    with Image.open(path) as im:
        w, h = im.size
    # Near 1 megapixel already (as the studio's own pictures are): its own size, in steps of 16.
    scale = 1.0 if 0.6 * pixels <= w * h <= 1.6 * pixels else math.sqrt(pixels / float(w * h))
    return max(256, round(w * scale / 16) * 16), max(256, round(h * scale / 16) * 16)


EXACT_SIDE = (256, 2048)
EXACT_PIXELS = 1536 * 1024


def exact_size(width, height, pixels=EXACT_PIXELS, sides=EXACT_SIDE):
    """A size asked for in pixels (an API job's width and height), as the models can draw it: no more than
    about 1.5 megapixels (scaled down keeping the shape), each side 256 to 2048, in steps of 16. None when
    either is missing or not a number. The app works this out the same way (lib/compute/hf-studio.ts)."""
    try:
        w, h = float(width), float(height)
    except (TypeError, ValueError):
        return None
    if not (w > 0 and h > 0) or math.isinf(w) or math.isinf(h):
        return None
    scale = min(1.0, math.sqrt(pixels / (w * h)))
    lo, hi = sides
    def side(v):
        return int(min(hi, max(lo, math.floor(v * scale / 16) * 16)))
    return side(w), side(h)


VIDEO_PIXELS = 1280 * 720  # a clip's largest frame here
TALK_PIXELS = 640 * 640    # a talking clip's: a chunk is one GPU call, timed at 832x480


def clip_size(width, height, pixels=VIDEO_PIXELS):
    """A clip's frame asked for in pixels, for a shape the named sizes do not have (square, 4:5). None without both."""
    return exact_size(width, height, pixels, (256, 1536))


def same_shape(w, h, pixels, step=16):
    """That shape at about so many pixels, each side in whole steps."""
    def side(v):
        return int(round(math.sqrt(pixels * v) / step)) * step
    return side(w / h), side(h / w)


def make_image(model, prompt, negative, size, seed, budget, run=None, dims=None):
    run = run or Run(budget)
    w, h = dims or SIZES[size]
    seed = int(seed)
    if model.startswith("Qwen"):
        g, outs = qwen_t2i_graph(prompt, negative, seed, w, h, run.prefix("img"))
        run.gpu(g, outs, 30, "Qwen-Image")
    else:
        g, outs = klein_graph(prompt, seed, w, h, run.prefix("img"))
        run.gpu(g, outs, 10, "klein")
    return files(run.prefix("img"), ".png")[-1], run.summary()


def edit_image(model, img1, img2, img3, prompt, size, seed, budget, run=None, dims=None):
    run = run or Run(budget)
    names = [stage(p) for p in (img1, img2, img3) if p]
    if not names:
        raise gr.Error(say("Add at least one picture."))
    same = dims is None and size not in SIZES  # "Same as picture 1"
    if model.startswith("Qwen"):
        g, outs = qwen_edit_graph(names, prompt, int(seed), run.prefix("edit"), size=None if same else (dims or SIZES[size]))
        run.gpu(g, outs, 30, "Qwen edit")
    else:
        w, h = same_size_as(next(p for p in (img1, img2, img3) if p)) if same else (dims or SIZES[size])
        g, outs = klein_graph(prompt, int(seed), w, h, run.prefix("edit"), refs=names)
        run.gpu(g, outs, 15, "klein edit")
    return files(run.prefix("edit"), ".png")[-1], run.summary()


VIDEO_SIZES = {
    "Landscape 480p": (832, 480),
    "Portrait 480p": (480, 832),
    "Landscape 720p": (1280, 720),
    "Portrait 720p": (720, 1280),
}


def piece_seconds(w, h, segment):
    # 720p in 5 s pieces runs ~190 s warm, past the per-call cap once a cold load is added: always 2.5 s.
    return 2.5 if segment.startswith("2.5") or w * h > 640 * 960 else 5.0


def fast_size(w, h):
    """The 5B model's frame for that shape: about 720p, sides in steps of 32."""
    if 1.6 < max(w, h) / min(w, h) < 1.9:
        return (1280, 704) if w > h else (704, 1280)
    return same_shape(w, h, 1280 * 704, 32)


def video_estimate(model, size, seconds, segment, dims=None):
    w, h = dims or VIDEO_SIZES[size]
    seg_s = piece_seconds(w, h, segment)
    n = max(1, int(math.ceil(float(seconds) / seg_s)))
    if model.startswith("Fast"):
        w5, h5 = fast_size(w, h)
        frames = 61 if seg_s == 2.5 else 121
        each = est_wan5b(w5, h5, frames, 20)
    else:
        frames = 41 if seg_s == 2.5 else 81
        each = est_wan14(w, h, frames)
    return n, each, say("GPU calls: {n}, about {each} s each: **about {mins} GPU minutes**.", n=n, each=f"{each:.0f}", mins=f"{n * each / 60:.1f}")


def video_estimate_text(model, size, seconds, segment, request: gr.Request = None):
    hear(request)
    return video_estimate(model, size, seconds, segment)[2]


def make_video(model, prompt, start, size, seconds, segment, seed, budget, run=None, dims=None):
    run = run or Run(budget)
    w, h = dims or VIDEO_SIZES[size]
    seg_s = piece_seconds(w, h, segment)
    n, each, _ = video_estimate(model, size, seconds, segment, dims)
    start_name = stage(start) if start else None
    if not start_name and not model.startswith("Fast"):
        # A14B text to video: klein draws the first frame at the video's shape, then image to video.
        fw, fh = same_shape(w, h, 1248 * 720)
        yield None, say("Drawing the first frame…")
        g, outs = klein_graph(prompt + ", photo, sharp detail", int(seed), fw, fh, run.prefix("first"))
        yield from run.gpu_wait(g, outs, 10, "first frame")
        start_name = stage(files(run.prefix("first"), ".png")[-1])
    state = _new_video(run, model, w, h, seg_s, each)
    try:
        yield from _video_segments(run, state, prompt, n, seed, start_name, continuing=False)
    except Stopped as stop:
        if not _live(state):
            raise
        out = _rebuild(state)
        yield out, say("{stop} Kept {kept} of {n} pieces ({secs} s). {summary}", stop=stop, kept=len(_live(state)), n=n,
                       secs=f"{_seconds(state):g}", summary=run.summary())


# ── a video's pieces: each GPU call makes one piece; any piece can be played, deleted, restored or made again,
# and more can be added at the end. Kept in memory (24 hours, until the Space restarts); every file is also in the bucket.

VIDEOS = {}  # job id → the video's pieces (an "Add more" job's id points at the same record)
KEEP_VIDEO_S = 24 * 3600


def _new_video(run, model, w, h, seg_s, each):
    for key in [k for k, v in VIDEOS.items() if time.time() - v["t"] > KEEP_VIDEO_S]:
        VIDEOS.pop(key, None)
    fast = model.startswith("Fast")
    w5, h5 = fast_size(w, h)
    state = {"id": run.id, "t": time.time(), "fast": fast, "w": w5 if fast else w, "h": h5 if fast else h, "seg_s": seg_s,
             "frames": (61 if seg_s == 2.5 else 121) if fast else (41 if seg_s == 2.5 else 81), "each": each,
             "pieces": [], "out": None, "ver": 0, "saver": None, "lock": threading.Lock()}
    VIDEOS[run.id] = state
    return state


def _live(state):
    return [p for p in state["pieces"] if not p["deleted"]]


def _seconds(state):
    return len(_live(state)) * state["seg_s"]


def _segment_graph(state, prompt, seed, prefix, start_name, skip_first, end_name=None):
    if state["fast"]:
        return wan5b_graph(prompt, int(seed), state["w"], state["h"], state["frames"], 20, prefix, start_name, skip_first=skip_first)
    return wan14_graph("i2v", prompt, int(seed), state["w"], state["h"], state["frames"], prefix, start_name, skip_first=skip_first, end_name=end_name)


def _rebuild(state):
    """The whole video from the pieces not deleted, in order."""
    live = _live(state)
    if not live:
        state["out"] = None
    elif len(live) == 1:
        state["out"] = live[0]["clip"]
    else:
        state["ver"] += 1
        state["out"] = join([p["clip"] for p in live], os.path.join(OUT, "zg", f"{state['id']}_video_v{state['ver']}.mp4"))
    return state["out"]


def _video_segments(run, state, prompt, n, seed, start_name, continuing):
    """Make n more pieces at the end, the first from start_name. continuing: there are pieces before these."""
    for k in range(n):
        idx = len(state["pieces"])
        prefix = run.prefix(f"seg{idx}")
        skip = continuing or k > 0
        g, outs = _segment_graph(state, prompt, int(seed) + k, prefix, start_name, skip)
        yield state["out"], say("Piece {k} of {n} on the GPU… ({summary})", k=k + 1, n=n, summary=run.summary())
        yield from run.gpu_wait(g, outs, state["each"], f"piece {idx + 1}")
        last = files(prefix + "_last", ".png")[-1]
        state["pieces"].append({"clip": files(prefix, ".mp4")[-1], "last": last, "start": start_name, "skip": skip,
                                "seed": int(seed) + k, "prompt": prompt, "deleted": False, "made": 1})
        start_name = stage(last)
        yield _rebuild(state), say("Piece {k} of {n} done. {summary}", k=k + 1, n=n, summary=run.summary())


def _video_of(video_id):
    state = VIDEOS.get((video_id or "").strip())
    if not state:
        raise gr.Error(say("No pieces for this job here: make a video first (pieces are kept for 24 hours, until the Space restarts)."))
    if any(VIDEOS.get(k) is state for k in [*JOBS, *API_JOBS]):
        raise gr.Error(say("This video's job is still running or paused: let it finish, or press Stop, then change its pieces."))
    return state


def extend_video(video_id, prompt, seconds, seed, budget, run=None):
    """Add more: new pieces after the last one kept, from its last frame, with the text from Add more's own box
    (empty: the last piece's text)."""
    run = run or Run(budget)
    state = VIDEOS.get((video_id or "").strip())
    if not state:
        raise gr.Error(say("No video to add to: make one first (or paste its job id above)."))
    VIDEOS[run.id] = state
    live = _live(state)
    prompt = (prompt or "").strip() or (live or state["pieces"] or [{"prompt": ""}])[-1]["prompt"]
    if live:
        start_name = stage(live[-1]["last"])
    else:
        start_name = state["pieces"][0]["start"] if state["pieces"] else None
    n = max(1, int(math.ceil(float(seconds) / state["seg_s"])))
    try:
        yield from _video_segments(run, state, prompt, n, seed, start_name, continuing=bool(live))
    except Stopped as stop:
        yield _rebuild(state), say("{stop} The video has {n} pieces ({secs} s). {summary}", stop=stop, n=len(_live(state)),
                                   secs=f"{_seconds(state):g}", summary=run.summary())


def pieces_view(video_id, picked=None, request: gr.Request = None):
    """The gallery (one player per piece) and a line about the video."""
    if request is not None:
        hear(request)
    state = VIDEOS.get((video_id or "").strip())
    if not state or not state["pieces"]:
        return gr.update(value=[]), say("Pieces show here as they are made: play one, delete it, restore it or make it again.")
    items = []
    for i, p in enumerate(state["pieces"]):
        tags = [f"{i + 1}"] + ([say("deleted")] if p["deleted"] else []) + ([say("made {n}×", n=p["made"])] if p["made"] > 1 else [])
        items.append((p["clip"], " · ".join(tags)))
    kept = len(_live(state))
    gone = len(state["pieces"]) - kept
    text = (say("**Pieces: {kept}, {secs} s** ({gone} deleted, still here to restore).", kept=kept, secs=f"{_seconds(state):g}", gone=gone) if gone
            else say("**Pieces: {kept}, {secs} s**.", kept=kept, secs=f"{_seconds(state):g}"))
    text += " " + say("Click a piece to play it on its own, then Delete, Restore or Make again.")
    return gr.update(value=items, selected_index=picked), text


def _piece_choice(state, index):
    try:
        i = int(index)
    except (TypeError, ValueError):
        raise gr.Error(say("Click a piece first.")) from None
    if not 0 <= i < len(state["pieces"]):
        raise gr.Error(say("Click a piece first."))
    return i


def _after_change(state, i, status, request=None):
    saver = state.get("saver")
    if saver:
        saver.renew(request)
        saver.outputs([f for f in (state["pieces"][i]["clip"], state["out"]) if f])
        saver.video(state)
        status += "\n\n" + saver.note()
    view, text = pieces_view(state["id"], i)
    return state["out"], status, view, f"{status.split(chr(10))[0]}\n\n{text}", state["pieces"][i]["clip"]


def piece_delete(video_id, index, request: gr.Request = None):
    hear(request)
    state = _video_of(video_id)
    i = _piece_choice(state, index)
    state["pieces"][i]["deleted"] = True
    _rebuild(state)
    return _after_change(state, i, say("Piece {i} deleted: the video is {secs} s. Restore puts it back.", i=i + 1, secs=f"{_seconds(state):g}"), request)


def piece_restore(video_id, index, request: gr.Request = None):
    hear(request)
    state = _video_of(video_id)
    i = _piece_choice(state, index)
    state["pieces"][i]["deleted"] = False
    _rebuild(state)
    return _after_change(state, i, say("Piece {i} is back: the video is {secs} s.", i=i + 1, secs=f"{_seconds(state):g}"), request)


def piece_redo(video_id, index, prompt, budget, request: gr.Request = None):
    """Make one piece again with a new seed and the text in its own box (filled with the piece's text when clicked). A piece with kept pieces after it starts on its
    own first frame and ends on its old last frame (Wan first-and-last-frame), so it still joins both neighbours."""
    hear(request)
    state = _video_of(video_id)
    i = _piece_choice(state, index)
    if not state["lock"].acquire(blocking=False):
        raise gr.Error(say("A piece of this video is being made already."))
    try:
        p = state["pieces"][i]
        between = any(not q["deleted"] for q in state["pieces"][i + 1:])
        both_ends = between and not state["fast"] and p["start"]
        run = Run(budget)
        seed = int.from_bytes(os.urandom(3), "big")
        prefix = run.prefix(f"redo{i}")
        g, outs = _segment_graph(state, prompt or p["prompt"], seed, prefix, p["start"], p["skip"],
                                 end_name=stage(p["last"]) if both_ends else None)
        try:
            took = run.gpu(g, outs, state["each"], f"piece {i + 1} again")
        except OutOfMinutes as err:
            raise gr.Error(str(err)[:400]) from err
        except Stopped as err:
            raise gr.Error(str(err)) from err
        p.update(clip=files(prefix, ".mp4")[-1], seed=seed, prompt=prompt or p["prompt"], deleted=False, made=p["made"] + 1)
        if not between:
            p["last"] = files(prefix + "_last", ".png")[-1]  # the end now: Add more goes on from here
        _rebuild(state)
        text = ("Piece {i} made again in {took} s (seed {seed}), ending on the same frame as before, so it joins the next piece. {summary}"
                if both_ends else
                "Piece {i} made again in {took} s (seed {seed}); the next piece may jump where they meet (the fast model cannot aim at an end frame). {summary}"
                if between else "Piece {i} made again in {took} s (seed {seed}). {summary}")
        return _after_change(state, i, say(text, i=i + 1, took=f"{took:.0f}", seed=seed, summary=run.summary()), request)
    finally:
        state["lock"].release()


def piece_pick(video_id, evt: gr.SelectData):
    """A clicked piece: plays on its own, and its text goes in the box Make again uses."""
    state = VIDEOS.get((video_id or "").strip())
    if not state or not 0 <= evt.index < len(state["pieces"]):
        return None, None, gr.update()
    p = state["pieces"][evt.index]
    return evt.index, p["clip"], p["prompt"]


def video_frame(video, which):
    """The first or last frame of a video file, as a PNG."""
    dest = os.path.join(OUT, "zg", f"frame_{which}_{uuid.uuid4().hex[:10]}.png")
    pre = ["-sseof", "-0.5"] if which == "last" else []
    # The last frame: seek to half a second from the end and keep overwriting one picture until the video ends.
    subprocess.run(["ffmpeg", "-v", "error", "-y", *pre, "-i", video, *(["-update", "1"] if which == "last" else ["-frames:v", "1"]), dest],
                   check=False, capture_output=True)
    if not os.path.isfile(dest):
        raise gr.Error(say("Could not read a frame from that video."))
    return dest


def frame_to_start(which):
    """A button that puts a video's first or last frame in Start picture: the uploaded video, else the one made here."""
    def use(video, made, request: gr.Request = None):
        hear(request)
        src = video or made
        if not src:
            raise gr.Error(say("Add a video first, or make one here."))
        frame = video_frame(src, which)
        gr.Info(say("The video's first frame is now the start picture: write what happens, then press Make video." if which == "first"
                    else "The video's last frame is now the start picture: write what happens, then press Make video."))
        return frame
    use.__name__ = f"{which}_frame_to_start"
    return use


def head_room(path, w, h):
    """The still at the clip's shape. The model keeps the middle of a picture taller than its frame, and cuts the head
    off a person who stands in it: here most of what has to go is taken from the bottom."""
    from PIL import Image, ImageOps

    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        iw, ih = im.size
        nh = int(round(iw * h / w))
        if nh > ih * 0.98:
            return path
        top = int((ih - nh) * 0.15)
        dest = os.path.join(OUT, "zg", f"still_{uuid.uuid4().hex[:10]}.png")
        im.convert("RGB").crop((0, top, iw, top + nh)).save(dest)
    return dest


def talk(image, audio_file, text, voice, prompt, orientation, chunk, quality, seed, budget, run=None, prefix_tag="talk", dims=None):
    """A talking clip from a still and speech. A generator: yields (video or None, status)."""
    run = run or Run(budget)
    if audio_file:
        wav = to_wav(audio_file)
        secs = audio_seconds(wav)
    elif text and text.strip():
        wav, secs = speak(text.strip(), voice)
    else:
        raise gr.Error(say("Add speech: an audio file or text to speak."))
    w, h = dims or ((832, 480) if orientation.startswith("Landscape") else (480, 832))
    chunk_frames = 37 if chunk.startswith("2.5") else 77
    fast = quality.startswith("Fast")
    plan = s2v_plan(secs, chunk_frames, w, h, fast)
    audio_name = stage(wav, ".wav")
    still = head_room(image, w, h)
    image_name = stage(still)
    if still != image:
        _drop([still])
    prompt = (prompt or "").strip() or "The person talks to the camera, mouth moving clearly with the words, natural small head movements, steady camera."
    calls = sum(len(c["parts"]) for c in plan)
    yield None, say("{secs} s of speech: {chunks} chunk(s), {calls} GPU call(s), about {mins} GPU minutes.", secs=f"{secs:.1f}",
                    chunks=len(plan), calls=calls, mins=f"{s2v_plan_seconds(plan) / 60:.1f}")
    finished = []  # frames of each chunk done
    try:
        yield from _talk_chunks(run, plan, image_name, audio_name, prompt, seed, w, h, fast, prefix_tag, finished)
    except Stopped as stop:
        if not finished:
            raise
        # The chunks done so far are one latent: decode it (one short GPU call, on this request's token) and put the speech under it.
        yield None, say("{stop} Making a video of the finished chunks ({n})…", stop=stop, n=len(finished))
        prefix = run.prefix(f"{prefix_tag}_kept")
        g, outs = s2v_decode_graph(finished[-1]["prev"], prefix)
        yield from run.gpu_wait(g, outs, 30, "video of the finished chunks", force=True)
        video = with_audio(files(prefix + "_video", ".mp4")[-1], wav, os.path.join(OUT, "zg", f"{run.id}_{prefix_tag}_kept.mp4"))
        kept_s = sum(f["frames"] for f in finished) / 16
        yield video, say("{stop} Kept the first {n} of {total} chunks (about {kept} s of {secs} s). {summary}", stop=stop, n=len(finished),
                         total=len(plan), kept=f"{kept_s:.1f}", secs=f"{secs:.1f}", summary=run.summary())
        raise Stopped(str(stop), kept=True) from None
    video = files(run.prefix(f"{prefix_tag}_c{len(plan) - 1}") + "_video", ".mp4")[-1]
    yield video, say("Done. {summary}", summary=run.summary())


def _talk_chunks(run, plan, image_name, audio_name, prompt, seed, w, h, fast, prefix_tag, finished):
    prev = None
    for k, c in enumerate(plan):
        partial = None
        prefix = run.prefix(f"{prefix_tag}_c{k}")
        for a, b, est in c["parts"]:
            p = dict(image=image_name, audio=audio_name, prompt=prompt, seed=int(seed), w=w, h=h, frames=c["frames"], k=k,
                     prev=prev, partial=partial, a=a, b=b, steps=c["steps"], fast=fast, prefix=prefix, final=k == len(plan) - 1,
                     # uni_pc is multistep: resumed from a part-sampled latent it gave noise (2026-12-05). euler resumes cleanly.
                     sampler="uni_pc" if len(c["parts"]) == 1 else "euler")
            g, outs = s2v_graph(p)
            yield None, say("Chunk {k}/{n}, steps {a}-{b} of {steps} on the GPU… ({summary})", k=k + 1, n=len(plan), a=a, b=b,
                            steps=c["steps"], summary=run.summary())
            yield from run.gpu_wait(g, outs, est, f"talk chunk {k + 1} steps {a}-{b}")
            if b < c["steps"]:
                partial = stage(files(prefix + "_part", ".latent")[-1], ".latent")
        prev = stage(files(prefix + "_all", ".latent")[-1], ".latent")
        finished.append({"frames": c["frames"], "prev": prev})


def talk_ui(image, audio_file, text, voice, prompt, orientation, chunk, quality, seed, budget, run=None):
    if not image:
        raise gr.Error(say("Add a picture of the person who talks."))
    yield from talk(image, audio_file, text, voice, prompt, orientation, chunk, quality, seed, budget, run=run)


# ── the voice's language: the script is translated before anything runs on the GPU ──────────────────────────────

def made_from(*parts):
    """What a translation was made from (text, languages), kept beside it: a job uses the shown translation, with the
    visitor's edits, only while the script and voices are still the ones it came from."""
    return json.dumps(parts, ensure_ascii=False)


def _talk_langs(text, lang, voice):
    text = (text or "").strip()
    return text, (guess_lang(text) if lang in (None, "", "auto") else lang), voice_lang(voice)


def spoken_label(request, *targets):
    return f"{TEXT[page_lang(request)]['ae_spoken']} ({', '.join(dict.fromkeys(LANG_NAMES[t] for t in targets))})"


def _translation_failed(err):
    log.error("translation failed:\n%s", traceback.format_exc())
    return gr.Error(say("Translation failed: {why}", why=str(err)[-300:]))


def talk_translation(text, lang, voice, audio_file, request: gr.Request = None):
    """Shows what the voice will say when the text is in another language than the voice's."""
    hear(request)
    text, source, target = _talk_langs(text, lang, voice)
    if audio_file or not text or source == target:
        return gr.update(value="", visible=False), ""
    try:
        spoken = translate_text(text, source, target)
    except Exception as err:  # noqa: BLE001
        raise _translation_failed(err) from err
    return gr.update(value=spoken, visible=True, label=spoken_label(request, target)), made_from(text, source, target)


def talk_page(image, audio_file, text, lang, spoken, made, voice, prompt, orientation, chunk, quality, seed, budget, run=None,
              dims=None):
    """The Talking clip tab (and the API's talk): the text in the voice's language, the shown translation if it is
    still current, else translated now."""
    if not image:
        raise gr.Error(say("Add a picture of the person who talks."))
    if not audio_file:
        text, source, target = _talk_langs(text, lang, voice)
        if text and source != target:
            if (spoken or "").strip() and made == made_from(text, source, target):
                text = spoken.strip()
            else:
                yield None, say("Translating the text into {lang}…", lang=LANG_NAMES[target])
                text = translate_text(text, source, target)
    yield from talk(image, audio_file, text, voice, prompt, orientation, chunk, quality, seed, budget, run=run, dims=dims)


def speech_seconds(text):
    """About how long text takes to say: 2.5 words a second, or 5 characters a second in Chinese and Japanese."""
    t = text or ""
    cjk = len(re.findall(r"[\u3040-\u30ff\u4e00-\u9fff]", t))
    words = len(re.sub(r"[\u3040-\u30ff\u4e00-\u9fff]", " ", t).split())
    return words / 2.5 + cjk / 5 + 0.7


def talk_estimate(audio_file, text, orientation, chunk, quality, request: gr.Request = None):
    if request is not None:
        hear(request)
    if audio_file:
        secs = audio_seconds(audio_file)
    else:
        secs = max(1.0, speech_seconds(text))
    w, h = (832, 480) if orientation.startswith("Landscape") else (480, 832)
    plan = s2v_plan(secs, 37 if chunk.startswith("2.5") else 77, w, h, quality.startswith("Fast"))
    calls = sum(len(c["parts"]) for c in plan)
    return say("About {secs} s of speech → {chunks} chunk(s), {calls} GPU call(s): **about {mins} GPU minutes**.", secs=f"{secs:.1f}",
               chunks=len(plan), calls=calls, mins=f"{s2v_plan_seconds(plan) / 60:.1f}")


# ── street interview ───────────────────────────────────────────────────────
# Prompts from Action Editor's interview recipe (workers/ai-image-video/src/interview.mjs).

def character_prompt(desc, side):
    gaze = ("eyes turned a little to the viewer's right, toward someone beside the camera" if side == "left"
            else "eyes turned a little to the viewer's left, toward someone beside the camera")
    return (f"{desc}, medium shot from the waist up, facing the camera, mouth closed, {gaze}, arms relaxed at the sides, "
            "one person alone, standing on a plain seamless light studio backdrop, photoreal, sharp detailed face")


def place_prompt(desc, portrait):
    if portrait:
        return (f"{desc}, a deserted scene seen at eye level with the camera looking straight ahead, the place's walls, trees or storefronts "
                "rising close on both sides and filling the frame to the top, only a short stretch of clean open ground in the lowest part "
                "of the frame close to the camera, anything living far off in the distance, crisp detail and even light")
    return f"{desc}, a deserted scene, open clear ground in the foreground close to the camera, anything living far off in the distance, photo"


PLATE_PROMPT = (
    "Picture 1 is the place. Picture 2 is the first person. Picture 3 is the second person. Put the person from Picture 2 on the left "
    "and the person from Picture 3 on the right, both standing in the foreground only a few feet from the camera and the same distance "
    "from it, cropped around the waist, heads near the top of the frame, faces large and sharp, turned a little toward each other. "
    "Exactly two people in the foreground, each drawn once, with clear open ground around them. Both stand upright on their feet. "
    "Keep each person's face, hair, clothes, body size and weight exactly as in their own picture, and anything they are holding, "
    "such as a microphone. A microphone is held out between them, toward the other person, the way a street reporter holds one. "
    "Behind them is the place from Picture 1, kept exactly as it is: the same buildings, ground, light and time of day.")


def single_prompt(side):
    toward = "left" if side == "right" else "right"
    return ("Picture 1 is a close shot of one person in a street interview. Draw the same shot in full detail: the same person with the "
            "same face, hair, clothes, pose, expression and framing, with the same background, light and camera position as in Picture 1, "
            f"looking toward the {toward} edge of the frame at the person they are talking to, the face, eyes, hair and fabric sharp and "
            "finely detailed, mouth closed.")


def parse_script(script):
    lines = []
    for raw in (script or "").splitlines():
        m = re.match(r"\s*([AaBb12]|left|right|Left|Right)\s*[:\-–]\s*(.+)", raw)
        if not m:
            continue
        who = "left" if m.group(1).lower() in ("a", "1", "left") else "right"
        text = m.group(2).strip()
        if text:
            lines.append((who, text))
    return lines


def crop_single(plate_path, side, dest):
    from PIL import Image

    im = Image.open(plate_path).convert("RGB")
    W, H = im.size
    cw, ch = int(W * 0.6), int(H * 0.6)
    cx = W * (0.3 if side == "left" else 0.7)
    x0 = int(min(max(0, cx - cw / 2), W - cw))
    im.crop((x0, 0, x0 + cw, ch)).save(dest)
    return dest


def interview_estimate(script, orientation, chunk, quality, singles, have_left, have_right, have_place):
    lines = parse_script(script)
    if not lines:
        return say("Write the script as lines that start with **A:** (left person) or **B:** (right person).")
    w, h = (832, 480) if orientation.startswith("Landscape") else (480, 832)
    total = 0.0
    for _, text in lines:
        secs = speech_seconds(text)
        total += s2v_plan_seconds(s2v_plan(secs, 37 if chunk.startswith("2.5") else 77, w, h, quality.startswith("Fast"))) - 20
    stills = (0 if have_left else 10) + (0 if have_right else 10) + (0 if have_place else 10) + 35 + (70 if singles else 0)
    total += stills + 20
    return say("Lines: {n}. **About {mins} GPU minutes** (pictures about {pics} min, talking the rest).", n=len(lines),
               mins=f"{total / 60:.1f}", pics=f"{stills / 60:.1f}")


DESCRIBE = {"left person": "Describe or upload the left person.", "right person": "Describe or upload the right person.",
            "place": "Describe or upload the place."}
CLOSE_SHOT = {"left": "Drawing the left close shot… ({summary})", "right": "Drawing the right close shot… ({summary})"}


def interview_estimate_text(script, orientation, chunk, quality, singles, request: gr.Request = None):
    hear(request)
    return interview_estimate(script, orientation, chunk, quality, singles, False, False, False)


def _interview_langs(script, lang, voice_a, voice_b):
    lines = parse_script(script)
    source = guess_lang(" ".join(t for _, t in lines)) if lang in (None, "", "auto") else lang
    return lines, source, {"left": voice_lang(voice_a), "right": voice_lang(voice_b)}


def _translate_lines(lines, source, targets):
    return "\n".join(f"{'A' if who == 'left' else 'B'}: {translate_text(text, source, targets[who])}" for who, text in lines)


def interview_translation(script, lang, voice_a, voice_b, request: gr.Request = None):
    """Shows the script as the voices will say it when a voice speaks another language than the script's."""
    hear(request)
    lines, source, targets = _interview_langs(script, lang, voice_a, voice_b)
    if not lines or set(targets.values()) == {source}:
        return gr.update(value="", visible=False), ""
    try:
        spoken = _translate_lines(lines, source, targets)
    except Exception as err:  # noqa: BLE001
        raise _translation_failed(err) from err
    return (gr.update(value=spoken, visible=True, label=spoken_label(request, targets["left"], targets["right"])),
            made_from(script.strip(), source, targets["left"], targets["right"]))


def interview_page(left_img, left_desc, right_img, right_desc, place_img, place_desc, script, lang, spoken, made, voice_a, voice_b,
                   orientation, chunk, quality, singles, seed, budget, run=None, dims=None):
    """The Street interview tab (and the API's interview): each line in its speaker's voice language."""
    lines, source, targets = _interview_langs(script, lang, voice_a, voice_b)
    if lang != "keep" and lines and set(targets.values()) != {source}:
        if (spoken or "").strip() and made == made_from((script or "").strip(), source, targets["left"], targets["right"]):
            script = spoken
        else:
            yield None, None, say("Translating the script…")
            script = _translate_lines(lines, source, targets)
    yield from interview(left_img, left_desc, right_img, right_desc, place_img, place_desc, script, voice_a, voice_b,
                         orientation, chunk, quality, singles, seed, budget, run=run, dims=dims)


def interview(left_img, left_desc, right_img, right_desc, place_img, place_desc, script, voice_a, voice_b,
              orientation, chunk, quality, singles, seed, budget, run=None, dims=None):
    run = run or Run(budget)
    lines = parse_script(script)
    if not lines:
        raise gr.Error(say("Write the script as lines that start with A: (left person) or B: (right person)."))
    portrait = not orientation.startswith("Landscape")
    seed = int(seed)
    pics = []

    def still(img, desc, kind, side=None):
        if img:
            return img
            yield  # a generator either way (yield from still(...))
        if not (desc or "").strip():
            raise gr.Error(say(DESCRIBE[kind]))
        prefix = run.prefix(f"iv_{kind}")
        if kind == "place":
            w, h = same_shape(*dims, 1248 * 720) if dims else (720, 1248) if portrait else (1248, 720)
            g, outs = klein_graph(place_prompt(desc.strip(), portrait), seed, w, h, prefix)
        else:
            g, outs = klein_graph(character_prompt(desc.strip(), side), seed + (1 if side == "right" else 0), 768, 1024, prefix)
        yield from run.gpu_wait(g, outs, 10, f"{kind} still")
        return files(prefix, ".png")[-1]

    clips = []
    joined = None
    video = None
    try:
        yield None, None, say("Drawing the people and the place…")
        left = yield from still(left_img, left_desc, "left person", "left")
        right = yield from still(right_img, right_desc, "right person", "right")
        place = yield from still(place_img, place_desc, "place")
        pics += [left, right, place]
        yield pics, None, say("Putting both people in the place… ({summary})", summary=run.summary())
        g, outs = qwen_edit_graph([stage(place), stage(left), stage(right)], PLATE_PROMPT, seed, run.prefix("iv_plate"))
        yield from run.gpu_wait(g, outs, 35, "two-shot")
        plate = files(run.prefix("iv_plate"), ".png")[-1]
        pics.append(plate)
        shots = {"two": plate}
        if singles:
            for side in ("left", "right"):
                crop = crop_single(plate, side, os.path.join(OUT, "zg", f"{run.id}_crop_{side}.png"))
                g, outs = qwen_edit_graph([stage(crop)], single_prompt(side), seed, run.prefix(f"iv_single_{side}"))
                yield pics, None, say(CLOSE_SHOT[side], summary=run.summary())
                yield from run.gpu_wait(g, outs, 30, f"{side} single")
                shots[side] = files(run.prefix(f"iv_single_{side}"), ".png")[-1]
                pics.append(shots[side])
        yield pics, None, say("Pictures ready. Now the talking clips. ({summary})", summary=run.summary())
        for i, (who, text) in enumerate(lines):
            other = "right" if who == "left" else "left"
            use_single = singles and i % 2 == 1
            shot = shots[who] if use_single else shots["two"]
            if use_single:
                prompt = (f"A close shot of a person in a street interview talking to someone off to the {other} side, mouth moving clearly "
                          "with the words, natural small head and hand movements, steady handheld camera.")
            else:
                prompt = (f"Two people in a street interview. The person on the {who} talks to the person on the {other}, mouth moving clearly "
                          f"with the words, natural small head and hand movements; the person on the {other} listens and reacts, mouth closed. Steady camera.")
            video = None
            for item in talk(shot, None, text, voice_a if who == "left" else voice_b, prompt, orientation, chunk, quality,
                             seed + i, budget, run=run, prefix_tag=f"line{i}", dims=dims):
                if isinstance(item, Waiting):
                    yield item
                    continue
                video, status = item
                yield pics, joined, say("Line {i}/{n}: {status}", i=i + 1, n=len(lines), status=status)
            clips.append(video)
            joined = join(clips, os.path.join(OUT, "zg", f"{run.id}_interview_{i}.mp4")) if len(clips) > 1 else clips[0]
            yield pics, joined, say("Line {i}/{n} done. {summary}", i=i + 1, n=len(lines), summary=run.summary())
    except Stopped as stop:
        # A line stopped part-way keeps its finished chunks (talk yielded them as video).
        if stop.kept and video:
            clips.append(video)
        if clips:
            joined = join(clips, os.path.join(OUT, "zg", f"{run.id}_interview_kept.mp4")) if len(clips) > 1 else clips[0]
        text = (("{stop} Kept {kept} of {n} lines (the last one cut short). {summary}" if stop.kept else
                 "{stop} Kept {kept} of {n} lines. {summary}") if clips else "{stop} No line was finished. {summary}")
        yield pics, joined, say(text, stop=stop, kept=len(clips), n=len(lines), summary=run.summary())
        return
    yield pics, joined, say("Interview done: {n} line(s). {summary}", n=len(lines), summary=run.summary())



# ── upscale (Real-ESRGAN) ───────────────────────────────────────────────────
# The editor's "Sharpen low-resolution footage first" on the visitor's own ZeroGPU time (lib/compute/hf-studio.ts,
# kind "upscale"), and this page's Upscale tab. The models the GPU boxes and the desktop app run
# (lib/desktop/comfy/upscale.ts upscaleModelFor): realesr-animevideov3 for video, RealESRGAN_x4plus for a still at 4×;
# both 4× networks, so another size is a resize from their 4× (Real-ESRGAN's own "outscale"). The official weights
# (BSD-3-Clause) from Real-ESRGAN's releases, pinned by SHA-256. Spandrel (ComfyUI's model loader, requirements.txt)
# runs them in plain PyTorch: a batch of frames per GPU call, each batch encoded as soon as it is back, so 4K frames
# never pile up on the disk.

ESRGAN = {
    "realesr-animevideov3": ("https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-animevideov3.pth",
                             "b8a8376811077954d82ca3fcf476f1ac3da3e8a68a4f4d71363008000a18b75d"),
    "realesrgan-x4plus": ("https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth",
                          "4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1"),
}
ESRGAN_LOCK = threading.Lock()
UPSCALE_MAX_LONG = 3840     # the boxes' cap on the long side (workers/gpu-panel/mcp-jobs.mjs)
UPSCALE_MAX_SECONDS = 60    # the editor sends 45 s pieces (planUpscaleChunks)
UPSCALE_CALL_S = 150        # the GPU seconds one batch aims at, inside MAX_CALL_S with room to spare
UPSCALE_CPU_MAX_SECONDS = 5  # a Space with no GPU sharpens on its CPU, seconds a frame: pictures and short clips only
UPSCALE_CPU_SLOWER = 25      # about how much slower the CPU is per frame than the card, for the first estimate


def upscale_on_gpu():
    """Whether sharpening gets a card (see _space_has_gpu). Otherwise gpu_upscale runs on the CPU."""
    return HAS_GPU


CPU_KINDS = {"upscale", "room", "object_bake"}  # what a Space with no GPU runs: sharpening and Blender, no other models


def no_gpu_for(kind):
    """The refusal for a job this Space cannot run without a GPU, else None."""
    if HAS_GPU or kind in CPU_KINDS:
        return None
    return say("This Space has no GPU: here it only sharpens pictures and short videos (Upscale).")


def esrgan_weights(name):
    """The model's file on this Space's disk, downloaded once and checked against its pin."""
    import hashlib
    import urllib.request

    url, sha = ESRGAN[name]
    dest = os.path.join(ROOT, "esrgan", name + ".pth")
    with ESRGAN_LOCK:
        if os.path.exists(dest):
            return dest
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        tmp = dest + ".part"
        h = hashlib.sha256()
        req = urllib.request.Request(url, headers={"User-Agent": "action-editor-studio"})
        with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as f:
            for chunk in iter(lambda: r.read(1 << 20), b""):
                h.update(chunk)
                f.write(chunk)
        if h.hexdigest() != sha:
            os.remove(tmp)
            raise RuntimeError(f"{name}: the download does not match its pinned SHA-256")
        os.replace(tmp, dest)
    return dest


def esrgan_model_for(video, scale):
    """upscaleModelFor's choice: a still at 4× takes x4plus, everything else the video model."""
    return "realesrgan-x4plus" if not video and scale >= 4 else "realesr-animevideov3"


def upscale_size(w, h, scale):
    """The size made: scale × the source in even pixels, the long side at most UPSCALE_MAX_LONG."""
    if not (1.05 <= scale <= 4.02):
        raise gr.Error(say("Times larger is 1.1 to 4."))
    tw, th = int(round(w * scale / 2)) * 2, int(round(h * scale / 2)) * 2
    if max(tw, th) > UPSCALE_MAX_LONG:
        raise gr.Error(say("That is larger than {max} pixels on the long side.", max=UPSCALE_MAX_LONG))
    return tw, th


def _esrgan_tiled(model, x, tile, pad=16):
    """model(x) in tiles of tile×tile (with pad pixels of context each side) when the frame is larger."""
    _, c, h, w = x.shape
    if h * w <= tile * tile:
        return model(x)
    s = model.scale
    out = None
    for y0 in range(0, h, tile):
        for x0 in range(0, w, tile):
            y1, x1 = min(y0 + tile, h), min(x0 + tile, w)
            py0, px0, py1, px1 = max(y0 - pad, 0), max(x0 - pad, 0), min(y1 + pad, h), min(x1 + pad, w)
            part = model(x[:, :, py0:py1, px0:px1])
            if out is None:
                out = part.new_zeros((x.shape[0], c, h * s, w * s))
            out[:, :, y0 * s:y1 * s, x0 * s:x1 * s] = part[:, :, (y0 - py0) * s:(y1 - py0) * s, (x0 - px0) * s:(x1 - px0) * s]
    return out


def _upscale_duration(weights, frames, out_dir, width, height, gpu_s):
    return int(max(20, min(MAX_CALL_S, gpu_s)))


@spaces.GPU(duration=_upscale_duration)
def gpu_upscale(weights, frames, out_dir, width, height, gpu_s):
    """Real-ESRGAN on frames (PNG paths) into out_dir (same names) at width × height. Returns the seconds it took."""
    import numpy as np
    import torch
    from PIL import Image
    from spandrel import ModelLoader

    t = time.time()
    # A Space with no GPU runs the same model on its CPU, in full precision (half is a card's speed-up).
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    model = ModelLoader().load_from_file(weights).to(dev).eval()
    half = dev == "cuda" and bool(getattr(model, "supports_half", False))
    if half:
        model.half()
    # RRDB (x4plus) is heavy per pixel: tiles keep a large still inside the card; the compact video model takes whole frames.
    tile = 512 if "x4plus" in os.path.basename(weights) else 1280
    with torch.inference_mode():
        for src in frames:
            img = np.array(Image.open(src).convert("RGB"))
            x = torch.from_numpy(img).to(dev).permute(2, 0, 1).unsqueeze(0)
            x = (x.half() if half else x.float()) / 255.0
            y = _esrgan_tiled(model, x, tile)
            if y.shape[-1] != width or y.shape[-2] != height:
                y = torch.nn.functional.interpolate(y.float(), size=(height, width), mode="bicubic", antialias=True)
            y = (y.float().clamp(0, 1) * 255).round().byte()[0].permute(1, 2, 0).cpu().numpy()
            Image.fromarray(y).save(os.path.join(out_dir, os.path.basename(src)), compress_level=1)
    del model
    if dev == "cuda":
        torch.cuda.empty_cache()
    return round(time.time() - t, 1)


def _video_rate(path):
    """The video's frame rate as ffmpeg writes it ("30000/1001"), and whether it has sound."""
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate,r_frame_rate",
                          "-of", "json", path], capture_output=True, text=True, check=True)
    st = (json.loads(out.stdout).get("streams") or [{}])[0]
    rate = next((r for r in (st.get("avg_frame_rate"), st.get("r_frame_rate")) if r and not r.startswith("0")), "30")
    sound = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", path],
                           capture_output=True, text=True).stdout.strip()
    return rate, bool(sound)


def _est_frame_s(model, w, h, gpu=True):
    """A first guess at seconds per frame (on the card, or this Space's CPU), before the first batch measures it."""
    mp = w * h / (1280 * 720)
    return (0.6 if model == "realesrgan-x4plus" else 0.06) * max(mp, 0.1) * (1 if gpu else UPSCALE_CPU_SLOWER)


def upscale(video, image, scale, budget, run=None):
    """A video or a picture, scale × larger with Real-ESRGAN. Yields (video, picture, status)."""
    run = run or Run(budget)
    scale = float(str(scale).replace("×", "").strip() or 2)
    if not video and not image:
        raise gr.Error(say("Add a video or a picture."))
    work = os.path.join(OUT, "zg", f"{run.id}_up")
    src_dir, out_dir = os.path.join(work, "in"), os.path.join(work, "out")
    os.makedirs(src_dir, exist_ok=True)
    os.makedirs(out_dir, exist_ok=True)
    gpu = upscale_on_gpu()
    if image and not video:
        from PIL import Image

        src = os.path.join(src_dir, "000001.png")
        Image.open(image).convert("RGB").save(src)
        w, h = Image.open(src).size
        tw, th = upscale_size(w, h, scale)
        model = esrgan_model_for(False, scale)
        weights = esrgan_weights(model)
        yield from run.gpu_wait(None, None, _est_frame_s(model, w, h, gpu) + 5, "upscale",
                                call=lambda reserve: gpu_upscale(weights, [src], out_dir, tw, th, reserve))
        dest = os.path.join(OUT, "zg", f"{run.id}_upscale.png")
        shutil.move(os.path.join(out_dir, "000001.png"), dest)
        shutil.rmtree(work, ignore_errors=True)
        yield None, dest, say("Upscaled to {size}. {summary}", size=f"{tw}×{th}", summary=run.summary())
        return

    if audio_seconds(video) > UPSCALE_MAX_SECONDS + 0.5:
        raise gr.Error(say("The video is longer than {max} seconds.", max=UPSCALE_MAX_SECONDS))
    if not gpu and audio_seconds(video) > UPSCALE_CPU_MAX_SECONDS + 0.5:
        # The editor reads "has no GPU" in this message (hf-studio-runner) and sharpens elsewhere or not at all.
        raise gr.Error(say("This Space has no GPU: on its CPU it sharpens pictures and videos up to {max} seconds.", max=UPSCALE_CPU_MAX_SECONDS))
    yield None, None, say("Reading the video…")
    rate, sound = _video_rate(video)
    # Constant frame rate frames (ffmpeg turns the picture upright), so the joined pieces keep the source's length.
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", video, "-vf", f"fps={rate}", os.path.join(src_dir, "%06d.png")], check=True)
    frames = sorted(glob.glob(os.path.join(src_dir, "*.png")))
    if not frames:
        raise gr.Error(say("Add a video or a picture."))
    from PIL import Image

    w, h = Image.open(frames[0]).size
    tw, th = upscale_size(w, h, scale)
    model = esrgan_model_for(True, scale)
    weights = esrgan_weights(model)
    per_frame = _est_frame_s(model, w, h, gpu)
    segments, done, n = [], 0, len(frames)
    while done < n:
        # The first batch is short and measures the card; later ones fill UPSCALE_CALL_S, at most 300 frames
        # (a 4K PNG is about 20 MB, so a batch stays near 6 GB on the disk until it is encoded).
        count = 16 if not segments else max(8, min(300, int(UPSCALE_CALL_S / max(per_frame, 0.005))))
        batch = frames[done:done + count]
        took = yield from run.gpu_wait(None, None, per_frame * len(batch) + 5, f"upscale {done + 1}-{done + len(batch)}",
                                       call=lambda reserve, b=batch: gpu_upscale(weights, b, out_dir, tw, th, reserve))
        per_frame = took / len(batch)
        seg = os.path.join(work, f"seg_{len(segments):04d}.mp4")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-framerate", rate, "-start_number", str(done + 1),
                        "-i", os.path.join(out_dir, "%06d.png"), "-frames:v", str(len(batch)), "-c:v", "libx264", "-preset", "veryfast",
                        "-crf", "16", "-pix_fmt", "yuv420p", seg], check=True)
        _drop([os.path.join(out_dir, os.path.basename(f)) for f in batch] + batch)
        segments.append(seg)
        done += len(batch)
        yield None, None, say("Upscaling: {done} of {n} frames. {summary}", done=done, n=n, summary=run.summary())
    joined = segments[0] if len(segments) == 1 else join(segments, os.path.join(work, "joined.mp4"))
    dest = os.path.join(OUT, "zg", f"{run.id}_upscale.mp4")
    # The source's sound under the sharper picture, as it was.
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", joined, "-i", video, "-map", "0:v", *(["-map", "1:a:0", "-c:a", "aac", "-b:a", "192k"] if sound else []),
                    "-c:v", "copy", "-shortest", "-movflags", "+faststart", dest], check=True)
    shutil.rmtree(work, ignore_errors=True)
    yield dest, None, say("Upscaled to {size}. {summary}", size=f"{tw}×{th}", summary=run.summary())

# ── a product's 3D model from one photo (API kind "product_mesh", the 3D model tab): TRELLIS v1 as the GPU boxes
# make it. product_mesh.py runs the boxes' own node and after-steps; this is the order a box works in
# (workers/ai-image-video/src/comfy-jobs.mjs runProductMeshJob and buildTrellisMesh).

MESH_NODE_EXE = os.environ.get("GRADIO_NODE_PATH") or shutil.which("node") or "node"


def _through(gen):
    """An inner job's generator run inside this one: its pauses (Waiting) pass up, and its last answer comes back."""
    last = None
    for out in gen:
        if isinstance(out, Waiting):
            yield out
        else:
            last = out
    return last


def _klein_redraw(run, src, prompt, step):
    """The box's flux2_klein_edit: the picture drawn again to the prompt, at its own shape. Returns the new picture."""
    w, h = same_size_as(src)
    g, outs = klein_graph(prompt, 1, w, h, run.prefix(step), refs=[stage(src)])
    yield from run.gpu_wait(g, outs, 15, step)
    return files(run.prefix(step), ".png")[-1]


def _mesh_pass(run, src, plate, step):
    """The node once: its model call on the card, the rest on this Space's CPU. Returns the node's GLB."""
    try:
        cond, seed = MESH.conditioned(src, plate)
    except Exception as err:  # noqa: BLE001
        if type(err).__name__ == "NoPlainBackdrop":
            raise gr.Error(say("Could not tell the product from its background. Try a photo on a plain background.")) from err
        raise
    got = {}

    def call(reserve):
        verts, faces, colors, took = MESH.gpu_mesh(cond, seed, reserve)
        got["arrays"] = (verts, faces, colors)
        return took

    yield from run.gpu_wait(None, None, 30, step, call=call)
    t = time.time()
    out = MESH.build_glb(src, plate, got["arrays"], os.path.join(OUT, "zg", f"{run.id}_{step}_raw.glb"))
    run.log.append(f"{step} bake: {time.time() - t:.0f} s on the CPU")
    return out


def product_mesh(image, clear_glass, budget, run=None):
    """A photo of one product → its 3D model (.glb). Yields (model, file, status)."""
    run = run or Run(budget)
    if not image:
        raise gr.Error(say("Add a photo of the product."))
    if not MESH.STATE.get("ready"):
        raise gr.Error(say("The 3D model maker is still being set up on this Space. Try again in a few minutes."))
    from PIL import Image

    src = image
    if clear_glass:
        yield None, None, say("Preparing a solid stand-in for the glass…")
        src = yield from _klein_redraw(run, src, MESH.GLASS_STANDIN_PROMPT, "glass")
    with Image.open(src) as im:
        scale = MESH.still_scale(*im.size)
    if scale:
        yield None, None, say("Sharpening the photo…")
        try:
            sharper = yield from _through(upscale(None, src, scale, None, run=run))
            if sharper and sharper[1]:
                src = sharper[1]
        except Stopped:
            raise
        except Exception as err:  # noqa: BLE001
            # As on a box: a photo that cannot be sharpened is used as it is.
            log.warning("product_mesh: sharpening skipped: %s", err)
    photo = src
    if not MESH.has_plain_backdrop(src):
        yield None, None, say("Putting the product on a plain backdrop…")
        src = yield from _klein_redraw(run, photo, MESH.PLAIN_BACKDROP_PROMPT, "backdrop")
    if MESH.is_pale_product(src):
        # White on a light backdrop: the cutout would lose its body. From the photo itself, on black.
        yield None, None, say("Putting the product on a plain backdrop…")
        src = yield from _klein_redraw(run, photo, MESH.BLACK_BACKDROP_PROMPT, "black")
    yield None, None, say("Building the 3D model…")
    raw = yield from _mesh_pass(run, src, "", "mesh")
    solid_path = os.path.join(OUT, "zg", f"{run.id}_mesh_solid.glb")
    try:
        solid = MESH.post("solidify", raw, solid_path, MESH_NODE_EXE)
        median = (solid.get("plate") or {}).get("foregroundMedian")
        if solid["husk"] and median is not None and median < MESH.DARK_SUBJECT_MEDIAN:
            # A dark product on the light plate can come out as a flat card: once more on the other plate.
            yield None, None, say("The model came out flat. Trying once more…")
            raw = yield from _mesh_pass(run, src, "flip", "mesh2")
            again_path = os.path.join(OUT, "zg", f"{run.id}_mesh2_solid.glb")
            again = MESH.post("solidify", raw, again_path, MESH_NODE_EXE)
            if not again["husk"]:
                solid, solid_path = again, again_path
        if solid["rejects"]:
            raise gr.Error(say("The 3D model came out flat. Try a photo of the whole product on a plain background."))
        final = os.path.join(OUT, "zg", f"{run.id}_model.glb")
        MESH.post("finish", solid_path, final, MESH_NODE_EXE)
    except RuntimeError as err:
        raise gr.Error(f"3D model: {err}") from err
    _drop(glob.glob(os.path.join(OUT, "zg", f"{run.id}_mesh*.glb")))
    yield final, final, say("3D model made ({size} MB). {summary}", size=f"{os.path.getsize(final) / 1e6:.1f}", summary=run.summary())


def logged(fn):
    """Log a handler's traceback and show its message; Gradio hides both by default."""
    import functools
    import inspect

    def show(err):
        if isinstance(err, (Stopped, OutOfMinutes)):  # the budget or the minutes: a message, not a failure
            return gr.Error(str(err))
        log.error("%s failed:\n%s", fn.__name__, traceback.format_exc())
        if isinstance(err, gr.Error):
            return err
        return gr.Error(f"{type(err).__name__}: {str(err)[-600:]}")

    if inspect.isgeneratorfunction(fn):
        @functools.wraps(fn)
        def gen(*a, **k):
            try:
                yield from fn(*a, **k)
            except Exception as err:  # noqa: BLE001
                raise show(err) from err
        return gen

    @functools.wraps(fn)
    def plain(*a, **k):
        try:
            return fn(*a, **k)
        except Exception as err:  # noqa: BLE001
            raise show(err) from err
    return plain


make_image = logged(make_image)
edit_image = logged(edit_image)


# ── long jobs: one GPU call per browser request ─────────────────────────────
# ZeroGPU charges the visitor through a token the Hugging Face page attaches to
# each request, and that token lasts about two minutes: a long job run in one
# request had its later GPU calls refused ("Expired ZeroGPU proxy token").
# So the browser drives a long job: the button starts it, and each step is its
# own request (a hidden counter's change event), doing one GPU call with that
# request's fresh token. The job's generator waits here between steps.

JOBS = {}
_TICK = [0]
KEEP_JOB_S = 4 * 3600  # an idle job (paused, or its page closed) is dropped after this
KEEP_WAITING_S = 24 * 3600  # a job paused because the GPU minutes ran out: until they refill
OUT_OF_MINUTES = ("Out of ZeroGPU minutes, so the job is paused here with everything finished kept. Press Resume when your "
                  "minutes have refilled (job id above; it waits up to 24 hours, until this Space restarts), or Stop to keep what is done.")
NOT_SIGNED_IN = ("ZeroGPU refused a call this long: this browser is not signed in to Hugging Face, so it gets the short anonymous "
                 "limit. Sign in on huggingface.co (PRO allows the longest calls), reload, paste the job id and press Resume.")


def _tick():
    _TICK[0] += 1
    return _TICK[0]


def _with_status(out, text):
    """A job's outputs with its status (always the last one) replaced."""
    out = tuple(out)
    return (*out[:-1], text) if out else (text,)


def _new_job(table, run, gen, last, **extra):
    for key in [k for k, j in table.items() if time.time() - j["t"] > j.get("keep_s", KEEP_JOB_S)]:
        table.pop(key, None)
    table[run.id] = {"gen": gen, "run": run, "last": last, "t": time.time(), "paused": False, "lock": threading.Lock(), **extra}
    return table[run.id]


def _advance(job):
    """Run a job up to and including its next GPU call. Returns "more", "waiting" (out of minutes: paused), "done" or "stopped".
    The caller holds job["lock"]. A failure other than Stopped is raised."""
    run, gen = job["run"], job["gen"]
    calls = run.calls
    try:
        while True:
            out = next(gen)
            job["t"] = time.time()
            if isinstance(out, NextStep):
                return "more"
            if isinstance(out, Waiting):
                job["paused"] = True
                job["keep_s"] = KEEP_WAITING_S
                why = say(NOT_SIGNED_IN if out.anonymous else OUT_OF_MINUTES)
                job["last"] = _with_status(job["last"], f"{why} ({run.summary()})")
                log.info("job %s waits for GPU minutes: %s", run.id, out.message[-200:])
                return "waiting"
            job["last"] = out if isinstance(out, tuple) else (out,)
            if run.calls > calls:
                return "more"
    except StopIteration:
        return "done"
    except Stopped as stop:
        # kept: the job's last output already shows what was kept, with its own message.
        if not stop.kept:
            job["last"] = _with_status(job["last"], say("{stop} Nothing was finished to keep. {summary}", stop=stop, summary=run.summary()))
        return "stopped"


BUCKET = os.environ.get("AE_STUDIO_BUCKET", "action-editor-studio")


def _who(request):
    """(username, token) of whoever made this request: the visitor signed in on the page (Hugging Face
    sign-in), or an API caller's own token (Authorization: Bearer hf_...). (None, None) otherwise."""
    if request is None:
        return None, None
    session = {}
    for holder in (request, getattr(request, "request", None)):
        try:
            session = getattr(holder, "session", None) or {}
        except AssertionError:  # no sign-in on this Space (SessionMiddleware missing)
            session = {}
        if session:
            break
    info = session.get("oauth_info") if hasattr(session, "get") else None
    # An expired sign-in (Hugging Face tokens last about 8 hours) counts as signed out: the page then asks to sign in
    # again, instead of every bucket call failing with 401.
    if info and info.get("expires_at") and time.time() > float(info["expires_at"]) - 60:
        info = None
    if info and info.get("access_token"):
        return (info.get("userinfo") or {}).get("preferred_username"), info["access_token"]
    try:
        auth = request.headers.get("authorization") or ""
    except Exception:  # noqa: BLE001
        auth = ""
    if auth.lower().startswith("bearer hf_"):
        token = auth.split(None, 1)[1].strip()
        try:
            return HfApi(token=token).whoami()["name"], token
        except Exception as err:  # noqa: BLE001
            log.warning("API token not usable for saving: %s", err)
    return None, None


class NeedBucket(Exception):
    """The visitor's bucket does not exist, and sign-in (write-repos) cannot create one: they make it once."""


class Saver:
    """Saves a job's files to a private bucket in the visitor's own Hugging Face account, with their own token:
    <user>/action-editor-studio, one folder per job. Outputs as they are made; inputs and settings when asked."""

    def __init__(self, user, token, kind, run_id, bucket=None):
        self.api = HfApi(token=token)
        self.user = user
        self.signed_out = False
        self.bucket = bucket or f"{user}/{BUCKET}"
        self.folder = time.strftime("%Y-%m-%d/%H%M%S", time.gmtime()) + f"-{kind}-{run_id}"
        self.saved = set()
        self.pieces_saved = set()  # apart from saved: a piece's clip is also a result, and must go under pieces/ too
        self.ready = False
        self.error = None
        self.count = 0
        # job.json: what the Past jobs tab lists and opens (the title only when settings are saved).
        self.meta = {"app": "action-editor-studio", "version": 1, "kind": kind, "id": run_id,
                     "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "state": "running", "gpu_seconds": 0}

    @property
    def where(self):
        return f"[{self.bucket}](https://huggingface.co/buckets/{self.bucket}) › {self.folder}"

    def _put(self, items):
        if not items:
            return
        if not hasattr(self.api, "batch_bucket_files"):
            raise RuntimeError("this Space's huggingface_hub has no buckets (it needs 1.x)")
        if not self.ready:
            # Sign-in asks only for write-repos: that writes into a bucket but cannot create one.
            try:
                self.api.bucket_info(self.bucket)
            except Exception:  # noqa: BLE001  (not there yet, or not visible)
                try:
                    self.api.create_bucket(self.bucket, private=True, exist_ok=True)
                except Exception as err:  # noqa: BLE001
                    if "403" in str(err) or "permission" in str(err).lower():
                        raise NeedBucket() from err
                    raise
            self.ready = True
        self.api.batch_bucket_files(self.bucket, add=[(src, f"{self.folder}/{rel}") for src, rel in items])
        self.count += len(items)

    def renew(self, request):
        """Write with the token of this request's visitor, when they are the one who started the job. A job outlives
        the sign-in it started with (Hugging Face sign-ins last about 8 hours; Resume, Add more and Make again come
        later), and the old token then answers 401. Signed out (or ran out): keep the old token, and the note asks
        to sign in again; what is not saved yet goes on the next save after that."""
        if request is None:
            return
        user, token = _who(request)
        if token and user == self.user:
            self.api = HfApi(token=token)
            self.signed_out = False
        elif not token:
            self.signed_out = True

    def guarded(self, what, items):
        try:
            self._put(items)
            self.error = None
        except NeedBucket:
            self.error = "need-bucket"
        except Exception as err:  # noqa: BLE001
            self.error = f"{type(err).__name__}: {str(err)[-300:]}"
            log.warning("saving %s to %s failed: %s", what, self.bucket, self.error)

    def _meta_item(self):
        return (json.dumps(self.meta, indent=2).encode(), "job.json")

    def start(self, inputs, settings):
        # Kept until they are saved: the bucket may only exist after the visitor makes it.
        if settings is not None:
            self.meta["title"] = job_title(settings)
        self.pending_start = [self._meta_item()]
        if settings is not None:
            self.pending_start.append((json.dumps(settings, indent=2, default=str).encode(), "settings.json"))
        for i, path in enumerate(inputs or []):
            self.pending_start.append((path, f"inputs/{i + 1}-{os.path.basename(path)}"))
        self._flush_start()

    def _flush_start(self):
        if getattr(self, "pending_start", None):
            self.guarded("the inputs", self.pending_start)
            if not self.error:
                self.pending_start = []

    def outputs(self, paths):
        self._flush_start()
        new = [p for p in paths if p not in self.saved]
        if new:
            # job.json goes with them: what is in outputs/ so far, so a job cut short still says what it made.
            names = sorted({os.path.basename(p) for p in self.saved | set(new)})
            self.meta.update(outputs=names, updated=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
            self.guarded("the results", [(p, "outputs/" + os.path.basename(p)) for p in new] + [self._meta_item()])
            if not self.error:
                self.saved.update(new)

    def unsaved(self, paths):
        """Results made here that are not in the bucket yet (or a start that is not)."""
        return bool(getattr(self, "pending_start", None)) or any(p not in self.saved for p in paths)

    def finish(self, state, gpu_seconds):
        """The job ended (done, stopped or failed): job.json says so."""
        # added up: an Add more job or a reopened video carries on in the same folder
        self.meta.update(state=state, gpu_seconds=round(float(self.meta.get("gpu_seconds") or 0) + float(gpu_seconds or 0), 1),
                         ended=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        self._flush_start()
        self.guarded("the job record", [self._meta_item()])

    def video(self, state):
        """A video's pieces (each clip and its last frame) and video.json, so Past jobs can open it again with its
        pieces: Add more, Delete, Restore and Make again then work as before."""
        self._flush_start()
        new = [f for p in state["pieces"] for f in (p["clip"], p["last"]) if f and f not in self.pieces_saved]
        record = {k: state[k] for k in ("fast", "w", "h", "seg_s", "frames", "each")}
        record["pieces"] = [{"clip": "pieces/" + os.path.basename(p["clip"]), "last": "pieces/" + os.path.basename(p["last"]),
                             **{k: p[k] for k in ("seed", "prompt", "deleted", "made", "skip")}} for p in state["pieces"]]
        self.guarded("the pieces", [(f, "pieces/" + os.path.basename(f)) for f in new]
                     + [(json.dumps(record, indent=2).encode(), "video.json")])
        if not self.error:
            self.pieces_saved.update(new)

    def note(self):
        if self.error == "need-bucket":
            name = self.bucket.split("/", 1)[1]
            return say("Not saved yet: make your private bucket once. Open [huggingface.co/new-bucket](https://huggingface.co/new-bucket), "
                       "name it **{name}**, choose **Private**, and create it. This job's results are saved as soon as it exists "
                       "(on its next piece); for a single picture, press the button again.", name=name)
        if self.error and "401" in self.error and self.signed_out:
            return say("Not saved: your Hugging Face sign-in ran out. Sign in again (the button at the top); "
                       "everything not saved yet is saved with the next piece.")
        if self.error:
            return say("Could not save to your bucket {bucket}: {error}", bucket=self.bucket, error=self.error)
        return say("Saved in your bucket: {where}" if self.count else "Saving to your bucket: {where}", where=self.where)


NEW_BUCKET_URL = "https://huggingface.co/new-bucket"

# ── Past jobs: the jobs saved in the picked bucket, seen again and opened in their tab ─────────────────────────────

KIND_TAB = {"image": "ae_tab_image", "edit": "ae_tab_edit", "video": "ae_tab_video", "talk": "ae_tab_talking", "interview": "ae_tab_interview",
            "upscale": "ae_tab_upscale", "product_mesh": "ae_tab_mesh"}
JOB_FOLDER = re.compile(r"^(\d{4}-\d{2}-\d{2})/(\d{6})-([a-z_]+)-([0-9a-f]+)/")
PAST_DIR = os.path.join(OUT, "zg", "past")
PAST_LIST_MAX = 50
FORMS = {}  # kind -> [(input box, its English label)], registered by wire() and saving_click()


def _past_api(bucket, request):
    user, token = _who(request)
    if not token or not user:
        return None, None, None, say("Sign in with Hugging Face and pick a bucket to see its past jobs.")
    return HfApi(token=token), (bucket or "").strip() or f"{user}/{BUCKET}", (user, token), None


def _past_jobs(api, bucket):
    """The bucket's job folders (date/HHMMSS-kind-id), newest first, each with its files."""
    jobs = {}
    for f in api.list_bucket_tree(bucket, recursive=True):
        m = JOB_FOLDER.match(getattr(f, "path", ""))
        if getattr(f, "type", "") != "file" or not m:
            continue
        folder = m.group(0).rstrip("/")
        jobs.setdefault(folder, {"folder": folder, "day": m.group(1), "time": m.group(2), "kind": m.group(3), "files": []})["files"].append(f)
    return sorted(jobs.values(), key=lambda j: j["folder"], reverse=True)


def _download(api, bucket, files):
    """Bucket files into PAST_DIR at their own paths (kept: opening a job twice reads them once)."""
    todo = [(f, os.path.join(PAST_DIR, f.path)) for f in files if not os.path.isfile(os.path.join(PAST_DIR, f.path))]
    for _, local in todo:
        os.makedirs(os.path.dirname(local), exist_ok=True)
    if todo:
        api.download_bucket_files(bucket, todo)
    return {f.path: os.path.join(PAST_DIR, f.path) for f in files}


def _json_at(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:  # noqa: BLE001  (missing or not JSON)
        return {}


def _past_headers(request):
    t = TEXT[page_lang(request)]
    return [t[k] for k in ("ae_past_when", "ae_past_kind", "ae_past_what", "ae_past_state", "ae_past_files")]


def _when(job):
    return f"{job['day']} {job['time'][:2]}:{job['time'][2:4]} UTC"


def past_list(bucket, request: gr.Request = None):
    """The picked bucket's jobs (the newest 50) for the table: when, kind, its prompt or text, how it ended, files."""
    hear(request)
    headers = _past_headers(request)
    empty = gr.update(value={"data": [[""] * 5], "headers": headers})
    api, bucket, _, why = _past_api(bucket, request)
    if why:
        return empty, [], why
    try:
        jobs = _past_jobs(api, bucket)[:PAST_LIST_MAX]
        meta = _download(api, bucket, [f for j in jobs for f in j["files"] if f.path.endswith(("/job.json", "/settings.json"))])
    except Exception as err:  # noqa: BLE001
        log.warning("listing jobs in %s failed: %s", bucket, err)
        return empty, [], say("Could not read {bucket}: {error}", bucket=bucket, error=str(err)[-200:])
    if not jobs:
        return empty, [], say("No jobs saved in {bucket} yet.", bucket=bucket)
    t = TEXT[page_lang(request)]
    ended = {"done": say("Finished"), "stopped": say("Stopped"), "failed": say("Failed"), "running": say("Not finished")}
    rows = []
    for j in jobs:
        info = _json_at(meta.get(j["folder"] + "/job.json", ""))
        title = info.get("title") or job_title(_json_at(meta.get(j["folder"] + "/settings.json", "")))
        outputs = sum(1 for f in j["files"] if "/outputs/" in f.path)
        rows.append([_when(j), t.get(KIND_TAB.get(j["kind"], ""), j["kind"]), title, ended.get(info.get("state"), ""), outputs])
    return (gr.update(value={"data": rows, "headers": headers}), [j["folder"] for j in jobs],
            say("{n} jobs in {bucket}, newest first. Click one to see it.", n=len(jobs), bucket=bucket))


def _past_job(folder, bucket, request):
    api, bucket, who, why = _past_api(bucket, request)
    if why:
        raise gr.Error(why)
    job = next((j for j in _past_jobs(api, bucket) if j["folder"] == folder), None)
    if not job:
        raise gr.Error(say("That job is no longer in {bucket}.", bucket=bucket))
    return api, bucket, who, job, _download(api, bucket, job["files"])


def past_open(folders, bucket, evt: gr.SelectData, request: gr.Request = None):
    """A clicked job: its pictures, its video, its files and settings, and the button that opens it in its tab."""
    hear(request)
    row = evt.index[0] if isinstance(evt.index, (list, tuple)) else evt.index
    if not folders or not 0 <= int(row) < len(folders):
        return (gr.update(),) * 5 + (gr.update(visible=False),)
    folder = folders[int(row)]
    _, bucket, _, job, local = _past_job(folder, bucket, request)
    outs = sorted((f for f in job["files"] if "/outputs/" in f.path), key=lambda f: (str(f.uploaded_at or f.mtime or ""), f.path))
    pics = [local[f.path] for f in outs if f.path.lower().endswith((".png", ".jpg", ".jpeg", ".webp"))]
    videos = [local[f.path] for f in outs if f.path.lower().endswith((".mp4", ".webm", ".mov"))]
    files = [local[f.path] for f in job["files"] if "/outputs/" in f.path or "/inputs/" in f.path]
    info = _json_at(local.get(folder + "/job.json", ""))
    settings = _json_at(local.get(folder + "/settings.json", ""))
    t = TEXT[page_lang(request)]
    lines = [f"**{t.get(KIND_TAB.get(job['kind'], ''), job['kind'])}** · {_when(job)} · [{bucket}](https://huggingface.co/buckets/{bucket}) › {folder}"]
    if info.get("gpu_seconds"):
        lines.append(say("GPU used: {secs} s" if HAS_GPU else "CPU time: {secs} s", secs=f"{info['gpu_seconds']:g}"))
    shown = [(k, v) for k, v in settings.items() if k not in ("kind", "translated from") and v not in (None, "", [])]
    lines += [f"- {k}: {v['file'].split('/', 1)[-1] if isinstance(v, dict) else v}" for k, v in shown]
    if not settings:
        lines.append(say("This job's settings were not saved, so it shows its results only."))
    return (pics, videos[-1] if videos else None, files, "\n\n".join(lines[:2]) + ("\n\n" + "\n".join(lines[2:]) if lines[2:] else ""),
            folder, gr.update(visible=job["kind"] in FORMS and bool(settings or job["kind"] == "video")))


def _restore_video(folder, local, record, bucket, who):
    """A saved video back in VIDEOS with a new job id, its pieces as they were; changes save into the same folder."""
    run_id = uuid.uuid4().hex[:10]
    saver = Saver(who[0], who[1], "video", run_id, bucket=bucket)
    saver.folder, saver.ready, saver.pending_start = folder, True, []
    saver.saved, saver.pieces_saved = set(local.values()), set(local.values())
    saver.meta.update(_json_at(local.get(folder + "/job.json", "")))
    state = {"id": run_id, "t": time.time(), "pieces": [], "out": None, "ver": 0, "saver": saver, "lock": threading.Lock(),
             **{k: record[k] for k in ("fast", "w", "h", "seg_s", "frames", "each")}}
    previous = None
    for p in record["pieces"]:
        # a piece missing under pieces/ (saved before 2026-12-07 12:10) is the same file under outputs/
        found = [local.get(f"{folder}/{rel}") or local.get(f"{folder}/outputs/{os.path.basename(rel)}") for rel in (p["clip"], p["last"])]
        if not all(found):
            raise gr.Error(say("This video's pieces are not all in the bucket, so it cannot open with its pieces."))
        clip, last = found
        start = stage(previous) if previous else stage(video_frame(clip, "first"))
        state["pieces"].append({"clip": clip, "last": last, "start": start, **{k: p[k] for k in ("seed", "prompt", "deleted", "made", "skip")}})
        previous = last
    VIDEOS[run_id] = state
    _rebuild(state)
    return state


def past_reopen(folder, bucket, request: gr.Request = None):
    """Open in its tab: the job's settings and input pictures back in its form; a video also gets its pieces back."""
    hear(request)
    boxes = [c for form in FORMS.values() for c, _ in form]
    keep = [gr.update()] * len(boxes)
    if not folder:
        raise gr.Error(say("Click a job first."))
    _, bucket, who, job, local = _past_job(folder, bucket, request)
    kind = job["kind"]
    settings = _json_at(local.get(folder + "/settings.json", ""))
    updates = dict(zip(boxes, keep))
    for box, label in FORMS.get(kind, []):
        if label not in settings:
            continue
        value = settings[label]
        if isinstance(value, dict):
            path = local.get(f"{folder}/{value.get('file', '')}")
            if path:
                updates[box] = gr.update(value=path)
        else:
            updates[box] = gr.update(value=value)
    video_job, video_out = gr.update(), gr.update()
    text = say("Opened in its tab: change what you like, then press its button.")
    record = _json_at(local.get(folder + "/video.json", "")) if kind == "video" else {}
    if record.get("pieces"):
        state = _restore_video(folder, local, record, bucket, who)
        video_job, video_out = gr.update(value=state["id"]), gr.update(value=state["out"])
        text += " " + say("Its pieces are back: Add more, Delete and Make again work, and changes are saved in the same bucket folder.")
    gr.Info(text)
    return (gr.Tabs(selected=kind), *[updates[b] for b in boxes], video_job, video_out, text)


def bucket_choices(request: gr.Request):
    """The signed-in visitor's buckets for the picker. None yet: no picker, a link to make the first one.
    One or more: pick one (the studio's own name first if they have it), or make a new one."""
    hear(request)
    user, token = _who(request)
    if not token or not user:
        return gr.update(choices=[], value=None, visible=False), TEXT[page_lang(request)]["ae_sign_in_note"]
    try:
        names = sorted(b.id for b in HfApi(token=token).list_buckets(namespace=user))
    except Exception as err:  # noqa: BLE001
        log.warning("listing %s's buckets failed: %s", user, err)
        return gr.update(choices=[], value=None, visible=False), say("Could not list your buckets ({error}). Press ↻ to try again.", error=str(err)[-160:])
    if not names:
        return (gr.update(choices=[], value=None, visible=False),
                say("You have no bucket yet: [create your first one]({url}) (Private; **{name}** is a good name), then press ↻.", url=NEW_BUCKET_URL, name=BUCKET))
    own = f"{user}/{BUCKET}"
    value = own if own in names else names[0]
    # Gradio does not translate a label sent in an update, so it goes in the browser's language.
    return (gr.update(choices=names, value=value, visible=True, label=TEXT[page_lang(request)]["ae_save_bucket"]),
            say("Or [create a new bucket]({url}) (Private) and press ↻ to pick it.", url=NEW_BUCKET_URL))


def _saved(job, request=None):
    """Save the job's new results, and put where they went under its status."""
    saver = job.get("saver")
    if saver is None:
        return
    saver.renew(request)
    saver.outputs(_files_in(job["last"]))
    video = VIDEOS.get(job["run"].id)
    if video is not None and video.get("saver") is None:
        video["saver"] = saver
    if video is not None and video.get("saver") is saver and video["pieces"]:
        saver.video(video)
    last, note = job["last"], saver.note()
    if last and isinstance(last[-1], str) and not last[-1].endswith(note):
        # one note under the status: the newest (drop the one put there before, e.g. "make your bucket" once it exists)
        head, before = last[-1], job.get("note")
        if before and head.endswith("\n\n" + before):
            head = head[: -len(before) - 2]
        job["note"] = note
        job["last"] = _with_status(last, f"{head}\n\n{note}")


def _failed(job, request=None):
    """A job that broke off or was refused: what it made is kept, and its record says so instead of "running".
    Seconds added to a video that was already finished leave that video finished."""
    saver = job.get("saver")
    if saver is None:
        return
    try:
        _saved(job, request)
        was = saver.meta.get("state")
        saver.finish("failed" if was == "running" else was, job["run"].used)
    except Exception as err:  # noqa: BLE001  (the caller is telling why the job failed: that comes first)
        log.warning("the record of failed job %s was not written: %s", job["run"].id, err)


def _saving_from(request, kind, run, save, save_inputs, save_settings, inputs, settings, bucket=None):
    """A Saver when asked and possible, else None and the reason (shown under the status)."""
    if not save:
        return None, None
    user, token = _who(request)
    if not token or not user:
        return None, say("Not saved: sign in with Hugging Face (the button at the top) to keep results in a private bucket of your own.")
    saver = Saver(user, token, kind, run.id, bucket=(bucket or "").strip() or None)
    saver.start(inputs if save_inputs else [], settings if save_settings else None)
    return saver, None


def _settings_of(kind, labels, values):
    """The input files, and settings.json: each box's value by its English label; a file box names its file as saved
    under inputs/ (the n-th file is inputs/<n>-<name>), so Past jobs can put it back."""
    files, settings = [], {"kind": kind}
    for label, v in zip(labels, values):
        if isinstance(v, str) and os.path.isfile(v):
            files.append(v)
            settings[label] = {"file": f"inputs/{len(files)}-{os.path.basename(v)}"}
        else:
            settings[label] = v
    return files, settings


def job_title(settings):
    """A line for the Past jobs list: the longest text in the settings (the prompt, text or script)."""
    texts = [v for k, v in settings.items() if k != "kind" and isinstance(v, str) and len(v.strip()) > 3 and " " in v.strip()]
    return " ".join(max(texts, key=len).split())[:140] if texts else ""


def starter(fn, n_out, n_in, labels, kind):
    """start(request, *inputs, save, save_inputs, save_settings, bucket): the form's inputs, then the save boxes and the picked bucket."""
    def start(request: gr.Request, *args):
        hear(request)
        if no_gpu_for(kind):
            raise gr.Error(no_gpu_for(kind))
        values, (save, save_inputs, save_settings, bucket) = args[:n_in], args[n_in:n_in + 4]
        run = Run(values[-1])
        job = _new_job(JOBS, run, fn(*values, run=run), tuple([None] * (n_out - 1) + [say("Starting…")]))
        files, settings = _settings_of(kind, labels, values)
        job["saver"], why = _saving_from(request, kind, run, save, save_inputs, save_settings, files, settings, bucket)
        if why or job["saver"]:
            job["note"] = why or job["saver"].note()
            job["last"] = _with_status(job["last"], f"{say('Starting…')}\n\n{job['note']}")
        return (run.id, *job["last"], _tick())

    start.__name__ = "start_" + fn.__name__
    return start


def _paused_text(job):
    return say("Paused. Press Resume to go on, or Stop to keep what is finished. ({summary})", summary=job["run"].summary())


def stepper(n_out):
    def step(job_id, _tick_value, request: gr.Request = None):
        hear(request)
        keep = tuple([gr.update()] * (n_out + 1))
        job_id = (job_id or "").strip()
        job = JOBS.get(job_id)
        if not job:
            return keep
        if job["paused"]:
            return (*_with_status(job["last"], _paused_text(job)), gr.update())
        # One step at a time: a Resume or Stop while a step runs must not run the job twice at once.
        if not job["lock"].acquire(blocking=False):
            return keep
        try:
            state = _advance(job)
        except Exception as err:  # noqa: BLE001
            JOBS.pop(job_id, None)
            _failed(job, request)
            log.error("job %s failed:\n%s", job_id, traceback.format_exc())
            # The reason in the status line too, not only in a pop-up: raising would leave it on "Starting…".
            why = err.message if isinstance(err, gr.Error) else f"{type(err).__name__}: {str(err)[-600:]}"
            gr.Warning(why)
            return (*_with_status(job["last"], why), gr.update())
        finally:
            job["lock"].release()
        _saved(job, request)
        if state in ("done", "stopped"):
            if job.get("saver"):
                job["saver"].finish(state, job["run"].used)
            JOBS.pop(job_id, None)
            return (*job["last"], gr.update())
        if state == "waiting":
            return (*job["last"], gr.update())
        if job["paused"]:
            return (*_with_status(job["last"], _paused_text(job)), gr.update())
        return (*job["last"], _tick())

    step.__name__ = f"step{n_out}"
    return step


def pauser(n_out):
    def pause(job_id, request: gr.Request = None):
        hear(request)
        job = JOBS.get((job_id or "").strip())
        if not job:
            return tuple([gr.update()] * n_out)
        job["paused"] = True
        if job["lock"].locked():
            return _with_status(job["last"], say("Pausing after the piece on the GPU now…"))
        return _with_status(job["last"], _paused_text(job))

    return pause


def resumer(n_out):
    def resume(job_id, request: gr.Request = None):
        hear(request)
        job = JOBS.get((job_id or "").strip())
        if not job:
            raise gr.Error(say("No such job here: it finished, was stopped, sat unused for 4 hours, or the Space restarted."))
        job["paused"] = False
        return (*_with_status(job["last"], say("Going on… ({summary})", summary=job["run"].summary())), _tick())

    return resume


def stopper(n_out):
    def stop(job_id, request: gr.Request = None):
        hear(request)
        job = JOBS.get((job_id or "").strip())
        if not job:
            return tuple([gr.update()] * (n_out + 1))
        job["run"].stop = True
        job["paused"] = False
        # A step on the GPU now starts the next one when it ends, and that one stops; otherwise start it here.
        if job["lock"].locked():
            return (*_with_status(job["last"], say("Stopping after the piece on the GPU now, then keeping what is finished…")), gr.update())
        return (*_with_status(job["last"], say("Stopping: keeping what is finished…")), _tick())

    return stop


SAVE_BOXES = []  # the three save boxes and the bucket picker at the top of the page, set before the tabs


def saving_click(fn, kind, inputs):
    """A one-call job (image, edit) from the page, saved to the visitor's bucket like the long ones."""
    labels = [label_text(c, i) for i, c in enumerate(inputs)]
    n_in = len(inputs)
    FORMS[kind] = list(zip(inputs, labels))

    def click(request: gr.Request, *args):
        hear(request)
        if no_gpu_for(kind):
            raise gr.Error(no_gpu_for(kind))
        values, (save, save_inputs, save_settings, bucket) = args[:n_in], args[n_in:n_in + 4]
        run = Run(values[-1])
        files, settings = _settings_of(kind, labels, values)
        saver, why = _saving_from(request, kind, run, save, save_inputs, save_settings, files, settings, bucket)
        out = fn(*values, run=run)
        if saver:
            saver.outputs(_files_in(out))
            saver.finish("done", run.used)
        note = saver.note() if saver else why
        return (*out[:-1], f"{out[-1]}\n\n{note}") if note else out

    click.__name__ = f"click_{kind}"
    return click


def wire(button, fn, inputs, outputs, api_name):
    """Button starts the job; each change of a hidden counter runs one more GPU step.
    Pause halts the chain after the piece on the GPU; Resume starts it again (from the job id, so after a reload too);
    Stop ends the job at the next piece and keeps what is finished."""
    tick = gr.Number(value=0, visible=False)
    with gr.Row(equal_height=True):
        job = gr.Textbox(label=T("ae_job_id"), max_lines=1, scale=3)
        pause = gr.Button(T("ae_pause"), scale=1)
        resume = gr.Button(T("ae_resume"), scale=1)
        stop = gr.Button(T("ae_stop"), variant="stop", scale=2)
    n = len(outputs)
    labels = [label_text(c, i) for i, c in enumerate(inputs)]
    FORMS[api_name] = list(zip(inputs, labels))
    button.click(starter(fn, n, len(inputs), labels, api_name), [*inputs, *SAVE_BOXES], [job, *outputs, tick], api_name=api_name)
    tick.change(stepper(n), [job, tick], [*outputs, tick], api_name=False, concurrency_limit=8, show_progress="hidden")
    pause.click(pauser(n), [job], outputs, api_name=False, concurrency_limit=None, show_progress="hidden")
    resume.click(resumer(n), [job], [*outputs, tick], api_name=False, concurrency_limit=None, show_progress="hidden")
    stop.click(stopper(n), [job], [*outputs, tick], api_name=False, concurrency_limit=None, show_progress="hidden")
    return job, tick


def wire_more(button, fn, inputs, outputs, api_name, controls):
    """Another button that starts a job on the same Pause / Resume / Stop row (Add more). It saves into the first
    job's folder: its own start saves nothing."""
    job, tick = controls
    labels = [label_text(c, i) for i, c in enumerate(inputs)]
    base = starter(fn, len(outputs), len(inputs), labels, api_name)

    def start_more(request: gr.Request, *args):
        hear(request)
        args = list(args)
        video = VIDEOS.get(str(args[0] or "").strip())
        args[len(inputs)] = False  # the save box: the first job's saver carries on
        out = base(request, *args)
        new = JOBS.get(out[0])
        if video and new:
            VIDEOS[out[0]] = video  # the pieces view follows the job id box
            new["saver"] = video.get("saver")
            if new["saver"] is not None:
                new["saver"].renew(request)
        return out

    start_more.__name__ = "start_" + api_name
    button.click(start_more, [*inputs, *SAVE_BOXES], [job, *outputs, tick], api_name=False)


# ── API: start a job, then step it ─────────────────────────────────────────
# Every kind of work is a job. /start makes one; each /step runs at most one GPU call
# and returns where the job is. A caller loops on /step until done. One GPU call per
# request matters on ZeroGPU: the caller's GPU pass lasts about two minutes.

API_JOBS = {}
MAX_FETCH_BYTES = 40 * 1024 * 1024
MAX_FETCH_VIDEO_BYTES = 300 * 1024 * 1024


def _space_url():
    host = os.environ.get("SPACE_HOST")
    return f"https://{host}" if host else ""


def _file_url(path):
    return f"{_space_url()}/gradio_api/file={path}"


def _uploads_dir():
    """Gradio's upload folder (/gradio_api/upload puts files there)."""
    return os.path.realpath(os.environ.get("GRADIO_TEMP_DIR") or os.path.join(tempfile.gettempdir(), "gradio"))


def _local_dirs():
    """Where a file named by this Space's own address may be: its outputs and Gradio's upload folder."""
    return [os.path.realpath(OUT), _uploads_dir()]


# ── what an API job leaves on this Space's disk (2026-12-09): this Space only computes. The caller downloads
# the results at once, and keeps its copy in its own bucket when it asks; nothing here is meant to last.
INPUT_DROP = True             # an API job's downloaded or uploaded inputs: deleted when the job ends
RESULTS_KEEP_S = 3600         # an API job's results: an hour after it ends
LEFTOVER_KEEP_S = 24 * 3600   # anything else in the job folder or the upload folder (page jobs, jobs left unfinished)
_EXPIRING = []                # (when, job id)
_EXPIRING_LOCK = threading.Lock()
_LAST_SWEEP = [0.0]


def _drop(paths):
    for path in paths:
        try:
            os.remove(path)
        except OSError:
            pass


def _scratch_input(path):
    """An input this job brought here (a download, or a file sent to /gradio_api/upload), not another job's result."""
    real = os.path.realpath(path)
    zg = os.path.join(os.path.realpath(OUT), "zg") + os.sep
    return (real.startswith(zg) and os.path.basename(real).startswith("in_")) or real.startswith(_uploads_dir() + os.sep)


def _api_job_ended(job_id, run, saver, last=()):
    """Inputs go now (unless the bucket copy still waits for them); results go RESULTS_KEEP_S later, or with the day's
    leftovers when some never reached the bucket."""
    if INPUT_DROP and not (saver and getattr(saver, "pending_start", None)):
        _drop([p for p in (getattr(run, "inputs", None) or []) if isinstance(p, str) and _scratch_input(p)])
    if saver is not None and saver.error and saver.unsaved(_files_in(last)):
        log.warning("job %s ended with results not in %s: kept for a day", job_id, saver.bucket)
        return
    with _EXPIRING_LOCK:
        _EXPIRING.append((time.time() + RESULTS_KEEP_S, job_id))


def _sweep():
    """Results whose hour is up, and every 10 minutes anything older than a day. Called on each API call."""
    now = time.time()
    with _EXPIRING_LOCK:
        due = [job for when, job in _EXPIRING if when <= now]
        _EXPIRING[:] = [(when, job) for when, job in _EXPIRING if when > now]
    for job in due:
        if re.fullmatch(r"[A-Za-z0-9_-]{4,64}", job):
            _drop(glob.glob(os.path.join(OUT, "zg", glob.escape(job) + "_*")))
    if now - _LAST_SWEEP[0] < 600:
        return
    _LAST_SWEEP[0] = now
    for top in (os.path.join(OUT, "zg"), _uploads_dir()):
        for folder, dirs, files in os.walk(top, topdown=False):
            for name in files:
                path = os.path.join(folder, name)
                try:
                    if now - os.path.getmtime(path) > LEFTOVER_KEEP_S:
                        os.remove(path)
                except OSError:
                    pass
            if folder != top:
                try:
                    os.rmdir(folder)  # only when empty
                except OSError:
                    pass


def _fetch(url, kind):
    """A picture or sound given by URL: a file this Space made, or an http(s) download."""
    if not url:
        return None
    url = str(url).strip()
    mine = f"{_space_url()}/gradio_api/file="
    if mine != "/gradio_api/file=" and url.startswith(mine):
        path = os.path.realpath(url[len(mine):])
        # A file this Space made, or one sent to its /gradio_api/upload (a caller with no other place
        # to put a picture, such as the editor's guests, 2026-12-09).
        if any(path.startswith(d + os.sep) for d in _local_dirs()) and os.path.isfile(path):
            return path
        raise gr.Error(f"{kind}: that file is not on this Space any more.")
    if not url.startswith(("https://", "http://")):
        raise gr.Error(f"{kind}: give an http(s) URL.")
    import urllib.request

    ext = os.path.splitext(url.split("?", 1)[0])[1].lower()
    if ext not in (".png", ".jpg", ".jpeg", ".webp", ".wav", ".mp3", ".m4a", ".flac", ".ogg", ".mp4", ".webm", ".mov", ".glb"):
        ext = {"audio": ".wav", "video": ".mp4", "model": ".glb"}.get(kind, ".png")
    # A video to upscale is a 45 s piece at its own size: more than a picture or a sound.
    limit = MAX_FETCH_VIDEO_BYTES if kind == "video" else MAX_FETCH_BYTES
    dest = os.path.join(OUT, "zg", f"in_{uuid.uuid4().hex[:10]}{ext}")
    req = urllib.request.Request(url, headers={"User-Agent": "action-editor-studio"})
    with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as f:
        total = 0
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                raise gr.Error(f"{kind}: the file is over {limit // (1024 * 1024)} MB.")
            f.write(chunk)
    return dest


def _pick(value, choices, default):
    """Match a short API value ('qwen', '2.5', 'portrait') to the UI's wording."""
    v = str(value if value is not None else default).strip().lower()
    for c in choices:
        if c.lower().startswith(v) or v in c.lower():
            return c
    raise gr.Error(f"'{value}' is not one of: {', '.join(choices)}")


def _fetch_for(run, url, kind):
    """_fetch, noting the file on the run (an API job's inputs, saved when asked)."""
    path = _fetch(url, kind)
    if path and isinstance(getattr(run, "inputs", None), list):
        run.inputs.append(path)
    return path


def _job_generator(kind, p, run):
    seed = int(p.get("seed", 1))
    if kind == "image":
        model = _pick(p.get("model"), ["Qwen-Image (best text and detail)", "FLUX.2 klein 4B (fastest)"], "qwen")
        size = _pick(p.get("size"), list(SIZES), "Landscape 16:9")
        # Width and height in pixels, when the job gives them, win over the named size.
        dims = exact_size(p.get("width"), p.get("height"))

        def gen():
            yield make_image(model, p["prompt"], p.get("negative", ""), size, seed, p.get("budget", 5), run=run, dims=dims)
        return gen()
    if kind == "edit":
        model = _pick(p.get("model"), ["Qwen Image Edit 2511 (best)", "FLUX.2 klein 4B (fastest)"], "qwen")
        size = _pick(p.get("size"), [SAME_SIZE, *SIZES], "same")
        dims = exact_size(p.get("width"), p.get("height"))
        imgs = [_fetch_for(run, u, "image") for u in (p.get("images") or [])[:3]]
        imgs += [None] * (3 - len(imgs))

        def gen():
            yield edit_image(model, imgs[0], imgs[1], imgs[2], p["prompt"], size, seed, p.get("budget", 5), run=run, dims=dims)
        return gen()
    if kind == "video":
        model = _pick(p.get("model"), ["Wan 2.2 A14B (best)", "Fast: Wan 2.2 TI2V 5B"], "a14b")
        size = _pick(p.get("size"), list(VIDEO_SIZES), "Landscape 480p")
        piece = _pick(p.get("piece"), ["5 s pieces", "2.5 s pieces"], "5 s")
        return make_video(model, p["prompt"], _fetch_for(run, p.get("start_image"), "image"), size, float(p.get("seconds", 5)), piece,
                          seed, p.get("budget", 10), run=run, dims=clip_size(p.get("width"), p.get("height")))
    if kind == "talk":
        voice = _pick(p.get("voice"), VOICES, "af_heart")
        lang = voice_lang(voice) if p.get("translate") is False else p.get("language", "auto")
        return talk_page(_fetch_for(run, p.get("image"), "image"), _fetch_for(run, p.get("audio"), "audio"), p.get("text", ""),
                       lang, "", "", voice, p.get("prompt", ""),
                       _pick(p.get("shape"), ["Landscape", "Portrait"], "portrait"),
                       _pick(p.get("chunk"), ["5 s chunks", "2.5 s chunks"], "5 s"),
                       _pick(p.get("quality"), ["Fast (4 steps)", "Standard (20 steps, slower)"], "fast"),
                       seed, p.get("budget", 15), run=run, dims=clip_size(p.get("width"), p.get("height"), TALK_PIXELS))
    if kind == "interview":
        voice_a, voice_b = _pick(p.get("voice_a"), VOICES, "af_heart"), _pick(p.get("voice_b"), VOICES, "bm_george")
        # translate: false keeps every line as written (both voices read the script's own words).
        lang = "keep" if p.get("translate") is False else p.get("language", "auto")
        return interview_page(_fetch_for(run, p.get("left_image"), "image"), p.get("left", ""), _fetch_for(run, p.get("right_image"), "image"), p.get("right", ""),
                         _fetch_for(run, p.get("place_image"), "image"), p.get("place", ""), p["script"], lang, "", "",
                         voice_a, voice_b,
                         _pick(p.get("shape"), ["Landscape", "Portrait"], "portrait"),
                         _pick(p.get("chunk"), ["5 s chunks", "2.5 s chunks"], "5 s"),
                         _pick(p.get("quality"), ["Fast (4 steps)", "Standard (20 steps, slower)"], "fast"),
                         bool(p.get("close_shots", True)), seed, p.get("budget", 30), run=run,
                         dims=clip_size(p.get("width"), p.get("height"), TALK_PIXELS))
    if kind == "upscale":
        video = _fetch_for(run, p.get("video"), "video")
        image = None if video else _fetch_for(run, p.get("image"), "image")
        return upscale(video, image, p.get("scale", 2), p.get("budget", 10), run=run)
    if kind == "room":
        return make_room(p.get("room"), run)
    if kind == "object_bake":
        return bake_object(_fetch_for(run, p.get("source"), "model"), p.get("ops"), run)
    if kind == "product_mesh":
        return product_mesh(_fetch_for(run, p.get("image"), "image"), bool(p.get("clear_glass")), p.get("budget", 5), run=run)
    if kind == "voice":
        return clone_voice(p.get("text"), _fetch_for(run, p.get("reference"), "audio"), p.get("exaggeration"), seed, run)
    raise gr.Error("kind is one of: image, edit, video, talk, interview, upscale, room, object_bake, product_mesh, voice")


# ── rooms and object bakes: Blender on this Space's CPU (blender.py), no GPU call, so no ZeroGPU minutes.
# A room's wall photos are made right first by `edit` jobs (straightened, missing walls filled), sent by
# whoever drives the room (the editor, or the person's own Docker Space): this kind only builds the box.

ROOM_FACES = ("PosZ", "NegZ", "PosX", "NegX", "floor", "ceiling")
ROOM_KINDS = ("room", "stairwell", "shaft")
OBJECT_OPS = ("recenter", "unitScale", "flipY", "decimate", "reexport")
ROOM_SIDE_M = (0.5, 100.0)


def _room_spec(raw, run):
    """The room's spec as set-cuboid.py reads it, its photos downloaded here. Raises gr.Error on a bad one."""
    if not isinstance(raw, dict):
        raise gr.Error("room: give the room as {sizeMeters: {x, y, z}, photos: [{url, face}], name, kind, storey}.")
    size = raw.get("sizeMeters") if isinstance(raw.get("sizeMeters"), dict) else {}
    try:
        dims = {k: float(size[k]) for k in ("x", "y", "z")}
    except (KeyError, TypeError, ValueError) as err:
        raise gr.Error("room: sizeMeters needs x, y and z in metres.") from err
    if not all(ROOM_SIDE_M[0] <= v <= ROOM_SIDE_M[1] for v in dims.values()):
        raise gr.Error(f"room: each side is {ROOM_SIDE_M[0]:g} to {ROOM_SIDE_M[1]:g} metres.")
    photos, seen = [], set()
    for p in raw.get("photos") or []:
        face = p.get("face") if isinstance(p, dict) else None
        if face not in ROOM_FACES or face in seen or not p.get("url"):
            continue
        seen.add(face)
        photos.append({"face": face, "name": str(p.get("name") or face)[:80], "url": _fetch_for(run, p["url"], "image")})
    kind = raw.get("kind") if raw.get("kind") in ROOM_KINDS else "room"
    storey = raw.get("storey") if isinstance(raw.get("storey"), int) else 0
    return {"name": str(raw.get("name") or "Room")[:80], "kind": kind, "storey": storey, "sizeMeters": dims, "photos": photos}


def _blender_job(run, script, spec, step):
    """Write the spec, run the script, and give the GLB's path in this Space's output folder."""
    work = tempfile.mkdtemp(prefix=f"{run.id}_{step}_")
    try:
        spec_path = os.path.join(work, "spec.json")
        with open(spec_path, "w", encoding="utf-8") as f:
            json.dump(spec, f)
        out = os.path.join(OUT, "zg", f"{run.id}_{step}.glb")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        t = time.time()
        BLENDER.run(script, spec_path, out)
        run.log.append(f"blender {step}: {time.time() - t:.0f} s on the CPU")
        return out
    except RuntimeError as err:
        raise gr.Error(f"Blender: {err}") from err
    finally:
        shutil.rmtree(work, ignore_errors=True)


def make_room(raw, run):
    spec = _room_spec(raw, run)

    def gen():
        if run.stop:
            raise Stopped("Stopped.")
        yield None, "Building the room in Blender…"
        out = _blender_job(run, BLENDER.ROOM_SCRIPT, spec, "room")
        yield out, f"Room built in Blender ({os.path.getsize(out) // 1024} KB, {len(spec['photos'])} photos). No GPU time used."
    return gen()


def bake_object(source, ops, run):
    if not source:
        raise gr.Error("object_bake: give source, a link to the .glb to bake.")
    picked = [o for o in (ops if isinstance(ops, list) else []) if o in OBJECT_OPS] or ["recenter", "unitScale"]

    def gen():
        if run.stop:
            raise Stopped("Stopped.")
        yield None, "Baking the model in Blender…"
        out = _blender_job(run, BLENDER.BAKE_SCRIPT, {"source": source, "ops": picked}, "bake")
        yield out, f"Model baked in Blender ({os.path.getsize(out) // 1024} KB; {', '.join(picked)}). No GPU time used."
    return gen()


# ── a cloned voice (voice_clone.py): API only. Action Editor's HighLevel workflows send it, whose own machines have
# no graphics card; the editor and its GPU machines run the same engine themselves.

def _reference_wav(path):
    """The recording as the engine reads it: mono, 24 kHz, its first seconds."""
    shortest, longest = VOICE.REFERENCE_S
    dest = os.path.join(OUT, "zg", f"in_{uuid.uuid4().hex[:10]}.wav")
    done = subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", path, "-t", str(longest), "-ac", "1", "-ar", "24000", dest],
                          capture_output=True, text=True, check=False)
    if done.returncode != 0 or audio_seconds(dest) < shortest:
        _drop([dest])
        raise gr.Error("voice: the recording could not be read, or is shorter than a second.")
    return dest


def clone_voice(text, reference, exaggeration, seed, run):
    """Lines of text said in the voice of a short recording. Yields (sound, status)."""
    try:
        lines = VOICE.lines_of(text)
        amount = max(0.0, min(1.5, float(0.5 if exaggeration is None else exaggeration)))
    except (TypeError, ValueError) as err:
        raise gr.Error(f"voice: {err}") from err
    if not reference:
        raise gr.Error("voice: give reference, a link to about 10 seconds of the voice: one person speaking, no music.")

    def gen():
        for _ in range(VOICE.WAITS):
            if run.stop:
                raise Stopped("Stopped.")
            yield None, "Getting the voice ready…"
            try:
                if VOICE.ready():
                    break
            except RuntimeError as err:
                raise gr.Error(str(err)) from err
            # It waits on in the next request: this one's place is another job's meanwhile.
            yield NextStep()
        else:
            raise gr.Error("The voice engine is still being set up on this Space. Try again in a few minutes.")
        heard = _reference_wav(reference)
        try:
            VOICE.warm()
            yield NextStep()
            out = os.path.join(OUT, "zg", f"{run.id}_voice.wav")
            job = {"texts": lines, "reference": heard, "exaggeration": amount, "seed": seed, "out": out}
            got = {}

            def call(reserve):
                answer, took = VOICE.gpu_speak(job, reserve)
                got.update(answer)
                return took

            yield from run.gpu_wait(None, None, VOICE.estimate_s(lines), "voice", call=call)
        finally:
            _drop([heard])
        if got.get("error") or not os.path.isfile(out):
            raise gr.Error(f"The voice was not made: {got.get('error') or 'no sound came back'}")
        yield out, f"{got['seconds']:.1f} s of speech in the recording's voice. {run.summary()}"
    return gen()


def _files_in(out):
    found = []

    def walk(v):
        if isinstance(v, (list, tuple)):
            for x in v:
                walk(x)
        elif isinstance(v, str) and v.startswith(OUT) and os.path.isfile(v) and v not in found:
            found.append(v)
    walk(out)
    return found


def api_start(kind: str, params: dict, request: gr.Request = None) -> dict:
    """Start an image, video, talking clip, street interview or upscale on this Space's ZeroGPU, speech in a recording's voice too, billed to the caller's Hugging Face account, or a 3D room or object bake in Blender on its CPU (no GPU minutes). Returns {"job": id}: then call step_job with that id until "done" is true (each step is at most one GPU call). Pictures and sounds are https links.

    Args:
        kind: One of image, edit, video, talk, interview, upscale, room, object_bake, product_mesh, voice.
        params: The job's settings. image: prompt, model ("qwen" or "klein"), size ("9:16", "2:3", "4:5", "3:4", "1:1", "3:2", "4:3", "16:9" or "21:9"), negative, seed. edit: prompt, images (up to 3 links), model ("qwen" or "klein"), size ("same", the default: picture 1's shape; or a ratio as for image), seed. video: prompt, start_image (link, optional), model ("a14b" or "Fast"), size ("Landscape 480p", "Portrait 480p", "Landscape 720p", "Portrait 720p") or width and height (the frame in pixels, up to 720p's worth, for any other shape; talk and interview take them too, up to 640x640's worth), seconds (5 to 60), piece ("5 s" or "2.5 s"), seed. talk: image (link), text (or audio, a link), voice (a Kokoro voice in 8 languages, such as af_heart, bm_george, ef_dora, ff_siwis, jf_alpha, zf_xiaobei), language (the text's: en, es, fr, it, pt, hi, ja, zh, or auto), translate (default true: text in another language than the voice's is translated to it first), prompt, shape ("Landscape" or "Portrait"), quality ("Fast" or "Standard"). interview: script (lines "A: ..." and "B: ..."), left, right, place (descriptions) or left_image, right_image, place_image (links), voice_a, voice_b, language, translate (each line goes into its speaker's voice language), shape. upscale: video (link, up to 60 s) or image (link), scale (1.1 to 4; Real-ESRGAN, long side at most 3840). room: room ({sizeMeters: {x, y, z} in metres, photos: [{url, face}] with face PosZ, NegZ, PosX, NegX, floor or ceiling, name, kind ("room", "stairwell" or "shaft"), storey}); a .glb photo-mapped box, the photos used as given (fix them first with edit jobs). object_bake: source (link to a .glb, up to 40 MB), ops (any of recenter, unitScale, flipY, decimate, reexport; default recenter and unitScale). voice: text (English; one line, or a list of up to 12 lines of up to 300 characters, 1200 in all), reference (link to about 10 seconds of one person speaking, whose permission you have), exaggeration (0 to 1.5, default 0.5), seed; a .wav. Any kind: budget (most GPU minutes to use), save (true keeps results in a private bucket of the caller's), save_inputs, save_settings, bucket ("name/bucket").
    """
    hear(None)
    _sweep()
    params = dict(params or {})
    kind = str(kind).strip().lower()
    if no_gpu_for(kind):
        # An answer, not gr.Error: Gradio's call API hands callers an error without its message.
        return {"job": "", "done": True, "stopped": False, "paused": False, "refused": True, "files": [], "gpu_seconds": 0,
                "status": no_gpu_for(kind)}
    run = Run(params.get("budget"))
    run.inputs = []
    try:
        gen = _job_generator(kind, params, run)
    except KeyError as err:
        raise gr.Error(f"Missing setting: {err.args[0]}") from err
    job = _new_job(API_JOBS, run, gen, (), kind=kind)
    job["saver"], why = _saving_from(request, kind, run, bool(params.get("save")), bool(params.get("save_inputs")),
                                     bool(params.get("save_settings")), run.inputs, {"kind": kind, **params}, params.get("bucket"))
    if params.get("save") and (why or job["saver"] is None or job["saver"].error):
        # Storage before generation: a job asked to be kept starts only once its job.json (and settings and inputs)
        # are in the bucket, so no GPU second goes on results that would have nowhere to go.
        API_JOBS.pop(run.id, None)
        if INPUT_DROP:
            _drop([p for p in run.inputs if isinstance(p, str) and _scratch_input(p)])
        reason = why or (job["saver"].note() if job["saver"] else "")
        # An answer, not gr.Error: Gradio's call API hands callers an error without its message.
        return {"job": run.id, "done": True, "stopped": False, "paused": False, "refused": True, "files": [], "gpu_seconds": 0,
                "status": f"Not started: the job could not be written to your bucket first. {reason}".strip()}
    out = {"job": run.id, "done": False, "stopped": False, "paused": False, "status": "Started. Call /step with this job id."}
    if why or job["saver"]:
        out["saving"] = why or job["saver"].note()
    return out


def api_step(job: str, request: gr.Request = None) -> dict:
    """Run the next GPU call of a studio job (at most one) and say where it is. Call it again until "done" is true. Returns {"job", "done", "stopped", "paused", "status", "files": [links], "gpu_seconds", "saved_to"}. "paused" means the caller's GPU minutes ran out: call again when they refill. To pause yourself, just stop calling: the job waits up to 4 hours.

    Args:
        job: The job id start_job returned.
    """
    hear(None)
    _sweep()
    job = str(job).strip()
    j = API_JOBS.get(job)
    if not j:
        raise gr.Error("No such job here: it finished, was stopped, sat unused for 4 hours, or the Space restarted.")
    if not j["lock"].acquire(timeout=600):
        raise gr.Error("This job is busy with another request.")
    saver = j.get("saver")
    if saver is not None and not j["run"].stop:
        # Results not in the bucket yet (it stopped taking writes): save them again before making more. Still
        # failing, the job waits here (save_blocked) with nothing new made; /stop ends it and keeps what is finished.
        _saved(j, request)
        if saver.error and saver.unsaved(_files_in(j["last"])):
            j["lock"].release()
            return {"job": job, "done": False, "stopped": False, "paused": False, "save_blocked": True,
                    "status": "Waiting: the results so far could not be saved to your bucket.", "save_error": saver.error,
                    "files": [_file_url(f) for f in _files_in(j["last"])], "gpu_seconds": round(j["run"].used, 1),
                    "saved_to": f"{saver.bucket}/{saver.folder}", "saved_files": saver.count}
    try:
        state = _advance(j)
    except Exception as err:  # noqa: BLE001
        API_JOBS.pop(job, None)
        _failed(j, request)
        _api_job_ended(job, j["run"], j.get("saver"), j["last"])
        log.error("api job %s failed:\n%s", job, traceback.format_exc())
        if isinstance(err, gr.Error):
            raise
        raise gr.Error(f"{type(err).__name__}: {str(err)[-600:]}") from err
    finally:
        j["lock"].release()
    _saved(j, request)
    run, last = j["run"], j["last"]
    done = state in ("done", "stopped")
    status = next((x for x in reversed(last) if isinstance(x, str) and not x.startswith(OUT)), "")
    if done:
        if j.get("saver"):
            j["saver"].finish(state, run.used)
        API_JOBS.pop(job, None)
        _api_job_ended(job, run, j.get("saver"), last)
    if state == "waiting":
        j["paused"] = False  # the API has no Resume: the next /step tries the same call again
    out = {"job": job, "done": done, "stopped": state == "stopped", "paused": state == "waiting", "status": status,
           "files": [_file_url(f) for f in _files_in(last)], "gpu_seconds": round(run.used, 1)}
    if j.get("saver"):
        out["saved_to"] = f"{j['saver'].bucket}/{j['saver'].folder}"
        out["saved_files"] = j["saver"].count
        if j["saver"].error:
            out["save_error"] = j["saver"].error
    return out


def api_stop(job: str) -> dict:
    """Stop a studio job at its next piece and keep what is finished: a talking clip's finished chunks become a video (one short GPU call), a video or interview keeps its finished segments or lines. Returns what step_job returns, done.

    Args:
        job: The job id start_job returned.
    """
    hear(None)
    job = str(job).strip()
    j = API_JOBS.get(job)
    if not j:
        raise gr.Error("No such job here: it finished, was stopped, sat unused for 4 hours, or the Space restarted.")
    j["run"].stop = True
    for _ in range(4):  # at most one GPU call (the kept video), then the end
        r = api_step(job)
        if r["done"]:
            return r
    return r


API_DOC = """
### Use it from an AI assistant (MCP)

Claude and other assistants can run this Space's jobs themselves, billed to **your** Hugging Face account's GPU
minutes, talking to this Space directly. Two ways:

- **Through Hugging Face (claude.ai, the Claude apps, others):** add this Space at
  [huggingface.co/settings/mcp](https://huggingface.co/settings/mcp), then connect your assistant to
  `https://huggingface.co/mcp` and sign in with Hugging Face. No key to copy.
- **Straight to this Space (Claude Code and other MCP clients):** make a token at
  [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens/new?tokenType=read) (Read is enough; Write
  if you want results saved to your bucket), then

```
claude mcp add --transport http action-editor-studio {mcp_url} --header "Authorization: Bearer hf_..."
```

The assistant gets three tools: **start_job** (the settings below), **step_job** (call it until `done`) and **stop_job**.
Keep the token like a password: it spends your GPU minutes.

### Connect from your own code

Everything on this page can also be run from code. A job is started once, then stepped: each **step** runs at most
one GPU call and returns where the job is, so even long videos never hit ZeroGPU's per-call limit.
Pass your **Hugging Face token** (huggingface.co/settings/tokens, read access is enough): the GPU time is then
billed to your account, the same as using this page while signed in.

```python
from gradio_client import Client  # pip install gradio_client

client = Client("{repo}", token="hf_...")  # gradio_client 1.x calls this hf_token
job = client.predict("interview", {{
    "left": "A cheerful street reporter in her thirties, red jacket, holding a handheld microphone",
    "right": "A man in his fifties with a grey beard, flat cap and a green wool coat",
    "place": "A city market street in the morning with fruit stalls and striped awnings",
    "script": "A: What brings you to the market?\\nB: Fresh bread, always.",
}}, api_name="/start")
while True:
    r = client.predict(job["job"], api_name="/step")
    print(r["status"])
    if r["done"]:
        break
print(r["files"])  # URLs; download them with the header  Authorization: Bearer hf_...
```

**Keep results in your own bucket.** Add `"save": true` to the settings and the job's results go to a private
bucket in your token's account, `your-name/action-editor-studio` (or `"bucket": "your-name/another"`), one folder per job, as each piece is finished
(`"save_inputs": true` and `"save_settings": true` add the inputs and the settings). Each `/step` then says
`saved_to`. The token needs write access; a token that cannot create buckets needs the bucket made once first.

**Out of GPU minutes.** A `/step` whose GPU call ZeroGPU refuses for lack of minutes returns `paused: true` and
keeps the job and everything it made; call `/step` again once your minutes have refilled.

**Pause, resume, stop.** To pause, stop calling `/step`: the job waits here, and the next `/step` goes on from where
it was (within 4 hours, and until the Space restarts). `/stop` with the job id ends it before its next piece and keeps
what is finished: a video keeps its finished segments, an interview its finished lines, and a talking clip's finished
chunks are made into a video with the speech under them (one short GPU call). It returns what `/step` returns, with
`done` and `stopped` true. A piece already on the GPU always finishes first.

```python
r = client.predict(job["job"], api_name="/stop")
print(r["status"], r["files"])
```

**Kinds and their settings** (anything left out takes the default shown):

| kind | settings |
|---|---|
| `image` | `prompt`, `model` qwen \\| klein, `negative`, `size` 9:16 \\| 2:3 \\| 4:5 \\| 3:4 \\| 1:1 \\| 3:2 \\| 4:3 \\| 16:9 \\| 21:9, `seed`, `budget` 5 |
| `edit` | `prompt`, `images` (up to 3 URLs), `model` qwen \\| klein, `size` same (picture 1's shape, the default) or a ratio as for image, `seed`, `budget` 5 |
| `video` | `prompt`, `start_image` (URL, optional), `model` a14b \\| 5b, `size` ("Landscape 480p", "Portrait 720p", …) or `width` and `height` (any other shape), `seconds` 5, `piece` 5 \\| 2.5, `seed`, `budget` 10 |
| `talk` | `image` (URL), `text` or `audio` (URL), `voice` af_heart (54 voices in 8 languages: `ef_dora`, `ff_siwis`, `if_sara`, `pf_dora`, `hf_alpha`, `jf_alpha`, `zf_xiaobei`…), `language` auto, `translate` true (text in another language than the voice's is translated first), `prompt`, `shape` portrait \\| landscape or `width` and `height` (any other shape), `chunk` 5 \\| 2.5, `quality` fast \\| standard, `seed`, `budget` 15 |
| `interview` | `left`/`left_image`, `right`/`right_image`, `place`/`place_image`, `script` (lines start with A: or B:), `voice_a`, `voice_b`, `language` auto, `translate` true (each line in its speaker's voice language), `shape` or `width` and `height`, `chunk`, `quality`, `close_shots` true, `seed`, `budget` 30 |
| `upscale` | `video` (URL, up to 60 s, sound kept) or `image` (URL), `scale` 2 (1.1 to 4; Real-ESRGAN, long side at most 3840), `budget` 10 |
| `room` | `room`: `sizeMeters` {{x, y, z}} in metres, `photos` [{{url, face}}] (face PosZ \\| NegZ \\| PosX \\| NegX \\| floor \\| ceiling), `name`, `kind` room \\| stairwell \\| shaft, `storey`. A photo-mapped box as a .glb, built in Blender on this Space's CPU: no GPU minutes. Photos are used as given; straighten or fill them first with `edit` jobs |
| `object_bake` | `source` (URL of a .glb, up to 40 MB), `ops` recenter, unitScale (any of recenter \\| unitScale \\| flipY \\| decimate \\| reexport). Blender on the CPU, no GPU minutes |
| `product_mesh` | `image` (URL of a photo of one product), `clear_glass` false (true for clear glass or see-through packaging), `budget` 5. A 3D model as a .glb, made with TRELLIS as Action Editor's GPU machines make it: about a minute of GPU time, the texture baked on the CPU |
| `voice` | `text` (English: one line, or a list of up to 12 lines of up to 300 characters, 1,200 in all), `reference` (URL of about 10 seconds of one person speaking, no music), `exaggeration` 0.5 (0 to 1.5), `seed`, `budget`. The text said in that voice, as a .wav: Chatterbox, in one GPU call. Use only a voice whose owner said yes. Every sound carries Resemble AI's inaudible watermark |

Pictures and sounds are given as **https URLs**. A file this Space made (from `files`) can be passed straight back in.
`budget` is the most GPU minutes the job may use: a job that would go past it stops the same way and keeps what is
finished. Jobs and files last until the Space restarts.

**Other ways in:** the same two endpoints over HTTP (see *Use via API* at the bottom of the page for JavaScript and curl),
or **Duplicate this Space** (menu at the top right) to run it under your own account with your own settings.
"""

DEVELOPED_BY = """
<div style="display:flex;flex-direction:column;align-items:center;gap:8px;margin:24px 0 8px">
  <p style="margin:0;opacity:.8">{developed_by}: <span style="font-weight:500">John Cook</span></p>
  <div style="display:flex;align-items:center;gap:8px">
    <a href="https://www.linkedin.com/in/johntcook/" target="_blank" rel="noopener noreferrer" title="LinkedIn">
      <svg viewBox="0 0 24 24" width="24" height="24" fill="#0A66C2" role="img"><title>LinkedIn</title><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 0 1-2.063-2.065 2.064 2.064 0 1 1 2.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>
    </a>
    <a href="https://johncook.org/call" target="_blank" rel="noopener noreferrer"
       style="border:1px solid currentColor;border-radius:6px;padding:6px 12px;font-weight:500;text-decoration:none;color:inherit;opacity:.9">{book_call}</a>
    <a href="mailto:support@actioneditor.com" title="{email} support@actioneditor.com" style="color:inherit">
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img"><title>{email} support@actioneditor.com</title><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>
    </a>
  </div>
</div>
"""


def _check_api_info(blocks):
    """Log any API-info key orjson cannot write: that error leaves the 'Use via API' panel empty."""
    import orjson

    info = blocks.get_api_info()
    try:
        orjson.dumps(info, option=orjson.OPT_SERIALIZE_NUMPY, default=str)
        log.info("API info OK: %s", ", ".join(info["named_endpoints"]))
    except TypeError:
        def walk(v, path):
            if isinstance(v, dict):
                for k, x in v.items():
                    if not isinstance(k, str):
                        log.error("API info has a %s key %r at %s", type(k).__name__, k, path)
                    walk(x, f"{path}/{k}")
            elif isinstance(v, (list, tuple)):
                for i, x in enumerate(v):
                    walk(x, f"{path}[{i}]")
        walk(info, "")


# ── UI ─────────────────────────────────────────────────────────────────────

SIZE_KEYS = {"Square 1:1": "ae_sq_1_1", "Portrait 3:4": "ae_pt_3_4", "Portrait 9:16": "ae_pt_9_16", "Landscape 4:3": "ae_ls_4_3",
             "Portrait 2:3": "ae_pt_2_3", "Portrait 4:5": "ae_pt_4_5", "Landscape 3:2": "ae_ls_3_2", "Cinematic 21:9": "ae_cine_21_9",
             "Landscape 16:9": "ae_ls_16_9", "Landscape 480p": "ae_ls_480", "Portrait 480p": "ae_pt_480", "Landscape 720p": "ae_ls_720",
             "Portrait 720p": "ae_pt_720"}

with gr.Blocks(title="Action Editor Studio · ZeroGPU", theme=look_theme(), css=LOOK_CSS, head=LOOK_HEAD) as demo:
    tmd(T("ae_intro"))
    with gr.Row(equal_height=True):
        gr.LoginButton(scale=1)
        save_out = gr.Checkbox(value=True, label=T("ae_keep_results"), scale=2)
        save_in = gr.Checkbox(value=True, label=T("ae_keep_inputs"), scale=2)
        save_cfg = gr.Checkbox(value=True, label=T("ae_keep_settings"), scale=2)
    with gr.Row(equal_height=True):
        save_bucket = gr.Dropdown(choices=[], value=None, label=T("ae_save_bucket"), visible=False, scale=3)
        bucket_refresh = gr.Button(T("ae_refresh"), scale=0, min_width=120, size="sm")
        bucket_note = tmd(T("ae_sign_in_note"))
    tmd(T("ae_save_help"))
    SAVE_BOXES.extend([save_out, save_in, save_cfg, save_bucket])
    demo.load(bucket_choices, None, [save_bucket, bucket_note], api_name=False, show_progress="hidden")
    bucket_refresh.click(bucket_choices, None, [save_bucket, bucket_note], api_name=False, show_progress="hidden")
    with gr.Tabs() as tabs:
        with gr.Tab(T("ae_tab_image"), id="image"):
            with gr.Row():
                with gr.Column():
                    im_model = gr.Radio(tchoices(("ae_m_qwen", "Qwen-Image (best text and detail)"), ("ae_m_klein", "FLUX.2 klein 4B (fastest)")), value="Qwen-Image (best text and detail)", label=T("ae_model"))
                    im_prompt = gr.Textbox(label=T("ae_prompt"), lines=3, value="A street food stall at dusk with a hand-painted sign that reads 'NOODLES', warm light, photo")
                    im_neg = gr.Textbox(label=T("ae_leave_out"), value="blurry, low quality, watermark, deformed text")
                    im_size = gr.Dropdown(tchoices(*((SIZE_KEYS[k], k) for k in SIZES)), value="Landscape 16:9", label=T("ae_size"))
                    with gr.Row():
                        im_seed = gr.Number(label=T("ae_seed"), value=1, precision=0)
                        im_budget = gr.Number(label=T("ae_budget"), value=5)
                    im_go = gr.Button(T("ae_make_image"), variant="primary")
                with gr.Column():
                    im_out = gr.Image(type="filepath", label=T("ae_image"))
                    im_info = gr.Markdown()
            im_in = [im_model, im_prompt, im_neg, im_size, im_seed, im_budget]
            im_go.click(saving_click(make_image, "image", im_in), [*im_in, *SAVE_BOXES], [im_out, im_info], api_name="image")

        with gr.Tab(T("ae_tab_edit"), id="edit"):
            with gr.Row():
                with gr.Column():
                    ed_model = gr.Radio(tchoices(("ae_m_qwen_edit", "Qwen Image Edit 2511 (best)"), ("ae_m_klein", "FLUX.2 klein 4B (fastest)")), value="Qwen Image Edit 2511 (best)", label=T("ae_model"))
                    with gr.Row():
                        ed_1 = gr.Image(type="filepath", label=T("ae_pic1"))
                        ed_2 = gr.Image(type="filepath", label=T("ae_pic2"))
                        ed_3 = gr.Image(type="filepath", label=T("ae_pic3"))
                    ed_prompt = gr.Textbox(label=T("ae_what_change"), lines=3, value="Make it night time with neon reflections on wet ground")
                    ed_size = gr.Dropdown(tchoices(("ae_same_src", SAME_SIZE), *((SIZE_KEYS[k], k) for k in SIZES)), value=SAME_SIZE, label=T("ae_size"))
                    with gr.Row():
                        ed_seed = gr.Number(label=T("ae_seed"), value=1, precision=0)
                        ed_budget = gr.Number(label=T("ae_budget"), value=5)
                    ed_go = gr.Button(T("ae_edit_btn"), variant="primary")
                with gr.Column():
                    ed_out = gr.Image(type="filepath", label=T("ae_result"))
                    ed_info = gr.Markdown()
            ed_in = [ed_model, ed_1, ed_2, ed_3, ed_prompt, ed_size, ed_seed, ed_budget]
            ed_go.click(saving_click(edit_image, "edit", ed_in), [*ed_in, *SAVE_BOXES], [ed_out, ed_info], api_name="edit")

        with gr.Tab(T("ae_tab_video"), id="video"):
            with gr.Row():
                with gr.Column():
                    vd_model = gr.Radio(tchoices(("ae_m_wan14", "Wan 2.2 A14B (best)"), ("ae_m_wan5", "Fast: Wan 2.2 TI2V 5B")), value="Wan 2.2 A14B (best)", label=T("ae_model"))
                    vd_start = gr.Image(type="filepath", label=T("ae_start_pic"))
                    with gr.Accordion(T("ae_from_video_title"), open=False):
                        vd_from = gr.Video(label=T("ae_from_video"), sources=["upload"])
                        with gr.Row():
                            vd_from_first = gr.Button(T("ae_use_first"), size="sm")
                            vd_from_last = gr.Button(T("ae_use_last"), size="sm")
                    vd_prompt = gr.Textbox(label=T("ae_what_happens"), lines=3, value="A paper boat drifts down a rainy street gutter, the camera follows it slowly")
                    vd_size = gr.Dropdown(tchoices(*((SIZE_KEYS[k], k) for k in VIDEO_SIZES)), value="Landscape 480p", label=T("ae_size"))
                    with gr.Row():
                        vd_secs = gr.Slider(2.5, 30, value=5, step=2.5, label=T("ae_length"))
                        vd_seg = gr.Radio(tchoices(("ae_piece5", "5 s pieces"), ("ae_piece25", "2.5 s pieces")), value="5 s pieces", label=T("ae_gpu_call_per"))
                    with gr.Row():
                        vd_seed = gr.Number(label=T("ae_seed"), value=1, precision=0)
                        vd_budget = gr.Number(label=T("ae_budget"), value=10)
                    vd_est = gr.Markdown(video_estimate("Wan 2.2 A14B (best)", "Landscape 480p", 5, "5 s pieces")[2])
                    vd_go = gr.Button(T("ae_make_video"), variant="primary")
                with gr.Column():
                    vd_out = gr.Video(label=T("ae_video"))
                    vd_info = gr.Markdown()
            for c in (vd_model, vd_size, vd_secs, vd_seg):
                c.change(video_estimate_text, [vd_model, vd_size, vd_secs, vd_seg], vd_est, api_name=False, show_progress="hidden")
            demo.load(video_estimate_text, [vd_model, vd_size, vd_secs, vd_seg], vd_est, api_name=False, show_progress="hidden")
            vd_controls = wire(vd_go, make_video, [vd_model, vd_prompt, vd_start, vd_size, vd_secs, vd_seg, vd_seed, vd_budget], [vd_out, vd_info], "video")
            with gr.Group():
                tmd(T("ae_pieces_help"))
                with gr.Row():
                    with gr.Column(scale=3):
                        vd_pieces = gr.Gallery(label=T("ae_pieces"), columns=4, height=260, allow_preview=False, show_label=False, object_fit="contain")
                        vd_pieces_note = gr.Markdown(pieces_view(None)[1])
                    with gr.Column(scale=2):
                        vd_piece = gr.Video(label=T("ae_piece_clicked"), interactive=False)
                        vd_picked = gr.State(None)
                        vd_piece_prompt = gr.Textbox(label=T("ae_piece_prompt"), lines=2)
                        with gr.Row():
                            vd_del = gr.Button(T("ae_delete"))
                            vd_restore = gr.Button(T("ae_restore"))
                            vd_redo = gr.Button(T("ae_make_again"), variant="secondary")
                        with gr.Row():
                            vd_piece_first = gr.Button(T("ae_use_first"), size="sm")
                            vd_piece_last = gr.Button(T("ae_use_last"), size="sm")
            with gr.Group():
                tmd(T("ae_more_help"))
                vd_more_prompt = gr.Textbox(label=T("ae_more_prompt"), lines=2)
                with gr.Row(equal_height=True):
                    vd_more_secs = gr.Slider(2.5, 30, value=5, step=2.5, label=T("ae_add_secs"), scale=3)
                    vd_more_est = gr.Markdown()
                vd_more = gr.Button(T("ae_make_more"), variant="primary")
            vd_job = vd_controls[0]
            vd_out.change(pieces_view, [vd_job], [vd_pieces, vd_pieces_note], api_name=False, show_progress="hidden")
            demo.load(pieces_view, [vd_job], [vd_pieces, vd_pieces_note], api_name=False, show_progress="hidden")
            vd_pieces.select(piece_pick, [vd_job], [vd_picked, vd_piece, vd_piece_prompt], api_name=False, show_progress="hidden")
            vd_from_first.click(frame_to_start("first"), [vd_from, vd_out], vd_start, api_name=False)
            vd_from_last.click(frame_to_start("last"), [vd_from, vd_out], vd_start, api_name=False)
            vd_piece_first.click(frame_to_start("first"), [vd_piece, vd_piece], vd_start, api_name=False)
            vd_piece_last.click(frame_to_start("last"), [vd_piece, vd_piece], vd_start, api_name=False)
            vd_more_in = [vd_model, vd_size, vd_more_secs, vd_seg]
            for c in vd_more_in:
                c.change(video_estimate_text, vd_more_in, vd_more_est, api_name=False, show_progress="hidden")
            demo.load(video_estimate_text, vd_more_in, vd_more_est, api_name=False, show_progress="hidden")
            piece_outs = [vd_out, vd_info, vd_pieces, vd_pieces_note, vd_piece]
            vd_del.click(piece_delete, [vd_job, vd_picked], piece_outs, api_name=False)
            vd_restore.click(piece_restore, [vd_job, vd_picked], piece_outs, api_name=False)
            vd_redo.click(piece_redo, [vd_job, vd_picked, vd_piece_prompt, vd_budget], piece_outs, api_name=False, concurrency_limit=4)
            wire_more(vd_more, extend_video, [vd_job, vd_more_prompt, vd_more_secs, vd_seed, vd_budget], [vd_out, vd_info], "video_more", vd_controls)

        with gr.Tab(T("ae_tab_talking"), id="talk"):
            with gr.Row():
                with gr.Column():
                    tk_img = gr.Image(type="filepath", label=T("ae_person"))
                    tk_audio = gr.Audio(type="filepath", label=T("ae_speech"))
                    tk_text = gr.Textbox(label=T("ae_text_to_speak"), lines=3, value="Hi! I made this whole clip on my own Hugging Face GPU time, one short piece at a time.")
                    with gr.Row():
                        tk_lang = gr.Dropdown(lang_choices(), value="auto", label=T("ae_written_in"))
                        tk_voice = gr.Dropdown(VOICE_CHOICES, value="af_heart", label=T("ae_voice_typed"))
                    tk_spoken = gr.Textbox(label=T("ae_spoken"), lines=3, visible=False)
                    tk_made = gr.Textbox(label="translated from", visible=False)
                    tk_prompt = gr.Textbox(label=T("ae_how_move"), value="")
                    with gr.Row():
                        tk_orient = gr.Radio(tchoices(("ae_landscape", "Landscape"), ("ae_portrait", "Portrait")), value="Portrait", label=T("ae_shape"))
                        tk_chunk = gr.Radio(tchoices(("ae_chunk5", "5 s chunks"), ("ae_chunk25", "2.5 s chunks")), value="5 s chunks", label=T("ae_gpu_call_per"))
                        tk_quality = gr.Radio(tchoices(("ae_fast4", "Fast (4 steps)"), ("ae_standard20", "Standard (20 steps, slower)")), value="Fast (4 steps)", label=T("ae_quality"))
                    with gr.Row():
                        tk_seed = gr.Number(label=T("ae_seed"), value=1, precision=0)
                        tk_budget = gr.Number(label=T("ae_budget"), value=15)
                    tk_est = gr.Markdown()
                    tk_go = gr.Button(T("ae_make_talking"), variant="primary")
                with gr.Column():
                    tk_out = gr.Video(label=T("ae_talking_clip"))
                    tk_info = gr.Markdown()
            for c in (tk_audio, tk_text, tk_orient, tk_chunk, tk_quality):
                c.change(talk_estimate, [tk_audio, tk_text, tk_orient, tk_chunk, tk_quality], tk_est, api_name=False, show_progress="hidden")
            demo.load(talk_estimate, [tk_audio, tk_text, tk_orient, tk_chunk, tk_quality], tk_est, api_name=False, show_progress="hidden")
            tk_tr_in = [tk_text, tk_lang, tk_voice, tk_audio]
            for event in (tk_text.blur, tk_lang.change, tk_voice.change, tk_audio.change):
                event(talk_translation, tk_tr_in, [tk_spoken, tk_made], api_name=False, show_progress="minimal", concurrency_limit=2)
            wire(tk_go, talk_page, [tk_img, tk_audio, tk_text, tk_lang, tk_spoken, tk_made, tk_voice, tk_prompt, tk_orient, tk_chunk,
                                    tk_quality, tk_seed, tk_budget], [tk_out, tk_info], "talk")

        with gr.Tab(T("ae_tab_interview"), id="interview"):
            tmd(T("ae_iv_intro"))
            with gr.Row():
                with gr.Column():
                    with gr.Row():
                        iv_left_img = gr.Image(type="filepath", label=T("ae_person_a_img"))
                        iv_right_img = gr.Image(type="filepath", label=T("ae_person_b_img"))
                        iv_place_img = gr.Image(type="filepath", label=T("ae_place_img"))
                    iv_left = gr.Textbox(label=T("ae_person_a"), value="A cheerful street reporter in her thirties, short dark hair, red jacket, holding a handheld microphone")
                    iv_right = gr.Textbox(label=T("ae_person_b"), value="A man in his fifties with a grey beard, flat cap and a green wool coat")
                    iv_place = gr.Textbox(label=T("ae_place"), value="A city market street in the morning with fruit stalls and striped awnings")
                    iv_script = gr.Textbox(label=T("ae_script"), lines=6, value=(
                        "A: Excuse me, sir, what brings you to the market this morning?\n"
                        "B: Fresh bread, always. And the best oranges in town are right over there.\n"
                        "A: Do you come here every week?\n"
                        "B: Every Saturday for twenty years. It never gets old."))
                    with gr.Row():
                        iv_lang = gr.Dropdown(lang_choices(), value="auto", label=T("ae_written_in"))
                        iv_voice_a = gr.Dropdown(VOICE_CHOICES, value="af_heart", label=T("ae_voice_a"))
                        iv_voice_b = gr.Dropdown(VOICE_CHOICES, value="bm_george", label=T("ae_voice_b"))
                    iv_spoken = gr.Textbox(label=T("ae_spoken"), lines=6, visible=False)
                    iv_made = gr.Textbox(label="translated from", visible=False)
                    with gr.Row():
                        iv_orient = gr.Radio(tchoices(("ae_landscape", "Landscape"), ("ae_portrait", "Portrait")), value="Portrait", label=T("ae_shape"))
                        iv_chunk = gr.Radio(tchoices(("ae_chunk5", "5 s chunks"), ("ae_chunk25", "2.5 s chunks")), value="5 s chunks", label=T("ae_gpu_call_per"))
                        iv_quality = gr.Radio(tchoices(("ae_fast4", "Fast (4 steps)"), ("ae_standard20", "Standard (20 steps, slower)")), value="Fast (4 steps)", label=T("ae_quality"))
                        iv_singles = gr.Checkbox(value=True, label=T("ae_close_shots"))
                    with gr.Row():
                        iv_seed = gr.Number(label=T("ae_seed"), value=1, precision=0)
                        iv_budget = gr.Number(label=T("ae_budget"), value=30)
                    iv_est = gr.Markdown()
                    iv_go = gr.Button(T("ae_make_interview"), variant="primary")
                with gr.Column():
                    iv_pics = gr.Gallery(label=T("ae_pictures"), columns=3, height=300)
                    iv_out = gr.Video(label=T("ae_interview"))
                    iv_info = gr.Markdown()
            iv_est_inputs = [iv_script, iv_orient, iv_chunk, iv_quality, iv_singles]
            for c in iv_est_inputs:
                c.change(interview_estimate_text, iv_est_inputs, iv_est, api_name=False, show_progress="hidden")
            demo.load(interview_estimate_text, iv_est_inputs, iv_est, api_name=False, show_progress="hidden")
            iv_tr_in = [iv_script, iv_lang, iv_voice_a, iv_voice_b]
            for event in (iv_script.blur, iv_lang.change, iv_voice_a.change, iv_voice_b.change):
                event(interview_translation, iv_tr_in, [iv_spoken, iv_made], api_name=False, show_progress="minimal", concurrency_limit=2)
            wire(iv_go, interview_page, [iv_left_img, iv_left, iv_right_img, iv_right, iv_place_img, iv_place, iv_script, iv_lang, iv_spoken,
                                         iv_made, iv_voice_a, iv_voice_b, iv_orient, iv_chunk, iv_quality, iv_singles, iv_seed, iv_budget],
                 [iv_pics, iv_out, iv_info], "interview")

        with gr.Tab(T("ae_tab_upscale"), id="upscale"):
            tmd(T("ae_up_intro"))
            with gr.Row():
                with gr.Column():
                    up_video = gr.Video(label=T("ae_up_video"))
                    up_image = gr.Image(type="filepath", label=T("ae_up_picture"))
                    up_scale = gr.Radio(["2×", "3×", "4×"], value="2×", label=T("ae_up_scale"))
                    up_budget = gr.Number(label=T("ae_budget"), value=10)
                    up_go = gr.Button(T("ae_up_go"), variant="primary")
                with gr.Column():
                    up_out = gr.Video(label=T("ae_video"))
                    up_pic = gr.Image(type="filepath", label=T("ae_image"))
                    up_info = gr.Markdown()
            wire(up_go, upscale, [up_video, up_image, up_scale, up_budget], [up_out, up_pic, up_info], "upscale")

        with gr.Tab(T("ae_tab_mesh"), id="mesh"):
            tmd(T("ae_mesh_intro"))
            with gr.Row():
                with gr.Column():
                    mesh_photo = gr.Image(type="filepath", label=T("ae_mesh_photo"))
                    mesh_glass = gr.Checkbox(label=T("ae_mesh_glass"), value=False)
                    mesh_budget = gr.Number(label=T("ae_budget"), value=5)
                    mesh_go = gr.Button(T("ae_mesh_go"), variant="primary")
                with gr.Column():
                    mesh_view = gr.Model3D(label=T("ae_mesh_view"))
                    mesh_file = gr.File(label=T("ae_mesh_file"), interactive=False)
                    mesh_info = gr.Markdown()
            wire(mesh_go, product_mesh, [mesh_photo, mesh_glass, mesh_budget], [mesh_view, mesh_file, mesh_info], "product_mesh")

        with gr.Tab(T("ae_tab_past"), id="past"):
            tmd(T("ae_past_help"))
            with gr.Row(equal_height=True):
                past_note = gr.Markdown()
                past_refresh = gr.Button(T("ae_refresh"), scale=0, min_width=120, size="sm")
            past_table = gr.Dataframe(headers=["When", "Kind", "What", "How it ended", "Files"], interactive=False, wrap=True)
            past_folders = gr.State([])
            past_chosen = gr.State(None)
            with gr.Row():
                with gr.Column():
                    past_pics = gr.Gallery(label=T("ae_past_pictures"), columns=3, height=300)
                    past_video = gr.Video(label=T("ae_video"), interactive=False)
                with gr.Column():
                    past_details = gr.Markdown()
                    past_open_btn = gr.Button(T("ae_past_open"), variant="primary", visible=False)
                    past_files = gr.File(label=T("ae_past_files"), file_count="multiple", interactive=False)

        with gr.Tab(T("ae_tab_api"), id="api"):
            gr.Markdown(API_DOC.format(repo=os.environ.get("SPACE_ID", "actioneditor/action-editor-studio"),
                                       mcp_url=f"https://{os.environ.get('SPACE_HOST', 'actioneditor-action-editor-studio.hf.space')}/gradio_api/mcp/"))
    for past_trigger in (save_bucket.change, past_refresh.click):
        past_trigger(past_list, [save_bucket], [past_table, past_folders, past_note], api_name=False, show_progress="minimal")
    demo.load(past_list, [save_bucket], [past_table, past_folders, past_note], api_name=False, show_progress="hidden")
    past_table.select(past_open, [past_folders, save_bucket], [past_pics, past_video, past_files, past_details, past_chosen, past_open_btn],
                      api_name=False, show_progress="minimal")
    past_boxes = [c for form in FORMS.values() for c, _ in form]
    past_open_btn.click(past_reopen, [past_chosen, save_bucket], [tabs, *past_boxes, vd_job, vd_out, past_note], api_name=False)
    tmd(T("ae_promo"))
    tmd(T("ae_models_line"))
    footer = gr.HTML(developed_by())
    choice_boxes = [b for b in demo.blocks.values()
                    if isinstance(b, (gr.Radio, gr.Dropdown)) and any(c[0] in CHOICE_KEYS for c in (b.choices or []))]

    md_keys = [(b, k) for b, k in MD_KEYS if b is not bucket_note]  # bucket_choices fills the bucket note

    def translate_choices(request: gr.Request):
        table = TEXT[page_lang(request)]
        return ([gr.update(choices=[(table.get(CHOICE_KEYS.get(d, ""), d), v) for d, v in b.choices]) for b in choice_boxes]
                + [gr.update(value=table[k]) for _, k in md_keys])

    demo.load(translate_choices, None, choice_boxes + [b for b, _ in md_keys], api_name=False, show_progress="hidden")
    def footer_text(request: gr.Request):
        return developed_by(page_lang(request))

    demo.load(footer_text, None, footer, api_name=False, show_progress="hidden")
    gr.api(api_start, api_name="start", concurrency_limit=8)
    gr.api(api_step, api_name="step", concurrency_limit=8)
    gr.api(api_stop, api_name="stop", concurrency_limit=8)

# The page's own events stay out of the API listing: callers use /start, /step and /stop.
for _fn in demo.fns.values():
    if getattr(_fn, "api_name", None) not in ("start", "step", "stop"):
        _fn.show_api = False
try:
    _check_api_info(demo)
except Exception:  # noqa: BLE001
    log.error("API info check failed:\n%s", traceback.format_exc())


def _mcp_json_answers():
    """Gradio 5.49's MCP server writes a dict answer as str(dict) (Python quotes); send JSON instead, so an
    assistant reads the job's answer as it would from the HTTP API. Files and images keep Gradio's handling."""
    try:
        import gradio.mcp as gmcp
        from gradio_client import utils as cu
    except Exception as err:  # noqa: BLE001  (no MCP extra: nothing to patch)
        log.warning("mcp: not patched (%s)", err)
        return
    orig = gmcp.GradioMCPServer.postprocess_output_data

    def postprocess(self, data, root_url):
        if isinstance(data, list) and data and all(isinstance(x, (dict, list)) and not cu.is_file_obj_with_meta(x) for x in data):
            return [self.types.TextContent(type="text", text=json.dumps(x, default=str)) for x in data]
        return orig(self, data, root_url)

    gmcp.GradioMCPServer.postprocess_output_data = postprocess


_mcp_json_answers()
# MCP tools are named after the Space and the function: <space>_start_job, _step_job, _stop_job.
api_start.__name__, api_step.__name__, api_stop.__name__ = "start_job", "step_job", "stop_job"
# MCP at /gradio_api/mcp/ (Gradio passes the caller's headers on, so ZeroGPU bills the caller's token).
demo.queue(max_size=20).launch(allowed_paths=[OUT], show_error=True, mcp_server=True, i18n=T)
