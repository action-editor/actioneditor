/**
 * From one RGBA frame to the tensors the index models take. One bilinear
 * sampler serves every model (the box resizes with ffmpeg; this is the
 * browser's equivalent), so a crop, a stretch and a letterbox all go through
 * the same code. Pure typed-array work, so it runs in a worker and in tests.
 */

import type { VisionBox } from "../math";
import { IMAGENET_MEAN, IMAGENET_STD } from "./decode";

export interface RgbaFrame {
	data: Uint8ClampedArray | Uint8Array;
	width: number;
	height: number;
}

export interface RgbImage {
	rgb: Uint8ClampedArray;
	width: number;
	height: number;
}

/** Bilinear sample of `region` (frame pixels) into an outW×outH RGB image. */
export function sampleRgb(frame: RgbaFrame, region: VisionBox, outW: number, outH: number): RgbImage {
	const { data, width: srcW, height: srcH } = frame;
	const rgb = new Uint8ClampedArray(outW * outH * 3);
	const sx = region.width / outW;
	const sy = region.height / outH;
	for (let y = 0; y < outH; y++) {
		const fy = Math.min(srcH - 1, Math.max(0, region.y + (y + 0.5) * sy - 0.5));
		const y0 = Math.floor(fy);
		const y1 = Math.min(srcH - 1, y0 + 1);
		const wy = fy - y0;
		for (let x = 0; x < outW; x++) {
			const fx = Math.min(srcW - 1, Math.max(0, region.x + (x + 0.5) * sx - 0.5));
			const x0 = Math.floor(fx);
			const x1 = Math.min(srcW - 1, x0 + 1);
			const wx = fx - x0;
			const o = (y * outW + x) * 3;
			for (let c = 0; c < 3; c++) {
				const a = data[(y0 * srcW + x0) * 4 + c];
				const b = data[(y0 * srcW + x1) * 4 + c];
				const d = data[(y1 * srcW + x0) * 4 + c];
				const e = data[(y1 * srcW + x1) * 4 + c];
				rgb[o + c] = (a * (1 - wx) + b * wx) * (1 - wy) + (d * (1 - wx) + e * wx) * wy;
			}
		}
	}
	return { rgb, width: outW, height: outH };
}

export function fullFrame(frame: { width: number; height: number }): VisionBox {
	return { x: 0, y: 0, width: frame.width, height: frame.height };
}

/** RGB → NCHW float32 with ImageNet mean/std (DINOv2, YOLOS). */
export function imagenetNchw(img: RgbImage): Float32Array {
	const n = img.width * img.height;
	const t = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) {
		t[i] = (img.rgb[i * 3] / 255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
		t[n + i] = (img.rgb[i * 3 + 1] / 255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
		t[2 * n + i] = (img.rgb[i * 3 + 2] / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
	}
	return t;
}

/** RGB → NCHW float32 as (x - offset) / divisor (AuraFace: 127.5/127.5). */
export function shiftedNchw(img: RgbImage, offset: number, divisor: number): Float32Array {
	const n = img.width * img.height;
	const t = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) {
		t[i] = (img.rgb[i * 3] - offset) / divisor;
		t[n + i] = (img.rgb[i * 3 + 1] - offset) / divisor;
		t[2 * n + i] = (img.rgb[i * 3 + 2] - offset) / divisor;
	}
	return t;
}

/** RGB → NCHW float32 in B, G, R order, 0 to 255 as they are (YuNet). */
export function bgrNchw(img: RgbImage): Float32Array {
	const n = img.width * img.height;
	const t = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) {
		t[i] = img.rgb[i * 3 + 2];
		t[n + i] = img.rgb[i * 3 + 1];
		t[2 * n + i] = img.rgb[i * 3];
	}
	return t;
}

/**
 * Aspect-preserving resize into the top-left of a black square (YuNet). The
 * returned image is `side`×`side`; `placed` is the frame's size inside it.
 */
export function letterboxRgb(frame: RgbaFrame, side: number, placed: { w: number; h: number }): RgbImage {
	const inner = sampleRgb(frame, fullFrame(frame), placed.w, placed.h);
	const rgb = new Uint8ClampedArray(side * side * 3);
	for (let y = 0; y < placed.h && y < side; y++) {
		const srcRow = y * placed.w * 3;
		const dstRow = y * side * 3;
		const w = Math.min(placed.w, side);
		rgb.set(inner.rgb.subarray(srcRow, srcRow + w * 3), dstRow);
	}
	return { rgb, width: side, height: side };
}

/**
 * PP-OCR input: a region sampled to outW×outH, written as BGR into a plane
 * `padW` wide (the recognizer pads short lines to 320), mean/std 0.5.
 */
export function ocrBgrNchw(frame: RgbaFrame, region: VisionBox, outW: number, outH: number, padW: number = outW): Float32Array {
	const img = sampleRgb(frame, region, outW, outH);
	const plane = outH * padW;
	const t = new Float32Array(3 * plane);
	for (let y = 0; y < outH; y++) {
		for (let x = 0; x < outW; x++) {
			const o = y * padW + x;
			const p = (y * outW + x) * 3;
			for (let c = 0; c < 3; c++) {
				t[(2 - c) * plane + o] = (img.rgb[p + c] / 255 - 0.5) / 0.5;
			}
		}
	}
	return t;
}

/** Clamp a box to the frame and give it at least `min` px each way. */
export function clampBox(box: VisionBox, frameW: number, frameH: number, min = 8): VisionBox {
	const x = Math.max(0, Math.min(frameW - min, Math.round(box.x)));
	const y = Math.max(0, Math.min(frameH - min, Math.round(box.y)));
	const width = Math.max(min, Math.min(frameW - x, Math.round(box.width)));
	const height = Math.max(min, Math.min(frameH - y, Math.round(box.height)));
	return { x, y, width, height };
}
