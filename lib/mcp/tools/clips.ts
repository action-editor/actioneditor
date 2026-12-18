/**
 * lib/mcp/tools/clips.ts — Server-runtime MCP tools for reading clip ideas and
 * choosing/liking them. Backed by external_media_transcripts.clip_analysis_json
 * (same store the Clip Ideas panel and /api/external-transcripts use).
 *
 * Generating NEW clip ideas requires the in-browser LLM and is a browser-relay
 * tool (lib/mcp/tools/generation.ts → clip_generate_ideas). These tools operate
 * on already-analyzed files.
 */

import { assertAvatarAccess } from "@/lib/avatar/access";
import { avatarPeople, personAliases, setPersonLink } from "@/lib/cards/people";
import { ensureFileCards } from "@/lib/cards/store";
import { aliasSignpost, CARD_KINDS } from "@/lib/cards/types";
import { swapClipSlot } from "@/lib/bulk-generate/clip-slots";
import { ideaClipId } from "@/lib/bulk-generate/liked-clips";
import { relatedNotes, removeManualLink, saveManualLink, scopeHubs } from "@/lib/clip/links/store";
import { isLinkKind, LINK_KINDS, LINK_SCOPE_KINDS, type LinkNoteInfo, type LinkScope, noteId } from "@/lib/clip/links/types";
import { linksBetween } from "@/lib/clip/links/why";
import { listReadableTranscriptFileIds } from "@/lib/media/access";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { isStaleNoSpeechTranscript } from "@/lib/transcript/no-speech";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
	optBool,
	optNumber,
	optString,
	reqString,
} from "../types";
import { fileTranscript } from "@/lib/transcript/file";
import { type NumberedWord, numberedTranscriptWords } from "./transcripts";

/** A word entry with absolute index and timings. */
const WORD_ENTRY: JsonSchemaNode = {
	type: "object",
	properties: {
		wordIdx: { type: "number" },
		text: { type: "string" },
		start: { type: "number" },
		end: { type: "number" },
	},
	required: ["wordIdx", "text", "start", "end"],
};

// ─── Shared helpers (transcript words ↔ clip ideas) ──────────────────────────
//
// Two word lists. The tools hand out and take word indexes in the words as
// source_get_transcript gives them (numberedTranscriptWords: in time order,
// each once). A saved idea's startWordIdx/endWordIdx count in the stored list,
// every entry where it was saved (what the Clip Ideas panel and the source
// store read them against); they are read there, as the time those words
// cover, while those words still meet the idea's saved times (savedIndexSpan),
// and never rewritten. A new range is saved by its times, with stored indexes
// only when they read back as the same words (savedIndexes).

interface Word {
	text: string;
	start: number;
	end: number;
}

interface Span {
	start: number;
	end: number;
}

/**
 * Load a file's transcript words + current clip ideas, or throw 404.
 *
 * Scoped to files the API key's user can reach, by the same rule the Sources tab
 * and /api/external-transcripts use. external_media_transcripts is keyed only by
 * (provider, provider_file_id), so without this an MCP key would read the full
 * transcript and clip ideas of any file in the system given nothing but a
 * provider file id. Reported as 404 rather than 403 so an unreachable file is
 * indistinguishable from one that was never transcribed.
 */
async function loadFileClipData(
	ctx: McpToolContext,
	provider: string,
	fileId: string,
): Promise<{ words: NumberedWord[]; stored: Word[]; ideas: Record<string, unknown>[] }> {
	const allowed = await listReadableTranscriptFileIds(
		ctx.supabase,
		ctx.userId,
		provider,
		[fileId],
	);
	if (!allowed.has(fileId)) {
		throw new McpToolError("No transcript found for this file", 404);
	}

	const { data, error } = await fileTranscript(ctx.supabase, "external_media_transcripts", "transcript_json, clip_analysis_json")
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (!data) throw new McpToolError("No transcript found for this file", 404);

	// "You" saved over music before the no-speech guard is not a transcript.
	const tj = isStaleNoSpeechTranscript(data.transcript_json)
		? null
		: (data.transcript_json as { words?: unknown } | null);
	const rawWords = Array.isArray(tj?.words) ? (tj?.words as unknown[]) : [];
	const stored: Word[] = rawWords.map((w) => {
		const o = (w ?? {}) as Record<string, unknown>;
		return { text: String(o.text ?? o.word ?? "").trim(), start: Number(o.start), end: Number(o.end) };
	});
	const ideas = Array.isArray(data.clip_analysis_json)
		? [...(data.clip_analysis_json as Record<string, unknown>[])]
		: [];
	return { words: numberedTranscriptWords(tj), stored, ideas };
}

function clampIdx(n: number, max: number): number {
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(Math.round(n), max));
}

/** How far a saved idea's times may sit off the edges of the stored words its indexes name: the clipping models pad 0.05–0.1 s. */
const SAVED_EDGE_SEC = 0.25;

