/** Output frame for a still or a video. Custom ratios are width:height, a decimal, or explicit pixels. */

const STILL_LONG = 1024;
const STILL_MIN = 256;
const STILL_MAX_EDGE = 1536;
const STILL_MAX_PIXELS = 1328 * 1328;
const VIDEO_MAX_LONG = 832;
const VIDEO_MAX_SHORT = 480;

const STILL_PRESETS = [
	{ ratio: 9 / 16, width: 768, height: 1344 },
	{ ratio: 2 / 3, width: 768, height: 1152 },
	{ ratio: 4 / 5, width: 832, height: 1040 },
	{ ratio: 3 / 4, width: 768, height: 1024 },
	{ ratio: 1, width: 1024, height: 1024 },
	{ ratio: 3 / 2, width: 1152, height: 768 },
	{ ratio: 4 / 3, width: 1024, height: 768 },
	{ ratio: 16 / 9, width: 1344, height: 768 },
	{ ratio: 21 / 9, width: 1344, height: 576 },
];

const VIDEO_PRESETS = [
	{ ratio: 16 / 9, width: 832, height: 480 },
	{ ratio: 9 / 16, width: 480, height: 832 },
	{ ratio: 1, width: 480, height: 480 },
];

function snap(value, step, min) {
	const n = Math.round(Number(value) / step) * step;
	return Math.max(min, n);
}

function capStill(width, height) {
	let w = snap(Math.min(STILL_MAX_EDGE, Math.max(STILL_MIN, width)), 16, STILL_MIN);
	let h = snap(Math.min(STILL_MAX_EDGE, Math.max(STILL_MIN, height)), 16, STILL_MIN);
	if (w * h <= STILL_MAX_PIXELS) return { width: w, height: h };
	const scale = Math.sqrt(STILL_MAX_PIXELS / (w * h));
	w = snap(w * scale, 16, STILL_MIN);
	h = snap(h * scale, 16, STILL_MIN);
	while (w * h > STILL_MAX_PIXELS && (w > STILL_MIN || h > STILL_MIN)) {
		if (w >= h && w > STILL_MIN) w -= 16;
		else h = Math.max(STILL_MIN, h - 16);
	}
	return { width: w, height: h };
}

function capVideo(width, height) {
	const w0 = Math.max(16, Number(width));
	const h0 = Math.max(16, Number(height));
	const long = Math.max(w0, h0);
	const short = Math.min(w0, h0);
	const scale = Math.min(VIDEO_MAX_LONG / long, VIDEO_MAX_SHORT / short, 1);
	return {
		width: snap(w0 * scale, 16, 16),
		height: snap(h0 * scale, 16, 16),
	};
}

/**
 * "9:16", "9/16", "1.91:1", "2.35", or explicit pixels "1080x1920".
 * Returns { ratio } or { width, height }.
 */
export function parseFrameSpec(raw) {
	const text = String(raw || "").trim().toLowerCase().replace(/\s+/g, "");
	if (!text) return null;
	const pixels = text.match(/^(\d{2,5})[x×](\d{2,5})$/);
	if (pixels) {
		const width = Number(pixels[1]);
		const height = Number(pixels[2]);
		if (width >= 64 && height >= 64) return { width, height };
	}
	const pair = text.match(/^(\d+(?:\.\d+)?)[:/](\d+(?:\.\d+)?)$/);
	if (pair) {
		const width = Number(pair[1]);
		const height = Number(pair[2]);
		if (width >= 64 && height >= 64) return { width, height };
		if (width > 0 && height > 0) return { ratio: width / height };
	}
	const decimal = Number(text);
	if (Number.isFinite(decimal) && decimal > 0.05 && decimal < 20) return { ratio: decimal };
	return null;
}

export function backgroundMode(value) {
	const mode = String(value || "").trim().toLowerCase();
	if (mode === "inpaint" || mode === "extend" || mode === "ends") return "inpaint";
	if (mode === "redraw" || mode === "sides" || mode === "new") return "redraw";
	return "auto";
}

