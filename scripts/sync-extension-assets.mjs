#!/usr/bin/env node
/**
 * Vendors lib / shared files from ExtensibleContentExtension (pinned ref)
 * into public/lib, public/shared. Idempotent; writes public/shared/.extension-assets-version
 *
 * Optional:
 *   EXTENSIBLE_CONTENT_EXTENSION_PATH=/path/to/ExtensibleContentExtension  (copy from disk, faster)
 *   EXTENSION_TEMPLATES_REF=commit|branch|tag  (default: same pin as seed script)
 */
import { mkdir, writeFile, readFile, copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(__dirname, "..");
const PUBLIC = join(ROOT, "public");

const DEFAULT_REF = "03292705b91d7ae9984f274a28f11cc503775ac8";
const REPO = "contentrewardsai/ExtensibleContentExtension";
const REF = process.env.EXTENSION_TEMPLATES_REF || DEFAULT_REF;
const LOCAL = process.env.EXTENSIBLE_CONTENT_EXTENSION_PATH
	? process.env.EXTENSIBLE_CONTENT_EXTENSION_PATH.replace(/\/$/, "")
	: null;

const RAW = (path) => `https://raw.githubusercontent.com/${REPO}/${REF}/${path}`;

/** Explicit list: paths relative to extension repo root. */
const ASSET_PATHS = [
	"lib/ffmpeg/814.ffmpeg.js",
	"lib/ffmpeg/README.md",
	// lib/ffmpeg/ffmpeg-core.{js,wasm} are not fetched: public/lib/ffmpeg holds
	// the LGPL build from scripts/ffmpeg-wasm-lgpl, committed in the repo.
	"lib/ffmpeg/ffmpeg.js",
	"shared/ffmpeg-local.js",
];

/**
 * Pinned ESM / WASM for in-browser Kokoro TTS + Whisper (Transformers.js), not in the
 * extension repo. See public/cfs-web/ for the worker + main-thread shim.
 *
 * IMPORTANT: transformers.min.js embeds a specific onnxruntime-web JS runtime.
 * The vendored ORT *.wasm / *.mjs files MUST match that runtime version
 * exactly — if the JS calls into wasm helpers (e.g. `Module.getValue`) that the
 * wasm side doesn't export, ORT fails during session init with cryptic errors
 * like `TypeError: A.getValue is not a function`. Source of truth:
 *   - @huggingface/transformers@3.5.1 → onnxruntime-web@1.22.0-dev.20250409-89f8206ba4
 * Kokoro speech (public/cfs-web/kokoro-engine.js) runs on this transformers.
 * Bump these in lockstep.
 */
const ORT_VERSION = "1.22.0-dev.20250409-89f8206ba4";
/** The onnxruntime-web the bundler ships, for the WebGPU wasm pair below. */
const ORT_WEBGPU_VERSION = (() => {
	try {
		return JSON.parse(
			readFileSync(join(ROOT, "node_modules/onnxruntime-web/package.json"), "utf8"),
		).version;
	} catch {
		return "1.27.0";
	}
})();
/**
 * The ORT build the vendored Chatterbox bundle *is*, read out of its own banner
 * so the wasm half cannot drift from the JS half. Chatterbox pins a different
 * ORT than the one we install (`@huggingface/transformers@4.2.0` chose it), so
 * it cannot share `/lib/ort-asyncify/`.
 */
const CHATTERBOX_ORT_VERSION = (() => {
	try {
		const banner = readFileSync(
			join(ROOT, "public/lib/chatterbox/ort.webgpu.bundle.min.mjs"),
			"utf8",
		).slice(0, 2000);
		const found = banner.match(/ONNX Runtime Web v([\w.-]+)/);
		if (found) return found[1];
	} catch {
		// Fall through to the pin below.
	}
	return "1.26.0-dev.20260416-b7804b056c";
})();
// Keep in lockstep with package.json (@mediapipe/tasks-vision). Self-hosted so the headless worker (and users) don't
// depend on jsdelivr @latest / unpkg / storage.googleapis.com at runtime —
// those datacenter fetches are exactly what break on SaladCloud.
const MEDIAPIPE_VERSION = "0.10.35";
/** Matches the vendored public/wllama/wllama.esm.js (and package.json). */
const WLLAMA_VERSION = "3.4.1";
const NPM_VENDOR = [
	// wllama's WebGPU build needs JSPI + Memory64. A browser without them gets
	// this CPU-only build, which wllama would otherwise fetch from jsdelivr the
	// moment the model loads. Same version as public/wllama/wllama.esm.js.
	{
		out: "public/wllama/compat/wllama.js",
		url: `https://cdn.jsdelivr.net/npm/@wllama/wllama-compat@${WLLAMA_VERSION}/wasm/wllama.js`,
	},
	{
		out: "public/wllama/compat/wllama.wasm",
		url: `https://cdn.jsdelivr.net/npm/@wllama/wllama-compat@${WLLAMA_VERSION}/wasm/wllama.wasm`,
	},
	{
		out: "public/lib/transformers/transformers.min.js",
		url: "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist/transformers.min.js",
	},
	{
		out: "public/lib/transformers/ort-wasm-simd-threaded.jsep.wasm",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.jsep.wasm`,
	},
	{
		out: "public/lib/transformers/ort-wasm-simd-threaded.wasm",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.wasm`,
	},
	// ONNX Runtime Web 1.20+ split the JSEP (JavaScript Execution Provider)
	// glue out into ESM `.mjs` loaders that get *dynamically imported* alongside
	// the .wasm files. Without these the worker (and main-thread fallback)
	// dies with: "no available backend found. ERR: [wasm] TypeError: Failed to
	// fetch dynamically imported module: /lib/transformers/ort-wasm-simd-threaded.jsep.mjs".
	{
		out: "public/lib/transformers/ort-wasm-simd-threaded.jsep.mjs",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.jsep.mjs`,
	},
	{
		out: "public/lib/transformers/ort-wasm-simd-threaded.mjs",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.mjs`,
	},

	// The wasm half of `onnxruntime-web/webgpu`, used by every WebGPU track
	// (LivePortrait and the other ONNX workers). Version
	// derived from the installed package rather than pinned here, because the JS
	// half is whatever the bundler put in those workers and the two talk to each
	// other by export name — a mismatch fails session init with
	// `A.getValue is not a function`. test/salad-model-bake.test.ts compares the
	// vendored bytes against node_modules so a bump without a re-sync is caught.
	{
		out: "public/lib/ort-asyncify/ort-wasm-simd-threaded.asyncify.mjs",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_WEBGPU_VERSION}/dist/ort-wasm-simd-threaded.asyncify.mjs`,
	},
	{
		out: "public/lib/ort-asyncify/ort-wasm-simd-threaded.asyncify.wasm",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_WEBGPU_VERSION}/dist/ort-wasm-simd-threaded.asyncify.wasm`,
	},

	// The same pair again for Chatterbox, at ITS ORT version. The `.bundle.`
	// build inlines the JSEP glue but still dynamically imports the asyncify
	// loader when it initialises a WebGPU session, so without these two files
	// next to it voice cloning dies at 15% with "no available backend found.
	// ERR: [webgpu] TypeError: Failed to fetch dynamically imported module:
	// .../lib/chatterbox/ort-wasm-simd-threaded.asyncify.mjs" — which is also
	// why the jsep .wasm that used to live here was never loaded by anything.
	{
		out: "public/lib/chatterbox/ort-wasm-simd-threaded.asyncify.mjs",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${CHATTERBOX_ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.mjs`,
	},
	{
		out: "public/lib/chatterbox/ort-wasm-simd-threaded.asyncify.wasm",
		url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${CHATTERBOX_ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.wasm`,
	},

	// ─── MediaPipe tasks-vision (face detection / auto-reframe) ───────────
	// FilesetResolver.forVisionTasks() loads these four files from the wasm
	// base URL; the .tflite is the BlazeFace short-range model. Served from
	// /lib/mediapipe so the worker never hits jsdelivr@latest / Google storage.
	{
		out: "public/lib/mediapipe/wasm/vision_wasm_internal.js",
		url: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm/vision_wasm_internal.js`,
	},
	{
		out: "public/lib/mediapipe/wasm/vision_wasm_internal.wasm",
		url: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm/vision_wasm_internal.wasm`,
	},
	{
		out: "public/lib/mediapipe/wasm/vision_wasm_nosimd_internal.js",
		url: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm/vision_wasm_nosimd_internal.js`,
	},
	{
		out: "public/lib/mediapipe/wasm/vision_wasm_nosimd_internal.wasm",
		url: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm/vision_wasm_nosimd_internal.wasm`,
	},
	{
		out: "public/lib/mediapipe/blaze_face_short_range.tflite",
		url: "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite",
	},
	// EfficientDet-Lite0 (COCO 80). Live object boxes in the source preview
	// dialog only — same same-origin /lib/mediapipe/ rule as BlazeFace so Salad
	// headless Chrome never hits Google storage.
	{
		out: "public/lib/mediapipe/efficientdet_lite0.tflite",
		url: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite",
	},
	// Selfie segmenter (background removal). Apache-2.0 and only ~244KB, so it
	// ships to every client. Deliberately NOT briaai/RMBG-1.4, whose weights are
	// gated and licensed for non-commercial use only — see segmentation-provider.ts.
	{
		out: "public/lib/mediapipe/selfie_segmenter.tflite",
		url: "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite",
	},
	// Pose Landmarker Lite. Same-origin as the selfie segmenter so look inspect
	// never fetches Google storage. Apache-2.0, about 6MB.
	{
		out: "public/lib/mediapipe/pose_landmarker_lite.task",
		url: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
	},

	// ─── FFmpeg.wasm core: not fetched. public/lib/ffmpeg-core/{st,mt} hold the
	// LGPL build from scripts/ffmpeg-wasm-lgpl (install.sh), committed in the
	// repo; the npm @ffmpeg/core files are GPL (libx264) and must not come back.
];

async function ensureDir(f) {
	await mkdir(f, { recursive: true });
}

async function writeBuffer(dest, body) {
	await ensureDir(dirname(dest));
	await writeFile(dest, body);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch with retry + exponential backoff. CDNs / raw.githubusercontent.com
 * routinely rate-limit CI builds (429) and occasionally return transient 5xx
 * or reset the connection. Without retries a single 429 fails the whole build,
 * so we retry those cases, honoring the server's `Retry-After` header when set.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {string} [label] human-readable label for error messages
 */
async function fetchWithRetry(url, opts = {}, label = url) {
	const MAX_ATTEMPTS = 5;
	const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
	let lastErr;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			const res = await fetch(url, opts);
			if (res.ok) return res;
			if (!RETRYABLE_STATUS.has(res.status) || attempt === MAX_ATTEMPTS) {
				throw new Error(`Failed ${label}: ${res.status} ${res.statusText}`);
			}
			// Prefer the server-provided Retry-After (seconds) when present.
			const retryAfter = Number(res.headers.get("retry-after"));
			const backoff = Number.isFinite(retryAfter) && retryAfter > 0
				? retryAfter * 1000
				: Math.min(1000 * 2 ** (attempt - 1), 15000);
			const jitter = Math.floor(Math.random() * 250);
			// eslint-disable-next-line no-console
			console.warn(
				`[sync-extension-assets] ${label}: ${res.status} ${res.statusText} — retry ${attempt}/${MAX_ATTEMPTS - 1} in ${backoff + jitter}ms`,
			);
			await sleep(backoff + jitter);
		} catch (err) {
			lastErr = err;
			if (attempt === MAX_ATTEMPTS) break;
			const backoff = Math.min(1000 * 2 ** (attempt - 1), 15000);
			const jitter = Math.floor(Math.random() * 250);
			// eslint-disable-next-line no-console
			console.warn(
				`[sync-extension-assets] ${label}: ${err.message} — retry ${attempt}/${MAX_ATTEMPTS - 1} in ${backoff + jitter}ms`,
			);
			await sleep(backoff + jitter);
		}
	}
	throw lastErr ?? new Error(`Failed ${label}: exhausted retries`);
}

