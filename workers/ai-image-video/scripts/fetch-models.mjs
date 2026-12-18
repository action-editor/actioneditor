/**
 * fetch-models.mjs — Bake AI model weights into the image at build time.
 *
 * The headless worker runs in a datacenter (SaladCloud) whose IP range Hugging
 * Face intermittently blocks with `403 Forbidden`, so downloading Kokoro /
 * Whisper / GGUF weights at *request* time is unreliable — a customer's TTS or
 * transcription job fails mid-flight (see the "could not download its Kokoro
 * voice model" incident).
 *
 * This script runs during `docker build` (from GitHub Actions, whose IP is NOT
 * blocked) and mirrors the exact files the in-browser engines request into
 * `HF_MODELS_DIR`, preserving the Hugging Face URL path layout:
 *
 *   https://huggingface.co/<repo>/resolve/<rev>/<path>
 *     ->  $HF_MODELS_DIR/<repo>/resolve/<rev>/<path>
 *
 * At runtime, src/hf-cache.mjs intercepts huggingface.co requests in the
 * headless browser and serves them from this baked copy, so the worker never
 * depends on Hugging Face being reachable.
 *
 * Small config/tokenizer/voice files are mirrored automatically; large weight
 * files are opt-in per repo via `bigAllow` so we don't bloat the image with
 * unused fp16/fp32 variants.
 *
 * `MODEL_BAKE` (see src/stack-plan.mjs) selects how much of the inventory lands
 * in the image. The table itself is the full set either way, because this same
 * script populates the mirror bucket that a leaner image streams from — so a repo
 * removed from the plan is removed from both, and a streamed weight would have
 * nowhere left to stream from.
 */

