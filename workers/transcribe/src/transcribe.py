"""faster-whisper small (multilingual) on CUDA. Prints one JSON document to stdout.

usage: transcribe.py warmup | <wav> [language]

The language is the job's: a Whisper code such as "ja". "auto", or none,
lets Whisper name the language it hears (from the first 30 seconds), and
the document reports the language it used. An English-only model in
WHISPER_MODEL_DIR transcribes English whatever is asked.

Chinese, Japanese, Thai, Lao, Khmer and Myanmar are written without spaces,
and faster-whisper gives them one word per character or token. A word in
another script that Whisper cut into pieces ("Rew" "ards") is put back
together, and the text is joined without spaces next to those scripts.
"""

import json
import os
import re
import sys

MODEL_DIR = os.environ.get("WHISPER_MODEL_DIR", "/opt/whisper/small")
MODEL_ID = os.environ.get("WHISPER_MODEL_ID", "Systran/faster-whisper-small")
# A test on a computer with no graphics card sets these to cpu / int8.
DEVICE = os.environ.get("WHISPER_DEVICE", "cuda")
COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "float16")

UNSPACED_LANGUAGES = {"zh", "ja", "yue", "th", "lo", "my", "km"}
# Same set as packages/actioneditor-core/src/text/caption-layout.ts UNSPACED.
UNSPACED = re.compile(
	"[　-〿぀-ヿㇰ-ㇿ㐀-䶿一-鿿豈-﫿＀-￯"
	"฀-໿က-႟ក-៿]"
)
PUNCTUATION = re.compile(r"^[\W_]+$", re.UNICODE)


def _model():
	from faster_whisper import WhisperModel

	return WhisperModel(MODEL_DIR, device=DEVICE, compute_type=COMPUTE_TYPE)


def _language_arg(value: str):
	"""A Whisper code, or None to listen for the language."""
	lang = (value or "").strip().lower().split("-")[0].split("_")[0]
	if not lang or lang == "auto" or not re.fullmatch(r"[a-z]{2,3}", lang):
		return None
	return lang


def _unspaced(ch: str) -> bool:
	return bool(ch) and bool(UNSPACED.match(ch))


def spaced(before: str, after: str) -> bool:
	"""Whether two words that follow each other have a space between them."""
	last = before.rstrip()[-1:] if before.rstrip() else ""
	first = after.lstrip()[:1]
	return not (_unspaced(last) or _unspaced(first))


def join_words(texts) -> str:
	out = ""
	for t in texts:
		t = t.strip()
		if not t:
			continue
		out = f"{out} {t}" if out and spaced(out, t) else out + t
	return out


def group_words(raw, language):
	"""
	faster-whisper's words as caption words. `raw` is (text as Whisper wrote
	it, start, end); the text keeps its leading space. In a language written
	without spaces a piece starts a new word when it has a leading space, when
	it or the piece before is in an unspaced script, or when a capital follows
	a small letter ("ContentRewards"); otherwise it is the rest of the word
	before. Punctuation stays on the word before it.
	"""
	words = []
	grouping = language in UNSPACED_LANGUAGES
	for text, start, end in raw:
		piece = str(text or "")
		bare = piece.strip()
		if not bare or not (end > start):
			continue
		cur = words[-1] if words else None
		new = True
		if grouping and cur is not None and not piece[:1].isspace():
			prev = cur["text"][-1:]
			if PUNCTUATION.match(bare):
				new = False
			elif not (_unspaced(prev) or _unspaced(bare[:1])):
				new = prev.islower() and bare[:1].isupper()
		if new or cur is None:
			words.append({"text": bare, "start": float(start), "end": float(end)})
		else:
			cur["text"] += bare
			cur["end"] = max(cur["end"], float(end))
	return words


def _words(path: str, language) -> dict:
	model = _model()
	multilingual = bool(getattr(model, "model", None) and getattr(model.model, "is_multilingual", False))
	wanted = language if multilingual else "en"
	segments, info = model.transcribe(
		path,
		language=wanted,
		word_timestamps=True,
		beam_size=1,
		vad_filter=False,
	)
	raw = []
	for seg in segments:
		for w in getattr(seg, "words", None) or []:
			raw.append(
				(
					getattr(w, "word", "") or "",
					float(getattr(w, "start", 0.0) or 0.0),
					float(getattr(w, "end", 0.0) or 0.0),
				)
			)
	used = str(getattr(info, "language", "") or wanted or "en")
	words = group_words(raw, used)
	duration = float(getattr(info, "duration", 0.0) or 0.0)
	return {
		"model": MODEL_ID,
		"language": used,
		"requested_language": language,
		"text": join_words(w["text"] for w in words),
		"words": words,
		"duration_sec": duration if duration > 0 else (words[-1]["end"] if words else None),
		"version": 1,
	}


def main() -> None:
	cmd = sys.argv[1] if len(sys.argv) > 1 else ""
	if cmd == "warmup":
		_model()
		json.dump({"ok": True}, sys.stdout)
		return
	if not cmd or not os.path.isfile(cmd):
		print("usage: transcribe.py warmup | <wav> [language]", file=sys.stderr)
		sys.exit(2)
	language = _language_arg(sys.argv[2] if len(sys.argv) > 2 else "")
	json.dump(_words(cmd, language), sys.stdout)


if __name__ == "__main__":
	try:
		main()
	except Exception as e:
		print(str(e), file=sys.stderr)
		sys.exit(1)
