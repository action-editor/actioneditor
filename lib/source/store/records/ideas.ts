/**
 * Clip ideas as records: one per entry of clip_analysis_json (or a tab's
 * clipIdeas), the fields lib/clip/segment-detection-llm.ts
 * LLMDetectedSegment and lib/cards/ideas.ts CardIdea carry.
 *
 * Today the list mixes what a model or the rules found with what a person
 * did to it: ideas a person added (detection_method "manual"), likes, and
 * edited edges (editedWords). A record keyed by the canonical id is read by
 * everyone who has the same content, so a person's work stays off it and is
 * handed back by ideaUserWork, anchored by time (plan H1). A joined idea's
 * stretch in another file is left out the same way: a record never names
 * another address.
 */

import { assertUniqueIds, KIND_CODES, ms, recordId, tagOf } from "./ids";
import { type BuildOptions, baseOf, clean, cmpStr, isRow, numAt, offsetOf, type RecordFile, type Row, strAt, withSome } from "./input";
import type { IdeaRecord, IdeaSlot, Span } from "./types";

/** The fields an idea record holds by name; any other the idea carried goes to `extra`. */
const NAMED = new Set([
	"start_sec",
	"end_sec",
	"text",
	"word_count",
	"score",
	"title",
	"reason",
	"hook_quality",
	"completeness",
	"engagement",
	"suggested_platform",
	"detection_method",
	"madeFrom",
	"spans",
	"slots",
	"quality",
	"startWordIdx",
	"endWordIdx",
]);
/** A person's marks on an idea: theirs, not the file's. */
const USER_FIELDS = new Set(["liked", "editedWords"]);
/** The most of an idea's text a record keeps (records/validate.ts `said`). */
export const IDEA_SAID_MAX = 20_000;

export interface IdeaOptions extends BuildOptions {
	/** The address the ideas were read under: a stretch naming it is this file's, any other file is left out. */
	address?: { provider: string; fileId: string };
	/** The transcript's language: ideas are cut from what is said. */
	language?: string | null;
}

function ownFile(raw: Row, address: IdeaOptions["address"]): boolean {
	const provider = strAt(raw, "provider");
	const fileId = strAt(raw, "providerFileId", "fileId");
	if (!provider && !fileId) return true;
	return !!address && provider === address.provider && fileId === address.fileId;
}

/** One file's clip ideas as idea records (a person's own ideas and marks left out). */
export function ideasFromAnalysis(file: RecordFile, ideas: unknown, opts: IdeaOptions = {}): IdeaRecord[] {
	if (!Array.isArray(ideas)) return [];
	const offset = offsetOf(opts);
	const byId = new Map<string, IdeaRecord>();
	for (const idea of ideas) {
		if (!isRow(idea) || idea.detection_method === "manual") continue;
		const start = numAt(idea, "start_sec");
		const end = numAt(idea, "end_sec");
		if (start === undefined || end === undefined || !(end > start)) continue;
		const t0 = ms(start) + offset;
		const t1 = ms(end) + offset;
		const method = idea.detection_method === "heuristic" ? "heuristic" : "llm";
		const title = clean(idea.title, 200);
		const reason = clean(idea.reason, 600);
		// No writer cuts an idea's text (a widened range saves every word of it): a longer one is cut here and marked, not refused.
		const saved = strAt(idea, "text") ?? "";
		const said = saved.length > IDEA_SAID_MAX ? saved.slice(0, IDEA_SAID_MAX) : saved;
		let dropped = 0;

		const spans: Span[] = [];
		for (const s of Array.isArray(idea.spans) ? idea.spans : []) {
			if (!isRow(s)) continue;
			if (!ownFile(s, opts.address)) {
				dropped++;
				continue;
			}
			const a = numAt(s, "startSec");
			const b = numAt(s, "endSec");
			if (a !== undefined && b !== undefined && b > a) spans.push([ms(a) + offset, ms(b) + offset]);
		}
		const slots: IdeaSlot[] = [];
		for (const slot of Array.isArray(idea.slots) ? idea.slots : []) {
			if (!isRow(slot)) continue;
			const options: IdeaSlot["options"] = [];
			let chosen = 0;
			(Array.isArray(slot.options) ? slot.options : []).forEach((o: unknown, i: number) => {
				if (!isRow(o)) return;
				if (!ownFile(o, opts.address)) {
					dropped++;
					return;
				}
				const a = numAt(o, "startSec", "fromSec");
				const b = numAt(o, "endSec", "toSec");
				if (a === undefined || b === undefined || !(b > a)) return;
				if (i === Number(slot.chosen)) chosen = options.length;
				options.push(withSome({ span: [ms(a) + offset, ms(b) + offset] } as IdeaSlot["options"][number], { text: strAt(o, "text"), why: strAt(o, "why") }));
			});
			if (options.length) slots.push({ role: String(slot.role ?? ""), chosen, options });
		}
		const extra: Row = {};
		for (const [key, value] of Object.entries(idea)) if (!NAMED.has(key) && !USER_FIELDS.has(key) && value !== undefined) extra[key] = value;
		const w0 = numAt(idea, "startWordIdx");
		const w1 = numAt(idea, "endWordIdx");

		const id = recordId(file.key, KIND_CODES.idea, [t0, t1], tagOf(`${method}|${title}`));
		if (byId.has(id)) continue;
		const record: IdeaRecord = {
			...baseOf(file, "idea", id, t0, t1, [title, reason, said].filter(Boolean).join("\n")),
			method,
			title,
			reason,
			said,
			word_count: numAt(idea, "word_count") ?? said.split(/\s+/).filter(Boolean).length,
			score: numAt(idea, "score") ?? 0,
		};
		byId.set(
			id,
			withSome(record, {
				cut: said.length < saved.length ? true : undefined,
				made_from: idea.madeFrom === "cards" ? "cards" : undefined,
				hook: numAt(idea, "hook_quality"),
				completeness: numAt(idea, "completeness"),
				engagement: numAt(idea, "engagement"),
				platform: strAt(idea, "suggested_platform"),
				words: w0 !== undefined && w1 !== undefined && Number.isInteger(w0) && Number.isInteger(w1) ? [w0, w1] : undefined,
				spans,
				slots,
				quality: isRow(idea.quality) ? idea.quality : undefined,
				extra: Object.keys(extra).length ? extra : undefined,
				dropped: dropped || undefined,
				edited: Array.isArray(idea.editedWords) && idea.editedWords.length > 0 ? true : undefined,
				language: opts.language || undefined,
			}),
		);
	}
	const out = [...byId.values()].sort((a, b) => a.t0_ms - b.t0_ms || a.t1_ms - b.t1_ms || cmpStr(a.id, b.id));
	assertUniqueIds(out);
	return out;
}

