/**
 * How /api/media/search folds the moments pass (lib/media/search) into its
 * federated name and transcript results. Pure, so it can be tested without a
 * request; route files may only export their handlers.
 */

import {
	type FileResult,
	type MatchSource,
	type MomentHit,
	reachableKeyOf,
} from "@/lib/media/search/types";

/**
 * What the moments pass looks at beside the route's own name search: words
 * said, vision captions, on-screen text, object and entity tags. Not `visual`,
 * which starts a job.
 */
export const MOMENT_SOURCES: MatchSource[] = [
	"transcript",
	"caption",
	"ocr",
	"object",
	"entity",
];

/** Moments, and files, the pass returns at most. */
export const MOMENT_LIMIT = 60;

/** A result's file, keyed the way media search keys it: `provider::fileId`. */
export function momentFileKey(row: { provider?: string; fileId: string }): string {
	return reachableKeyOf(row.provider ?? "", row.fileId);
}

/** How many of `moments` fall in each file. */
export function countMomentsByFile(moments: readonly MomentHit[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const m of moments) {
		const key = reachableKeyOf(m.provider, m.fileId);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/**
 * `momentCount` on each row whose file has moments in the response, so the
 * count always matches what the client can list. Other rows are unchanged.
 */
export function withMomentCounts<
	T extends { provider?: string; fileId: string; momentCount?: number },
>(rows: readonly T[], counts: ReadonlyMap<string, number>): T[] {
	return rows.map((row) => {
		const count = counts.get(momentFileKey(row)) ?? 0;
		return count > 0 ? { ...row, momentCount: count } : row;
	});
}

/** `coverage` and `durationSec` on each row whose file was measured. Other rows are unchanged. */
export function withCoverage<T extends { provider?: string; fileId: string }>(
	rows: readonly T[],
	byFile: Readonly<Record<string, { share: number; durationSec: number }>>,
): Array<T & { coverage?: number; durationSec?: number }> {
	return rows.map((row) => {
		const held = byFile[momentFileKey(row)];
		return held ? { ...row, coverage: held.share, durationSec: held.durationSec } : row;
	});
}

/** Files the moments pass found that no listed row already has, in its order (best first). */
export function unlistedFiles(
	found: readonly FileResult[],
	listed: ReadonlyArray<{ provider?: string; fileId: string }>,
): FileResult[] {
	const seen = new Set(listed.map(momentFileKey));
	const out: FileResult[] = [];
	for (const file of found) {
		const key = reachableKeyOf(file.provider, file.fileId);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(file);
	}
	return out;
}
