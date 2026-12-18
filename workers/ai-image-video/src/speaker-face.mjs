/**
 * Which half of a two-person frame MuseTalk should see.
 * Face scores win when they disagree; hint breaks ties / missing faces.
 */

export function chooseSpeakerSide({ leftFace, rightFace, hint } = {}) {
	const l = Number(leftFace);
	const r = Number(rightFace);
	const haveL = Number.isFinite(l);
	const haveR = Number.isFinite(r);
	const fallback = hint === "right" ? "right" : hint === "left" ? "left" : null;
	if (haveL && haveR) {
		if (Math.abs(l - r) < 0.05) return fallback ?? (l >= r ? "left" : "right");
		return l > r ? "left" : "right";
	}
	if (haveL) return "left";
	if (haveR) return "right";
	return fallback;
}

function clampKeep(keep, fallback) {
	return Math.min(0.95, Math.max(0.3, Number(keep) || fallback));
}

function even(n) {
	return Math.trunc(Number(n) / 2) * 2;
}

/** Same math as speakerCropFilter, in pixels so we can overlay the result. */
export function speakerCropRect(width, height, side, keep = 0.45) {
	const k = clampKeep(keep, 0.45);
	const w = even(width / 2);
	const h = Math.trunc((height * k) / 16) * 16;
	const x = side === "right" ? even(Math.max(0, width - w)) : 0;
	return { x, y: 0, w: Math.max(2, w), h: Math.max(16, h) };
}

/**
 * Drop a top-anchored crop when the mouth is clipped by its bottom edge.
 * A mouth already inside, or far below the crop, stays put — a full-body
 * chest must not pull the window off the head. Keep in sync with
 * `_shift_crop_for_mouth` in the locked ImageToVideo node.
 */
export function shiftCropForMouth(y, cropH, frameH, mouthY) {
	const top = Math.max(0, Math.trunc(Number(y) || 0));
	const nh = Math.max(16, Math.trunc(Number(cropH) || 16));
	const fh = Math.max(nh, Math.trunc(Number(frameH) || nh));
	const mouth = Number(mouthY);
	if (!Number.isFinite(mouth)) return top;
	const margin = Math.max(8, Math.trunc(nh * 0.12));
	const limit = top + nh - margin;
	if (mouth <= limit) return top;
	const overshoot = mouth - limit;
	if (overshoot > nh * 0.22) return top;
	const shifted = Math.min(fh - nh, Math.max(0, Math.round(mouth - nh + margin)));
	return Math.trunc(shifted / 16) * 16;
}

/**
 * Slide a top-anchored crop down to a subject that sits under an empty
 * backdrop. A plate that already fills the top (subjectTop missing) stays
 * put. Keep in sync with `_shift_crop_for_subject` in ImageToVideo.
 */
export function shiftCropForSubject(y, cropH, frameH, subjectTop) {
	const top = Math.max(0, Math.trunc(Number(y) || 0));
	const nh = Math.max(16, Math.trunc(Number(cropH) || 16));
	const fh = Math.max(nh, Math.trunc(Number(frameH) || nh));
	const subject = Number(subjectTop);
	if (!Number.isFinite(subject)) return top;
	const pad = Math.max(8, Math.trunc(nh * 0.04));
	const target = Math.max(0, Math.trunc(subject) - pad);
	if (target <= top) return top;
	const shifted = Math.min(fh - nh, target);
	return Math.trunc(shifted / 16) * 16;
}

const SUBJECT_CORNER = 8;
const SUBJECT_MATCH = 28;
const SUBJECT_ROW = 0.96;
const SUBJECT_MIN_FRAC = 0.06;
const SUBJECT_MAX_FRAC = 0.72;

