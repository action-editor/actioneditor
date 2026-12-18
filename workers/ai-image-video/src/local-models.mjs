/**
 * local-models.mjs — Serve the baked browser-AI packs for same-origin requests.
 *
 * The talking-portrait loaders do not fetch from Hugging Face. They ask
 * their own origin for `{origin}/models/<pack>/<filename>`, with the filename
 * flat. Baking the Hugging Face repo therefore does nothing on its own: the
 * files land under `joyvasa/` and `liveportrait-webgpu/`, the runtime asks for a
 * URL that was never mirrored, `resolvePackKind` probes and finds nothing, and
 * the feature reports that no model pack is installed. The bake looked fine —
 * every download succeeded — which is why this went unnoticed.
 *
 * scripts/fetch-models.mjs mirrors each pack into `$HF_MODELS_DIR/_packs/<pack>/`
 * with flat filenames; this route serves that directory. Nothing to configure:
 * in particular it avoids PUBLIC_TALKING_PORTRAIT_MODEL_BASE, which is
 * baked into the app bundle at Vercel build time and so is not something the
 * worker can set.
 *
 * A miss is not the end: the bake writes `_packs/manifest.json` mapping each flat
 * filename back to the repo path it came from, so a pack that wasn't baked can
 * still be pulled through the shared mirror and cached onto local disk. That
 * matters because these URLs have no other source — the app's own origin does not
 * host the weights, so before the manifest existed an unbaked pack meant
 * `resolvePackKind` probed, missed, and reported "no model pack installed" with
 * no way to recover. With it, leaving the 0.95GB portrait pack out of the image
 * costs a slow first use instead of the feature.
 *
 * Only after the mirror also misses does it fall through to the network, so an
 * app that really does host its own weights keeps working.
 */

import { readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { cacheToDisk, fetchFromMirror, mirrorBases } from "./model-mirror.mjs";

const MODELS_DIR = process.env.HF_MODELS_DIR || "/data/models";

/** CDP fulfill of multi-GB pack files stalls the tab; redirect to the mirror. */
const LARGE_FILE_BYTES = 32 * 1024 * 1024;

/** Packs mirrored flat by the bake, keyed by the URL segment the app requests. */
export const LOCAL_PACKS = ["browser-talking-portrait"];

/** `/models/<pack>/<file>` on any origin. */
const PACK_URL_RE = new RegExp(
	`/models/(${LOCAL_PACKS.join("|")})/([^/?#]+)(?:[?#].*)?$`,
	"i",
);

const MIME = {
	".json": "application/json",
	".onnx": "application/octet-stream",
	".bin": "application/octet-stream",
	".txt": "text/plain; charset=utf-8",
};

const CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET,HEAD,OPTIONS",
	"access-control-allow-headers": "*",
	"access-control-expose-headers": "*",
};

/**
 * Resolve a pack-relative filename to its baked path, or null.
 *
 * Exported so the build-time verifier can resolve exactly what the runtime will,
 * rather than asserting against a path it computed a second time.
 */
export function resolvePackFile(pack, file) {
	if (!LOCAL_PACKS.includes(pack)) return null;
	// basename defeats any `..` in the URL; these names come off the wire.
	return join(MODELS_DIR, "_packs", pack, basename(file));
}

export async function packFileExists(pack, file) {
	const path = resolvePackFile(pack, file);
	if (!path) return false;
	try {
		const info = await stat(path);
		return info.isFile() && info.size > 0;
	} catch {
		return false;
	}
}

/** Written by scripts/fetch-models.mjs, whether or not it baked the packs. */
export const MANIFEST_PATH = join(MODELS_DIR, "_packs", "manifest.json");

let manifestPromise;

function loadManifest() {
	// Read once per process: it is small, immutable, and every pack miss wants it.
	if (!manifestPromise) {
		manifestPromise = readFile(MANIFEST_PATH, "utf8")
			.then((raw) => JSON.parse(raw))
			.catch(() => ({}));
	}
	return manifestPromise;
}

/**
 * The Hugging Face pathname a flat pack file was flattened from, or null.
 *
 * Flattening is lossy (a file under a folder becomes a bare name), so the mapping cannot be recomputed from the filename and has
 * to be read back from the manifest the bake recorded.
 */
export async function hfPathForPackFile(pack, file) {
	if (!LOCAL_PACKS.includes(pack)) return null;
	const manifest = await loadManifest();
	const entry = manifest[pack];
	const path = entry?.files?.[basename(file)];
	if (!entry?.repo || !entry?.revision || !path) return null;
	return `/${entry.repo}/resolve/${entry.revision}/${path}`;
}

/**
 * Install the pack route on a Playwright BrowserContext. Call before the context
 * navigates, so the first probe is intercepted.
 */
export async function installLocalModels(context) {
	await context.route(PACK_URL_RE, async (route) => {
		const request = route.request();
		const match = PACK_URL_RE.exec(new URL(request.url()).pathname);
		if (!match) return route.continue();

		if (request.method() === "OPTIONS") {
			return route.fulfill({ status: 204, headers: CORS });
		}

		const pack = match[1];
		const file = decodeURIComponent(match[2]);
		const path = resolvePackFile(pack, file);
		if (!path) return route.continue();

		let body;
		try {
			body = await readFile(path);
		} catch {
			// Not baked — try the mirror before giving up, and cache what comes back
			// so the rest of this pack's probes and the job itself read from disk.
			//
			// A HEAD pays for the whole file rather than asking the mirror for
			// headers only. That is deliberate: resolvePackKind HEADs every file in
			// the pack before it will offer the feature, so the download has to
			// happen at probe time regardless, and doing it here means the GET that
			// follows is instant instead of downloading a second time.
			const hfPath = await hfPathForPackFile(pack, file);
			const mirrored = hfPath ? await fetchFromMirror(hfPath) : null;
			if (!mirrored) {
				// Falling through matters: an app that hosts its own weights must keep
				// working, and a 404 here would look like a corrupt pack.
				return route.continue();
			}
			await cacheToDisk(path, mirrored.body);
			body = mirrored.body;
		}

		// resolvePackKind probes with HEAD before downloading anything, and a HEAD
		// that returns a body is a protocol error some fetch stacks reject.
		const headers = {
			...CORS,
			"content-type": MIME[extname(path).toLowerCase()] || "application/octet-stream",
			"content-length": String(body.length),
			"accept-ranges": "bytes",
			"cache-control": "public, max-age=31536000, immutable",
		};
		if (request.method() === "HEAD") {
			return route.fulfill({ status: 200, headers });
		}
		// Multi-GB CDP fulfills hang neural loads; hand Chrome the public mirror.
		if (body.length >= LARGE_FILE_BYTES) {
			const hfPath = await hfPathForPackFile(pack, file);
			const base = mirrorBases()[0];
			if (hfPath && base) {
				return route.fulfill({
					status: 307,
					headers: { ...CORS, location: `${base}${hfPath}` },
				});
			}
		}
		return route.fulfill({ status: 200, headers, body });
	});
}
