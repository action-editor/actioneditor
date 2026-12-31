import type { getServiceSupabase } from "@/lib/supabase/service";
import { isSaladTranscribeTool } from "@/lib/fleet/transcribe-replica";
import { fileStanding } from "@/lib/media/access";
import { fileTranscript, type TranscriptTable } from "@/lib/transcript/file";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { applyNoSpeechGuard, NO_SPEECH_MESSAGE } from "@/lib/transcript/no-speech";
import { joinTranscriptPieces } from "@/lib/transcript/words";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

const USER_UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** created_by is a uuid. Anything else is omitted so the transcript still saves. */
export function isTranscriptOwnerId(userId: string): boolean {
	return USER_UUID_RE.test(userId);
}

export interface TranscriptDoc {
	model?: string;
	language?: string;
	text?: string;
	words?: Array<{ text?: string; start?: number; end?: number } | unknown>;
	duration_sec?: number | null;
	version?: number;
	/** Set by applyNoSpeechGuard: Whisper heard music or silence; words are empty. */
	noSpeech?: boolean;
}

/** The job result a finished transcription reports (source_transcribe and friends). */
export function transcriptPreview(raw: TranscriptDoc | null | undefined) {
	const doc = raw ? applyNoSpeechGuard(raw) : raw;
	const text = typeof doc?.text === "string" ? doc.text : "";
	return {
		ok: true,
		wordCount: Array.isArray(doc?.words) ? doc.words.length : 0,
		durationSec: doc?.duration_sec ?? null,
		textPreview: text.slice(0, 500),
		...(doc?.noSpeech === true ? { noSpeech: true, message: NO_SPEECH_MESSAGE } : {}),
	};
}

function asDoc(result: unknown): TranscriptDoc | null {
	if (!result || typeof result !== "object") return null;
	const transcript = (result as { transcript?: unknown }).transcript;
	if (!transcript || typeof transcript !== "object") return null;
	return transcript as TranscriptDoc;
}

function docHasWords(doc: TranscriptDoc | null): boolean {
	return Array.isArray(doc?.words) && doc.words.length > 0;
}

function chunks(result: unknown): { done?: number; total?: number } {
	if (!result || typeof result !== "object") return {};
	const r = result as { chunksDone?: unknown; chunksTotal?: unknown };
	return {
		done: typeof r.chunksDone === "number" ? r.chunksDone : undefined,
		total: typeof r.chunksTotal === "number" ? r.chunksTotal : undefined,
	};
}

/** One chunk's words as a worker sends them (salad-transcribe chunkSaveResult). */
export interface TranscribeChunk {
	index: number;
	startSec: number;
	words: Array<{ text: string; start: number; end: number }>;
	language?: string;
}

/** The chunk a running save carries, or null (an old worker, or the opening save). */
export function chunkOf(result: unknown): TranscribeChunk | null {
	if (!result || typeof result !== "object") return null;
	const c = (result as { chunk?: unknown }).chunk as Partial<TranscribeChunk> | undefined;
	if (!c || typeof c !== "object") return null;
	const index = Number(c.index);
	if (!Number.isInteger(index) || index < 0) return null;
	const words = Array.isArray(c.words)
		? c.words.filter(
				(w): w is { text: string; start: number; end: number } =>
					!!w &&
					typeof w.text === "string" &&
					Number.isFinite(w.start) &&
					Number.isFinite(w.end),
			)
		: [];
	return {
		index,
		startSec: Number.isFinite(Number(c.startSec)) ? Number(c.startSec) : 0,
		words,
		...(typeof c.language === "string" && c.language ? { language: c.language } : {}),
	};
}

/** The key transcribe_chunks rows carry for one transcript row. */
export function chunkTargetKey(target: { table: string; match: Record<string, string> }): {
	target_table: string;
	target_key: string;
} {
	return { target_table: target.table, target_key: JSON.stringify(target.match) };
}

type TimedWord = { text: string; start: number; end: number };

/** Same tolerance as salad-transcribe mergeParts: a word the previous piece covered to within this is dropped. */
const OVERLAP_TOLERANCE_SEC = 0.15;

