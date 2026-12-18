#!/usr/bin/env python3
"""Sidecar TTS: kokoro-onnx for stock voices, chatterbox when --ref-audio is set.

Writes a PCM16 WAV. The Node pad/trim helper is the source of truth for duration.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import wave

_CLONE_UUID = re.compile(
	r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
	re.I,
)
# Kokoro ids start with the language letter. a/b are the two English sets.
_ID_LANG = {
	"a": "en",
	"b": "en",
	"e": "es",
	"f": "fr",
	"h": "hi",
	"i": "it",
	"j": "ja",
	"p": "pt",
	"z": "zh",
}
_STOP = {
	"en": ["the", "and", "is", "to", "of", "hello", "this", "you", "for", "with", "that", "a"],
	"es": ["el", "la", "los", "las", "que", "hola", "una", "es", "por", "para", "con", "del"],
	"fr": ["le", "les", "des", "une", "est", "bonjour", "je", "vous", "dans", "pour", "avec", "pas"],
	"it": ["il", "che", "non", "ciao", "una", "sono", "questo", "per", "con", "della"],
	"pt": ["não", "nao", "uma", "olá", "ola", "você", "voce", "para", "com", "dos", "das", "este"],
}


def _detect_script_lang(text: str) -> str:
	value = (text or "").strip()
	if not value:
		return ""
	if re.search(r"[\u3040-\u30ff]", value):
		return "ja"
	if re.search(r"[\u4e00-\u9fff]", value):
		return "zh"
	if re.search(r"[\u0900-\u097f]", value):
		return "hi"
	words = [w for w in re.split(r"[^a-zà-öø-ÿ']+", value.lower()) if w]
	if not words:
		return ""
	best = ""
	best_score = 0
	second = 0
	for code, vocab in _STOP.items():
		score = sum(1 for word in words if word in vocab)
		if score > best_score:
			second = best_score
			best_score = score
			best = code
		elif score > second:
			second = score
	if best_score >= 1 and best_score > second:
		return best
	return "en"


def translate_for_kokoro(text: str, voice: str) -> str:
	"""Speak the voice's language. Clones are not translated. A missing model keeps the original."""
	target = _ID_LANG.get((voice or " ")[:1].lower(), "")
	source = _detect_script_lang(text)
	if not source or not target or source == target:
		return text
	# The app's browser translation models through Node (src/translate-cli.mjs,
	# which keeps Argos on an image built before them); the Argos script alone
	# when that file is not here.
	here = os.path.dirname(os.path.abspath(__file__))
	cli = os.path.join(os.path.dirname(here), "src", "translate-cli.mjs")
	node = os.environ.get("EC_NODE_BIN") or shutil.which("node")
	script = os.path.join(here, "translate-script.py")
	if node and os.path.isfile(cli):
		command = [node, cli]
	elif os.path.isfile(script):
		command = [sys.executable, script]
	else:
		return text
	try:
		proc = subprocess.run(
			command,
			input=json.dumps({"text": text, "source": source, "target": target}),
			text=True,
			capture_output=True,
			timeout=120,
		)
	except Exception as exc:
		print(f"[tts-synth] translate skipped: {exc}", file=sys.stderr)
		return text
	out = (proc.stdout or "").strip()
	if proc.returncode != 0 or not out:
		err = (proc.stderr or "").strip().splitlines()
		print(
			f"[tts-synth] translate skipped: {err[-1] if err else proc.returncode}",
			file=sys.stderr,
		)
		return text
	print(f"[tts-synth] translated {source}->{target}", file=sys.stderr)
	return out


def write_silence(path: str, duration_sec: float, sr: int = 24000) -> None:
	n = max(1, int(duration_sec * sr))
	with wave.open(path, "wb") as w:
		w.setnchannels(1)
		w.setsampwidth(2)
		w.setframerate(sr)
		w.writeframes(b"\x00\x00" * n)


def _kokoro_repo_root():
	for base in (
		os.environ.get("HF_MODELS_DIR") or "",
		"/opt/models",
		"/data/models",
	):
		if not base:
			continue
		root = os.path.join(
			base, "onnx-community", "Kokoro-82M-v1.0-ONNX", "resolve", "main"
		)
		if os.path.isdir(root):
			return root
	return ""


