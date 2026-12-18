/**
 * matting-service.ts — Shared, capability-aware background matting.
 *
 * One matting ladder used by BOTH the uploaded-character cutout
 * (`video-template/cutout.ts`) and the editor's video background removal, so a
 * still and a video frame are cut out by the same model:
 *   1. MediaPipe selfie segmenter (Apache-2.0, ~244KB, self-hosted, real-time).
 *   2. The luminance/saturation heuristic (always available, low accuracy).
 *
 * Both stills ({@link matteImageToPng}) and video frames ({@link matteFrame}) now
 * go through the model. Previously only stills attempted ML, and even then the
 * two ML rungs were unreachable: the primary was `@imgly/background-removal`,
 * which is not a dependency of this project, so its dynamic import always threw
 * and was swallowed; the second was `briaai/RMBG-1.4`, whose weights are gated
 * and licensed for non-commercial use only, so they cannot be shipped here
 * regardless. Every caller silently landed on the heuristic while
 * `method: "imgly"` remained in the public type.
 *
 * The returned {@link MatteResult.method} says which rung actually ran, so
 * callers can tell the user when they got the low-accuracy path.
 */

import type { SegmentationMethod } from "@/packages/actioneditor-core/src/ai/segmentation-provider";

export type MattingMethod = SegmentationMethod;

export interface MattingCapability {
	/** A real segmentation model is expected to load. */
	allowMl: boolean;
	hasWebGpu: boolean;
}

export async function getMattingCapability(): Promise<MattingCapability> {
	const hasWebGpu =
		typeof navigator !== "undefined" && !!(navigator as { gpu?: unknown }).gpu;
	try {
		const { getDeviceProfile } = await import(
			"@/packages/actioneditor-core/src/device/device-capabilities"
		);
		const profile = await getDeviceProfile();
		// The segmenter is small and has a CPU delegate, so unlike the old
		// several-hundred-MB ML rungs it's worth attempting on low-tier devices too.
		return { allowMl: profile.overallTier !== "low" || hasWebGpu, hasWebGpu };
	} catch {
		return { allowMl: true, hasWebGpu };
	}
}

async function toBlob(source: Blob | string): Promise<Blob> {
	if (typeof source !== "string") return source;
	const res = await fetch(source, { credentials: "omit" });
	if (!res.ok) throw new Error(`Failed to fetch image: ${res.status}`);
	return res.blob();
}

async function blobToBitmap(blob: Blob): Promise<ImageBitmap> {
	return createImageBitmap(blob);
}

