/**
 * Index text for one clip, in the shape the reframe engine takes.
 * Browser side: reads /api/source-vision/text-regions with the user cookie.
 */

import type { IndexedTextRegion } from "@actioneditor/core/ai/auto-reframe-engine";
import type { StoredTextRegion } from "./text-regions";

/** Single-still rows are 2s apart, so read one still past each end of the clip. */
const EDGE_SEC = 2;

/** Above this share of clipped keyframes, a reframed variant renders zoomed out. */
export const TEXT_CLIPPED_ZOOM_OUT = 0.1;

/**
 * A line in one place this long is set text (a sign, a backdrop, a watermark).
 * Titles and captions come and go sooner.
 */
export const SET_TEXT_MIN_SEC = 15;

export function toIndexedTextRegions(
	regions: StoredTextRegion[],
	opts: { startSec: number; videoWidth: number; videoHeight: number },
): IndexedTextRegion[] {
	const out: IndexedTextRegion[] = [];
	for (const r of regions) {
		if (!(r.frameWidth > 0) || !(r.frameHeight > 0)) continue;
		const sx = opts.videoWidth / r.frameWidth;
		const sy = opts.videoHeight / r.frameHeight;
		const span = r.tEndSec != null && Number.isFinite(r.tEndSec);
		out.push({
			time: r.tSec - opts.startSec,
			...(span ? { endTime: (r.tEndSec as number) - opts.startSec } : {}),
			x: r.x * sx,
			y: r.y * sy,
			width: r.width * sx,
			height: r.height * sy,
			confidence: r.score,
			...(span ? { persistent: (r.tEndSec as number) - r.tSec >= SET_TEXT_MIN_SEC } : {}),
		});
	}
	return out;
}

/**
 * Index text for a clip window. Undefined when the source is not indexed or
 * the read fails, so the caller keeps the edge heuristic. An empty array means
 * the index saw no text, which is an answer.
 */
export async function fetchIndexedTextForClip(opts: {
	provider?: string;
	fileId?: string;
	startSec: number;
	endSec: number;
	videoWidth: number;
	videoHeight: number;
}): Promise<IndexedTextRegion[] | undefined> {
	if (!opts.provider || !opts.fileId) return undefined;
	// A file from This computer: its index is in this browser.
	if (opts.provider === "Local") {
		try {
			const { localTextRegions } = await import("@/packages/actioneditor-editor/services/local-vision");
			const body = await localTextRegions(opts.fileId, opts.startSec - EDGE_SEC, opts.endSec + EDGE_SEC);
			if (!body.indexed) return undefined;
			return toIndexedTextRegions(body.regions, opts);
		} catch {
			return undefined;
		}
	}
	const qs = new URLSearchParams({
		provider: opts.provider,
		fileId: opts.fileId,
		from: String(Math.max(0, opts.startSec - EDGE_SEC)),
		to: String(opts.endSec + EDGE_SEC),
	});
	try {
		const res = await fetch(`/api/source-vision/text-regions?${qs}`, {
			credentials: "include",
		});
		if (!res.ok) return undefined;
		const body = (await res.json()) as { indexed?: boolean; regions?: StoredTextRegion[] };
		if (!body.indexed) return undefined;
		return toIndexedTextRegions(body.regions ?? [], opts);
	} catch {
		return undefined;
	}
}
