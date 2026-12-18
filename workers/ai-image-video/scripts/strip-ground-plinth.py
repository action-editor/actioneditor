#!/usr/bin/env python3
"""Drop a generated mesh's fused circular base so feet aren't welded to a disk.

Photo-to-3D often emits a dense plinth under the character. That geometry is
the same connected component as the body, so split() cannot peel it off. When
distance-weight skinning later binds those verts to hips/feet, the disk shears
through the mesh. Cut it before paint and before Mixamo rig.
"""
from __future__ import annotations

import argparse
import os
from collections import deque

import numpy as np
import trimesh


def strip_ground_plinth(mesh: trimesh.Trimesh) -> tuple[trimesh.Trimesh, dict]:
	obj = mesh
	if isinstance(obj, trimesh.Scene):
		obj = obj.dump(concatenate=True)
	if not isinstance(obj, trimesh.Trimesh):
		return mesh, {"stripped": False, "reason": "not a triangle mesh"}
	v = np.asarray(obj.vertices, dtype=np.float64)
	f = np.asarray(obj.faces, dtype=np.int64)
	stats = {
		"stripped": False,
		"verts_in": int(len(v)),
		"faces_in": int(len(f)),
	}
	if len(f) < 100 or len(v) < 100:
		stats["reason"] = "too small"
		return obj, stats
	ymin = float(v[:, 1].min())
	ymax = float(v[:, 1].max())
	span = ymax - ymin
	if span < 1e-5:
		stats["reason"] = "flat"
		return obj, stats
	fc = v[f].mean(axis=1)
	r = np.linalg.norm(fc[:, [0, 2]], axis=1)
	tri = v[f]
	n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
	nn = np.linalg.norm(n, axis=1) + 1e-12
	ny = np.abs(n[:, 1] / nn)
	r_p90 = float(np.percentile(r, 90)) or 1.0
	# Some generators weld a dense, nearly planar disk under the feet.
	# Cut that slab only — do not flood up the legs.
	y_slab = ymin + 0.10 * span
	seeds = np.where((fc[:, 1] < y_slab) & (ny > 0.75) & (r > 0.28 * r_p90))[0]
	stats["seeds"] = int(len(seeds))
	if len(seeds) < 20:
		stats["reason"] = "no outer plinth"
		return obj, stats
	tm = trimesh.Trimesh(v, f, process=False)
	graph = [[] for _ in range(len(f))]
	for a, b in tm.face_adjacency:
		graph[int(a)].append(int(b))
		graph[int(b)].append(int(a))
	seen = np.zeros(len(f), dtype=bool)
	q = deque(int(i) for i in seeds)
	for i in seeds:
		seen[int(i)] = True
	while q:
		i = q.popleft()
		for j in graph[i]:
			if seen[j]:
				continue
			if fc[j, 1] > y_slab:
				continue
			seen[j] = True
			q.append(j)
	frac = float(seen.mean())
	stats["drop_frac"] = round(frac, 4)
	# This cat's disk is ~half the faces; refuse only if we would delete the body.
	if frac < 0.05 or frac > 0.80:
		stats["reason"] = f"drop_frac {frac:.3f} out of range"
		return obj, stats
	tm.update_faces(~seen)
	tm.remove_unreferenced_vertices()
	parts = tm.split(only_watertight=False)
	if parts:
		tm = max(parts, key=lambda p: len(p.faces))
	stats.update(
		{
			"stripped": True,
			"verts_out": int(len(tm.vertices)),
			"faces_out": int(len(tm.faces)),
			"dropped_faces": int(seen.sum()),
		}
	)
	return tm, stats


def main() -> int:
	p = argparse.ArgumentParser()
	p.add_argument("--input", required=True)
	p.add_argument("--output", required=True)
	args = p.parse_args()
	mesh = trimesh.load(args.input, force="mesh")
	out, stats = strip_ground_plinth(mesh)
	os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
	out.export(args.output)
	print(stats, flush=True)
	return 0 if stats.get("stripped") else 2


if __name__ == "__main__":
	raise SystemExit(main())
