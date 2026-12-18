/**
 * mirror-models.mjs — Publish the baked model tree to a Supabase Storage bucket.
 *
 * Two reasons this exists rather than leaning on the app's /api/model-proxy:
 *
 *  1. Coverage. The proxy only reaches Hugging Face, and huggingface.co 403s
 *     SaladCloud's datacenter IPs — so a model that isn't baked has no reliable
 *     source. A bucket the worker can always reach does.
 *  2. Cost and ceilings. Every proxied byte is billed as app bandwidth and is
 *     bounded by the function timeout, which is tight for a 1GB GGUF.
 *
 * Keys mirror the Hugging Face URL layout exactly:
 *
 *   <bucket>/<repo>/resolve/<rev>/<path>
 *
 * so one bucket backs both interceptors. src/hf-cache.mjs passes an intercepted
 * pathname through untouched, and src/local-models.mjs translates a flat pack
 * filename to its repo path via _packs/manifest.json. Point the worker at it with
 * the HF_MIRROR_BASE this script prints when it finishes.
 *
 * Objects are uploaded `immutable` with a one-year max-age, which is true of the
 * content — every key is pinned to a repo revision — and is what keeps repeat
 * pulls off the origin. The consequence is that `--force` over an existing key can
 * serve the old bytes from the CDN for a short window afterwards, so correcting a
 * bad upload is not instant. Uploading to a new revision never has this problem.
 *
 * Usage — run it wherever the bake already happened (a build runner, or locally
 * after `node scripts/fetch-models.mjs`):
 *
 *   SUPABASE_URL=https://<ref>.supabase.co \
 *   SUPABASE_SERVICE_ROLE_KEY=… \
 *   HF_MODELS_DIR=/data/models \
 *     node scripts/mirror-models.mjs [--dry-run] [--force]
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { restrictedReason } from "../../../scripts/licenses/restricted-models.mjs";

const MODELS_DIR = process.env.HF_MODELS_DIR || "/data/models";
// scripts/ -> workers/ai-image-video/ -> repo root, where public/models holds the app-side
// manifests. fileURLToPath rather than .pathname so a checkout path with a space in
// it does not arrive percent-encoded.
const APP_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SERVICE_KEY =
	process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || "";
const BUCKET = process.env.MODEL_MIRROR_BUCKET || "models";

const DRY_RUN = process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");

/**
 * Ceiling for a single file. Not a bucket setting — see clearBucketLimit.
 *
 * This is a property of the upload method, not of Supabase — Storage itself accepts
 * far larger objects through resumable (TUS) uploads. Here each file is read into a
 * Buffer and sent in one request, which is simple and restartable at file granularity.
 *
 * Measured, not assumed: a full run transfers ~10.3GB across ~171 objects and the
 * largest single request that has succeeded is a 1.73GB file (the SD-Turbo UNet,
 * no longer mirrored). So the method is proven well past a
 * gigabyte, but that file sits only ~15% under this ceiling — the next model larger
 * than it needs a resumable upload, not a bigger number here, which is what the
 * explicit error below says.
 */
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

const MIME = {
	".json": "application/json",
	".txt": "text/plain; charset=utf-8",
	".wasm": "application/wasm",
};

function mimeFor(path) {
	const dot = path.lastIndexOf(".");
	return MIME[path.slice(dot).toLowerCase()] || "application/octet-stream";
}

/**
 * Every file under MODELS_DIR, including `_packs`.
 *
 * `_packs` holds hard links to files this same walk uploads in the Hugging Face
 * layout, so mirroring it stores those bytes twice — deliberately. The worker can
 * read either layout, because the manifest maps a flat name back to its repo path,
 * but a browser cannot: getTalkingPortraitModelBase points the
 * loader at a directory of literal filenames like `joyvasa-denoiser.onnx`, and the
 * app hosts no weights of its own, which is why image-to-video and talking portraits
 * have never worked outside the Salad worker. Uploading the flat layout is what makes
 * the bucket serve them. It costs storage, which is cents, and no extra egress,
 * because a given request still transfers one copy.
 */
async function walk(dir, out = []) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			await walk(full, out);
		} else if (entry.isFile()) {
			out.push(full);
		}
	}
	return out;
}

function storageUrl(kind, key) {
	// `object` for writes, `object/public` for the unauthenticated read the worker
	// will use, `bucket` for bucket management.
	return `${SUPABASE_URL}/storage/v1/${kind}/${key}`;
}

