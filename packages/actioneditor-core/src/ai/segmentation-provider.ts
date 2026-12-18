import { assetUrl } from "../utils/asset-origin";
import { createProviderRegistry, type ProviderRegistration } from "./provider-registry";

/**
 * segmentation-provider.ts — Person/background segmentation with a real ML
 * backend and an honest fallback.
 *
 * Priority order:
 *   1. MediaPipe ImageSegmenter (selfie segmenter, ~244KB, real-time)
 *   2. Luminance/saturation heuristic (no model, low accuracy)
 *
 * Background removal previously had NO ML path at all: the only mask came from
 * the heuristic in {@link HeuristicSegmentationProvider}, which keeps any pixel
 * that isn't near-black, near-white or near-grey. On ordinary footage that keeps
 * most of the frame, so "remove background" visibly did nothing — and it failed
 * silently, reporting success either way. Callers can now read
 * {@link SegmentationMask.method} and tell the user which one ran.
 *
 * On model choice: `briaai/RMBG-1.4` produces better mattes, but its weights are
 * gated and licensed for non-commercial use only, so they can't be baked into a
 * commercial image or shipped to customers. MediaPipe's selfie segmenter is
 * Apache-2.0, small enough to send to every client, and fast enough to run per
 * frame — which matters because this runs during playback and export, not once.
 * Its trade-off is scope: it segments people, not arbitrary objects.
 */

/** The two built-ins, or the id of a registered provider (`owner/name`). */
export type SegmentationMethod = "mediapipe" | "heuristic" | (string & {});

export interface SegmentationMask {
	/**
	 * Per-pixel foreground confidence, 0..255, one byte per pixel in row-major
	 * order (NOT RGBA). Length is `width * height`.
	 */
	readonly alpha: Uint8ClampedArray;
	readonly width: number;
	readonly height: number;
	readonly method: SegmentationMethod;
}

export interface SegmentationProvider {
	readonly name: SegmentationMethod;
	initialize(): Promise<void>;
	segment(frame: ImageBitmap, threshold: number): Promise<SegmentationMask>;
	dispose(): void;
}

// Self-hosted so segmentation doesn't depend on Google storage at runtime —
// those datacenter fetches are what break on the SaladCloud headless worker.
const MEDIAPIPE_WASM_BASE = assetUrl("/lib/mediapipe/wasm");
const MEDIAPIPE_SEGMENTER_MODEL = assetUrl("/lib/mediapipe/selfie_segmenter.tflite");

/** The segmenter runs at its native 256x256; masks are upscaled by the caller. */
const SEGMENT_SIZE = 256;

// ─── 1. MediaPipe ImageSegmenter ─────────────────────────────────────────────

interface MpConfidenceMask {
	getAsFloat32Array(): Float32Array;
	width: number;
	height: number;
	close?: () => void;
}

interface MpSegmenter {
	segment(image: ImageBitmap | OffscreenCanvas): {
		confidenceMasks?: MpConfidenceMask[];
		close?: () => void;
	};
	close?: () => void;
}

export class MediaPipeSegmentationProvider implements SegmentationProvider {
	readonly name = "mediapipe" as const;
	private segmenter: MpSegmenter | null = null;
	private canvas: OffscreenCanvas | null = null;
	private ctx: OffscreenCanvasRenderingContext2D | null = null;

	async initialize(): Promise<void> {
		if (this.segmenter) return;

		const { ImageSegmenter, FilesetResolver } = await import(
			"@mediapipe/tasks-vision"
		);
		const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_BASE);

		const create = (delegate: "GPU" | "CPU") =>
			ImageSegmenter.createFromOptions(vision, {
				baseOptions: {
					modelAssetPath: MEDIAPIPE_SEGMENTER_MODEL,
					delegate,
				},
				runningMode: "IMAGE",
				outputCategoryMask: false,
				outputConfidenceMasks: true,
			});

		try {
			this.segmenter = (await create("GPU")) as unknown as MpSegmenter;
		} catch {
			// Headless Chrome without a GPU, and older browsers, need the CPU
			// delegate. Slower, but still a real model.
			this.segmenter = (await create("CPU")) as unknown as MpSegmenter;
		}

