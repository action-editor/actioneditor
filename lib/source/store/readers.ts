/**
 * The records halves of the first records-backed readers (plan D5; run by
 * read.ts readThrough, and by scripts/store-baselines/records-reader.ts so a
 * `--compare --reader records` run checks this code). Each turns one file's
 * records into exactly what its row reader returns, or says why it cannot (a
 * Fallback), and the request is answered from rows. Server only: loaded with
 * `await import` by the readers once a flag wants it.
 *
 * The records keep what each row reader shows as the rows hold it (shape 2 of
 * frame, card, signpost and link records, 2026-11-17), so no reader guesses
 * what a record lost. What is left, and what each reader does about it:
 *   - words (transcript): whole ms, and a word's end never before its start.
 *     Used only where whole ms is all that is read (the card build's stamp);
 *   - cards and links: no row ids (the readers that show ids keep rows); a
 *     record marked `cut` (a card past CARD_POSTS_MAX signposts, a link value
 *     past LINK_LIMITS) and a file past the rows' read caps read rows;
 *   - details: see visionWindowFromStore;
 *   - a split upload's later part (an address at an offset), or a scope that
 *     reaches only some parts: rows, for every reader (read.ts fileRecordsOf).
 *     The records are the whole file's on part 1's clock, so through a later
 *     part they would answer with its neighbours' words, cards, links and
 *     frames, not its own. Through part 1, when the gate lets it read the
 *     whole file, they answer for the whole file.
 */

import type { CardWord } from "@/lib/cards/chunk";
import type { Card } from "@/lib/cards/types";
import type { ClipLink, LinkNoteInfo } from "@/lib/clip/links/types";
import type { VisionDetailRows } from "@/lib/source/vision/details-shape";
import { windowOfRows } from "@/lib/source/vision/details-window";
import { Fallback, fileRecordsOf, isFallback, type RecordsContext } from "./read";
import { cardLinkOrder, cardOrder, signpostOrder } from "./read-order";
import { rowsFromFrames } from "./records/frames";
import { ms, voiceKeyAt } from "./records/ids";
import { voiceRowsFromPersons } from "./records/persons";
import { transcriptFromSegments } from "./records/segments";
import {
	type CardRecord,
	cardRules,
	FRAME_RULES,
	type FrameRecord,
	type LinkRecord,
	type PersonRecord,
	SEGMENT_RULES,
	type SegmentRecord,
} from "./records/types";

/** A voice signpost named by the address it is read through (the records keep the file's voice key); every records reader of signposts uses it. */
export { voiceKeyAt } from "./records/ids";

// ─── transcript ──────────────────────────────────────────────────────────────

/**
 * The file's words from its segment records, as lib/cards/store.ts
 * wordsFromTranscriptJson gives them (text trimmed, empty words left out),
 * in seconds on the address's clock. Whole ms: see the module note.
 */
export async function wordsFromStore(ctx: RecordsContext): Promise<CardWord[] | Fallback> {
	const read = await fileRecordsOf(ctx, ["segment"], { rules: { segment: SEGMENT_RULES } });
	if (isFallback(read)) return read;
	const segments = read.records.filter((r): r is SegmentRecord => r.kind === "segment");
	const { words } = transcriptFromSegments(segments, { offsetMs: ctx.address.offsetMs });
	const out: CardWord[] = [];
	for (const w of words) {
		const text = w.text.trim();
		if (text) out.push({ text, start: w.start, end: w.end });
	}
	return out;
}

// ─── cards ───────────────────────────────────────────────────────────────────

/**
 * lib/cards/store.ts reads at most this many cards of a file, and of its card
 * links (allRows' cap), and this many signposts: a file at a cap has rows the
 * rows' answer left out, so it reads rows.
 */
const CARD_ROWS_READ = 20_000;
const SIGNPOST_ROWS_READ = 60_000;

/**
 * The file's cards as lib/cards/store.ts loadFileCards gives them, without
 * their row ids. `stamp` is the build's `transcript|vision` stamps: records
 * of another build are not these cards.
 */
export async function cardsFromStore(ctx: RecordsContext, opts: { rules: number; stamp?: string }): Promise<Card[] | Fallback> {
	const read = await fileRecordsOf(ctx, ["card"], { rules: { card: cardRules(opts.rules) } });
	if (isFallback(read)) return read;
	const offset = ctx.address.offsetMs;
	const cards = read.records.filter((r): r is CardRecord => r.kind === "card");
	if (cards.length >= CARD_ROWS_READ) return new Fallback("cards at the read cap");
	const out: Card[] = [];
	let posts = 0;
	for (const c of cards) {
		if (opts.stamp !== undefined && c.stamp !== opts.stamp) return new Fallback("another build");
		if (c.cut) return new Fallback("cut");
		posts += c.posts.length;
		out.push({
			kind: c.card_kind,
			t0: (c.t0_ms - offset) / 1000,
			t1: (c.t1_ms - offset) / 1000,
			speaker: c.voice ?? null,
			label: c.label ?? "",
			...(c.content !== undefined ? { text: c.content } : {}),
			...(c.summary ? { summary: c.summary } : {}),
			...(c.role ? { role: c.role } : {}),
			labelled: c.labelled === true,
			signposts: c.posts.map((p) => ({ kind: p.kind, key: p.kind === "person" ? voiceKeyAt(p.key, ctx.address) : p.key, label: p.label })).sort(signpostOrder),
		});
	}
	if (posts >= SIGNPOST_ROWS_READ) return new Fallback("signposts at the read cap");
	return out.sort(cardOrder);
}