/**
 * A saved idea's startWordIdx/endWordIdx read on the stored list, the one they
 * were saved against: the run [s, e) and the time it covers, as these tools
 * always read it (the first word's start to the last word's end; the words'
 * whole extent where a list stored out of order turns that round). Null when
 * the idea has none, they name no words, or the run's first start or last end
 * sits more than SAVED_EDGE_SEC off the idea's own saved times (which were
 * saved from them, in either order): the transcript was saved again since (an
 * apply of the repaired words moves every word after a seam), or the times
 * were changed without the indexes. Its times stand then.
 */
function savedIndexSpan(idea: Record<string, unknown>, stored: readonly Word[]): { s: number; e: number; span: Span } | null {
	const s = idea.startWordIdx;
	const e = idea.endWordIdx;
	if (!Number.isInteger(s) || !Number.isInteger(e) || (s as number) < 0 || (e as number) <= (s as number)) return null;
	const end = Math.min(e as number, stored.length);
	const held = stored.slice(s as number, end).filter((w) => w.text && Number.isFinite(w.start) && Number.isFinite(w.end));
	if (!held.length) return null;
	const times = savedTimes(idea);
	const off = Math.max(Math.abs(held[0].start - times.start), Math.abs(held[held.length - 1].end - times.end));
	if ((times.start !== 0 || times.end !== 0) && off > SAVED_EDGE_SEC) return null;
	let span = { start: held[0].start, end: held[held.length - 1].end };
	if (span.end < span.start) {
		span = { start: Number.POSITIVE_INFINITY, end: Number.NEGATIVE_INFINITY };
		for (const w of held) span = { start: Math.min(span.start, w.start), end: Math.max(span.end, w.end) };
	}
	return { s: s as number, e: end, span };
}

/** An idea's saved start_sec/end_sec (0 when missing). */
function savedTimes(idea: Record<string, unknown>): Span {
	return { start: Number(idea.start_sec) || 0, end: Number(idea.end_sec) || 0 };
}

/**
 * The words a time span covers: from the first that ends after its start to
 * the last that starts before its end (at least one). A span that starts at a
 * word's start or ends at a word's end (an idea saved by its times here, or
 * times taken from source_get_transcript) starts or ends with that word, even
 * where the word next to it overlaps it.
 */
function rangeAt(words: readonly Word[], start: number, end: number): { startIdx: number; endIdx: number } {
	let startIdx = words.findIndex((w) => Math.abs(w.start - start) <= 0.001);
	if (startIdx < 0) startIdx = words.findIndex((w) => w.end > start + 0.001);
	if (startIdx < 0) startIdx = 0;
	let endIdx = -1;
	for (let k = words.length - 1; k >= startIdx && endIdx < 0; k--) if (Math.abs(words[k].end - end) <= 0.001) endIdx = k + 1;
	if (endIdx < 0) endIdx = words.findIndex((w) => w.start >= end - 0.001);
	if (endIdx < 0) endIdx = words.length;
	if (endIdx <= startIdx) endIdx = Math.min(words.length, startIdx + 1);
	return { startIdx, endIdx };
}

/**
 * A saved idea's [startIdx, endIdx) in the words the tools hand out. A run of
 * the stored list that is one run of these words, in order, is those words
 * exactly; a run stored twice or out of order is the words over the time it
 * covers; an idea without indexes that hold is the words over its saved times
 * (taken in time order: one saved from a list out of order can end before it starts).
 */
function ideaRange(
	idea: Record<string, unknown>,
	words: readonly NumberedWord[],
	stored: readonly Word[],
): { startIdx: number; endIdx: number } {
	const held = savedIndexSpan(idea, stored);
	if (!held) {
		const times = savedTimes(idea);
		return rangeAt(words, Math.min(times.start, times.end), Math.max(times.start, times.end));
	}
	const k0 = words.findIndex((w) => w.at === held.s);
	const n = held.e - held.s;
	if (k0 >= 0 && k0 + n <= words.length && words.slice(k0, k0 + n).every((w, i) => w.at === held.s + i)) {
		return { startIdx: k0, endIdx: k0 + n };
	}
	return rangeAt(words, held.span.start, held.span.end);
}

/** Build the time/text/word fields for a [startIdx, endIdx) range. */
function fieldsFromRange(words: readonly Word[], startIdx: number, endIdx: number) {
	const slice = words.slice(startIdx, endIdx);
	return {
		start_sec: slice.length ? slice[0].start : 0,
		end_sec: slice.length ? slice[slice.length - 1].end : 0,
		word_count: slice.length,
		text: slice.map((w) => w.text).join(" ").trim(),
		editedWords: slice.map((w) => ({ text: w.text, start: w.start, end: w.end })),
	};
}

/**
 * The startWordIdx/endWordIdx an idea over words[startIdx, endIdx) is saved
 * with: the run of the stored list those words are, when they are one run in
 * order and it reads back (ideaRange) as the same words. Null otherwise (a
 * stretch the stored list holds twice or out of order): the idea is saved by
 * its times alone, as a swapped one is.
 */
