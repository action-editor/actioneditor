/**
 * The same queries answered from the records, through the store interface
 * (any SourceStore: the trial's turbopuffer namespaces or the bundle in
 * memory) and a sealed scope, by the D5 readers' own records halves, so
 * `--compare --reader records` checks the code that answers requests. Every
 * whole file of the scope is taken as current (reach-read.ts
 * everyFileCurrent): the bundle is built from the same rows. A records half
 * that falls back answers here with its reason as the error.
 *
 *   transcript  wordsFromStore (segment records)
 *   cards       cardsFromStore and cardLinksFromStore (card and card-link records)
 *   links       fileLinksFromStore (link records a build made inside the file)
 *   details     visionWindowFromStore (frame records in the window)
 *   search      lib/media/search/records.ts searchRecords (segments, frame
 *               text, on-screen text, labels), fused as mediaSearch fuses;
 *               no coverage stand-ins (search_file_coverage is a rows read)
 *   similar     lib/media/search/similar.ts similarOverRecords (the file's
 *               frames, then the other files' labels and caption words);
 *               same people and the objects matched to the file are rows only
 *   hubs        lib/cards/signpost-records.ts hubRecordRows and groupSignposts,
 *               listed DEPTH deep as the ranked readers' answers are
 *   related     lib/cards/signpost-records.ts relatedOverRecords
 */

import { CARD_RULES } from "../../lib/cards/store";
import { groupSignposts, hubRecordRows, hubsAnswerOf, relatedAnswerOf, relatedOverRecords } from "../../lib/cards/signpost-records";
import { HUB_SIGNPOST_KINDS } from "../../lib/linking/registry";
import { fuseHits, MAX_LIMIT } from "../../lib/media/search/fuse";
import { momentsAnswer, searchRecords } from "../../lib/media/search/records";
import { contentQuery, contentTokens, MATCH_SOURCES, queryParts } from "../../lib/media/search/search";
import { similarOverRecords } from "../../lib/media/search/similar";
import { reachableKeyOf } from "../../lib/media/search/types";
import { detailItemsOfWindow } from "../../lib/source/store/baselines/details";
import { everyFileCurrent } from "../../lib/source/store/reach-read";
import { type Fallback, fileRecordsOf, isFallback, type RecordsContext as ReaderContext } from "../../lib/source/store/read";
import { cardLinksFromStore, cardsFromStore, fileLinksFromStore, visionWindowFromStore, wordsFromStore } from "../../lib/source/store/readers";
import type { SourceStore, StoreScope } from "../../lib/source/store/store";
import { MOMENT_LOOKBACK_SEC } from "../../lib/source/vision/details-window";
import { VISION_READ_STATUSES } from "../../lib/source/vision/persist";
import { DEPTH } from "./compare";
import { type Answer, type Answered, type AnswerSet, cardsAnswer, detailsAnswer, type FileRef, fileOf, linksAnswer, type Query, wordsAnswer } from "./shapes";

export interface RecordsContext {
	store: SourceStore;
	scope: StoreScope;
}

/** The D5 readers' context for one file of the scope: the store, the scope, the file and the asked address. */
function readerContext(ctx: RecordsContext, ref: FileRef): ReaderContext {
	for (const file of ctx.scope.files.values()) {
		const address = file.addresses.find((x) => x.provider === ref.provider && x.fileId === ref.fileId);
		if (address) return { store: ctx.store, scope: ctx.scope, file, address };
	}
	throw new Error(`${ref.provider} ${ref.fileId} is not in the scope`);
}

/** A records half's answer, or its reason for answering from rows as this query's error. */
function answered<T>(value: T | Fallback): T {
	if (isFallback(value)) throw new Error(`the records fell back to rows: ${value.why}`);
	return value;
}

/** What the person calls each file, for the fused moments (mediaSearch's reach names). */
function namesOf(scope: StoreScope): Map<string, { name: string; sourceId: string }> {
	const out = new Map<string, { name: string; sourceId: string }>();
	for (const f of scope.files.values()) for (const a of f.addresses) out.set(reachableKeyOf(a.provider, a.fileId), { name: a.name ?? a.fileId, sourceId: "" });
	return out;
}

/** What mediaSearch runs when no sources are named: every matcher but the looks-like job. */
const TEXT_SOURCES = new Set(MATCH_SOURCES.filter((s) => s !== "visual"));