/** A person's work on a file's ideas, by time: what a per-user layer keeps instead of the records. */
export interface IdeaUserWork {
	t0_ms: number;
	t1_ms: number;
	title?: string;
	/** A person added the idea. */
	manual?: boolean;
	liked?: boolean;
	/** A person moved its edges. */
	edited?: boolean;
}

export function ideaUserWork(ideas: unknown, opts?: BuildOptions): IdeaUserWork[] {
	if (!Array.isArray(ideas)) return [];
	const offset = offsetOf(opts);
	const out: IdeaUserWork[] = [];
	for (const idea of ideas) {
		if (!isRow(idea)) continue;
		const manual = idea.detection_method === "manual";
		const liked = typeof idea.liked === "boolean" ? idea.liked : undefined;
		const edited = Array.isArray(idea.editedWords) && idea.editedWords.length > 0;
		if (!manual && liked === undefined && !edited) continue;
		const t0 = ms(idea.start_sec) + offset;
		out.push(
			withSome({ t0_ms: t0, t1_ms: Math.max(t0, ms(idea.end_sec) + offset) } as IdeaUserWork, {
				title: clean(idea.title, 200),
				manual: manual || undefined,
				liked,
				edited: edited || undefined,
			}),
		);
	}
	return out;
}

/** The idea records back as clip_analysis_json entries (the address's seconds). */
export function ideasFromRecords(records: readonly IdeaRecord[], opts?: BuildOptions): Array<Record<string, unknown>> {
	const offset = offsetOf(opts);
	const s = (v: number) => (v - offset) / 1000;
	return [...records]
		.sort((a, b) => a.t0_ms - b.t0_ms || a.t1_ms - b.t1_ms)
		.map((r) =>
			withSome(
				{
					...(r.extra ?? {}),
					start_sec: s(r.t0_ms),
					end_sec: s(r.t1_ms),
					text: r.said,
					word_count: r.word_count,
					score: r.score,
					title: r.title,
					reason: r.reason,
					detection_method: r.method,
				} as Record<string, unknown>,
				{
					hook_quality: r.hook,
					completeness: r.completeness,
					engagement: r.engagement,
					suggested_platform: r.platform,
					madeFrom: r.made_from,
					startWordIdx: r.words?.[0],
					endWordIdx: r.words?.[1],
					spans: r.spans?.map(([a, b]) => ({ startSec: s(a), endSec: s(b) })),
					slots: r.slots?.map((slot) => ({
						role: slot.role,
						chosen: slot.chosen,
						options: slot.options.map((o) => withSome({ startSec: s(o.span[0]), endSec: s(o.span[1]) } as Record<string, unknown>, { text: o.text, why: o.why })),
					})),
					quality: r.quality,
				},
			),
		);
}
