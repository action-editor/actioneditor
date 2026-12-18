/**
 * The face models a box uses: YuNet (MIT) finds faces, AuraFace v1 (Apache
 * 2.0) makes the identity vector, and CLIP ViT-B/32 (MIT) reads man or woman
 * for the voice check and photo or drawn for a still. The vision image bakes
 * them (scripts/bake-vision-weights.sh); a generation box fetches them here:
 * its heartbeat starts the fetch, and a face job (face-box.mjs) waits for it.
 * scripts/face-box.py has no other face models and fails without these files;
 * the Comfy mouth helper keeps its crop top-anchored until YuNet is on the box.
 * MediaPipe's multiclass selfie segmenter is fetched beside them for
 * scripts/subject-matte.py (people cutouts, D18).
 *
 * Only glintr100.onnx is taken from the AuraFace repository: its other files
 * are InsightFace's.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { fileDownloadUrls, saveAtomically, sweepStalePartials } from "./model-mirror.mjs";
import { optPath } from "./opt-path.mjs";

/** Same files, at the same revisions, as lib/source-vision/shared/models.ts and the weight bake. */
export const FACE_MODEL_FILES = Object.freeze([
	{
		id: "yunet",
		repo: "opencv/face_detection_yunet",
		revision: "3cc26e7f1014a5ee5d74a42acee58bafc9d0a310",
		hfPath: "face_detection_yunet_2023mar.onnx",
		absPath: "/opt/vision-index/yunet.onnx",
		bytes: 232_589,
		sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
	},
	{
		id: "auraface",
		repo: "fal/AuraFace-v1",
		revision: "af6d057c9b0ec4071d4c49c80e3539258798b609",
		hfPath: "glintr100.onnx",
		absPath: "/opt/vision-index/auraface.onnx",
		bytes: 260_694_151,
		sha256: "a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60",
	},
	{
		id: "clip-vision",
		repo: "Xenova/clip-vit-base-patch32",
		revision: "6b7c523703ae26e39be4b03774966f8571c7f523",
		hfPath: "onnx/vision_model_quantized.onnx",
		absPath: "/opt/vision-index/clip-vit-b32-vision-q8.onnx",
		bytes: 89_117_001,
		sha256: "583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299",
	},
	{
		// MediaPipe's multiclass selfie segmenter (Apache-2.0, Google's own data):
		// scripts/subject-matte.py cuts people out of a still with it, in place of
		// U²-Net (D18, 2026-12-03: DUTS has no commercial licence).
		id: "person-segmenter",
		url: "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite",
		absPath: "/opt/vision-index/selfie_multiclass_256x256.tflite",
		bytes: 16_371_837,
		sha256: "c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0",
	},
]);

function whole(file, exists = existsSync, size = (p) => statSync(p).size) {
	try {
		return exists(optPath(file.absPath)) && size(optPath(file.absPath)) === file.bytes;
	} catch {
		return false;
	}
}

/** Every file is on the box at its full size. */
export function faceModelsOnDisk(exists = existsSync, size = (p) => statSync(p).size) {
	return FACE_MODEL_FILES.every((f) => whole(f, exists, size));
}

function sha256Of(path) {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		createReadStream(path)
			.on("data", (d) => hash.update(d))
			.on("error", reject)
			.on("end", () => resolve(hash.digest("hex")));
	});
}

async function fetchOne(file, deps) {
	const dest = optPath(file.absPath);
	await deps.mkdir(dirname(dest), { recursive: true });
	await sweepStalePartials(dest).catch(() => {});
	let last = "no address";
	for (const url of fileDownloadUrls(file)) {
		try {
			const res = await deps.fetch(url, { redirect: "follow" });
			if (!res.ok || !res.body) {
				last = `${res.status} from ${new URL(url).host}`;
				continue;
			}
			// A name of its own until the checksum passes: the scripts take a file at its real path as good.
			const staged = `${dest}.unchecked`;
			await saveAtomically(Readable.fromWeb(res.body), staged, file.bytes);
			const sum = await deps.sha256(staged);
			if (sum !== file.sha256) {
				await deps.rm(staged, { force: true });
				last = `checksum mismatch from ${new URL(url).host}`;
				continue;
			}
			await deps.rename(staged, dest);
			return;
		} catch (e) {
			last = e?.message ?? String(e);
		}
	}
	throw new Error(`${file.id}: ${last}`);
}

let running = null;
let failedAt = 0;
/** After a failed fetch, the next try waits this long, so a box with no route out does not retry on every face. */
const RETRY_MS = 10 * 60_000;

/**
 * Start fetching whatever is missing, one fetch at a time. Resolves true when
 * every file is on disk. A face job waits for it; the heartbeat and the
 * picture compare only start it: `void ensureFaceModels()`.
 */
export function ensureFaceModels(deps = {}) {
	const now = deps.now ?? Date.now;
	if (faceModelsOnDisk(deps.exists, deps.size)) return Promise.resolve(true);
	if (running) return running;
	if (failedAt && now() - failedAt < RETRY_MS) return Promise.resolve(false);
	const d = { fetch: deps.fetch ?? globalThis.fetch, sha256: deps.sha256 ?? sha256Of, mkdir: deps.mkdir ?? mkdir, rm: deps.rm, rename: deps.rename };
	running = (async () => {
		try {
			if (!d.rm || !d.rename) {
				const fs = await import("node:fs/promises");
				d.rm ??= fs.rm;
				d.rename ??= fs.rename;
			}
			for (const file of FACE_MODEL_FILES) {
				if (whole(file, deps.exists, deps.size)) continue;
				await fetchOne(file, d);
				console.log(`[face-models] ${file.id} ready`);
			}
			failedAt = 0;
			return true;
		} catch (e) {
			failedAt = now();
			console.warn(`[face-models] not fetched; face work that needs a missing file fails until the fetch is tried again in ${RETRY_MS / 60_000} min:`, e?.message ?? e);
			return false;
		} finally {
			running = null;
		}
	})();
	return running;
}