function savedIndexes(
	words: readonly NumberedWord[],
	startIdx: number,
	endIdx: number,
	stored: readonly Word[],
): { startWordIdx: number; endWordIdx: number } | null {
	const run = words.slice(startIdx, endIdx);
	if (!run.length || run.some((w, k) => w.at !== run[0].at + k)) return null;
	const saved = { startWordIdx: run[0].at, endWordIdx: run[run.length - 1].at + 1 };
	const back = ideaRange({ ...saved, ...fieldsFromRange(words, startIdx, endIdx) }, words, stored);
	return back.startIdx === startIdx && back.endIdx === endIdx ? saved : null;
}

/** An idea to save with words[startIdx, endIdx): its times, text and words, and stored-list indexes when they hold (savedIndexes). */
function savedRange(
	idea: Record<string, unknown>,
	words: readonly NumberedWord[],
	startIdx: number,
	endIdx: number,
	stored: readonly Word[],
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...idea, ...fieldsFromRange(words, startIdx, endIdx) };
	delete out.startWordIdx;
	delete out.endWordIdx;
	return { ...out, ...savedIndexes(words, startIdx, endIdx, stored) };
}

/** Persist the updated clip-ideas array to this file's own row. */
async function saveIdeas(
	ctx: McpToolContext,
	provider: string,
	fileId: string,
	ideas: Record<string, unknown>[],
) {
	const { error } = await ctx.supabase
		.from("external_media_transcripts")
		.update({
			clip_analysis_json: ideas,
			clip_analysis_status: "done",
			clip_analysis_updated_at: new Date().toISOString(),
		})
		.eq("provider", provider)
		.eq("provider_file_id", fileId);
	if (error) throw new McpToolError(error.message, 500);
	await ideasSaved(ctx, provider, fileId);
}

/** The file's records follow its saved ideas (SOURCE_STORE_WRITE; written after the reply). Likes and edits stay off them. */
async function ideasSaved(ctx: McpToolContext, provider: string, fileId: string): Promise<void> {
	const { recordsAfterPass } = await import("@/lib/source/store/records-hooks");
	await recordsAfterPass(ctx.supabase, [{ provider, fileId }], "ideas");
}

/** The scope a call names. */
function linkScopeOf(args: Record<string, unknown>): { asked: string; scope: LinkScope } {
	const asked = optString(args, "scope") ?? "account";
	if (asked === "pipeline") return { asked, scope: { kind: "pipeline", pipelineId: reqString(args, "pipelineId") } };
	return { asked: "account", scope: { kind: "account" } };
}

/** A moment from its id ("provider:fileId:startMs-endMs", as related[].note.id gives it). */
function noteFromId(id: string): LinkNoteInfo | null {
	const m = /^([^:]+):(.+):(\d+)-(\d+)(?::j.*)?$/.exec(id.trim());
	if (!m) return null;
	const t0 = Number(m[3]) / 1000;
	const t1 = Number(m[4]) / 1000;
	return t1 > t0 ? { provider: m[1], fileId: m[2], t0, t1 } : null;
}

function reqIndex(args: Record<string, unknown>, ideas: unknown[]): number {
	const idx = optNumber(args, "index");
	if (idx == null || !Number.isInteger(idx) || idx < 0 || idx >= ideas.length) {
		throw new McpToolError(
			`"index" must be an integer in [0, ${ideas.length - 1}] (use clip_list_ideas)`,
			400,
		);
	}
	return idx;
}

