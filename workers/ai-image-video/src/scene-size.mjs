/**
 * Wan scene size under the 832×480 cap (24GB).
 * 16:9 → 832×480, 9:16 → 480×832, 1:1 → 480×480.
 */

export const SCENE_MAX_LONG = 832;
export const SCENE_MAX_SHORT = 480;

export const SCENE_PRESETS = {
	"16:9": { width: 832, height: 480, ratio: "16:9", orientation: "landscape" },
	"9:16": { width: 480, height: 832, ratio: "9:16", orientation: "portrait" },
	"1:1": { width: 480, height: 480, ratio: "1:1", orientation: "square" },
};

function snap16(n) {
	return Math.max(16, Math.floor(Number(n) / 16) * 16);
}

export function normalizeSceneRatio(raw) {
	const s = String(raw ?? "")
		.trim()
		.replace(/\s+/g, "")
		.replace("/", ":");
	if (s === "16:9" || s === "1.777" || s === "widescreen") return "16:9";
	if (s === "9:16" || s === "0.5625" || s === "vertical") return "9:16";
	if (s === "1:1" || s === "1" || s === "square") return "1:1";
	return "";
}

export function normalizeSceneOrientation(raw) {
	const s = String(raw ?? "").trim().toLowerCase();
	if (s === "portrait" || s === "vertical") return "portrait";
	if (s === "landscape" || s === "horizontal") return "landscape";
	if (s === "square") return "square";
	return "";
}

export function clampSceneSize(width, height) {
	let w = Math.max(1, Number(width) || 1);
	let h = Math.max(1, Number(height) || 1);
	const long = Math.max(w, h);
	const short = Math.min(w, h);
	const scale = Math.min(SCENE_MAX_LONG / long, SCENE_MAX_SHORT / short, 1);
	w = snap16(w * scale);
	h = snap16(h * scale);
	const ratio = w === h ? "1:1" : w > h ? "16:9" : "9:16";
	const orientation = w === h ? "square" : w > h ? "landscape" : "portrait";
	return { width: w, height: h, ratio, orientation };
}

/**
 * MCP / workflow args → pixels. Image-following default stays in the
 * locked node (I2V with no ratio). No args here means T2V 16:9.
 */
export function resolveSceneSize(args = {}) {
	const w = Number(args.width);
	const h = Number(args.height);
	if (Number.isFinite(w) && Number.isFinite(h) && w >= 16 && h >= 16) {
		return { ...clampSceneSize(w, h), source: "pixels" };
	}
	const ratio = normalizeSceneRatio(args.ratio);
	if (ratio && SCENE_PRESETS[ratio]) {
		return { ...SCENE_PRESETS[ratio], source: "ratio" };
	}
	const orientation = normalizeSceneOrientation(args.orientation);
	if (orientation === "portrait") return { ...SCENE_PRESETS["9:16"], source: "orientation" };
	if (orientation === "square") return { ...SCENE_PRESETS["1:1"], source: "orientation" };
	if (orientation === "landscape") return { ...SCENE_PRESETS["16:9"], source: "orientation" };
	return { ...SCENE_PRESETS["16:9"], source: "default" };
}
