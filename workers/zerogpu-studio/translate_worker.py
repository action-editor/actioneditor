"""Translation models on the CPU, in one long-lived process of their own (like tts_worker.py: models loaded in the app
process can break later ZeroGPU calls). Reads JSON lines on stdin:
{"variant", "kind", "prefix"?, "srcLang"?, "tgtLang"?, "texts": [...]}, and answers each with one line,
"@@ " + {"out": [...]} or {"error": ...}.

Which model a pair uses, and the cutting into one sentence per text, come from the editor's own table
(lib/browser-ai/translate-models.ts, through speech.mjs): the variants are Helsinki-NLP opus-mt pairs (CC BY 4.0) and
M2M100 418M (MIT), here as their original PyTorch weights instead of the browser's Xenova ONNX copies."""
import json
import sys

import torch
from transformers import AutoModelForSeq2SeqLM, AutoTokenizer

torch.set_grad_enabled(False)
LOADED = {}  # variant -> (tokenizer, model); kept, the next script in the same pair is quick
KEEP = 3


def hub_id(variant):
    if variant.startswith("m2m100"):
        return f"facebook/{variant}"
    if variant.startswith("opus-mt-"):
        return f"Helsinki-NLP/{variant}"
    raise ValueError(f"unknown translation model {variant}")


def load(variant):
    if variant not in LOADED:
        while len(LOADED) >= KEEP:
            LOADED.pop(next(iter(LOADED)))
        repo = hub_id(variant)
        LOADED[variant] = (AutoTokenizer.from_pretrained(repo), AutoModelForSeq2SeqLM.from_pretrained(repo).eval())
    return LOADED[variant]


def translate(job):
    tok, model = load(job["variant"])
    texts = [(job.get("prefix") or "") + t for t in job["texts"]]
    out = []
    for i in range(0, len(texts), 8):
        batch = texts[i:i + 8]
        kw = {}
        if job["kind"] == "m2m100":
            tok.src_lang = job["srcLang"]
            kw["forced_bos_token_id"] = tok.get_lang_id(job["tgtLang"])
        enc = tok(batch, return_tensors="pt", padding=True, truncation=True, max_length=512)
        gen = model.generate(**enc, num_beams=4, max_new_tokens=512, **kw)
        out += tok.batch_decode(gen, skip_special_tokens=True)
    return out


for line in sys.stdin:
    if not line.strip():
        continue
    try:
        answer = {"out": translate(json.loads(line))}
    except Exception as err:  # noqa: BLE001
        answer = {"error": f"{type(err).__name__}: {err}"}
    sys.stdout.write("@@ " + json.dumps(answer, ensure_ascii=False) + "\n")
    sys.stdout.flush()