/**
 * Clear an existing bucket's per-file limit when it is too low to accept the weights.
 *
 * A bucket keeps whatever limit it was created with, and this one was created while
 * testing with a 775-byte file. Left alone, a first real run uploads the small configs
 * happily and then fails on the first ~200MB ONNX, which is the worst moment to
 * discover a bucket setting.
 *
 * Any per-bucket limit is removed, not merely raised to something of ours. A bucket
 * without one inherits the project's, so clearing it keeps the ceiling in a single
 * place the operator controls, and can only ever loosen — a bucket limit cannot exceed
 * the project limit, so the inherited value is always at least as large.
 *
 * It clears an *exactly*-MAX_FILE_BYTES limit too, which is not a detail: earlier runs
 * of this script created the bucket at that figure, and a version that treated it as
 * "already sufficient" left the cap in place and silently reverted a limit removed by
 * hand. The 2GB here is this script's own single-request ceiling; it was never meant to
 * become the bucket's.
 */
async function clearBucketLimit() {
	const auth = { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY };
	const info = await fetch(storageUrl("bucket", BUCKET), { headers: auth })
		.then((r) => (r.ok ? r.json() : null))
		.catch(() => null);

	// null/absent already means "inherit the project limit".
	const current =
		info && typeof info.file_size_limit === "number" ? info.file_size_limit : null;
	if (current === null) return;

	const resp = await fetch(storageUrl("bucket", BUCKET), {
		method: "PUT",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ id: BUCKET, public: true, file_size_limit: null }),
	});
	if (resp.ok) {
		console.log(
			`[mirror-models] cleared the ${(current / 1e6).toFixed(0)}MB per-file limit on "${BUCKET}"; it now inherits the project limit.`,
		);
		return;
	}
	console.warn(
		`[mirror-models] "${BUCKET}" caps files at ${(current / 1e6).toFixed(0)}MB and could not be changed (${resp.status}). Clear it in the dashboard, or a large upload below will fail.`,
	);
}

async function ensureBucket() {
	const resp = await fetch(storageUrl("bucket", ""), {
		method: "POST",
		headers: {
			Authorization: `Bearer ${SERVICE_KEY}`,
			apikey: SERVICE_KEY,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			id: BUCKET,
			name: BUCKET,
			// Public so the worker needs no credential to read — these are public
			// upstream weights, and a signed URL per file would expire mid-job.
			public: true,
			// Explicitly no per-bucket limit: inherit the project's. Creating the bucket
			// at MAX_FILE_BYTES is what put a 2GB cap on it in the first place, and that
			// number is a property of how this script uploads, not of what the bucket
			// should accept.
			file_size_limit: null,
		}),
	});
	if (resp.ok) {
		console.log(`[mirror-models] created public bucket "${BUCKET}"`);
		return;
	}
	const body = await resp.text();
	// Already existing is the normal path on every run after the first.
	if (resp.status === 409 || /already exists/i.test(body)) {
		await clearBucketLimit();
		return;
	}
	throw new Error(
		`could not ensure bucket "${BUCKET}" (${resp.status} ${body}). If this mentions a size limit, raise the project's global upload limit — the weights here are up to ~1GB each and the default is 50MB.`,
	);
}

async function alreadyUploaded(key, size) {
	const resp = await fetch(storageUrl("object/public", `${BUCKET}/${key}`), {
		method: "HEAD",
		// Without this the runtime's fetch advertises gzip, Cloudflare compresses the
		// response, and content-length is dropped from the headers entirely — so every
		// object looks absent and the whole tree uploads again on every run.
		headers: { "accept-encoding": "identity" },
	});
	if (!resp.ok) return false;
	// Same length is enough: these are immutable upstream files pinned by revision,
	// so a matching size is not a coincidence. A missing header means re-upload,
	// which upserts and is merely wasteful rather than wrong.
	const remote = Number(resp.headers.get("content-length") || "0");
	return remote > 0 && remote === size;
}

async function upload(key, body, attempt = 1) {
	const resp = await fetch(storageUrl("object", `${BUCKET}/${key}`), {
		method: "POST",
		headers: {
			Authorization: `Bearer ${SERVICE_KEY}`,
			apikey: SERVICE_KEY,
			"content-type": mimeFor(key),
			"cache-control": "public, max-age=31536000, immutable",
			"x-upsert": "true",
		},
		body,
	});
	if (resp.ok) return;
	const text = await resp.text();
	if (attempt < 4 && resp.status >= 500) {
		const backoff = attempt * 2000;
		console.warn(
			`[mirror-models]   retry ${key} in ${backoff}ms (${resp.status})`,
		);
		await new Promise((r) => setTimeout(r, backoff));
		return upload(key, body, attempt + 1);
	}
	throw new Error(`upload ${key} failed: ${resp.status} ${text}`);
}

