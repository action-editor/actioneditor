/**
 * Blender sidecar for library-object import / named mesh ops. Not a Comfy graph.
 * If the pack skipped object-bake.py (old allowlist), write the locked script
 * into the job tmpdir so this box can still bake.
 */
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BLENDER_TIMEOUT_MS, runBlenderPython } from "./blender-spawn.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const PACKED_SCRIPT = existsSync("/app/scripts/object-bake.py")
	? "/app/scripts/object-bake.py"
	: existsSync(join(HERE, "..", "scripts", "object-bake.py"))
		? join(HERE, "..", "scripts", "object-bake.py")
		: existsSync(join(process.cwd(), "scripts", "object-bake.py"))
			? join(process.cwd(), "scripts", "object-bake.py")
			: null;

/** Fallback when the previous runtime-pack.mjs skipped this .py then stamped the rev. */
const EMBEDDED_OBJECT_BAKE_PY = `from __future__ import annotations
import argparse, json, math, sys
def _argv_after_sep():
	return sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else sys.argv[1:]
def _parse_args(argv):
	p = argparse.ArgumentParser()
	p.add_argument("--spec", required=True)
	p.add_argument("--out", required=True)
	ns = p.parse_args(argv)
	with open(ns.spec, encoding="utf-8") as f:
		spec = json.load(f)
	return str(spec.get("source") or ""), [str(o) for o in (spec.get("ops") or []) if isinstance(o, str)], ns.out
def _meshes():
	import bpy
	return [o for o in bpy.context.scene.objects if o.type == "MESH"]
def _scene_bounds(meshes):
	mn, mx = [math.inf]*3, [-math.inf]*3
	from mathutils import Vector
	for obj in meshes:
		for corner in obj.bound_box:
			w = obj.matrix_world @ Vector(corner)
			for i in range(3):
				mn[i] = min(mn[i], w[i]); mx[i] = max(mx[i], w[i])
	return mn, mx
def _apply_ops(ops):
	import bpy
	meshes = _meshes()
	if not meshes:
		raise SystemExit("import produced no mesh")
	if "flipY" in ops:
		for obj in meshes:
			obj.rotation_euler[0] += math.pi
		bpy.context.view_layer.update(); meshes = _meshes()
	if "recenter" in ops:
		mn, mx = _scene_bounds(meshes)
		cx, cy, cz = (mn[0]+mx[0])/2, (mn[1]+mx[1])/2, (mn[2]+mx[2])/2
		for obj in meshes:
			obj.location.x -= cx; obj.location.y -= cy; obj.location.z -= cz
		bpy.context.view_layer.update(); meshes = _meshes()
	if "unitScale" in ops:
		mn, mx = _scene_bounds(meshes)
		span = max(mx[0]-mn[0], mx[1]-mn[1], mx[2]-mn[2], 1e-6)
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
def _bake(source, ops, out_path):
	import bpy
	bpy.ops.wm.read_factory_settings(use_empty=True)
	bpy.ops.import_scene.gltf(filepath=source)
	_apply_ops(ops)
	bpy.ops.export_scene.gltf(filepath=out_path, export_format="GLB", export_yup=True, export_extras=False)
def main():
	source, ops, out = _parse_args(_argv_after_sep())
	if not source:
		raise SystemExit("source GLB missing")
	_bake(source, ops, out)
if __name__ == "__main__":
	main()
`;

export const OBJECT_IMPORT_MAX_BYTES = 40 * 1024 * 1024;

export function isPrivateImportHost(hostname) {
	const h = String(hostname || "").toLowerCase();
	if (
		h === "localhost" ||
		h.endsWith(".localhost") ||
		h.endsWith(".local") ||
		h === "127.0.0.1" ||
		h === "::1" ||
		h === "0.0.0.0"
	) {
		return true;
	}
	if (h === "metadata.google.internal" || h.endsWith(".internal")) return true;
	if (/^169\.254\./.test(h)) return true;
	if (/^10\./.test(h)) return true;
	if (/^192\.168\./.test(h)) return true;
	if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
	return false;
}

export function isSafeImportUrl(raw) {
	let u;
	try {
		u = new URL(String(raw ?? ""));
	} catch {
		return false;
	}
	if (u.protocol !== "https:") return false;
	if (isPrivateImportHost(u.hostname)) return false;
	return true;
}

export function resolveObjectBakeScript(workDir) {
	if (PACKED_SCRIPT && existsSync(PACKED_SCRIPT)) return PACKED_SCRIPT;
	const dest = join(workDir, "object-bake.py");
	writeFileSync(dest, EMBEDDED_OBJECT_BAKE_PY, "utf8");
	return dest;
}

async function downloadHttps(url, dest, maxBytes) {
	if (!isSafeImportUrl(url)) {
		throw new Error("import URL must be https and not a private host");
	}
	const res = await fetch(url, {
		headers: { "User-Agent": "OpenReelObjectBake/1" },
		signal: AbortSignal.timeout(60_000),
	});
	if (!res.ok) throw new Error(`import fetch failed (${res.status})`);
	const len = Number(res.headers.get("content-length") || 0);
	if (len > maxBytes) throw new Error("import too large");
	const buf = Buffer.from(await res.arrayBuffer());
	if (buf.length > maxBytes) throw new Error("import too large");
	writeFileSync(dest, buf);
}

export async function bakeObjectGlb(args) {
	const sourceUrl = String(args?.sourceUrl ?? args?.glbUrl ?? "").trim();
	if (!sourceUrl) throw new Error("sourceUrl is required");
	const ops = Array.isArray(args?.ops)
		? args.ops.filter((o) => typeof o === "string")
		: ["recenter", "unitScale"];
	const maxBytes = Number(args?.maxBytes) || OBJECT_IMPORT_MAX_BYTES;
	const dir = mkdtempSync(join(tmpdir(), "object-bake-"));
	try {
		const inPath = join(dir, "in.glb");
		const specPath = join(dir, "spec.json");
		const outPath = join(dir, "out.glb");
		await downloadHttps(sourceUrl, inPath, maxBytes);
		writeFileSync(
			specPath,
			JSON.stringify({ source: inPath, ops }),
			"utf8",
		);
		const scriptPath = resolveObjectBakeScript(dir);
		await runBlenderPython({
			scriptPath,
			scriptArgs: ["--spec", specPath, "--out", outPath],
			timeoutMs: DEFAULT_BLENDER_TIMEOUT_MS,
			workDir: dir,
		});
		if (!existsSync(outPath)) throw new Error("Blender produced no GLB");
		return readFileSync(outPath);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
