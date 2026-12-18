/**
 * After TRELLIS character bake: split fused calves, biped rig,
 * mouth bake, optional idle clip. Sidecars live outside Comfy's Torch 2.6.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyBipedAutorig, ensureCharacterActions, holdFrontOverhang, measureBodyProfile, writeBodyProfile } from "./biped-autorig.mjs";
import { decodePng8, dilateGlbAtlases, flattenPlainGarments, resolveFaceCrop } from "./atlas-dilate.mjs";
import { fillCharacterHoles, splitCharacterLegs, sealCharacterParts, shrinkCharacterExtras } from "./split-character-legs.mjs";
import {
	bakeVisemeMorphs,
	carveMouthCavity,
	compactGlb,
	ensureIdleClip,
	guessFaceGroups,
	guessSnoutGroups,
	inspectGlb,
	parseGlb,
	placeFeetOnGround,
} from "./viseme-morphs.mjs";
import { applyQuadrupedRig, classifyBody } from "./quadruped-rig.mjs";

// Unset in the desktop app's CommonJS bundle (stage 7 host): ROOT is "" there.
const ROOT = import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "";

function readPositions(bytes) {
	const { json, bin } = parseGlb(bytes);
	const prim = json.meshes?.[0]?.primitives?.[0];
	if (prim?.attributes?.POSITION == null) return new Float32Array();
	const acc = json.accessors[prim.attributes.POSITION];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const out = new Float32Array(acc.count * 3);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset, out.length * 4);
	for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
	return out;
}

function runPy(script, args, timeoutMs = 120_000) {
	return new Promise((resolve) => {
		const child = spawn("python3", [script, ...args], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		const t = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			resolve({ ok: false, stderr: stderr || "timeout" });
		}, timeoutMs);
		child.on("exit", (code) => {
			clearTimeout(t);
			resolve({ ok: code === 0, stderr });
		});
		child.on("error", (e) => {
			clearTimeout(t);
			resolve({ ok: false, stderr: e.message });
		});
	});
}

export async function stripGroundPlinth(bytes) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-plinth-"));
	const src = join(dir, "in.glb");
	const dst = join(dir, "out.glb");
	try {
		await writeFile(src, bytes);
		const r = await runPy(join(ROOT, "scripts", "strip-ground-plinth.py"), [
			"--input",
			src,
			"--output",
			dst,
		], 60_000);
		if (!r.ok) return bytes;
		try {
			return new Uint8Array(await readFile(dst));
		} catch {
			return bytes;
		}
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function detectMouth(photoBytes, meshBytes) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-mouth-"));
	const img = join(dir, "face.png");
	const mesh = join(dir, "mesh.glb");
	const out = join(dir, "lips.json");
	try {
		await writeFile(img, photoBytes);
		await writeFile(mesh, meshBytes);
		const r = await runPy(join(ROOT, "scripts", "detect-mouth.py"), [
			"--image",
			img,
			"--mesh",
			mesh,
			"--out",
			out,
		]);
		if (!r.ok) return { missFace: true, lipIndices: [] };
		try {
			return JSON.parse(await readFile(out, "utf8"));
		} catch {
			return { missFace: true, lipIndices: [] };
		}
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Face box in the still (0..1), so the UV island can blit a portrait crop. */
export async function detectFaceCrop(photoBytes) {
	if (!photoBytes?.length) return null;
	const dir = await mkdtemp(join(tmpdir(), "openreel-face-crop-"));
	const img = join(dir, "face.png");
	const out = join(dir, "bbox.json");
	try {
		await writeFile(img, photoBytes);
		const r = await runPy(join(ROOT, "scripts", "detect-mouth.py"), [
			"--image",
			img,
			"--bbox-out",
			out,
		]);
		if (!r.ok) return null;
		try {
			const crop = JSON.parse(await readFile(out, "utf8"));
			if (!(crop.u1 > crop.u0 && crop.v1 > crop.v0)) return null;
			return crop;
		} catch {
			return null;
		}
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Generated GLB → Mixamo rig (best-effort) → facial morphs on the rest pose.
 */
async function decodeStillRgba(photoBytes) {
	if (!photoBytes?.length) return null;
	const b = photoBytes instanceof Uint8Array ? photoBytes : new Uint8Array(photoBytes);
	if (b[0] === 0x89 && b[1] === 0x50) {
		try {
			return decodePng8(b);
		} catch {
			return null;
		}
	}
	const dir = await mkdtemp(join(tmpdir(), "openreel-still-"));
	try {
		const src = join(dir, "in.bin");
		const dst = join(dir, "in.png");
		await writeFile(src, b);
		const ok = await new Promise((resolve) => {
			const child = spawn("ffmpeg", ["-y", "-i", src, dst], { stdio: "ignore" });
			const t = setTimeout(() => {
				try {
					child.kill();
				} catch {
					// gone
				}
				resolve(false);
			}, 30_000);
			child.on("exit", (code) => {
				clearTimeout(t);
				resolve(code === 0);
			});
			child.on("error", () => {
				clearTimeout(t);
				resolve(false);
			});
		});
		if (!ok) return null;
		return decodePng8(new Uint8Array(await readFile(dst)));
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function postprocessMeshGlb(glbBytes, opts = {}) {
	const stripped = await stripGroundPlinth(glbBytes);
	const holes = fillCharacterHoles(stripped);
	const split = splitCharacterLegs(holes.bytes);
	// Object watertight fills large holes then re-unwraps. Avatars use the
	// same fill with the mouth punched back open; each leg is then its own
	// closed volume, still one skinned prim.
	const parts = sealCharacterParts(split.bytes);
	const photo = opts.photoBytes ? await decodeStillRgba(opts.photoBytes) : null;
	if (photo) {
		const crop =
			opts.faceCrop ??
			(opts.photoBytes ? await detectFaceCrop(opts.photoBytes) : null) ??
			resolveFaceCrop(photo);
		if (crop) photo.faceCrop = crop;
		if (opts.bodyCrop) photo.bodyCrop = opts.bodyCrop;
	}
	const shrunk = shrinkCharacterExtras(parts.bytes, { faceCrop: photo?.faceCrop });
	const profile = measureBodyProfile(readPositions(shrunk.bytes));
	const family = classifyBody(readPositions(shrunk.bytes));
	const sealed = dilateGlbAtlases(shrunk.bytes, {
		photo: photo ?? undefined,
		leftPhoto: opts.leftPhoto ?? undefined,
		rightPhoto: opts.rightPhoto ?? undefined,
		backPhoto: opts.backPhoto ?? undefined,
		radius: photo ? 22 : 16,
		packIslands: opts.packIslands === true,
	});
	let bytes = sealed.bytes;
	if (family === "quadruped") {
		bytes = applyQuadrupedRig(bytes, profile);
	} else {
		bytes = applyBipedAutorig(bytes, { replace: true, profile });
		bytes = holdFrontOverhang(bytes, profile);
	}
	if (inspectGlb(bytes).rigged || family === "quadruped") {
		bytes = ensureCharacterActions(bytes, {
			profile,
			generatedWalk: family !== "quadruped",
			customSitLie: profile.high === true && family !== "quadruped",
		});
		bytes = ensureIdleClip(bytes);
		bytes = placeFeetOnGround(bytes);
	}
	bytes = writeBodyProfile(bytes, profile);
	let detect = opts.detect ?? null;
	if (!detect && opts.photoBytes && family !== "quadruped") {
		detect = await detectMouth(opts.photoBytes, bytes);
	}
	if (family === "quadruped") {
		detect = guessSnoutGroups(bytes);
	} else if (!detect || detect.missFace || !detect.lipIndices?.length) {
		detect = guessFaceGroups(bytes);
	}
	if (detect && !detect.missFace) {
		detect = { ...detect, morphScale: 1 };
		bytes = carveMouthCavity(bytes, detect);
		const baked = bakeVisemeMorphs(bytes, detect);
		bytes = baked.bytes;
		if (!baked.visemeMorphs.length && family !== "quadruped") {
			detect = { ...guessFaceGroups(bytes), morphScale: 1 };
			if (!detect.missFace) {
				bytes = carveMouthCavity(bytes, detect);
				bytes = bakeVisemeMorphs(bytes, detect).bytes;
			}
		}
	}
	bytes = flattenPlainGarments(bytes);
	bytes = compactGlb(bytes);
	const inspect = inspectGlb(bytes);
	return {
		bytes,
		visemeMorphs: inspect.visemeMorphs,
		faceMorphs: inspect.faceMorphs,
		rigged: inspect.rigged,
		animations: inspect.animations,
		bones: inspect.mixamoBones,
		bodyProfile: profile,
	};
}
