/**
 * Face cosine + RGB histogram body score. CPU ONNX. The face vector comes
 * from AuraFace v1, the only recognition model a box uses: the vision image
 * bakes it, and a generation box fetches it (./face-models.mjs) from its
 * heartbeat or its first compare. The index finds faces with YuNet first;
 * the compare here embeds each picture as it is given. Until AuraFace is on
 * the box there is no face score: no-face / skip rather than a false keep.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { ensureFaceModels } from "./face-models.mjs";
import { join } from "node:path";
import { optPath } from "./opt-path.mjs";

/** YuNet (MIT) and AuraFace (Apache 2.0), baked by scripts/bake-vision-weights.sh. */
export const YUNET_PATH = "/opt/vision-index/yunet.onnx";
export const AURAFACE_PATH = "/opt/vision-index/auraface.onnx";
/** The two face files on this machine (opt-path.mjs). */
export const yunetPath = () => optPath(YUNET_PATH);
export const aurafacePath = () => optPath(AURAFACE_PATH);
/** The names saved with a face vector (lib/source-vision/shared/models.ts). */
export const FACE_MODEL = "auraface_v1";

export const DEFAULT_MIN_FACE = 0.4;
export const DEFAULT_MIN_BODY = 0.25;

/** YuNet and AuraFace are both on the box. */
export function auraFaceReady(exists = existsSync) {
	return exists(yunetPath()) && exists(aurafacePath());
}

/**
 * The face models this box indexes with: YuNet and AuraFace, or null when it
 * does not have both. The index never uses the MuseTalk bundle's pack.
 */
export function faceStack(exists = existsSync) {
	return auraFaceReady(exists) ? FACE_MODEL : null;
}

/** The box can score two faces against each other: AuraFace is on it. The MuseTalk bundle's pack is never used. */
export function faceCompareReady(exists = existsSync) {
	return exists(aurafacePath());
}

export function cosine(a, b) {
	if (!a?.length || !b?.length || a.length !== b.length) return 0;
	let na = 0;
	let nb = 0;
	let dot = 0;
	for (let i = 0; i < a.length; i++) {
		na += a[i] * a[i];
		nb += b[i] * b[i];
		dot += a[i] * b[i];
	}
	const d = Math.sqrt(na) * Math.sqrt(nb);
	return d < 1e-12 ? 0 : dot / d;
}

export function rgbHistogram(pixels) {
	const bins = 32;
	const hist = new Array(bins * 3).fill(0);
	const n = Math.floor(pixels.length / 3);
	if (n === 0) return hist;
	for (let i = 0; i < n; i++) {
		for (let c = 0; c < 3; c++) {
			const b = Math.min(31, Math.floor((pixels[i * 3 + c] / 256) * 32));
			hist[c * 32 + b] += 1;
		}
	}
	return hist.map((x) => x / n);
}

function runFfmpeg(args) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", ...args], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let err = "";
		child.stderr?.on("data", (d) => {
			err += String(d);
		});
		child.on("exit", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg ${code}: ${err.slice(-200)}`));
		});
		child.on("error", reject);
	});
}

async function jpegToRgb(jpegBytes, w, h) {
	const dir = await mkdtemp(join(tmpdir(), "sim-"));
	const inp = join(dir, "in.jpg");
	const raw = join(dir, "in.rgb");
	try {
		await writeFile(inp, jpegBytes);
		await runFfmpeg([
			"-i",
			inp,
			"-vf",
			`scale=${w}:${h}:force_original_aspect_ratio=disable`,
			"-pix_fmt",
			"rgb24",
			raw,
		]);
		return new Uint8Array(await readFile(raw));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

let recSession = null;

async function faceEmbed(jpegBytes) {
	// A generation box fetches the open models on its first face work; not waited for.
	void ensureFaceModels();
	if (!faceCompareReady()) return null;
	const ort = await import("onnxruntime-node");
	if (!recSession) {
		recSession = await ort.InferenceSession.create(aurafacePath(), {
			executionProviders: ["cpu"],
		});
	}
	const rgb = await jpegToRgb(jpegBytes, 112, 112);
	const n = 112 * 112;
	const tensor = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) {
		tensor[i] = (rgb[i * 3] - 127.5) / 127.5;
		tensor[n + i] = (rgb[i * 3 + 1] - 127.5) / 127.5;
		tensor[2 * n + i] = (rgb[i * 3 + 2] - 127.5) / 127.5;
	}
	const inputName = recSession.inputNames[0];
	const out = await recSession.run({
		[inputName]: new ort.Tensor("float32", tensor, [1, 3, 112, 112]),
	});
	const first = out[recSession.outputNames[0]];
	return Array.from(first.data ?? first);
}

export async function embedFace(jpegBytes) {
	try {
		return await faceEmbed(jpegBytes);
	} catch {
		return null;
	}
}

export async function scoreImagePair(candidateJpeg, referenceJpeg) {
	const candRgb = await jpegToRgb(candidateJpeg, 64, 64);
	const refRgb = await jpegToRgb(referenceJpeg, 64, 64);
	const body = cosine(rgbHistogram(candRgb), rgbHistogram(refRgb));
	let face = null;
	try {
		const a = await faceEmbed(candidateJpeg);
		const b = await faceEmbed(referenceJpeg);
		if (a && b) face = cosine(a, b);
	} catch {
		face = null;
	}
	return { face, body };
}

export function decideSimilarity(opts) {
	const minFace = opts.minFace ?? DEFAULT_MIN_FACE;
	const minBody = opts.minBody ?? DEFAULT_MIN_BODY;
	const requireFace = opts.requireFace !== false;
	if (opts.face == null) {
		if (requireFace) {
			return { keep: false, reason: "no-face", face: null, body: opts.body ?? null };
		}
		if (opts.body != null && opts.body < minBody) {
			return { keep: false, reason: "similarity", face: null, body: opts.body };
		}
		return { keep: true, reason: "ok", face: null, body: opts.body ?? null };
	}
	if (opts.face < minFace) {
		return { keep: false, reason: "similarity", face: opts.face, body: opts.body ?? null };
	}
	if (opts.body != null && opts.body < minBody) {
		return { keep: false, reason: "similarity", face: opts.face, body: opts.body };
	}
	return { keep: true, reason: "ok", face: opts.face, body: opts.body ?? null };
}
