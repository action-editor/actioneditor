"use client";

import { assetUrl } from "@actioneditor/core/utils/asset-origin";
import { createSegmentationProvider } from "@actioneditor/core/ai/segmentation-provider";
import type { AvatarMediaRef } from "@/lib/avatar/types";
import {
	CLIP_FRAME_FRACTIONS,
	LOOK_ACTIVITIES,
	LOOK_BOTTOMS,
	LOOK_PLACES,
	LOOK_TOPS,
	type LookEdgeTouch,
	type LookPoint,
	type LookPoseClass,
	buildRatioFromLandmarks,
	pickClipLabel,
	poseClassFromLandmarks,
	snapColorWord,
} from "@/lib/vision/look-measure";

export type LookMeasure = {
	pose: LookPoseClass | null;
	buildRatio?: number;
	topColor?: string;
	bottomColor?: string;
	top?: string;
	bottom?: string;
	activity?: string;
	location?: string;
};

type PoseLandmarker = {
	detect(image: CanvasImageSource): {
		landmarks?: Array<Array<{ x: number; y: number; visibility?: number }>>;
	};
	close?: () => void;
};

let posePromise: Promise<PoseLandmarker | null> | null = null;

async function loadPose(): Promise<PoseLandmarker | null> {
	if (!posePromise) {
		posePromise = (async () => {
			const { FilesetResolver, PoseLandmarker } = await import("@mediapipe/tasks-vision");
			const vision = await FilesetResolver.forVisionTasks(assetUrl("/lib/mediapipe/wasm"));
			const create = (delegate: "GPU" | "CPU") =>
				PoseLandmarker.createFromOptions(vision, {
					baseOptions: {
						modelAssetPath: assetUrl("/lib/mediapipe/pose_landmarker_lite.task"),
						delegate,
					},
					runningMode: "IMAGE",
					numPoses: 1,
				});
			try {
				return (await create("GPU")) as PoseLandmarker;
			} catch {
				return (await create("CPU")) as PoseLandmarker;
			}
		})().catch((err) => {
			posePromise = null;
			throw err;
		});
	}
	return posePromise;
}

// CLIP ViT-B/32 is the browser's one copy of the `clip` family
// (services/browser-clip): the same weights this used to load a second time
// through the Transformers.js zero-shot pipeline. The scores are that
// pipeline's: a softmax over the labels of 100 × the cosine between the frame
// and "This is a photo of <label>" (100 is the model's logit scale).
const CLIP_LOGIT_SCALE = 100;
/** The frame goes to CLIP at most this wide or tall: its input is 224 square. */
const CLIP_FRAME_MAX_SIDE = 640;
const labelVectors = new Map<string, Promise<Float32Array>>();

function labelVector(label: string): Promise<Float32Array> {
	let vector = labelVectors.get(label);
	if (!vector) {
		vector = import("../services/browser-clip/client").then(({ embedText }) => embedText(`This is a photo of ${label}`));
		labelVectors.set(label, vector);
		vector.catch(() => labelVectors.delete(label));
	}
	return vector;
}

async function zeroShot(image: Float32Array, labels: string[]): Promise<Array<{ label: string; score: number }>> {
	const vectors = await Promise.all(labels.map(labelVector));
	const logits = vectors.map((v) => {
		let dot = 0;
		for (let i = 0; i < v.length; i++) dot += v[i] * (image[i] ?? 0);
		return CLIP_LOGIT_SCALE * dot;
	});
	const top = Math.max(...logits);
	const exps = logits.map((l) => Math.exp(l - top));
	const sum = exps.reduce((a, b) => a + b, 0);
	return labels.map((label, i) => ({ label, score: exps[i] / sum }));
}

function edgesFromMask(alpha: Uint8ClampedArray, width: number, height: number): LookEdgeTouch {
	const on = (index: number) => (alpha[index] ?? 0) > 128;
	const row = (y: number) => {
		let hits = 0;
		const start = y * width;
		for (let x = 0; x < width; x++) if (on(start + x)) hits++;
		return hits / Math.max(1, width) > 0.12;
	};
	const col = (x: number) => {
		let hits = 0;
		for (let y = 0; y < height; y++) if (on(y * width + x)) hits++;
		return hits / Math.max(1, height) > 0.12;
	};
	return { top: row(0), bottom: row(height - 1), left: col(0), right: col(width - 1) };
}

function averageColor(
	data: Uint8ClampedArray,
	width: number,
	height: number,
	alpha: Uint8ClampedArray,
	maskW: number,
	maskH: number,
	y0: number,
	y1: number,
): string | undefined {
	let r = 0;
	let g = 0;
	let b = 0;
	let n = 0;
	const top = Math.max(0, Math.floor(Math.min(y0, y1) * height));
	const bottom = Math.min(height, Math.ceil(Math.max(y0, y1) * height));
	const step = Math.max(1, Math.floor((bottom - top) / 40));
	for (let y = top; y < bottom; y += step) {
		for (let x = 0; x < width; x += step) {
			const mx = Math.min(maskW - 1, Math.floor((x / width) * maskW));
			const my = Math.min(maskH - 1, Math.floor((y / height) * maskH));
			if ((alpha[my * maskW + mx] ?? 0) < 128) continue;
			const i = (y * width + x) * 4;
			r += data[i] ?? 0;
			g += data[i + 1] ?? 0;
			b += data[i + 2] ?? 0;
			n++;
		}
	}
	if (n < 8) return undefined;
	return snapColorWord(r / n, g / n, b / n);
}

