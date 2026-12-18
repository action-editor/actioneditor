/**
 * Where a Lottie clip's animation comes from, and so what a save has to keep.
 *
 * A clip draws its inline document first, then the media library item its
 * `mediaId` names, then its `url` (packages/actioneditor-editor/editor/preview/
 * lottie-renderer.ts). A save carries the document only when nothing else will
 * bring it back on open (lib/editor/ext-sync.ts withoutRedundantLottieJson):
 * a URL that lasts does, and a media id does not. No library item holds a
 * Lottie: an import takes video, sound, pictures and 3D models, and a Lottie
 * file from this computer or from Sources goes straight onto a clip as its
 * document. So a clip made from a media id reads the document when it is made,
 * or is not made.
 */

/**
 * A Lottie URL an open can fetch again: absolute, protocol-relative, a path on
 * this site, or the document itself as `data:`, the set the motion recipes read
 * as a URL (lib/template/components/graphics-recipes.ts). Not `blob:`, which
 * dies with the tab, nor `local://`, which the renderer cannot fetch.
 */
export function isLottieUrlThatLasts(url: unknown): url is string {
	return typeof url === "string" && /^(https?:|data:|\/)/i.test(url.trim());
}

/** A Bodymovin document: the frame rate, the out point and the layers a Lottie player draws. */
export function isLottieDocument(json: unknown): json is Record<string, unknown> {
	if (!json || typeof json !== "object" || Array.isArray(json)) return false;
	const doc = json as { fr?: unknown; op?: unknown; layers?: unknown };
	return typeof doc.fr === "number" && typeof doc.op === "number" && Array.isArray(doc.layers);
}

export interface LottieSourceRequest {
	animationJson?: unknown;
	url?: string;
	mediaId?: string;
}

export interface LottieSource {
	animationJson?: Record<string, unknown>;
	url?: string;
	mediaId?: string;
}

/** The media library item fields the renderer reads a document from. */
export interface LottieItemLike {
	blob?: Blob | null;
	originalUrl?: string | null;
}

async function fetchJson(url: string): Promise<unknown> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

/**
 * What a new Lottie clip is made from, or null when nothing names a document.
 *
 * A document given inline, or a URL that lasts, is taken as it is (the URL is
 * fetched when the clip is drawn, and is all a save keeps). Otherwise the
 * document is read now and kept inline, so a save carries it: from the media
 * library item the id names (its bytes, else its address) or from a URL that
 * will not fetch after a reload. An item address that lasts becomes the
 * clip's URL. Null when none of them is a Lottie document: a clip made from a
 * media id that names nothing drew nothing, then or after a reopen.
 */
export async function lottieSourceForNewClip(
	params: LottieSourceRequest,
	getMediaItem: (id: string) => LottieItemLike | null | undefined,
	read: (url: string) => Promise<unknown> = fetchJson,
): Promise<LottieSource | null> {
	const url = typeof params.url === "string" && params.url.trim() ? params.url.trim() : undefined;
	const mediaId = typeof params.mediaId === "string" && params.mediaId.trim() ? params.mediaId.trim() : undefined;
	const ids = { ...(mediaId ? { mediaId } : {}), ...(url ? { url } : {}) };
	if (params.animationJson && typeof params.animationJson === "object") {
		return { ...ids, animationJson: params.animationJson as Record<string, unknown> };
	}
	if (isLottieUrlThatLasts(url)) return ids;

	const item = mediaId ? getMediaItem(mediaId) : undefined;
	const tries: Array<() => Promise<unknown>> = [];
	if (item?.blob) {
		const blob = item.blob;
		tries.push(async () => JSON.parse(await blob.text()));
	}
	if (item?.originalUrl) {
		const itemUrl = item.originalUrl;
		tries.push(() => read(itemUrl));
	}
	if (url) tries.push(() => read(url));
	for (const attempt of tries) {
		const json = await attempt().catch(() => null);
		if (!isLottieDocument(json)) continue;
		const lasting = isLottieUrlThatLasts(item?.originalUrl) ? item?.originalUrl : undefined;
		return { ...ids, ...(lasting && !url ? { url: lasting } : {}), animationJson: json };
	}
	return null;
}