/** How far one 60 s chunk runs into the next (workers/transcribe/src/merge.mjs CHUNK_OVERLAP_SEC). */
export const TRANSCRIBE_CHUNK_OVERLAP_SEC = 10;

/** One word in source seconds, or null when it has no text or no length. */
function timedWord(w: unknown, offsetSec = 0): TimedWord | null {
	if (!w || typeof w !== "object") return null;
	const { text, start, end } = w as { text?: unknown; start?: unknown; end?: unknown };
	const t = String(text ?? "").trim();
	const s = Number(start) + offsetSec;
	const e = Number(end) + offsetSec;
	if (!t || !Number.isFinite(s) || !Number.isFinite(e) || !(e > s)) return null;
	return { text: t, start: s, end: e };
}

function timedWords(list: unknown): TimedWord[] {
	const out: TimedWord[] = [];
	for (const w of Array.isArray(list) ? list : []) {
		const word = timedWord(w);
		if (word) out.push(word);
	}
	return out;
}

function firstStart(words: readonly TimedWord[]): number {
	let first = Number.POSITIVE_INFINITY;
	for (const w of words) if (w.start < first) first = w.start;
	return first;
}

/**
 * What a transcript row says about the words it has saved, read without the
 * words: the status and two jsonb paths into the body, its own chunks_done
 * and its first word.
 */
export interface TranscriptRowProbe {
	status: string | null;
	/** transcript_json.chunks_done when it is a positive integer. */
	bodyChunksDone: number;
	/** Where the stored body's first word starts, in source seconds; null when it has none. */
	bodyFirstStart: number | null;
}

/** The probe's select list, after any plain columns the caller also needs. Never the body or a words list. */
export function transcriptProbeColumns(extra?: string): string {
	return [
		extra,
		"transcript_status",
		"body_chunks_done:transcript_json->chunks_done",
		"body_first_word:transcript_json->words->0",
	]
		.filter(Boolean)
		.join(", ");
}

export function transcriptProbeOf(row: unknown): TranscriptRowProbe {
	const r = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
	const bodyDone = Number(r.body_chunks_done);
	return {
		status: typeof r.transcript_status === "string" ? r.transcript_status : null,
		bodyChunksDone: Number.isInteger(bodyDone) && bodyDone > 0 ? bodyDone : 0,
		bodyFirstStart: timedWord(r.body_first_word)?.start ?? null,
	};
}

/**
 * Which saved words make up a transcript so far: the stored body's words up
 * to bodyReach chunks, then the chunk rows from there while the indexes run
 * without a gap. Only a body a Salad save wrote counts, because only that one
 * says (chunks_done) how far its words reach; a finished transcript or a
 * browser tab's partial has no chunks_done, so a worker starts over rather
 * than resume past words nobody can place.
 */
export interface SavedTranscriptPlan {
	bodyReach: number;
	rowIndexes: number[];
	/** Where a worker resumes: bodyReach + rowIndexes.length. */
	chunksDone: number;
}

export function savedTranscriptPlan(
	probe: TranscriptRowProbe,
	chunkIndexes: readonly number[],
): SavedTranscriptPlan {
	const bodyReach = probe.bodyChunksDone > 0 && probe.bodyFirstStart != null ? probe.bodyChunksDone : 0;
	const indexes = [...new Set(chunkIndexes)]
		.filter((i) => Number.isInteger(i) && i >= bodyReach)
		.sort((a, b) => a - b);
	const rowIndexes: number[] = [];
	let chunksDone = bodyReach;
	for (const i of indexes) {
		if (i !== chunksDone) break;
		rowIndexes.push(i);
		chunksDone++;
	}
	return { bodyReach, rowIndexes, chunksDone };
}

/**
 * True when saved words start before the ones a worker sent: it resumed past
 * them (a light resume hands it no words), so they are not in what it sent.
 */
export function sentSkippedSavedWords(earliestSavedStart: number | null, sent: readonly TimedWord[]): boolean {
	if (earliestSavedStart == null) return false;
	return earliestSavedStart < firstStart(sent) - OVERLAP_TOLERANCE_SEC;
}

