#!/usr/bin/env python3
"""Subject matte for a still: a PNG mask, white where the subject is.

Replaces U²-Net (removed 2026-12-03, D18): its training set (DUTS) has no
commercial licence. Two readers, neither trained on research-only data:

- People: MediaPipe's multiclass selfie segmenter (Apache-2.0, Google's own
  data), run with LiteRT. Every class but background is the person, hair and
  clothes included.
- A plain backdrop (packshots, a subject drawn on a clear background): no
  model. The backdrop colour is read from the picture's border and everything
  joined to the border within that colour is background.

A picture with no person and no plain backdrop gets no matte (exit 3): the
caller keeps its crop fallback rather than a guess.

  subject-matte.py --in still.png --out mask.png [--segmenter PATH] [--mode auto|person|backdrop] [--flatten flat.png]

--flatten also writes the subject on a plain backdrop (the colour least like it): a character mesh is
keyed off that (trellis_v1.backdrop_mask) without redrawing the person.
  subject-matte.py --self-test
"""

import argparse
import os
import sys

SEGMENTER = os.environ.get(
	"SUBJECT_SEGMENTER", "/opt/vision-index/selfie_multiclass_256x256.tflite"
)
SEG_SIDE = 256
# A person matte smaller than this share of the picture is noise, not a person.
PERSON_MIN_SHARE = 0.02
# Border pixels further than this (Lab distance) from the backdrop colour make
# the backdrop "not plain".
BORDER_SPREAD_MAX = 12.0
# A subject cut off by the frame covers part of the border; 70% of it plain is a backdrop.
BORDER_PLAIN_SHARE = 0.7
# A pixel this close to the backdrop colour is background; this far is subject.
KEY_NEAR = 10.0
KEY_FAR = 22.0
NO_MATTE = 3
# The backdrops a flattened subject may be put on (BGR). The one furthest from
# every colour in the subject wins, as a chroma key does: on light grey a pale
# shirt keyed out with the backdrop.
FLAT_BACKDROPS = ((0, 200, 0), (200, 0, 200), (220, 0, 0), (200, 200, 200))


