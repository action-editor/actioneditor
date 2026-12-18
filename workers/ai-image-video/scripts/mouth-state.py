#!/usr/bin/env python3
"""Mouth state of a talking scene's start still: photo or drawn, and whether
the mouth is open, so the worker can close it with a klein edit before Wan S2V.

Kept from overlay-talking-track.py (removed with MuseTalk, 2026-12-03) as the
one op the S2V path still uses (comfy-jobs.mjs ensureClosedTalkingStill). The
face and its landmarks come from face-box.py's open models (YuNet, CLIP).

  mouth-state.py --op mouth-state --image still.png [--talking-style photo|stylized]
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys

try:
	import cv2
	import numpy as np

	HAS_CV2 = True
except ImportError:
	cv2 = None
	np = None
	HAS_CV2 = False


LAPLACIAN_PHOTO = 120.0


# Variance follows a few sharp cel edges. Photo skin is textured
# everywhere — median |Laplacian| and the textured fraction stay up.
# Wan grain on 3D paint hits ~5 / 0.32 (garden v14) and must stay stylized.
LAPLACIAN_PHOTO_MEDIAN = 8.0


TEXTURED_PHOTO = 0.38


# A track from YuNet carries photo_score (scripts/face-box.py: CLIP, real face
# against drawn one), read on its first hit and every few after it; one read
# decides for the whole track and for the start still. Real faces read -1.0 and
# up, drawn ones -5.3 and down; between them counts as drawn.
PHOTO_SCORE_MIN = -3.0


# Full-body plates (garden) keep a small head. Photo talking is a bust.
# Only for a track with no photo_score at all (CLIP's run failed, or no face was
# found and the box is a guess): there the head's share of the frame stands in
# for "drawn full-body plate", and the mouth texture decides. YuNet's det_score
# is not asked: it scores drawn faces as high as real ones (0.91-0.94 against
# 0.90-0.95) and a lone close-up 0.45, so the 0.80 bar set on the detector
# before it only turned real close-ups into paint.
FACE_FRAC_PHOTO = 0.20


def _track_photo_score(boxes):
	"""The track's first photo_score, or None when CLIP read none of its boxes."""
	return next((float(b["photo_score"]) for b in boxes if b and b.get("photo_score") is not None), None)


def classify_talking_style(frames, boxes, n=8):
	"""Photo or stylized. A photo_score decides alone (PHOTO_SCORE_MIN): the
	box's own, or else the track's first. Without one, photo needs high dest
	mouth texture and a face at least a fifth of the frame wide.

	First usable sample only. Median of the first 8 Wan frames lets I2V
	grain promote Pixar paint to photo (garden mouth disk). Pass the
	start still as frames when you have it, with _still_box.
	"""
	if not HAS_CV2 or not frames:
		return "stylized"
	take = min(len(frames), max(int(n), 1))
	for i in range(take):
		frame = frames[i]
		box = boxes[i] if i < len(boxes) else None
		if not box or box.get("hit") is False:
			continue
		x, y = int(box.get("x") or 0), int(box.get("y") or 0)
		w, h = int(box.get("w") or 0), int(box.get("h") or 0)
		fh, fw = frame.shape[:2]
		x, y = max(0, x), max(0, y)
		w, h = min(w, fw - x), min(h, fh - y)
		if w < 8 or h < 8:
			continue
		photo = box.get("photo_score")
		if photo is None:
			# Read on the first hit and every few after it; any of the track's will do.
			photo = _track_photo_score(boxes)
		if photo is not None:
			# CLIP read the face zoomed to its own crop, so a small head in a
			# wide frame is judged like a bust. The texture read below is left
			# out: at any zoom it gave real and drawn faces the same numbers.
			return "photo" if float(photo) >= PHOTO_SCORE_MIN else "stylized"
		if w < fw * FACE_FRAC_PHOTO:
			return "stylized"
		roi = frame[y : y + h, x : x + w]
		mouth = roi[int(h * 0.55) :, :]
		if mouth.size < 16:
			mouth = roi
		gray = cv2.cvtColor(mouth, cv2.COLOR_BGR2GRAY) if mouth.ndim == 3 else mouth
		var, med_abs, tex = _mouth_texture(gray)
		return "photo" if _photo_skin(var, med_abs, tex) else "stylized"
	return "stylized"


