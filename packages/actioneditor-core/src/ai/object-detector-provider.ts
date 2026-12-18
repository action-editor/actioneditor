import { assetUrl } from "../utils/asset-origin";
import { createProviderRegistry, type ProviderRegistration } from "./provider-registry";

/**
 * MediaPipe ObjectDetector + EfficientDet-Lite0. Live preview overlay only —
 * persisted tags come from the worker YOLOS index.
 */

const MEDIAPIPE_WASM_BASE = assetUrl("/lib/mediapipe/wasm");
const MEDIAPIPE_OD_MODEL = assetUrl("/lib/mediapipe/efficientdet_lite0.tflite");

export type DetectedObject = {
	x: number;
	y: number;
	width: number;
	height: number;
	label: string;
	score: number;
};

export interface ObjectDetectorProvider {
	readonly name: string;
	initialize(): Promise<void>;
	detectForVideo(video: HTMLVideoElement, timestampMs: number): DetectedObject[];
	dispose(): void;
}

export class MediaPipeObjectDetectorProvider implements ObjectDetectorProvider {
	readonly name = "mediapipe-efficientdet-lite0";
	private detector: unknown = null;
	private initialized = false;

	async initialize(): Promise<void> {
		if (this.initialized) return;
		const { ObjectDetector, FilesetResolver } = await import(
			"@mediapipe/tasks-vision"
		);
		const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_BASE);
		const opts = {
			baseOptions: {
				modelAssetPath: MEDIAPIPE_OD_MODEL,
				delegate: "GPU" as const,
			},
			runningMode: "VIDEO" as const,
			scoreThreshold: 0.4,
			maxResults: 8,
		};
		try {
			this.detector = await ObjectDetector.createFromOptions(vision, opts);
		} catch {
			this.detector = await ObjectDetector.createFromOptions(vision, {
				...opts,
				baseOptions: { ...opts.baseOptions, delegate: "CPU" },
			});
		}
		this.initialized = true;
	}

	detectForVideo(video: HTMLVideoElement, timestampMs: number): DetectedObject[] {
		if (!this.detector || !this.initialized) return [];
		try {
			const mp = this.detector as {
				detectForVideo: (
					image: HTMLVideoElement,
					timestamp: number,
				) => {
					detections: Array<{
						boundingBox?: {
							originX: number;
							originY: number;
							width: number;
							height: number;
						};
						categories?: Array<{ score: number; categoryName?: string }>;
					}>;
				};
			};
			const result = mp.detectForVideo(video, timestampMs);
			return (result.detections || [])
				.filter((d) => d.boundingBox && d.categories?.[0])
				.map((d) => ({
					x: d.boundingBox!.originX,
					y: d.boundingBox!.originY,
					width: d.boundingBox!.width,
					height: d.boundingBox!.height,
					label: d.categories![0].categoryName ?? "object",
					score: d.categories![0].score ?? 0,
				}));
		} catch {
			return [];
		}
	}

	dispose(): void {
		if (
			this.detector &&
			typeof (this.detector as { close?: () => void }).close === "function"
		) {
			(this.detector as { close: () => void }).close();
		}
		this.detector = null;
		this.initialized = false;
	}
}

export type ObjectDetectorRegistration = ProviderRegistration<ObjectDetectorProvider>;

/** Built-in priority. There is no heuristic behind MediaPipe: with nothing else registered a failed load still throws. */
export const OBJECT_DETECTOR_PRIORITY = { mediapipe: 200 } as const;

const objectDetectors = createProviderRegistry<ObjectDetectorProvider>("ObjectDetector");

objectDetectors.register({
	id: "mediapipe",
	label: "MediaPipe EfficientDet-Lite0",
	priority: OBJECT_DETECTOR_PRIORITY.mediapipe,
	isAvailable: () => true,
	create: () => new MediaPipeObjectDetectorProvider(),
});

/** Add an object detector. `create()` returns it uninitialized; the factory calls `initialize()`. */
export function registerObjectDetectorProvider(entry: ObjectDetectorRegistration): void {
	objectDetectors.register(entry);
}

export function unregisterObjectDetectorProvider(id: string): boolean {
	return objectDetectors.unregister(id);
}

/** Every registered object detector, in the order the factory tries them. */
export function listObjectDetectorProviders(): ObjectDetectorRegistration[] {
	return objectDetectors.list();
}

/** Try this provider first; `null` goes back to priority order. */
export function setPreferredObjectDetectorProvider(id: string | null): void {
	objectDetectors.setPreferred(id);
}

export function getPreferredObjectDetectorProvider(): string | null {
	return objectDetectors.getPreferred();
}

/** The preferred provider when it works here, otherwise by priority. Throws when none initializes. */
export async function createObjectDetector(): Promise<ObjectDetectorProvider> {
	return (await objectDetectors.select((p) => p.initialize())).provider;
}