def flat_backdrop(bgr, alpha, np, cv2):
	"""The FLAT_BACKDROPS colour least like any subject pixel (Lab, 2nd percentile)."""
	keep = alpha > 0.5
	if not keep.any():
		return FLAT_BACKDROPS[0]
	lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB).astype(np.float32)[keep]
	step = max(1, lab.shape[0] // 20000)
	lab = lab[::step]
	best, best_d = FLAT_BACKDROPS[0], -1.0
	for colour in FLAT_BACKDROPS:
		ref = cv2.cvtColor(np.uint8([[colour]]), cv2.COLOR_BGR2LAB).astype(np.float32)[0, 0]
		d = float(np.percentile(np.linalg.norm(lab - ref, axis=1), 2))
		if d > best_d:
			best, best_d = colour, d
	return best


def softmax(x, np):
	e = np.exp(x - x.max(-1, keepdims=True))
	return e / e.sum(-1, keepdims=True)


def person_alpha(rgb, segmenter, np, cv2):
	"""HxW float 0..1, or None when no person is found."""
	from ai_edge_litert.interpreter import Interpreter

	h, w = rgb.shape[:2]
	interp = Interpreter(model_path=segmenter, num_threads=max(1, min(4, os.cpu_count() or 1)))
	interp.allocate_tensors()
	small = cv2.resize(rgb, (SEG_SIDE, SEG_SIDE), interpolation=cv2.INTER_AREA)
	# RGB in -1..1, as MediaPipe feeds it (checked against its own category mask).
	interp.set_tensor(interp.get_input_details()[0]["index"], (small.astype(np.float32) / 127.5 - 1.0)[None])
	interp.invoke()
	out = interp.get_tensor(interp.get_output_details()[0]["index"])[0].astype(np.float32)
	sums = out.sum(-1)
	if out.min() < 0 or out.max() > 1 or abs(float(sums.mean()) - 1.0) > 0.05:
		out = softmax(out, np)
	alpha = 1.0 - out[..., 0]
	if float((alpha > 0.5).mean()) < PERSON_MIN_SHARE:
		return None
	alpha = cv2.resize(alpha, (w, h), interpolation=cv2.INTER_LINEAR)
	# Edge-aware smoothing so the upscaled edge follows the picture, not the 256 grid.
	guide = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
	try:
		alpha = cv2.ximgproc.guidedFilter(guide, alpha, 8, 1e-3)
	except AttributeError:
		alpha = cv2.GaussianBlur(alpha, (0, 0), max(1.0, min(w, h) / 400.0))
	# The segmenter leaves a few percent on every background pixel; that showed the
	# old background through as a ghost. Below 0.2 is background, above 0.8 subject.
	return np.clip((alpha - 0.2) / 0.6, 0.0, 1.0)


def backdrop_alpha(rgb, np, cv2):
	"""HxW float 0..1 from a plain backdrop, or None when the border is not plain."""
	h, w = rgb.shape[:2]
	lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
	# OpenCV's 8-bit Lab scales L to 0..255; bring it back to 0..100 so distances are ΔE-like.
	lab[..., 0] *= 100.0 / 255.0
	lab[..., 1:] -= 128.0
	band = max(2, min(h, w) // 64)
	border = np.concatenate(
		[lab[:band].reshape(-1, 3), lab[-band:].reshape(-1, 3), lab[:, :band].reshape(-1, 3), lab[:, -band:].reshape(-1, 3)]
	)
	colour = np.median(border, axis=0)
	spread = np.linalg.norm(border - colour, axis=1)
	if float(np.percentile(spread, BORDER_PLAIN_SHARE * 100)) > BORDER_SPREAD_MAX:
		return None
	dist = np.linalg.norm(lab - colour, axis=2)
	# Background is what is near the backdrop colour AND joined to the border, so a
	# white shirt inside a person on a white wall stays the subject.
	near = (dist < KEY_FAR).astype(np.uint8)
	count, labels = cv2.connectedComponents(near, connectivity=4)
	edge_labels = set(np.unique(np.concatenate([labels[0], labels[-1], labels[:, 0], labels[:, -1]])).tolist())
	edge_labels.discard(0)
	joined = np.isin(labels, list(edge_labels)) if edge_labels else np.zeros_like(near, dtype=bool)
	soft = np.clip((dist - KEY_NEAR) / (KEY_FAR - KEY_NEAR), 0.0, 1.0)
	alpha = np.where(joined, soft, 1.0).astype(np.float32)
	share = float((alpha > 0.5).mean())
	if share < 0.005 or share > 0.98:
		return None
	return cv2.GaussianBlur(alpha, (0, 0), 0.8)


def matte(rgb, mode, segmenter, np, cv2):
	"""(alpha, how) or (None, reason)."""
	if mode in ("auto", "person") and os.path.isfile(segmenter):
		try:
			person = person_alpha(rgb, segmenter, np, cv2)
		except ImportError as exc:
			# An image whose face venv predates LiteRT: the key is all it has.
			print(f"[subject-matte] no person reader: {exc}", file=sys.stderr)
			if mode == "person":
				return None, "LiteRT is not installed"
			person = None
		if person is not None:
			# On a plain backdrop, the key's crisp edge wins wherever it is sure.
			key = backdrop_alpha(rgb, np, cv2) if mode == "auto" else None
			if key is not None:
				person = np.where(person > 0.5, np.maximum(person, key), np.minimum(person, key))
			return person, "person"
		if mode == "person":
			return None, "no person found"
	elif mode == "person":
		return None, f"segmenter not on this machine: {segmenter}"
	if mode in ("auto", "backdrop"):
		key = backdrop_alpha(rgb, np, cv2)
		if key is not None:
			return key, "backdrop"
	return None, "no person and no plain backdrop"


def self_test():
	import cv2
	import numpy as np

	# A red square on a near-white backdrop with a little noise.
	rng = np.random.default_rng(0)
	img = np.full((200, 300, 3), 244, np.uint8) + rng.integers(0, 3, (200, 300, 3), dtype=np.uint8)
	img[60:140, 100:200] = (200, 30, 30)
	# A white patch inside the subject stays subject: it does not touch the border.
	img[90:110, 140:160] = 244
	alpha = backdrop_alpha(img, np, cv2)
	assert alpha is not None
	assert alpha[100, 120] > 0.9 and alpha[100, 150] > 0.9, "subject and its inner white stay"
	assert alpha[10, 10] < 0.1 and alpha[190, 290] < 0.1, "backdrop goes"
	# A busy border is not a plain backdrop.
	busy = rng.integers(0, 255, (200, 300, 3), dtype=np.uint8)
	assert backdrop_alpha(busy, np, cv2) is None
	alpha, how = matte(busy, "backdrop", "/nonexistent", np, cv2)
	assert alpha is None and how
	print("ok")


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--in", dest="src")
	ap.add_argument("--out")
	ap.add_argument("--segmenter", default=SEGMENTER)
	ap.add_argument("--mode", default="auto", choices=("auto", "person", "backdrop"))
	ap.add_argument("--flatten", default=None)
	ap.add_argument("--self-test", action="store_true")
	a = ap.parse_args()
	if a.self_test:
		self_test()
		return
	if not a.src or not a.out:
		ap.error("--in and --out are required")
	import cv2
	import numpy as np

	bgr = cv2.imread(a.src, cv2.IMREAD_COLOR)
	if bgr is None:
		sys.exit(f"[subject-matte] cannot read {a.src}")
	rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
	alpha, how = matte(rgb, a.mode, a.segmenter, np, cv2)
	if alpha is None:
		print(f"[subject-matte] {how}", file=sys.stderr)
		sys.exit(NO_MATTE)
	cv2.imwrite(a.out, (np.clip(alpha, 0, 1) * 255).astype(np.uint8))
	if a.flatten:
		plate = np.empty_like(bgr, dtype=np.float32)
		plate[:] = flat_backdrop(bgr, alpha, np, cv2)
		a3 = np.clip(alpha, 0, 1)[..., None]
		cv2.imwrite(a.flatten, (bgr.astype(np.float32) * a3 + plate * (1 - a3)).astype(np.uint8))
	print(how)


if __name__ == "__main__":
	main()