		this.canvas = new OffscreenCanvas(SEGMENT_SIZE, SEGMENT_SIZE);
		this.ctx = this.canvas.getContext("2d");
		if (!this.ctx)
			throw new Error("Could not get a 2D context for segmentation");
	}

	async segment(
		frame: ImageBitmap,
		threshold: number,
	): Promise<SegmentationMask> {
		if (!this.segmenter || !this.ctx || !this.canvas) {
			throw new Error("MediaPipe segmenter not initialized");
		}

		// Segment at the model's native resolution. Feeding it a 4K frame costs
		// real time for no extra mask detail.
		this.ctx.drawImage(frame, 0, 0, SEGMENT_SIZE, SEGMENT_SIZE);

		const result = this.segmenter.segment(this.canvas);
		const mask = result.confidenceMasks?.[0];
		if (!mask) {
			result.close?.();
			throw new Error("Segmenter returned no confidence mask");
		}

		const confidence = mask.getAsFloat32Array();
		const width = mask.width;
		const height = mask.height;
		const alpha = new Uint8ClampedArray(width * height);

		// selfie_segmenter.tflite emits a single confidence mask whose values are the
		// *foreground* (person) probability: measured 0.0 across a frame with no
		// subject. Treating it as background confidence inverts the matte — it keeps
		// the background and cuts out the person.
		for (let i = 0; i < alpha.length; i++) {
			alpha[i] = softThreshold(confidence[i], threshold);
		}

		// Free the WASM-side mask immediately; these are large and the segmenter
		// reuses its buffers.
		mask.close?.();
		result.close?.();

		return { alpha, width, height, method: this.name };
	}

	dispose(): void {
		this.segmenter?.close?.();
		this.segmenter = null;
		this.canvas = null;
		this.ctx = null;
	}
}

/**
 * Map a 0..1 confidence to 0..255 alpha with `threshold` as the midpoint,
 * keeping a soft ramp either side so edges stay anti-aliased.
 *
 * `threshold` was previously accepted and then ignored (the parameter was
 * literally named `_threshold`), so the setting did nothing.
 */
function softThreshold(confidence: number, threshold: number): number {
	const t = Math.max(0.01, Math.min(0.99, threshold));
	// Half-width of the ramp; narrower near the extremes so the slider stays useful.
	const ramp = Math.min(0.25, t, 1 - t);
	if (confidence <= t - ramp) return 0;
	if (confidence >= t + ramp) return 255;
	const x = (confidence - (t - ramp)) / (2 * ramp);
	// Smoothstep, so the ramp has no visible banding at its ends.
	return Math.round(255 * x * x * (3 - 2 * x));
}

// ─── 2. Heuristic fallback ───────────────────────────────────────────────────

/**
 * Luminance/saturation cutoff. Keeps pixels that aren't near-black, near-white
 * or near-grey, which approximates "subject in front of a plain backdrop" and
 * little else. Retained only so background removal degrades instead of failing
 * outright; {@link SegmentationMask.method} lets the UI say so.
 */
export class HeuristicSegmentationProvider implements SegmentationProvider {
	readonly name = "heuristic" as const;
	private canvas: OffscreenCanvas | null = null;
	private ctx: OffscreenCanvasRenderingContext2D | null = null;

	async initialize(): Promise<void> {
		this.canvas = new OffscreenCanvas(SEGMENT_SIZE, SEGMENT_SIZE);
		this.ctx = this.canvas.getContext("2d");
		if (!this.ctx)
			throw new Error("Could not get a 2D context for segmentation");
	}

	async segment(
		frame: ImageBitmap,
		threshold: number,
	): Promise<SegmentationMask> {
		if (!this.ctx || !this.canvas) {
			throw new Error("Heuristic segmenter not initialized");
		}

		const width = SEGMENT_SIZE;
		const height = SEGMENT_SIZE;
		this.ctx.drawImage(frame, 0, 0, width, height);
		const { data } = this.ctx.getImageData(0, 0, width, height);

		const alpha = new Uint8ClampedArray(width * height);
		for (let p = 0; p < alpha.length; p++) {
			const i = p * 4;
			const r = data[i];
			const g = data[i + 1];
			const b = data[i + 2];

			const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
			const max = Math.max(r, g, b);
			const saturation = max === 0 ? 0 : (max - Math.min(r, g, b)) / max;

			const isForeground =
				luminance > 0.1 && luminance < 0.95 && saturation > 0.05;
			alpha[p] = isForeground ? 255 : 0;
		}

		return {
			alpha: dilateErode(alpha, width, height, threshold),
			width,
			height,
			method: this.name,
		};
	}

	dispose(): void {
		this.canvas = null;
		this.ctx = null;
	}
}

/**
 * One majority-vote smoothing pass, to drop isolated speckles. `threshold`
 * shifts how many of the 9 neighbours must be foreground for a pixel to survive.
 */