export const clipTools: ToolDef[] = [
	{
		name: "clip_list_ideas",
		description:
			"List clip ideas already saved for one source video (provider + fileId). A slideshow or an AI-generated video has no source file and does not use this tool. Each idea includes title, score, reason, time range, and whether it's liked; a joined idea also has slots[] (each stretch's role and its alternates, see clip_swap_slot). relatedTo + scope adds result.related: moments linked to that idea by topic, people or products, speaker, look, or a typed relation (question_answer, claim_proof, setup_payoff, same_point, contradiction), each with note.id; clip_links pins one, hides one, or lists a scope's topics.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string", description: "e.g. HighLevel, SharedStorage" },
				fileId: { type: "string", description: "The provider file id" },
				relatedTo: { type: "number", description: "Index of the idea to find related moments for." },
				scope: {
					type: "string",
					enum: [...LINK_SCOPE_KINDS],
					description: "Where to look: account (everything you added, default) or pipeline (pipelineId's sources).",
				},
				pipelineId: { type: "string" },
			},
			required: ["provider", "fileId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				status: { type: "string" },
				count: { type: "number" },
				ideas: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				related: { type: "array", items: { type: "object", additionalProperties: true } },
			},
			required: ["status", "count", "ideas"],
		},
		async handler(args, ctx) {
			const provider = reqString(args, "provider");
			const fileId = reqString(args, "fileId");
			const allowed = await listReadableTranscriptFileIds(
				ctx.supabase,
				ctx.userId,
				provider,
				[fileId],
			);
			if (!allowed.has(fileId)) {
				throw new McpToolError("No transcript found for this file", 404);
			}
			const { data, error } = await fileTranscript(ctx.supabase, "external_media_transcripts", "clip_analysis_json, clip_analysis_status")
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			const ideas = Array.isArray(data?.clip_analysis_json)
				? (data?.clip_analysis_json as unknown[])
				: [];
			const out: Record<string, unknown> = {
				status: data?.clip_analysis_status ?? "none",
				count: ideas.length,
				// Saved word indexes count in the stored list, not in source_get_transcript's words: clip_get_context gives the idea's.
				ideas: ideas.map((idea, index) => {
					const { startWordIdx: _s, endWordIdx: _e, ...shown } = (idea ?? {}) as Record<string, unknown>;
					return { index, ...shown };
				}),
			};
			const relatedTo = optNumber(args, "relatedTo");
			if (relatedTo == null) return out;
			const idea = ideas[relatedTo] as Record<string, unknown> | undefined;
			if (!Number.isInteger(relatedTo) || !idea) {
				throw new McpToolError(`"relatedTo" must be an idea index in [0, ${ideas.length - 1}]`, 400);
			}
			const key = await assertFileReachable(ctx.supabase, ctx.userId, { provider, fileId });
			const { asked, scope } = linkScopeOf(args);
			const found = await relatedNotes(
				ctx.supabase,
				ctx.userId,
				{
					provider,
					fileId,
					t0: Number(idea.start_sec) || 0,
					t1: Number(idea.end_sec) || 0,
					fileName: key.name,
				},
				scope,
			);
			return {
				...out,
				scope: asked,
				related: found.related,
				topics: found.hubs ?? [],
				scopeFiles: found.files,
				scopeAnalysed: found.analysed,
			};
		},
	},
	{
		name: "clip_swap_slot",
		description:
			"Swap one stretch of a joined clip idea for one of its alternates. clip_list_ideas shows each joined idea's slots[]: role (hook, body, payoff), chosen, and options[] (index 0 is the original). The idea's spans follow the swap and a liked idea gets a new clip id (result.clipId). Name the idea by provider + fileId + index, or by queueItemId for a video already in review: the result's nextStep then renders the swapped clip as a new review item, and result.replaces is the old item to queue_delete once it lands.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string" },
				fileId: { type: "string" },
				index: { type: "number", description: "Idea index from clip_list_ideas." },
				queueItemId: { type: "string", description: "A review item rendered from the idea, instead of provider + fileId + index." },
				slot: { type: "string", description: "The slot's role, e.g. hook." },
				option: { type: "number", description: "Index into that slot's options." },
			},
			required: ["slot", "option"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				idea: { type: "object", additionalProperties: true },
				clipId: { type: "string" },
				replaces: { type: "string" },
				nextStep: { type: "object", additionalProperties: true },
			},
			required: ["ok", "idea"],
		},
		async handler(args, ctx) {
			const queueItemId = optString(args, "queueItemId");
			let provider = optString(args, "provider") ?? "";
			let fileId = optString(args, "fileId") ?? "";
			let renderedFrom: { clipId: string; pipelineId: string | null; groupId: string | null } | null = null;
			if (queueItemId) {
				const { data: row, error } = await ctx.supabase
					.from("pipeline_queue")
					.select("id, pipeline_id, social_meta")
					.eq("id", queueItemId)
					.eq("user_id", ctx.userId)
					.maybeSingle();
				if (error) throw new McpToolError(error.message, 500);
				if (!row) throw new McpToolError("Review item not found", 404);
				const meta = ((row as { social_meta?: unknown }).social_meta ?? {}) as Record<string, unknown>;
				const clipId = typeof meta.clip_id === "string" ? meta.clip_id : "";
				const from = clipId ? noteFromId(clipId) : null;
				if (!from) {
					throw new McpToolError(
						"This review item does not record the clip idea it was cut from (it was rendered before that was kept, or is not from a clip idea). Swap on the idea with provider + fileId + index, then generate it again.",
						400,
					);
				}
				provider = from.provider;
				fileId = from.fileId;
				renderedFrom = {
					clipId,
					pipelineId: typeof (row as { pipeline_id?: unknown }).pipeline_id === "string" ? ((row as { pipeline_id: string }).pipeline_id) : null,
					groupId: typeof meta.group_id === "string" ? meta.group_id : null,
				};
			}
			if (!provider || !fileId) throw new McpToolError("Give provider + fileId + index, or queueItemId", 400);
			const { ideas } = await loadFileClipData(ctx, provider, fileId);
			let index: number;
			if (renderedFrom) {
				index = ideas.findIndex((idea) => ideaClipId(provider, fileId, idea) === renderedFrom?.clipId);
				if (index < 0) {
					throw new McpToolError("The idea this video was cut from has changed since it rendered. Find it with clip_list_ideas and swap there.", 409);
				}
			} else {
				index = reqIndex(args, ideas);
			}
			const option = optNumber(args, "option");
			const swap = swapClipSlot(ideas[index], reqString(args, "slot"), option ?? -1);
			if (swap.error) throw new McpToolError(swap.error, 400);
			ideas[index] = swap.idea;
			await saveIdeas(ctx, provider, fileId, ideas);
			const clipId = ideaClipId(provider, fileId, swap.idea);
			return {
				ok: true,
				idea: { index, ...swap.idea },
				clipId,
				...(renderedFrom
					? {
							replaces: queueItemId,
							...(renderedFrom.pipelineId
								? {
										nextStep: {
											tool: "generate_videos_from_clips",
											args: {
												pipelineId: renderedFrom.pipelineId,
												clipIds: [clipId],
												...(renderedFrom.groupId ? { groupId: renderedFrom.groupId } : {}),
											},
											reason: "Render the swapped clip; it lands in review as a new item. Then queue_delete the one it replaces.",
										},
									}
								: {}),
						}
					: {}),
			};
		},
	},
	{
		name: "clip_links",
		description:
			"The links between moments of analysed video. op topics: the subjects a scope's clip ideas gather around, each with its strongest moments (the ways in). op pin: link two moments on purpose (kind + why); it survives rebuilds. op hide: mark two moments as not related, so they stop showing as related. op unpin: take your pin or hide off. op why: every link between two moments (from, to; kind narrows), one per reason, each with its subject, sentence and evidence. op cards: one file's cards (provider + fileId; cardKind narrows) - what each person says, each scene and on-screen appearance, with the signposts (person, topic, product, logo, place) each is filed under; cut on first ask from the transcript and vision index. op people: the names and voices in the footage that are linked to an avatar (avatarId) and the ones that look like it; op link_person: say one of them (key from people) is that avatar (state linked), is not (rejected), or forget the choice (none) - linked names and voices then read as one person everywhere. Moments are named by id (related[].note.id or topics[].notes[].id from this tool and clip_list_ideas relatedTo). Pins and hides are yours alone.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["topics", "pin", "hide", "unpin", "why", "cards", "people", "link_person"] },
				avatarId: { type: "string", description: "people, link_person: the avatar." },
				key: { type: "string", description: "link_person: a key from people (or card:<moment id> to take one card out with state rejected)." },
				state: { type: "string", enum: ["linked", "rejected", "none"], description: "link_person." },
				provider: { type: "string", description: "cards: the file's provider." },
				fileId: { type: "string", description: "cards: the file's id." },
				cardKind: { type: "string", enum: [...CARD_KINDS], description: "cards: only this kind." },
				scope: { type: "string", enum: [...LINK_SCOPE_KINDS], description: "topics: account (default) or pipeline." },
				pipelineId: { type: "string" },
				from: { type: "string", description: "pin, hide, unpin, why: a moment id." },
				to: { type: "string", description: "pin, hide, unpin, why: the other moment's id." },
				kind: { type: "string", enum: [...LINK_KINDS], description: "pin: how they relate; typed kinds lead from `from` to `to`. Default topic. why: only this kind." },
				why: { type: "string", description: "pin: one line on why they belong together." },
			},
			required: ["op"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				topics: { type: "array", items: { type: "object", additionalProperties: true } },
				cards: { type: "array", items: { type: "object", additionalProperties: true } },
				links: { type: "array", items: { type: "object", additionalProperties: true } },
				sentence: { type: "string" },
				scopeFiles: { type: "number" },
				scopeAnalysed: { type: "number" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const op = reqString(args, "op");
			if (op === "topics") {
				const { scope, asked } = linkScopeOf(args);
				const out = await scopeHubs(ctx.supabase, ctx.userId, scope);
				return {
					ok: true,
					scope: asked,
					scopeFiles: out.files,
					scopeAnalysed: out.analysed,
					topics: out.hubs.map((h) => ({
						topic: h.topic,
						count: h.count,
						files: h.files,
						notes: h.notes.map((n) => ({
							id: noteId(n),
							provider: n.provider,
							fileId: n.fileId,
							t0: n.t0,
							t1: n.t1,
							title: n.title,
							fileName: n.fileName,
						})),
					})),
				};
			}
			if (op === "cards") {
				const provider = reqString(args, "provider");
				const fileId = reqString(args, "fileId");
				const key = await assertFileReachable(ctx.supabase, ctx.userId, { provider, fileId });
				const out = await ensureFileCards(ctx.supabase, ctx.userId, { provider, fileId, name: key.name }, { fromStore: true });
				const only = optString(args, "cardKind");
				const aliases = await personAliases(ctx.supabase, ctx.userId);
				const cards = out.cards.filter((c) => !only || c.kind === only);
				return {
					ok: true,
					labelled: out.labelled,
					total: cards.length,
					cards: cards.slice(0, 300).map((c) => ({
						id: noteId({ provider, fileId, t0: c.t0, t1: c.t1 }),
						kind: c.kind,
						t0: c.t0,
						t1: c.t1,
						...(c.label ? { label: c.label } : {}),
						...(c.summary ? { summary: c.summary } : c.text ? { text: c.text.slice(0, 160) } : {}),
						...(c.role ? { role: c.role } : {}),
						signposts: [...new Set(c.signposts.map((sp) => aliasSignpost(sp, aliases)).map((sp) => `${sp.kind}: ${sp.label}`))],
					})),
					...(out.labelled ? {} : { note: "Summaries, roles and topics are written when clip ideas are made for the file (clip_generate_ideas)." }),
				};
			}
			if (op === "people" || op === "link_person") {
				const avatarId = reqString(args, "avatarId");
				let membership: Awaited<ReturnType<typeof assertAvatarAccess>>;
				try {
					membership = await assertAvatarAccess(ctx.supabase, avatarId, ctx.userId, "user");
				} catch (err) {
					throw new McpToolError(err instanceof Error ? err.message : "Avatar not found", 404);
				}
				if (op === "link_person") {
					const state = reqString(args, "state");
					if (state !== "linked" && state !== "rejected" && state !== "none") throw new McpToolError("state must be linked, rejected or none", 400);
					await setPersonLink(ctx.supabase, ctx.userId, avatarId, reqString(args, "key"), "", state === "none" ? null : state);
					return { ok: true };
				}
				const people = await avatarPeople(ctx.supabase, ctx.userId, { id: avatarId, name: membership.avatar.name });
				return { ok: true, avatar: membership.avatar.name, ...people };
			}
			if (op !== "pin" && op !== "hide" && op !== "unpin" && op !== "why") throw new McpToolError("op must be topics, pin, hide, unpin, why, cards, people or link_person", 400);
			const a = noteFromId(reqString(args, "from"));
			const b = noteFromId(reqString(args, "to"));
			if (!a || !b) throw new McpToolError('"from" and "to" are moment ids like provider:fileId:12000-34000', 400);
			if (a.provider === b.provider && a.fileId === b.fileId && a.t0 < b.t1 && b.t0 < a.t1) {
				throw new McpToolError("The two moments overlap; a link joins two different moments.", 400);
			}
			await Promise.all([
				assertFileReachable(ctx.supabase, ctx.userId, { provider: a.provider, fileId: a.fileId }),
				assertFileReachable(ctx.supabase, ctx.userId, { provider: b.provider, fileId: b.fileId }),
			]);
			if (op === "unpin") {
				await removeManualLink(ctx.supabase, ctx.userId, a, b);
				return { ok: true };
			}
			const kind = optString(args, "kind");
			if (op === "why") {
				const out = await linksBetween(ctx.supabase, ctx.userId, a, b, isLinkKind(kind) ? { kind } : {});
				return {
					ok: true,
					from: noteId(a),
					to: noteId(b),
					links: out.links.map((l) => ({
						kind: l.kind,
						subject: l.subject,
						sentence: l.sentence,
						evidence: l.evidence,
						strength: Math.round(l.strength * 1000) / 1000,
						origin: l.origin,
						...(l.leads ? { leads: l.leads } : {}),
					})),
					sentence: out.sentence,
					...(out.hidden ? { hidden: true } : {}),
					...(out.notRead.length ? { notRead: out.notRead } : {}),
				};
			}
			await saveManualLink(ctx.supabase, ctx.userId, a, b, {
				kind: isLinkKind(kind) ? kind : undefined,
				why: optString(args, "why") ?? undefined,
				hidden: op === "hide",
			});
			return { ok: true };
		},
	},
	{
		name: "clip_choose_ideas",
		description:
			"Mark clip ideas as liked (chosen) or unliked by their index, so they can be generated into videos later. Use clip_list_ideas to get indices.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string" },
				fileId: { type: "string" },
				indices: {
					type: "array",
					items: { type: "number" },
					description: "0-based indices from clip_list_ideas",
				},
				liked: { type: "boolean", default: true, description: "false unlikes." },
			},
			required: ["provider", "fileId", "indices"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				updated: { type: "number" },
				liked: { type: "boolean" },
			},
			required: ["ok", "updated", "liked"],
		},
		async handler(args, ctx) {
			const provider = reqString(args, "provider");
			const fileId = reqString(args, "fileId");
			const liked = optBool(args, "liked") ?? true;
			const indices = Array.isArray(args.indices)
				? (args.indices as unknown[])
						.map((n) => Number(n))
						.filter((n) => Number.isInteger(n) && n >= 0)
				: [];
			if (indices.length === 0) {
				throw new McpToolError("indices must be a non-empty array of integers", 400);
			}

			const allowed = await listReadableTranscriptFileIds(
				ctx.supabase,
				ctx.userId,
				provider,
				[fileId],
			);
			if (!allowed.has(fileId)) {
				throw new McpToolError("No transcript found for this file", 404);
			}

			const { data, error } = await fileTranscript(ctx.supabase, "external_media_transcripts", "clip_analysis_json")
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			const ideas = Array.isArray(data?.clip_analysis_json)
				? [...(data?.clip_analysis_json as Record<string, unknown>[])]
				: [];
			if (ideas.length === 0) {
				throw new McpToolError("No clip ideas found for this file", 404);
			}

			const chosen = new Set(indices);
			let updated = 0;
			for (let i = 0; i < ideas.length; i++) {
				if (chosen.has(i)) {
					ideas[i] = { ...ideas[i], liked };
					updated++;
				}
			}

			const { error: upErr } = await ctx.supabase
				.from("external_media_transcripts")
				.update({
					clip_analysis_json: ideas,
					clip_analysis_status: "done",
					clip_analysis_updated_at: new Date().toISOString(),
				})
				.eq("provider", provider)
				.eq("provider_file_id", fileId);
			if (upErr) throw new McpToolError(upErr.message, 500);
			await ideasSaved(ctx, provider, fileId);

			return { ok: true, updated, liked };
		},
	},
	{
		name: "clip_get_context",
		description:
			"Get the transcript words surrounding a clip idea so you have context to extend/shorten it. Returns the clip's own words plus the N words immediately before and after (with their absolute word indices and timestamps). Pair with clip_edit_bounds to grow/trim the clip word-by-word.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string" },
				fileId: { type: "string" },
				index: { type: "number", description: "0-based clip idea index (clip_list_ideas)" },
				before: { type: "number", default: 20, description: "Words before the clip to return (0-100)." },
				after: { type: "number", default: 20, description: "Words after the clip to return (0-100)." },
			},
			required: ["provider", "fileId", "index"],
		},
		outputSchema: {
			type: "object",
			properties: {
				totalWords: { type: "number" },
				clip: {
					type: "object",
					properties: {
						index: { type: "number" },
						title: { type: ["string", "null"] },
						start_sec: { type: "number" },
						end_sec: { type: "number" },
						startWordIdx: { type: "number" },
						endWordIdx: { type: "number" },
						text: { type: "string" },
					},
				},
				before: { type: "array", items: WORD_ENTRY },
				after: { type: "array", items: WORD_ENTRY },
				hint: { type: "string" },
			},
			required: ["totalWords", "clip", "before", "after"],
		},
		async handler(args, ctx) {
			const provider = reqString(args, "provider");
			const fileId = reqString(args, "fileId");
			const { words, stored, ideas } = await loadFileClipData(ctx, provider, fileId);
			if (ideas.length === 0) throw new McpToolError("No clip ideas for this file", 404);
			const index = reqIndex(args, ideas);
			if (words.length === 0) {
				throw new McpToolError("Transcript has no word-level timings", 400);
			}
			const before = Math.max(0, Math.min(100, optNumber(args, "before") ?? 20));
			const after = Math.max(0, Math.min(100, optNumber(args, "after") ?? 20));

			const idea = ideas[index];
			const { startIdx, endIdx } = ideaRange(idea, words, stored);
			const beforeStart = clampIdx(startIdx - before, words.length);
			const afterEnd = clampIdx(endIdx + after, words.length);

			const toEntries = (from: number, to: number) =>
				words.slice(from, to).map((w, i) => ({
					wordIdx: from + i,
					text: w.text,
					start: w.start,
					end: w.end,
				}));

			return {
				totalWords: words.length,
				clip: {
					index,
					title: idea.title ?? null,
					start_sec: Number(idea.start_sec) || 0,
					end_sec: Number(idea.end_sec) || 0,
					startWordIdx: startIdx,
					endWordIdx: endIdx,
					text: words.slice(startIdx, endIdx).map((w) => w.text).join(" ").trim(),
				},
				before: toEntries(beforeStart, startIdx),
				after: toEntries(endIdx, afterEnd),
				hint: "Extend earlier with clip_edit_bounds headWords>0; extend later with tailWords>0; trim with negatives. Or pass absolute startWordIdx/endWordIdx.",
			};
		},
	},
	{
		name: "clip_edit_bounds",
		description:
			"Extend or shorten a clip idea word-by-word. Positive headWords extends the start earlier (adds words at the front); negative trims from the front. Positive tailWords extends the end later; negative trims from the end. Alternatively pass absolute startWordIdx and/or endWordIdx. Recomputes the clip's time range, text, and word data from the transcript and persists it.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string" },
				fileId: { type: "string" },
				index: { type: "number", description: "0-based clip idea index" },
				headWords: { type: "number", description: "Words to add(+)/remove(-) at the start" },
				tailWords: { type: "number", description: "Words to add(+)/remove(-) at the end" },
				startWordIdx: { type: "number", description: "Absolute new start word index (overrides headWords)" },
				endWordIdx: { type: "number", description: "Absolute new end word index, exclusive (overrides tailWords)" },
			},
			required: ["provider", "fileId", "index"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				index: { type: "number" },
				start_sec: { type: "number" },
				end_sec: { type: "number" },
				startWordIdx: { type: "number" },
				endWordIdx: { type: "number" },
				word_count: { type: "number" },
				text: { type: "string" },
			},
			required: ["ok", "index"],
		},
		async handler(args, ctx) {
			const provider = reqString(args, "provider");
			const fileId = reqString(args, "fileId");
			const { words, stored, ideas } = await loadFileClipData(ctx, provider, fileId);
			if (ideas.length === 0) throw new McpToolError("No clip ideas for this file", 404);
			const index = reqIndex(args, ideas);
			if (words.length === 0) {
				throw new McpToolError("Transcript has no word-level timings to edit against", 400);
			}

			const headWords = optNumber(args, "headWords");
			const tailWords = optNumber(args, "tailWords");
			const absStart = optNumber(args, "startWordIdx");
			const absEnd = optNumber(args, "endWordIdx");
			if (headWords == null && tailWords == null && absStart == null && absEnd == null) {
				throw new McpToolError(
					"Provide at least one of headWords, tailWords, startWordIdx, endWordIdx",
					400,
				);
			}

			const idea = ideas[index];
			const cur = ideaRange(idea, words, stored);
			let startIdx = cur.startIdx;
			let endIdx = cur.endIdx;
			if (absStart != null) startIdx = absStart;
			else if (headWords != null) startIdx = startIdx - headWords;
			if (absEnd != null) endIdx = absEnd;
			else if (tailWords != null) endIdx = endIdx + tailWords;

			startIdx = clampIdx(startIdx, words.length);
			endIdx = clampIdx(endIdx, words.length);
			if (endIdx <= startIdx) {
				throw new McpToolError(
					"Resulting clip would be empty — check your word counts/indices",
					400,
				);
			}

			const fields = fieldsFromRange(words, startIdx, endIdx);
			ideas[index] = {
				...savedRange(idea, words, startIdx, endIdx, stored),
				boundariesRefined: true,
				refinementNote: "Adjusted via MCP clip_edit_bounds",
			};
			await saveIdeas(ctx, provider, fileId, ideas);

			return {
				ok: true,
				index,
				start_sec: fields.start_sec,
				end_sec: fields.end_sec,
				startWordIdx: startIdx,
				endWordIdx: endIdx,
				word_count: fields.word_count,
				text: fields.text,
			};
		},
	},
	{
		name: "clip_add_idea",
		description:
			"Add a clip idea directly (without running the LLM), by transcript word range (startWordIdx + endWordIdx) or time range (start_sec + end_sec). Computes the clip's text/word data from the transcript and appends it to the file's clip ideas. Optionally like it immediately.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string" },
				fileId: { type: "string" },
				startWordIdx: { type: "number", description: "Start word index (with endWordIdx)" },
				endWordIdx: { type: "number", description: "End word index, exclusive (with startWordIdx)" },
				start_sec: { type: "number", description: "Start time in seconds (with end_sec)" },
				end_sec: { type: "number", description: "End time in seconds (with start_sec)" },
				title: { type: "string", description: "Optional title (auto-derived from text if omitted)" },
				reason: { type: "string" },
				suggested_platform: { type: "string", description: "e.g. tiktok, instagram, youtube, all" },
				liked: { type: "boolean", default: false, description: "Like/choose it immediately." },
			},
			required: ["provider", "fileId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				index: { type: "number" },
				count: { type: "number" },
				idea: { type: "object", additionalProperties: true },
			},
			required: ["ok", "index", "count", "idea"],
		},
		async handler(args, ctx) {
			const provider = reqString(args, "provider");
			const fileId = reqString(args, "fileId");
			const { words, stored, ideas } = await loadFileClipData(ctx, provider, fileId);
			if (words.length === 0) {
				throw new McpToolError("Transcript has no word-level timings", 400);
			}

			const absStart = optNumber(args, "startWordIdx");
			const absEnd = optNumber(args, "endWordIdx");
			const startSec = optNumber(args, "start_sec");
			const endSec = optNumber(args, "end_sec");

			let startIdx: number;
			let endIdx: number;
			if (absStart != null && absEnd != null) {
				startIdx = clampIdx(absStart, words.length);
				endIdx = clampIdx(absEnd, words.length);
			} else if (startSec != null && endSec != null) {
				const range = rangeAt(words, startSec, endSec);
				startIdx = range.startIdx;
				endIdx = range.endIdx;
			} else {
				throw new McpToolError(
					"Provide either startWordIdx+endWordIdx or start_sec+end_sec",
					400,
				);
			}
			if (endIdx <= startIdx) {
				throw new McpToolError("End must be after start", 400);
			}

			const fields = fieldsFromRange(words, startIdx, endIdx);
			const title =
				optString(args, "title") ??
				(fields.text.split(/\s+/).slice(0, 8).join(" ") || "New clip");
			const idea: Record<string, unknown> = {
				...savedRange({}, words, startIdx, endIdx, stored),
				title,
				reason: optString(args, "reason") ?? "Added directly via MCP.",
				score: 0,
				hook_quality: 0,
				completeness: 0,
				engagement: 0,
				suggested_platform: optString(args, "suggested_platform") ?? "all",
				detection_method: "manual",
				liked: optBool(args, "liked") ?? false,
			};
			ideas.push(idea);
			await saveIdeas(ctx, provider, fileId, ideas);

			// The indexes as given, in source_get_transcript's words; the row keeps stored-list ones (savedIndexes).
			return { ok: true, index: ideas.length - 1, count: ideas.length, idea: { ...idea, startWordIdx: startIdx, endWordIdx: endIdx } };
		},
	},
];