def _mouth_texture(gray):
	lap = cv2.Laplacian(gray, cv2.CV_64F)
	return (
		float(lap.var()),
		float(np.median(np.abs(lap))),
		float((np.abs(lap) > 8).mean()),
	)


def _photo_skin(var, med_abs, textured):
	return (
		var >= LAPLACIAN_PHOTO
		and med_abs >= LAPLACIAN_PHOTO_MEDIAN
		and textured >= TEXTURED_PHOTO
	)


def _ellipse_window(h, w, cx, cy, ax, ay):
	"""Rows and columns that can fall inside the ellipse, clipped to the image.

	Every scorer below used to allocate a full-frame index grid per candidate
	ellipse: on a 512x768 plate that is ~400k pixels for a ~1.5k-pixel mouth,
	and _find_frame_grin tries 216 candidates per frame. The align op spent
	98% of its wall clock there (120 s on a 41-frame plate), so the grid is
	built on the ellipse's bounding box instead. Same pixels, same scores.
	"""
	rx = max(1.0, float(ax))
	ry = max(1.0, float(ay))
	x0 = max(0, int(math.floor(cx - rx)))
	x1 = min(int(w), int(math.ceil(cx + rx)) + 1)
	y0 = max(0, int(math.floor(cy - ry)))
	y1 = min(int(h), int(math.ceil(cy + ry)) + 1)
	if x1 <= x0 or y1 <= y0:
		return 0, 0, 0, 0
	return y0, y1, x0, x1


def _ellipse_grid(h, w, cx, cy, ax, ay, ring=1.0):
	"""(yy, xx, r2, window) over the bounding box of `ring` x the ellipse."""
	y0, y1, x0, x1 = _ellipse_window(h, w, cx, cy, float(ax) * ring, float(ay) * ring)
	if y1 <= y0 or x1 <= x0:
		return None
	yy, xx = np.indices((y1 - y0, x1 - x0))
	yy = yy + y0
	xx = xx + x0
	r2 = ((xx - cx) / max(1.0, ax)) ** 2 + ((yy - cy) / max(1.0, ay)) ** 2
	return yy, xx, r2, (y0, y1, x0, x1)


def _cavity_at(img, cx, cy, ax, ay):
	"""Dark-hole fraction inside one ellipse."""
	if img is None or img.size < 16:
		return 0.0
	h, w = img.shape[:2]
	grid = _ellipse_grid(h, w, cx, cy, ax, ay)
	if grid is None:
		return 0.0
	_yy, _xx, r2, (y0, y1, x0, x1) = grid
	gate = r2 <= 1.0
	if int(gate.sum()) < 12:
		return 0.0
	crop = img[y0:y1, x0:x1]
	gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
	pix = gray[gate]
	if float(np.percentile(pix, 20)) > 80:
		return 0.0
	return float((pix < 70).mean())


def _teeth_above(gray, cx, cy, ax, ay):
	"""Bright fraction of the ellipse's upper half (the inline teeth test)."""
	h, w = gray.shape[:2]
	grid = _ellipse_grid(h, w, cx, cy, ax, ay)
	if grid is None:
		return 0.0
	yy, _xx, r2, (y0, y1, x0, x1) = grid
	upper = (r2 <= 1.0) & (yy < cy)
	if not int(upper.sum()):
		return 0.0
	return float((gray[y0:y1, x0:x1][upper] > 180).mean())


MOUTH_OPEN_SCORE = 0.10


