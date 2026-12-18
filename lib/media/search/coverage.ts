/**
 * lib/media/search/coverage.ts — how much of a file a search matched.
 *
 * "This whole video is a Zoom call" is an answer, not noise, and across a
 * company's videos it is what separates a full call from a passing mention. So
 * a matcher's hits are measured against the file's length: its time is cut into
 * buckets and coverage is the share of buckets with a hit. Words said are left
 * out (a word is a place someone said it) and so is the looks-like pass (it
 * returns only its best windows, which say nothing about the rest of the file).
 *
 * The server measures this in SQL (search_file_coverage), because its row caps
 * would cut the hits of a long file short; hits found in this browser use
 * coverageFromHits. Both cut time with coverageBucketSec.
 *
 * Pure: no imports but the types, safe in browser bundles.
 */

import type { FileMatch, MatchSource } from "./types";

/** At this share a file is "mostly this": its hits come back as one row. */
export const MOSTLY_SHARE = 0.5;
/** At this share a file is called the whole video, since a still can miss a shot or two. */
export const WHOLE_SHARE = 0.9;

/** The matchers that can say what a file is. */
export const COVERAGE_SOURCES: readonly MatchSource[] = ["caption", "ocr", "object", "entity"];

/** A bucket stays wider than the gap between stills, which real files space up to 16 s apart. */
const MIN_BUCKET_SEC = 16;
const MAX_BUCKET_SEC = 30;

/** One bucket's width for a file this long. search_file_coverage uses the same formula. */
export function coverageBucketSec(durationSec: number): number {
	return Math.min(MAX_BUCKET_SEC, Math.max(MIN_BUCKET_SEC, durationSec / 20));
}

export interface SourceCoverage {
	/** 0..1 of the file. */
	share: number;
	t0: number;
	t1: number;
}

export interface FileCoverage {
	durationSec: number;
	/** 0..1 of the file with a hit from any of the matchers. */
	share: number;
	bySource: Partial<Record<MatchSource, SourceCoverage>>;
}

/** Measured from hits in hand. Null without a length to measure against. */
export function coverageFromHits(
	hits: ReadonlyArray<{ source?: MatchSource; t0: number; t1: number }>,
	durationSec: number | null | undefined,
): FileCoverage | null {
	const counted = hits.filter((hit) => hit.source && COVERAGE_SOURCES.includes(hit.source));
	if (typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec <= 0) return null;
	const length = Math.max(durationSec, ...counted.map((hit) => Math.max(hit.t0, hit.t1)));
	const bucketSec = coverageBucketSec(length);
	const total = Math.max(1, Math.ceil(length / bucketSec));
	const all = new Set<number>();
	const perSource = new Map<MatchSource, { buckets: Set<number>; t0: number; t1: number }>();
	for (const hit of counted) {
		const source = hit.source as MatchSource;
		const end = Math.max(hit.t0, hit.t1);
		let held = perSource.get(source);
		if (!held) {
			held = { buckets: new Set(), t0: hit.t0, t1: end };
			perSource.set(source, held);
		}
		held.t0 = Math.min(held.t0, hit.t0);
		held.t1 = Math.max(held.t1, end);
		const first = Math.min(total - 1, Math.floor(hit.t0 / bucketSec));
		const last = Math.min(total - 1, Math.floor(end / bucketSec));
		for (let bucket = first; bucket <= last; bucket++) {
			held.buckets.add(bucket);
			all.add(bucket);
		}
	}
	const bySource: FileCoverage["bySource"] = {};
	for (const [source, held] of perSource) {
		bySource[source] = { share: held.buckets.size / total, t0: held.t0, t1: held.t1 };
	}
	return { durationSec: length, share: all.size / total, bySource };
}

/** The matchers a file is mostly made of. */
export function mostlySources(coverage: FileCoverage | null | undefined): Set<MatchSource> {
	const out = new Set<MatchSource>();
	for (const source of COVERAGE_SOURCES) {
		const held = coverage?.bySource[source];
		if (held && held.share >= MOSTLY_SHARE) out.add(source);
	}
	return out;
}

/** Files that are mostly the query, most covered first; or the rest, in the order given. */
export function filterByFileMatch<T extends { coverage?: number }>(rows: readonly T[], match: FileMatch): T[] {
	const mostly = (row: T) => (row.coverage ?? 0) >= MOSTLY_SHARE;
	if (match === "contains") return rows.filter((row) => !mostly(row));
	return rows.filter(mostly).sort((a, b) => (b.coverage ?? 0) - (a.coverage ?? 0));
}

/** "Whole video", or "72% of the video". */
export function coverageLabel(share: number): string {
	if (share >= WHOLE_SHARE) return "Whole video";
	return `${Math.max(1, Math.round(share * 100))}% of the video`;
}