/**
 * Saved words in front of a resumed worker's own. The worker's audio starts
 * where its first word does, and the saved words' ran one chunk overlap past
 * that: the two are joined there (lib/transcript/words.ts joinTranscriptPieces),
 * each word both heard once and in time order. Saved words past the overlap
 * are stale, so a saved copy of the same span cannot shadow the sent words.
 * (Keeping saved words up to the end of the last one, the old rule, lost the
 * sent words under a last word that ran on to the end of its chunk.)
 */
export function mergeSavedWords(saved: readonly TimedWord[], sent: readonly TimedWord[]): TimedWord[] {
	const start = firstStart(sent);
	if (!Number.isFinite(start)) return [...saved];
	return joinTranscriptPieces(saved, sent, { start, end: start + TRANSCRIBE_CHUNK_OVERLAP_SEC });
}

/**
 * The whole transcript for a worker that resumed past saved chunks and sent
 * only what it transcribed itself: the saved words (resumeFromChunks over the
 * stored body and the chunk rows) merged in front of the sent transcript.
 * Model, language and the rest of the document come from the sent one.
 */
export function finalTranscriptFromChunks(
	base: { words: Array<{ text: string; start: number; end: number }>; chunksDone: number } | null,
	chunkRows: ReadonlyArray<{ chunk_index: number; start_sec: number; words: unknown }>,
	done: TranscriptDoc,
): TranscriptDoc {
	const saved = resumeFromChunks(base, chunkRows).words;
	const words = mergeSavedWords(saved, timedWords(done.words));
	const lastEnd = words.length ? words[words.length - 1].end : null;
	return {
		...done,
		text: joinCaptionWords(words.map((w) => w.text)),
		words,
		duration_sec:
			typeof done.duration_sec === "number" && Number.isFinite(done.duration_sec) ? done.duration_sec : lastEnd,
	};
}

/**
 * What mcp_jobs.result keeps for a running save: the counts the queue shows.
 * The words live in transcribe_chunks (and the transcript row), so the row
 * every pending scan reads stays small.
 */
export function runningJobResult(result: unknown): unknown {
	if (!result || typeof result !== "object" || Array.isArray(result)) return result;
	const { chunk: _chunk, transcript: _transcript, ...rest } = result as Record<string, unknown>;
	return rest;
}

/**
 * Words already saved, in source seconds: the stored transcript's words up to
 * its chunks_done, then each chunk row from there on while the indexes run
 * without a gap. Each chunk is joined onto the words before it at their
 * overlap (lib/transcript/words.ts joinTranscriptPieces): a word both heard
 * once, in time order, and nothing the later chunk heard lost under a word
 * the earlier one ran on to the end of its audio.
 */
export function resumeFromChunks(
	base: { words: Array<{ text: string; start: number; end: number }>; chunksDone: number } | null,
	rows: ReadonlyArray<{ chunk_index: number; start_sec: number; words: unknown }>,
): { chunksDone: number; words: Array<{ text: string; start: number; end: number }> } {
	let done = base?.chunksDone ?? 0;
	let words: TimedWord[] = base?.words.length ? timedWords(base.words) : [];
	const byIndex = new Map(rows.map((r) => [r.chunk_index, r]));
	while (byIndex.has(done)) {
		const r = byIndex.get(done)!;
		const startSec = Number(r.start_sec) || 0;
		const piece: TimedWord[] = [];
		for (const w of Array.isArray(r.words) ? r.words : []) {
			const word = timedWord(w, startSec);
			if (word) piece.push(word);
		}
		words = joinTranscriptPieces(words, piece, { start: startSec, end: startSec + TRANSCRIBE_CHUNK_OVERLAP_SEC });
		done++;
	}
	return { chunksDone: done, words };
}

/**
 * Where a finished transcription job is written. Failed jobs set the error
 * and do not replace the transcript body.
 */
