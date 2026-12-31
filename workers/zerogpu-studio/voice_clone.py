"""A cloned voice on the lent card: Chatterbox (Resemble AI) says given lines in the voice of a short recording.

The API's kind `voice`. Action Editor makes built-in voices (Kokoro) on any processor; a cloned one needs a graphics
card, which the Spaces its HighLevel workflows run on have not. It is the engine the editor and the GPU boxes use for
the same voices, here as its makers' own PyTorch code.

The engine wants other versions of some libraries than ComfyUI does (transformers, numpy), so it gets a folder of its
own (voice-libs) and speaks in a process of its own (voice_worker.py), started inside the GPU call:
- the card is lent to this Space's container, and the call's process names it in CUDA_VISIBLE_DEVICES, which the
  helper inherits;
- when the lent time is over that process is stopped, and the helper ends with it (voice_worker.end_with);
- an error raised inside a GPU call comes back as its class name alone, so the helper's words come back as an answer.

The libraries (about 350 MB) and the four weight files (about 3.2 GB) are fetched once, in the background, when the
Space starts; a job that comes first waits for them. When that failed, a job that comes ten minutes later has it tried
again.

Chatterbox: MIT. Its weights: MIT. Every sound it makes carries Resemble AI's inaudible watermark (Perth, MIT), which
stays on: voice_worker.py speaks with it or not at all.
"""

import spaces  # ZeroGPU: app.py imports it first, before torch

import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import time

log = logging.getLogger("studio.voice")

HERE = os.path.dirname(os.path.abspath(__file__))
WORKER = os.path.join(HERE, "voice_worker.py")
LIBS = os.path.join(HERE, "voice-libs")
WEIGHTS = os.path.join(HERE, "voice-weights")
WEIGHTS_REPO = "ResembleAI/chatterbox"
WEIGHTS_SHA = "5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18"
# The English model. Its conds.pt (the engine's sample voice) is left out on purpose: a line can then never come out
# in another voice than the one asked for.
WEIGHT_FILES = ("ve.safetensors", "t3_cfg.safetensors", "s3gen.safetensors", "tokenizer.json")

# chatterbox-tts and what it calls, installed with --no-deps. The Space's own torch, torchaudio, soundfile, tqdm,
# regex, requests, huggingface_hub, packaging, pyyaml and Pillow serve it too. Not installed: gradio, onnx, pykakasi,
# spacy-pkuseg, pyloudnorm (its demo, a converter, and other languages than this model speaks).
PINS = (
    "chatterbox-tts==0.1.7",
    "s3tokenizer==0.3.0",
    "conformer==0.3.2",
    "resemble-perth==1.0.1",
    "transformers==5.2.0",
    "tokenizers==0.22.2",
    "diffusers==0.29.0",
    "safetensors==0.5.3",
    "einops==0.8.2",
    "omegaconf==2.4.0",
    "numpy==1.26.4",
    "scipy==1.17.1",
    "scikit-learn==1.10.0",
    "joblib==1.6.0",
    "cloudpickle==3.1.3",
    "threadpoolctl==3.8.0",
    "narwhals==2.31.0",
    "librosa==0.11.0",
    "numba==0.68.1",
    "llvmlite==0.50.0",
    "soxr==1.2.0",
    "audioread==3.1.0",
    "pooch==1.9.0",
    "platformdirs==4.16.0",
    "lazy-loader==0.6",
    "msgpack==1.2.4",
    "decorator==5.3.2",
)

MAX_CALL_S = 240
INSTALL_S = 10 * 60
CHECK_S = 5 * 60
RETRY_S = 10 * 60
# A job that waits for the set-up asks again with a request of its own each time (app.py clone_voice): 15 minutes in all.
WAIT_S = 30
WAITS = 30
SPARE_S = 8  # the helper gives up this long before the lent time is over: its answer then says so

# What one job may ask for: a workflow's narration is up to 400 characters, in pieces of at most 180.
MAX_LINES = 12
MAX_LINE_CHARS = 300
MAX_CHARS = 1200
# The recording: the engine listens to its first 10 seconds. The editor sends 15 at most.
REFERENCE_S = (1.0, 15.0)

STATE = {"ready": False, "error": None, "seconds": None}
_OVER = threading.Event()  # the set-up is over, well or not
_ENDED = [0.0]  # when
_LOCK = threading.Lock()


def _install():
    if os.path.isdir(LIBS):
        return
    part = LIBS + ".part"
    shutil.rmtree(part, ignore_errors=True)
    done = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--no-deps",
                           "--only-binary=:all:", "--target", part, *PINS], capture_output=True, text=True, timeout=INSTALL_S)
    if done.returncode != 0:
        raise RuntimeError("its libraries could not be installed: " + (done.stderr or done.stdout).strip()[-400:])
    os.rename(part, LIBS)


