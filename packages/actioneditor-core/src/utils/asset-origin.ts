/**
 * Where the heavy files under public/ are served from.
 *
 * Unset (every deployment until now), they come from the app's own address,
 * exactly as before. Set PUBLIC_ASSET_ORIGIN and the libraries, wasm
 * builds, models and large images load from that address instead, so a build
 * for a host with a size limit can leave those folders out
 * (scripts/tanstack/asset-split.json lists which). The value may carry a path:
 * `https://files.example.com/action-editor/2026-12-01`.
 *
 * The address must answer every file with `Access-Control-Allow-Origin` and
 * `.wasm` as `application/wasm`: everything here is loaded with fetch() or
 * import(), never as a worker's own script (a browser refuses a worker from
 * another origin) and never with importScripts().
 *
 * This file lives in core because core loads such files too. App code imports
 * it through lib/storage/asset-url.ts.
 */
const ASSET_ORIGIN = readAssetOrigin().trim().replace(/\/+$/, "");

/**
 * Next and the Vite builds write `process.env.PUBLIC_ASSET_ORIGIN` into
 * the bundle as a string. A bundle that does not (the browser tests' esbuild
 * bundles, a worker built on its own) has no `process` at all, and reading it
 * at module scope would stop every module that imports this one from loading.
 * The expression stays written out in full so the builds can still replace it.
 */
function readAssetOrigin(): string {
	try {
		return process.env.PUBLIC_ASSET_ORIGIN || "";
	} catch {
		return "";
	}
}

/** "" when the files come from the app's own address. */
export function assetOrigin(): string {
	return ASSET_ORIGIN;
}

/** The app's own origin, in a page or a worker; "" on a server. */
function ownOrigin(): string {
	const scope = globalThis as { location?: { origin?: string } };
	const origin = scope.location?.origin;
	// A page with an opaque origin (a sandboxed frame) reports "null".
	return origin && origin !== "null" ? origin : "";
}

/**
 * A public/ path (`/lib/mediapipe/wasm`) as it should be asked for: unchanged
 * when no asset origin is set, on the asset origin otherwise.
 */
export function assetUrl(path: string): string {
	return ASSET_ORIGIN ? `${ASSET_ORIGIN}${path}` : path;
}

/**
 * The same, always with an origin. For import() and for code inside a worker
 * started from a blob, where a path alone has nothing to resolve against.
 * `origin` is the app's own, for a caller that was handed it.
 */
export function absoluteAssetUrl(path: string, origin?: string): string {
	return ASSET_ORIGIN ? `${ASSET_ORIGIN}${path}` : `${(origin ?? ownOrigin()).replace(/\/+$/, "")}${path}`;
}

/**
 * A worker script of our own under public/ reads where the heavy files are
 * from its address (`?assets=`), since it is not built with the app and cannot
 * read the setting. Unchanged when no asset origin is set.
 */
export function withAssetOrigin(workerUrl: string): string {
	if (!ASSET_ORIGIN) return workerUrl;
	return `${workerUrl}${workerUrl.includes("?") ? "&" : "?"}assets=${encodeURIComponent(ASSET_ORIGIN)}`;
}

/**
 * The scripts under public/ that run in the page (cfs-web-ai.js,
 * ffmpeg-local.js) read the asset origin from this global. Call before
 * loading one. Does nothing when no asset origin is set.
 */
export function publishAssetOrigin(): void {
	if (!ASSET_ORIGIN) return;
	(globalThis as { __AE_ASSET_ORIGIN__?: string }).__AE_ASSET_ORIGIN__ = ASSET_ORIGIN;
}