export async function measureImageSource(source: CanvasImageSource, width: number, height: number): Promise<LookMeasure> {
	// The tab's one segmenter, the one background removal uses.
	const segmenter = await createSegmentationProvider();
	if (segmenter.name !== "mediapipe") throw new Error("The MediaPipe segmenter is not available in this browser");
	const bitmap = await createImageBitmap(source);
	let alpha: Uint8ClampedArray | null = null;
	let maskW = 0;
	let maskH = 0;
	try {
		const mask = await segmenter.segment(bitmap, 0.5);
		alpha = mask.alpha;
		maskW = mask.width;
		maskH = mask.height;
	} catch {
		alpha = null;
	}
	bitmap.close();
	const pose = await loadPose();
	const detected = pose?.detect(source).landmarks?.[0] ?? [];
	const points: LookPoint[] = detected.map((point) => ({
		x: point.x,
		y: point.y,
		visibility: point.visibility,
	}));
	const poseClass = poseClassFromLandmarks(points);
	const edges = alpha && maskW && maskH ? edgesFromMask(alpha, maskW, maskH) : undefined;
	const ratio = buildRatioFromLandmarks(points, edges);
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	let topColor: string | undefined;
	let bottomColor: string | undefined;
	if (ctx) {
		ctx.drawImage(source, 0, 0, width, height);
		const pixels = ctx.getImageData(0, 0, width, height).data;
		const leftHip = points[23];
		const rightHip = points[24];
		const hipY =
			leftHip && rightHip ? (leftHip.y + rightHip.y) / 2 : 0.55;
		if (alpha) {
			topColor = averageColor(pixels, width, height, alpha, maskW, maskH, 0.15, hipY);
			bottomColor = averageColor(pixels, width, height, alpha, maskW, maskH, hipY, 0.95);
		}
	}
	const labels = await clipLabels(canvas);
	return {
		pose: poseClass,
		buildRatio: ratio ?? undefined,
		topColor,
		bottomColor,
		top: labels.top,
		bottom: labels.bottom,
		activity: labels.activity,
		location: labels.location,
	};
}

async function clipLabels(canvas: HTMLCanvasElement): Promise<Pick<LookMeasure, "top" | "bottom" | "activity" | "location">> {
	try {
		const scale = Math.min(1, CLIP_FRAME_MAX_SIDE / Math.max(canvas.width, canvas.height));
		const small = document.createElement("canvas");
		small.width = Math.max(1, Math.round(canvas.width * scale));
		small.height = Math.max(1, Math.round(canvas.height * scale));
		const ctx = small.getContext("2d");
		if (!ctx) return {};
		ctx.drawImage(canvas, 0, 0, small.width, small.height);
		const [{ registerDefaultFamilies }, { embedImages }] = await Promise.all([
			import("@/lib/browser-ai/families"),
			import("../services/browser-clip/client"),
		]);
		await registerDefaultFamilies();
		const { vectors: image } = await embedImages([ctx.getImageData(0, 0, small.width, small.height)]);
		const [tops, bottoms, activities, places] = await Promise.all([
			zeroShot(image, LOOK_TOPS),
			zeroShot(image, LOOK_BOTTOMS),
			zeroShot(image, LOOK_ACTIVITIES),
			zeroShot(image, LOOK_PLACES),
		]);
		return {
			top: pickClipLabel(tops) ?? undefined,
			bottom: pickClipLabel(bottoms) ?? undefined,
			activity: pickClipLabel(activities) ?? undefined,
			location: pickClipLabel(places) ?? undefined,
		};
	} catch {
		return {};
	}
}

export function applyMeasure(row: AvatarMediaRef, measure: LookMeasure, now: string): AvatarMediaRef {
	const next: AvatarMediaRef = { ...row, inspectedAt: now };
	if (measure.buildRatio !== undefined) next.buildRatio = measure.buildRatio;
	if (!row.action && measure.pose) next.action = measure.pose;
	if (!row.topColor && measure.topColor) next.topColor = measure.topColor;
	if (!row.bottomColor && measure.bottomColor) next.bottomColor = measure.bottomColor;
	if (!row.top && measure.top) next.top = measure.top;
	if (!row.bottom && measure.bottom) next.bottom = measure.bottom;
	if (!row.activity && measure.activity) next.activity = measure.activity;
	if (!row.location && measure.location) next.location = measure.location;
	return next;
}

