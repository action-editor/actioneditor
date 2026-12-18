#!/usr/bin/env python3
"""MediaPipe Face Mesh on the character photo → nearest mesh vertices.

Orthographic project the mesh from +Z, match landmark groups, write JSON:
  missFace, lip/jaw/eye/brow/cheek/corner indices.
"""
from __future__ import annotations

import argparse
import json

import numpy as np


# MediaPipe Face Mesh (468 + iris). Viewer-left is person's right.
LIP_LMS = [
	61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0,
	37, 39, 40, 185, 78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415,
	310, 311, 312, 13, 82, 81, 80, 191,
]
UPPER_LMS = [0, 37, 39, 40, 185, 61, 267, 269, 270, 409, 291, 13, 82, 81, 80, 191]
LOWER_LMS = [17, 84, 181, 91, 146, 314, 405, 321, 375, 14, 87, 178, 88, 95]
CORNER_LMS = [61, 291]
JAW_LMS = [152, 176, 148, 149, 150, 136, 172, 377, 400, 378, 379, 365, 397, 288, 361]
# Person's left eye (image right on a selfie; still nearest-vertex on the mesh).
LEFT_EYE_UPPER = [386, 387, 385, 398]
LEFT_EYE_LOWER = [374, 380, 373, 381]
RIGHT_EYE_UPPER = [159, 158, 160, 173]
RIGHT_EYE_LOWER = [145, 144, 153, 154]
LEFT_BROW = [336, 296, 334, 293, 300]
RIGHT_BROW = [70, 63, 105, 66, 107]
INNER_BROW = [107, 55, 285, 336]
CHEEK_LMS = [50, 280, 205, 425, 187, 411]


def load_mesh_positions(path: str) -> np.ndarray:
	import trimesh

	mesh = trimesh.load(path, force="mesh")
	if isinstance(mesh, trimesh.Scene):
		mesh = mesh.dump(concatenate=True)
	return np.asarray(mesh.vertices, dtype=np.float64)


def project_xy(verts: np.ndarray) -> np.ndarray:
	mins = verts.min(axis=0)
	maxs = verts.max(axis=0)
	span = np.maximum(maxs - mins, 1e-6)
	uv = (verts - mins) / span
	return np.stack([uv[:, 0], 1.0 - uv[:, 1]], axis=1)


def nearest_indices(uv: np.ndarray, landmarks_xy: np.ndarray, index_map: np.ndarray | None = None) -> list[int]:
	out = []
	for lm in landmarks_xy:
		d = np.sum((uv - lm) ** 2, axis=1)
		j = int(np.argmin(d))
		out.append(int(index_map[j]) if index_map is not None else j)
	return sorted(set(out))


def torso_span_x(verts: np.ndarray, mins: np.ndarray, span: np.ndarray) -> float:
	y0 = mins[1] + 0.42 * span[1]
	y1 = mins[1] + 0.62 * span[1]
	xs = verts[(verts[:, 1] >= y0) & (verts[:, 1] <= y1), 0]
	if len(xs) < 8:
		return float(span[0])
	return float(xs.max() - xs.min())


def head_index_map(verts: np.ndarray) -> np.ndarray:
	mins = verts.min(axis=0)
	maxs = verts.max(axis=0)
	span = np.maximum(maxs - mins, 1e-6)
	torso = torso_span_x(verts, mins, span)
	aspect = float(span[1] / max(torso, span[2]))
	cut = 0.82 if aspect >= 1.35 else 0.52
	y = (verts[:, 1] - mins[1]) / span[1]
	idx = np.where(y > cut)[0]
	return idx if len(idx) >= 24 else np.arange(len(verts))


