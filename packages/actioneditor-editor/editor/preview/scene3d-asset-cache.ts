/**
 * scene3d-asset-cache.ts — fetch GLB/VRM bytes once per URL.
 *
 * Two clips pointing at the same file must pose independently, so the parse is
 * per instance; only the download is shared. Nothing here is baked — this is
 * the 3D equivalent of decoding a still image once and drawing it every frame.
 */

import type { Object3DClip } from "@actioneditor/core";
import { useProjectStore } from "../../stores/project-store";
import { resolveModelUrl } from "./character-instance";

const buffers = new Map<string, Promise<ArrayBuffer>>();

/** Object URLs minted for library blobs, so a model is not re-wrapped per frame. */
const blobUrls = new Map<string, string>();

/**
 * Where a clip's model actually lives.
 *
 * A `url` is used as-is. A `mediaId` is looked up in the media library, which
 * is the durable path: the bytes are saved with the project, so a template
 * still renders after the URL it was imported from goes away.
 */
export function resolveObjectSourceUrl(
	source: Object3DClip["source"],
): string | null {
	if (source.kind === "primitive") return null;
	if (source.url) return source.url;
	if (!source.mediaId) return null;

	const cached = blobUrls.get(source.mediaId);
	if (cached) return cached;

	const item = useProjectStore.getState().getMediaItem(source.mediaId);
	if (!item) return null;

	if (item.blob) {
		const objectUrl = URL.createObjectURL(item.blob);
		blobUrls.set(source.mediaId, objectUrl);
		return objectUrl;
	}
	return item.originalUrl ?? null;
}

export function fetchModelBuffer(url: string): Promise<ArrayBuffer> {
	const cached = buffers.get(url);
	if (cached) return cached;

	const pending = (async () => {
		const response = await fetch(resolveModelUrl(url));
		if (!response.ok) {
			throw new Error(`Failed to fetch model ${url}: ${response.status}`);
		}
		return response.arrayBuffer();
	})();

	buffers.set(url, pending);
	// A failed fetch must not be cached, or a retry after the network recovers
	// keeps returning the same rejection.
	pending.catch(() => buffers.delete(url));
	return pending;
}

export function clearModelBufferCache(): void {
	buffers.clear();
	for (const url of blobUrls.values()) URL.revokeObjectURL(url);
	blobUrls.clear();
}
