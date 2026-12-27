/**
 * Where a transcription in a page picks up again. The page saves the words
 * so far and the chunk count after every chunk (the transcript row's
 * transcript_chunks_done / _total); a retry on the same or another machine
 * reads them here and hands them to transcribeMediaUrl, so the chunks already
 * heard are not heard again. The Transcribe button reads them the same way
 * when it is pressed (loadSavedTranscribeResume, or the record of a file on
 * this computer).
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

/** What a part-way save says beside its words, for the run that carries on from it. */
export function resumeMarks(progress: { unit?: "chunks" | "parts"; language?: string | null }): {
	resumeUnit?: "parts";
	languageHeard?: string;
} {
	return {
		...(progress.unit === "parts" ? PARTS_RESUME_MARK : {}),
		...(progress.language ? { languageHeard: progress.language } : {}),
	};
}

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

/** The saved part of an account's file, read from its transcript row; null when there is none or it cannot be read. */
export async function loadSavedTranscribeResume(
	file: { provider: string; fileId: string; sourceId?: string },
	signal?: AbortSignal,
): Promise<PageTranscribeResume | null> {
	const query = new URLSearchParams({ provider: file.provider, fileIds: file.fileId });
	if (file.sourceId) query.set("sourceId", file.sourceId);
	try {
		const res = await fetch(`/api/external-transcripts?${query}`, { credentials: "same-origin", signal });
		if (!res.ok) return null;
		const { items } = (await res.json()) as { items?: Record<string, Parameters<typeof pageTranscribeResume>[0]> };
		return pageTranscribeResume(items?.[file.fileId]);
	} catch {
		return null;
	}
}

/** The saved part of a file on this computer, whose record keeps it in this browser. */
export function localTranscribeResume(
	partial: { words: unknown[]; languageHeard?: string; chunksDone: number; chunksTotal: number } | null | undefined,
): PageTranscribeResume | null {
	if (!partial) return null;
	return pageTranscribeResume({
		transcript_status: "processing",
		transcript_json: { words: partial.words, languageHeard: partial.languageHeard },
		transcript_chunks_done: partial.chunksDone,
		transcript_chunks_total: partial.chunksTotal,
	});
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

/** Words of an unfinished run arrived this lately: another machine or tab is still on it. A chunk on a processor alone can take minutes. */
export const STILL_GROWING_MS = 5 * 60_000;

/** A row written this lately, as it is first read, is taken to be another machine's work in hand. */
export const FRESH_ROW_MS = 3 * 60_000;

const stoppedKey = (provider: string, fileId: string) => `ae.transcribe-stopped:${provider}:${fileId}`;

/** A run was stopped in this browser with this many chunks saved: until the row says more, nobody is on it. */
export function noteStoppedHere(provider: string, fileId: string, chunksDone: number | null): void {
	try {
		if (chunksDone == null) localStorage.removeItem(stoppedKey(provider, fileId));
		else localStorage.setItem(stoppedKey(provider, fileId), String(chunksDone));
	} catch {
		// No storage (a private window): Resume waits until the row has been quiet for a while.
	}
}

/** Whether the row stands where a run stopped in this browser left it. */
export function stoppedHere(provider: string, fileId: string, chunksDone: number | null | undefined): boolean {
	try {
		const at = localStorage.getItem(stoppedKey(provider, fileId));
		return at != null && at === String(Number(chunksDone) || 0);
	} catch {
		return false;
	}
}

/**
 * A row marked failed that holds words of its run: Pause cancels the run's job,
 * and a cancelled job marks its file failed. The previewer shows those words
 * with Resume beside them, as it does for a row still marked processing.
 */
export function failedWithWords(row: { transcript_status?: string | null; transcript_json?: { words?: readonly unknown[] | null } | null } | null | undefined): boolean {
	return row?.transcript_status === "failed" && (row.transcript_json?.words?.length ?? 0) > 0;
}

/** What the previewer remembers between two reads of a file's row. */
export type TranscriptGrowth = { words: number; at: number };

/**
 * Words saved by a run that has not finished, as the previewer reads a row: how
 * far it got, and whether more are still arriving: the row was written lately
 * (`ageMs`, on the server's clock) or grew since the last read. A row a run
 * stopped here left (`stopped`) is nobody's until it grows.
 */
export function readUnfinished(
	row: {
		status: string;
		words: number;
		chunksDone?: number | null;
		chunksTotal?: number | null;
		ageMs?: number | null;
		stopped?: boolean;
	},
	was: TranscriptGrowth | null,
	now: number,
): { unfinished: { done: number; total: number; growing: boolean } | null; growth: TranscriptGrowth | null } {
	const open = row.status === "processing" || row.status === "failed";
	if (!open) return { unfinished: null, growth: null };
	const at = was && row.words > was.words ? now : (was?.at ?? 0);
	const growth = { words: row.words, at };
	if (row.words === 0) return { unfinished: null, growth };
	return {
		unfinished: {
			done: Number(row.chunksDone) || 0,
			total: Number(row.chunksTotal) || 0,
			growing:
				row.status === "processing" &&
				!row.stopped &&
				(now - at < STILL_GROWING_MS || (row.ageMs != null && row.ageMs < FRESH_ROW_MS)),
		},
		growth,
	};
}
