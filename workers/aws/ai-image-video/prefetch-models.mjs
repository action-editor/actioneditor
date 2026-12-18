/**
 * The models the AWS image carries, fetched once while the AMI is built so a
 * buyer's instance downloads nothing.
 *
 * ComfyUI and its nodes first (install-comfy.sh, as a rented box runs it on
 * first boot), then the app's own model plan (workers/ai-image-video/src/stack-plan.mjs):
 * the bundles an ai-image-video box fetches for the panel's jobs, the face
 * models and the nudity check, and the translation models the app's browser
 * tab uses (workers/ai-image-video/src/translate-plan.mjs; the base image already has
 * them, so this only checks). Every file is checked against
 * third-party/restricted-models.json before anything downloads, and the
 * finished image is searched for files that must not ship. The AMI build
 * stops if either check fails.
 *
 * Run inside the panel image (workers/aws/ai-image-video/build-ami.sh does):
 *   node /opt/ec-panel/workers/aws/ai-image-video/prefetch-models.mjs
 *
 * With EC_MODEL_STORE set (the build mounts the host's /var/lib/ec-models
 * there), the big model folders are symlinks into that store, so the weights
 * stay on the instance's disk and out of the image: committing ~150 GB of
 * weights into an image layer takes hours and twice the space.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { restrictedReason } from "../../../scripts/licenses/restricted-models.mjs";
import { ensureFaceModels, FACE_MODEL_FILES } from "../../ai-image-video/src/face-models.mjs";
import { bundleEntries } from "../../ai-image-video/src/stack-plan.mjs";
import { prefetchTranslateModels } from "../../ai-image-video/src/translate-local.mjs";
import { translateModels } from "../../ai-image-video/src/translate-plan.mjs";

/**
 * The bundles the panel's jobs use, in the order an app box fetches them
 * (FIRST_BOOT_BACKGROUND_ORDER), plus the nudity check. Not here: the Qwen
 * 27B and Qwen3-VL LLMs and the vision index, which the panel does not run;
 * the fp16 Wan pair, which is measurement-only.
 */
export const AWS_BUNDLES = Object.freeze([
	"realesrgan",
	"ambient-beds",
	"qwen-image",
	"flux2-klein",
	"trellis",
	"wan-i2v-14b",
	"wan-t2v-14b",
	"wan-draft-lora",
	"wan-s2v-14b",
	// The caller's choices beside klein and the 14B (2026-12-07): about 38 GB more.
	"qwen-image-edit",
	"wan-ti2v-5b",
	"nsfw-384",
]);

/**
 * File names that must never be in the image, whatever put them there: the
 * models the app replaced for their licences.
 */
export const FORBIDDEN_FILES = Object.freeze([
	{ re: /79999_iter\.pth$/i, why: "BiSeNet face parsing (CelebAMask-HQ, non-commercial)" },
	{ re: /^\/opt\/pose(\/|$)/, why: "YOLOX HumanArt / RTMPose body7 (research-only training data)" },
	{ re: /(^|\/)u2net[^/]*\.onnx$/i, why: "U²-Net (trained on DUTS, no commercial licence)" },
	{ re: /nudenet/i, why: "NudeNet (AGPL-3.0)" },
	{ re: /dinov3/i, why: "DINOv3 (use restrictions)" },
	{ re: /buffalo_l|antelopev2|inswapper/i, why: "InsightFace models (non-commercial)" },
	{ re: /sd[_-]?xl[_-]?turbo|sd[_-]turbo/i, why: "SD-Turbo (non-commercial)" },
	{ re: /latentsync/i, why: "LatentSync (OpenRAIL++, use restrictions)" },
	{ re: /(^|\/)rife[0-9.]*\.(pth|pkl)$|ComfyUI-Frame-Interpolation/i, why: "RIFE (trained on Vimeo-90K, which has no licence; removed D20)" },
	{ re: /musetalk/i, why: "MuseTalk (trained on HDTF, not cleared for commercial use; Wan 2.2 S2V lip-syncs)" },
	{ re: /hunyuan/i, why: "Hunyuan (territory and use restrictions)" },
	{ re: /flux1-dev|flux\.1-dev|flux2-dev/i, why: "FLUX [dev] (non-commercial)" },
	{ re: /omnisvg/i, why: "OmniSVG (removed for its licence)" },
	{ re: /rmbg/i, why: "BRIA RMBG (CC-BY-NC)" },
	{ re: /nllb/i, why: "NLLB-200 (CC-BY-NC)" },
	{ re: /^\/opt\/argos-translate(\/|$)|\.argosmodel$/i, why: "Argos Translate packs (no licence of their own; the panel uses opus-mt and M2M100)" },
]);