def _pack_voice_bins(voice_dir: str, dest: str) -> str | None:
	import numpy as np

	files = [
		fn
		for fn in os.listdir(voice_dir)
		if fn.endswith(".bin") and os.path.isfile(os.path.join(voice_dir, fn))
	]
	if not files:
		return None
	packed = {}
	for fn in files:
		raw = np.fromfile(os.path.join(voice_dir, fn), dtype=np.float32)
		if raw.size == 510 * 1 * 256:
			raw = raw.reshape(510, 1, 256)
		elif raw.size == 256:
			raw = raw.reshape(1, 256)
		packed[os.path.splitext(fn)[0]] = raw
	os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
	np.savez(dest, **packed)
	return dest


def _official_kokoro_dir():
	for d in (
		"/opt/models/kokoro-onnx",
		"/data/models/kokoro-onnx",
		os.path.join(os.environ.get("HF_MODELS_DIR") or "/opt/models", "kokoro-onnx"),
	):
		if os.path.isdir(d):
			return d
	return ""


def _kokoro_paths():
	model = os.environ.get("KOKORO_ONNX_MODEL", "")
	voices = os.environ.get("KOKORO_ONNX_VOICES", "")
	if model and os.path.isfile(model) and voices and os.path.isfile(voices):
		return model, voices
	# thewh1teagle kokoro-onnx graph (int64 tokens). Prefer this over the
	# Transformers.js quantized ONNX, which expects float inputs and 400s.
	official = _official_kokoro_dir()
	if official:
		if not model or not os.path.isfile(model):
			for name in ("kokoro-v1.0.onnx", "kokoro-v1.0.int8.onnx"):
				cand = os.path.join(official, name)
				if os.path.isfile(cand):
					model = cand
					break
		if not voices or not os.path.isfile(voices):
			for name in ("voices-v1.0.bin", "voices.bin"):
				cand = os.path.join(official, name)
				if os.path.isfile(cand):
					voices = cand
					break
		if model and os.path.isfile(model) and voices and os.path.isfile(voices):
			return model, voices
	root = _kokoro_repo_root()
	if not root:
		return model, voices
	if not model or not os.path.isfile(model):
		for name in ("kokoro-v1.0.onnx", "onnx/model.onnx"):
			cand = os.path.join(root, name)
			if os.path.isfile(cand):
				model = cand
				break
	if not voices or not os.path.isfile(voices):
		for name in ("voices-v1.0.bin", "voices.bin", "voices.npz", "voices_kokoro_onnx.npz"):
			cand = os.path.join(root, name)
			if os.path.isfile(cand):
				voices = cand
				break
		else:
			voice_dir = os.path.join(root, "voices")
			cache = os.path.join(root, "voices_kokoro_onnx.npz")
			if os.path.isdir(voice_dir):
				voices = cache if os.path.isfile(cache) else (_pack_voice_bins(voice_dir, cache) or "")
	return model, voices


def _write_visemes(text: str, out: str, spoken=None, visemes_out: str = "") -> None:
	dest = visemes_out or (out + ".visemes.json")
	import importlib.util
	from pathlib import Path

	spec = importlib.util.spec_from_file_location(
		"tts_visemes_mod",
		Path(__file__).with_name("tts-visemes.py"),
	)
	mod = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(mod)
	# kokoro timings → whisper forced alignment → energy guess. Clone voices
	# (Chatterbox) return no timings, so alignment is the only real timing they
	# ever get; `source` lands in the log line below so a box that quietly lost
	# faster-whisper shows up as source=energy instead of just drifting.
	events, source = mod.events_for_speech(text, out, 0.0, spoken)
	mod.write_viseme_json(dest, events, source, text)
	mod.write_viseme_json(mod.LAST_VISEMES, events, source, text)
	print(f"[tts-synth] visemes {source} n={len(events)}", file=sys.stderr)


