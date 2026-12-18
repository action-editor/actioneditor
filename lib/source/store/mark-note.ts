/**
 * What the note on a records mark means for the readers
 * (source_record_marks.error after a finished write).
 * Pure, no
 * imports: the writer (write.ts) words its split note here, and both
 * currentness tests (read.ts recordsCurrent, reach-read.ts markCurrent) read
 * notes here, so the text and its reading cannot drift apart.
 *
 * One note is information only: what a split upload's write leaves when it
 * read rows from every part the file has and the shape rules refused
 * nothing, exactly `a split file, written whole from M of its M part(s)`
 * with nothing before or after it. Every other note means the records do
 * not answer for that address, and its readers read rows:
 *   - a skip (`skipped: ...`);
 *   - refused records (`N record(s) refused by the shape rules: ...`, alone
 *     or after `; `);
 *   - records made from another address's rows (`made from the rows of ...`,
 *     alone for a whole file, after the split note for a copy of a part
 *     whose start was read from the part);
 *   - a split file written from fewer parts than it has (N of M, N < M): a
 *     part held no rows, so its stretch is missing or answered by the part
 *     before;
 *   - a failure's reason, and any text this code does not know (an older
 *     writer's).
 * The marks already written carry today's text and are read by the same
 * rule: nothing is rewritten.
 */

/** none: no note. information: a split file written whole from all its parts, nothing refused. blocking: the records do not answer for the address. */
export type MarkNote = "none" | "information" | "blocking";

/** The split note, numbers as the writer writes them (no sign, no leading zero), and nothing else. */
const SPLIT_WHOLE = /^a split file, written whole from ([1-9]\d*) of its ([1-9]\d*) part\(s\)$/;

/** The note a split file's write leaves on its parts' marks: the rows of `parts` of its `of` parts went in. Another note may follow after `; `. */
export function splitWrittenNote(parts: number, of: number): string {
	return `a split file, written whole from ${parts} of its ${of} part(s)`;
}

/** What a mark's note means (module note). An empty note is none, as a null one is. */
export function markNote(note: unknown): MarkNote {
	if (!note) return "none";
	if (typeof note !== "string") return "blocking";
	const split = SPLIT_WHOLE.exec(note);
	return split && split[1] === split[2] ? "information" : "blocking";
}