# Share of the mouth, measured between the two mouth-corner landmarks, that is
# teeth or a dark gap. 45 faces read by eye (2026-11-17): closed lips 0.00-0.062
# (one lip highlight 0.08), parted lips and smiles with teeth 0.073-0.35.
LANDMARK_MOUTH_OPEN = 0.07


# Below this many pixels between the mouth corners the read is noise.
LANDMARK_MOUTH_MIN_WIDTH = 12.0


def _landmark_mouth_score(img, kps):
	"""Teeth + dark-gap share of the mouth at its own landmarks, or None.

	Teeth are far less saturated than the skin around the mouth; a gap is far
	darker. Both are judged against that skin, so a dim or a bright photo
	reads the same. On MOUTH_OPEN_SCORE's scale: open is >= 0.10.
	"""
	if img is None or img.ndim != 3 or kps is None:
		return None
	try:
		pts = np.asarray(kps, dtype=float).reshape(-1, 2)
	except (TypeError, ValueError):
		return None
	if pts.shape[0] < 5:
		return None
	left, right = pts[3], pts[4]
	width = float(np.hypot(*(right - left)))
	if width < LANDMARK_MOUTH_MIN_WIDTH:
		return None
	half = width / 2.0
	cx, cy = (left + right) / 2.0
	fh, fw = img.shape[:2]
	pad = int(half * 2.2) + 2
	x0, x1 = max(0, int(cx) - pad), min(fw, int(cx) + pad + 1)
	y0, y1 = max(0, int(cy) - pad), min(fh, int(cy) + pad + 1)
	if x1 - x0 < 8 or y1 - y0 < 8:
		return None
	hsv = cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2HSV).astype(np.float32)
	yy, xx = np.indices(hsv.shape[:2])
	dx, dy = xx + x0 - cx, yy + y0 - cy
	angle = float(np.arctan2(right[1] - left[1], right[0] - left[0]))
	along = dx * np.cos(angle) + dy * np.sin(angle)
	across = -dx * np.sin(angle) + dy * np.cos(angle)

	def ellipse(fx, fy):
		return (along / (half * fx)) ** 2 + (across / (half * fy)) ** 2 <= 1.0

	skin = ellipse(2.0, 1.5) & ~ellipse(1.35, 0.9)
	mouth = ellipse(0.8, 0.32)
	if int(skin.sum()) < 24 or int(mouth.sum()) < 24:
		return None
	sat, val = hsv[..., 1], hsv[..., 2]
	skin_sat = float(np.median(sat[skin]))
	skin_val = float(np.median(val[skin]))
	if skin_val < 20:
		return None
	teeth = float(((sat[mouth] < skin_sat * 0.55) & (val[mouth] > skin_val * 0.6)).mean())
	gap = float((val[mouth] < skin_val * 0.4).mean())
	return (teeth + gap) * (MOUTH_OPEN_SCORE / LANDMARK_MOUTH_OPEN)


def _still_face(img, want_style=True):
	"""The largest face in a still as a box with photo_score and kps, or None (no open models, no face).

	want_style=False skips the CLIP run: the box and landmarks only.
	"""
	try:
		import importlib.util

		here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "face-box.py")
		spec = importlib.util.spec_from_file_location("openreel_face_box", here)
		fb = importlib.util.module_from_spec(spec)
		spec.loader.exec_module(fb)
		if not fb.open_models_ready():
			return None
		faces = fb._OpenApp(0.3).get(img)
		if not faces:
			return None
		face = max(faces, key=lambda f: (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]))
		x1, y1, x2, y2 = [float(v) for v in face.bbox]
		box = {
			"x": x1,
			"y": y1,
			"w": x2 - x1,
			"h": y2 - y1,
			"hit": True,
			"det_score": float(face.det_score),
			"kps": getattr(face, "kps", None),
		}
		if want_style:
			_ = face.sex  # one CLIP run reads man or woman and photo_score
			if face.photo_score is not None:
				box["photo_score"] = float(face.photo_score)
		return box
	except Exception as exc:  # noqa: BLE001 - the guess box is the fallback
		print(f"[mouth-state] face read skipped: {exc}", file=sys.stderr, flush=True)
		return None