export async function loadHttpImage(url: string): Promise<HTMLImageElement> {
	const image = new Image();
	image.crossOrigin = "anonymous";
	image.src = url;
	await image.decode();
	return image;
}

/** First frame that shows a person. The frame itself is not uploaded. */
export async function measureVideoFrame(url: string): Promise<LookMeasure | null> {
	const video = document.createElement("video");
	video.crossOrigin = "anonymous";
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	video.src = url;
	await new Promise<void>((resolve, reject) => {
		video.onloadeddata = () => resolve();
		video.onerror = () => reject(new Error("Could not read video"));
	});
	const duration = Number.isFinite(video.duration) ? video.duration : 0;
	for (const fraction of CLIP_FRAME_FRACTIONS) {
		const time = duration > 0 ? Math.min(duration - 0.05, Math.max(0.05, duration * fraction)) : 0;
		video.currentTime = time;
		await new Promise<void>((resolve) => {
			video.onseeked = () => resolve();
		});
		const width = video.videoWidth || 0;
		const height = video.videoHeight || 0;
		if (!width || !height) continue;
		const measure = await measureImageSource(video, width, height);
		if (measure.pose || measure.buildRatio !== undefined) return measure;
	}
	return null;
}

export type InspectLooksResult = {
	/** Every picture, ranked by build within its pose, measured ones tagged. */
	images: AvatarMediaRef[];
	/** The new look of each video measured, by clip id. */
	clipLooks: Map<string, Partial<AvatarMediaRef>>;
	tried: number;
	/** Items that could not be measured (a model or the file would not load); they stay uninspected. */
	failed: number;
};

/**
 * Inspect up to `limit` of an avatar's uninspected pictures and videos in this
 * tab, then rank every picture's and video's build within its pose. Nothing
 * is saved: the caller keeps the result (the account's avatar on our server, a
 * guest's in this browser). `srcFor` turns an address the browser cannot load
 * as it is (a `local://` one) into one it can, with a release for afterwards.
 */
export async function inspectLooks(opts: {
	images: AvatarMediaRef[];
	clips: Array<{ id: string; url: string; look?: Partial<AvatarMediaRef> | null }>;
	limit: 50 | 100;
	onStep?: (done: number, total: number) => void;
	srcFor?: (url: string) => Promise<{ src: string; release?: () => void }>;
}): Promise<InspectLooksResult> {
	const { avatarStillRefs } = await import("@/lib/avatar/meshes");
	const { nextInspectTargets, scorePoseBuilds } = await import("@/lib/vision/look-measure");
	const { images, clips, limit, onStep } = opts;
	const srcFor = opts.srcFor ?? (async (url: string): Promise<{ src: string; release?: () => void }> => ({ src: url }));
	const targets = nextInspectTargets(
		avatarStillRefs(images),
		clips.map((c) => ({ id: c.id, url: c.url, look: c.look ?? null })),
		limit,
	);
	let nextImages = images;
	const clipLooks = new Map<string, Partial<AvatarMediaRef>>();
	let failed = 0;
	for (let i = 0; i < targets.length; i++) {
		onStep?.(i + 1, targets.length);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const target = targets[i];
		if (!target) continue;
		let release: (() => void) | undefined;
		try {
			const now = new Date().toISOString();
			const loaded = await srcFor(target.url);
			release = loaded.release;
			if (target.kind === "photo") {
				const image = await loadHttpImage(loaded.src);
				const measure = await measureImageSource(image, image.naturalWidth, image.naturalHeight);
				nextImages = nextImages.map((row) => (row.url === target.url ? applyMeasure(row, measure, now) : row));
			} else if (target.id) {
				const measure = await measureVideoFrame(loaded.src);
				if (!measure) continue;
				clipLooks.set(target.id, applyMeasure({ url: target.url }, measure, now));
			}
		} catch {
			// Left uninspected.
			failed++;
		} finally {
			release?.();
		}
	}
	const clipRows = clips.map((clip) => ({
		kind: "clip" as const,
		url: clip.url,
		clipId: clip.id,
		action: clipLooks.get(clip.id)?.action ?? clip.look?.action,
		buildRatio: clipLooks.get(clip.id)?.buildRatio ?? clip.look?.buildRatio,
		origin: clip.look?.origin,
		duplicateOf: undefined,
	}));
	const rankedAll = scorePoseBuilds([...nextImages, ...clipRows], (row) => row.action);
	const ranked = rankedAll.filter((row) => !("kind" in row && row.kind === "clip")) as AvatarMediaRef[];
	for (const row of rankedAll) {
		if (!("kind" in row) || row.kind !== "clip") continue;
		const prev = clipLooks.get(row.clipId) ?? clips.find((c) => c.id === row.clipId)?.look ?? {};
		clipLooks.set(row.clipId, { ...prev, build: row.build, buildRatio: row.buildRatio, action: row.action });
	}
	return { images: ranked, clipLooks, tried: targets.length, failed };
}