/** The folders the image keeps models in. */
export const MODEL_ROOTS = Object.freeze([
	"/app/comfy/ComfyUI/models",
	"/app/comfy/vendor",
	"/opt",
	"/root/.cache/huggingface",
]);

/** The folders that move to the host store: ComfyUI's weights and the Hugging Face cache (Chatterbox). */
export const STORE_FOLDERS = Object.freeze([
	{ path: "/app/comfy/ComfyUI/models", name: "comfy-models" },
	{ path: "/root/.cache/huggingface", name: "hf-cache" },
]);

/**
 * Make `path` a symlink to `<store>/<name>`, keeping whatever is in it already.
 * Run before the downloads, so they land on the host. No store: nothing changes.
 */
export function linkToStore(path, name, store = process.env.EC_MODEL_STORE, fs = { cpSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync }) {
	if (!store) return false;
	const target = join(store, name);
	fs.mkdirSync(target, { recursive: true });
	let stat = null;
	try {
		stat = fs.lstatSync(path);
	} catch {}
	if (stat?.isSymbolicLink()) return true;
	if (stat) {
		// A copy, not a rename: the store is another mount. Only ComfyUI's empty layout is here yet.
		fs.cpSync(path, target, { recursive: true, force: false, errorOnExist: false });
		fs.rmSync(path, { recursive: true, force: true });
	}
	fs.mkdirSync(dirname(path), { recursive: true });
	fs.symlinkSync(target, path);
	return true;
}