async function fetchOrRead(relPath) {
	if (LOCAL) {
		const p = join(LOCAL, relPath);
		if (existsSync(p)) {
			return readFile(p);
		}
	}
	const res = await fetchWithRetry(RAW(relPath), { headers: { Accept: "*/*" } }, relPath);
	return Buffer.from(await res.arrayBuffer());
}

/**
 * @param {string} relPath
 * @param {string} outRelPath
 */
function patchFfmpegLocal(relPath, outRelPath) {
	// In extension, coreURL() uses chrome.runtime.getURL. For the web app, use same-origin.
	return relPath === "shared/ffmpeg-local.js" && outRelPath === "public/shared/ffmpeg-local.js";
}

/**
 * Apply web-app patches to the vendored ffmpeg-local.js after the URL fixups.
 * The upstream extension never had to deal with a 40 MB wasm hanging silently
 * in a tab, so we add:
 *
 * 1. `ensureLoaded` exposed publicly so the caller can split "loading" from
 *    "converting" timeouts (a hung load looks identical to a slow long video).
 * 2. Diagnostic `console.log` lines inside `ensureLoaded` so the next time it
 *    hangs we can see which sub-step (worker spawn, importScripts, wasm fetch,
 *    wasm compile) is actually stuck, instead of seeing only the frontend
 *    "Loading FFmpeg WASM..." status with no detail.
 *
 * Markers are exact substrings of the vendored upstream so a kokoro-/ffmpeg-
 * version drift will surface as a "marker not found" warning and skip cleanly
 * rather than silently corrupting the file.
 */