function cornerPatch(rgb, width, height, x0, y0) {
	const rs = [];
	const gs = [];
	const bs = [];
	const x1 = Math.min(width, x0 + SUBJECT_CORNER);
	const y1 = Math.min(height, y0 + SUBJECT_CORNER);
	for (let y = y0; y < y1; y++) {
		for (let x = x0; x < x1; x++) {
			const i = (y * width + x) * 3;
			rs.push(rgb[i]);
			gs.push(rgb[i + 1]);
			bs.push(rgb[i + 2]);
		}
	}
	if (!rs.length) return null;
	const mid = (ch) => {
		const s = ch.slice().sort((a, b) => a - b);
		return s[s.length >> 1];
	};
	const spread = (ch) => {
		let lo = 255;
		let hi = 0;
		for (const v of ch) {
			if (v < lo) lo = v;
			if (v > hi) hi = v;
		}
		return hi - lo;
	};
	return {
		rgb: [mid(rs), mid(gs), mid(bs)],
		spread: Math.max(spread(rs), spread(gs), spread(bs)),
	};
}

/**
 * First content row when every corner is the same flat backdrop.
 * A full-bleed plate (outdoor garden, a face that touches the top) returns
 * null so the close crop stays top-anchored. rgb is tightly packed RGB8.
 */
export function subjectTopFromRgb(rgb, width, height) {
	const w = Math.trunc(Number(width) || 0);
	const h = Math.trunc(Number(height) || 0);
	if (!rgb || w < 32 || h < 32 || rgb.length < w * h * 3) return null;
	const corners = [
		cornerPatch(rgb, w, h, 0, 0),
		cornerPatch(rgb, w, h, w - SUBJECT_CORNER, 0),
		cornerPatch(rgb, w, h, 0, h - SUBJECT_CORNER),
		cornerPatch(rgb, w, h, w - SUBJECT_CORNER, h - SUBJECT_CORNER),
	];
	if (corners.some((c) => !c || c.spread > 18)) return null;
	const bg = [0, 0, 0];
	for (const c of corners) {
		bg[0] += c.rgb[0];
		bg[1] += c.rgb[1];
		bg[2] += c.rgb[2];
	}
	bg[0] /= 4;
	bg[1] /= 4;
	bg[2] /= 4;
	for (let i = 0; i < 4; i++) {
		for (let j = i + 1; j < 4; j++) {
			const a = corners[i].rgb;
			const b = corners[j].rgb;
			const d = Math.max(
				Math.abs(a[0] - b[0]),
				Math.abs(a[1] - b[1]),
				Math.abs(a[2] - b[2]),
			);
			if (d > 24) return null;
		}
	}
	let top = null;
	for (let y = 0; y < h; y++) {
		let close = 0;
		const row = y * w * 3;
		for (let x = 0; x < w; x++) {
			const i = row + x * 3;
			const d = Math.max(
				Math.abs(rgb[i] - bg[0]),
				Math.abs(rgb[i + 1] - bg[1]),
				Math.abs(rgb[i + 2] - bg[2]),
			);
			if (d <= SUBJECT_MATCH) close += 1;
		}
		if (close / w < SUBJECT_ROW) {
			top = y;
			break;
		}
	}
	if (top == null) return null;
	if (top < h * SUBJECT_MIN_FRAC || top > h * SUBJECT_MAX_FRAC) return null;
	return top;
}

function plainBackdrop(rgb, w, h) {
	const corners = [
		cornerPatch(rgb, w, h, 0, 0),
		cornerPatch(rgb, w, h, w - SUBJECT_CORNER, 0),
		cornerPatch(rgb, w, h, 0, h - SUBJECT_CORNER),
		cornerPatch(rgb, w, h, w - SUBJECT_CORNER, h - SUBJECT_CORNER),
	];
	if (corners.some((c) => !c || c.spread > 18)) return null;
	const bg = [0, 0, 0];
	for (const c of corners) {
		bg[0] += c.rgb[0];
		bg[1] += c.rgb[1];
		bg[2] += c.rgb[2];
	}
	bg[0] /= 4;
	bg[1] /= 4;
	bg[2] /= 4;
	for (let i = 0; i < 4; i++) {
		for (let j = i + 1; j < 4; j++) {
			const a = corners[i].rgb;
			const b = corners[j].rgb;
			const d = Math.max(
				Math.abs(a[0] - b[0]),
				Math.abs(a[1] - b[1]),
				Math.abs(a[2] - b[2]),
			);
			if (d > 24) return null;
		}
	}
	return bg;
}

