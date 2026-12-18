/**
 * lib/mcp/tools/transcripts.ts — Server-runtime MCP tools for reading and
 * editing a source file's Whisper transcript.
 *
 * Same store as the preview modal: shared `external_media_transcripts`
 * and a personal overlay in
 * `transcript_user_edits`. Clip ideas / search still read the shared row
 * until "apply" writes it. Unreachable files 404, not 403, matching clips.ts.
 */

import { resolveTranscriptOwnerId } from "@/lib/bulk-generate/source-parts";
import { listReadableTranscriptFileIds } from "@/lib/media/access";
import { isStaleNoSpeechTranscript } from "@/lib/transcript/no-speech";
import { normalizeTranscriptWords } from "@/lib/transcript/words";
import {
	type JsonSchemaNode,
	type McpToolContext,
	McpToolError,
	NEXT_STEP_SCHEMA,
	optString,
	reqString,
	type ToolDef,
} from "../types";
import { fileTranscript, fileTranscriptEdits, pickEffectiveWords, type TranscriptLayer } from "@/lib/transcript/file";

const CLIP_PIPELINE_DOC = "action-editor://skills/clip-pipeline";

const WORD_SCHEMA: JsonSchemaNode = {
	type: "object",
	properties: {
		text: { type: "string" },
		start: { type: "number" },
		end: { type: "number" },
	},
	required: ["text", "start", "end"],
};

export interface TimedWord {
	text: string;
	start: number;
	end: number;
}

export type TranscriptFormat = "text" | "words";
export type TranscriptEditOp = "save" | "apply" | "revert";
export type OverlaySourceType = "external";

export type ListReadableFn = (
	supabase: McpToolContext["supabase"],
	userId: string,
	provider: string,
	fileIds: string[],
	sourceId?: string | null,
) => Promise<Set<string>>;

export interface TranscriptToolDeps {
	listReadable?: ListReadableFn;
}

interface TranscriptRow {
	provider_file_id: string;
	transcript_status?: string;
	transcript_json?: unknown;
	transcript_text?: string | null;
	transcript_chunks_done?: number | null;
	transcript_chunks_total?: number | null;
	parts_json?: unknown;
	filename?: string | null;
	content_type?: string | null;
	created_by?: string | null;
}

const NOT_FOUND = "No transcript found for this file";
const MAX_EDIT_WORDS = 250_000;

/** Overlay table key: every source file is "external" (guest edits are "local", client-side). */
export function overlaySourceType(_provider: string): OverlaySourceType {
	return "external";
}

/**
 * A run that transcribed every chunk but whose final {status:"done"} write was
 * overtaken by a straggling {status:"processing"} patch still holds the whole
 * transcript. Same rule as /api/external-transcripts.
 */
export function effectiveTranscriptStatus(row: {
	transcript_status?: string;
	transcript_json?: unknown;
	transcript_chunks_done?: number | null;
	transcript_chunks_total?: number | null;
}): string {
	const raw = row.transcript_status ?? "";
	let status = raw;
	if (raw === "processing" && row.transcript_json) {
		const done = row.transcript_chunks_done ?? 0;
		const total = row.transcript_chunks_total ?? 0;
		if (total > 0 && done >= total) status = "done";
	}
	// "You" saved over a music video before the no-speech guard ran on writes
	// is not a transcript: report it missing so it is transcribed again.
	if (status === "done" && isStaleNoSpeechTranscript(row.transcript_json)) return "none";
	return status;
}

/** transcript_json's word entries as stored (a bare array is taken as them). */
function storedWordEntries(raw: unknown): unknown[] {
	const tj = (raw ?? {}) as { words?: unknown };
	return Array.isArray(tj.words) ? tj.words : Array.isArray(raw) ? raw : [];
}

/** One stored entry as a word, or null when it has no text or no times. */
function storedWord(item: unknown): TimedWord | null {
	const o = (item ?? {}) as Record<string, unknown>;
	const text = String(o.text ?? o.word ?? "").trim();
	const start = Number(o.start);
	const end = Number(o.end);
	return text && Number.isFinite(start) && Number.isFinite(end) ? { text, start, end } : null;
}

