#!/usr/bin/env python3
"""Phoneme → Oculus viseme timeline for talking overlay.

Timing sources, best first:

  kokoro   the ONNX exposed per-phoneme durations (exact, but Kokoro only)
  whisper  forced alignment — faster-whisper word timings off the rendered wav,
           CMUdict phonemes spread inside each word's real window
  energy   the known script laid on RMS peaks (a guess; last resort)

Clone voices go through Chatterbox, which returns no timings, so before the
whisper path every production job fell back to `energy`. That guess is what
made stylized mouths drift off the words: the aligner downstream is only ever
as good as the timeline handed to it.

Everything here degrades rather than raises. A box without faster-whisper or
g2p_en keeps working on the older paths.
"""
from __future__ import annotations

import difflib
import json
import os
import re
import subprocess
import sys
import time
import wave

# ARPABET / IPA / letter → Oculus viseme (same ids as viseme-vrm-bridge).
_PHONE_VISEME = {
	"sil": "sil",
	"sp": "sil",
	" ": "sil",
	"p": "PP",
	"b": "PP",
	"m": "PP",
	"f": "FF",
	"v": "FF",
	"th": "TH",
	"dh": "TH",
	"θ": "TH",
	"ð": "TH",
	"t": "DD",
	"d": "DD",
	"n": "nn",
	"l": "nn",
	"k": "kk",
	"g": "kk",
	"ng": "kk",
	"ŋ": "kk",
	"ch": "CH",
	"jh": "CH",
	"sh": "CH",
	"zh": "CH",
	"tʃ": "CH",
	"dʒ": "CH",
	"ʃ": "CH",
	"ʒ": "CH",
	"s": "SS",
	"z": "SS",
	"r": "RR",
	"ɹ": "RR",
	"er": "RR",
	"aa": "aa",
	"ah": "aa",
	"ao": "aa",
	"æ": "aa",
	"ɑ": "aa",
	"ʌ": "aa",
	"a": "aa",
	"eh": "E",
	"ae": "E",
	"ɛ": "E",
	"e": "E",
	"ih": "I",
	"iy": "I",
	"ɪ": "I",
	"i": "I",
	"y": "I",
	"ow": "O",
	"oy": "O",
	"ɔ": "O",
	"o": "O",
	"uw": "U",
	"uh": "U",
	"w": "U",
	"u": "U",
	"ʊ": "U",
	"ə": "aa",
	"hh": "aa",
	"h": "aa",
}

_WORD_RE = re.compile(r"[A-Za-z']+")
_PHONE_SPLIT = re.compile(
	r"tʃ|dʒ|θ|ð|ʃ|ʒ|ŋ|ɹ|æ|ɑ|ʌ|ɛ|ɪ|ɔ|ʊ|ə|ch|jh|sh|zh|th|dh|ng|er|aa|ah|ao|eh|ae|ih|iy|ow|oy|uw|uh|hh|[A-Za-zæɑʌɛɪɔʊəθðʃʒŋɹ]"
)


def phone_to_viseme(phone: str) -> str:
	p = str(phone or "").strip()
	if not p:
		return "sil"
	key = p.lower()
	if key in _PHONE_VISEME:
		return _PHONE_VISEME[key]
	if len(p) >= 2 and p[:2].lower() in _PHONE_VISEME:
		return _PHONE_VISEME[p[:2].lower()]
	return _PHONE_VISEME.get(p[0].lower(), "aa")