export function transcribeWriteTarget(
	tool: string,
	args: Record<string, unknown>,
): { table: string; match: Record<string, string> } | null {
	if (tool === "source_transcribe") {
		const provider = String(args.provider ?? "");
		const fileId = String(args.fileId ?? "");
		if (!provider || !fileId) return null;
		return {
			table: "external_media_transcripts",
			match: { provider, provider_file_id: fileId },
		};
	}
	if (tool === "project_transcribe") {
		const itemId = String(args.itemId ?? "");
		const projectId = String(args.projectId ?? "");
		if (!itemId || !projectId) return null;
		return {
			table: "library_items",
			match: { id: itemId, library_id: projectId },
		};
	}
	return null;
}

/** Fields written for one job update. Pure so tests can check the save rules. */
export function transcribePersistUpdates(input: {
	tool: string;
	status: "running" | "done" | "error";
	result?: unknown;
	error?: string;
	nowIso?: string;
	omitChunkColumns?: boolean;
}): Record<string, unknown> {
	const nowIso = input.nowIso ?? new Date().toISOString();
	const sent = input.status === "error" ? null : asDoc(input.result);
	// A finished transcript that is only Whisper's stock words over music or
	// silence is stored as no speech (lib/transcript/no-speech.ts).
	const doc = sent && input.status === "done" ? applyNoSpeechGuard(sent) : sent;
	const progress = chunks(input.result);
	const noAudio =
		input.status === "error" &&
		/no audio track|does not contain any stream/i.test(input.error ?? "");
	const status = noAudio
		? "skipped"
		: input.status === "error"
			? "failed"
			: input.status === "done"
				? "done"
				: "processing";
	const updates: Record<string, unknown> = {
		transcript_status: status,
		transcript_updated_at: nowIso,
	};
	const writeBody =
		doc != null && (input.status === "done" || docHasWords(doc));
	if (writeBody && doc) {
		updates.transcript_json = {
			...doc,
			...(typeof progress.done === "number" ? { chunks_done: progress.done } : {}),
			...(typeof progress.total === "number"
				? { chunks_total: progress.total }
				: {}),
		};
		updates.transcript_text = doc.text ?? "";
	}
	if (noAudio) {
		updates.transcript_error = null;
	} else if (input.status === "error" && input.error) {
		updates.transcript_error = String(input.error).slice(0, 1000);
	} else if (input.status === "done" || docHasWords(doc)) {
		updates.transcript_error = null;
	}
	if (!input.omitChunkColumns) {
		if (typeof progress.done === "number") {
			updates.transcript_chunks_done = progress.done;
		}
		if (typeof progress.total === "number") {
			updates.transcript_chunks_total = progress.total;
		}
	}
	if (input.status === "done" && doc?.noSpeech === true && input.tool === "source_transcribe") {
		// Nothing to clip: an empty finished analysis keeps the pipeline from
		// picking this file again (planFootageWake skips analyzed files).
		updates.clip_analysis_status = "done";
		updates.clip_analysis_json = [];
		updates.clip_analysis_updated_at = nowIso;
	}
	if (input.status === "done" && input.tool === "project_transcribe" && doc?.noSpeech !== true) {
		updates.clip_analysis_status = "queued";
		updates.clip_analysis_updated_at = nowIso;
	}
	return updates;
}

/**
 * transcript_attempts after a worker reported a failed transcription. The scan
 * crons retry `failed` rows while attempts < 5, so an uncounted failure retried
 * a bad file forever. A row already `failed` is a repeat report of the same
 * failure: leave the count. Returns undefined when nothing should be written.
 */
export function transcriptAttemptsAfterFailure(
	current: { transcript_status?: unknown; transcript_attempts?: unknown } | null,
): number | undefined {
	if (current?.transcript_status === "failed") return undefined;
	return (Number(current?.transcript_attempts) || 0) + 1;
}

/** A worker error that counts toward transcript_attempts (not "no audio"). */
function countsAsFailure(updates: Record<string, unknown>): boolean {
	return updates.transcript_status === "failed";
}

