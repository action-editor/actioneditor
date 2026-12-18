/**
 * Face box for the footage under a timeline second, as canvas fractions,
 * through the shared face-detector provider. Cached per clip and tenth of a
 * second; null when the frame has no face or nothing can be decoded here.
 *
 * The box is in the *frame's* fractions, which is the canvas's fractions when
 * the footage fills the canvas (the common talking-head case). A PiP'd footage
 * clip would need its fit box applied; the rest layer treats the answer as a
 * hint, so a slightly off box costs a worse rest, not a crash.
 */

import type { FaceBox } from "@/lib/template/components/motion";
import { useProjectStore } from "../../stores/project-store";
import { footageClipAt } from "./editor-clips";

type Detector = Awaited<
	ReturnType<
		typeof import("@actioneditor/core/ai/face-detector-provider").createFaceDetector
	>
>;
type FrameSource = Awaited<
	ReturnType<
		typeof import("../../services/motion-tracking-frames").createClipFrameSource
	>
>;

let detector: Promise<Detector> | null = null;
const frameSources = new Map<string, Promise<FrameSource>>();
const results = new Map<string, Promise<FaceBox | null>>();

function getDetector(): Promise<Detector> {
	if (!detector) {
		detector = import("@actioneditor/core/ai/face-detector-provider").then((m) =>
			m.createFaceDetector(),
		);
		detector.catch(() => {
			detector = null;
		});
	}
	return detector;
}

function getFrameSource(clipId: string): Promise<FrameSource> {
	let src = frameSources.get(clipId);
	if (!src) {
		// One decoder per footage clip, and at most two alive: a long session that
		// asks for faces across a dozen clips should not hold a dozen <video>s.
		if (frameSources.size >= 2) {
			const [oldest] = frameSources.keys();
			frameSources.get(oldest)?.then((s) => s.dispose()).catch(() => {});
			frameSources.delete(oldest);
		}
		src = import("../../services/motion-tracking-frames").then((m) =>
			m.createClipFrameSource(clipId),
		);
		src.catch(() => frameSources.delete(clipId));
		frameSources.set(clipId, src);
	}
	return src;
}

async function bitmapFromImage(mediaId: string): Promise<ImageBitmap | null> {
	const media = useProjectStore.getState().getMediaItem(mediaId);
	if (!media) return null;
	try {
		if (media.blob) return await createImageBitmap(media.blob);
		if (media.originalUrl) {
			const res = await fetch(media.originalUrl, { credentials: "omit" });
			if (!res.ok) return null;
			return await createImageBitmap(await res.blob());
		}
	} catch {
		return null;
	}
	return null;
}

async function detectIn(bitmap: ImageBitmap): Promise<FaceBox | null> {
	const d = await getDetector();
	const faces = await d.detect(bitmap);
	if (faces.length === 0) return null;
	// The largest face is the presenter; a background face should not move the rest.
	const best = faces.reduce((a, b) =>
		b.width * b.height > a.width * a.height ? b : a,
	);
	const W = Math.max(1, bitmap.width);
	const H = Math.max(1, bitmap.height);
	return {
		x: Math.max(0, best.x / W),
		y: Math.max(0, best.y / H),
		w: Math.min(1, best.width / W),
		h: Math.min(1, best.height / H),
	};
}

async function detectAt(timelineSec: number): Promise<FaceBox | null> {
	if (typeof createImageBitmap !== "function") return null;
	const footage = footageClipAt(timelineSec);
	if (!footage?.mediaId) return null;
	if (footage.mediaType === "image") {
		const bitmap = await bitmapFromImage(footage.mediaId);
		if (!bitmap) return null;
		try {
			return await detectIn(bitmap);
		} finally {
			bitmap.close();
		}
	}
	if (footage.mediaType !== "video") return null;
	const source = await getFrameSource(footage.id);
	const frame = Math.max(
		0,
		Math.min(
			source.frameCount - 1,
			Math.round((timelineSec - footage.startTime) * source.frameRate),
		),
	);
	const pixels = await source.getFrame(frame);
	if (!pixels) return null;
	const image = new ImageData(pixels.width, pixels.height);
	image.data.set(pixels.data);
	const bitmap = await createImageBitmap(image);
	try {
		return await detectIn(bitmap);
	} finally {
		bitmap.close();
	}
}

export async function faceBoxAt(timelineSec: number): Promise<FaceBox | null> {
	const footage = footageClipAt(timelineSec);
	if (!footage) return null;
	const key = `${footage.id}:${(Math.round(timelineSec * 10) / 10).toFixed(1)}`;
	let pending = results.get(key);
	if (!pending) {
		pending = detectAt(timelineSec).catch(() => null);
		results.set(key, pending);
	}
	return pending;
}

/** Forget cached boxes and decoders (project switch, tests). */
export function resetFaceBoxCache(): void {
	results.clear();
	for (const src of frameSources.values())
		src.then((s) => s.dispose()).catch(() => {});
	frameSources.clear();
}