def _fallback_word(word: str) -> list[str]:
	out = []
	i = 0
	w = word.lower()
	digraphs = ("ch", "sh", "th", "ng", "ph", "wh", "qu")
	while i < len(w):
		if w[i : i + 2] in digraphs:
			pair = w[i : i + 2]
			out.append({"ph": "F", "th": "TH", "ng": "NG", "ch": "CH", "sh": "SH", "wh": "W", "qu": "K"}[pair])
			i += 2
			continue
		ch = w[i]
		i += 1
		if ch in "aeiou":
			out.append({"a": "AA", "e": "EH", "i": "IH", "o": "OW", "u": "AH"}[ch])
		elif ch in "pbm":
			out.append(ch.upper())
		elif ch in "fv":
			out.append("F")
		elif ch in "sz":
			out.append("S")
		elif ch in "kgc":
			out.append("K")
		elif ch == "j":
			out.append("JH")
		elif ch == "r":
			out.append("R")
		elif ch == "w":
			out.append("W")
		elif ch == "y":
			out.append("IY")
		elif ch == "h":
			out.append("HH")
		elif ch in "tdnl":
			out.append(ch.upper())
		else:
			out.append("AH")
	return out or ["AH"]


_STRESS_RE = re.compile(r"\d+$")
_G2P = None
_G2P_TRIED = False
_WORD_PHONE_CACHE: dict[str, list[str]] = {}


def _g2p():
	"""CMUdict via g2p_en, or None. Imported lazily — it pulls nltk data."""
	global _G2P, _G2P_TRIED
	if _G2P_TRIED:
		return _G2P
	_G2P_TRIED = True
	try:
		from g2p_en import G2p

		_G2P = G2p()
	except Exception as e:
		print(f"[tts-visemes] g2p_en unavailable ({e}); using letter fallback", file=sys.stderr)
		_G2P = None
	return _G2P


def word_phones(word: str) -> list[str]:
	"""ARPABET for one word. CMUdict first, letter-by-letter guess second."""
	key = str(word or "").strip().lower()
	if not key:
		return []
	hit = _WORD_PHONE_CACHE.get(key)
	if hit is not None:
		return list(hit)
	phones: list[str] = []
	g2p = _g2p()
	if g2p is not None:
		try:
			for raw in g2p(key):
				token = _STRESS_RE.sub("", str(raw).strip().upper())
				# g2p_en emits spaces and punctuation between tokens.
				if token and token.isalpha():
					phones.append(token)
		except Exception:
			phones = []
	if not phones:
		phones = _fallback_word(key)
	_WORD_PHONE_CACHE[key] = list(phones)
	return phones


def g2p_phones(text: str) -> list[str]:
	phones = []
	for word in _WORD_RE.findall(text or ""):
		phones.extend(word_phones(word))
	return phones


# Relative phoneme durations inside a word's aligned window. A plosive is a
# burst and a vowel carries the syllable, so splitting a window evenly puts the
# mouth on the wrong shape for most of it. These are ratios, not seconds — the
# window comes from the audio.
_ARPA_DIPHTHONGS = frozenset({"AW", "AY", "EY", "OW", "OY"})
_ARPA_VOWELS = frozenset(
	{
		"AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER",
		"EY", "IH", "IY", "OW", "OY", "UH", "UW",
	}
)
_ARPA_WEIGHT = {
	"P": 0.5, "B": 0.5, "T": 0.5, "D": 0.5, "K": 0.5, "G": 0.5,
	"CH": 0.8, "JH": 0.8,
	"F": 0.9, "V": 0.9, "TH": 0.9, "DH": 0.9,
	"S": 1.0, "Z": 1.0, "SH": 1.0, "ZH": 1.0,
	"HH": 0.6,
	"M": 0.8, "N": 0.8, "NG": 0.8,
	"L": 0.7, "R": 0.7, "W": 0.7, "Y": 0.7,
}


def phone_weight(phone: str) -> float:
	p = _STRESS_RE.sub("", str(phone or "").strip().upper())
	if not p:
		return 1.0
	if p in _ARPA_DIPHTHONGS:
		return 1.6
	if p in _ARPA_VOWELS:
		return 1.3
	return _ARPA_WEIGHT.get(p, 1.0)


