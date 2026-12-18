/**
 * The pure parts of editor_compare_media, shared by the tab handler
 * (packages/actioneditor-editor/services/browser-compare.ts) and mirrored from the
 * box's workers/ai-image-video/src/similarity.mjs and gate-still.mjs
 * (test/media-compare.test.ts holds them in lockstep): face cosine, the RGB
 * histogram body score, and the keep / discard decision.
 */

export const DEFAULT_MIN_FACE = 0.4;
export const DEFAULT_MIN_BODY = 0.25;
export const HISTOGRAM_SIDE = 64;

export function cosine(a: ArrayLike<number> | null | undefined, b: ArrayLike<number> | null | undefined): number {
	if (!a?.length || !b?.length || a.length !== b.length) return 0;
	let na = 0;
	let nb = 0;
	let dot = 0;
	for (let i = 0; i < a.length; i++) {
		na += a[i] * a[i];
		nb += b[i] * b[i];
		dot += a[i] * b[i];
	}
	const d = Math.sqrt(na) * Math.sqrt(nb);
	return d < 1e-12 ? 0 : dot / d;
}

/** 32 bins per channel over interleaved pixels; `stride` is 3 for RGB, 4 for RGBA. */
export function rgbHistogram(pixels: ArrayLike<number>, stride: 3 | 4 = 3): number[] {
	const bins = 32;
	const hist = new Array<number>(bins * 3).fill(0);
	const n = Math.floor(pixels.length / stride);
	if (n === 0) return hist;
	for (let i = 0; i < n; i++) {
		for (let c = 0; c < 3; c++) {
			const b = Math.min(31, Math.floor((pixels[i * stride + c] / 256) * 32));
			hist[c * 32 + b] += 1;
		}
	}
	return hist.map((x) => x / n);
}

export type CompareReason = "ok" | "no-face" | "similarity" | "nudity";

export interface SimilarityDecision {
	keep: boolean;
	reason: CompareReason;
	face: number | null;
	body: number | null;
}

export function decideSimilarity(opts: {
	face: number | null;
	body: number | null;
	minFace?: number | null;
	minBody?: number | null;
	requireFace?: boolean;
}): SimilarityDecision {
	const minFace = opts.minFace ?? DEFAULT_MIN_FACE;
	const minBody = opts.minBody ?? DEFAULT_MIN_BODY;
	const requireFace = opts.requireFace !== false;
	if (opts.face == null) {
		if (requireFace) return { keep: false, reason: "no-face", face: null, body: opts.body ?? null };
		if (opts.body != null && opts.body < minBody) return { keep: false, reason: "similarity", face: null, body: opts.body };
		return { keep: true, reason: "ok", face: null, body: opts.body ?? null };
	}
	if (opts.face < minFace) return { keep: false, reason: "similarity", face: opts.face, body: opts.body ?? null };
	if (opts.body != null && opts.body < minBody) return { keep: false, reason: "similarity", face: opts.face, body: opts.body };
	return { keep: true, reason: "ok", face: opts.face, body: opts.body ?? null };
}

export interface CompareKept {
	url: string;
	face: number | null;
	body: number | null;
	nsfw: boolean;
}

export interface CompareDiscarded {
	reason: CompareReason;
	face: number | null;
	body: number | null;
	url?: string;
	issues?: string[];
}

/** One scored still, the shape gate-still.mjs returns before the batch sorts it. */
export interface GatedStill {
	keep: boolean;
	reason: CompareReason;
	nsfw: boolean;
	face: number | null;
	body: number | null;
	hasFace: boolean;
	issues?: string[];
	useAsReference?: boolean;
}

/**
 * The still's own gate, before any similarity: nudity discards it (never a
 * URL), a missing face discards it when faces are required, and without a
 * reference yet it is kept and may become the reference.
 */
export function gateStill(
	nude: { pass: boolean; nsfw: boolean; hasFace: boolean; issues?: string[] },
	opts: { requireFace?: boolean; hasReference: boolean },
): GatedStill | null {
	if (!nude.pass) {
		return { keep: false, reason: "nudity", nsfw: true, face: null, body: null, hasFace: nude.hasFace, issues: nude.issues ?? [] };
	}
	const requireFace = opts.requireFace !== false;
	if (requireFace && !nude.hasFace) {
		return { keep: false, reason: "no-face", nsfw: nude.nsfw, face: null, body: null, hasFace: false };
	}
	if (!opts.hasReference) {
		return { keep: true, reason: "ok", nsfw: nude.nsfw, face: null, body: null, hasFace: nude.hasFace, useAsReference: nude.hasFace || !requireFace };
	}
	return null;
}

/** The batch's rows from one gated still, as /control/compare returns them. */
export function sortGated(url: string, g: GatedStill, kept: CompareKept[], discarded: CompareDiscarded[]): void {
	if (!g.keep) {
		const row: CompareDiscarded = { reason: g.reason, face: g.face, body: g.body };
		if (g.issues?.length) row.issues = g.issues;
		if (g.reason !== "nudity") row.url = url;
		discarded.push(row);
		return;
	}
	kept.push({ url, face: g.face, body: g.body, nsfw: g.nsfw });
}
