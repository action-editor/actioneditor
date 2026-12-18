/**
 * Detect a finished Whisper row so Auto does not re-queue source_transcribe.
 * GHL re-uploads the same webinar under a new media id (`1234567890123_RWP-Webinar.mp4`) — reuse a
 * done sibling with the same destemmed filename instead of running STT again.
 */

import type { SupabaseService } from "@/lib/mcp/types";
import {
	effectiveTranscriptStatus,
	joinTranscriptText,
	parseTranscriptWords,
} from "@/lib/mcp/tools/transcripts";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { isStaleNoSpeechTranscript } from "@/lib/transcript/no-speech";
import type { PlannerSourceFile, PlannerTextBlock } from "./types";
import { fileTranscript } from "@/lib/transcript/file";

export type TranscriptLookupRow = {
	provider?: string | null;
	provider_file_id?: string | null;
	filename?: string | null;
	transcript_status?: string | null;
	transcript_json?: unknown;
	transcript_text?: string | null;
	transcript_chunks_done?: number | null;
	transcript_chunks_total?: number | null;
};

const GENERIC_STEMS = new Set([
	"video",
	"audio",
	"recording",
	"webinar",
	"untitled",
	"movie",
	"clip",
	"file",
	"media",
	"source",
	"upload",
]);

/** GHL / upload copies prefix a millisecond timestamp: `1785004969945_RWP-Webinar.mp4`. */
export function normalizeTranscriptFilename(name: string): string {
	return name.trim().replace(/^\d{10,}_/, "").toLowerCase();
}

export function canReuseTranscriptFilename(name: string): boolean {
	const n = normalizeTranscriptFilename(name);
	if (!n) return false;
	const stem = n.replace(/\.[a-z0-9]+$/i, "");
	if (stem.length < 8) return false;
	return !GENERIC_STEMS.has(stem);
}

export function filenamesMatchForReuse(a: string, b: string): boolean {
	const na = normalizeTranscriptFilename(a);
	const nb = normalizeTranscriptFilename(b);
	return Boolean(na && na === nb);
}

function statusRow(row: TranscriptLookupRow) {
	return {
		transcript_status: row.transcript_status ?? undefined,
		transcript_json: row.transcript_json,
		transcript_chunks_done: row.transcript_chunks_done,
		transcript_chunks_total: row.transcript_chunks_total,
	};
}

export function transcriptTextIfReady(row: TranscriptLookupRow): string | null {
	if (effectiveTranscriptStatus(statusRow(row)) !== "done") return null;
	return transcriptTextSoFar(row);
}

/** Words already saved, including a file that is still on a later chunk. */
export function transcriptTextSoFar(row: TranscriptLookupRow): string | null {
	// A finished "You" over music saved before the no-speech guard is no text.
	if (row.transcript_status === "done" && isStaleNoSpeechTranscript(row.transcript_json)) {
		return null;
	}
	const text =
		typeof row.transcript_text === "string" ? row.transcript_text.trim() : "";
	if (text) return text;
	const joined = joinTranscriptText(parseTranscriptWords(row.transcript_json)).trim();
	return joined || null;
}

export function transcriptHasWordTimings(row: TranscriptLookupRow): boolean {
	const words = parseTranscriptWords(row.transcript_json);
	if (words.length === 0) return false;
	const status = row.transcript_status ?? "";
	return status === "done" || status === "processing" || effectiveTranscriptStatus(statusRow(row)) === "done";
}

type FootageFile = Pick<
	PlannerSourceFile,
	"fileId" | "provider" | "name" | "url" | "sourceId"
>;

function matchFootage(
	footage: readonly FootageFile[],
	fileId: string,
	provider?: string | null,
): FootageFile | undefined {
	const sameId = footage.filter((f) => f.fileId === fileId);
	if (sameId.length === 0) return undefined;
	if (provider) {
		const exact = sameId.find((f) => !f.provider || f.provider === provider);
		if (exact) return exact;
	}
	return sameId[0];
}

function pushTranscriptBlock(
	blocks: PlannerTextBlock[],
	seen: Set<string>,
	file: FootageFile,
	text: string,
): void {
	if (seen.has(file.fileId)) return;
	seen.add(file.fileId);
	blocks.push({
		id: file.fileId,
		kind: "transcript",
		title: file.name,
		text,
		url: file.url,
	});
}

