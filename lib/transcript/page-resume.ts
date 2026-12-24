/**
 * Where a transcription in a page picks up again. The page saves the words
 * so far and the chunk count after every chunk (the transcript row's
 * transcript_chunks_done / _total); a retry on the same or another machine
 * reads them here and hands them to transcribeMediaUrl, so the chunks already
 * heard are not heard again. The Transcribe button does the same with the
 * counts its list gave it.
 */

export interface ResumeWord {
	text: string;
	start: number;
	end: number;
}

export interface PageTranscribeResume {
	/** The first chunk still to hear (chunks before it are in `words`). */
	startChunk: number;
	/** The chunk count the saved words were counted against. */
	chunksTotal: number;
	words: ResumeWord[];
	/**
	 * What the counts count: a single file's 60 s chunks, or a split source's
	 * parts (its saves carry PARTS_RESUME_MARK). The two share the columns, so
	 * each run takes only its own kind.
	 */
	unit: "chunks" | "parts";
	/**
	 * The language the saved words were heard in, when the save said
	 * (languageHeard). The rest of the file is heard in it too: left to name
	 * the language again from a later stretch, Whisper can pick another one.
	 */
	language: string | null;
}

/** On the saved body of a split source's part-way save: its counts are parts. */
export const PARTS_RESUME_MARK = { resumeUnit: "parts" } as const;

/**
 * The saved part of a transcript row that stopped part-way, or null when
 * there is nothing to resume from: a finished row, no chunk count, no words.
 * A failed row keeps its words and counts, so it resumes too.
 */
export function pageTranscribeResume(
	row:
		| {
				transcript_status?: unknown;
				transcript_json?: unknown;
				transcript_chunks_done?: unknown;
				transcript_chunks_total?: unknown;
		  }
		| null
		| undefined,
): PageTranscribeResume | null {
	if (!row || row.transcript_status === "done") return null;
	const done = Number(row.transcript_chunks_done);
	const total = Number(row.transcript_chunks_total);
	if (!Number.isInteger(done) || !Number.isInteger(total) || done < 1 || done >= total) return null;
	const body = row.transcript_json as { words?: unknown; resumeUnit?: unknown; languageHeard?: unknown } | null | undefined;
	const raw = body?.words;
	if (!Array.isArray(raw)) return null;
	const words: ResumeWord[] = [];
	for (const w of raw) {
		if (!w || typeof w !== "object") continue;
		const { text, start, end } = w as { text?: unknown; start?: unknown; end?: unknown };
		if (typeof text !== "string" || !text.trim()) continue;
		if (typeof start !== "number" || typeof end !== "number") continue;
		if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
		words.push({ text, start, end });
	}
	if (words.length === 0) return null;
	const heard = typeof body?.languageHeard === "string" ? body.languageHeard.trim() : "";
	return {
		startChunk: done,
		chunksTotal: total,
		words,
		unit: body?.resumeUnit === "parts" ? "parts" : "chunks",
		language: heard || null,
	};
}

/**
 * The chunk a run starts at once it knows its own chunk count. Saved words
 * are only kept when they can be placed: there are some, the count they were
 * saved against is this run's count (a split source saves parts, not chunks,
 * in the same columns), and the start is inside the file. Otherwise 0: the
 * whole file is heard again.
 */
export function resumeStartChunk(opts: {
	startChunk: number;
	savedWords: number;
	/** The count the saved words were counted against, when the caller knows it. */
	savedTotal?: number | null;
	totalChunks: number;
}): number {
	const { startChunk, savedWords, savedTotal, totalChunks } = opts;
	if (!Number.isInteger(startChunk) || startChunk <= 0) return 0;
	if (savedWords <= 0) return 0;
	if (startChunk > totalChunks) return 0;
	if (savedTotal != null && savedTotal !== totalChunks) return 0;
	return startChunk;
}
