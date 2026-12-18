/**
 * Another pass over a file that already has ideas.
 * When a pipeline run still has
 * idea budget but no file left that it has not clipped, the agent asks an
 * already-clipped file again: the job carries `ideasPass` (2, 3, …), and the
 * run skips the moments the file's earlier ideas use, keeps those ideas and
 * adds the new ones after them.
 *
 * Plain code: the tab, the desktop app, a Space and our boxes all run it.
 */

/** The job argument naming which pass this is. Absent means the first. */
export const IDEAS_PASS_ARG = "ideasPass";

/** The most passes over one file for one list: the first and two more. */
export const MAX_IDEAS_PASSES = 3;

type Range = { start_sec: number; end_sec: number };

/** Which pass a clip-ideas job is: 1 unless it names a later one. */
export function ideasPassOf(args: Record<string, unknown> | null | undefined): number {
	const n = Number(args?.[IDEAS_PASS_ARG]);
	return Number.isInteger(n) && n > 1 ? n : 1;
}

/**
 * True when `segment` shares at least half of the shorter of itself and one of
 * `taken`: the same moment, told again.
 */
export function repeatsTakenMoment(segment: Range, taken: readonly Range[]): boolean {
	const length = segment.end_sec - segment.start_sec;
	if (!(length > 0)) return false;
	return taken.some((range) => {
		const shared = Math.min(segment.end_sec, range.end_sec) - Math.max(segment.start_sec, range.start_sec);
		if (shared <= 0) return false;
		const shorter = Math.min(length, range.end_sec - range.start_sec);
		return shorter > 0 && shared >= shorter / 2;
	});
}