def _read_mono_wav(path: str):
	if not path or not os.path.isfile(path):
		return None, 0
	try:
		with wave.open(path, "rb") as fh:
			rate = fh.getframerate() or 16000
			nch = max(1, fh.getnchannels())
			sw = fh.getsampwidth()
			raw = fh.readframes(fh.getnframes())
	except Exception:
		return None, 0
	if sw == 2:
		import numpy as np

		samples = np.frombuffer(raw, dtype="i2").astype("f4") / 32768.0
	else:
		return None, 0
	if nch > 1:
		samples = samples.reshape(-1, nch).mean(axis=1)
	return samples, int(rate)


_VOWEL_VISEMES = ("aa", "E", "I", "O", "U")
_FUNC_WORDS = {"a", "an", "the", "to", "of", "and", "or"}
_ONSET_VISEMES = ("kk", "PP", "CH", "TH", "FF", "SS")
_CODA_VISEMES = ("PP", "nn", "TH", "FF", "CH", "SS", "kk")


def word_beats(word: str) -> list[str]:
	"""Vowel plus a readable onset/coda — not every phoneme."""
	key = str(word or "").lower()
	if key in _FUNC_WORDS:
		return []
	phones = word_phones(key)
	vis = [phone_to_viseme(p) for p in phones]
	vowel_i = None
	if vis and vis[0] == "U" and str(phones[0]).upper().startswith("W"):
		vowel_i = 0
	else:
		for i, v in enumerate(vis):
			if v in _VOWEL_VISEMES:
				vowel_i = i
				break
	if vowel_i is None:
		lead = next((v for v in vis if v not in ("sil", "PP")), "aa")
		return [lead]
	vowel = vis[vowel_i]
	onset = next((v for v in vis[:vowel_i] if v in _ONSET_VISEMES), None)
	coda = None
	for v in vis[vowel_i + 1 :]:
		if v in _CODA_VISEMES:
			coda = v
	beats = []
	if onset:
		beats.append(onset)
	beats.append(vowel)
	if coda and coda != onset:
		beats.append(coda)
	return beats


def beats_from_text(text: str) -> list[str]:
	beats = []
	for word in _WORD_RE.findall(text or ""):
		beats.extend(word_beats(word))
	return beats


