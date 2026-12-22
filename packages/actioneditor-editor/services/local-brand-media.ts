"use client";

/**
 * A brand guide's logo and watermark for a guest (and so the Claude artifact
 * and the desktop app's bundled copy): the image stays in this browser's
 * media store, named `local://<id>` in the guide, instead of going to our
 * storage, which a guest cannot use and the artifact cannot reach.
 *
 * The `local://` src is the same scheme a template saved on this device uses,
 * so a generation that stamps the logo into a template (lib/template/
 * components/compose.ts) needs nothing more: the template resolves it on open.
 * The blobs are filed under one project id of their own, so no template's
 * cleanup or orphan sweep frees them (stores/project-store/helpers.ts asks
 * `brandMediaBlobIds` too), and a pipeline zip carries them
 * (services/pipeline-transfer.ts).
 */

import { localMediaIdOf, localMediaUrl } from "@/lib/editor/session";
import type { BrandAsset } from "@/lib/pipeline/brand-guide";
import { loadMediaBlob, loadProjectMedia, saveMediaBlob } from "./media-storage";

/** The media store's project id for brand images. Never a template id. */
export const BRAND_MEDIA_PROJECT = "brand-guide";

function newBrandMediaId(): string {
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `brand_${rand}`;
}

/** Keep an image in this browser for a brand guide, under a new `local://` address. */
export async function saveBrandImage(blob: Blob, opts: { name?: string } = {}): Promise<BrandAsset> {
	const id = newBrandMediaId();
	const contentType = blob.type || undefined;
	// The facts are measured when a template that uses it opens.
	await saveMediaBlob(BRAND_MEDIA_PROJECT, id, blob, {
		duration: 0,
		width: 0,
		height: 0,
		frameRate: 0,
		codec: "",
		sampleRate: 0,
		channels: 0,
		fileSize: blob.size,
	});
	return { url: localMediaUrl(id), ...(opts.name ? { name: opts.name } : {}), ...(contentType ? { contentType } : {}) };
}

/** The image a brand guide's `local://` src names, or null when it is not in this browser. */
export function loadBrandImage(url: string): Promise<Blob | null> {
	const id = localMediaIdOf(url);
	return id ? loadMediaBlob(id).catch(() => null) : Promise.resolve(null);
}

/** Every brand image kept in this browser. Null when the store cannot be read: then none may be freed. */
export async function brandMediaBlobIds(): Promise<string[] | null> {
	try {
		return (await loadProjectMedia(BRAND_MEDIA_PROJECT)).map((r) => r.id);
	} catch {
		return null;
	}
}

/** What an <img> can show for a brand image (services/local-media-src.ts). */
export { useLocalMediaSrc as useBrandImageSrc } from "./local-media-src";