/**
 * Save one worker write for a transcription job. Returns the transcript a
 * `done` write stored (the merged one when the worker had resumed past saved
 * chunks), so the job row's preview describes the whole file; null otherwise.
 */
export async function persistTranscribeJob(
	supabase: ServiceClient,
	input: {
		tool: string;
		userId: string;
		args: Record<string, unknown>;
		status: "running" | "done" | "error";
		result?: unknown;
		error?: string;
	},
): Promise<TranscriptDoc | null> {
	if (!isSaladTranscribeTool(input.tool)) return null;
	const target = transcribeWriteTarget(input.tool, input.args);
	if (!target) return null;
	const chunk = input.status === "running" ? chunkOf(input.result) : null;
	if (chunk) {
		const { error } = await supabase.from("transcribe_chunks").upsert(
			{
				...chunkTargetKey(target),
				chunk_index: chunk.index,
				start_sec: chunk.startSec,
				words: chunk.words,
				language: chunk.language ?? null,
			},
			{ onConflict: "target_table,target_key,chunk_index" },
		);
		if (error) throw new Error(error.message);
	}
	// A write that carries a transcript body (the done one, or a running one
	// with words) from a worker that resumed past saved chunks holds only the
	// words it transcribed itself. The skipped words go back in front, so the
	// stored body is never replaced by its own tail.
	const sent = input.status === "error" ? null : asDoc(input.result);
	let result = input.result;
	let stored: Record<string, unknown> | null | undefined;
	let whole: TranscriptDoc | null = null;
	if (sent && (input.status === "done" || docHasWords(sent))) {
		stored = await readTranscriptProbe(supabase, target);
		whole = await wholeTranscript(supabase, target, transcriptProbeOf(stored), sent);
		if (whole !== sent) result = { ...(input.result as Record<string, unknown>), transcript: whole };
	}
	const updates = transcribePersistUpdates({
		tool: input.tool,
		status: input.status,
		result,
		error: input.error,
		omitChunkColumns: target.table === "library_items",
	});
	await writeTranscriptRow(supabase, input, target, updates, stored);
	if (input.status === "done") {
		// Only after the whole transcript is on the row: until then the rows
		// are the only copy of what a resumed worker skipped.
		const key = chunkTargetKey(target);
		await supabase
			.from("transcribe_chunks")
			.delete()
			.eq("target_table", key.target_table)
			.eq("target_key", key.target_key)
			.then(
				() => {},
				() => {},
			);
		// Segments, the file's transcript pass, and ideas a no-speech file empties.
		const file = recordsAddressOf(target);
		if (file) await recordsAfterPass(supabase, [file], "transcript");
	}
	return input.status === "done" && whole ? applyNoSpeechGuard(whole) : null;
}

/** The address a transcript row is a file's under: a library file; a project's item is none. */
function recordsAddressOf(target: { table: string; match: Record<string, string> }): { provider: string; fileId: string } | null {
	if (target.table === "external_media_transcripts") return { provider: target.match.provider, fileId: target.match.provider_file_id };
	return null;
}

/** The transcript row's probe columns (plus what writeTranscriptRow reads for the upsert), or null for no row. */
async function readTranscriptProbe(
	supabase: ServiceClient,
	target: { table: string; match: Record<string, string> },
): Promise<Record<string, unknown> | null> {
	const extra = target.table === "external_media_transcripts" ? "created_by, transcript_attempts" : undefined;
	let q = fileTranscript(supabase, target.table as TranscriptTable, transcriptProbeColumns(extra));
	for (const [key, value] of Object.entries(target.match)) {
		q = q.eq(key, value);
	}
	const { data, error } = await q.maybeSingle();
	if (error) throw new Error(error.message);
	return (data as Record<string, unknown> | null) ?? null;
}

/** The words of the stored transcript body. */
async function storedWords(supabase: ServiceClient, target: { table: string; match: Record<string, string> }): Promise<TimedWord[]> {
	let q = fileTranscript(supabase, target.table as TranscriptTable, "transcript_json");
	for (const [k, value] of Object.entries(target.match)) {
		q = q.eq(k, value);
	}
	const { data, error } = await q.maybeSingle();
	if (error) throw new Error(error.message);
	return timedWords((data as { transcript_json?: TranscriptDoc | null } | null)?.transcript_json?.words);
}