/** The links between the file's cards, as lib/cards/store.ts loadCardLinks gives them. */
export async function cardLinksFromStore(ctx: RecordsContext): Promise<ClipLink[] | Fallback> {
	const read = await fileRecordsOf(ctx, ["link"]);
	if (isFallback(read)) return read;
	const offset = ctx.address.offsetMs;
	const at = (span: readonly [number, number]) => ({ provider: ctx.address.provider, fileId: ctx.address.fileId, t0: (span[0] - offset) / 1000, t1: (span[1] - offset) / 1000 });
	const out: ClipLink[] = [];
	for (const r of read.records) {
		if (r.kind !== "link" || (r as LinkRecord).basis !== "card") continue;
		const l = r as LinkRecord;
		if (l.cut) return new Fallback("cut");
		out.push({ a: at(l.a), b: at(l.b), kind: l.link_kind, strength: l.strength ?? 0, why: l.why });
	}
	if (out.length >= CARD_ROWS_READ) return new Fallback("card links at the read cap");
	return out.sort(cardLinkOrder);
}

// ─── links of a file ─────────────────────────────────────────────────────────

/** What lib/clip/links/store.ts storedLinksOfFile gives for one link. */
export interface StoredLinkOut {
	link: ClipLink;
	a: LinkNoteInfo;
	b: LinkNoteInfo;
	origin: "auto" | "manual" | "hidden";
}

/**
 * The file's built links inside the file (origin auto, both ends here), as
 * storedLinksOfFile gives them; the links it reads from rows (pinned, hidden,
 * to other files) are merged in by the caller (plan H1), which also reads rows
 * when its own read caps are met.
 */
export async function fileLinksFromStore(ctx: RecordsContext): Promise<StoredLinkOut[] | Fallback> {
	const read = await fileRecordsOf(ctx, ["link"]);
	if (isFallback(read)) return read;
	const offset = ctx.address.offsetMs;
	const out: StoredLinkOut[] = [];
	for (const r of read.records) {
		if (r.kind !== "link") continue;
		const l = r as LinkRecord;
		if (l.cut) return new Fallback("cut");
		const end = (span: readonly [number, number], title: string | undefined, text: string | undefined): LinkNoteInfo => ({
			provider: ctx.address.provider,
			fileId: ctx.address.fileId,
			t0: (span[0] - offset) / 1000,
			t1: (span[1] - offset) / 1000,
			title,
			text,
		});
		const a = end(l.a, l.a_title, l.a_text);
		const b = end(l.b, l.b_title, l.b_text);
		out.push({ link: { a, b, kind: l.link_kind, strength: l.strength ?? 0, why: l.why }, a, b, origin: "auto" });
	}
	return out;
}

// ─── previewer details ───────────────────────────────────────────────────────

/**
 * What lib/source/vision/details.ts loadVisionWindow answers for a window,
 * from the frame records in it and the voices' turns (person records): the
 * records read back as the tables' rows (records/frames.ts rowsFromFrames,
 * records/persons.ts voiceRowsFromPersons) and through the window's own
 * mapping and order (lib/source/vision/details-window.ts windowOfRows).
 * `momentsFromSec` is where the window's captions start (its look-back);
 * `textReadable`: the file's index lets on-screen text be read
 * (text-regions.ts loadTextRegions reads none otherwise), as the caller found
 * it when it checked the records were current.
 *
 * Rows answer instead when a read cap of the rows would have cut the window,
 * and through an address that does not start the file (fileRecordsOf: a later
 * part's window would hold the next part's frames past the next start, and
 * its exact seconds, kept on the whole file's clock, would come back moved in
 * floating point).
 */
export async function visionWindowFromStore(
	ctx: RecordsContext,
	window: { fromSec: number; toSec: number; momentsFromSec: number },
	opts: { textReadable: boolean },
): Promise<VisionDetailRows | Fallback> {
	const { fromSec, toSec, momentsFromSec } = window;
	if (![fromSec, toSec, momentsFromSec].every(Number.isFinite)) return new Fallback("window");
	const offset = ctx.address.offsetMs;
	const read = await fileRecordsOf(ctx, ["frame", "person"], {
		t0: Math.max(0, ms(Math.min(fromSec, momentsFromSec)) + offset - 1),
		t1: ms(toSec) + offset + 1,
		rules: { frame: FRAME_RULES },
	});
	if (isFallback(read)) return read;
	const frames = read.records.filter((r): r is FrameRecord => r.kind === "frame");
	const voices = read.records.filter((r): r is PersonRecord => r.kind === "person" && r.source === "voice");
	const got = windowOfRows(rowsFromFrames(frames, { offsetMs: offset }), voiceRowsFromPersons(voices, { offsetMs: offset }).turns, window, opts.textReadable);
	return "cap" in got ? new Fallback(got.cap) : got.rows;
}