export function parseTranscriptWords(raw: unknown): TimedWord[] {
	const words: TimedWord[] = [];
	for (const item of storedWordEntries(raw)) {
		const w = storedWord(item);
		if (w) words.push(w);
	}
	return words;
}

/** A word as the MCP tools number them; `at` is its index in transcript_json.words as stored. */
export type NumberedWord = TimedWord & { at: number };

/**
 * The shared row's words as every MCP tool numbers them: source_get_transcript
 * hands them out, and clip_get_context, clip_edit_bounds and clip_add_idea
 * take and give their indexes. Parsed, then read in time order with each word
 * once (lib/transcript/words.ts). `at` is where the word is in the stored
 * list, the list a saved clip idea's startWordIdx/endWordIdx count in
 * (lib/mcp/tools/clips.ts).
 */
export function numberedTranscriptWords(raw: unknown): NumberedWord[] {
	const words: NumberedWord[] = [];
	storedWordEntries(raw).forEach((item, at) => {
		const w = storedWord(item);
		if (w) words.push({ ...w, at });
	});
	return normalizeTranscriptWords(words);
}

export function joinTranscriptText(words: TimedWord[]): string {
	return words.map((w) => w.text).join(" ");
}

/** The same words, whatever the spacing between them. */
function sameSpokenText(a: string, b: string): boolean {
	const squeeze = (s: string) => s.replace(/\s+/g, " ").trim();
	return squeeze(a) === squeeze(b);
}

export function durationFromTranscript(
	json: unknown,
	words: TimedWord[],
): number {
	const d = (json as { duration_sec?: unknown } | null)?.duration_sec;
	if (typeof d === "number" && Number.isFinite(d) && d > 0) return d;
	return words.length ? words[words.length - 1].end : 0;
}

export function languageFromTranscript(json: unknown): string | null {
	const lang = (json as { language?: unknown } | null)?.language;
	return typeof lang === "string" && lang.trim() ? lang.trim() : null;
}

function readEnum<T extends string>(
	args: Record<string, unknown>,
	key: string,
	allowed: readonly T[],
	fallback: T,
): T {
	const v = optString(args, key);
	if (v == null) return fallback;
	if ((allowed as readonly string[]).includes(v)) return v as T;
	throw new McpToolError(`"${key}" must be one of ${allowed.join(", ")}`, 400);
}

/** Validate a full logical word list for save / apply. */
export function normalizeEditWords(raw: unknown): TimedWord[] {
	if (!Array.isArray(raw)) {
		throw new McpToolError(
			'"words" must be an array of { text, start, end }',
			400,
		);
	}
	if (raw.length === 0) {
		throw new McpToolError('"words" must contain at least one word', 400);
	}
	if (raw.length > MAX_EDIT_WORDS) {
		throw new McpToolError(`"words" is too long (max ${MAX_EDIT_WORDS})`, 400);
	}
	const words: TimedWord[] = [];
	for (let i = 0; i < raw.length; i++) {
		const o = (raw[i] ?? {}) as Record<string, unknown>;
		const text = String(o.text ?? o.word ?? "").trim();
		const start = Number(o.start);
		const end = Number(o.end);
		if (!text) {
			throw new McpToolError(`words[${i}].text is required`, 400);
		}
		if (!Number.isFinite(start) || !Number.isFinite(end)) {
			throw new McpToolError(
				`words[${i}] needs finite start and end (global seconds)`,
				400,
			);
		}
		if (end < start) {
			throw new McpToolError(`words[${i}].end must be >= start`, 400);
		}
		words.push({ text, start, end });
	}
	return words;
}

// A person's own edits are read and applied in lib/transcript/file.ts, with every other transcript read.
export { pickEffectiveWords, type TranscriptLayer };

type LoadedSource = {
	ownerFileId: string;
	row: TranscriptRow | null;
	sharedWords: TimedWord[];
	sharedText: string;
	language: string | null;
	durationSec: number;
	model: string;
	overlay: TimedWord[] | null;
};