/**
 * The transcript to store for a write that carries `sent`. Cheap reads decide
 * whether saved words start before it (the stored body's first word, or each
 * chunk row's first word); only then are the saved words read and merged.
 */
async function wholeTranscript(
	supabase: ServiceClient,
	target: { table: string; match: Record<string, string> },
	probe: TranscriptRowProbe,
	sent: TranscriptDoc,
): Promise<TranscriptDoc> {
	const sentWords = timedWords(sent.words);
	/**
	 * For a finish that was here before, its first answer late or lost: the first time put the saved words in front
	 * and took the chunk rows away, maybe a moment ago, so they are read from the finished transcript. Null for any
	 * other: the row is `processing` while a machine works on it.
	 */
	const onFinished = async () => {
		const row = transcriptProbeOf(await readTranscriptProbe(supabase, target));
		if (row.status !== "done" || !sentSkippedSavedWords(row.bodyFirstStart, sentWords)) return null;
		return finalTranscriptFromChunks({ words: await storedWords(supabase, target), chunksDone: 0 }, [], sent);
	};
	const key = chunkTargetKey(target);
	let plan = savedTranscriptPlan(probe, []);
	let rowsUpTo: number | null = null;
	if (plan.bodyReach > 0) {
		// A Salad body starts at the file's start, so its first word settles it.
		if (!sentSkippedSavedWords(probe.bodyFirstStart, sentWords)) return sent;
	} else {
		const { data, error } = await supabase
			.from("transcribe_chunks")
			.select("chunk_index, start_sec, first_word:words->0")
			.eq("target_table", key.target_table)
			.eq("target_key", key.target_key)
			.order("chunk_index", { ascending: true });
		if (error) throw new Error(error.message);
		const rows = (data ?? []) as Array<{ chunk_index: number; start_sec: number; first_word: unknown }>;
		if (rows.length === 0) return (await onFinished()) ?? sent;
		plan = savedTranscriptPlan(
			probe,
			rows.map((r) => Number(r.chunk_index)),
		);
		const inPlan = new Set(plan.rowIndexes);
		let earliest: number | null = null;
		for (const r of rows) {
			if (!inPlan.has(Number(r.chunk_index))) continue;
			const w = timedWord(r.first_word, Number(r.start_sec) || 0);
			if (w && (earliest == null || w.start < earliest)) earliest = w.start;
		}
		if (!sentSkippedSavedWords(earliest, sentWords)) return sent;
		rowsUpTo = plan.chunksDone - 1;
	}
	const base = plan.bodyReach > 0 ? { chunksDone: plan.bodyReach, words: await storedWords(supabase, target) } : null;
	let rowsQuery = supabase
		.from("transcribe_chunks")
		.select("chunk_index, start_sec, words")
		.eq("target_table", key.target_table)
		.eq("target_key", key.target_key)
		.gte("chunk_index", plan.bodyReach);
	if (rowsUpTo != null) rowsQuery = rowsQuery.lte("chunk_index", rowsUpTo);
	const { data: rows, error: rowsError } = await rowsQuery.order("chunk_index", { ascending: true });
	if (rowsError) throw new Error(rowsError.message);
	return (
		(await onFinished()) ??
		finalTranscriptFromChunks(base, (rows ?? []) as Array<{ chunk_index: number; start_sec: number; words: unknown }>, sent)
	);
}