/** A plan entry as the Hugging Face-style path the restricted list matches. */
function planPaths(entry) {
	const out = [];
	if (entry.repo) out.push(`${entry.repo}/${entry.hfPath || entry.file || ""}`);
	if (entry.url) {
		try {
			const u = new URL(entry.url);
			out.push(`${u.hostname}${u.pathname}`.replace(/^huggingface\.co\//, ""));
		} catch {
			out.push(String(entry.url));
		}
	}
	return out;
}

/**
 * Every file the plan would fetch for these bundles, with any licence problem.
 * @param {string[]} [bundles]
 * @param {(bundleId: string) => Array<Record<string, any>>} [entriesFor]
 */
export function planCheck(bundles = AWS_BUNDLES, entriesFor = bundleEntries) {
	const rows = [];
	const seen = new Set();
	for (const bundle of bundles) {
		const entries = entriesFor(bundle);
		if (!entries.length) rows.push({ bundle, id: null, problem: `bundle ${bundle} is not in the plan` });
		for (const entry of entries) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			const reason = planPaths(entry).map(restrictedReason).find(Boolean) || null;
			rows.push({ bundle, id: entry.id, repo: entry.repo || null, file: entry.hfPath || entry.file || entry.url || null, problem: reason });
		}
	}
	// The translation models: Helsinki opus-mt (CC-BY-4.0) and M2M100 418M (MIT), Xenova's ONNX.
	for (const model of translateModels()) {
		rows.push({ bundle: "translate", id: model, repo: model, file: "onnx (q8)", problem: restrictedReason(`${model}/onnx`) || null });
	}
	for (const file of FACE_MODEL_FILES) {
		const reason = restrictedReason(`${file.repo || ""}/${file.hfPath || ""}`) || null;
		rows.push({ bundle: "face", id: file.id, repo: file.repo || null, file: file.hfPath || file.url || null, problem: reason });
	}
	return rows;
}

/** Paths under the roots that match FORBIDDEN_FILES. */
export function forbiddenOnDisk(roots = MODEL_ROOTS, fs = { existsSync, readdirSync, statSync }) {
	const found = [];
	const visit = (path, depth) => {
		const hit = FORBIDDEN_FILES.find((f) => f.re.test(path));
		if (hit) {
			found.push({ path, why: hit.why });
			return;
		}
		if (depth > 12) return;
		let stat;
		try {
			stat = fs.statSync(path);
		} catch {
			return;
		}
		if (!stat.isDirectory()) return;
		// Nothing in /opt/ec-panel, /proc-like trees or Python's own sources is a model.
		if (/^\/opt\/ec-panel(\/|$)|\/site-packages\/|\/dist-packages\/|\/node_modules\//.test(`${path}/`)) return;
		let names = [];
		try {
			names = fs.readdirSync(path);
		} catch {
			return;
		}
		for (const name of names) visit(join(path, name), depth + 1);
	};
	for (const root of roots) if (fs.existsSync(root)) visit(root, 0);
	return found;
}

function run(cmd, args, opts = {}) {
	console.log(`[aws-prefetch] ${cmd} ${args.join(" ")}`);
	const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
	if (r.status !== 0) throw new Error(`${cmd} ${args[0] || ""} failed (${r.status})`);
}

async function main() {
	const plan = planCheck();
	const bad = plan.filter((row) => row.problem);
	if (bad.length) {
		for (const row of bad) console.error(`[aws-prefetch] ${row.bundle}/${row.id}: ${row.problem}`);
		throw new Error("The model plan has files the AWS image must not carry.");
	}
	// ComfyUI, its nodes, MuseTalk's code and Real-ESRGAN, as src/comfy-install.mjs runs them on a
	// box's first boot; no Blender rig. (No image installs Argos any more.)
	const comfyEnv = { ...process.env, INCLUDE_COMFY: "1", INSTALL_COMFY_RIG: "0", COMFY_FETCH_WEIGHTS: "0", OPEN_MODELS_ONLY: "1" };
	run("bash", ["scripts/install-comfy.sh"], { cwd: "/app", env: comfyEnv });
	if (!existsSync("/opt/realesrgan/realesrgan-ncnn-vulkan")) run("bash", ["scripts/install-upscale.sh"], { cwd: "/app", env: comfyEnv });
	if (!existsSync("/app/comfy/ComfyUI/main.py")) throw new Error("install-comfy.sh finished but ComfyUI main.py is missing");
	for (const { path, name } of STORE_FOLDERS) if (linkToStore(path, name)) console.log(`[aws-prefetch] ${path} -> ${process.env.EC_MODEL_STORE}/${name}`);
	for (const bundle of AWS_BUNDLES) {
		run("node", ["scripts/fetch-comfy-weights.mjs", `--bundle=${bundle}`, "--no-compile"], { cwd: "/app" });
	}
	if (!(await ensureFaceModels())) throw new Error("The face models did not download.");
	for (const path of ["/opt/models/kokoro-onnx/kokoro-v1.0.onnx", "/opt/models/kokoro-onnx/voices-v1.0.bin"]) {
		if (!existsSync(path)) throw new Error(`${path} is missing from the image`);
	}
	// Kokoro speaks once, then Chatterbox clones that voice, which leaves its
	// weights (ResembleAI/chatterbox, MIT) in the Hugging Face cache.
	mkdirSync("/tmp/aws-prefetch", { recursive: true });
	run("python3", ["/app/scripts/tts-synth.py", "--text", "This is a test of the narration voice.", "--voice", "af_heart", "--out", "/tmp/aws-prefetch/kokoro.wav"]);
	run("python3", ["/app/scripts/tts-synth.py", "--text", "This is a test of the cloned voice.", "--ref-audio", "/tmp/aws-prefetch/kokoro.wav", "--out", "/tmp/aws-prefetch/clone.wav"]);
	rmSync("/tmp/aws-prefetch", { recursive: true, force: true });
	// The translation models, fetched once into EC_TRANSLATE_MODELS; the panel reads them offline.
	const translated = await prefetchTranslateModels(translateModels(), { ...process.env, EC_TRANSLATE_OFFLINE: "0" });
	console.log(`[aws-prefetch] translation models: ${translated.join(", ")}`);
	const forbidden = forbiddenOnDisk();
	if (forbidden.length) {
		for (const row of forbidden) console.error(`[aws-prefetch] ${row.path}: ${row.why}`);
		throw new Error("The image has files the AWS image must not carry.");
	}
	mkdirSync("/opt/ec", { recursive: true });
	writeFileSync(
		"/opt/ec/models-manifest.json",
		`${JSON.stringify({ bundles: AWS_BUNDLES, files: plan.map(({ problem, ...row }) => row) }, null, 2)}\n`,
	);
	console.log(`[aws-prefetch] done: ${plan.length} files, manifest /opt/ec/models-manifest.json`);
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && (process.argv[1] === self || process.argv[1] === join(dirname(self), "prefetch-models.mjs"))) {
	main().catch((err) => {
		console.error(`[aws-prefetch] ${err?.message ?? err}`);
		process.exit(1);
	});
}