/**
 * Head box on a flat backdrop, before the shoulders widen. A full-bleed
 * plate returns null so the garden close crop stays top-anchored.
 * Keep in sync with `_head_on_plain_backdrop` in the locked ImageToVideo node.
 * @param {Uint8Array} rgb
 */
export function headOnPlainBackdrop(rgb, width, height) {
	const w = Math.trunc(Number(width) || 0);
	const h = Math.trunc(Number(height) || 0);
	if (!rgb || w < 32 || h < 32 || rgb.length < w * h * 3) return null;
	const bg = plainBackdrop(rgb, w, h);
	if (!bg) return null;
	const rows = [];
	let content = 0;
	for (let y = 0; y < h; y++) {
		let left = -1;
		let right = -1;
		let n = 0;
		const row = y * w * 3;
		for (let x = 0; x < w; x++) {
			const i = row + x * 3;
			const d = Math.max(
				Math.abs(rgb[i] - bg[0]),
				Math.abs(rgb[i + 1] - bg[1]),
				Math.abs(rgb[i + 2] - bg[2]),
			);
			if (d > SUBJECT_MATCH) {
				n += 1;
				if (left < 0) left = x;
				right = x;
			}
		}
		content += n;
		if (n > w * 0.02) rows.push({ y, left, right, span: right - left });
	}
	if (rows.length < 8 || content > w * h * 0.72) return null;
	const subjectTop = rows[0].y;
	const subjectBot = rows[rows.length - 1].y;
	const subjectH = Math.max(1, subjectBot - subjectTop);
	const crown = rows.filter((r) => r.y < subjectTop + subjectH * 0.12);
	const crownSpan = crown.reduce((sum, r) => sum + r.span, 0) / Math.max(1, crown.length);
	const head = [];
	let prev = crownSpan;
	for (const row of rows) {
		if (row.y < subjectTop) continue;
		if (head.length > 4 && row.span > prev * 1.45 && row.span - prev > w * 0.12) break;
		head.push(row);
		prev = prev * 0.85 + row.span * 0.15;
	}
	if (head.length < 4) return null;
	const x0 = Math.min(...head.map((r) => r.left));
	const x1 = Math.max(...head.map((r) => r.right));
	return { x: x0, y: head[0].y, w: x1 - x0, h: head[head.length - 1].y - head[0].y };
}

/** Square close crop on a plain-backdrop head so a later cover resize keeps the snout. */
export function placeHeadCrop(frameW, frameH, cropH, head) {
	const fw = Math.max(16, Math.trunc(Number(frameW) || 16));
	const fh = Math.max(16, Math.trunc(Number(frameH) || 16));
	const side = Math.max(16, Math.min(fw, fh, Math.trunc(Number(cropH) || 16)));
	const pad = Math.max(8, Math.trunc(side * 0.04));
	const hx = Math.trunc(Number(head?.x) || 0);
	const hy = Math.trunc(Number(head?.y) || 0);
	const hw = Math.max(1, Math.trunc(Number(head?.w) || 1));
	let x = hw <= side ? hx - Math.trunc((side - hw) / 2) : hx + Math.trunc((hw - side) / 2);
	let y = Math.max(0, hy - pad);
	x = Math.max(0, Math.min(fw - side, x));
	y = Math.max(0, Math.min(fh - side, y));
	x = Math.trunc(x / 16) * 16;
	y = Math.trunc(y / 16) * 16;
	if (x + side > fw) x = Math.max(0, fw - side);
	if (y + side > fh) y = Math.max(0, fh - side);
	return { x, y, w: side, h: side };
}