async function fetchTranscriptRow(
	ctx: McpToolContext,
	provider: string,
	fileId: string,
): Promise<TranscriptRow | null> {
	// The row itself, not fileTranscriptRow: source_edit_transcript's apply writes the shared transcript over what this reads.
	const { data, error } = await fileTranscript(ctx.supabase, "external_media_transcripts", "provider_file_id, transcript_status, transcript_json, transcript_text, transcript_chunks_done, transcript_chunks_total, parts_json, filename, content_type, created_by")
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	return (data as TranscriptRow | null) ?? null;
}

async function fetchParentRows(
	ctx: McpToolContext,
	provider: string,
	fileId: string,
): Promise<TranscriptRow[]> {
	const { data, error } = await fileTranscript(ctx.supabase, "external_media_transcripts", "provider_file_id, transcript_status, transcript_json, transcript_text, transcript_chunks_done, transcript_chunks_total, parts_json, filename, content_type, created_by")
		.eq("provider", provider)
		.contains("parts_json", { parts: [{ fileId }] })
		.limit(20);
	if (error) throw new McpToolError(error.message, 500);
	return (data as TranscriptRow[] | null) ?? [];
}

async function fetchOverlay(
	ctx: McpToolContext,
	sourceType: OverlaySourceType,
	sourceId: string,
): Promise<TimedWord[] | null> {
	const { data, error } = await fileTranscriptEdits(ctx.supabase, { userId: ctx.userId, sourceType, sourceId }, "edited_words");
	if (error) throw new McpToolError(error.message, 500);
	if (!data?.edited_words) return null;
	const words = parseTranscriptWords(data.edited_words);
	return words.length > 0 ? words : null;
}

function rowIsDone(row: TranscriptRow): boolean {
	return effectiveTranscriptStatus(row) === "done";
}

/** A finished row, or a chunk already saved while the rest of the file runs. */
function rowIsReadable(row: TranscriptRow): boolean {
	if (rowIsDone(row)) return true;
	if ((row.transcript_status ?? "") !== "processing") return false;
	return parseTranscriptWords(row.transcript_json).length > 0;
}

// ideasTranscriptGate lives in lib/clip/transcript-gate.ts, which client code imports.
export { ideasTranscriptGate } from "@/lib/clip/transcript-gate";

/**
 * Reachability + logical-owner resolution. `fileId` may be a `.partNofM`
 * sibling — the transcript lives on part 1. 404 (not 403) when the caller
 * cannot reach the file, matching clip_* tools.
 */
export async function loadAccessibleSourceTranscript(
	ctx: McpToolContext,
	provider: string,
	fileId: string,
	sourceId: string | undefined,
	deps: TranscriptToolDeps = {},
): Promise<LoadedSource> {
	const listReadable = deps.listReadable ?? listReadableTranscriptFileIds;
	const own = await fetchTranscriptRow(ctx, provider, fileId);
	const parents = await fetchParentRows(ctx, provider, fileId);
	const byId = new Map<string, TranscriptRow>();
	if (own) byId.set(own.provider_file_id, own);
	for (const row of parents) byId.set(row.provider_file_id, row);

	const candidateIds = [...new Set([fileId, ...byId.keys()])];
	const allowed = await listReadable(
		ctx.supabase,
		ctx.userId,
		provider,
		candidateIds,
		sourceId,
	);
	const allowedRows = [...byId.values()].filter((r) =>
		allowed.has(r.provider_file_id),
	);
	if (allowed.size === 0) {
		throw new McpToolError(NOT_FOUND, 404);
	}

	const items: Record<
		string,
		{ transcript_status?: string; parts_json?: unknown }
	> = {};
	for (const row of allowedRows) {
		items[row.provider_file_id] = {
			transcript_status: effectiveTranscriptStatus(row),
			parts_json: row.parts_json,
		};
	}
	const ownerFileId =
		resolveTranscriptOwnerId({ fileId, name: "" }, items, []) ?? fileId;
	if (!allowed.has(ownerFileId) && !allowed.has(fileId)) {
		throw new McpToolError(NOT_FOUND, 404);
	}

	const row =
		(allowed.has(ownerFileId) ? byId.get(ownerFileId) : undefined) ??
		(allowed.has(fileId) ? byId.get(fileId) : undefined) ??
		null;
	const resolvedOwner = row?.provider_file_id ?? ownerFileId;

	if (!row || !rowIsReadable(row)) {
		throw new McpToolError(NOT_FOUND, 404);
	}

	const storedWords = parseTranscriptWords(row.transcript_json);
	// Read in time order, each word once, none running on over a pause: chunk
	// seams stored words twice or out of order (lib/transcript/words.ts). The
	// row is left as it is. The clip tools number words in this same list.
	const sharedWords: TimedWord[] = numberedTranscriptWords(row.transcript_json).map(({ text, start, end }) => ({ text, start, end }));
	const storedText =
		typeof row.transcript_text === "string" && row.transcript_text.trim()
			? row.transcript_text
			: "";
	// Text written from the stored words reads from the repaired ones too.
	const sharedText =
		storedText && !sameSpokenText(storedText, joinTranscriptText(storedWords))
			? storedText
			: joinTranscriptText(sharedWords);
	if (sharedWords.length === 0 && !sharedText.trim()) {
		throw new McpToolError(NOT_FOUND, 404);
	}

	const overlay = await fetchOverlay(
		ctx,
		overlaySourceType(provider),
		resolvedOwner,
	);
	const json = row.transcript_json as { model?: unknown } | null;

	return {
		ownerFileId: resolvedOwner,
		row,
		sharedWords,
		sharedText,
		language: languageFromTranscript(row.transcript_json),
		durationSec: durationFromTranscript(row.transcript_json, storedWords),
		model: typeof json?.model === "string" ? json.model : "whisper",
		overlay,
	};
}

