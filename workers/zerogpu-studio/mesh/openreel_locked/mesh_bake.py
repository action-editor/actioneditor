"""CPU mesh helpers for the TRELLIS v1 packshot: hole caps, decimation and a
vertex-colour -> UV base-colour bake. NumPy / SciPy / xatlas / trimesh only
(no GPU rasterizer), so it runs and is tested without CUDA.
"""

from __future__ import annotations

import numpy as np

# TRELLIS v1 decodes z-up; glTF is y-up. Same matrix as upstream to_glb.
Z_UP_TO_Y_UP = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float64)


def boundary_loops(faces):
	"""Closed boundary loops, each a list of vertex ids in face winding order."""
	faces = np.asarray(faces, dtype=np.int64)
	if faces.size == 0:
		return []
	directed = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
	key = np.sort(directed, axis=1)
	_, inv, counts = np.unique(key, axis=0, return_inverse=True, return_counts=True)
	boundary = directed[counts[inv.reshape(-1)] == 1]
	nxt = {}
	for u, v in boundary:
		nxt.setdefault(int(u), int(v))
	loops = []
	seen = set()
	for start in nxt:
		if start in seen:
			continue
		loop = [start]
		seen.add(start)
		cur = nxt[start]
		ok = False
		for _ in range(len(nxt) + 1):
			if cur == start:
				ok = True
				break
			if cur in seen or cur not in nxt:
				break
			loop.append(cur)
			seen.add(cur)
			cur = nxt[cur]
		if ok and len(loop) >= 3:
			loops.append(loop)
	return loops


def loop_perimeter(verts, loop):
	pts = verts[np.asarray(loop)]
	return float(np.linalg.norm(pts - np.roll(pts, -1, axis=0), axis=1).sum())


def cap_loops(verts, faces, max_perimeter, skip=None):
	"""Fan-cap boundary loops shorter than max_perimeter. skip(verts, loop) -> True
	leaves a loop open (a character's mouth). Returns (verts, faces, capped)."""
	verts = np.asarray(verts, dtype=np.float64)
	faces = np.asarray(faces, dtype=np.int64)
	new_v = []
	new_f = []
	capped = 0
	for loop in boundary_loops(faces):
		if loop_perimeter(verts, loop) > max_perimeter:
			continue
		if skip is not None and skip(verts, loop):
			continue
		ci = len(verts) + len(new_v)
		new_v.append(verts[np.asarray(loop)].mean(axis=0))
		# Boundary edges run u->v in the existing faces; the cap runs v->u.
		for i, a in enumerate(loop):
			b = loop[(i + 1) % len(loop)]
			new_f.append([b, a, ci])
		capped += 1
	if capped:
		verts = np.vstack([verts, np.asarray(new_v)])
		faces = np.vstack([faces, np.asarray(new_f, dtype=np.int64)])
	return verts, faces, capped


def simplify(verts, faces, target_faces):
	"""Quadric decimation (fast-simplification, MIT). No-op under target."""
	if len(faces) <= target_faces:
		return verts, faces
	import fast_simplification

	reduction = 1.0 - float(target_faces) / float(len(faces))
	v, f = fast_simplification.simplify(
		np.asarray(verts, dtype=np.float32),
		np.asarray(faces, dtype=np.int32),
		target_reduction=reduction,
	)
	return np.asarray(v, dtype=np.float64), np.asarray(f, dtype=np.int64)


def _raster_uv(uvs, faces, size):
	"""Per-texel (face id, barycentrics) for a UV layout. Texel row 0 is v=1."""
	px = np.empty_like(uvs, dtype=np.float64)
	px[:, 0] = uvs[:, 0] * size - 0.5
	px[:, 1] = (1.0 - uvs[:, 1]) * size - 0.5
	tri = px[faces]  # F,3,2
	lo = np.clip(np.floor(tri.min(axis=1)).astype(np.int64), 0, size - 1)
	hi = np.clip(np.ceil(tri.max(axis=1)).astype(np.int64), 0, size - 1)
	w = hi[:, 0] - lo[:, 0] + 1
	h = hi[:, 1] - lo[:, 1] + 1
	face_id = np.full((size, size), -1, dtype=np.int64)
	bary = np.zeros((size, size, 3), dtype=np.float64)
	order = np.arange(len(faces))
	chunk = 200_000
	for s in range(0, len(faces), chunk):
		ids = order[s : s + chunk]
		n = w[ids] * h[ids]
		fi = np.repeat(ids, n)
		start = np.repeat(np.cumsum(n) - n, n)
		k = np.arange(fi.size) - start
		x = lo[fi, 0] + k % w[fi]
		y = lo[fi, 1] + k // w[fi]
		a, b, c = tri[fi, 0], tri[fi, 1], tri[fi, 2]
		den = (b[:, 1] - c[:, 1]) * (a[:, 0] - c[:, 0]) + (c[:, 0] - b[:, 0]) * (a[:, 1] - c[:, 1])
		good = np.abs(den) > 1e-12
		den = np.where(good, den, 1.0)
		l0 = ((b[:, 1] - c[:, 1]) * (x - c[:, 0]) + (c[:, 0] - b[:, 0]) * (y - c[:, 1])) / den
		l1 = ((c[:, 1] - a[:, 1]) * (x - c[:, 0]) + (a[:, 0] - c[:, 0]) * (y - c[:, 1])) / den
		l2 = 1.0 - l0 - l1
		eps = -1e-4
		inside = good & (l0 >= eps) & (l1 >= eps) & (l2 >= eps)
		face_id[y[inside], x[inside]] = fi[inside]
		bary[y[inside], x[inside]] = np.stack([l0, l1, l2], axis=1)[inside]
	return face_id, bary


