"""Locked object bake: import a GLB, apply named ops, export GLB. No prefs."""

from __future__ import annotations

import argparse
import json
import math
import sys


def _argv_after_sep() -> list[str]:
	if "--" in sys.argv:
		return sys.argv[sys.argv.index("--") + 1 :]
	return sys.argv[1:]


def _parse_args(argv: list[str]) -> tuple[str, list[str], str]:
	p = argparse.ArgumentParser()
	p.add_argument("--spec", required=True)
	p.add_argument("--out", required=True)
	ns = p.parse_args(argv)
	with open(ns.spec, encoding="utf-8") as f:
		spec = json.load(f)
	source = str(spec.get("source") or "")
	ops = [str(o) for o in (spec.get("ops") or []) if isinstance(o, str)]
	return source, ops, ns.out


def _meshes():
	import bpy

	return [o for o in bpy.context.scene.objects if o.type == "MESH"]


def _scene_bounds(meshes):
	mn = [math.inf, math.inf, math.inf]
	mx = [-math.inf, -math.inf, -math.inf]
	for obj in meshes:
		for corner in obj.bound_box:
			w = obj.matrix_world @ __import__("mathutils").Vector(corner)
			for i in range(3):
				mn[i] = min(mn[i], w[i])
				mx[i] = max(mx[i], w[i])
	return mn, mx


def _apply_ops(ops: list[str]) -> None:
	import bpy

	meshes = _meshes()
	if not meshes:
		raise SystemExit("import produced no mesh")

	if "flipY" in ops:
		for obj in meshes:
			obj.rotation_euler[0] += math.pi
		bpy.context.view_layer.update()
		meshes = _meshes()

	if "recenter" in ops:
		mn, mx = _scene_bounds(meshes)
		cx = (mn[0] + mx[0]) / 2
		cy = (mn[1] + mx[1]) / 2
		cz = (mn[2] + mx[2]) / 2
		for obj in meshes:
			obj.location.x -= cx
			obj.location.y -= cy
			obj.location.z -= cz
		bpy.context.view_layer.update()
		meshes = _meshes()

	if "unitScale" in ops:
		mn, mx = _scene_bounds(meshes)
		span = max(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2], 1e-6)
		s = 1.0 / span
		for obj in meshes:
			obj.scale *= s
		bpy.context.view_layer.update()

	if "decimate" in ops:
		for obj in _meshes():
			mod = obj.modifiers.new(name="Decimate", type="DECIMATE")
			mod.ratio = 0.5
			bpy.context.view_layer.objects.active = obj
			bpy.ops.object.modifier_apply(modifier=mod.name)


def _bake(source: str, ops: list[str], out_path: str) -> None:
	import bpy

	bpy.ops.wm.read_factory_settings(use_empty=True)
	bpy.ops.import_scene.gltf(filepath=source)
	_apply_ops(ops)
	bpy.ops.export_scene.gltf(
		filepath=out_path,
		export_format="GLB",
		export_yup=True,
		export_extras=False,
	)


def main() -> None:
	source, ops, out = _parse_args(_argv_after_sep())
	if not source:
		raise SystemExit("source GLB missing")
	_bake(source, ops, out)


if __name__ == "__main__":
	main()
