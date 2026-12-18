"""Kokoro speech in its own process: reads {"text" or "phonemes", "voice", "speed", "tail_s", "out"} as JSON on stdin, writes a 24 kHz wav,
prints {"seconds": ...}. Kept out of the app process: loading Kokoro there left later ZeroGPU calls with
"No CUDA GPUs are available" in their worker."""
import json
import sys
import types

# kokoro.pipeline imports misaki.espeak, which loads the eSpeak library. A stand-in whose fallback
# cannot start leaves English G2P on its own dictionaries: Kokoro then skips words it has no pronunciation for.
stub = types.ModuleType("misaki.espeak")


class EspeakFallback:
    def __init__(self, *a, **k):
        raise RuntimeError("eSpeak is not installed here")


class EspeakG2P(EspeakFallback):
    pass


stub.EspeakFallback = EspeakFallback
stub.EspeakG2P = EspeakG2P
sys.modules["misaki.espeak"] = stub

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
from kokoro import KPipeline  # noqa: E402

job = json.load(sys.stdin)
voice = job["voice"]
speed = float(job.get("speed", 1.0))
pipe = KPipeline(lang_code="b" if voice.startswith("b") else "a", repo_id="hexgrad/Kokoro-82M", device="cpu")
if job.get("phonemes"):
    # Every other language: phonemes from the editor's own rules (speech.mjs), in pieces Kokoro reads whole. Kokoro's
    # own pipelines for them need eSpeak; the English pipeline here only carries the model and loads the voice.
    parts = [np.asarray(r.audio, dtype=np.float32) for ps in job["phonemes"] for r in pipe.generate_from_tokens(ps, voice=voice, speed=speed)
             if r.audio is not None]
else:
    parts = [np.asarray(a, dtype=np.float32) for _, _, a in pipe(job["text"], voice=voice, speed=speed) if a is not None]
if not parts:
    print(json.dumps({"error": "no speech"}))
    sys.exit(0)
wav = np.concatenate(parts + [np.zeros(int(24000 * float(job.get("tail_s", 0.7))), dtype=np.float32)])
sf.write(job["out"], wav, 24000)
print(json.dumps({"seconds": len(wav) / 24000}))