function nextAfterRead(
	provider: string,
	fileId: string,
	sourceId: string | undefined,
	format: TranscriptFormat,
) {
	const base = { provider, fileId, ...(sourceId ? { sourceId } : {}) };
	return {
		workflow: "clip-pipeline" as const,
		step: 4,
		label: "Generate clip ideas, or correct words first",
		tool: "clip_list_ideas",
		args: base,
		remaining: "clip_choose_ideas → generate_videos_from_clips",
		workflowDoc: CLIP_PIPELINE_DOC,
		alternatives: [
			{
				tool: "source_edit_transcript",
				label: "Save a personal correction or apply for everyone",
				args: { ...base, op: "save" },
			},
			{
				tool: "source_get_transcript",
				label:
					format === "text"
						? "Get the word-level timestamped transcript"
						: "Get the plain transcript (no timestamps)",
				args: { ...base, format: format === "text" ? "words" : "text" },
			},
		],
	};
}

export function createTranscriptTools(
	deps: TranscriptToolDeps = {},
): ToolDef[] {
	return [
		{
			name: "source_get_transcript",
			description:
				"Read a source file's Whisper transcript. format:'text' (default) is the full spoken text with no timestamps. format:'words' is the full word-level list { text, start, end } in global seconds (split sources stay on the logical file — pass part 2's fileId and you still get the whole transcript). layer:'effective' (default) is what the preview modal shows: your personal overlay if you have one, otherwise the shared row. layer:'shared' ignores the overlay. Clip ideas and search still use the shared row until source_edit_transcript op:'apply'. Pass sourceId for a colleague's HighLevel transcript (the location the file was listed under). Unreachable or untranscribed files 404.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					provider: {
						type: "string",
						description: "e.g. HighLevel, SharedStorage",
					},
					fileId: {
						type: "string",
						description:
							"Provider file id. A .partNofM sibling resolves to the logical source.",
					},
					sourceId: {
						type: "string",
						description:
							"HighLevel location id. Widens colleague transcripts on shared GHL.",
					},
					format: {
						type: "string",
						enum: ["text", "words"],
						default: "text",
						description:
							"text = full string, no timestamps. words = { text, start, end }[] in global seconds.",
					},
					layer: {
						type: "string",
						enum: ["effective", "shared"],
						default: "effective",
						description:
							"effective applies your personal overlay. shared is the Whisper/everyone row.",
					},
				},
				required: ["provider", "fileId"],
			},
			outputSchema: {
				type: "object",
				properties: {
					provider: { type: "string" },
					fileId: { type: "string" },
					ownerFileId: { type: "string" },
					format: { type: "string", enum: ["text", "words"] },
					layer: { type: "string", enum: ["effective", "shared"] },
					text: { type: "string" },
					words: { type: "array", items: WORD_SCHEMA },
					wordCount: { type: "number" },
					durationSec: { type: "number" },
					language: { type: ["string", "null"] },
					hasEdits: { type: "boolean" },
					nextStep: NEXT_STEP_SCHEMA,
				},
				required: [
					"provider",
					"fileId",
					"ownerFileId",
					"format",
					"text",
					"wordCount",
					"hasEdits",
				],
			},
			async handler(args, ctx) {
				const provider = reqString(args, "provider");
				const fileId = reqString(args, "fileId");
				const sourceId = optString(args, "sourceId");
				const format = readEnum(
					args,
					"format",
					["text", "words"] as const,
					"text",
				);
				const layer = readEnum(
					args,
					"layer",
					["effective", "shared"] as const,
					"effective",
				);
				const loaded = await loadAccessibleSourceTranscript(
					ctx,
					provider,
					fileId,
					sourceId,
					deps,
				);
				const picked = pickEffectiveWords(
					loaded.sharedWords,
					loaded.overlay,
					layer,
				);
				const { hasEdits } = picked;
				// A personal overlay was saved from the stored words, seams and all.
				const words =
					picked.words === loaded.sharedWords
						? picked.words
						: normalizeTranscriptWords(picked.words);
				const text =
					layer === "shared"
						? loaded.sharedText || joinTranscriptText(words)
						: joinTranscriptText(words) || loaded.sharedText;
				const out: Record<string, unknown> = {
					provider,
					fileId,
					ownerFileId: loaded.ownerFileId,
					format,
					layer,
					text,
					wordCount: words.length,
					durationSec: loaded.durationSec,
					language: loaded.language,
					hasEdits,
					nextStep: nextAfterRead(
						provider,
						loaded.ownerFileId,
						sourceId,
						format,
					),
				};
				if (format === "words") out.words = words;
				return out;
			},
		},
		{
			name: "source_edit_transcript",
			description:
				"Edit a source file's transcript the same way the preview modal does. op:'save' writes YOUR personal overlay (transcript_user_edits) — clip ideas and search still see the shared Whisper row. op:'apply' writes the shared transcript for everyone (external_media_transcripts) and drops your overlay. op:'revert' deletes your overlay. save/apply require the FULL logical word list { text, start, end }[] in global seconds (get it from source_get_transcript format:'words', then change text; leave neighbor timestamps put). Persists on the logical file (part 1), not a .partNofM sibling. Pass sourceId for colleague HighLevel files. Unreachable files 404.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					provider: {
						type: "string",
						description: "e.g. HighLevel, SharedStorage",
					},
					fileId: {
						type: "string",
						description: "Provider file id (logical or a part)",
					},
					sourceId: {
						type: "string",
						description:
							"HighLevel location id.",
					},
					op: {
						type: "string",
						enum: ["save", "apply", "revert"],
						description:
							"save = personal overlay. apply = shared row for everyone. revert = drop your overlay.",
					},
					words: {
						type: "array",
						items: WORD_SCHEMA,
						description:
							"Full logical word list. Required for save and apply. Global seconds.",
					},
				},
				required: ["provider", "fileId", "op"],
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					op: { type: "string", enum: ["save", "apply", "revert"] },
					ownerFileId: { type: "string" },
					wordCount: { type: "number" },
					hasEdits: { type: "boolean" },
					nextStep: NEXT_STEP_SCHEMA,
				},
				required: ["ok", "op", "ownerFileId"],
			},
			async handler(args, ctx) {
				const provider = reqString(args, "provider");
				const fileId = reqString(args, "fileId");
				const sourceId = optString(args, "sourceId");
				const op = readEnum(
					args,
					"op",
					["save", "apply", "revert"] as const,
					"save",
				);
				const loaded = await loadAccessibleSourceTranscript(
					ctx,
					provider,
					fileId,
					sourceId,
					deps,
				);
				const ownerFileId = loaded.ownerFileId;
				const sourceType = overlaySourceType(provider);
				const base = {
					provider,
					fileId: ownerFileId,
					...(sourceId ? { sourceId } : {}),
				};

				if (op === "revert") {
					const { error } = await ctx.supabase
						.from("transcript_user_edits")
						.delete()
						.eq("user_id", ctx.userId)
						.eq("source_type", sourceType)
						.eq("source_id", ownerFileId);
					if (error) throw new McpToolError(error.message, 500);
					return {
						ok: true,
						op,
						ownerFileId,
						wordCount: loaded.sharedWords.length,
						hasEdits: false,
						nextStep: {
							workflow: "clip-pipeline",
							step: 3,
							label: "Re-read the shared transcript",
							tool: "source_get_transcript",
							args: { ...base, format: "words", layer: "shared" },
							workflowDoc: CLIP_PIPELINE_DOC,
						},
					};
				}

				const words = normalizeEditWords(args.words);
				const text = joinTranscriptText(words);
				const now = new Date().toISOString();

				if (op === "save") {
					const { error } = await ctx.supabase
						.from("transcript_user_edits")
						.upsert(
							{
								user_id: ctx.userId,
								source_type: sourceType,
								source_id: ownerFileId,
								edited_words: words,
								edited_text: text,
								updated_at: now,
							},
							{ onConflict: "user_id,source_type,source_id" },
						);
					if (error) throw new McpToolError(error.message, 500);
					return {
						ok: true,
						op,
						ownerFileId,
						wordCount: words.length,
						hasEdits: true,
						nextStep: {
							workflow: "clip-pipeline",
							step: 3,
							label: "Apply for everyone so clip ideas and search see the fix",
							tool: "source_edit_transcript",
							args: { ...base, op: "apply" },
							workflowDoc: CLIP_PIPELINE_DOC,
							askUser:
								"Personal save is only visible to you. Apply for everyone if clip ideas should use this text. Re-send the same words array.",
						},
					};
				}

				const {
					noSpeech: _noSpeech,
					no_speech_reason: _noSpeechReason,
					no_speech_text: _noSpeechText,
					...existing
				} = (loaded.row?.transcript_json ?? {}) as Record<string, unknown>;
				// Words written by hand replace a no-speech verdict.
				const transcript = {
					...existing,
					...(words.length === 0 && _noSpeech === true ? { noSpeech: true } : {}),
					model: loaded.model,
					language: loaded.language ?? "en",
					text,
					words,
					duration_sec:
						typeof existing.duration_sec === "number"
							? existing.duration_sec
							: loaded.durationSec,
				};
				const updates: Record<string, unknown> = {
					provider,
					provider_file_id: ownerFileId,
					filename: loaded.row?.filename ?? "unknown",
					content_type: loaded.row?.content_type ?? null,
					transcript_status: "done",
					transcript_updated_at: now,
					transcript_json: transcript,
					transcript_text: text,
				};
				if (!loaded.row?.created_by) {
					updates.created_by = ctx.userId;
				}
				const { error: upsertError } = await ctx.supabase
					.from("external_media_transcripts")
					.upsert(updates, { onConflict: "provider,provider_file_id" });
				if (upsertError) throw new McpToolError(upsertError.message, 500);

				const { error: delError } = await ctx.supabase
					.from("transcript_user_edits")
					.delete()
					.eq("user_id", ctx.userId)
					.eq("source_type", sourceType)
					.eq("source_id", ownerFileId);
				if (delError) throw new McpToolError(delError.message, 500);

				// The applied words are the file's transcript now: its segments follow (SOURCE_STORE_WRITE).
				const { recordsAfterPass } = await import("@/lib/source/store/records-hooks");
				await recordsAfterPass(ctx.supabase, [{ provider, fileId: ownerFileId }], "transcript edit");

				return {
					ok: true,
					op,
					ownerFileId,
					wordCount: words.length,
					hasEdits: false,
					nextStep: {
						workflow: "clip-pipeline",
						step: 4,
						label: "Clip ideas now read this shared transcript",
						tool: "clip_list_ideas",
						args: base,
						remaining: "clip_choose_ideas → generate_videos_from_clips",
						workflowDoc: CLIP_PIPELINE_DOC,
					},
				};
			},
		},
	];
}

export const transcriptTools: ToolDef[] = createTranscriptTools();
