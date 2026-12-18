/**
 * editor_compare_media in this tab, or in the 9B editor's Chrome on a box
 * (lib/fleet/editor-vision-fallback.ts), when no GPU box can run /control/compare:
 * the nudity check on each still (it finds no faces, so whether a still has a
 * face is YuNet's answer from the face models below), then face cosine (YuNet + AuraFace from the
 * vision-index worker) and the RGB-histogram body score against the reference, or the first
 * kept still with a face. The rules and the result shape are the box's
 * (lib/media/compare.ts mirrors workers/ai-image-video/src/similarity.mjs and
 * gate-still.mjs); `where: "browser"` says which answered.
 */

import {
	type CompareDiscarded,
	type CompareKept,
	cosine,
	decideSimilarity,
	type GatedStill,
	gateStill,
	HISTOGRAM_SIDE,
	rgbHistogram,
	sortGated,
} from "@/lib/media/compare";
import { fetchMedia } from "./browser-understand";
import type { McpProgress } from "./mcp-relay-client";

interface LoadedStill {
	url: string;
	frame: ImageData;
}

/** The still scaled to 64×64 (aspect dropped, as the box's ffmpeg scale does) for the histogram. */
export async function histogramOf(frame: ImageData): Promise<number[]> {
	const bitmap = await createImageBitmap(frame);
	try {
		const canvas = new OffscreenCanvas(HISTOGRAM_SIDE, HISTOGRAM_SIDE);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Could not create a 2D canvas context.");
		ctx.drawImage(bitmap, 0, 0, HISTOGRAM_SIDE, HISTOGRAM_SIDE);
		return rgbHistogram(ctx.getImageData(0, 0, HISTOGRAM_SIDE, HISTOGRAM_SIDE).data, 4);
	} finally {
		bitmap.close();
	}
}

async function loadStill(src: string): Promise<ImageData> {
	const { isImageFile, openImage, openVideo } = await import("./browser-vision-index/client");
	const blob = await fetchMedia(src);
	const source = isImageFile(undefined, src, blob) ? await openImage(blob) : await openVideo(blob);
	try {
		return await source.frameAt(0);
	} finally {
		source.dispose();
	}
}

/** The largest face's AuraFace embedding, or null when the still has none. */
async function faceEmbedding(frame: ImageData): Promise<number[] | null> {
	const { embedStillFaces } = await import("./browser-vision-index/client");
	const faces = await embedStillFaces(frame);
	if (faces.length === 0) return null;
	const largest = faces.reduce((a, b) => (b.box.width * b.box.height > a.box.width * a.box.height ? b : a));
	return Array.from(largest.embedding);
}

/** The editor_compare_media job in this tab. Same args as /control/compare. */
export async function compareMediaInTab(args: Record<string, unknown>, onProgress: McpProgress, signal?: AbortSignal): Promise<unknown> {
	const images = Array.isArray(args.images) ? (args.images as unknown[]).filter((u): u is string => typeof u === "string" && u.trim() !== "") : [];
	if (images.length === 0) throw new Error("images must be a non-empty array of URLs");
	const referenceImage = typeof args.referenceImage === "string" && args.referenceImage.trim() ? args.referenceImage.trim() : null;
	const minFace = typeof args.minFaceSimilarity === "number" ? args.minFaceSimilarity : null;
	const minBody = typeof args.minBodySimilarity === "number" ? args.minBodySimilarity : null;
	const requireFace = args.requireFace !== false;
	const level = args.strict === true ? "strict" : "default";

	const { detectNudenetInTab } = await import("./browser-nudenet/client");
	const kept: CompareKept[] = [];
	const discarded: CompareDiscarded[] = [];

	let reference: { face: number[] | null; histogram: number[] } | null = null;
	if (referenceImage) {
		onProgress({ phase: "download", message: "Reading the reference", progress: 5 });
		const frame = await loadStill(referenceImage);
		reference = { face: await faceEmbedding(frame), histogram: await histogramOf(frame) };
	}

	for (let i = 0; i < images.length; i++) {
		if (signal?.aborted) throw new Error("Stopped");
		const url = images[i];
		onProgress({ phase: "frames", message: `Scoring picture ${i + 1} of ${images.length}`, progress: 10 + Math.round((i / images.length) * 80) });
		const still: LoadedStill = { url, frame: await loadStill(url) };
		const bitmap = await createImageBitmap(still.frame);
		let checked: Awaited<ReturnType<typeof detectNudenetInTab>>;
		try {
			checked = await detectNudenetInTab(bitmap, { level });
		} finally {
			bitmap.close();
		}
		// A nude still is discarded without looking for a face.
		const candidateFace = checked.pass ? await faceEmbedding(still.frame) : null;
		const nude = { ...checked, hasFace: candidateFace !== null };
		const gated = gateStill(nude, { requireFace, hasReference: reference !== null });
		if (gated) {
			sortGated(url, gated, kept, discarded);
			if (gated.keep && gated.useAsReference && reference === null) {
				reference = { face: candidateFace, histogram: await histogramOf(still.frame) };
			}
			continue;
		}
		const ref = reference as { face: number[] | null; histogram: number[] };
		const face = candidateFace && ref.face ? cosine(candidateFace, ref.face) : null;
		const body = cosine(await histogramOf(still.frame), ref.histogram);
		const decision = decideSimilarity({ face, body, minFace, minBody, requireFace });
		const scored: GatedStill = { ...decision, nsfw: nude.nsfw, hasFace: nude.hasFace };
		sortGated(url, scored, kept, discarded);
	}
	return { ok: true, kept, discarded, where: "browser" };
}