def events_from_energy(text: str, wav_path: str, offset: float = 0.0) -> list[dict]:
	"""Lay word beats on voiced audio. Silence stays sil."""
	beats = beats_from_text(text)
	if not beats:
		return []
	samples, rate = _read_mono_wav(wav_path)
	if samples is None or rate < 1 or samples.size < 8:
		step = 0.28
		t = float(offset)
		return [
			{"t": t + i * step, "d": step, "v": v, "p": v}
			for i, v in enumerate(beats)
		]
	import numpy as np

	win = max(1, int(rate * 0.02))
	rms = []
	for i in range(0, len(samples), win):
		chunk = samples[i : i + win]
		rms.append(float(np.sqrt(np.mean(chunk * chunk))) if chunk.size else 0.0)
	floor = 0.018
	voiced = [i for i, e in enumerate(rms) if e >= floor]
	if not voiced:
		start = 0.0
		end = len(samples) / rate
	else:
		start = voiced[0] * win / rate
		end = min(len(samples) / rate, (voiced[-1] + 1) * win / rate)
	shapes = []
	for word in _WORD_RE.findall(text or ""):
		wb = word_beats(word)
		if not wb:
			continue
		v_i = next((i for i, v in enumerate(wb) if v in _VOWEL_VISEMES), 0)
		shapes.append((wb, v_i))
	vowels = [wb[v_i] for wb, v_i in shapes]
	# Park each vowel on a loud burst so the mouth closes between words.
	# Onset/coda sit on either side — letters change shape, then sil.
	peaks = []
	for i in range(1, len(rms) - 1):
		if rms[i] < floor:
			continue
		if rms[i] >= rms[i - 1] and rms[i] >= rms[i + 1]:
			if not peaks or i - peaks[-1] >= 5:
				peaks.append(i)
			elif rms[i] > rms[peaks[-1]]:
				peaks[-1] = i
	if vowels and peaks:
		# First burst is the first word. Last burst is the last word.
		# Equal slices let a mid-line peak steal Welcome.
		n = len(shapes)
		voiced_peaks = [p for p in peaks if start - 0.02 <= p * win / rate <= end + 0.02]
		if not voiced_peaks:
			voiced_peaks = list(peaks)
		picked = [None] * n
		picked[0] = voiced_peaks[0]
		if n > 1:
			picked[-1] = voiced_peaks[-1]
		mid = [p for p in voiced_peaks[1:-1]] if n > 2 else []
		for i in range(1, n - 1):
			if mid:
				picked[i] = mid.pop(0)
			else:
				picked[i] = picked[i - 1]
		if all(p is not None for p in picked):
			events = []
			for i, (wb, v_i) in enumerate(shapes):
				vis = wb[v_i]
				t0 = picked[i] * win / rate + float(offset)
				hold = 0.20 if vis == "aa" else 0.16
				if v_i > 0:
					events.append(
						{"t": max(0.0, t0 - 0.09), "d": 0.09, "v": wb[0], "p": wb[0]}
					)
				events.append({"t": t0, "d": hold, "v": vis, "p": vis})
				if v_i < len(wb) - 1:
					events.append(
						{"t": t0 + hold, "d": 0.09, "v": wb[-1], "p": wb[-1]}
					)
			# Gaps after the last letter stay sil — do not hold the release open.
			events.sort(key=lambda e: float(e["t"]))
			return events
	dur = max(0.20, end - start)
	weights = [0.55 if v == "PP" else 1.0 for v in beats]
	total_w = sum(weights) or float(len(beats))
	events = []
	t = start + float(offset)
	for vis, w in zip(beats, weights):
		d = dur * (w / total_w)
		events.append({"t": t, "d": d, "v": vis, "p": vis})
		t += d
	return events


_WHISPER = None
_WHISPER_TRIED = False

# Downloaded once by install-comfy.sh, on the box, with working network. Kept
# out of the request path on purpose: datacenter IPs get intermittent 403s from
# huggingface.co, and a TTS job is the wrong place to discover that.
VISEME_MODEL_DIR = "/opt/viseme-align"
VISEME_MODEL_NAME = "base.en"


def _whisper():
	global _WHISPER, _WHISPER_TRIED
	if _WHISPER_TRIED:
		return _WHISPER
	_WHISPER_TRIED = True
	try:
		from faster_whisper import WhisperModel

		name = (os.environ.get("WORKER_VISEME_WHISPER_MODEL") or VISEME_MODEL_NAME).strip()
		root = (os.environ.get("WORKER_VISEME_WHISPER_DIR") or VISEME_MODEL_DIR).strip()
		_WHISPER = WhisperModel(
			name,
			device="cpu",
			compute_type="int8",
			download_root=root or None,
		)
	except Exception as e:
		print(f"[tts-visemes] faster-whisper unavailable ({e})", file=sys.stderr)
		_WHISPER = None
	return _WHISPER