def _fetch_weights():
    from huggingface_hub import hf_hub_download

    for name in WEIGHT_FILES:
        hf_hub_download(repo_id=WEIGHTS_REPO, filename=name, revision=WEIGHTS_SHA, local_dir=WEIGHTS)


def _ask(job, timeout_s, card=True):
    """One job for the helper, and its answer. Never raises: {"error": ...} says what went wrong."""
    env = {**os.environ, "PYTHONPATH": LIBS, "PYTHONNOUSERSITE": "1", "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
           "TOKENIZERS_PARALLELISM": "false"}
    if not card:
        env["CUDA_VISIBLE_DEVICES"] = ""
    try:
        done = subprocess.run([sys.executable, WORKER], input=json.dumps({**job, "parent": os.getpid()}), capture_output=True,
                              text=True, timeout=timeout_s, cwd=HERE, env=env)
        for line in reversed(done.stdout.splitlines()):
            if line.startswith("@@ "):
                return json.loads(line[3:])
        return {"error": (done.stderr or done.stdout).strip()[-400:] or f"it ended without an answer ({done.returncode})"}
    except subprocess.TimeoutExpired:
        return {"error": f"it was not done after {int(timeout_s)} seconds"}
    except Exception as err:  # noqa: BLE001
        return {"error": f"{type(err).__name__}: {str(err)[-400:]}"}


def _setup():
    t = time.time()
    try:
        _install()
        _fetch_weights()
        answer = _ask({"check": True}, CHECK_S, card=False)
        if answer.get("error"):
            raise RuntimeError(answer["error"])
        STATE.update(ready=True, error=None)
        log.info("voice engine ready after %.0f s", time.time() - t)
    except Exception as err:  # noqa: BLE001
        STATE["error"] = f"{type(err).__name__}: {str(err)[-400:]}"
        log.error("voice engine: set-up failed: %s", STATE["error"])
    finally:
        STATE["seconds"] = round(time.time() - t, 1)
        _ENDED[0] = time.time()
        _OVER.set()


def start_setup():
    """Called when the Space starts; returns at once."""
    threading.Thread(target=_setup, name="voice-setup", daemon=True).start()


def ready(wait_s=WAIT_S):
    """Whether the engine can speak: False while it is still being set up after so many seconds. Raises when the set-up
    failed; from RETRY_S after that, the next job starts it again. Why it failed is in the log and in STATE."""
    with _LOCK:
        if _OVER.is_set() and not STATE["ready"] and time.time() - _ENDED[0] >= RETRY_S:
            _OVER.clear()
            start_setup()
    if not _OVER.wait(wait_s):
        return False
    if not STATE["ready"]:
        raise RuntimeError("The voice engine could not be set up on this Space. Try again in about ten minutes.")
    return True


def lines_of(text):
    """The lines to say, from one text or a list of them. Raises ValueError, in words, on more than a job may hold."""
    lines = [" ".join(str(x).split()) for x in (text if isinstance(text, (list, tuple)) else [text]) if x is not None]
    lines = [x for x in lines if x]
    if not lines:
        raise ValueError("give text, the words to say.")
    if len(lines) > MAX_LINES or any(len(x) > MAX_LINE_CHARS for x in lines) or sum(map(len, lines)) > MAX_CHARS:
        raise ValueError(f"text is one line or a list of up to {MAX_LINES}, each up to {MAX_LINE_CHARS} characters, {MAX_CHARS} in all.")
    return lines


def estimate_s(lines):
    """GPU seconds for these lines: starting the helper and loading the model, then the speech. A little above the first
    real calls (2026-12-31): 18 s for 46 characters, 24 s for 366."""
    return 20 + sum(map(len, lines)) * 0.025


def warm():
    """Read the weights once, so that they come from memory once the card is lent: this costs the caller nothing."""
    for name in WEIGHT_FILES:
        with open(os.path.join(WEIGHTS, name), "rb") as f:
            while f.read(1 << 24):
                pass


def _speak_duration(job, gpu_s):
    return int(max(20, min(MAX_CALL_S, gpu_s)))


@spaces.GPU(duration=_speak_duration)
def gpu_speak(job, gpu_s):
    """One narration on the lent card. Returns the helper's answer and the seconds the call took."""
    t = time.time()
    answer = _ask({**job, "weights": WEIGHTS, "device": "cuda"}, max(10, _speak_duration(job, gpu_s) - SPARE_S))
    return answer, round(time.time() - t, 1)