def face_bbox(lms: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
	used = []
	for group in (LIP_LMS, UPPER_LMS, LOWER_LMS, JAW_LMS, LEFT_EYE_UPPER, RIGHT_EYE_UPPER, LEFT_BROW, RIGHT_BROW):
		for i in group:
			if i < len(lms):
				used.append(lms[i])
	arr = np.asarray(used, dtype=np.float64)
	lo = arr.min(axis=0)
	hi = arr.max(axis=0)
	span = np.maximum(hi - lo, 1e-6)
	return lo - 0.12 * span, hi + 0.12 * span


def group(lms: np.ndarray, idx: list[int], uv: np.ndarray, index_map: np.ndarray | None = None) -> list[int]:
	valid = [i for i in idx if i < len(lms)]
	if not valid:
		return []
	return nearest_indices(uv, lms[valid], index_map)


def map_landmarks(lms: np.ndarray, verts: np.ndarray) -> tuple[np.ndarray, np.ndarray | None]:
	"""Map photo face-mesh UVs onto the 3D head, not the full-body AABB."""
	head = head_index_map(verts)
	index_map = head
	try:
		lo, hi = face_bbox(lms)
		span = np.maximum(hi - lo, 1e-6)
		mapped = np.clip((lms - lo) / span, 0.0, 1.0)
		return mapped, index_map
	except Exception:
		return lms, index_map


def detect_landmarks(image_path: str) -> np.ndarray | None:
	try:
		import mediapipe as mp
		from PIL import Image
	except ImportError:
		return None
	img = Image.open(image_path).convert("RGB")
	arr = np.asarray(img)
	with mp.solutions.face_mesh.FaceMesh(
		static_image_mode=True,
		max_num_faces=1,
		refine_landmarks=True,
	) as fm:
		res = fm.process(arr)
	if not res.multi_face_landmarks:
		return None
	face = res.multi_face_landmarks[0]
	return np.array([[lm.x, lm.y] for lm in face.landmark], dtype=np.float64)


def main() -> int:
	p = argparse.ArgumentParser()
	p.add_argument("--image", required=True)
	p.add_argument("--mesh", default="")
	p.add_argument("--out", default="")
	p.add_argument("--bbox-out", default="")
	p.add_argument("--no-face", action="store_true")
	args = p.parse_args()

	empty = {
		"missFace": True,
		"lipIndices": [],
		"upperIndices": [],
		"lowerIndices": [],
		"jawIndices": [],
		"mouthCorners": [],
		"leftEyeUpper": [],
		"leftEyeLower": [],
		"rightEyeUpper": [],
		"rightEyeLower": [],
		"leftBrow": [],
		"rightBrow": [],
		"innerBrow": [],
		"cheekIndices": [],
	}

	lms = None if args.no_face else detect_landmarks(args.image)
	if args.bbox_out:
		crop = {}
		if lms is not None:
			lo, hi = face_bbox(lms)
			crop = {
				"u0": float(np.clip(lo[0], 0.0, 1.0)),
				"v0": float(np.clip(lo[1], 0.0, 1.0)),
				"u1": float(np.clip(hi[0], 0.0, 1.0)),
				"v1": float(np.clip(hi[1], 0.0, 1.0)),
			}
		with open(args.bbox_out, "w", encoding="utf-8") as f:
			json.dump(crop, f)
		if not args.out:
			return 0

	if not args.mesh or not args.out:
		p.error("--mesh and --out are required unless writing --bbox-out alone")

	if args.no_face or lms is None:
		with open(args.out, "w", encoding="utf-8") as f:
			json.dump(empty, f)
		return 0

	verts = load_mesh_positions(args.mesh)
	mapped, index_map = map_landmarks(lms, verts)
	uv = project_xy(verts[index_map] if index_map is not None else verts)
	mins = verts.min(axis=0)
	span_y = float(verts[:, 1].max() - mins[1])
	mouth_y = float(mins[1] + 0.8 * max(span_y, 1e-6))

	def above_mouth(idxs: list[int]) -> list[int]:
		return [i for i in idxs if 0 <= i < len(verts) and verts[i, 1] >= mouth_y]

	payload = {
		"missFace": False,
		"lipIndices": above_mouth(group(mapped, LIP_LMS, uv, index_map)),
		"upperIndices": above_mouth(group(mapped, UPPER_LMS, uv, index_map)),
		"lowerIndices": above_mouth(group(mapped, LOWER_LMS, uv, index_map)),
		"jawIndices": above_mouth(group(mapped, JAW_LMS, uv, index_map)),
		"mouthCorners": above_mouth(group(mapped, CORNER_LMS, uv, index_map)),
		"leftEyeUpper": above_mouth(group(mapped, LEFT_EYE_UPPER, uv, index_map)),
		"leftEyeLower": above_mouth(group(mapped, LEFT_EYE_LOWER, uv, index_map)),
		"rightEyeUpper": above_mouth(group(mapped, RIGHT_EYE_UPPER, uv, index_map)),
		"rightEyeLower": above_mouth(group(mapped, RIGHT_EYE_LOWER, uv, index_map)),
		"leftBrow": above_mouth(group(mapped, LEFT_BROW, uv, index_map)),
		"rightBrow": above_mouth(group(mapped, RIGHT_BROW, uv, index_map)),
		"innerBrow": above_mouth(group(mapped, INNER_BROW, uv, index_map)),
		"cheekIndices": above_mouth(group(mapped, CHEEK_LMS, uv, index_map)),
		"morphScale": 1.15,
	}
	if len(payload["lipIndices"]) < 4:
		payload = empty
	with open(args.out, "w", encoding="utf-8") as f:
		json.dump(payload, f)
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