function dilateErode(
	alpha: Uint8ClampedArray,
	width: number,
	height: number,
	threshold: number,
): Uint8ClampedArray {
	const out = new Uint8ClampedArray(alpha);
	const needed = Math.max(1, Math.min(9, Math.round(9 * threshold)));

	for (let y = 1; y < height - 1; y++) {
		for (let x = 1; x < width - 1; x++) {
			let votes = 0;
			for (let dy = -1; dy <= 1; dy++) {
				for (let dx = -1; dx <= 1; dx++) {
					if (alpha[(y + dy) * width + (x + dx)] > 127) votes++;
				}
			}
			out[y * width + x] = votes >= needed ? 255 : 0;
		}
	}
	return out;
}

// ─── Registry ───────────────────────────────────────────────────────────────

export type SegmentationRegistration = ProviderRegistration<SegmentationProvider>;

/**
 * Built-in priorities: MediaPipe 200, the heuristic 0. A provider registered
 * above 200 is tried before MediaPipe; one between only replaces the heuristic.
 */
export const SEGMENTATION_PRIORITY = { mediapipe: 200, heuristic: 0 } as const;

const segmenters = createProviderRegistry<SegmentationProvider>("segmentation");

segmenters.register({
	id: "mediapipe",
	label: "MediaPipe selfie segmenter",
	priority: SEGMENTATION_PRIORITY.mediapipe,
	isAvailable: () => true,
	create: () => new MediaPipeSegmentationProvider(),
});
segmenters.register({
	id: "heuristic",
	label: "Luminance heuristic (low accuracy)",
	priority: SEGMENTATION_PRIORITY.heuristic,
	isAvailable: () => true,
	create: () => new HeuristicSegmentationProvider(),
});

/**
 * Add a segmenter. `create()` returns it uninitialized; the factory calls
 * `initialize()`. Its `name` (and the `method` on its masks) should be its id.
 */
export function registerSegmentationProvider(entry: SegmentationRegistration): void {
	segmenters.register(entry);
}

export function unregisterSegmentationProvider(id: string): boolean {
	return segmenters.unregister(id);
}

/** Every registered segmenter, in the order the factory tries them. */
export function listSegmentationProviders(): SegmentationRegistration[] {
	return segmenters.list();
}

/** Try this provider first; `null` goes back to priority order. */
export function setPreferredSegmentationProvider(id: string | null): void {
	segmenters.setPreferred(id);
}

export function getPreferredSegmentationProvider(): string | null {
	return segmenters.getPreferred();
}

// ─── Factory ─────────────────────────────────────────────────────────────────

let cachedProvider: SegmentationProvider | null = null;
let cachedProviderPromise: Promise<SegmentationProvider> | null = null;
/** Bumped when the shared provider is dropped, so a load that finishes late does not put itself back. */
let cacheGeneration = 0;

// A new provider or preference changes the answer: the next caller chooses
// again. The provider already handed out is left alone, not disposed, because
// an engine may be part way through a frame with it; it is released by its
// holder like before.
segmenters.onChanged(() => {
	cacheGeneration++;
	cachedProvider = null;
	cachedProviderPromise = null;
});

/**
 * The best available segmenter, created once and shared: the preferred
 * provider when it works here, otherwise by priority (built in: MediaPipe,
 * then the heuristic).
 *
 * Concurrent callers await the same initialization; without that, the first few
 * frames of playback each build their own MediaPipe session.
 */
export function createSegmentationProvider(): Promise<SegmentationProvider> {
	if (cachedProvider) return Promise.resolve(cachedProvider);
	if (cachedProviderPromise) return cachedProviderPromise;

	const generation = cacheGeneration;
	const promise = (async () => {
		const { id, provider } = await segmenters.select((p) => p.initialize());
		if (id === "heuristic") {
			console.warn("[segmentation] using the low-accuracy heuristic: no model-backed provider loaded.");
		}
		if (generation === cacheGeneration) cachedProvider = provider;
		return provider;
	})();
	cachedProviderPromise = promise;

	// Let a later call retry if initialization threw outright.
	promise.catch(() => {
		if (cachedProviderPromise === promise) cachedProviderPromise = null;
	});

	return promise;
}

export function disposeSegmentationProvider(): void {
	cachedProvider?.dispose();
	cacheGeneration++;
	cachedProvider = null;
	cachedProviderPromise = null;
}

/** Exported for tests. */
export const __testing = { softThreshold, dilateErode };
