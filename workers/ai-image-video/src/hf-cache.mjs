/**
 * hf-cache.mjs — Serve Hugging Face model files from the baked local mirror.
 *
 * SaladCloud datacenter IPs are intermittently blocked by huggingface.co
 * (`403 Forbidden`), which breaks in-browser model downloads (Kokoro TTS,
 * Whisper STT, GGUF LLMs) mid-job. scripts/fetch-models.mjs bakes those files
 * into `HF_MODELS_DIR` at build time; this module installs a Playwright route
 * on each browser context so requests to
 *
 *   https://huggingface.co/<repo>/resolve/<rev>/<path>
 *
 * are fulfilled from `$HF_MODELS_DIR/<repo>/resolve/<rev>/<path>` — no network,
 * no 403. Files that weren't baked fall through to an optional mirror
 * (`HF_MIRROR_BASE`) and finally to the live network.
 *
 * Large files (GGUFs, flat packs) must NOT be pushed
 * through Playwright's CDP fulfill — that stalls the tab for minutes with no
 * download progress. When a local hit is bigger than LARGE_FILE_BYTES we 307
 * to the public mirror (same HF URL layout, Range + CORS) so Chrome streams
 * it itself. Small JSON/tokenizer assets still use `path` fulfill.
 */

import { stat } from "node:fs/promises";
import { join, extname } from "node:path";

import { cacheToDisk, fetchFromMirror, mirrorBases } from "./model-mirror.mjs";

const MODELS_DIR = process.env.HF_MODELS_DIR || "/data/models";

/** Above this, CDP fulfill is slower/less reliable than a mirror redirect. */
const LARGE_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Playwright's path fulfill base64-encodes the file into one Node string.
 * That string cannot exceed 0x1fffffe8 characters (~512MB), so a 508MB
 * Qwen shard (base64 ~678MB) throws ERR_STRING_TOO_LONG and the fetch
 * never finishes. Those shards 307 to this container's /baked-models
 * stream instead of the public mirror — a datacenter IP would miss the bake.
 */
const PATH_FULFILL_MAX_BYTES = fulfillMaxBytes(process.env);

/**
 * WORKER_FULFILL_MAX_BYTES lowers that line (own-cloud Space/Modal image: 64 MB).
 * Chrome closes the whole DevTools pipe on one message over about 100 MB
 * ("Too large read data is pending … not enough capacity"), and a fulfilled
 * body travels base64, a third larger: Kokoro's 92 MB model closed every page.
 * Unset keeps 400 MB, as every other box has.
 */
export function fulfillMaxBytes(env) {
	const n = Number(env?.WORKER_FULFILL_MAX_BYTES);
	return Number.isFinite(n) && n > 0 ? n : 400_000_000;
}

const QWEN9B_WASM =
	process.env.QWEN9B_WASM ||
	"/opt/models/mlc-wasm/Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm";
const QWEN9B_WASM_RE = /Qwen3\.5-9B-q4f16_1_cs1k-webgpu\.wasm(?:$|\?)/i;

// Only intercept resolvable model files, not the HTML site / API.
const HF_RESOLVE_RE = /^https:\/\/huggingface\.co\/[^?#]+\/resolve\//i;

const CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET,HEAD,OPTIONS",
	"access-control-allow-headers": "*",
	"access-control-expose-headers": "*",
};

const MIME = {
	".json": "application/json",
	".onnx": "application/octet-stream",
	".gguf": "application/octet-stream",
	".bin": "application/octet-stream",
	".txt": "text/plain; charset=utf-8",
	".model": "application/octet-stream",
	".wasm": "application/wasm",
};

function mimeFor(path) {
	return MIME[extname(path).toLowerCase()] || "application/octet-stream";
}

async function exists(p) {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

/**
 * Install the HF cache route on a Playwright BrowserContext. Must be called
 * before the context navigates so early model fetches are intercepted.
 */
export async function installHfCache(context) {
	await context.route(QWEN9B_WASM_RE, async (route) => {
		if (!(await exists(QWEN9B_WASM))) return route.continue();
		const st = await stat(QWEN9B_WASM);
		const headers = {
			...CORS,
			"content-type": "application/wasm",
			"content-length": String(st.size),
			"cache-control": "public, max-age=31536000, immutable",
		};
		if (route.request().method() === "HEAD") {
			return route.fulfill({ status: 200, headers });
		}
		return route.fulfill({ status: 200, headers, path: QWEN9B_WASM });
	});
	await context.route(HF_RESOLVE_RE, async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const method = request.method();

		// CORS preflight (range requests make transformers.js fetches non-simple).
		if (method === "OPTIONS") {
			return route.fulfill({ status: 204, headers: CORS });
		}

		// pathname is /<repo>/resolve/<rev>/<path> — mirror layout on disk.
		const local = join(MODELS_DIR, decodeURIComponent(url.pathname));
		if (await exists(local)) {
			try {
				const st = await stat(local);
				const headers = {
					...CORS,
					"content-type": mimeFor(local),
					"content-length": String(st.size),
					"accept-ranges": "bytes",
					"cache-control": "public, max-age=31536000, immutable",
				};
				// HEAD must not carry a body — some fetch stacks treat that as corrupt.
				if (method === "HEAD") {
					return route.fulfill({ status: 200, headers });
				}
				// path fulfill base64-encodes through CDP and throws
				// ERR_STRING_TOO_LONG past ~400MB. Qwen 9B's 508MB shards and
				// Chatterbox's speech encoder are fetched from this container's
				// own HTTP server instead of a public mirror.
				if (st.size >= PATH_FULFILL_MAX_BYTES) {
					const port = process.env.PORT || "3000";
					return route.fulfill({
						status: 307,
						headers: {
							...CORS,
							location: `http://127.0.0.1:${port}/baked-models${url.pathname}${url.search}`,
						},
					});
				}
				if (st.size >= LARGE_FILE_BYTES) {
					return route.fulfill({ status: 200, headers, path: local });
				}
				// Stream small/medium assets from disk without buffering in Node.
				return route.fulfill({ status: 200, headers, path: local });
			} catch {
				// fall through to mirror/network on a read error
			}
		}

		if (/\.(onnx|onnx_data|gguf)$/i.test(url.pathname)) {
			return route.continue();
		}
		const mirrored = await fetchFromMirror(url.pathname, url.search);
		if (mirrored) {
			await cacheToDisk(local, mirrored.body);
			const headers = {
				...CORS,
				"content-type": mirrored.contentType || mimeFor(url.pathname),
				"content-length": String(mirrored.body.length),
				"accept-ranges": "bytes",
			};
			if (method === "HEAD") {
				return route.fulfill({ status: 200, headers });
			}
			if (mirrored.body.length >= LARGE_FILE_BYTES) {
				const base = mirrorBases()[0];
				if (base) {
					return route.fulfill({
						status: 307,
						headers: {
							...CORS,
							location: `${base}${url.pathname}${url.search}`,
						},
					});
				}
			}
			return route.fulfill({
				status: 200,
				headers,
				body: mirrored.body,
			});
		}

		return route.continue();
	});
}