/** ImageToVideo upper-body crop (keep≈0.62, 18% side margins, 16px snap). */
export function bustCropRect(width, height, keep = 0.62, mouthY, subjectTop) {
	const k = clampKeep(keep, 0.62);
	const margin = Math.trunc((width * 0.18) / 16) * 16;
	const w = Math.max(2, even(width - 2 * margin));
	const h = Math.max(16, Math.trunc((height * k) / 16) * 16);
	const y0 = shiftCropForSubject(0, h, height, subjectTop);
	const y = shiftCropForMouth(y0, h, height, mouthY);
	return { x: margin, y, w, h };
}

/** Head plate side MuseTalk 1.5 crops its 256 face from. A 40px mouth on a walk will not detect. */
export const TALKING_PLATE_MIN_SIDE = 512;

/**
 * Fallback when the face detector misses. Full-body walks keep the face in a
 * small top-center patch — 50%×42% of a letterboxed 16:9 made a giant head.
 */
export function headCropRect(width, height) {
	const w0 = Math.max(2, even(width));
	const h0 = Math.max(16, even(height));
	const portrait = h0 >= w0;
	const h = Math.max(16, Math.trunc((h0 * (portrait ? 0.22 : 0.28)) / 16) * 16);
	const w = Math.max(2, even(w0 * (portrait ? 0.4 : 0.22)));
	const x = even(Math.max(0, (w0 - w) / 2));
	return {
		x: Math.min(x, Math.max(0, w0 - w)),
		y: 0,
		w: Math.min(w, w0),
		h: Math.min(h, h0),
	};
}

export function offsetRect(rect, ox, oy) {
	return {
		x: (Number(rect?.x) || 0) + (Number(ox) || 0),
		y: (Number(rect?.y) || 0) + (Number(oy) || 0),
		w: Math.max(2, Number(rect?.w) || 2),
		h: Math.max(16, Number(rect?.h) || 16),
	};
}

/** Head box inside the non-black content (portrait still letterboxed to 16:9). */
export function headCropInFrame(width, height, content) {
	const cw = Number(content?.w);
	const ch = Number(content?.h);
	if (
		cw >= 16 &&
		ch >= 16 &&
		cw * ch < Number(width) * Number(height) * 0.92
	) {
		return offsetRect(headCropRect(cw, ch), content.x, content.y);
	}
	return headCropRect(width, height);
}

function asKps(raw) {
	const pts = raw?.kps;
	if (!Array.isArray(pts) || pts.length < 5) return null;
	const out = [];
	for (const p of pts.slice(0, 5)) {
		const x = Number(Array.isArray(p) ? p[0] : p?.x);
		const y = Number(Array.isArray(p) ? p[1] : p?.y);
		if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
		out.push([x, y]);
	}
	return out;
}

function asBox(raw) {
	if (!raw || typeof raw !== "object") return null;
	const w = Number(raw.w);
	const h = Number(raw.h);
	if (!(w >= 8 && h >= 8)) return null;
	const box = {
		x: Number(raw.x) || 0,
		y: Number(raw.y) || 0,
		w,
		h,
		hit: raw.hit !== false,
	};
	if (raw.bridged) {
		box.bridged = true;
		box.hit = false;
	}
	if (raw.det_score != null) box.det_score = Number(raw.det_score);
	// Real face or drawn one, from a YuNet track (scripts/face-box.py); the overlay reads it.
	if (raw.photo_score != null) box.photo_score = Number(raw.photo_score);
	const kps = asKps(raw);
	if (kps) box.kps = kps;
	return box;
}

const TINY_MIN = 48;
const TINY_AREA = 0.012;
const YAW_MAX = 0.38;
const JUMP_FRAC = 0.55;
const EDGE_PX = 2;

/**
 * @typedef {{ x: number, y: number, w: number, h: number, hit?: boolean, kps?: number[][] }} FaceBox
 */

/**
 * Why a frame must not receive a mouth paste. null = usable.
 * @param {FaceBox | null | undefined} box
 * @param {number} fw
 * @param {number} fh
 * @param {FaceBox | null | undefined} [prev]
 * @returns {string | null}
 */
