#!/usr/bin/env python3
"""Face bbox for one frame, or a per-frame track for a walk.

Overlay dest must follow the head — a first-frame box stays put while he moves.
Each hit carries hit/det_score/kps. Misses retry 2× then the upper third.

Faces come from YuNet (MIT), the speaker lock from AuraFace (Apache 2.0) and
the man/woman read from CLIP ViT-B/32 (MIT), when all three files are on the
box (workers/ai-image-video/src/face-models.mjs fetches them, and a face job waits for
that). Without them this script fails: it has no other face models.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys


def _even(n: int) -> int:
	return max(2, int(n) // 2 * 2)


def _pad_box(bbox, w: int, h: int, pad: float) -> dict:
	x1, y1, x2, y2 = [float(v) for v in bbox]
	fw, fh = max(2.0, x2 - x1), max(2.0, y2 - y1)
	x1 -= fw * pad
	x2 += fw * pad
	y1 -= fh * pad
	y2 += fh * pad
	x1 = max(0, min(w - 2, x1))
	y1 = max(0, min(h - 2, y1))
	x2 = max(x1 + 2, min(w, x2))
	y2 = max(y1 + 2, min(h, y2))
	return {
		"x": _even(x1),
		"y": _even(y1),
		"w": _even(x2 - x1),
		"h": _even(y2 - y1),
	}


YUNET_ONNX = os.environ.get("FACE_YUNET_ONNX", "/opt/vision-index/yunet.onnx")
AURAFACE_ONNX = os.environ.get("FACE_AURAFACE_ONNX", "/opt/vision-index/auraface.onnx")
CLIP_ONNX = os.environ.get("FACE_CLIP_ONNX", "/opt/vision-index/clip-vit-b32-vision-q8.onnx")
YUNET_SIZE = 640
YUNET_STRIDES = (8, 16, 32)
YUNET_NMS_IOU = 0.3
YUNET_MIN_THRESH = 0.3
# See drop_unsure.
UNSURE_SCORE = 0.6
UNSURE_BELOW_BEST = 0.25
# The man/woman read is run on the first hit of a track and every this many after it.
SEX_EVERY = 4
# CLIP ViT-B/32 text vectors for "the face of a man" and "the face of a woman"
# (8-bit text model, revision 6b7c5237), unit length, little-endian float16.
# Made once; a face crop is whichever it is closer to.
CLIP_MAN_F16 = "kBLUoc2gfR1xksmk155GsIGggyTCIvwchJX2JPoeOR6lKq8V65ynErYoNyW3C1WXrJ7zprCjtJaqnYoZMyUbqImduROiGTAkrCEZmxghQ49GodqZ36GmJf0lMycEIVwj4yFFoP6klaHJJdSmVaPdmlegTaCVHhSdmyiWH1AdNqX2HZiiwR2rGDqjNyecHC+e1yQeoleEuSD4H9gmC5qMnGmgfSI9ovQl9CBvIJ8d0ZZqp2KkvZlyI02xrB0boB4k7ZztlB0lMiAQmzKb2CYMF3un+Z9dGbgg0p4sJKwhCSdgpbkkqJlqn8EYdCA3n/GcfKQBqPgT46gHJv6fh5xemfkg/ySKoWSegpToOCmaGZ2Rp1SlcaHxl0ikEqNypXWn+aRvHUGmECAVqPChExw5p4omMpoFIXakCiDCobGlAaHjmIkgyaJbn6KkcpvqHBsakpg4px0bOaKqoLcec6T0Gt+ia4mzoCwlkQ7CHludYacaphQfu5ywn3GicyDZIVyibCQyGwApMqF1FpAljaC+m1MiG5zLGvAn7qFamjSWXqE+o6UjBxYbIrYflyOcoD+kHZjBmtOfPaFMIYQWRqKEJIufc51THPMgpaH5GFkZ/ygzoGQRQRv1F0GY1aZVpaIbWhYQosWcEBEMpbSh2CUao14hB54jJjGmbCfooIClkhnNnk2YSx3oE4mXNKILHN+hP6DtFYef0SAPnVGmXqRMoDadGyMqo9kUUw48JdIgah0ymGEfnSeHIpAYVhwGIOOZPZt7qCmY16VJJ+Kkph9CF8yl3p6qGV2gup/5EsacsaNBIPUeA5lipUggoaL0HGof5jhGJQkXVCU+H3efUCTkJFQkByHoGFkhJ6JXnzigkp//Gu20z5zfIj+eg6EDI8egM4FNJdUgm6jTpZYcoKQEpIih8ZYbpBUZHJ2YGTshFp4qIVwdNSBgJeqg7aFGjo0hDhzUogGmmZlQJe4YYB8AHVaizySLFvOgrqGqIoqo/hcPoNGRmKiVEUkgnaNzFl4gh6MeJbyhUhYBp4OaniV7nmmcpaR4I7geIJp/oMed1Sg9IbsnFSFonFcgaaXtIPaeeR6pG64kthqYkMAfHCQlo3SYpiPlIJukWiOhoVIjbBfkGiYhnJTZj7oiVyPRooOceacyJJOk5SY0ITul959enUMRHJ41oJ8Z9CQhnzWnhqFUIxcnkiTJpaudOaPOJmahxJc/oJIQoKUvotSU2JzyEZSemR46mC2g4aSAJQidmyBWJG4caiaLJK6gtSlOHSEoDCALrX+d/Jg/pASkF6QYmBMcVJ4JIsciSCTfIvIeH6JWI4CSWxvQGr4U+pxoozEYJSLVIB0kJx7WmcSlIpRSpQ=="
CLIP_WOMAN_F16 = "yx0Lo/meqiSUHi2khqBGsD6bTyFPHsIZPSBaIxAhwZ9vHFCTbpAyItgogihPoXIcDqOBpl2frh7rnv2TNyi7pF6iqZQmGTckuiCnEwAOLB9Io3McVKK3HLgp1iXoGuklIyGapF2l3aR2JfGlJqVHmJyg+J48IPKWEiVuJC8SrabNIG2eGCX8qQCkribNGSiYBSZco9cWIiQsJaIomR6VHeeh3SaGniMnDB4XI/yXVZw8pFCipZ/5JSexJSXwnaUgSKBEHp4bayJvIEkgLSgwF3Oi7aA5JpMgYhR2JEQifSEQo7Ai9aIPnkcgtCKKnF+ij6JUraUTDKrvJiOlkp7woPMk6Sezog+lQ5jcOIyfPpRFqKmjGKF+HWCksqMCoECnzp+0HMKk2iEKqIyenQ99pnsgc5+fIjmlACOtoWqjdJ3JpKMfoqT1myWkmpxioQogXJuQqAUhFZ/qoI4g2hE7lZimrJSjKI4nrhwgF/YPt6muov8L65+Ng6WiMSKcGnekAyLRnxMlXaNNHa4lSiICpYIfQ56mmQ8oHJqFGDGhw6BWonYkuCnWIxcjaiVSn1yiABZXGLQi7pw/IsahmqFdJHKjb58RGaMgJqafITkZUSihn0CAThl3paCYNaZcp48YOp5JoVGfpZ8Ep0mkqSSKoX8hlaBjKNOmHyQUnGKnJBxSHjSg/h5ZGbMY2qS5nNukuqMWITqgTiPAH1KolKSNnq2MmiD5mpwaQo99JXUiHyFunKEWaSfyHzsUSxyWp1WiJxHSqfih0KSzJXultB48ommlnaHOJOagwKLfnsKefKRqIFknOZ5yoNclEqJjIjEk2jjkIAcfjiZEiIyo5CZeKOUiwiajnOImQKJco2KfkZpxJF60IxMzIs8c4aAhIpSjtpLqJq8fMagqpSSQiKIvpBGgU5ESpM4evZ+DHZojZaSoIhsVEyCDJImmaCIVnXMjlCQ+pkymhqEvo8wfoo+hp3KfDCWshaOjraAwI3+pyJeQHgIb36hRnHgcGaabI3ybBaNGKS+heBtzp6ogiB4mnnOdX6VgJM+cPqRTnIsYsihqI+omxiJ3iQUk66WOI06SqZ90mYciOI2km04kkyJ8o1mcniE8I3ukGyPmn5cc/yhxJHohHBT0m4wcOCQ6pEugjaA1JPiorSi4mS2lWZxFGjebTZ1jpIKi4R+dINynC6XkJAomBynipUGiWaY2JtWjyJ+Mn1ykSaS8o1Ah3JxYmVid+xxhJluijKeJIgqktiSYJFcebSStJHiZzyl+Iooo9yK/q9+RwqLvpFqiJqVjmh0dVJc1IoIkaiQrKFUjzZ7VIjQZaB8OHOUQARHeocGSYiNOHgckCh6inGilaKOSow=="


def open_models_ready(exists=os.path.isfile) -> bool:
	return exists(YUNET_ONNX) and exists(AURAFACE_ONNX) and exists(CLIP_ONNX)


def _iou(a, b) -> float:
	iw = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
	ih = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
	inter = iw * ih
	union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
	return inter / union if union > 0 else 0.0


def decode_yunet(out, scale, frame_w, frame_h, thresh):
	"""YuNet heads as OpenCV decodes them: one anchor a cell, score sqrt(cls*obj),
	centre = cell + offset, size = exp(value), five points = cell + offset, all in
	strides. Returns [(x1, y1, x2, y2, score, [[x, y] * 5])] in frame pixels,
	best first. The points run eye, eye, nose, mouth corner, mouth corner, the
	one on the image's left first, as the callers expect its five."""
	import numpy as np

	raw = []
	for stride in YUNET_STRIDES:
		cls = np.asarray(out[f"cls_{stride}"]).reshape(-1)
		obj = np.asarray(out[f"obj_{stride}"]).reshape(-1)
		bbox = np.asarray(out[f"bbox_{stride}"]).reshape(-1, 4)
		kps = np.asarray(out[f"kps_{stride}"]).reshape(-1, 10)
		score = np.sqrt(np.clip(cls, 0, 1) * np.clip(obj, 0, 1))
		cols = YUNET_SIZE // stride
		for i in np.nonzero(score >= thresh)[0]:
			col, row = int(i % cols), int(i // cols)
			cx = (col + float(bbox[i, 0])) * stride
			cy = (row + float(bbox[i, 1])) * stride
			w = float(np.exp(bbox[i, 2])) * stride
			h = float(np.exp(bbox[i, 3])) * stride
			x1 = max(0.0, (cx - w / 2) / scale)
			y1 = max(0.0, (cy - h / 2) / scale)
			x2 = min(float(frame_w), (cx + w / 2) / scale)
			y2 = min(float(frame_h), (cy + h / 2) / scale)
			if x2 - x1 <= 1 or y2 - y1 <= 1:
				continue
			pts = [
				[(float(kps[i, 2 * k]) + col) * stride / scale, (float(kps[i, 2 * k + 1]) + row) * stride / scale]
				for k in range(5)
			]
			raw.append((x1, y1, x2, y2, float(score[i]), pts))
	raw.sort(key=lambda r: -r[4])
	kept = []
	for r in raw:
		if all(_iou(r, k) <= YUNET_NMS_IOU for k in kept):
			kept.append(r)
		if len(kept) >= 8:
			break
	return kept


def drop_unsure(hits):
	"""Leave out a box YuNet is unsure of when it is sure of another in the frame.

	Beside a face at 0.93 it boxed an arm at 0.54, larger than the face, and the
	largest box is the one a track takes. A lone close-up it scores 0.45 stays (it
	is the best there is), and so does a second, turned person at 0.6 and up.
	"""
	if len(hits) < 2:
		return hits
	best = max(hit[4] for hit in hits)
	return [hit for hit in hits if hit[4] >= UNSURE_SCORE or hit[4] >= best - UNSURE_BELOW_BEST]


def _square(bbox, frame_w, frame_h, grow):
	"""A square around a face, inside the frame: (x, y, side)."""
	side = int(min(frame_w, frame_h, max(bbox[2] - bbox[0], bbox[3] - bbox[1]) * grow))
	side = max(2, side)
	cx, cy = (bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0
	x = int(min(max(0, cx - side / 2.0), frame_w - side))
	y = int(min(max(0, cy - side / 2.0), frame_h - side))
	return x, y, side


class _OpenFace:
	"""One face with the fields the rest of this script reads.
	The identity vector and the man/woman read are worked out when first asked for."""

	def __init__(self, app, frame, hit):
		self._app = app
		self._frame = frame
		self.bbox = [hit[0], hit[1], hit[2], hit[3]]
		self.det_score = hit[4]
		self.kps = hit[5]
		self._emb = False
		self._sex = False
		self.photo_score = None

	@property
	def normed_embedding(self):
		if self._emb is False:
			self._emb = self._app.embed(self._frame, self.bbox)
		return self._emb

	@property
	def sex(self):
		if self._sex is False:
			self._sex = self._app.sex(self._frame, self.bbox)
			# Read in the same CLIP run; None on the frames the run is skipped.
			self.photo_score = self._app.last_photo_score
		return self._sex

# Real face or drawn one, from the same CLIP crop: the sum of two text
# differences, ("a photo of a real person's face" - "a 3D animated cartoon
# character's face") + ("a photo of a real human face with skin pores" - "a 3D
# rendered animated movie character face"). A unit-length crop vector times this,
# times 100, is the photo score: 56 real faces read -1.0 to +7.8, 8 drawn ones
# (two characters, stills and video frames) -5.3 to -16.1. YuNet's own score
# cannot tell them apart (drawn 0.91-0.94, real 0.90-0.95).
CLIP_PHOTO_DIR_F16 = "Qp/oH68otyAvokAfrqVHqH6YyqmGrcEICJo0pZAZ56wJJJokgigmnjQXoh1WrIWhtydAEOYU8CUNmIUlBaeRGCEoIQgzLoEqzaCPo6mUZi2OI9arm6wUqkoprRq7nIsorSe8qLAYG6mgGnikz6dWpLylMCSoI48mXJjcIS6q+hB5LDQoT6SUHoKif5yLp4MpR6MbJQYpdSTTpkglDy0NqoinP6XxKLOqZCpCpIQlIC1zJhkpBKXLKTKq0ymDplGmjq1qJYioVZaMK6IauqpPHR0gxagSLLWuXiaeIGOk0R1gJtmkhyggou8oMym7qdycbKfIqfQpvaGTqsOqiyRkofukuyhNJ6QoXqfaKFUfjiQ7ovGmmaXzJrKpQyH0rsGatp6tKvqnVqk8JPKq4iGIp+8i6J8UoC6oAaPHGuEhDqDtmI+l9KwOpKqozidnKVKqR5mTqIGhQqilpHwoC6KMKDwpJyvHn4MlYqWlKAQoNCtKKN8hVKqQp/Go3ynyp/GlWiqyoTsjUCDIJEum5SYkpIipLCkRrcylfynwIveiu6ntLfqrBxwwnnsogCxEIwUfaKVHHE6muygUptikSKSuql2mW6TbKm+hlqvCKoSqtqKVGLgcNiHupmAhJKxamv0pXJwtKqCqFCibpxgfPiNhKEeowKKanqchx6R5kjWq2abaqecmbysfqC8lH6hjqJop5h2MKGWnBiYMHYaskCVppagj6KltqBiYMZxWLg6lAS4iKb+n1qDHIBeok6VZq5gV2yspJ9OgAywgoUuZAiBqIEsonSHrKcmagipTqnehLqiaKMUsv6tjqXwlESn1pY4o9ihZo/WmMiGkIjEoQSp3KC0h+hgNobeezKjJnsaokSeYpCauNKTMl+ko7BoTKOyn0icFKJ4Vv5uzqEaozCOPEMKePKoJqOwoXRz7LO4qjKy2JEus0KcNKlciEqzvoXoqDy7RpF2lMaeuJSisKKCupk6loBysq9Oghq0fKIQnJpTSpXknJ6h9JG0sRZQUHscsK6TJpCUnliPEow2lcSraLKEnLSiVnmUoiClJLGkj6C6wHwMdQi4yKy8pdCY5KkMnsCJXpS+akZ61IvEogh+xqDmjKiN0Ko6maSLJJPWfjyVyJIomVahyI+UofqXlJpwhSh5+okeljySUHFYpuquBpIqlKKgMKwWnPKdHKD2gcZnfIpEg+Z7wpqaeu6RWoQGm7yS5HJ6l16hZqyYs/yHYHK+seSp1FBugCJrtLLig7q73o5OmAab1oDMlSiiipQMs3CqbKVgZS6cypb8kRigprBIkqajnp4kTZ6eFny6raxsqKice96Mbo9QoLillnqYpsSaOoWUo5qTVqQqs7Yd+pQ=="


class _OpenApp:
	"""YuNet + AuraFace + CLIP on the CPU, behind the one call this script makes (`get`)."""

	def __init__(self, thresh: float):
		import numpy as np
		import onnxruntime as ort

		self.np = np
		# The --thresh default is 0.15. That low, YuNet answers with twice as
		# many boxes as there are faces; 0.3 still takes the large close-ups it
		# scores near 0.45.
		self.thresh = max(YUNET_MIN_THRESH, float(thresh))
		opts = ort.SessionOptions()
		opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
		self._ort = ort
		self._opts = opts
		self.det = ort.InferenceSession(YUNET_ONNX, opts, providers=["CPUExecutionProvider"])
		self._rec = None
		self._clip = None
		self._sex_asked = 0
		self._last_sex = None
		self.man = np.frombuffer(base64.b64decode(CLIP_MAN_F16), dtype="<f2").astype(np.float32)
		self.woman = np.frombuffer(base64.b64decode(CLIP_WOMAN_F16), dtype="<f2").astype(np.float32)
		self.photo_dir = np.frombuffer(base64.b64decode(CLIP_PHOTO_DIR_F16), dtype="<f2").astype(np.float32)
		self.last_photo_score = None

	def get(self, frame):
		import cv2

		np = self.np
		h, w = frame.shape[:2]
		scale = min(YUNET_SIZE / w, YUNET_SIZE / h)
		nw, nh = max(2, min(YUNET_SIZE, round(w * scale))), max(2, min(YUNET_SIZE, round(h * scale)))
		canvas = np.zeros((YUNET_SIZE, YUNET_SIZE, 3), np.float32)
		interp = cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR
		canvas[:nh, :nw] = cv2.resize(frame, (nw, nh), interpolation=interp)
		# YuNet takes B, G, R in 0 to 255 as they are, which is how cv2 holds a frame.
		names = [o.name for o in self.det.get_outputs()]
		out = dict(zip(names, self.det.run(None, {self.det.get_inputs()[0].name: canvas.transpose(2, 0, 1)[None]})))
		return [_OpenFace(self, frame, hit) for hit in drop_unsure(decode_yunet(out, scale, w, h, self.thresh))]

	def embed(self, frame, bbox):
		"""AuraFace over a square crop a tenth wider than the face, as the vision index takes it."""
		import cv2

		np = self.np
		try:
			if self._rec is None:
				self._rec = self._ort.InferenceSession(AURAFACE_ONNX, self._opts, providers=["CPUExecutionProvider"])
			h, w = frame.shape[:2]
			x, y, side = _square(bbox, w, h, 1.1)
			crop = cv2.resize(frame[y : y + side, x : x + side], (112, 112), interpolation=cv2.INTER_AREA)
			blob = ((crop[..., ::-1].astype(np.float32) - 127.5) / 127.5).transpose(2, 0, 1)[None]
			v = self._rec.run(None, {self._rec.get_inputs()[0].name: blob})[0][0]
			n = float(np.linalg.norm(v))
			return v / n if n > 1e-12 else None
		except Exception:
			return None

	def sex(self, frame, bbox):
		"""1 for a man, 0 for a woman, as the callers number them; None when it cannot be read."""
		import cv2

		np = self.np
		self._sex_asked += 1
		self.last_photo_score = None
		if self._sex_asked > 1 and (self._sex_asked - 1) % SEX_EVERY != 0:
			return None
		try:
			if self._clip is None:
				self._clip = self._ort.InferenceSession(CLIP_ONNX, self._opts, providers=["CPUExecutionProvider"])
			h, w = frame.shape[:2]
			x, y, side = _square(bbox, w, h, 1.6)
			crop = cv2.resize(frame[y : y + side, x : x + side], (224, 224), interpolation=cv2.INTER_AREA)
			rgb = crop[..., ::-1].astype(np.float32) / 255.0
			rgb = (rgb - np.array(CLIP_MEAN, np.float32)) / np.array(CLIP_STD, np.float32)
			names = [o.name for o in self._clip.get_outputs()]
			out = self._clip.run(None, {"pixel_values": rgb.transpose(2, 0, 1)[None]})
			v = out[names.index("image_embeds")][0]
			length = float(np.linalg.norm(v))
			if length > 0:
				self.last_photo_score = float(100.0 * (v @ self.photo_dir) / length)
			return 1 if float(v @ self.man) >= float(v @ self.woman) else 0
		except Exception:
			return None


CLIP_MEAN = (0.48145466, 0.4578275, 0.40821073)
CLIP_STD = (0.26862954, 0.26130258, 0.27577711)


def _load_app(thresh: float):
	if not open_models_ready():
		raise SystemExit("face models not on the box yet (YuNet, AuraFace, CLIP in /opt/vision-index)")
	return _OpenApp(thresh)


def _kps(face, scale=1.0, ox=0.0, oy=0.0):
	raw = getattr(face, "kps", None)
	if raw is None:
		return None
	pts = []
	try:
		for p in raw:
			pts.append([float(p[0]) / scale + ox, float(p[1]) / scale + oy])
	except (TypeError, ValueError, IndexError):
		return None
	if len(pts) < 5:
		return None
	return pts


def _box_from_face(face, w, h, pad, scale=1.0, ox=0.0, oy=0.0):
	bbox = [float(v) for v in face.bbox]
	mapped = [
		bbox[0] / scale + ox,
		bbox[1] / scale + oy,
		bbox[2] / scale + ox,
		bbox[3] / scale + oy,
	]
	box = _pad_box(mapped, w, h, pad)
	box["hit"] = True
	score = getattr(face, "det_score", None)
	if score is not None:
		box["det_score"] = float(score)
	kps = _kps(face, scale, ox, oy)
	if kps:
		box["kps"] = kps
	sex = getattr(face, "sex", None)
	photo = getattr(face, "photo_score", None)
	if photo is not None:
		box["photo_score"] = round(float(photo), 2)
	if sex is None:
		sex = getattr(face, "gender", None)
	if sex is not None:
		try:
			n = int(sex)
			box["sex"] = n
			box["gender"] = "male" if n == 1 else "female"
		except (TypeError, ValueError):
			s = str(sex).strip().lower()
			if s in ("m", "male"):
				box["sex"] = 1
				box["gender"] = "male"
			elif s in ("f", "female"):
				box["sex"] = 0
				box["gender"] = "female"
	return box


def _faces_on(app, frame):
	try:
		return app.get(frame) or []
	except Exception:
		return []


def _detect_faces(app, frame):
	"""Return (faces, scale, ox, oy) in the original frame's coordinate system."""
	h, w = frame.shape[:2]
	faces = _faces_on(app, frame)
	if faces:
		return faces, 1.0, 0.0, 0.0
	try:
		import cv2
	except Exception:
		return [], 1.0, 0.0, 0.0
	up = cv2.resize(frame, (max(2, w * 2), max(2, h * 2)), interpolation=cv2.INTER_LINEAR)
	faces = _faces_on(app, up)
	if faces:
		return faces, 2.0, 0.0, 0.0
	uh = max(16, h // 3)
	crop = frame[0:uh, :]
	faces = _faces_on(app, crop)
	if faces:
		return faces, 1.0, 0.0, 0.0
	return [], 1.0, 0.0, 0.0


def _area(face):
	b = face.bbox
	return float((b[2] - b[0]) * (b[3] - b[1]))


def _center(face):
	b = face.bbox
	return ((float(b[0]) + float(b[2])) / 2.0, (float(b[1]) + float(b[3])) / 2.0)


def _emb_dist(face, ref):
	if ref is None:
		return 9.0
	emb = getattr(face, "normed_embedding", None)
	if emb is None:
		return 9.0
	try:
		delta = emb - ref
		return float((delta * delta).sum())
	except Exception:
		return 9.0


def pick_face(faces, w, hint=None, last_box=None, ref_emb=None):
	"""Lock to the speaker: ref embedding, then last box, then left/right hint."""
	if not faces:
		return None
	if ref_emb is not None:
		return min(faces, key=lambda f: _emb_dist(f, ref_emb))
	if last_box and last_box.get("w"):
		lx = float(last_box["x"]) + float(last_box["w"]) / 2.0
		ly = float(last_box["y"]) + float(last_box["h"]) / 2.0
		return min(
			faces,
			key=lambda f: (_center(f)[0] - lx) ** 2 + (_center(f)[1] - ly) ** 2,
		)
	if hint == "left":
		left = [f for f in faces if _center(f)[0] < w / 2.0]
		return max(left or faces, key=_area)
	if hint == "right":
		right = [f for f in faces if _center(f)[0] >= w / 2.0]
		return max(right or faces, key=_area)
	return max(faces, key=_area)


def _ref_embedding(app, path):
	if not path:
		return None
	try:
		import cv2
	except Exception:
		return None
	img = cv2.imread(path)
	if img is None:
		return None
	faces = _faces_on(app, img)
	if not faces:
		return None
	face = max(faces, key=_area)
	return getattr(face, "normed_embedding", None)


def _box_with_kps(face, w, h, pad):
	return _box_from_face(face, w, h, pad)


def main() -> None:
	p = argparse.ArgumentParser()
	p.add_argument("--video")
	p.add_argument("--image")
	p.add_argument("--pad", type=float, default=0.28)
	p.add_argument("--thresh", type=float, default=0.15)
	p.add_argument("--track", action="store_true")
	p.add_argument("--out")
	p.add_argument("--hint", choices=("left", "right"))
	p.add_argument("--ref")
	p.add_argument("--self-test", action="store_true")
	args = p.parse_args()
	if args.self_test:
		class _F:
			def __init__(self, x1, y1, x2, y2, sex=1):
				self.bbox = [x1, y1, x2, y2]
				self.det_score = 0.9
				self.kps = None
				self.normed_embedding = None
				self.sex = sex

		small_left = _F(10, 10, 40, 50)
		big_right = _F(200, 10, 280, 100)
		face, arm, lone = (0, 0, 10, 10, 0.93, []), (0, 0, 20, 20, 0.54, []), (0, 0, 20, 20, 0.45, [])
		if drop_unsure([face, arm]) != [face] or drop_unsure([lone]) != [lone]:
			raise SystemExit("an unsure box beside a sure one must go; a lone one stays")
		if len(drop_unsure([face, (0, 0, 20, 20, 0.62, [])])) != 2 or len(drop_unsure([lone, (0, 0, 5, 5, 0.31, [])])) != 2:
			raise SystemExit("a second face at 0.6 and up stays, and so do two unsure boxes near each other")
		picked = pick_face([small_left, big_right], 300, hint="left")
		if picked is not small_left:
			raise SystemExit("hint=left must beat largest face")
		picked = pick_face([small_left, big_right], 300, hint="right")
		if picked is not big_right:
			raise SystemExit("hint=right must pick the right face")
		last = {"x": 8, "y": 8, "w": 40, "h": 40}
		picked = pick_face([small_left, big_right], 300, last_box=last)
		if picked is not small_left:
			raise SystemExit("last box must lock the speaker")
		male = _box_from_face(_F(10, 10, 40, 50, sex=1), 300, 200, 0.0)
		if male.get("gender") != "male" or male.get("sex") != 1:
			raise SystemExit("sex 1 must be male")
		female = _box_from_face(_F(10, 10, 40, 50, sex=0), 300, 200, 0.0)
		if female.get("gender") != "female":
			raise SystemExit("sex 0 must be female")
		print("ok")
		return
	try:
		import cv2
	except Exception as exc:
		print(json.dumps({"ok": False, "error": str(exc)}))
		return
	if not args.video and not args.image:
		print(json.dumps({"ok": False, "error": "need --video or --image"}))
		return
	try:
		app = _load_app(args.thresh)
	except Exception as exc:
		print(json.dumps({"ok": False, "error": str(exc)}))
		return
	pad = max(0.0, float(args.pad))
	hint = args.hint if args.hint in ("left", "right") else None
	ref_emb = _ref_embedding(app, args.ref) if args.ref else None

	if args.track:
		if not args.video:
			print(json.dumps({"ok": False, "error": "track needs --video"}))
			return
		cap = cv2.VideoCapture(args.video)
		fps = float(cap.get(cv2.CAP_PROP_FPS) or 16)
		w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
		h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
		boxes = []
		last = None
		while True:
			ok, frame = cap.read()
			if not ok or frame is None:
				break
			if w < 2 or h < 2:
				h, w = frame.shape[:2]
			faces, scale, ox, oy = _detect_faces(app, frame)
			face = pick_face(faces, w, hint=hint, last_box=last, ref_emb=ref_emb)
			if face is None:
				boxes.append(None)
				continue
			box = _box_from_face(face, w, h, pad, scale, ox, oy)
			last = box
			boxes.append(box)
		cap.release()
		hits = sum(1 for b in boxes if b and b.get("hit"))
		body = {
			"ok": hits > 0,
			"fps": fps,
			"width": w,
			"height": h,
			"hits": hits,
			"boxes": boxes,
		}
		if args.out:
			with open(args.out, "w", encoding="utf8") as fh:
				json.dump(body, fh)
		print(json.dumps({k: body[k] for k in ("ok", "fps", "width", "height", "hits")}))
		return

	if args.video:
		cap = cv2.VideoCapture(args.video)
		ok, frame = cap.read()
		cap.release()
	else:
		frame = cv2.imread(args.image)
		ok = frame is not None
	if not ok or frame is None:
		print(json.dumps({"ok": False, "error": "no frame"}))
		return
	h, w = frame.shape[:2]
	faces, scale, ox, oy = _detect_faces(app, frame)
	face = pick_face(faces, w, hint=hint, last_box=None, ref_emb=ref_emb)
	if face is None:
		print(json.dumps({"ok": False, "error": "no face", "width": w, "height": h}))
		return
	box = _box_from_face(face, w, h, pad, scale, ox, oy)
	print(json.dumps({"ok": True, "width": w, "height": h, **box}))


if __name__ == "__main__":
	main()
	sys.exit(0)