def synth_kokoro(text: str, voice: str, out: str, visemes_out: str = "") -> bool:
	try:
		from kokoro_onnx import Kokoro
	except ImportError:
		return False
	model, voices = _kokoro_paths()
	if not model or not os.path.isfile(model):
		return False
	try:
		k = Kokoro(model, voices) if voices else Kokoro(model)
		spoken = None
		if hasattr(k, "create_timed"):
			try:
				samples, sr, spoken = k.create_timed(text, voice=voice or "af_heart")
			except Exception as e:
				print(f"[tts-synth] create_timed skipped: {e}", file=sys.stderr)
				spoken = None
				samples, sr = k.create(text, voice=voice or "af_heart")
		else:
			samples, sr = k.create(text, voice=voice or "af_heart")
		import numpy as np

		pcm = np.clip(samples * 32767, -32768, 32767).astype("<i2")
		with wave.open(out, "wb") as w:
			w.setnchannels(1)
			w.setsampwidth(2)
			w.setframerate(int(sr))
			w.writeframes(pcm.tobytes())
		_write_visemes(text, out, spoken, visemes_out)
		return True
	except Exception as e:
		print(f"[tts-synth] kokoro failed: {e}", file=sys.stderr)
		return False


def synth_chatterbox(text: str, ref_audio: str, out: str) -> bool:
	if not ref_audio or not os.path.isfile(ref_audio):
		print("[tts-synth] chatterbox skipped: missing ref audio", file=sys.stderr)
		return False
	try:
		import sys
		import types

		import torch

		_orig = torch.load

		def _load(*args, **kwargs):
			kwargs.setdefault("weights_only", False)
			return _orig(*args, **kwargs)

		torch.load = _load
		# chatterbox 0.1.x calls perth.PerthImplicitWatermarker(); the
		# optional perth package often imports as a stub with that attr None.
		try:
			import perth
		except Exception:
			perth = types.ModuleType("perth")
			sys.modules["perth"] = perth
		if getattr(perth, "PerthImplicitWatermarker", None) is None:
			class _NoWatermark:
				def apply_watermark(self, wav, sample_rate=None, **kwargs):
					return wav

			perth.PerthImplicitWatermarker = _NoWatermark
		from chatterbox.tts import ChatterboxTTS
		import numpy as np
	except ImportError as e:
		print(f"[tts-synth] chatterbox import failed: {e}", file=sys.stderr)
		return False
	try:
		# Sidecar process: stay on CPU so Comfy can keep the GPU.
		device = os.environ.get("CHATTERBOX_DEVICE", "cpu")
		model = ChatterboxTTS.from_pretrained(device)
		wav = model.generate(text, audio_prompt_path=ref_audio)
		arr = np.asarray(wav)
		if hasattr(arr, "detach"):
			arr = arr.detach().cpu().numpy()
		arr = np.asarray(arr)
		if arr.ndim > 1:
			arr = arr[0]
		sr = int(getattr(model, "sr", 24000) or 24000)
		pcm = np.clip(arr * 32767, -32768, 32767).astype("<i2")
		if pcm.size < sr // 10:
			print("[tts-synth] chatterbox produced near-empty wav", file=sys.stderr)
			return False
		with wave.open(out, "wb") as w:
			w.setnchannels(1)
			w.setsampwidth(2)
			w.setframerate(sr)
			w.writeframes(pcm.tobytes())
		_write_visemes(text, out)
		return True
	except Exception as e:
		print(f"[tts-synth] chatterbox failed: {e}", file=sys.stderr)
		return False


def main() -> int:
	p = argparse.ArgumentParser()
	p.add_argument("--text", required=True)
	p.add_argument("--voice", default="af_heart")
	p.add_argument("--ref-audio", default="")
	p.add_argument("--out", required=True)
	p.add_argument("--visemes-out", default="")
	p.add_argument("--duration-sec", type=float, default=2.0)
	args = p.parse_args()
	os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)

	clone = (
		args.voice.startswith("clone:")
		or bool(args.ref_audio)
		or bool(_CLONE_UUID.match(args.voice or ""))
	)
	if args.ref_audio and synth_chatterbox(args.text, args.ref_audio, args.out):
		return 0
	if clone:
		print("[tts-synth] clone voice failed; not writing silence as success", file=sys.stderr)
		return 1
	spoken = translate_for_kokoro(args.text, args.voice)
	if synth_kokoro(spoken, args.voice, args.out, args.visemes_out):
		return 0
	write_silence(args.out, args.duration_sec)
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
