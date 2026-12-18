#!/usr/bin/env python3
"""Translate a short script on this machine. Argos Translate, no network call."""
import json
import re
import sys

import argostranslate.translate

# Argos splits sentences with spaCy's rule-based sentencizer (install-argos.sh),
# which finds no boundaries in Japanese or Chinese: with no spaces, the whole
# script is one token. Those scripts are split here at full-width (and ASCII)
# sentence ends, keeping closing quotes and brackets with their sentence.
CJK = ("ja", "zh")
CJK_SENTENCE = re.compile(r"[^。！？!?]+[。！？!?]+[」』”’）)]*|[^。！？!?]+$")


def sentences(text, source):
	if source not in CJK:
		return [text]
	return [s.strip() for s in CJK_SENTENCE.findall(text) if s.strip()] or [text]


def installed(code):
	for language in argostranslate.translate.get_installed_languages():
		if language.code == code:
			return language
	return None


def direct(text, source, target):
	src = installed(source)
	dst = installed(target)
	if src is None or dst is None:
		return None
	translation = src.get_translation(dst)
	if translation is None:
		return None
	joiner = "" if target in CJK else " "
	return joiner.join(translation.translate(s) for s in sentences(text, source))


def translate(text, source, target):
	if source == target:
		return text
	out = direct(text, source, target)
	if out is None and source != "en" and target != "en":
		mid = direct(text, source, "en")
		if mid is not None:
			out = direct(mid, "en", target)
	if out is None:
		raise SystemExit(f"This machine cannot translate {source} to {target} yet.")
	return out


def main():
	raw = json.loads(sys.stdin.read() or "{}")
	text = str(raw.get("text") or "").strip()
	source = str(raw.get("source") or "").strip()
	target = str(raw.get("target") or "").strip()
	if not text:
		raise SystemExit("Write a script to translate.")
	if not source or not target:
		raise SystemExit("Name the script language and the voice language.")
	sys.stdout.write(translate(text, source, target).strip())


if __name__ == "__main__":
	try:
		main()
	except SystemExit:
		raise
	except Exception as err:
		print(str(err), file=sys.stderr)
		raise SystemExit(1)