export function skipReason(box, fw, fh, prev = null) {
	const b = asBox(box);
	if (!b || b.hit === false) return "miss";
	if (Math.min(b.w, b.h) < TINY_MIN || b.w * b.h < Number(fw) * Number(fh) * TINY_AREA) {
		return "tiny";
	}
	if (
		b.x <= EDGE_PX ||
		b.x + b.w >= Number(fw) - EDGE_PX ||
		b.y + b.h >= Number(fh) - EDGE_PX
	) {
		return "edge";
	}
	if (b.kps?.length >= 5) {
		const [le, re, nose, ml, mr] = b.kps;
		const eyeDist = Math.abs(re[0] - le[0]);
		const eyeMidX = (le[0] + re[0]) / 2;
		if (eyeDist < Math.max(4, b.w * 0.12)) return "yaw";
		if (Math.abs(nose[0] - eyeMidX) / Math.max(1, eyeDist) > YAW_MAX) return "yaw";
		if (ml[1] < nose[1] && mr[1] < nose[1]) return "lookdown";
		const eyeY = (le[1] + re[1]) / 2;
		if (eyeY - b.y < b.h * 0.08) return "lookdown";
	}
	if (prev && Number(prev.w) > 0) {
		const pcx = Number(prev.x) + Number(prev.w) / 2;
		const pcy = Number(prev.y) + Number(prev.h) / 2;
		const cx = b.x + b.w / 2;
		const cy = b.y + b.h / 2;
		const dist = Math.hypot(cx - pcx, cy - pcy);
		if (dist > JUMP_FRAC * Number(prev.w)) return "jump";
	}
	return null;
}

export function frameUsable(box, fw, fh, prev = null) {
	return skipReason(box, fw, fh, prev) == null;
}

export function faceTrackUsableCount(boxes, width, height) {
	const src = Array.isArray(boxes) ? boxes : [];
	let n = 0;
	let prev = null;
	for (const raw of src) {
		if (frameUsable(raw, width, height, prev)) {
			n += 1;
			prev = raw;
		}
	}
	return n;
}

/**
 * Hold last hit, then EMA so a walk does not jitter the overlay.
 * @param {Array<FaceBox | null | undefined>} boxes
 * @param {{ alpha?: number }} [opts]
 * @returns {Array<(FaceBox & { kps?: number[][] }) | null>}
 */
export function fillFaceTrack(boxes, { alpha = 0.28 } = {}) {
	const src = Array.isArray(boxes) ? boxes : [];
	const a = Math.min(1, Math.max(0.05, Number(alpha) || 0.45));
	const filled = [];
	let last = null;
	for (const raw of src) {
		const cur = asBox(raw) ?? last;
		if (!cur) {
			filled.push(null);
			continue;
		}
		last = cur;
		filled.push(cur);
	}
	const first = filled.find(Boolean) ?? null;
	const started = filled.map((b) => b ?? first);
	let ema = null;
	let emaKps = null;
	return started.map((cur) => {
		if (!cur) return null;
		if (!ema) {
			ema = { x: cur.x, y: cur.y, w: cur.w, h: cur.h };
			emaKps = cur.kps ? cur.kps.map((p) => [...p]) : null;
		} else {
			ema = {
				x: ema.x + (cur.x - ema.x) * a,
				y: ema.y + (cur.y - ema.y) * a,
				w: ema.w + (cur.w - ema.w) * a,
				h: ema.h + (cur.h - ema.h) * a,
			};
			if (cur.kps) {
				if (!emaKps) emaKps = cur.kps.map((p) => [...p]);
				else {
					emaKps = emaKps.map((p, i) => [
						p[0] + (cur.kps[i][0] - p[0]) * a,
						p[1] + (cur.kps[i][1] - p[1]) * a,
					]);
				}
			}
		}
		const box = {
			x: even(ema.x),
			y: even(ema.y),
			w: even(ema.w),
			h: even(ema.h),
		};
		if (emaKps) box.kps = emaKps.map((p) => [...p]);
		return box;
	});
}

export function faceTrackHits(boxes) {
	const n = Array.isArray(boxes) ? boxes.length : 0;
	if (!n) return 0;
	return boxes.filter((b) => asBox(b)).length / n;
}

