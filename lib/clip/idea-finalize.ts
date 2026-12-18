/**
 * The last pass over a run's clip ideas, after scoring and the quality
 * pipeline. Boundary refinement can widen a clip into its neighbours and the
 * long-clip split can hand back sub-clips that overlap, so the set the
 * detector deduplicated before scoring is not the set that leaves it. This
 * pass keeps the better of any two ideas that cover the same moment and
 * gives every idea its own reason.
 */

import { sharedLength } from "../linking/spans";

export type FinalizableIdea = {
	start_sec: number;
	end_sec: number;
	text?: string;
	title?: string;
	reason?: string;
	score?: number;
	hook_quality?: number;
};

/** Overlap below this, in seconds or as a share of the shorter idea, is edge padding, not a shared moment. */
const EDGE_OVERLAP_SEC = 2;
const EDGE_OVERLAP_SHARE = 0.15;
/** Two ideas sharing more than this share of the shorter one are the same idea. */
const SAME_IDEA_SHARE = 0.5;

function overlapSec(a: FinalizableIdea, b: FinalizableIdea): number {
	return sharedLength({ t0: a.start_sec, t1: a.end_sec }, { t0: b.start_sec, t1: b.end_sec });
}

function lengthSec(idea: FinalizableIdea): number {
	return Math.max(0, idea.end_sec - idea.start_sec);
}

/** How the ideas rank when two compete for one moment: composite score, then hook. Ties keep the input order. */
function rank(a: FinalizableIdea, b: FinalizableIdea): number {
	const score = (b.score ?? 0) - (a.score ?? 0);
	if (score !== 0) return score;
	return (b.hook_quality ?? 0) - (a.hook_quality ?? 0);
}

/** True when the two ideas share more than edge padding. */
export function ideasTouch(a: FinalizableIdea, b: FinalizableIdea): boolean {
	const shared = overlapSec(a, b);
	if (shared <= 0) return false;
	const shorter = Math.min(lengthSec(a), lengthSec(b));
	return shared > Math.max(EDGE_OVERLAP_SEC, shorter * EDGE_OVERLAP_SHARE);
}

/** True when the two ideas are one moment: more than half of the shorter one is shared, a clip inside a longer one included. */
export function ideasOverlapSubstantially(a: FinalizableIdea, b: FinalizableIdea): boolean {
	const shared = overlapSec(a, b);
	if (shared <= 0) return false;
	const shorter = Math.min(lengthSec(a), lengthSec(b));
	if (shorter <= 0) return true;
	return shared / shorter > SAME_IDEA_SHARE;
}

/**
 * Keep the better of overlapping ideas. Best first, an idea is dropped when it
 * is substantially the same moment as one already kept, when it reaches into
 * two or more kept ideas, or when the kept idea it reaches into already
 * reaches into another (so no kept idea overlaps two others). Ideas that only
 * share edge padding all stay. The kept ideas come back in their original order.
 */
export function dedupeOverlappingIdeas<T extends FinalizableIdea>(ideas: T[]): T[] {
	const ranked = ideas
		.map((idea, index) => ({ idea, index }))
		.filter(({ idea }) => Number.isFinite(idea.start_sec) && Number.isFinite(idea.end_sec))
		.sort((a, b) => rank(a.idea, b.idea) || a.index - b.index);
	const kept: Array<{ idea: T; index: number }> = [];
	for (const entry of ranked) {
		const same = kept.some((k) => ideasOverlapSubstantially(entry.idea, k.idea));
		if (same) continue;
		const touched = kept.filter((k) => ideasTouch(entry.idea, k.idea));
		if (touched.length >= 2) continue;
		if (touched.some((t) => kept.some((k) => k !== t && ideasTouch(t.idea, k.idea)))) continue;
		kept.push(entry);
	}
	return kept.sort((a, b) => a.index - b.index).map((k) => k.idea);
}

/** A reason reduced to its words, for comparing two reasons. */
export function reasonKey(reason: string | undefined): string {
	return String(reason ?? "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function reasonWords(key: string): Set<string> {
	return new Set(key.split(" ").filter((w) => w.length > 2));
}

/** True when two reasons say the same thing: equal once punctuation and case go, or ≥ 85% the same words. */
export function reasonsNearlyIdentical(a: string | undefined, b: string | undefined): boolean {
	const ka = reasonKey(a);
	const kb = reasonKey(b);
	if (!ka || !kb) return false;
	if (ka === kb) return true;
	const wa = reasonWords(ka);
	const wb = reasonWords(kb);
	if (wa.size < 4 || wb.size < 4) return false;
	let shared = 0;
	for (const w of wa) if (wb.has(w)) shared++;
	return shared / (wa.size + wb.size - shared) >= 0.85;
}

function clock(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A reason only this idea can have: its own opening words and where it sits. */
export function reasonFromIdea(idea: FinalizableIdea): string {
	const words = String(idea.text ?? "").trim().split(/\s+/).filter(Boolean);
	const opening = words.slice(0, 12).join(" ");
	const span = `${clock(idea.start_sec)}-${clock(idea.end_sec)}`;
	if (opening) {
		return `Opens on "${opening}${words.length > 12 ? "…" : ""}" (${span}), a ${Math.round(lengthSec(idea))} s moment that stands on its own.`;
	}
	const title = String(idea.title ?? "").trim();
	return title
		? `"${title}" (${span}) is its own ${Math.round(lengthSec(idea))} s moment.`
		: `The ${Math.round(lengthSec(idea))} s moment at ${span}.`;
}

/**
 * No two ideas leave with the same reason. Best first, an idea whose reason
 * repeats (or nearly repeats) one already given keeps its place but gets a
 * reason built from its own words. Empty reasons are left empty.
 */
export function distinctIdeaReasons<T extends FinalizableIdea>(ideas: T[]): T[] {
	const order = ideas.map((idea, index) => ({ idea, index })).sort((a, b) => rank(a.idea, b.idea) || a.index - b.index);
	const given: string[] = [];
	const out = [...ideas];
	for (const { idea, index } of order) {
		const reason = String(idea.reason ?? "");
		if (!reasonKey(reason)) continue;
		if (given.some((r) => reasonsNearlyIdentical(r, reason))) {
			const own = reasonFromIdea(idea);
			out[index] = { ...idea, reason: own };
			given.push(own);
			continue;
		}
		given.push(reason);
	}
	return out;
}

/** The best `cap` ideas, in their original order. */
export function capIdeas<T extends FinalizableIdea>(ideas: T[], cap?: number): T[] {
	if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0 || ideas.length <= cap) return ideas;
	const keep = new Set(
		ideas
			.map((idea, index) => ({ idea, index }))
			.sort((a, b) => rank(a.idea, b.idea) || a.index - b.index)
			.slice(0, Math.max(1, Math.round(cap)))
			.map((entry) => entry.index),
	);
	return ideas.filter((_, index) => keep.has(index));
}

/** Overlap dedupe, the cap, then distinct reasons. Order is kept. */
export function finalizeIdeaSet<T extends FinalizableIdea>(ideas: T[], opts?: { maxIdeas?: number }): T[] {
	return distinctIdeaReasons(capIdeas(dedupeOverlappingIdeas(ideas), opts?.maxIdeas));
}