def mouth_state(image_path, talking_style=None):
	"""JSON for a start still: photo vs stylized, and whether the mouth is open."""
	out = {"ok": False, "open": False, "style": "stylized", "score": 0.0}
	if not HAS_CV2 or not image_path or not os.path.isfile(image_path):
		return out
	img = cv2.imread(image_path)
	if img is None:
		return out
	fh, fw = img.shape[:2]
	authored = str(talking_style or "").strip().lower()
	guess = {
		"x": fw * 0.18,
		"y": 0.0,
		"w": fw * 0.64,
		"h": fh * 0.55,
		"hit": True,
	}
	# The face itself when the open models can find it: real or drawn is then
	# read from its own crop, and the mouth at its own landmarks.
	found = _still_face(img, want_style=authored not in ("photo", "stylized"))
	if authored in ("photo", "stylized"):
		style = authored
	else:
		styled = found if found and found.get("photo_score") is not None else None
		style = classify_talking_style([img], [styled or guess])
	# A real face has skin to judge teeth and a gap against. The search below
	# looks for a dark hole under a bright band anywhere in the upper frame, and
	# on a photo it finds one in dark hair or a dark top beside bright skin.
	if found and style == "photo":
		landmark = _landmark_mouth_score(img, found.get("kps"))
		if landmark is not None:
			out.update(
				{
					"ok": True,
					"open": bool(landmark >= MOUTH_OPEN_SCORE),
					"style": style,
					"score": float(landmark),
					"source": "landmarks",
				}
			)
			return out
	g, s = _find_frame_grin(img)
	if g is None or s < MOUTH_OPEN_SCORE:
		# Close-up / bust: mouth sits lower than the full-body head band.
		low = img[int(fh * 0.48) : int(fh * 0.92), int(fw * 0.22) : int(fw * 0.78)]
		if low.size >= 16:
			lg, ls = _find_crop_grin(low)
			if lg is not None and ls > s:
				g, s = lg, ls
	out.update(
		{
			"ok": True,
			"open": bool(s >= MOUTH_OPEN_SCORE and g is not None),
			"style": style,
			"score": float(s),
		}
	)
	return out


def _find_frame_grin(img):
	"""Find an open grin on the full still. Tiny IF boxes often crop it off."""
	if img is None or img.size < 16:
		return None, 0.0
	h, w = img.shape[:2]
	gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
	col = gray.mean(axis=0)
	xs = np.where(col > 20)[0]
	if xs.size < 16:
		return None, 0.0
	x0, x1 = int(xs[0]), int(xs[-1])
	hits = []
	# Full-body still: eyes sit ~18% down, mouth ~22–30%. A pupil outscores a grin.
	ys = np.linspace(max(20.0, h * 0.22), min(h - 8.0, h * 0.42), 8)
	cxs = np.linspace(x0 + 16, x1 - 16, 9)
	sizes = ((16.0, 9.0), (22.0, 11.0), (28.0, 13.0))
	for cy in ys:
		for cx in cxs:
			for ax, ay in sizes:
				s = _cavity_at(img, float(cx), float(cy), ax, ay)
				if s < 0.08:
					continue
				teeth = _teeth_above(gray, float(cx), float(cy), ax, ay)
				if teeth < 0.03:
					continue
				hits.append((float(cy), s + teeth, (float(cx), float(cy), ax, ay)))
	if hits:
		lower = [hit for hit in hits if hit[0] >= h * 0.22]
		pool = lower or hits
		cy, s, ell = max(pool, key=lambda t: (t[1], t[0]))
		cx, cy, ax, ay = ell
		# Wide enough for smile corners. Height stays short — a tall ellipse
		# was the v10 black bar.
		ax, ay = max(ax * 1.65, 20.0), max(ay * 1.40, 10.0)
		return (cx, cy, ax, ay), s
	# Full-body plate: try head bands. Eyes sit above ~20%.
	bands = (
		(int(h * 0.02), int(h * 0.36), int(w * 0.32), int(w * 0.68)),
		(0, int(h * 0.40), int(w * 0.28), int(w * 0.72)),
		(0, int(h * 0.45), int(w * 0.22), int(w * 0.78)),
	)
	best = None
	for y0, y1, x0, x1 in bands:
		if y1 - y0 < 24 or x1 - x0 < 24:
			continue
		ell, s = _find_crop_grin(img[y0:y1, x0:x1])
		if ell is None or s < 0.08:
			continue
		cx, cy, ax, ay = ell
		fy = cy + y0
		if fy < h * 0.20:
			continue
		if best is None or s > best[1]:
			best = ((cx + x0, fy, ax, ay), s)
	if best:
		return best
	return None, 0.0


