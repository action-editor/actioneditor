"""Chatterbox in a process of its own: reads one job as JSON on stdin, answers with one line, "@@ " + JSON.

{"texts": [...], "reference", "exaggeration", "seed", "weights", "device", "out"} says each text in the voice of the
reference recording, writes them as one 24 kHz mono wav, and answers {"seconds", "parts", "load_s", "speak_s"}.
{"check": true} proves the installation without the model (voice_clone.py runs it on the CPU when the Space starts).
Every failure is answered, {"error": ...}: an error raised inside a GPU call reaches the Space as its class name alone.

Started by voice_clone.py, whose folder of pinned libraries (PYTHONPATH) this process alone uses."""
import array
import contextlib
import ctypes
import importlib
import importlib.machinery
import json
import math
import os
import signal
import sys
import tempfile
import time
import types
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
# The studio's own modules (blender.py, mesh/, speech/) are nothing the engine should find under those names.
sys.path[:] = [p for p in sys.path if os.path.abspath(p or ".") != HERE]

RATE = 24000    # the engine's (S3GEN_SR)
GAP_S = 0.12    # between two texts, as in the editor (lib/tts/chatterbox-client.ts SILENCE_GAP_SEC)


def end_with(parent):
    """Die with the process that started this one. The card is lent to that process: when its time is over it is
    stopped, and a helper left behind would go on using a card that is somebody else's by then."""
    if not sys.platform.startswith("linux") or not parent:
        return
    ctypes.CDLL(None, use_errno=True).prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG
    if os.getppid() != parent:  # it ended before the line above
        os._exit(1)


@contextlib.contextmanager
def stand_in(name, **members):
    """A module under this name while the block runs, where none is installed."""
    try:
        importlib.import_module(name)
        installed = True
    except ImportError:
        installed = False
    if not installed:
        module = types.ModuleType(name)
        module.__spec__ = importlib.machinery.ModuleSpec(name, None)
        module.__dict__.update(members)
        sys.modules[name] = module
    try:
        yield
    finally:
        if not installed:
            sys.modules.pop(name, None)


def resource_filename(package, name):
    """setuptools' own, which newer versions no longer have: a file beside a package."""
    return os.path.join(os.path.dirname(os.path.abspath(sys.modules[package].__file__)), name)


def engine():
    """The engine and its watermark. Two of the packages ask at import for a module this Space may not have:
    - s3tokenizer for onnx, which only its converter of other weights uses;
    - perth, the makers' inaudible watermark, for pkg_resources, to find its own weights. Where that is missing perth
      quietly offers no watermark, so it gets the one function it calls: no speech leaves here without the watermark."""
    with stand_in("onnx"):
        importlib.import_module("s3tokenizer")
    with stand_in("pkg_resources", resource_filename=resource_filename):
        import perth
    if getattr(perth, "PerthImplicitWatermarker", None) is None:
        raise RuntimeError("the watermark could not be loaded")
    from chatterbox.tts import ChatterboxTTS

    return ChatterboxTTS, perth


def write_wav(path, parts):
    """Mono, 16 bits, the parts (lists of samples from -1 to 1) with a short silence between them. Returns its seconds."""
    sound = list(parts[0])
    for part in parts[1:]:
        sound += [0.0] * int(RATE * GAP_S)
        sound += part
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes(array.array("h", (int(max(-1.0, min(1.0, x)) * 32767) for x in sound)).tobytes())
    return len(sound) / RATE


def check():
    """What a job needs besides the model, once, on half a second of tone: reading a recording, what the engine does
    with it before the model, and the watermark. It also compiles librosa's functions, which takes a while."""
    import librosa

    _tts, perth = engine()
    with tempfile.TemporaryDirectory() as folder:
        tone = os.path.join(folder, "tone.wav")
        write_wav(tone, [[0.1 * math.sin(2 * math.pi * 220 * i / RATE) for i in range(RATE // 2)]])
        sound, _rate = librosa.load(tone, sr=RATE)
    low = librosa.resample(sound, orig_sr=RATE, target_sr=16000)
    librosa.effects.trim(low, top_db=20)
    librosa.feature.melspectrogram(y=low, sr=16000)
    marked = perth.PerthImplicitWatermarker().apply_watermark(sound, sample_rate=RATE)
    if len(marked) < len(sound) // 2:
        raise RuntimeError("the watermark gave no sound back")
    return {"ok": True}


def speak(job):
    import torch

    t = time.time()
    tts, _perth = engine()
    torch.manual_seed(int(job["seed"]))
    model = tts.from_local(job["weights"], job["device"])
    exaggeration = float(job["exaggeration"])
    model.prepare_conditionals(job["reference"], exaggeration=exaggeration)
    loaded = time.time()
    parts = []
    for text in job["texts"]:
        parts.append(model.generate(text, exaggeration=exaggeration).reshape(-1).tolist())
    if not all(parts):
        raise RuntimeError("the engine made no sound")
    seconds = write_wav(job["out"], parts)
    return {"seconds": round(seconds, 2), "parts": len(parts), "load_s": round(loaded - t, 1),
            "speak_s": round(time.time() - loaded, 1)}


def main():
    job = json.load(sys.stdin)
    end_with(job.get("parent"))
    try:
        answer = check() if job.get("check") else speak(job)
    except Exception as err:  # noqa: BLE001
        answer = {"error": f"{type(err).__name__}: {str(err)[-400:]}"}
    sys.stdout.write("\n@@ " + json.dumps(answer) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