/**
 * The app-side `manifest.json` for each flat pack, which is a different file from
 * `_packs/manifest.json` — that one maps flat names to repo paths for the worker,
 * this one carries the `perf` sizes and the SPADE weight SHA the browser checks.
 * `resolveSpadeSize` and `verifySpadeGeneratorSha` read it from the pack directory,
 * so it has to sit beside the weights or the loader silently takes its defaults and
 * skips the integrity check.
 *
 * It lives in the app repo rather than the model tree, so this is best-effort: run
 * from a full checkout it is found, run inside the worker image it is not, and a pack
 * without it still loads.
 */
async function packManifests() {
	const out = [];
	for (const pack of ["browser-talking-portrait"]) {
		const src = join(APP_ROOT, "public", "models", pack, "manifest.json");
		const body = await readFile(src).catch(() => null);
		if (!body) {
			console.warn(
				`[mirror-models] no app manifest at ${src} — the pack will load with default SPADE sizes and no SHA check.`,
			);
			continue;
		}
		out.push({ key: `_packs/${pack}/manifest.json`, body });
	}
	return out;
}

async function main() {
	if (!SUPABASE_URL || !SERVICE_KEY) {
		throw new Error(
			"SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required (service role, because uploading writes to storage).",
		);
	}
	if (!(await stat(MODELS_DIR).catch(() => null))) {
		throw new Error(`${MODELS_DIR} does not exist — run fetch-models.mjs first.`);
	}

	if (!DRY_RUN) await ensureBucket();

	const files = await walk(MODELS_DIR);
	files.sort();
	console.log(
		`[mirror-models] ${files.length} files under ${MODELS_DIR} -> ${BUCKET}${DRY_RUN ? " (dry run)" : ""}`,
	);

	let uploaded = 0;
	let skipped = 0;
	let bytes = 0;

	for (const file of files) {
		// POSIX separators: the key has to match the URL path the worker requests.
		const key = relative(MODELS_DIR, file).split(sep).join("/");
		const restricted = restrictedReason(key);
		if (restricted) {
			console.log(`[mirror-models]   not uploading ${key}: ${restricted}`);
			continue;
		}
		const info = await stat(file);
		if (info.size > MAX_FILE_BYTES) {
			throw new Error(
				`${key} is ${(info.size / 1e9).toFixed(2)}GB, over this script's ${MAX_FILE_BYTES / 1e9}GB single-request ceiling — it would need a resumable upload.`,
			);
		}

		if (!FORCE && !DRY_RUN && (await alreadyUploaded(key, info.size))) {
			skipped++;
			continue;
		}
		if (DRY_RUN) {
			console.log(`[mirror-models]   would upload ${key} (${(info.size / 1e6).toFixed(1)} MB)`);
			uploaded++;
			bytes += info.size;
			continue;
		}

		const body = await readFile(file);
		await upload(key, body);
		uploaded++;
		bytes += body.length;
		console.log(
			`[mirror-models]   sent ${key} (${(body.length / 1e6).toFixed(1)} MB)`,
		);
	}

	for (const { key, body } of await packManifests()) {
		if (DRY_RUN) {
			console.log(`[mirror-models]   would upload ${key}`);
			uploaded++;
			bytes += body.length;
			continue;
		}
		// Always re-sent: it is a few hundred bytes and it changes when the pack's
		// perf numbers or SHA do, which a size comparison would not always notice.
		await upload(key, body);
		uploaded++;
		bytes += body.length;
		console.log(`[mirror-models]   sent ${key}`);
	}

	console.log(
		`[mirror-models] ${uploaded} uploaded, ${skipped} already present, ${(bytes / 1e9).toFixed(2)}GB transferred.`,
	);
	console.log("[mirror-models] set this on the Salad container group:");
	console.log(
		`  HF_MIRROR_BASE=${SUPABASE_URL}/storage/v1/object/public/${BUCKET}`,
	);
}

main().catch((e) => {
	console.error("[mirror-models] FAILED:", e.message);
	process.exit(1);
});