async function answer(ctx: RecordsContext, q: Query): Promise<{ answer: Answer; notSearched?: string[] }> {
	const { store, scope } = ctx;
	switch (q.reader) {
		case "transcript": {
			const words = answered(await wordsFromStore(readerContext(ctx, q.file)));
			return { answer: wordsAnswer(words) };
		}
		case "cards": {
			const at = readerContext(ctx, q.file);
			const [cards, links] = await Promise.all([cardsFromStore(at, { rules: CARD_RULES }), cardLinksFromStore(at)]);
			return { answer: cardsAnswer(answered(cards), answered(links)) };
		}
		case "links": {
			const here = answered(await fileLinksFromStore(readerContext(ctx, q.file)));
			return {
				answer: linksAnswer(here.map((s) => ({ a: s.a, b: s.b, kind: s.link.kind, strength: s.link.strength, origin: s.origin, sameFile: true }))),
			};
		}
		case "details": {
			const at = readerContext(ctx, q.file);
			// A request reads this from source_vision_index (lib/source/vision/details.ts); the file record keeps the same two statuses.
			const { passes } = answered(await fileRecordsOf(at, [])).file;
			const textReadable = [passes.index?.status, passes.captions?.status].some((s) => (VISION_READ_STATUSES as readonly string[]).includes(String(s)));
			const window = { fromSec: q.fromSec, toSec: q.toSec, momentsFromSec: Math.max(0, q.fromSec - MOMENT_LOOKBACK_SEC) };
			const rows = answered(await visionWindowFromStore(at, window, { textReadable }));
			return { answer: detailsAnswer(detailItemsOfWindow(rows), q.fromSec, q.toSec) };
		}
		case "search": {
			const text = contentQuery(q.q);
			const parts = queryParts(text);
			const current = everyFileCurrent(scope);
			const out = await searchRecords({ store, scope, files: current.files, text, parts, tokens: contentTokens(parts), window: { from: null, to: null }, sources: TEXT_SOURCES, wantMoments: true });
			if (out.odd.size) throw new Error(`${out.odd.size} files hold records of another shape`);
			const fused = fuseHits(
				out.hits.map(({ file: _file, ...hit }) => hit),
				{ limit: MAX_LIMIT, names: namesOf(scope) },
			);
			return { answer: momentsAnswer("search", fused.slice(0, DEPTH)) };
		}
		case "similar": {
			const moments = await similarOverRecords({ store, scope, self: q.file, tSec: q.tSec, names: namesOf(scope) });
			// Same people is a rows read (source_character_matches) in a request too, and not in a dump.
			return { answer: momentsAnswer("similar", moments.slice(0, DEPTH)), notSearched: ["people"] };
		}
		case "hubs": {
			const { rows, odd } = await hubRecordRows(store, everyFileCurrent(scope), HUB_SIGNPOST_KINDS);
			if (odd.size) throw new Error(`${odd.size} files hold signposts of another shape or past the listing ceiling`);
			const hubs = groupSignposts(rows, { max: DEPTH, aliases: null }).map((g) => ({ ...g.post, cards: g.rows.length, files: g.files.size }));
			return { answer: hubsAnswerOf(hubs) };
		}
		case "related": {
			const notes = await relatedOverRecords(store, everyFileCurrent(scope), { provider: q.file.provider, fileId: q.file.fileId, t0: q.t0, t1: q.t1, fileName: q.file.name }, 12, null);
			return { answer: relatedAnswerOf(notes) };
		}
	}
}

/**
 * The baseline as records built from the dump can answer it. The bundle holds
 * only the dumped files, while find-similar's rows answer read the person's
 * whole reach (findSimilar takes no file list): on the capture of
 * 2026-11-17, 292 of its 329 similar hits were in other files, so no records
 * answer could find them. Hits outside the dumped files are left out of the
 * compare, and a query whose every hit was outside is not compared. The other
 * ranked readers' rows answers name the dumped files already, so they keep
 * every hit.
 */
export function withinFiles(baseline: AnswerSet, files: readonly FileRef[]): { set: AnswerSet; hits: number; outside: number } {
	const keep = new Set(files.map((f) => fileOf(f.provider, f.fileId)));
	let hits = 0;
	let outside = 0;
	const answers = baseline.answers.map((a): Answered => {
		const answer = a.answer;
		if (!answer || !("hits" in answer)) return a;
		const inside = answer.hits.filter((h) => keep.has(h.file));
		hits += answer.hits.length;
		outside += answer.hits.length - inside.length;
		if (inside.length === answer.hits.length) return a;
		if (!inside.length) return { ...a, answer: null, error: "every hit is in a file outside the dump" };
		return { ...a, answer: { ...answer, hits: inside } };
	});
	return { set: { ...baseline, answers }, hits, outside };
}

/** One query through the records, timed; a read that throws is an answer with its error. */
export async function recordsAnswer(ctx: RecordsContext, q: Query): Promise<Answered> {
	const started = performance.now();
	try {
		const got = await answer(ctx, q);
		const notSearched = got.notSearched?.length ? { notSearched: got.notSearched } : {};
		return { query: q.id, reader: q.reader, answer: got.answer, ms: Math.round(performance.now() - started), ...notSearched };
	} catch (e) {
		const error = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);
		return { query: q.id, reader: q.reader, answer: null, ms: Math.round(performance.now() - started), error };
	}
}
