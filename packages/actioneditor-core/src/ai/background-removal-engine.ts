import {
	createSegmentationProvider,
	type SegmentationMask,
	type SegmentationMethod,
	type SegmentationProvider,
} from "./segmentation-provider";

export type BackgroundMode =
	| "blur"
	| "color"
	| "image"
	| "video"
	| "transparent";

export interface BackgroundRemovalSettings {
	enabled: boolean;
	mode: BackgroundMode;
	blurAmount: number;
	backgroundColor: string;
	backgroundImageUrl?: string;
	backgroundVideoUrl?: string;
	edgeBlur: number;
	threshold: number;
}

export const DEFAULT_BACKGROUND_SETTINGS: BackgroundRemovalSettings = {
	enabled: false,
	mode: "blur",
	blurAmount: 15,
	backgroundColor: "#00ff00",
	edgeBlur: 3,
	threshold: 0.7,
};

type ProgressCallback = (progress: number, message: string) => void;

/**
 * Expand a single-channel segmentation mask into a full-size RGBA ImageData,
 * bilinearly interpolating so the edge doesn't come out blocky.
 *
 * The luminance channels all carry the same alpha value because the compositing
 * code below reads channel 0 as the matte.
 */
function upscaleMaskToImageData(
	mask: { alpha: Uint8ClampedArray; width: number; height: number },
	width: number,
	height: number,
): ImageData {
	const out = new ImageData(width, height);
	const { alpha, width: mw, height: mh } = mask;

	// Map destination pixel centres into source space so the mask isn't shifted
	// by half a texel at large scale factors.
	const scaleX = mw / width;
	const scaleY = mh / height;

	for (let y = 0; y < height; y++) {
		const sy = Math.min(mh - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
		const y0 = Math.floor(sy);
		const y1 = Math.min(mh - 1, y0 + 1);
		const fy = sy - y0;

		for (let x = 0; x < width; x++) {
			const sx = Math.min(mw - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
			const x0 = Math.floor(sx);
			const x1 = Math.min(mw - 1, x0 + 1);
			const fx = sx - x0;

			const top = alpha[y0 * mw + x0] * (1 - fx) + alpha[y0 * mw + x1] * fx;
			const bottom = alpha[y1 * mw + x0] * (1 - fx) + alpha[y1 * mw + x1] * fx;
			const value = Math.round(top * (1 - fy) + bottom * fy);

			const idx = (y * width + x) * 4;
			out.data[idx] = value;
			out.data[idx + 1] = value;
			out.data[idx + 2] = value;
			out.data[idx + 3] = 255;
		}
	}

	return out;
}

export class BackgroundRemovalEngine {
	private canvas: OffscreenCanvas | null = null;
	private ctx: OffscreenCanvasRenderingContext2D | null = null;
	private maskCanvas: OffscreenCanvas | null = null;
	private maskCtx: OffscreenCanvasRenderingContext2D | null = null;
	private outputCanvas: OffscreenCanvas | null = null;
	private outputCtx: OffscreenCanvasRenderingContext2D | null = null;
	private backgroundImage: ImageBitmap | null = null;
	private settings: Map<string, BackgroundRemovalSettings> = new Map();
	private initialized = false;
	private segmenter: SegmentationProvider | null = null;
	private lastMethod: SegmentationMethod | null = null;
	private changeListeners: Set<() => void> = new Set();

	/**
	 * Subscribe to state changes, returning an unsubscribe function.
	 *
	 * Fired after every mutation below so a host (the undo stack) can snapshot the
	 * engine's serialized state. Announced from the mutators themselves rather than
	 * from call sites, so an edit made from anywhere is covered.
	 */
	onStateChange(listener: () => void): () => void {
		this.changeListeners.add(listener);
		return () => {
			this.changeListeners.delete(listener);
		};
	}

	private notifyChange(): void {
		for (const listener of this.changeListeners) {
			try {
				listener();
			} catch {
				// A broken history hook must never break the edit itself.
			}
		}
	}

	async initialize(onProgress?: ProgressCallback): Promise<void> {
		if (this.initialized) return;

		onProgress?.(10, "Initializing background removal...");

		this.canvas = new OffscreenCanvas(1920, 1080);
		this.ctx = this.canvas.getContext("2d");

		this.maskCanvas = new OffscreenCanvas(1920, 1080);
		this.maskCtx = this.maskCanvas.getContext("2d");

		this.outputCanvas = new OffscreenCanvas(1920, 1080);
		this.outputCtx = this.outputCanvas.getContext("2d");

		onProgress?.(40, "Loading segmentation model...");
		this.segmenter = await createSegmentationProvider();
		this.lastMethod = this.segmenter.name;

		onProgress?.(
			100,
			this.segmenter.name === "mediapipe"
				? "Background removal ready"
				: "Background removal ready (reduced accuracy — no segmentation model)",
		);
		this.initialized = true;
	}

	isInitialized(): boolean {
		return this.initialized;
	}

	/**
	 * Which segmentation backend actually produced the most recent mask.
	 *
	 * Worth surfacing: the heuristic fallback barely removes anything on ordinary
	 * footage, and it used to be impossible to tell from the outside that it was
	 * what ran.
	 */
	getLastMethod(): SegmentationMethod | null {
		return this.lastMethod;
	}

	/** True when a real segmentation model is in use rather than the fallback. */
	isUsingModel(): boolean {
		return this.segmenter?.name === "mediapipe";
	}

	setSettings(
		clipId: string,
		settings: Partial<BackgroundRemovalSettings>,
	): void {
		const current = this.settings.get(clipId) || {
			...DEFAULT_BACKGROUND_SETTINGS,
		};
		this.settings.set(clipId, { ...current, ...settings });
		this.notifyChange();
	}

	/**
	 * Every clip's settings, keyed by clip id, for persisting to the saved
	 * project. Without this the engine's Map is the only copy and background
	 * removal silently reverts on reload.
	 */
	getAllSettings(): Record<string, BackgroundRemovalSettings> {
		return Object.fromEntries(this.settings);
	}

	/** Replace all settings — the restore side of {@link getAllSettings}. */
	loadSettings(entries: Record<string, BackgroundRemovalSettings>): void {
		this.settings.clear();
		for (const [clipId, settings] of Object.entries(entries ?? {})) {
			if (!settings) continue;
			this.settings.set(clipId, {
				...DEFAULT_BACKGROUND_SETTINGS,
				...settings,
			});
		}
		this.notifyChange();
	}

	getSettings(clipId: string): BackgroundRemovalSettings {
		return this.settings.get(clipId) || { ...DEFAULT_BACKGROUND_SETTINGS };
	}

	async setBackgroundImage(url: string): Promise<void> {
		const response = await fetch(url);
		const blob = await response.blob();
		this.backgroundImage = await createImageBitmap(blob);
	}

	async processFrame(
		clipId: string,
		frame: ImageBitmap,
		width: number,
		height: number,
	): Promise<ImageBitmap> {
		const settings = this.getSettings(clipId);

		if (!settings.enabled || !this.ctx || !this.maskCtx || !this.outputCtx) {
			return frame;
		}

		if (this.canvas!.width !== width || this.canvas!.height !== height) {
			this.canvas!.width = width;
			this.canvas!.height = height;
			this.maskCanvas!.width = width;
			this.maskCanvas!.height = height;
			this.outputCanvas!.width = width;
			this.outputCanvas!.height = height;
		}

		const mask = await this.generateMask(
			frame,
			width,
			height,
			settings.threshold,
		);

		if (settings.edgeBlur > 0) {
			this.applyEdgeBlur(mask, settings.edgeBlur);
		}

		this.maskCtx.putImageData(mask, 0, 0);

		this.outputCtx.clearRect(0, 0, width, height);

		switch (settings.mode) {
			case "blur":
				await this.renderBlurBackground(
					frame,
					mask,
					width,
					height,
					settings.blurAmount,
				);
				break;
			case "color":
				this.renderColorBackground(
					frame,
					mask,
					width,
					height,
					settings.backgroundColor,
				);
				break;
			case "image":
				this.renderImageBackground(frame, mask, width, height);
				break;
			case "transparent":
				this.renderTransparentBackground(frame, mask, width, height);
				break;
			default:
				this.outputCtx.drawImage(frame, 0, 0, width, height);
		}

		return createImageBitmap(this.outputCanvas!);
	}

	/**
	 * Segment the frame, then upscale the mask to the frame's dimensions.
	 *
	 * The segmenter runs at its own (smaller) native resolution, so the mask
	 * comes back small and gets bilinearly resampled here — sharp enough once
	 * `edgeBlur` softens the boundary, and far cheaper than segmenting at 4K.
	 */
	private async generateMask(
		frame: ImageBitmap,
		width: number,
		height: number,
		threshold: number,
	): Promise<ImageData> {
		if (!this.segmenter) {
			this.segmenter = await createSegmentationProvider();
		}

		let segmented: SegmentationMask;
		try {
			segmented = await this.segmenter.segment(frame, threshold);
		} catch (err) {
			// A model that loaded but then failed on this frame shouldn't abort the
			// render; fall back for this frame and record what actually ran.
			console.warn(
				"[background-removal] segmentation failed for a frame:",
				err,
			);
			const { HeuristicSegmentationProvider } = await import(
				"./segmentation-provider"
			);
			const fallback = new HeuristicSegmentationProvider();
			await fallback.initialize();
			segmented = await fallback.segment(frame, threshold);
		}

		this.lastMethod = segmented.method;
		return upscaleMaskToImageData(segmented, width, height);
	}

	private applyEdgeBlur(mask: ImageData, radius: number): void {
		const { data, width, height } = mask;
		const temp = new Uint8ClampedArray(data);

		for (let y = radius; y < height - radius; y++) {
			for (let x = radius; x < width - radius; x++) {
				const idx = (y * width + x) * 4;

				let sum = 0;
				let count = 0;

				for (let dy = -radius; dy <= radius; dy++) {
					for (let dx = -radius; dx <= radius; dx++) {
						const nIdx = ((y + dy) * width + (x + dx)) * 4;
						sum += temp[nIdx];
						count++;
					}
				}

				data[idx] = sum / count;
				data[idx + 1] = data[idx];
				data[idx + 2] = data[idx];
			}
		}
	}

	private async renderBlurBackground(
		frame: ImageBitmap,
		mask: ImageData,
		width: number,
		height: number,
		blurAmount: number,
	): Promise<void> {
		if (!this.outputCtx) return;

		this.outputCtx.filter = `blur(${blurAmount}px)`;
		this.outputCtx.drawImage(frame, 0, 0, width, height);
		this.outputCtx.filter = "none";

		const blurredData = this.outputCtx.getImageData(0, 0, width, height);
		this.ctx!.drawImage(frame, 0, 0, width, height);
		const originalData = this.ctx!.getImageData(0, 0, width, height);

		for (let i = 0; i < mask.data.length; i += 4) {
			const alpha = mask.data[i] / 255;
			blurredData.data[i] =
				originalData.data[i] * alpha + blurredData.data[i] * (1 - alpha);
			blurredData.data[i + 1] =
				originalData.data[i + 1] * alpha +
				blurredData.data[i + 1] * (1 - alpha);
			blurredData.data[i + 2] =
				originalData.data[i + 2] * alpha +
				blurredData.data[i + 2] * (1 - alpha);
			blurredData.data[i + 3] = 255;
		}

		this.outputCtx.putImageData(blurredData, 0, 0);
	}

	private renderColorBackground(
		frame: ImageBitmap,
		mask: ImageData,
		width: number,
		height: number,
		color: string,
	): void {
		if (!this.outputCtx) return;

		this.outputCtx.fillStyle = color;
		this.outputCtx.fillRect(0, 0, width, height);

		this.ctx!.drawImage(frame, 0, 0, width, height);
		const originalData = this.ctx!.getImageData(0, 0, width, height);
		const outputData = this.outputCtx.getImageData(0, 0, width, height);

		for (let i = 0; i < mask.data.length; i += 4) {
			const alpha = mask.data[i] / 255;
			outputData.data[i] =
				originalData.data[i] * alpha + outputData.data[i] * (1 - alpha);
			outputData.data[i + 1] =
				originalData.data[i + 1] * alpha + outputData.data[i + 1] * (1 - alpha);
			outputData.data[i + 2] =
				originalData.data[i + 2] * alpha + outputData.data[i + 2] * (1 - alpha);
			outputData.data[i + 3] = 255;
		}

		this.outputCtx.putImageData(outputData, 0, 0);
	}

	private renderImageBackground(
		frame: ImageBitmap,
		mask: ImageData,
		width: number,
		height: number,
	): void {
		if (!this.outputCtx || !this.backgroundImage) {
			this.renderColorBackground(frame, mask, width, height, "#000000");
			return;
		}

		this.outputCtx.drawImage(this.backgroundImage, 0, 0, width, height);

		this.ctx!.drawImage(frame, 0, 0, width, height);
		const originalData = this.ctx!.getImageData(0, 0, width, height);
		const outputData = this.outputCtx.getImageData(0, 0, width, height);

		for (let i = 0; i < mask.data.length; i += 4) {
			const alpha = mask.data[i] / 255;
			outputData.data[i] =
				originalData.data[i] * alpha + outputData.data[i] * (1 - alpha);
			outputData.data[i + 1] =
				originalData.data[i + 1] * alpha + outputData.data[i + 1] * (1 - alpha);
			outputData.data[i + 2] =
				originalData.data[i + 2] * alpha + outputData.data[i + 2] * (1 - alpha);
			outputData.data[i + 3] = 255;
		}

		this.outputCtx.putImageData(outputData, 0, 0);
	}

	private renderTransparentBackground(
		frame: ImageBitmap,
		mask: ImageData,
		width: number,
		height: number,
	): void {
		if (!this.outputCtx) return;

		this.ctx!.drawImage(frame, 0, 0, width, height);
		const originalData = this.ctx!.getImageData(0, 0, width, height);

		for (let i = 0; i < mask.data.length; i += 4) {
			originalData.data[i + 3] = mask.data[i];
		}

		this.outputCtx.putImageData(originalData, 0, 0);
	}

	dispose(): void {
		this.canvas = null;
		this.ctx = null;
		this.maskCanvas = null;
		this.maskCtx = null;
		this.outputCanvas = null;
		this.outputCtx = null;
		this.backgroundImage?.close();
		this.backgroundImage = null;
		this.settings.clear();
		// The provider is a shared singleton, so drop the reference without
		// disposing it — another engine or the still-matting path may still use it.
		this.segmenter = null;
		this.lastMethod = null;
		this.initialized = false;
	}
}

let backgroundRemovalEngineInstance: BackgroundRemovalEngine | null = null;

export function getBackgroundRemovalEngine(): BackgroundRemovalEngine | null {
	return backgroundRemovalEngineInstance;
}

export function initializeBackgroundRemovalEngine(): BackgroundRemovalEngine {
	if (!backgroundRemovalEngineInstance) {
		backgroundRemovalEngineInstance = new BackgroundRemovalEngine();
	}
	return backgroundRemovalEngineInstance;
}

export function disposeBackgroundRemovalEngine(): void {
	if (backgroundRemovalEngineInstance) {
		backgroundRemovalEngineInstance.dispose();
		backgroundRemovalEngineInstance = null;
	}
}
