/**
 * Today's answers: each query through the app's own reader over the rows
 * (the baseline). Given the service client in a capture, or the in-memory
 * database over a dump (fake-db.ts) in a test or the synthetic run.
 *
 * Read-only by construction: these functions only select. Find-similar runs
 * without its visual part (a CLIP window search is a store read, not rows)
 * and search without a visual job. Avatar aliases are left out on both sides
 * (hubs and related), so the comparison is of the store alone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCardLinks, loadFileCards, loadFileWords, relatedByCards, scopeSignposts } from "../../lib/cards/store";
import { storedLinksOfFile } from "../../lib/clip/links/store";
import { mediaSearch } from "../../lib/media/search/search";
import { findSimilar } from "../../lib/media/search/similar";
import type { MomentHit } from "../../lib/media/search/types";
import { loadVisionWindow } from "../../lib/source/vision/details";
import { DEPTH } from "./compare";
import {
	type Answer,
	type Answered,
	cardsAnswer,
	type DetailIn,
	detailsAnswer,
	type FileRef,
	fileOf,
	type Hit,
	hitsAnswer,
	hubsAnswer,
	linksAnswer,
	ms,
	type Query,
	wordsAnswer,
} from "./shapes";

export interface RowsContext {
	db: SupabaseClient;
	userId: string;
	/** Every file of the baseline: what search, hubs and related are narrowed to. */
	files: readonly FileRef[];
	/**
	 * Over dumped rows (fake-db.ts): search and find-similar are not run, as
	 * they list what the person can reach (HighLevel) and call the
	 * database's search functions.
	 */
	offline?: boolean;
}

/** What a dump cannot answer: these readers run only against the live database. */
export const LIVE_ONLY: ReadonlySet<Query["reader"]> = new Set(["search", "similar"]);

const momentHits = (moments: readonly MomentHit[]): Hit[] =>
	moments.map((m) => ({ file: fileOf(m.provider, m.fileId), t0: ms(m.t0), t1: ms(m.t1), label: m.matchedOn.join("+"), score: Math.round(m.score * 1000) / 1000 }));

/** The previewer's window as detail items: every face and look, with a box or not (frames keep both since frames-2). */
export function detailItems(rows: Awaited<ReturnType<typeof loadVisionWindow>>): DetailIn[] {
	const items: DetailIn[] = [];
	for (const f of rows.faces) items.push({ part: "face", tSec: f.tSec, label: f.speaker == null ? "" : String(f.speaker) });
	for (const o of rows.objects) items.push({ part: "object", tSec: o.tSec, label: o.label });
	for (const t of rows.text) items.push({ part: "text", tSec: t.tSec, label: t.text ?? "" });
	for (const t of rows.tags) items.push({ part: "tag", tSec: t.tSec, label: `${t.kind}:${t.label}` });
	for (const m of rows.moments) items.push({ part: "moment", tSec: m.tSec, label: `${m.kind}:${m.caption ?? ""}` });
	for (const a of rows.appearance ?? []) items.push({ part: "look", tSec: a.tSec, label: "" });
	return items;
}

async function answer(ctx: RowsContext, q: Query): Promise<{ answer: Answer; notSearched?: string[] }> {
	const { db, userId } = ctx;
	switch (q.reader) {
		case "transcript":
			return { answer: wordsAnswer(await loadFileWords(db, q.file)) };
		case "cards": {
			const [cards, links] = await Promise.all([loadFileCards(db, q.file), loadCardLinks(db, q.file)]);
			return { answer: cardsAnswer(cards, links) };
		}
		case "links": {
			const stored = await storedLinksOfFile(db, userId, q.file);
			const here = (n: { provider: string; fileId: string }) => n.provider === q.file.provider && n.fileId === q.file.fileId;
			return {
				answer: linksAnswer(stored.map((s) => ({ a: s.a, b: s.b, kind: s.link.kind, strength: s.link.strength, origin: s.origin, sameFile: here(s.a) && here(s.b) }))),
			};
		}
		case "details": {
			const rows = await loadVisionWindow(db, userId, q.file, { fromSec: q.fromSec, toSec: q.toSec });
			return { answer: detailsAnswer(detailItems(rows), q.fromSec, q.toSec) };
		}
		case "search": {
			const out = await mediaSearch(db, userId, { q: q.q, fileIds: ctx.files.map((f) => f.fileId), visual: false, moments: true, limit: DEPTH });
			return { answer: hitsAnswer("search", momentHits(out.moments)), ...(out.notSearched?.length ? { notSearched: out.notSearched } : {}) };
		}
		case "similar": {
			const out = await findSimilar(db, userId, { provider: q.file.provider, fileId: q.file.fileId, tSec: q.tSec, limit: DEPTH, visual: false });
			return { answer: hitsAnswer("similar", momentHits(out.moments)), ...(out.notSearched?.length ? { notSearched: out.notSearched } : {}) };
		}
		case "hubs": {
			const posts = await scopeSignposts(db, ctx.files, { max: 12, aliases: null });
			return { answer: hubsAnswer(posts.map((p) => ({ key: `${p.kind}:${p.key}`, label: p.label, cards: p.cards, files: p.files }))) };
		}
		case "related": {
			const notes = await relatedByCards(db, { provider: q.file.provider, fileId: q.file.fileId, t0: q.t0, t1: q.t1, fileName: q.file.name }, ctx.files, 12, null);
			return {
				answer: hitsAnswer(
					"related",
					notes.map((r) => ({ file: fileOf(r.note.provider, r.note.fileId), t0: ms(r.note.t0), t1: ms(r.note.t1), label: r.kind, score: r.strength })),
				),
			};
		}
	}
}

/** One query through the rows reader, timed; a reader that throws is an answer with its error. */
export async function rowsAnswer(ctx: RowsContext, q: Query): Promise<Answered> {
	const started = performance.now();
	if (ctx.offline && LIVE_ONLY.has(q.reader)) return { query: q.id, reader: q.reader, answer: null, ms: 0, error: "runs only against the live database" };
	try {
		const got = await answer(ctx, q);
		return { query: q.id, reader: q.reader, answer: got.answer, ms: Math.round(performance.now() - started), ...(got.notSearched ? { notSearched: got.notSearched } : {}) };
	} catch (e) {
		const error = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);
		return { query: q.id, reader: q.reader, answer: null, ms: Math.round(performance.now() - started), error };
	}
}

/** Run `task` over `items`, `size` at a time, in order. */
export async function pooled<T, R>(items: readonly T[], size: number, task: (item: T, i: number) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const lanes = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await task(items[i], i);
		}
	});
	await Promise.all(lanes);
	return out;
}