export function parseCropdetect(stderr) {
	const lines = String(stderr ?? "").split("\n");
	let last = null;
	for (const line of lines) {
		const m = line.match(/crop=(\d+):(\d+):(\d+):(\d+)/);
		if (!m) continue;
		last = {
			w: Number(m[1]),
			h: Number(m[2]),
			x: Number(m[3]),
			y: Number(m[4]),
		};
	}
	return last;
}

export function cropFilterFromRect(rect) {
	return `crop=${rect.w}:${rect.h}:${rect.x}:${rect.y}`;
}

/** MuseTalk returns the 512² plate it was given. That crop must never become the file. */
/** Dest mouth ROI Laplacian + face score. Unsure → stylized. */
export const TALKING_STYLE_LAPLACIAN_PHOTO = 120;
export const TALKING_STYLE_LAPLACIAN_MEDIAN = 8;
export const TALKING_STYLE_TEXTURED = 0.38;
export const TALKING_STYLE_DET_PHOTO = 0.8;

export function classifyTalkingStyle({
	laplacianVar,
	laplacianMedian,
	texturedFraction,
	detScore,
} = {}) {
	const v = Number(laplacianVar);
	const m = Number(laplacianMedian);
	const t = Number(texturedFraction);
	const s = Number(detScore);
	if (Number.isFinite(t) && t < TALKING_STYLE_TEXTURED) return "stylized";
	if (
		Number.isFinite(v) &&
		v >= TALKING_STYLE_LAPLACIAN_PHOTO &&
		Number.isFinite(m) &&
		m >= TALKING_STYLE_LAPLACIAN_MEDIAN &&
		Number.isFinite(s) &&
		s >= TALKING_STYLE_DET_PHOTO
	) {
		return "photo";
	}
	return "stylized";
}

export function talkingNeedsOverlay(wideSize, talkSize) {
	const ww = Number(wideSize?.width);
	const wh = Number(wideSize?.height);
	const tw = Number(talkSize?.width);
	const th = Number(talkSize?.height);
	if (!(ww > 0 && wh > 0 && tw > 0 && th > 0)) return true;
	return tw * th < ww * wh * 0.85;
}

/**
 * Scale the MuseTalk clip onto the original motion frame.
 * Edges blend back into the wide shot so two people stay in frame.
 */
export function overlayTalkingFilter(rect, feather = 12) {
	const x = Math.max(0, Number(rect?.x) || 0);
	const y = Math.max(0, Number(rect?.y) || 0);
	const w = Math.max(2, Number(rect?.w) || 2);
	const h = Math.max(2, Number(rect?.h) || 2);
	const fit = `[1:v]scale=${w}:${h}:force_original_aspect_ratio=decrease[spk]`;
	const f = Math.max(
		0,
		Math.min(32, Math.floor(Math.min(w, h) / 6), Number(feather) || 0),
	);
	if (f <= 0) {
		return `${fit};[0:v][spk]overlay=${x}+(${w}-overlay_w)/2:${y}+(${h}-overlay_h)/2:eof_action=pass`;
	}
	// Fit (never stretch) into the dest. Unused dest stays the wide shot so a
	// 512² plate cannot inflate to half the frame.
	// Mouth sits ~70% down a face plate. Center-align lifts it onto the nose
	// when the dest box is taller than the square talking clip.
	return `[0:v]crop=${w}:${h}:${x}:${y}[hole];${fit};[hole][spk]overlay=(W-w)/2:(H-h)*0.70:eof_action=pass[mix];[0:v][mix]overlay=${x}:${y}:eof_action=pass`;
}

/** ffmpeg crop+scale so MuseTalk sees one upper-body half. */
export function speakerCropFilter(side, keep = 0.45) {
	const k = clampKeep(keep, 0.45);
	const h = `trunc(ih*${k}/16)*16`;
	const w = "trunc(iw/2/2)*2";
	const x = side === "right" ? `iw-${w}` : "0";
	return `crop=${w}:${h}:${x}:0,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
}