def _dilate(rgb, filled, iterations):
	"""Grow chart colours into empty texels so filtering never reads black."""
	rgb = rgb.copy()
	filled = filled.copy()
	for _ in range(iterations):
		if filled.all():
			break
		acc = np.zeros_like(rgb)
		cnt = np.zeros(filled.shape, dtype=np.float64)
		for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
			sr = np.roll(rgb, (dy, dx), axis=(0, 1))
			sf = np.roll(filled, (dy, dx), axis=(0, 1))
			acc += sr * sf[..., None]
			cnt += sf
		grow = (~filled) & (cnt > 0)
		rgb[grow] = acc[grow] / cnt[grow][:, None]
		filled = filled | grow
	return rgb, filled


def vertex_normals(verts, faces):
	"""Area-weighted vertex normals (unit; zero where a vertex has no face)."""
	verts = np.asarray(verts, dtype=np.float64)
	faces = np.asarray(faces, dtype=np.int64)
	fn = np.cross(verts[faces[:, 1]] - verts[faces[:, 0]], verts[faces[:, 2]] - verts[faces[:, 0]])
	out = np.zeros_like(verts)
	for i in range(3):
		np.add.at(out, faces[:, i], fn)
	n = np.linalg.norm(out, axis=1, keepdims=True)
	return out / np.maximum(n, 1e-12)


def texel_colors(pos, nrm, src_verts, src_colors, src_normals=None, k=4):
	"""Colour per surface point from the k nearest source vertices, inverse
	distance weighted. With normals, only source vertices on the same side of
	the surface count: on a thin wall (a mug, a bottle) the nearest vertices are
	often the other face's, and the inside colour speckled the outside. A point
	with no same-side neighbour keeps the plain lookup."""
	from scipy.spatial import cKDTree

	src_verts = np.asarray(src_verts, dtype=np.float64)
	src_colors = np.clip(np.asarray(src_colors, dtype=np.float64)[:, :3], 0.0, 1.0)
	use_normals = src_normals is not None and nrm is not None
	kk = min(k * 4 if use_normals else k, len(src_verts))
	dist, idx = cKDTree(src_verts).query(pos, k=kk)
	if kk == 1:
		dist, idx = dist[:, None], idx[:, None]
	wts = 1.0 / np.maximum(dist, 1e-6)
	if use_normals:
		same = (np.asarray(src_normals, dtype=np.float64)[idx] * np.asarray(nrm, dtype=np.float64)[:, None, :]).sum(axis=2) > 0.2
		# Keep the k nearest same-side neighbours (query order is by distance).
		rank = np.cumsum(same, axis=1)
		keep = same & (rank <= k)
		none = ~keep.any(axis=1)
		plain = np.zeros_like(keep)
		plain[:, : min(k, kk)] = True
		keep[none] = plain[none]
		wts = wts * keep
	wts /= wts.sum(axis=1, keepdims=True)
	return (src_colors[idx] * wts[:, :, None]).sum(axis=1)


def bake_vertex_colors(verts, faces, src_verts, src_colors, texture_size=2048, k=4, pad=8, src_faces=None):
	"""UV-unwrap (xatlas) and paint src vertex colours into a base-colour atlas.

	Colours are looked up per texel from the source (pre-decimation) mesh by
	inverse-distance over the k nearest vertices, so decimation does not blur
	the bake to the low-poly vertex count. Returns (verts, faces, uvs, rgb uint8)
	with xatlas' seam-split vertices.
	"""
	import xatlas

	verts = np.asarray(verts, dtype=np.float32)
	faces = np.asarray(faces, dtype=np.uint32)
	vmap, out_faces, uvs = xatlas.parametrize(verts, faces)
	out_verts = verts[vmap].astype(np.float64)
	out_faces = out_faces.astype(np.int64)
	uvs = uvs.astype(np.float64)
	size = int(texture_size)
	face_id, bary = _raster_uv(uvs, out_faces, size)
	filled = face_id >= 0
	ys, xs = np.nonzero(filled)
	tri = out_verts[out_faces[face_id[ys, xs]]]  # N,3,3
	pos = (tri * bary[ys, xs][:, :, None]).sum(axis=1)
	src_normals = nrm = None
	if src_faces is not None:
		src_normals = vertex_normals(src_verts, src_faces)
		fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
		nrm = fn / np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-12)
	col = texel_colors(pos, nrm, src_verts, src_colors, src_normals, k=k)
	rgb = np.zeros((size, size, 3), dtype=np.float64)
	rgb[ys, xs] = col
	rgb, _ = _dilate(rgb, filled, pad)
	return out_verts, out_faces, uvs, (np.clip(rgb, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


def textured_trimesh(verts, faces, uvs, rgb):
	"""trimesh with a glTF PBR material: base-colour atlas, metallic 0, roughness 1."""
	import trimesh
	from PIL import Image

	material = trimesh.visual.material.PBRMaterial(
		baseColorTexture=Image.fromarray(rgb, mode="RGB"),
		baseColorFactor=[255, 255, 255, 255],
		metallicFactor=0.0,
		roughnessFactor=1.0,
		doubleSided=True,
	)
	return trimesh.Trimesh(
		vertices=verts,
		faces=faces,
		visual=trimesh.visual.TextureVisuals(uv=uvs, material=material),
		process=False,
	)