export function bitmapToPngBlob(bitmap: ImageBitmap): Promise<Blob> {
	const canvas =
		typeof OffscreenCanvas !== "undefined"
			? new OffscreenCanvas(bitmap.width, bitmap.height)
			: Object.assign(document.createElement("canvas"), {
					width: bitmap.width,
					height: bitmap.height,
				});
	const ctx = (canvas as OffscreenCanvas | HTMLCanvasElement).getContext(
		"2d",
	) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
	ctx.drawImage(bitmap, 0, 0);
	if (canvas instanceof OffscreenCanvas)
		return canvas.convertToBlob({ type: "image/png" });
	return new Promise((resolve, reject) =>
		(canvas as HTMLCanvasElement).toBlob(
			(b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
			"image/png",
		),
	);
}

// ─── Shared matting engine ────────────────────────────────────────────────────

let sharedEngine:
	| import("@/packages/actioneditor-core/src/ai/background-removal-engine").BackgroundRemovalEngine
	| null = null;

async function getEngine() {
	if (sharedEngine) return sharedEngine;
	const { BackgroundRemovalEngine } = await import(
		"@/packages/actioneditor-core/src/ai/background-removal-engine"
	);
	const engine = new BackgroundRemovalEngine();
	await engine.initialize();
	sharedEngine = engine;
	return engine;
}

export interface MatteFrameResult {
	frame: ImageBitmap;
	method: MattingMethod | null;
}

/**
 * Matte a single video frame to transparency.
 *
 * Returns the input frame unchanged (with `method: null`) if matting fails, so a
 * render never dies on one bad frame.
 */
export async function matteFrameWithMethod(
	frame: ImageBitmap,
	clipId = "matte",
	threshold = 0.7,
): Promise<MatteFrameResult> {
	try {
		const engine = await getEngine();
		engine.setSettings(clipId, {
			enabled: true,
			mode: "transparent",
			threshold,
		});
		const out = await engine.processFrame(
			clipId,
			frame,
			frame.width,
			frame.height,
		);
		return { frame: out, method: engine.getLastMethod() };
	} catch (err) {
		console.warn("[matting] frame matte failed; passthrough:", err);
		return { frame, method: null };
	}
}

/** Convenience wrapper for callers that only want the frame. */
export async function matteFrame(
	frame: ImageBitmap,
	clipId = "matte",
): Promise<ImageBitmap> {
	return (await matteFrameWithMethod(frame, clipId)).frame;
}

// ─── Public still API ─────────────────────────────────────────────────────────

export interface MatteResult {
	blob: Blob;
	width: number;
	height: number;
	method: MattingMethod;
}

/**
 * Produce a transparent (alpha) PNG matte of the subject in a still image.
 * Returns null only when matting fails outright.
 *
 * `allowMl` is accepted for compatibility but no longer gates much: the
 * segmenter is small enough to attempt everywhere, and passing `false` forces
 * the heuristic.
 */
export async function matteImageToPng(
	source: Blob | string,
	opts: { allowMl?: boolean } = {},
): Promise<MatteResult | null> {
	const allowMl = opts.allowMl ?? (await getMattingCapability()).allowMl;
	const inputBlob = await toBlob(source);

	try {
		const bmp = await blobToBitmap(inputBlob);

		if (!allowMl) {
			const { HeuristicSegmentationProvider } = await import(
				"@/packages/actioneditor-core/src/ai/segmentation-provider"
			);
			const provider = new HeuristicSegmentationProvider();
			await provider.initialize();
			const mask = await provider.segment(bmp, 0.7);
			const blob = await applyMaskToPng(bmp, mask);
			return {
				blob,
				width: bmp.width,
				height: bmp.height,
				method: mask.method,
			};
		}

		const { frame, method } = await matteFrameWithMethod(bmp, "matte-still");
		if (!method) return null;
		const blob = await bitmapToPngBlob(frame);
		return { blob, width: frame.width, height: frame.height, method };
	} catch (err) {
		console.warn("[matting] still matte failed:", err);
		return null;
	}
}

/** Composite a raw segmentation mask onto an image's alpha channel. */
async function applyMaskToPng(
	bmp: ImageBitmap,
	mask: { alpha: Uint8ClampedArray; width: number; height: number },
): Promise<Blob> {
	const canvas =
		typeof OffscreenCanvas !== "undefined"
			? new OffscreenCanvas(bmp.width, bmp.height)
			: Object.assign(document.createElement("canvas"), {
					width: bmp.width,
					height: bmp.height,
				});
	const ctx = (canvas as OffscreenCanvas | HTMLCanvasElement).getContext(
		"2d",
	) as OffscreenCanvasRenderingContext2D;
	ctx.drawImage(bmp, 0, 0);

	const data = ctx.getImageData(0, 0, bmp.width, bmp.height);
	const scaleX = mask.width / bmp.width;
	const scaleY = mask.height / bmp.height;
	for (let y = 0; y < bmp.height; y++) {
		const my = Math.min(mask.height - 1, Math.floor(y * scaleY));
		for (let x = 0; x < bmp.width; x++) {
			const mx = Math.min(mask.width - 1, Math.floor(x * scaleX));
			data.data[(y * bmp.width + x) * 4 + 3] = mask.alpha[my * mask.width + mx];
		}
	}
	ctx.putImageData(data, 0, 0);

	if (canvas instanceof OffscreenCanvas)
		return canvas.convertToBlob({ type: "image/png" });
	return new Promise((resolve, reject) =>
		(canvas as HTMLCanvasElement).toBlob(
			(b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
			"image/png",
		),
	);
}