def _pupil_disc(gray, cx, cy, ax, ay):
	"""Round dark core with bright sclera on both sides.

	A lip slit is wider than it is tall. White above a hole is teeth;
	white on both sides of a round core is an eye.
	"""
	if gray is None or gray.size < 16:
		return False
	h, w = gray.shape[:2]
	grid = _ellipse_grid(h, w, cx, cy, ax, ay)
	if grid is None:
		return False
	yy, xx, r2, (y0, y1, x0, x1) = grid
	ell = r2 <= 1.0
	gray = gray[y0:y1, x0:x1]
	dark = ell & (gray < 55)
	if int(dark.sum()) < 8:
		return False
	ys, xs = np.where(dark)
	ys = ys + y0
	xs = xs + x0
	bw = float(xs.max() - xs.min() + 1)
	bh = float(ys.max() - ys.min() + 1)
	if bw / max(1.0, bh) > 1.35:
		return False
	if bw > float(ax) * 1.15:
		return False
	left = ell & (xx < float(xs.min()))
	right = ell & (xx > float(xs.max()))
	if int(left.sum()) < 3 or int(right.sum()) < 3:
		return False
	if float((gray[left] > 165).mean()) < 0.40:
		return False
	if float((gray[right] > 165).mean()) < 0.40:
		return False
	return True


def _find_crop_grin(img):
	"""Wan mouth inside a face crop (not a full-body plate)."""
	if img is None or img.size < 16:
		return None, 0.0
	h, w = img.shape[:2]
	gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
	hits = []
	# Eyes sit mid-crop and score as a dark disc. Search the lower face.
	ys = np.linspace(max(8.0, h * 0.48), min(h - 6.0, h * 0.90), 7)
	cxs = np.linspace(w * 0.22, w * 0.78, 7)
	sizes = ((12.0, 7.0), (18.0, 9.0), (24.0, 12.0))
	for cy in ys:
		for cx in cxs:
			for ax, ay in sizes:
				s = _cavity_at(img, float(cx), float(cy), ax, ay)
				if s < 0.08:
					continue
				teeth = _teeth_above(gray, float(cx), float(cy), ax, ay)
				if teeth < 0.03:
					continue
				if _pupil_disc(gray, float(cx), float(cy), ax, ay):
					continue
				hits.append((float(cy), s + teeth, (float(cx), float(cy), ax, ay)))
	if not hits:
		return None, 0.0
	# Drop eye-height hits, then take the best grin (not the chin).
	lower = [hit for hit in hits if hit[0] >= h * 0.50]
	pool = lower or hits
	cy, s, ell = max(pool, key=lambda t: (t[1], t[0]))
	cx, cy, ax, ay = ell
	return (cx, cy, max(ax * 1.35, 12.0), max(ay * 1.25, 7.0)), s


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--op", default="mouth-state", choices=("mouth-state",))
	ap.add_argument("--image", required=True)
	ap.add_argument("--talking-style", default=None)
	a = ap.parse_args()
	print(json.dumps(mouth_state(a.image, a.talking_style)))


if __name__ == "__main__":
	main()