function sizeFromRequest(request, presets, cap, longEdge) {
	const spec = parseFrameSpec(request.aspectRatio);
	const width = positive(request.width);
	const height = positive(request.height);
	if (width && height) return cap(width, height);
	if (spec?.width && spec?.height && !width && !height) return cap(spec.width, spec.height);
	const ratio = spec?.ratio || (width && height ? width / height : 0);
	if (spec?.width && width) return cap(width, width / (spec.width / spec.height));
	if (spec?.width && height) return cap(height * (spec.width / spec.height), height);
	if (!ratio) return null;
	if (width) return cap(width, width / ratio);
	if (height) return cap(height * ratio, height);
	const known = presets.find((preset) => Math.abs(preset.ratio - ratio) < 0.02);
	if (known) return cap(known.width, known.height);
	if (ratio >= 1) return cap(longEdge, longEdge / ratio);
	return cap(longEdge * ratio, longEdge);
}

function positive(value) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

export function resolveStillSize(request) {
	return sizeFromRequest(request || {}, STILL_PRESETS, capStill, STILL_LONG);
}

export function resolveVideoSize(request) {
	return sizeFromRequest(request || {}, VIDEO_PRESETS, capVideo, VIDEO_MAX_LONG);
}

/**
 * New pixels at or under this share of the finished frame are an outpaint.
 * Keep in lockstep with OUTPAINT_MAX_NEW_FRACTION in lib/image/compose.ts.
 */
const OUTPAINT_MAX_NEW_FRACTION = 0.08;

/**
 * How a photo sits inside the requested frame without cropping the subject.
 * "ends" paints a small new border. "sides" builds a new background and
 * the subjects are placed back on it.
 */
export function frameFit(sourceWidth, sourceHeight, targetWidth, targetHeight) {
	const sw = Number(sourceWidth);
	const sh = Number(sourceHeight);
	const tw = Number(targetWidth);
	const th = Number(targetHeight);
	if (!(sw > 0 && sh > 0 && tw > 0 && th > 0)) return { plan: "same", pad: 0 };
	const scale = Math.min(tw / sw, th / sh);
	const drawnW = sw * scale;
	const drawnH = sh * scale;
	const pad = Math.max(tw - drawnW, th - drawnH);
	const added = 1 - (drawnW * drawnH) / (tw * th);
	let plan = "same";
	if (added >= 0.02) plan = added <= OUTPAINT_MAX_NEW_FRACTION ? "ends" : "sides";
	return { plan, pad, added };
}

export function chooseFramePlan(fit, mode, { background = false, extraSubjects = false } = {}) {
	if (background || extraSubjects || mode === "redraw") return "sides";
	return fit.plan;
}

/** Place cutouts along the bottom of the frame, sharing the height. */
export function layoutCutouts(frameW, frameH, sizes) {
	const list = Array.isArray(sizes) ? sizes.filter((s) => s.width > 0 && s.height > 0) : [];
	if (!list.length) return [];
	const gap = Math.round(frameW * 0.04);
	let boxes = list.map((s) => {
		const height = Math.round(frameH * 0.72);
		return { width: Math.max(8, Math.round(height * (s.width / s.height))), height };
	});
	let total = boxes.reduce((sum, box) => sum + box.width, 0) + gap * Math.max(0, boxes.length - 1);
	if (total > frameW * 0.92) {
		const scale = (frameW * 0.92) / total;
		boxes = boxes.map((box) => ({
			width: Math.max(8, Math.round(box.width * scale)),
			height: Math.max(8, Math.round(box.height * scale)),
		}));
		total = boxes.reduce((sum, box) => sum + box.width, 0) + gap * Math.max(0, boxes.length - 1);
	}
	let x = Math.round((frameW - total) / 2);
	return boxes.map((box) => {
		const placed = { ...box, x, y: frameH - box.height - Math.round(frameH * 0.04) };
		x += box.width + gap;
		return placed;
	});
}