async function writeTranscriptRow(
	supabase: ServiceClient,
	input: Parameters<typeof persistTranscribeJob>[1],
	target: { table: string; match: Record<string, string> },
	updates: Record<string, unknown>,
	/** The row as readTranscriptProbe read it for this write; undefined when it was not read. */
	probed?: Record<string, unknown> | null,
): Promise<void> {

	if (target.table === "external_media_transcripts") {
		let existing = probed as { created_by?: unknown; transcript_status?: unknown; transcript_attempts?: unknown } | null | undefined;
		if (existing === undefined) {
			const read = () =>
				supabase
					.from(target.table)
					.select("created_by, transcript_status, transcript_attempts")
					.eq("provider", target.match.provider)
					.eq("provider_file_id", target.match.provider_file_id)
					.maybeSingle();
			let { data, error } = await read();
			if (error) ({ data, error } = await read());
			// A row that cannot be read is not taken for none: it may be another account's.
			if (error) throw new Error(error.message);
			existing = data;
		}
		const row: Record<string, unknown> = {
			...target.match,
			filename: String(input.args.name ?? "unknown"),
			...updates,
		};
		if (countsAsFailure(updates)) {
			const attempts = transcriptAttemptsAfterFailure(existing);
			if (attempts !== undefined) row.transcript_attempts = attempts;
		}
		const claimedBy = typeof existing?.created_by === "string" ? existing.created_by : "";
		if (!claimedBy && isTranscriptOwnerId(input.userId)) {
			row.created_by = input.userId;
		} else if (claimedBy && claimedBy !== input.userId) {
			// Another account's row: as app/api/external-transcripts has it for a tab's save.
			const standing = (await fileStanding(supabase, input.userId, [target.match.provider_file_id])).get(target.match.provider_file_id);
			if (standing === "others") throw new Error("File not found");
			if (standing === "held" && isTranscriptOwnerId(input.userId)) row.created_by = input.userId;
		}
		const { error } = await supabase
			.from(target.table)
			.upsert(row, { onConflict: "provider,provider_file_id" });
		if (error) throw new Error(error.message);
		return;
	}

	if (countsAsFailure(updates)) {
		let read = supabase
			.from(target.table)
			.select("transcript_status, transcript_attempts");
		for (const [key, value] of Object.entries(target.match)) {
			read = read.eq(key, value);
		}
		const { data: current } = await read.maybeSingle();
		const attempts = transcriptAttemptsAfterFailure(
			current as { transcript_status?: unknown; transcript_attempts?: unknown } | null,
		);
		if (attempts !== undefined) updates.transcript_attempts = attempts;
	}
	let q = supabase.from(target.table).update(updates);
	for (const [key, value] of Object.entries(target.match)) {
		q = q.eq(key, value);
	}
	const { error } = await q;
	if (error) throw new Error(error.message);
}

/**
 * Where a retried or adopted transcription resumes: the chunks already saved
 * (savedTranscriptPlan), read without a word. The worker skips that many
 * slices and pushes the empty words list as an empty piece; the words it
 * skipped are merged back in front when it writes a body (persistTranscribeJob),
 * so the poll that offers the job never reads a transcript.
 */
export async function loadTranscribeResume(
	supabase: ServiceClient,
	tool: string,
	args: Record<string, unknown>,
): Promise<{ chunksDone: number; transcript: TranscriptDoc } | null> {
	const target = transcribeWriteTarget(tool, args);
	if (!target) return null;
	let q = fileTranscript(supabase, target.table as TranscriptTable, transcriptProbeColumns());
	for (const [key, value] of Object.entries(target.match)) {
		q = q.eq(key, value);
	}
	const { data } = await q.maybeSingle();
	const probe = transcriptProbeOf(data);
	if (probe.status === "done") return null;
	const from = savedTranscriptPlan(probe, []).bodyReach;
	const key = chunkTargetKey(target);
	let rowsQuery = supabase
		.from("transcribe_chunks")
		.select("chunk_index")
		.eq("target_table", key.target_table)
		.eq("target_key", key.target_key);
	if (from > 0) rowsQuery = rowsQuery.gte("chunk_index", from);
	const { data: chunkRows } = await rowsQuery.order("chunk_index", { ascending: true });
	const indexes = ((chunkRows ?? []) as Array<{ chunk_index: unknown }>).map((r) => Number(r.chunk_index));
	const plan = savedTranscriptPlan(probe, indexes);
	if (!plan.chunksDone) return null;
	return { chunksDone: plan.chunksDone, transcript: { words: [] } };
}