function pickSibling(
	rows: TranscriptLookupRow[],
	opts: { fileId: string; filename: string; provider?: string },
): TranscriptLookupRow | null {
	const ready = rows.filter((row) => {
		if (String(row.provider_file_id ?? "") === opts.fileId) return false;
		const name = typeof row.filename === "string" ? row.filename : "";
		if (!filenamesMatchForReuse(opts.filename, name)) return false;
		return Boolean(transcriptTextIfReady(row));
	});
	if (ready.length === 0) return null;
	const sameProvider = opts.provider
		? ready.find((row) => row.provider === opts.provider)
		: undefined;
	return sameProvider ?? ready[0] ?? null;
}

export async function findReusableTranscript(opts: {
	supabase: SupabaseService;
	userId: string;
	fileId: string;
	filename: string;
	provider?: string;
}): Promise<TranscriptLookupRow | null> {
	if (!opts.userId || !canReuseTranscriptFilename(opts.filename)) return null;
	const needle = normalizeTranscriptFilename(opts.filename);
	const { data } = await fileTranscript(opts.supabase, "external_media_transcripts", "provider, provider_file_id, filename, transcript_status, transcript_json, transcript_text, transcript_chunks_done, transcript_chunks_total")
		.eq("created_by", opts.userId)
		.ilike("filename", `%${needle}`)
		.limit(40);
	return pickSibling(data ?? [], opts);
}

export async function adoptReusableTranscript(opts: {
	supabase: SupabaseService;
	userId: string;
	provider: string;
	fileId: string;
	filename: string;
}): Promise<TranscriptLookupRow | null> {
	const sibling = await findReusableTranscript(opts);
	if (!sibling) return null;
	const text = transcriptTextIfReady(sibling);
	if (!text) return null;
	const adopted: TranscriptLookupRow = {
		provider: opts.provider,
		provider_file_id: opts.fileId,
		filename: opts.filename,
		transcript_status: "done",
		transcript_json: sibling.transcript_json,
		transcript_text: text,
		transcript_chunks_done: sibling.transcript_chunks_done ?? null,
		transcript_chunks_total: sibling.transcript_chunks_total ?? null,
	};
	const { error } = await opts.supabase.from("external_media_transcripts").upsert(
		{
			provider: opts.provider,
			provider_file_id: opts.fileId,
			filename: opts.filename,
			transcript_status: "done",
			transcript_json: sibling.transcript_json,
			transcript_text: text,
			transcript_chunks_done: sibling.transcript_chunks_done ?? null,
			transcript_chunks_total: sibling.transcript_chunks_total ?? null,
			created_by: opts.userId,
			transcript_updated_at: new Date().toISOString(),
		},
		{ onConflict: "provider,provider_file_id" },
	);
	// The sibling's words are this file's transcript now: its records follow (SOURCE_STORE_WRITE).
	if (!error) await recordsAfterPass(opts.supabase, [{ provider: opts.provider, fileId: opts.fileId }], "adopted transcript");
	return adopted;
}

export async function loadFootageTranscripts(
	supabase: SupabaseService,
	footage: readonly FootageFile[],
	blocks: PlannerTextBlock[],
	opts?: { userId?: string },
): Promise<string[]> {
	const partialIds: string[] = [];
	const ids = footage.map((f) => f.fileId).filter(Boolean);
	if (ids.length === 0) return partialIds;
	const seen = new Set(
		blocks.filter((b) => b.kind === "transcript").map((b) => b.id),
	);

	const { data: external } = await fileTranscript(supabase, "external_media_transcripts", "provider, provider_file_id, transcript_status, transcript_json, transcript_text, transcript_chunks_done, transcript_chunks_total")
		.in("provider_file_id", ids);
	for (const row of external ?? []) {
		const text = transcriptTextIfReady(row) ?? transcriptTextSoFar(row);
		if (!text) continue;
		if (!transcriptTextIfReady(row)) {
			partialIds.push(String(row.provider_file_id));
			continue;
		}
		const file = matchFootage(
			footage,
			String(row.provider_file_id),
			typeof row.provider === "string" ? row.provider : null,
		);
		if (!file) continue;
		pushTranscriptBlock(blocks, seen, file, text);
	}

	const userId = opts?.userId?.trim() ?? "";
	if (!userId) return partialIds;
	for (const file of footage) {
		if (seen.has(file.fileId) || !file.provider) continue;
		const adopted = await adoptReusableTranscript({
			supabase,
			userId,
			provider: file.provider,
			fileId: file.fileId,
			filename: file.name,
		});
		const text = adopted ? transcriptTextIfReady(adopted) : null;
		if (!text) continue;
		pushTranscriptBlock(blocks, seen, file, text);
	}
	return partialIds;
}
