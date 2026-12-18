/**
 * Scene-timeline frames and source_moments rows, for the box runners that
 * save what they caption as they go: media_understand on a library file
 * (args.file) and source_index_moments. The TS twin is momentRowsFromFrames
 * / framesFromMoments in lib/source-vision/moments.ts, and
 * test/source-vision.test.ts holds the two in step. The app cleans every row
 * again before it saves one.
 */

/** The box's Qwen3-VL: every moment a box saves is saved under it. */
export const MOMENT_MODEL = "qwen3vl-8b";

const SCENE_FIELDS = ["setting", "action", "mood", "camera"];
/** What a describe names or reads, kept in the row's `structured`: lists of names and one line of text. */
const DETAIL_LISTS = ["people", "logos", "products"];
const MAX_TEXT = 2000;

/** { people?, logos?, products?, onScreenText? } from a frame's structured, or null when it has none. */
function detailsOf(s) {
	if (!s || typeof s !== "object") return null;
	const out = {};
	for (const key of DETAIL_LISTS) {
		const names = Array.isArray(s[key]) ? s[key].filter((n) => typeof n === "string" && n.trim()).map((n) => n.trim().slice(0, 120)) : [];
		if (names.length) out[key] = names;
	}
	const onScreenText = text(s.onScreenText);
	if (onScreenText) out.onScreenText = onScreenText.slice(0, 500);
	return Object.keys(out).length ? out : null;
}

function finite(v) {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function text(v) {
	if (typeof v !== "string") return undefined;
	const s = v.trim().slice(0, MAX_TEXT);
	return s || undefined;
}

function roundT(t) {
	return Math.round(t * 1000) / 1000;
}

/** The library file a job's frames come from: { provider, fileId, tOffsetSec } or null. */
export function momentFile(raw) {
	if (!raw || typeof raw !== "object") return null;
	const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
	const fileId = typeof raw.fileId === "string" ? raw.fileId.trim() : "";
	if (!provider || !fileId) return null;
	return { provider, fileId, tOffsetSec: finite(raw.tOffsetSec) ?? 0 };
}

/**
 * Timeline frames ({ t, description, imageUrl?, structured? }) as scene
 * moments on the source clock (t + tOffsetSec): one per time (the last),
 * ascending, a frame with no time or caption dropped.
 */
export function momentRowsFromFrames(frames, tOffsetSec = 0) {
	const offset = finite(tOffsetSec) ?? 0;
	const byTime = new Map();
	for (const frame of Array.isArray(frames) ? frames : []) {
		if (!frame || typeof frame !== "object") continue;
		const t = finite(frame.t);
		const caption = text(frame.description);
		if (t == null || !caption || !(t + offset >= 0)) continue;
		const tSec = roundT(t + offset);
		const row = { tSec, tEndSec: null, kind: "scene", caption };
		const s = frame.structured && typeof frame.structured === "object" ? frame.structured : null;
		for (const field of SCENE_FIELDS) {
			const value = text(s?.[field]);
			if (value) row[field] = value;
		}
		const details = detailsOf(s);
		if (details) row.structured = details;
		const still = [frame.imageUrl, frame.image_url].find((u) => typeof u === "string" && u.trim());
		// A cut URL does not load, so a long one is dropped, not clipped.
		row.stillUrl = still && still.trim().length <= MAX_TEXT ? still.trim() : null;
		byTime.set(tSec, row);
	}
	return [...byTime.values()].sort((a, b) => a.tSec - b.tSec);
}

/**
 * Saved scene moments as the frames a walk resumes from, on the clip's
 * clock (t = tSec - tOffsetSec, a moment before the clip starts dropped).
 * Only scene rows: a describe's caption spans stills and an ask's answer is
 * not a caption.
 */
export function framesFromMoments(rows, tOffsetSec = 0) {
	const offset = finite(tOffsetSec) ?? 0;
	const frames = [];
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!row || typeof row !== "object" || row.kind !== "scene") continue;
		const description = typeof row.caption === "string" ? row.caption.trim() : "";
		const t = roundT(Number(row.tSec) - offset);
		if (!description || !Number.isFinite(t) || t < 0) continue;
		const structured = { caption: description };
		for (const field of SCENE_FIELDS) {
			const value = row[field];
			if (typeof value === "string" && value.trim()) structured[field] = value.trim();
		}
		Object.assign(structured, detailsOf(row.structured) ?? {});
		frames.push({
			t: t === 0 ? 0 : t,
			description,
			...(row.stillUrl ? { imageUrl: row.stillUrl } : {}),
			structured,
		});
	}
	return frames.sort((a, b) => a.t - b.t);
}

/**
 * The scene moments the box's model already saved for a file this job holds
 * (GET /api/worker/moments), as frames on the clip's clock. [] when the app
 * does not answer: the run then describes every time again.
 */
export async function existingMomentFrames(opts) {
	try {
		const q = new URLSearchParams({
			jobId: String(opts.jobId ?? ""),
			instanceId: String(opts.instanceId ?? ""),
			provider: opts.file.provider,
			fileId: opts.file.fileId,
			model: opts.model ?? MOMENT_MODEL,
		});
		const res = await fetch(`${opts.appBaseUrl}/api/worker/moments?${q}`, {
			headers: { Authorization: `Bearer ${opts.controlToken}` },
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok) return [];
		const body = await res.json().catch(() => null);
		return framesFromMoments(body?.moments, opts.file.tOffsetSec ?? 0);
	} catch {
		return [];
	}
}

/**
 * One chunk of a file's new captions for the job PATCH's `momentChunk`, or
 * null when no frame makes a row.
 */
export function momentChunk(file, frames, model = MOMENT_MODEL) {
	const moments = momentRowsFromFrames(frames, file.tOffsetSec ?? 0);
	return moments.length ? { provider: file.provider, fileId: file.fileId, model, moments } : null;
}