def _whisper_samples(wav_path: str):
	"""16 kHz mono floats for Whisper.

	faster-whisper 1.2.1 passes a metadata_errors argument that the box's PyAV 19
	rejects, so it cannot open a file path. Handing it samples skips PyAV.
	"""
	import numpy as np

	raw = subprocess.run(
		["ffmpeg", "-v", "error", "-i", wav_path, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
		capture_output=True,
		check=True,
		timeout=120,
	).stdout
	return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


def transcribe_words(wav_path: str) -> list[tuple[str, float, float]]:
	"""[(word, start, end)] from the rendered wav, or [] if unavailable."""
	if not wav_path or not os.path.isfile(wav_path):
		return []
	model = _whisper()
	if model is None:
		return []
	try:
		segments, _info = model.transcribe(
			_whisper_samples(wav_path),
			language="en",
			word_timestamps=True,
			beam_size=1,
			vad_filter=False,
			condition_on_previous_text=False,
		)
		out = []
		for seg in segments:
			for w in getattr(seg, "words", None) or []:
				token = _WORD_RE.findall(str(getattr(w, "word", "") or ""))
				if not token:
					continue
				start = float(getattr(w, "start", 0.0) or 0.0)
				end = float(getattr(w, "end", 0.0) or 0.0)
				if end > start:
					out.append((token[0].lower(), start, end))
		return out
	except Exception as e:
		print(f"[tts-visemes] transcribe failed: {e}", file=sys.stderr)
		return []


def _fill_spans(spans: list, heard: list) -> list:
	"""Interpolate words Whisper never matched, so none are dropped."""
	if not heard:
		return spans
	lo = float(heard[0][1])
	hi = float(heard[-1][2])
	n = len(spans)
	i = 0
	while i < n:
		if spans[i] is not None:
			i += 1
			continue
		j = i
		while j < n and spans[j] is None:
			j += 1
		start = spans[i - 1][1] if i > 0 and spans[i - 1] else lo
		end = spans[j][0] if j < n and spans[j] else hi
		if end <= start:
			end = start + 0.08 * (j - i)
		step = (end - start) / max(1, j - i)
		for k in range(i, j):
			spans[k] = (start + (k - i) * step, start + (k - i + 1) * step)
		i = j
	return spans


def map_script_to_heard(script_words: list, heard: list) -> list:
	"""Align the known script to Whisper's words.

	Whisper mishears, and a mishearing must not shift every later word. Matching
	on the script we actually synthesized keeps the timeline anchored to the text
	while still taking the timings from the audio.
	"""
	if not script_words or not heard:
		return [None] * len(script_words)
	spans: list = [None] * len(script_words)
	matcher = difflib.SequenceMatcher(
		a=[h[0] for h in heard],
		b=[str(w).lower() for w in script_words],
		autojunk=False,
	)
	for tag, i1, i2, j1, j2 in matcher.get_opcodes():
		if tag == "equal":
			for k in range(j2 - j1):
				spans[j1 + k] = (heard[i1 + k][1], heard[i1 + k][2])
		elif tag == "replace" and i2 > i1 and j2 > j1:
			# Misheard run: keep its total span, split across the real words.
			t0 = float(heard[i1][1])
			t1 = float(heard[i2 - 1][2])
			count = j2 - j1
			if t1 > t0:
				step = (t1 - t0) / count
				for k in range(count):
					spans[j1 + k] = (t0 + k * step, t0 + (k + 1) * step)
	return _fill_spans(spans, heard)


def events_from_word_spans(words: list, spans: list, offset: float = 0.0) -> list[dict]:
	"""Spread each word's phonemes across its aligned window."""
	events: list[dict] = []
	for word, span in zip(words, spans):
		if not span:
			continue
		t0 = float(span[0])
		t1 = float(span[1])
		if t1 <= t0:
			continue
		phones = word_phones(word)
		if not phones:
			continue
		weights = [phone_weight(p) for p in phones]
		total = sum(weights) or float(len(phones))
		t = t0
		for phone, w in zip(phones, weights):
			d = (t1 - t0) * (w / total)
			events.append(
				{"t": t + float(offset), "d": d, "v": phone_to_viseme(phone), "p": phone}
			)
			t += d
	# Gaps between words stay uncovered, and events_to_frames renders those sil —
	# that is what closes the mouth between words.
	merged: list[dict] = []
	for ev in events:
		prev = merged[-1] if merged else None
		if prev and prev["v"] == ev["v"] and abs(prev["t"] + prev["d"] - ev["t"]) < 1e-6:
			prev["d"] = ev["t"] + ev["d"] - prev["t"]
			continue
		merged.append(dict(ev))
	return merged


def events_from_alignment(text: str, wav_path: str, offset: float = 0.0) -> list[dict]:
	"""Forced alignment against the rendered wav. [] when unavailable."""
	words = _WORD_RE.findall(text or "")
	if not words:
		return []
	heard = transcribe_words(wav_path)
	if not heard:
		return []
	return events_from_word_spans(words, map_script_to_heard(words, heard), offset)


def events_for_speech(
	text: str, wav_path: str, offset: float = 0.0, spoken=None
) -> tuple[list[dict], str]:
	"""Best available timeline plus the source name, for logs and debugging."""
	if spoken:
		events = events_from_kokoro_timings(spoken, offset)
		if events:
			return events, "kokoro"
	try:
		events = events_from_alignment(text, wav_path, offset)
	except Exception as e:
		print(f"[tts-visemes] alignment failed: {e}", file=sys.stderr)
		events = []
	if events:
		return events, "whisper"
	return events_from_energy(text, wav_path, offset), "energy"


def events_from_kokoro_timings(spoken, offset: float = 0.0) -> list[dict]:
	events = []
	for item in spoken or []:
		phone = getattr(item, "phoneme", None) or (item.get("phoneme") if isinstance(item, dict) else "")
		start = getattr(item, "start", None)
		end = getattr(item, "end", None)
		if start is None and isinstance(item, dict):
			start = item.get("start")
			end = item.get("end")
		if start is None or end is None:
			continue
		start = float(start) + float(offset)
		end = float(end) + float(offset)
		if end <= start:
			continue
		# Kokoro timings() walks a phoneme *string* one character at a time.
		# Multi-char IPA is already one Timing when the tokenizer kept it.
		vis = phone_to_viseme(phone)
		if str(phone).strip() in (" ", "", ".", ",", "!", "?", "\n"):
			vis = "sil"
		events.append({"t": start, "d": end - start, "v": vis, "p": str(phone)})
	return events


def events_to_frames(events, fps: float, n_frames: int) -> list[str]:
	vis = ["sil"] * n_frames
	if n_frames < 1:
		return vis
	fps = max(1.0, float(fps or 16))
	for i in range(n_frames):
		t = i / fps
		hit = "sil"
		for ev in events:
			start = float(ev.get("t") or 0)
			dur = float(ev.get("d") or 0)
			if start <= t < start + max(0.02, dur):
				# Last hit wins so a later vowel covers an overlapping onset.
				hit = str(ev.get("v") or "sil")
		vis[i] = hit
	return vis


def load_viseme_events(raw) -> list[dict]:
	if isinstance(raw, list):
		if raw and isinstance(raw[0], dict) and "v" in raw[0]:
			return raw
		# Per-frame strings already expanded.
		return []
	if isinstance(raw, dict):
		ev = raw.get("events") or raw.get("visemes")
		if isinstance(ev, list):
			return ev
	return []


LAST_VISEMES = "/tmp/openreel-tts-visemes.json"


def write_viseme_json(path: str, events: list[dict], source: str = "", script: str = "") -> None:
	if not path:
		return
	body = {"events": events, "source": source, "script": script}
	try:
		with open(path, "w", encoding="utf8") as fh:
			json.dump(body, fh)
	except OSError:
		pass


def read_viseme_doc(path: str) -> dict:
	if not path or not os.path.isfile(path):
		return {}
	try:
		if os.path.getmtime(path) < time.time() - 30 * 60:
			return {}
	except OSError:
		return {}
	try:
		with open(path, encoding="utf8") as fh:
			raw = json.load(fh)
		return raw if isinstance(raw, dict) else {}
	except Exception:
		return {}


def read_viseme_json(path: str) -> list[dict]:
	return load_viseme_events(read_viseme_doc(path))


def self_test() -> None:
	phones = g2p_phones("Welcome to Healthy Indoor Garden")
	joined = " ".join(phones)
	if "W" not in phones or "EH" not in phones or "K" not in phones:
		raise SystemExit(f"garden g2p missed keys: {joined}")
	vis = [phone_to_viseme(p) for p in phones]
	if vis[0] != "U":
		raise SystemExit(f"W must be U, got {vis[0]}")
	if "PP" not in vis:
		raise SystemExit(f"M must close (PP): {vis}")
	if "kk" not in vis:
		raise SystemExit(f"K must be kk: {vis}")
	beats = beats_from_text("Welcome to Healthy Indoor Garden")
	if beats[:2] != ["U", "PP"]:
		raise SystemExit(f"Welcome must be U then PP: {beats}")
	if "aa" not in beats:
		raise SystemExit(f"Garden must open aa: {beats}")
	if "kk" not in beats or "TH" not in beats or "nn" not in beats:
		raise SystemExit(f"content words need onset/coda: {beats}")
	if beats.count("U") > 1:
		raise SystemExit(f"function words must not steal beats: {beats}")
	if len(beats) > 12:
		raise SystemExit(f"beats must stay syllable-scale: {beats}")
	if phone_to_viseme("θ") != "TH":
		raise SystemExit("IPA theta")
	frames = events_to_frames(
		[{"t": 0.0, "d": 0.1, "v": "U"}, {"t": 0.1, "d": 0.2, "v": "aa"}],
		10,
		4,
	)
	if frames[:3] != ["U", "aa", "aa"]:
		raise SystemExit(f"frame expand {frames}")

	# Alignment maths, exercised without faster-whisper so this runs anywhere.
	if phone_weight("AY") <= phone_weight("AA"):
		raise SystemExit("diphthongs must hold longer than plain vowels")
	if phone_weight("AA") <= phone_weight("T"):
		raise SystemExit("a vowel must outlast a plosive")
	spans = events_from_word_spans(["map"], [(1.0, 1.4)], 0.0)
	if not spans:
		raise SystemExit("word spans must produce events")
	if abs(float(spans[0]["t"]) - 1.0) > 1e-6:
		raise SystemExit(f"events must start at the aligned time: {spans[0]}")
	total = sum(float(e["d"]) for e in spans)
	if abs(total - 0.4) > 1e-6:
		raise SystemExit(f"phonemes must fill exactly their window: {total}")
	if float(spans[0]["d"]) >= 0.4:
		raise SystemExit("a single phoneme must not swallow the whole word")

	heard = [("the", 0.0, 0.2), ("quick", 0.2, 0.6), ("fox", 0.6, 1.0)]
	mapped = map_script_to_heard(["the", "quick", "fox"], heard)
	if mapped != [(0.0, 0.2), (0.2, 0.6), (0.6, 1.0)]:
		raise SystemExit(f"exact transcript must pass timings through: {mapped}")
	# A mishearing must not shift the words around it.
	mapped = map_script_to_heard(["the", "quick", "fox"], [("the", 0.0, 0.2), ("quik", 0.2, 0.6), ("fox", 0.6, 1.0)])
	if mapped[0] != (0.0, 0.2) or mapped[2] != (0.6, 1.0):
		raise SystemExit(f"a misheard word must not move its neighbours: {mapped}")
	if mapped[1] is None:
		raise SystemExit("a misheard word must still get a window")
	# Whisper dropping a word entirely must not drop it from the timeline.
	mapped = map_script_to_heard(["the", "quick", "fox"], [("the", 0.0, 0.2), ("fox", 0.6, 1.0)])
	if any(m is None for m in mapped):
		raise SystemExit(f"every script word needs a window: {mapped}")
	if not (mapped[0][1] <= mapped[1][0] and mapped[1][1] <= mapped[2][0]):
		raise SystemExit(f"interpolated windows must stay ordered: {mapped}")

	# No wav and no whisper: still answers, and says which path it used.
	events, source = events_for_speech("hello there", "", 0.0)
	if source != "energy":
		raise SystemExit(f"missing audio must fall back to energy, got {source}")
	if not events:
		raise SystemExit("energy fallback must still produce events")
	print("ok")


if __name__ == "__main__":
	self_test()
