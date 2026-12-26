/**
 * empty-run.ts — Why a run had nothing to render, in words the person or their
 * AI app can act on.
 *
 * Such a run used to answer { ok: true, jobs: 1, count: 0 }, which reads as a
 * finished video: the caller went on to check and post one that did not exist.
 */

export interface EmptyRun {
	/** One video per liked clip (clipMatch.expand "clips×rows"), not one per row. */
	perClip: boolean;
	/** Rows there are to render, before any range is applied. */
	rows: number;
	/** The rows asked for, 1-based. */
	range?: { from: number; to: number };
	/** The clips asked for by id, or picked in the Generate tab. */
	chosen?: string[];
	/** Liked clips on the pipeline's sources, by id. */
	liked: Array<{ id: string; title?: string }>;
	/** What the sources hold, when it was read for this run. */
	sources?: { files: number; ideas: number };
}

/** Clips named in the answer, so the caller can pick a right one. */
const NAMED = 8;

/** A last row past this is "to the end", not a row number. */
const MAX_ROW = 1_000_000;

const s = (n: number) => (n === 1 ? "" : "s");

const none = "No video was made:";

/** A run that needs the liked clips when some of them could not be read (runNeedsClipList). */
export function clipsUnreadReason(why: string): string {
	return `${none} the liked clips of this pipeline's sources could not all be read (${why}), and a run without them would show other footage. Try again.`;
}

export function emptyRunReason(run: EmptyRun): string {
	if (run.perClip && run.liked.length === 0) {
		const { files, ideas } = run.sources ?? { files: -1, ideas: -1 };
		if (files === 0) {
			return `${none} this pipeline has no video or audio file selected as a source, so there are no liked clips to render. Select the files (source_select_for_pipeline), then like the clip ideas to use (clip_choose_ideas).`;
		}
		if (ideas === 0) {
			return `${none} the ${files === 1 ? "file" : `${files} files`} selected in this pipeline ${files === 1 ? "has" : "have"} no clip ideas yet. Make some (clip_generate_ideas or clip_add_idea) and like the ones to render (clip_choose_ideas).`;
		}
		if (ideas > 0) {
			return `${none} none of the ${ideas} clip idea${s(ideas)} on this pipeline's selected files is liked. Like the ones to render (clip_choose_ideas), then run it again.`;
		}
		return `${none} this pipeline has no liked clips. Like the clip ideas to render, then run it again.`;
	}
	if (run.perClip && run.chosen?.length) {
		const what = run.chosen.length === 1 ? "the chosen clip is not a liked clip" : `none of the ${run.chosen.length} chosen clips is a liked clip`;
		const named = run.liked.slice(0, NAMED).map((c) => (c.title ? `${c.id} (${c.title})` : c.id));
		const more = run.liked.length - named.length;
		return `${none} ${what} on this pipeline's selected files. The liked ones: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
	}
	if (run.range && run.rows > 0) {
		const { from, to } = run.range;
		const asked = from === to ? `row ${from} does` : to > MAX_ROW ? `rows from ${from} on do` : `rows ${from} to ${to} do`;
		return `${none} ${asked} not exist. There ${run.rows === 1 ? "is 1 row" : `are ${run.rows} rows`} to render.`;
	}
	return `${none} there was nothing to render. Add a row to the Merge Data table, or like a clip idea.`;
}

/** The clips asked for that are not liked ones here, so the answer can say they were left out. */
export function clipsNotLiked(chosen: readonly string[] | undefined, liked: ReadonlyArray<{ id: string }>): string[] {
	if (!chosen?.length) return [];
	const have = new Set(liked.map((c) => c.id));
	return chosen.filter((id) => !have.has(id));
}

/**
 * A run that ended before a video was even tried: no liked clip, a table with no rows, no template,
 * settings that could not be read. It says nothing about the device it was asked on.
 */
export class NothingToRenderError extends Error {
	readonly name = "NothingToRenderError";
}

/** Reasons kept in the message of a run that made nothing. */
const REASONS = 4;

/** The one message for a run that ended with no video, from the errors it gathered. */
export function nothingMadeMessage(errors: readonly string[]): string {
	const all = errors.map((e) => e.trim()).filter(Boolean);
	const seen = [...new Set(all)];
	if (seen.length === 0) return "No video was made, and the run gave no reason. Try again.";
	if (seen.length === 1) return seen[0].startsWith("No video was made") ? seen[0] : `No video was made. ${seen[0]}`;
	const more = seen.length - REASONS;
	return `No video was made. ${seen.slice(0, REASONS).join(" | ")}${more > 0 ? ` | and ${more} more` : ""}`;
}