function patchFfmpegLocalDiagnostics(text) {
	let out = text;

	// ── 1. Insert workerChunkURL() + fetchWorkerBlobUrl() before ensureLoaded ──
	// We anchor on the ensureLoaded marker because patchFfmpegLocalDiagnostics
	// runs BEFORE the URL-expansion patch, so the wasmURL() function still has
	// the simple `chrome.runtime.getURL(...)` form at this point.
	const ensureMarker = "function ensureLoaded(report) {";
	if (out.includes(ensureMarker)) {
		const blobHelpers = [
			"function workerChunkURL() {",
			"    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {",
			"      return chrome.runtime.getURL('lib/ffmpeg/814.ffmpeg.js');",
			"    }",
			"    if (typeof location !== 'undefined' && location.origin) {",
			"      return location.origin + '/lib/ffmpeg/814.ffmpeg.js';",
			"    }",
			"    return '/lib/ffmpeg/814.ffmpeg.js';",
			"  }",
			"",
			"  /**",
			"   * Pre-fetch the FFmpeg worker chunk and return a Blob URL.",
			"   *",
			"   * Under Cross-Origin-Embedder-Policy: credentialless (required for",
			"   * SharedArrayBuffer / crossOriginIsolated), Chrome blocks direct Worker",
			"   * script loading with a silent, sparse error event (all fields undefined).",
			"   * Loading the script ourselves and creating a blob: URL side-steps COEP",
			"   * entirely because blob: URLs are same-origin by definition.",
			"   *",
			"   * All URLs used inside the worker (coreURL, wasmURL for importScripts /",
			"   * fetch) are absolute, so changing the Worker's base URL to blob: has no",
			"   * effect on them.",
			"   */",
			"  var _workerBlobUrlCache = null;",
			"  function fetchWorkerBlobUrl() {",
			"    if (_workerBlobUrlCache) return Promise.resolve(_workerBlobUrlCache);",
			"    var url = workerChunkURL();",
			"    try { console.log('[FFmpegLocal] fetching worker chunk for Blob URL', url); } catch (_) {}",
			"    return fetch(url, { credentials: 'same-origin' })",
			"      .then(function (resp) {",
			"        if (!resp.ok) throw new Error('Failed to fetch FFmpeg worker chunk (' + resp.status + ')');",
			"        return resp.text();",
			"      })",
			"      .then(function (text) {",
			"        var blob = new Blob([text], { type: 'application/javascript' });",
			"        _workerBlobUrlCache = URL.createObjectURL(blob);",
			"        try { console.log('[FFmpegLocal] worker Blob URL created'); } catch (_) {}",
			"        return _workerBlobUrlCache;",
			"      });",
			"  }",
			"",
			"  function ensureLoaded(report) {",
			"    try { console.log('[FFmpegLocal] ensureLoaded called', { hasInstance: !!ffmpegInstance, loaded: ffmpegInstance && ffmpegInstance.loaded }); } catch (_) {}",
		].join("\n  ");
		out = out.replace(ensureMarker, blobHelpers);
	} else {
		console.warn("[sync-extension-assets] ffmpeg-local.js ensureLoaded marker not found — skipping diagnostics patch");
	}

	// Replace the IIFE `loading = (function () {` with `loading = fetchWorkerBlobUrl().then(function (blobUrl) {`
	const iifeMarker = "loading = (function () {";
	if (out.includes(iifeMarker)) {
		out = out.replace(iifeMarker, "loading = fetchWorkerBlobUrl().then(function (blobUrl) {");
	} else {
		console.warn("[sync-extension-assets] ffmpeg-local.js IIFE marker not found — skipping Blob URL rewrite");
	}

	// Replace the closing `})();` of the IIFE with `});` for the .then()
	// This is the `})();` that closes the loading IIFE, right before `loading.catch`
	const iifeEnd = "    })();\n\n    loading.catch";
	if (out.includes(iifeEnd)) {
		out = out.replace(iifeEnd, "    });\n\n    loading.catch");
	}

	// Change `return Promise.reject(new Error(...));` to `throw new Error(...);` inside .then()
	const rejectMarker = "return Promise.reject(new Error('FFmpegWASM.FFmpeg not found \\u2013 is lib/ffmpeg/ffmpeg.js loaded?'));";
	if (out.includes(rejectMarker)) {
		out = out.replace(rejectMarker, "throw new Error('FFmpegWASM.FFmpeg not found \\u2013 is lib/ffmpeg/ffmpeg.js loaded?');");
	} else {
		// Try with literal dash
		const rejectMarker2 = "return Promise.reject(new Error('FFmpegWASM.FFmpeg not found";
		if (out.includes(rejectMarker2)) {
			out = out.replace(
				/return Promise\.reject\(new Error\('FFmpegWASM\.FFmpeg not found[^)]*\)\)/,
				function (m) { return m.replace("return Promise.reject(", "throw ").replace(/\)\s*$/, ""); },
			);
		}
	}

	const loadMarker =
		"return ffmpegInstance.load({\n        coreURL: coreURL(),\n        wasmURL: wasmURL(),\n      }).then(function () {";
	if (out.includes(loadMarker)) {
		// Monkey-patch Worker to use Blob URL and race against worker error + timeout
		out = out.replace(
			loadMarker,
			[
				"try { console.log('[FFmpegLocal] calling FFmpeg.load()', { coreURL: coreURL(), wasmURL: wasmURL(), workerBlobUrl: blobUrl }); } catch (_) {}",
				"      ffmpegInstance.on('log', function (ev) { try { console.log('[FFmpeg core]', ev && ev.type, ev && ev.message); } catch (_) {} });",
				"",
				"      // Monkey-patch Worker to use Blob URL — bypasses COEP restrictions",
				"      var __origWorker = global.Worker;",
				"      var __workerErrorReject = null;",
				"      var __wrappedWorker = function (url, opts) {",
				"        try { console.log('[FFmpegLocal] new Worker (intercepted)', { originalUrl: String(url), blobUrl: blobUrl, opts: opts }); } catch (_) {}",
				"        var w = new __origWorker(blobUrl, opts);",
				"        try {",
				"          w.addEventListener('error', function (e) {",
				"            var detail = { message: e && e.message, filename: e && e.filename, lineno: e && e.lineno, colno: e && e.colno, error: e && e.error };",
				"            try { console.error('[FFmpeg worker] error event', detail); } catch (_) {}",
				"            if (typeof __workerErrorReject === 'function') {",
				"              __workerErrorReject(new Error('FFmpeg worker error: ' + (detail.message || detail.filename || 'unknown')));",
				"              __workerErrorReject = null;",
				"            }",
				"          });",
				"          w.addEventListener('messageerror', function (e) {",
				"            try { console.error('[FFmpeg worker] messageerror event', e); } catch (_) {}",
				"          });",
				"        } catch (_) {}",
				"        return w;",
				"      };",
				"      __wrappedWorker.prototype = __origWorker.prototype;",
				"      try { global.Worker = __wrappedWorker; } catch (_) {}",
				"      var __restoreWorker = function () { try { global.Worker = __origWorker; } catch (_) {} };",
				"",
				"      var workerErrorPromise = new Promise(function (_resolve, reject) {",
				"        __workerErrorReject = reject;",
				"      });",
				"      var safetyTimeout = new Promise(function (_resolve, reject) {",
				"        setTimeout(function () {",
				"          reject(new Error('FFmpeg load() did not resolve within 60s — worker likely hung.'));",
				"        }, 60000);",
				"      });",
				"",
				"      return Promise.race([",
				"        ffmpegInstance.load({",
				"          coreURL: coreURL(),",
				"          wasmURL: wasmURL(),",
				"        }),",
				"        workerErrorPromise,",
				"        safetyTimeout,",
				"      ]).then(function () {",
				"        __restoreWorker();",
				"        __workerErrorReject = null;",
				"        try { console.log('[FFmpegLocal] FFmpeg.load() resolved'); } catch (_) {}",
			].join("\n"),
		);
		// Also restore the wrapper if load() rejects.
		const restoreMarker = "    loading.catch(function () {\n      ffmpegInstance = null;\n      loading = null;\n    });";
		if (out.includes(restoreMarker)) {
			out = out.replace(
				restoreMarker,
				"    loading.catch(function (err) {\n      try { console.error('[FFmpegLocal] FFmpeg.load() rejected', err); } catch (_) {}\n      try { if (ffmpegInstance && typeof ffmpegInstance.terminate === 'function') ffmpegInstance.terminate(); } catch (_) {}\n      ffmpegInstance = null;\n      loading = null;\n    });",
			);
		}
	} else {
		console.warn("[sync-extension-assets] ffmpeg-local.js load marker not found — skipping load diagnostics");
	}
	const exportsMarker = "global.FFmpegLocal = {\n    convertToMp4: convertToMp4,";
	if (out.includes(exportsMarker)) {
		out = out.replace(
			exportsMarker,
			"global.FFmpegLocal = {\n    ensureLoaded: ensureLoaded,\n    convertToMp4: convertToMp4,",
		);
	} else {
		console.warn("[sync-extension-assets] ffmpeg-local.js exports marker not found — skipping ensureLoaded export");
	}
	// Optimise FFmpeg encoding: force 30fps CFR output, use ultrafast preset,
	// and add +faststart for progressive MP4 download.
	const ffmpegArgsMarker =
		"'-c:v', 'libx264',\n" +
		"                '-preset', 'medium',";
	const ffmpegArgsFix =
		"'-r', '30',\n" +
		"                '-vsync', 'cfr',\n" +
		"                '-c:v', 'libx264',\n" +
		"                '-preset', 'ultrafast',";
	if (out.includes(ffmpegArgsMarker)) {
		out = out.replace(ffmpegArgsMarker, ffmpegArgsFix);
	} else if (!out.includes("'-vsync', 'cfr',")) {
		console.warn("[sync-extension-assets] ffmpeg-local.js encoding args marker not found — skipping");
	}

	// Add -movflags +faststart before outputName
	const movflagsMarker = "'-b:a', '128k',\n                outputName,";
	const movflagsFix = "'-b:a', '128k',\n                '-movflags', '+faststart',\n                outputName,";
	if (out.includes(movflagsMarker)) {
		out = out.replace(movflagsMarker, movflagsFix);
	} else if (!out.includes("'+faststart'")) {
		console.warn("[sync-extension-assets] ffmpeg-local.js movflags marker not found — skipping");
	}

	// ── H.264 through OpenH264 ──
	// The cores in public/lib are the LGPL build (scripts/ffmpeg-wasm-lgpl): no
	// libx264. OpenH264 takes a bitrate, not -preset or -crf.
	out = out.replace(
		/'libx264',(\s*)'-preset',\s*'[a-z]+',\s*'-crf',\s*'\d+',/g,
		"'libopenh264',$1'-b:v',$1'4M',",
	);
	if (out.includes("'libx264'")) {
		console.warn("[sync-extension-assets] ffmpeg-local.js still asks for libx264, which the LGPL core does not have");
	}

	// ── No H.264 in the browser's FFmpeg ──
	// The wasm core is built without any H.264 encoder: H.264 in a browser comes
	// from the browser's own encoder (WebCodecs), whose patent licence the browser
	// maker holds. convertToMp4 and a video extractSegment answer with that at
	// once; the desktop app's native wrappers (lib/desktop/native-media.ts) still
	// take convertToMp4 first. Audio extracts are untouched.
	const h264ExportsMarker = "  global.FFmpegLocal = {\n";
	if (out.includes(h264ExportsMarker) && !out.includes("H264_UNAVAILABLE")) {
		out = out.replace(
			h264ExportsMarker,
			[
				"  var H264_UNAVAILABLE = 'This browser cannot make H.264 (MP4) video. Use Chrome, Edge or Safari, or the desktop app.';",
				"  function convertToMp4WithoutH264() {",
				"    return Promise.resolve({ ok: false, error: H264_UNAVAILABLE });",
				"  }",
				"  function extractSegmentAudioOnly(blob, startSec, durationSec, opts) {",
				"    if (!opts || opts.mode !== 'audio') return Promise.reject(new Error(H264_UNAVAILABLE));",
				"    return extractSegment(blob, startSec, durationSec, opts);",
				"  }",
				"",
				h264ExportsMarker,
			].join("\n"),
		);
		out = out
			.replace("    convertToMp4: convertToMp4,\n", "    convertToMp4: convertToMp4WithoutH264,\n")
			.replace("    extractSegment: extractSegment,\n", "    extractSegment: extractSegmentAudioOnly,\n");
	}
	if (!out.includes("convertToMp4: convertToMp4WithoutH264") || !out.includes("extractSegment: extractSegmentAudioOnly")) {
		console.warn("[sync-extension-assets] ffmpeg-local.js exports marker not found — H.264 calls are not refused up front");
	}

	// ── Fix extractSegment's `-t 0` when no duration is given ──
	// Transcription asks for a whole file's audio with durationSec = 0, which
	// headArgs turned into `-t 0` — literally zero seconds of output. FFmpeg wrote
	// a 0-byte m4a and aborted, and decodeAudioData then failed with an opaque
	// EncodingError, silently dropping every part onto the slow WebAudio path.
	// A non-positive duration must instead mean "to the end of the input".
	const headArgsMarker = [
		"    function headArgs(beforeInput) {",
		"      return beforeInput",
		"        ? ['-ss', String(startSec), '-i', inName, '-t', String(durationSec)]",
		"        : ['-i', inName, '-ss', String(startSec), '-t', String(durationSec)];",
		"    }",
	].join("\n");
	const headArgsFix = [
		"    var hasDuration = typeof durationSec === 'number' && durationSec > 0;",
		"",
		"    function headArgs(beforeInput) {",
		"      var a = beforeInput",
		"        ? ['-ss', String(startSec), '-i', inName]",
		"        : ['-i', inName, '-ss', String(startSec)];",
		"      if (hasDuration) a.push('-t', String(durationSec));",
		"      return a;",
		"    }",
	].join("\n");
	if (out.includes(headArgsMarker)) {
		out = out.replace(headArgsMarker, headArgsFix);
	} else if (!out.includes("var hasDuration =")) {
		console.warn("[sync-extension-assets] ffmpeg-local.js headArgs marker not found — skipping -t 0 fix");
	}

	// ── Treat a zero-byte extraction as a failure, in both helpers ──
	// Upstream returns { ok: true } with an empty blob when every exec variant
	// failed, so callers hand an undecodable blob to decodeAudioData / STT and the
	// real cause never surfaces.
	const segmentDoneMarker = [
		"              report('Segment done.');",
		"              return { ok: true, blob: outBlob, mimeType: mime };",
	].join("\n");
	const segmentDoneFix = [
		"              if (outBlob.size === 0) {",
		"                return { ok: false, error: 'ffmpeg produced an empty segment (0 bytes)' };",
		"              }",
		"              report('Segment done.');",
		"              return { ok: true, blob: outBlob, mimeType: mime };",
	].join("\n");
	if (out.includes(segmentDoneMarker)) {
		out = out.replace(segmentDoneMarker, segmentDoneFix);
	} else if (!out.includes("empty segment (0 bytes)")) {
		console.warn("[sync-extension-assets] ffmpeg-local.js segment-done marker not found — skipping empty-output guard");
	}

	const audioDoneMarker = [
		"              report('Audio extract done.');",
		"              return { ok: true, blob: outBlob };",
	].join("\n");
	const audioDoneFix = [
		"              if (outBlob.size === 0) {",
		"                return { ok: false, error: 'ffmpeg produced no audio (0 bytes)' };",
		"              }",
		"              report('Audio extract done.');",
		"              return { ok: true, blob: outBlob };",
	].join("\n");
	if (out.includes(audioDoneMarker)) {
		out = out.replace(audioDoneMarker, audioDoneFix);
	} else if (!out.includes("no audio (0 bytes)")) {
		console.warn("[sync-extension-assets] ffmpeg-local.js audio-done marker not found — skipping empty-output guard");
	}

	// ── Inject splitByStreamCopy (web-app only; not in upstream extension) ──
	// The large-source chunking pipeline (lib/media/split.ts) needs a way to cut
	// a big File into overlapping stream-copy PARTS without holding it all in
	// memory. We mount the File via WORKERFS (byte-range reads on demand) and cut
	// each window with `-ss/-t -c copy` (lossless, keyframe-aligned), handing each
	// finished part Blob to opts.onPart() so the caller uploads+releases it before
	// the next part is produced. This lives here (not upstream) so it survives the
	// build-time regeneration of public/shared/ffmpeg-local.js.
	const splitAnchor = "  global.FFmpegLocal = {";
	if (out.includes("function splitByStreamCopy(")) {
		// Already present (e.g. vendored copy caught up) — nothing to do.
	} else if (out.includes(splitAnchor)) {
		const splitFn = [
			"  function splitByStreamCopy(file, opts) {",
			"    opts = opts || {};",
			"    var targetBytes = opts.targetBytes || (400 * 1024 * 1024);",
			"    var overlapSec = opts.overlapSec != null ? opts.overlapSec : 180;",
			"    var report = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};",
			"    var onPart = typeof opts.onPart === 'function' ? opts.onPart : null;",
			"    // ffmpeg picks the muxer from the output extension, so the caller has to say",
			"    // which container the parts go into. `-c copy` into the wrong one fails, or",
			"    // worse succeeds and emits something unplayable: PCM from a WAV, FLAC and Opus",
			"    // all have no place in MP4. lib/bulk-generate/source-parts.ts#partContainer is",
			"    // where the choice is made, so it stays in step with the part filenames.",
			"    var outExt = typeof opts.outputExt === 'string' && opts.outputExt ? opts.outputExt : '.mp4';",
			"    var outType = typeof opts.outputContentType === 'string' && opts.outputContentType",
			"      ? opts.outputContentType",
			"      : 'video/mp4';",
			"    // A private option of the MP4 family's muxer — passing it to any other one is",
			"    // an error, not something ffmpeg ignores.",
			"    var faststart = outExt === '.mp4' || outExt === '.m4a' || outExt === '.mov';",
			"",
			"    if (!file || typeof file.size !== 'number' || !file.size) {",
			"      return Promise.resolve({ ok: false, error: 'splitByStreamCopy requires a File with a size' });",
			"    }",
			"    var size = file.size;",
			"    var srcName = (typeof file.name === 'string' && file.name) ? file.name : 'source.mp4';",
			"",
			"    return ensureLoaded(report).then(function (ff) {",
			"      if (typeof ff.mount !== 'function' || typeof ff.createDir !== 'function') {",
			"        throw new Error('FFmpeg build does not support WORKERFS mount (need @ffmpeg/ffmpeg 0.12+)');",
			"      }",
			"      var mountDir = '/split_' + Date.now();",
			"      var inPath = mountDir + '/' + srcName;",
			"",
			"      var duration = 0;",
			"      function onProbeLog(ev) {",
			"        var msg = (ev && ev.message) ? String(ev.message) : '';",
			"        var m = /Duration:\\s*(\\d{2}):(\\d{2}):([\\d.]+)/.exec(msg);",
			"        if (m) duration = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);",
			"      }",
			"",
			"      function cleanup() {",
			"        try { ff.unmount(mountDir); } catch (_) {}",
			"        try { ff.deleteDir(mountDir); } catch (_) {}",
			"      }",
			"",
			"      report('Mounting source...');",
			"      return ff.createDir(mountDir)",
			"        .then(function () {",
			"          return ff.mount('WORKERFS', { files: [file] }, mountDir);",
			"        })",
			"        .then(function () {",
			"          report('Probing duration...');",
			"          ff.on('log', onProbeLog);",
			"          return ff.exec(['-i', inPath]).catch(function () { return null; });",
			"        })",
			"        .then(function () {",
			"          ff.off('log', onProbeLog);",
			"          if (!duration || !isFinite(duration) || duration <= 0) {",
			"            throw new Error('Could not determine source duration for splitting');",
			"          }",
			"          var numParts = Math.max(1, Math.ceil(size / targetBytes));",
			"          var step = duration / numParts;",
			"          var metas = [];",
			"",
			"          var chain = Promise.resolve();",
			"          var _loop = function (k) {",
			"            chain = chain.then(function () {",
			"              var nominalStart = k * step;",
			"              var start = k === 0 ? 0 : Math.max(0, nominalStart - overlapSec);",
			"              var end = Math.min(duration, (k + 1) * step);",
			"              var dur = Math.max(0.1, end - start);",
			"              var outName = 'part_' + k + outExt;",
			"              report('Splitting part ' + (k + 1) + '/' + numParts + '...');",
			"              var args = [",
			"                '-ss', String(start),",
			"                '-i', inPath,",
			"                '-t', String(dur),",
			"                '-map', '0',",
			"                '-c', 'copy',",
			"                '-avoid_negative_ts', 'make_zero',",
			"              ];",
			"              if (faststart) args.push('-movflags', '+faststart');",
			"              args.push(outName);",
			"              return ff.exec(args)",
			"                .then(function () { return ff.readFile(outName); })",
			"                .then(function (data) {",
			"                  var blob = new Blob([data], { type: outType });",
			"                  var meta = {",
			"                    index: k,",
			"                    startSec: start,",
			"                    endSec: end,",
			"                    overlapSec: k === 0 ? 0 : overlapSec,",
			"                    durationSec: dur,",
			"                    bytes: blob.size,",
			"                  };",
			"                  return Promise.resolve(",
			"                    onPart ? onPart(blob, meta, k, numParts) : null",
			"                  ).then(function (res) {",
			"                    if (res && typeof res === 'object') {",
			"                      if (typeof res.fileId === 'string') meta.fileId = res.fileId;",
			"                      if (typeof res.url === 'string') meta.url = res.url;",
			"                    }",
			"                    ff.deleteFile(outName).catch(function () {});",
			"                    metas.push(meta);",
			"                  });",
			"                });",
			"            });",
			"          };",
			"          for (var k = 0; k < numParts; k++) _loop(k);",
			"",
			"          return chain.then(function () {",
			"            cleanup();",
			"            report('Split complete (' + metas.length + ' parts).');",
			"            return { ok: true, parts: metas, totalDurationSec: duration };",
			"          }).catch(function (err) {",
			"            cleanup();",
			"            throw err;",
			"          });",
			"        })",
			"        .catch(function (err) {",
			"          cleanup();",
			"          var msg = err && err.message ? err.message : String(err);",
			"          return { ok: false, error: msg };",
			"        });",
			"    }).catch(function (err) {",
			"      var msg = err && err.message ? err.message : String(err);",
			"      return { ok: false, error: msg };",
			"    });",
			"  }",
			"",
			"",
		].join("\n");
		out = out.replace(splitAnchor, splitFn + splitAnchor);

		const splitExportMarker = "extractAudioFromVideo: extractAudioFromVideo,";
		if (out.includes(splitExportMarker)) {
			out = out.replace(
				splitExportMarker,
				"extractAudioFromVideo: extractAudioFromVideo,\n    splitByStreamCopy: splitByStreamCopy,",
			);
		} else {
			console.warn("[sync-extension-assets] ffmpeg-local.js split export marker not found — skipping splitByStreamCopy export");
		}
	} else {
		console.warn("[sync-extension-assets] ffmpeg-local.js global.FFmpegLocal marker not found — skipping splitByStreamCopy injection");
	}

	return out;
}

/**
 * Let the web app say where the 24 MB core is (PUBLIC_ASSET_ORIGIN, which
 * lib/storage/asset-url.ts publishes as __AE_ASSET_ORIGIN__ before this file
 * loads). Unset, nothing changes: the core comes from the page's own address.
 *
 * Set, the wasm address is handed to the core as it is (the core fetches it,
 * which another origin only has to allow), and ffmpeg-core.js is fetched here
 * and handed over as a blob: the worker loads the core with importScripts(),
 * which a browser refuses across origins when the file is served for its own
 * site only (Cross-Origin-Resource-Policy: same-origin, as /lib/ffmpeg is).
 *
 * Runs last, on the text the other patches produced.
 */
function patchFfmpegLocalAssetOrigin(text) {
	if (text.includes("function assetOrigin()")) return text;
	let out = text;
	const swap = (marker, replacement, what) => {
		if (!out.includes(marker)) {
			console.warn("[sync-extension-assets] ffmpeg-local.js " + what + " marker not found — skipping the asset origin patch there");
			return;
		}
		out = out.replace(marker, () => replacement);
	};
	swap(
		"  var loading = null;\n",
		[
			"  var loading = null;",
			"",
			"  /** Where the core is when that is not this page's own address ('' = it is). */",
			"  function assetOrigin() {",
			"    var o = global.__AE_ASSET_ORIGIN__;",
			"    return typeof o === 'string' && o ? o : '';",
			"  }",
			"",
			"  /**",
			"   * importScripts() of the core from another origin needs that origin to",
			"   * serve the file for every site. A fetch only needs it to allow the",
			"   * fetch, so the core is fetched here and given to the worker as a blob.",
			"   */",
			"  var _coreBlobUrl = null;",
			"  function prepareCore() {",
			"    if (!assetOrigin() || _coreBlobUrl) return Promise.resolve();",
			"    var url = assetOrigin() + '/lib/ffmpeg/ffmpeg-core.js';",
			"    return fetch(url)",
			"      .then(function (resp) {",
			"        if (!resp.ok) throw new Error('Failed to fetch ffmpeg-core.js (' + resp.status + ') from ' + url);",
			"        return resp.text();",
			"      })",
			"      .then(function (text) {",
			"        _coreBlobUrl = URL.createObjectURL(new Blob([text], { type: 'application/javascript' }));",
			"      });",
			"  }",
			"",
		].join("\n"),
		"state",
	);
	swap(
		"    if (typeof location !== 'undefined' && location.origin) {\n      return location.origin + '/lib/ffmpeg/ffmpeg-core.js';",
		"    if (_coreBlobUrl) return _coreBlobUrl;\n    if (typeof location !== 'undefined' && location.origin) {\n      return location.origin + '/lib/ffmpeg/ffmpeg-core.js';",
		"coreURL",
	);
	swap(
		"    if (typeof location !== 'undefined' && location.origin) {\n      return location.origin + '/lib/ffmpeg/ffmpeg-core.wasm';",
		"    if (assetOrigin()) return assetOrigin() + '/lib/ffmpeg/ffmpeg-core.wasm';\n    if (typeof location !== 'undefined' && location.origin) {\n      return location.origin + '/lib/ffmpeg/ffmpeg-core.wasm';",
		"wasmURL",
	);
	swap(
		"loading = fetchWorkerBlobUrl().then(function (blobUrl) {",
		"loading = fetchWorkerBlobUrl().then(function (blobUrl) {\n      return prepareCore().then(function () { return blobUrl; });\n    }).then(function (blobUrl) {",
		"load",
	);
	return out;
}

async function run() {
	let count = 0;
	for (const rel of ASSET_PATHS) {
		const outRel = `public/${rel}`;
		const dest = join(ROOT, outRel);
		let body = await fetchOrRead(rel);
		if (typeof body === "string") {
			body = Buffer.from(body, "utf8");
		}
		// Binary files (.wasm) must NOT be converted to UTF-8 text — that
		// corrupts bytes that aren't valid UTF-8 sequences (shrinks the file
		// and produces a WASM CompileError at runtime).
		if (rel.endsWith(".wasm")) {
			await writeBuffer(dest, body);
			count++;
			continue;
		}
		let text = body.toString("utf8");
		if (patchFfmpegLocal(rel, outRel)) {
			text = patchFfmpegLocalDiagnostics(text);
			if (!text.includes("location.origin + '/lib/ffmpeg/ffmpeg-core.js'")) {
				text = text.replace(
					`  function coreURL() {\n    return chrome.runtime.getURL('lib/ffmpeg/ffmpeg-core.js');\n  }`,
					`  function coreURL() {\n    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {\n      return chrome.runtime.getURL('lib/ffmpeg/ffmpeg-core.js');\n    }\n    if (typeof location !== 'undefined' && location.origin) {\n      return location.origin + '/lib/ffmpeg/ffmpeg-core.js';\n    }\n    return '/lib/ffmpeg/ffmpeg-core.js';\n  }`,
				);
				text = text.replace(
					`  function wasmURL() {\n    return chrome.runtime.getURL('lib/ffmpeg/ffmpeg-core.wasm');\n  }`,
					`  function wasmURL() {\n    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {\n      return chrome.runtime.getURL('lib/ffmpeg/ffmpeg-core.wasm');\n    }\n    if (typeof location !== 'undefined' && location.origin) {\n      return location.origin + '/lib/ffmpeg/ffmpeg-core.wasm';\n    }\n    return '/lib/ffmpeg/ffmpeg-core.wasm';\n  }`,
				);
			}
			text = patchFfmpegLocalAssetOrigin(text);
		}
		await writeBuffer(dest, text);
		count++;
	}
	for (const { out, url } of NPM_VENDOR) {
		const dest = join(ROOT, out);
		const res = await fetchWithRetry(url, { headers: { Accept: "*/*" } }, url);
		await writeBuffer(dest, Buffer.from(await res.arrayBuffer()));
		count++;
	}
	const versionFile = join(PUBLIC, "shared", ".extension-assets-version");
	// No timestamp: this file is tracked, so a wall-clock line made every `npm run
	// build` dirty the tree. That taught everyone to ignore modified files after a
	// build, which is how a stale patch in this script silently reverted the
	// container-aware splitByStreamCopy in public/shared/ffmpeg-local.js for weeks.
	// Ref and file count are what identify the vendored set; git records the when.
	await writeFile(versionFile, `${REPO}@${REF}\nFiles: ${count}\n`);
	// eslint-disable-next-line no-console
	console.log(`[sync-extension-assets] Wrote ${count} files to public/ (ref ${REF})`);
}

run().catch((e) => {
	console.error(e);
	process.exit(1);
});
