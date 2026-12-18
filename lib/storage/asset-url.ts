/**
 * Cache-busting for public/ assets that are loaded by literal path.
 *
 * Webpack chunks carry a content hash, so a new deploy changes their URL and
 * the CDN entry for the old one is simply never requested again. Files we hand
 * off to `new Worker()` or inject as <script> — /wllama/llm-worker.js,
 * /shared/ffmpeg-local.js, /cfs-web/cfs-web-ai.js — keep the same URL forever
 * while being served under a long-lived Cache-Control, so a cached copy
 * outlives the deploy that replaced it and no reload can dislodge it (the
 * cache key is the URL). Appending a per-build token changes that key.
 */
const ASSET_VERSION = process.env.PUBLIC_ASSET_VERSION || "dev";

export function versionedAsset(path: string): string {
	return `${path}${path.includes("?") ? "&" : "?"}v=${ASSET_VERSION}`;
}

/**
 * Where the heavy files under public/ come from (PUBLIC_ASSET_ORIGIN,
 * unset = this app's own address). The rules are in the core file; this is
 * the name app code imports them by.
 */
export {
	absoluteAssetUrl,
	assetOrigin,
	assetUrl,
	publishAssetOrigin,
	withAssetOrigin,
} from "@actioneditor/core/utils/asset-origin";