import { mkdir, writeFile, stat, copyFile, link, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";

import { saveAtomically, sweepStalePartials } from "../src/model-mirror.mjs";
import { bakeTier, bakesRepo } from "../src/model-plan.mjs";
import {
	FLAT_PACKS,
	imageBakeModels,
	mirrorExtraModels,
	prewarmBakeModels,
	qwen9bBakeModels,
	qwen4bBakeModels,
	chatterboxBakeModels,
	bakesWhisperSmall,
	whisperSmallBakeModels,
} from "../src/stack-plan.mjs";

const MODELS_DIR = process.env.HF_MODELS_DIR || "/data/models";
const HF_BASE = "https://huggingface.co";
const HF_TOKEN = process.env.HF_TOKEN || "";

function downloadUrls(repo, revision, path) {
	const hf = `${HF_BASE}/${repo}/resolve/${revision}/${path}`;
	const mirror = (process.env.HF_MIRROR_BASE || "").replace(/\/$/, "");
	if (!mirror) return [hf];
	return [`${mirror}/${repo}/resolve/${revision}/${path}`, hf];
}

// Small files we always mirror (config, tokenizer, Kokoro voices, etc.).
const SMALL_EXTS = new Set([
	".json",
	".txt",
	".bin",
	".model",
	".vocab",
	".merges",
	".onnx_data", // rare split metadata; small
]);
const SMALL_MAX_BYTES = 30 * 1024 * 1024; // voices/config are tiny; guard anyway.

const MODELS = imageBakeModels();
const BROWSER_AI_MODELS = prewarmBakeModels();
const MIRROR_EXTRAS = mirrorExtraModels();
const QWEN9B_MODELS = qwen9bBakeModels();
const QWEN4B_MODELS = qwen4bBakeModels();
const CHATTERBOX_MODELS = chatterboxBakeModels();
const WHISPER_SMALL_MODELS = whisperSmallBakeModels();

function authHeaders() {
	return HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {};
}

async function exists(p) {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

function extOf(path) {
	const i = path.lastIndexOf(".");
	return i >= 0 ? path.slice(i).toLowerCase() : "";
}

async function fetchJson(url) {
	const res = await fetch(url, { headers: authHeaders() });
	if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
	return res.json();
}

/** List every file in a repo revision via the HF tree API. */
async function listRepoFiles(repo, revision) {
	const url = `${HF_BASE}/api/models/${repo}/tree/${revision}?recursive=1`;
	const tree = await fetchJson(url);
	return tree
		.filter((e) => e.type === "file")
		.map((e) => ({ path: e.path, size: e.size ?? 0 }));
}

const treeCache = new Map();

/** Repos get listed twice — once to bake, once to build the manifest. */
async function listRepoFilesCached(repo, revision) {
	const key = `${repo}@${revision}`;
	if (!treeCache.has(key)) {
		treeCache.set(key, await listRepoFiles(repo, revision));
	}
	return treeCache.get(key);
}

/**
 * `{ flatFilename: repoPath }` for one pack.
 *
 * The collision check is the reason this is shared between the flatten and the
 * manifest: flattening by basename is only safe while basenames are unique, and
 * SD-Turbo (removed 2026-11-21) was the live example — four components all
 * named `model.onnx`, which is why a pack can carry a rename map. A repo that
 * grows a duplicate basename upstream would silently write one file over another
 * and ship a pack whose weights are wrong rather than missing.
 */
function packFileMap(entry, files) {
	const chosen = entry.rename
		? files.filter((f) => entry.rename[f.path])
		: files.filter((f) =>
				(entry.pathPrefixAllow ?? []).some((p) => f.path.startsWith(p)),
			);

	const map = {};
	const collisions = [];
	for (const f of chosen) {
		const flat = entry.rename?.[f.path] ?? basename(f.path);
		if (map[flat] && map[flat] !== f.path) {
			collisions.push(`${flat} <- ${map[flat]} and ${f.path}`);
		}
		map[flat] = f.path;
	}
	if (collisions.length > 0) {
		throw new Error(
			`_packs/${entry.pack} has colliding flat names (${collisions.join("; ")}) — add a rename entry, or the flatten writes one weight over another.`,
		);
	}
	return map;
}

/**
 * Record where every flat pack file came from, so src/local-models.mjs can pull a
 * miss through the mirror instead of reporting the pack as uninstalled.
 *
 * Written unconditionally. A pack this build skipped is exactly the pack whose
 * fallback has to work, so gating this on the bake would leave the manifest empty
 * in the only case it is needed.
 */
async function writePackManifest() {
	const manifest = {};
	for (const entry of FLAT_PACKS) {
		let files;
		try {
			files = await listRepoFilesCached(entry.repo, entry.revision);
		} catch (e) {
			// Don't fail the build over an optional pack's repo being unreachable —
			// but say so, because the cost is a feature with no runtime fallback.
			console.warn(
				`[fetch-models] could not list ${entry.repo}@${entry.revision} (${e.message}) — _packs/${entry.pack} will have no mirror fallback`,
			);
			continue;
		}
		manifest[entry.pack] = {
			repo: entry.repo,
			revision: entry.revision,
			files: packFileMap(entry, files),
		};
	}

	const dest = join(MODELS_DIR, "_packs", "manifest.json");
	await mkdir(dirname(dest), { recursive: true });
	await writeFile(dest, `${JSON.stringify(manifest, null, 2)}\n`);
	const counts = Object.entries(manifest)
		.map(([pack, m]) => `${pack}=${Object.keys(m.files).length}`)
		.join(" ");
	console.log(`[fetch-models] wrote _packs/manifest.json (${counts})`);
}

function shouldInclude(model, file) {
	if (model.includeAllUnderPrefix && Array.isArray(model.pathPrefixAllow)) {
		return model.pathPrefixAllow.some((prefix) => file.path.startsWith(prefix));
	}
	if (model.includeLargeBins && extOf(file.path) === ".bin") return true;
	if (model.bigAllow?.includes(file.path)) return true;
	if (model.onlyBigAllow) return false;
	return SMALL_EXTS.has(extOf(file.path)) && file.size <= SMALL_MAX_BYTES;
}

async function fileSize(p) {
	try {
		return (await stat(p)).size;
	} catch {
		return -1;
	}
}

async function downloadFile(repo, revision, path, size = 0, attempt = 1) {
	const dest = join(MODELS_DIR, repo, "resolve", revision, path);
	const have = await fileSize(dest);
	if (have >= 0 && (size <= 0 || have === size)) {
		console.log(`[fetch-models]   cached ${path}`);
		return;
	}
	if (have >= 0) await rm(dest, { force: true });
	await sweepStalePartials(dest);
	const urls = downloadUrls(repo, revision, path);
	let lastError = "download failed";
	for (const url of urls) {
		try {
			const res = await fetch(url, { headers: authHeaders(), redirect: "follow" });
			if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText}`);
			await mkdir(dirname(dest), { recursive: true });
			const written = await saveAtomically(Readable.fromWeb(res.body), dest, size);
			console.log(
				`[fetch-models]   saved  ${path} (${(written / 1e6).toFixed(1)} MB)`,
			);
			return;
		} catch (e) {
			lastError = e instanceof Error ? e.message : String(e);
			console.warn(`[fetch-models]   ${url} failed (${lastError})`);
		}
	}
	try {
		throw new Error(lastError);
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		if (/ENOSPC|no space left/i.test(message)) {
			throw new Error(`No disk space left while saving ${path}: ${message}`);
		}
		if (attempt < 4) {
			const backoff = attempt * 2000;
			console.warn(`[fetch-models]   retry ${path} in ${backoff}ms (${message})`);
			await new Promise((r) => setTimeout(r, backoff));
			return downloadFile(repo, revision, path, size, attempt + 1);
		}
		throw new Error(`Failed to download ${path}: ${message}`);
	}
}

/**
 * Mirror a downloaded file into the flat pack directory the app requests.
 *
 * A hard link, falling back to a copy. Both trees are read-only at runtime and
 * land in this same RUN's layer, so the link costs nothing and the duplicate cost
 * real money: copying doubled the talking-portrait pack (0.9GB) and, when it
 * was baked, SD-Turbo (2.6GB, removed 2026-11-21): 3.5GB of image, of runner disk during the build — the build
 * that ran out of it — and of pull time on every cold Salad node.
 *
 * The link only stays a link while the download and the flatten share one layer.
 * Split them across two RUNs and overlayfs copies the file up, quietly restoring
 * the old size.
 */
async function flattenInto(entry, repo, revision, path) {
	const flatName = entry.rename?.[path] ?? basename(path);
	const source = join(MODELS_DIR, repo, "resolve", revision, path);
	const dest = join(MODELS_DIR, "_packs", entry.pack, flatName);
	if (await exists(dest)) return false;
	await mkdir(dirname(dest), { recursive: true });
	try {
		await link(source, dest);
	} catch {
		await copyFile(source, dest);
	}
	return true;
}

async function main() {
	const tier = bakeTier();
	console.log(`[fetch-models] baking models into ${MODELS_DIR} (MODEL_BAKE=${tier})`);
	if (HF_TOKEN) console.log("[fetch-models] using HF_TOKEN");
	if (BROWSER_AI_MODELS.length) {
		console.log(
			"[fetch-models] PREWARM_BROWSER_AI=1 — including Track B/C ONNX trees",
		);
	}
	if (QWEN9B_MODELS.length) {
		console.log("[fetch-models] BAKE_QWEN9B=1 — including in-Chrome Qwen 3.5 9B");
	}
	if (QWEN4B_MODELS.length) {
		console.log("[fetch-models] BAKE_QWEN4B=1 — including in-Chrome Qwen 3.5 4B");
	}
	if (CHATTERBOX_MODELS.length) {
		console.log("[fetch-models] BAKE_CHATTERBOX=1 — including in-Chrome Chatterbox");
	}
	if (WHISPER_SMALL_MODELS.length) {
		console.log(
			"[fetch-models] BAKE_WHISPER_SMALL=1 — including whisper-small.en_timestamped, skipping whisper tiny",
		);
	}

	// The opt-in lists are appended rather than filtered: PREWARM_BROWSER_AI and
	// MIRROR_EXTRAS are how a build asks for something specific, and a tier quietly
	// overruling that request is the "flag that did nothing" bug this file has
	// already shipped once. Only MODELS — the default set — answers to the tier.
	const includeModel = (model) => {
		if (bakesWhisperSmall() && model.repo === "Xenova/whisper-tiny.en") return false;
		return bakesRepo(model.repo, tier);
	};
	const skipped = MODELS.filter((m) => !includeModel(m));
	for (const model of skipped) {
		console.log(
			`[fetch-models] skipping ${model.repo} at tier ${tier} — the runtime streams it from the mirror and caches it on the node`,
		);
	}
	const plan = [
		...MODELS.filter(includeModel),
		...BROWSER_AI_MODELS,
		...MIRROR_EXTRAS,
		...QWEN9B_MODELS,
		...QWEN4B_MODELS,
		...CHATTERBOX_MODELS,
		...WHISPER_SMALL_MODELS,
	];

	for (const model of plan) {
		console.log(`[fetch-models] ${model.repo}@${model.revision}`);
		const files = await listRepoFilesCached(model.repo, model.revision);
		const wanted = files.filter((f) => shouldInclude(model, f));
		if (wanted.length === 0) {
			throw new Error(
				`No files selected for ${model.repo} — check bigAllow paths against the repo tree.`,
			);
		}
		// Every entry in bigAllow must exist in the tree. A path that has moved
		// or been renamed upstream would otherwise be skipped in silence, and the
		// first sign of it would be a customer job failing to load a weight.
		if (Array.isArray(model.bigAllow)) {
			const present = new Set(files.map((f) => f.path));
			const missing = model.bigAllow.filter((p) => !present.has(p));
			if (missing.length > 0) {
				throw new Error(
					`${model.repo}@${model.revision} has no ${missing.join(", ")} — the repo layout changed, update bigAllow.`,
				);
			}
		}
		for (const f of wanted) {
			await downloadFile(model.repo, model.revision, f.path, f.size);
		}

		for (const entry of FLAT_PACKS.filter(
			(e) => e.repo === model.repo && e.revision === model.revision,
		)) {
			// Mapped from what this build actually downloaded, not the whole tree, so
			// a file the bake skipped is never claimed as flattened. With a rename map
			// only the mapped files belong in the pack — the rest of the repo (configs,
			// tokenizers) is not what the loader asks for.
			const map = packFileMap(entry, wanted);
			const paths = Object.values(map);
			const missing = entry.rename
				? Object.keys(entry.rename).filter((p) => !paths.includes(p))
				: [];
			if (missing.length > 0) {
				throw new Error(
					`_packs/${entry.pack} would be incomplete without ${missing.join(", ")} — add them to bigAllow, or the loader will HEAD them, miss, and silently take the fallback path.`,
				);
			}
			for (const path of paths) {
				await flattenInto(entry, model.repo, model.revision, path);
			}
			console.log(
				`[fetch-models]   flattened ${paths.length} files into _packs/${entry.pack}`,
			);
		}
	}

	await writePackManifest();
	console.log("[fetch-models] done.");
}

main().catch((e) => {
	console.error("[fetch-models] FAILED:", e.message);
	process.exit(1);
});
