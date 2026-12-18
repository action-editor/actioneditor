/**
 * The four calls models, the app and MCP make on the store (plan "Shaped
 * for small models and few calls", D1 and D6a), the same over turbopuffer
 * and over a tab's bundle:
 *
 *   findCards    ranked cards, each usable alone, why each matched and the
 *                links among them; `as: "clips"` adds candidate clips
 *   openCard     one card, its links with their reasons, the evidence in it
 *   evidenceIn   every record in a stretch of a file, by kind and model
 *   makeSequence the picked cards or clips as a cut list (code only)
 *
 * Sized for a 3B model: each answer has a numbered `text` to read and pick
 * from, and the same items as data for code. A model picks refs ("3", "B");
 * code resolves times, trims and order. Short refs, never long keys.
 *
 * No answer names a canonical id, a file key or an address the person did
 * not reach: a file is the address they reached it by (`F1` = provider and
 * file id), a record its id after the file key (`csp:12340-15670`), and a
 * time is in seconds on that address's own clock. Pure.
 */

import { type ClipSpan, MAX_CLIP_SPANS } from "@/lib/bulk-generate/clip-spans";
import { type CardKind, LINKS, type LinkKind } from "@/lib/linking/registry";
import { CONTENT_STOPWORDS, QUERY_STOPWORDS } from "@/lib/linking/text";
import type { CardRecord, LinkRecord, RecordKind, SourceRecord, Span } from "../records/types";
import { addressAt, isFileKey, joinNotes, scopeNotes } from "./scope";
import { ftsTokens } from "./text";
import type { Read, ReadNotes, ScopeAddress, ScopeFile, SourceStore, StoreScope } from "./types";

/** Cards an answer holds unless asked for another number, and at most. */
export const CARDS_SHOWN = 8;
export const CARDS_MAX = 20;
/** Items of one kind and model an evidence answer shows; the rest are counted. */
export const EVIDENCE_SHOWN = 8;
/** Characters of a card's or an item's text an answer shows. */
const TEXT_MAX = 200;
const POSTS_SHOWN = 3;
/** Reciprocal rank fusion of the word and meaning rankings (k = 60, the usual constant). */
const RRF_K = 60;
/** Cards read for a listing (signposts or kinds, no words): sorted by time, then cut. */
const LISTING_READ = 500;

// ─── answer shapes ──────────────────────────────────────────────────────────

/** A file as an answer names it: the address the person reached it by. */
export interface AnswerFile {
	ref: string;
	provider: string;
	fileId: string;
	name?: string;
}

export interface CardItem {
	/** What a model picks: "1", "2", … unique in the answer. */
	ref: string;
	/** AnswerFile.ref. */
	file: string;
	/** The record id after its file key: stable while the card's times and label hold. */
	id: string;
	/** The card's place among its file's cards of its kind (s12): stable only within one build. */
	short: string;
	kind: CardKind;
	/** Clean in and out, in seconds on the file as the person has it. */
	at: [number, number];
	who?: string;
	label?: string;
	text: string;
	/** Signposts other than voices, "kind: label". */
	posts: string[];
	role?: string;
	why: string;
}

export interface CardLinkItem {
	from: string;
	to: string;
	kind: LinkKind;
	label: string;
	why: string;
	strength?: number;
}

/** A ready-made candidate clip: linked cards of one file in time order. */
export interface ClipItem {
	/** "A", "B", … */
	ref: string;
	file: string;
	cards: string[];
	at: Array<[number, number]>;
	seconds: number;
	why: string;
}

export interface CardsAnswer extends ReadNotes {
	files: AnswerFile[];
	cards: CardItem[];
	links: CardLinkItem[];
	clips?: ClipItem[];
	/** The answer as a model reads it. */
	text: string;
}

export interface EvidenceItem {
	id: string;
	at: [number, number];
	text: string;
}

export interface EvidenceGroup {
	kind: RecordKind;
	model?: string;
	/** Records of this kind and model in the stretch. */
	count: number;
	items: EvidenceItem[];
}

export interface EvidenceAnswer extends ReadNotes {
	file: AnswerFile | null;
	at: [number, number];
	groups: EvidenceGroup[];
	text: string;
}

export interface OpenCardAnswer extends ReadNotes {
	files: AnswerFile[];
	card: CardItem | null;
	links: Array<{ kind: LinkKind; label: string; why: string; strength?: number; other: { at: [number, number]; text?: string } }>;
	evidence: EvidenceGroup[];
	text: string;
}

// ─── naming ─────────────────────────────────────────────────────────────────

/** The part of a record id after its file key: what an answer calls the record. */
export function localId(id: string): string {
	const i = id.indexOf(":");
	return i > 0 && isFileKey(id.slice(0, i)) ? id.slice(i + 1) : id;
}

/** Seconds on an address's own clock, to the hundredth. */
function secOn(ms: number, address: ScopeAddress): number {
	return Math.round((ms - address.offsetMs) / 10) / 100;
}

/** m:ss, or h:mm:ss past an hour. */
export function clock(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	const pad = (n: number) => String(n).padStart(2, "0");
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

const cut = (text: string, max = TEXT_MAX) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

/** The files an answer names, F1 onward, each address once. */
class AnswerFiles {
	readonly list: AnswerFile[] = [];
	private readonly refs = new Map<string, string>();
	ref(address: ScopeAddress): string {
		const key = `${address.provider}\u0000${address.fileId}`;
		let ref = this.refs.get(key);
		if (!ref) {
			ref = `F${this.list.length + 1}`;
			this.refs.set(key, ref);
			this.list.push({ ref, provider: address.provider, fileId: address.fileId, ...(address.name ? { name: address.name } : {}) });
		}
		return ref;
	}
}

/** Where a record is answered from: its file in scope and the address that covers its start. */
function placeOf(scope: StoreScope, record: SourceRecord): { file: ScopeFile; address: ScopeAddress } | null {
	const file = scope.files.get(record.file);
	const address = file ? addressAt(file, record.t0_ms) : null;
	return file && address ? { file, address } : null;
}

const voiceLabel = (voice: number | undefined) => (voice === undefined ? undefined : `Speaker ${voice + 1}`);

function cardItem(card: CardRecord, ref: string, fileRef: string, address: ScopeAddress, why: string): CardItem {
	const who = card.posts.find((p) => p.key.startsWith("voice:"))?.label ?? voiceLabel(card.voice);
	const posts = card.posts
		.filter((p) => !p.key.startsWith("voice:"))
		.slice(0, POSTS_SHOWN)
		.map((p) => `${p.kind}: ${p.label}`);
	return {
		ref,
		file: fileRef,
		id: localId(card.id),
		short: card.short_id,
		kind: card.card_kind,
		at: [secOn(card.in_ms, address), secOn(Math.max(card.in_ms, card.out_ms), address)],
		...(who ? { who } : {}),
		...(card.label ? { label: card.label } : {}),
		text: cut(card.content || card.summary || card.label || ""),
		posts,
		...(card.role ? { role: card.role } : {}),
		why,
	};
}

/** The asked words a record's text holds, at most four, words of meaning first (the ranking itself counts every word, as the store does). */
function wordsFound(words: string, text: string): string[] {
	const held = new Set(ftsTokens(text));
	const found = [...new Set(ftsTokens(words))].filter((w) => held.has(w));
	const meaningful = found.filter((w) => !QUERY_STOPWORDS.has(w) && !CONTENT_STOPWORDS.has(w));
	return (meaningful.length ? meaningful : found).slice(0, 4);
}

/** Whether a link's end is this card: they overlap by at least half of the shorter. */
function endIs(end: Span, card: Pick<CardRecord, "t0_ms" | "t1_ms">): boolean {
	const overlap = Math.min(end[1], card.t1_ms) - Math.max(end[0], card.t0_ms);
	const shorter = Math.min(end[1] - end[0], card.t1_ms - card.t0_ms);
	if (shorter <= 0) return end[0] >= card.t0_ms && end[0] <= card.t1_ms;
	return overlap >= shorter / 2;
}

// ─── findCards ──────────────────────────────────────────────────────────────

export interface FindCardsQuery {
	/** What to look for, in words. */
	words?: string;
	/** A query meaning vector and the name it was made under (lib/text-embed); words alone work without it. */
	vector?: { values: readonly number[]; model: string };
	cardKinds?: readonly CardKind[];
	/** Signpost keys: only cards filed under one of them (a hub). */
	signposts?: readonly string[];
	/** Cards in the answer (default 8, at most 20). */
	count?: number;
	as?: "cards" | "clips";
}

interface Ranked {
	card: CardRecord;
	score: number;
	wordRank?: number;
	similarity?: number;
}

export async function findCards(store: SourceStore, scope: StoreScope, q: FindCardsQuery): Promise<CardsAnswer> {
	const count = Math.max(1, Math.min(CARDS_MAX, Math.floor(q.count ?? CARDS_SHOWN) || CARDS_SHOWN));
	const pool = count * 3;
	const words = q.words?.trim() ?? "";
	const listing = !words && !q.vector;
	const reads: ReadNotes[] = [];

	const [byWords, byMeaning] = await Promise.all([
		words || listing
			? store.search(scope, {
					...(words ? { text: words } : {}),
					kinds: ["card"],
					sub: q.cardKinds,
					signposts: q.signposts,
					limit: listing ? LISTING_READ : pool,
				})
			: null,
		q.vector ? store.searchCardVectors(scope, { vector: q.vector.values, model: q.vector.model, sub: q.cardKinds, limit: pool }) : null,
	]);
	const ranked = new Map<string, Ranked>();
	if (byWords) {
		reads.push(byWords);
		for (const [i, { record }] of byWords.items.entries()) {
			if (record.kind === "card") ranked.set(record.id, { card: record, score: listing ? 0 : 1 / (RRF_K + i + 1), wordRank: i });
		}
	}
	if (byMeaning) {
		reads.push(byMeaning);
		const missing = byMeaning.items.map((h) => h.id).filter((id) => !ranked.has(id));
		let fetched: Read<SourceRecord> | null = null;
		if (missing.length) {
			fetched = await store.recordsById(scope, missing);
			reads.push(fetched);
		}
		const byId = new Map((fetched?.items ?? []).map((r) => [r.id, r]));
		const wanted = q.signposts?.length ? new Set(q.signposts) : null;
		for (const [i, hit] of byMeaning.items.entries()) {
			const held = ranked.get(hit.id);
			const record = held?.card ?? byId.get(hit.id);
			if (!record || record.kind !== "card") continue;
			if (!held && wanted && !record.keys.some((k) => wanted.has(k))) continue;
			const entry = held ?? { card: record, score: 0 };
			entry.score += 1 / (RRF_K + i + 1);
			entry.similarity = hit.similarity;
			ranked.set(hit.id, entry);
		}
	}

	const order = listing
		? (a: Ranked, b: Ranked) => (a.card.file < b.card.file ? -1 : a.card.file > b.card.file ? 1 : a.card.t0_ms - b.card.t0_ms)
		: (a: Ranked, b: Ranked) =>
				b.score - a.score || (a.wordRank ?? Number.MAX_SAFE_INTEGER) - (b.wordRank ?? Number.MAX_SAFE_INTEGER) || (a.card.id < b.card.id ? -1 : 1);
	const sorted = [...ranked.values()].sort(order);
	const names = new AnswerFiles();
	const picked: Array<{ item: CardItem; card: CardRecord }> = [];
	for (const entry of sorted) {
		if (picked.length >= count) break;
		const place = placeOf(scope, entry.card);
		if (!place) continue;
		const why: string[] = [];
		const found = words ? wordsFound(words, entry.card.text) : [];
		if (found.length) why.push(`says ${found.join(", ")}`);
		if (entry.similarity !== undefined) why.push(`meaning ${entry.similarity.toFixed(2)}`);
		if (!why.length && q.signposts?.length) {
			const post = entry.card.posts.find((p) => q.signposts?.includes(`${p.kind}:${p.key}`) || q.signposts?.includes(p.key));
			why.push(post ? `filed under ${post.kind}: ${post.label}` : "filed under the signpost");
		}
		if (!why.length) why.push(words ? "matched the words" : "listed");
		picked.push({ item: cardItem(entry.card, String(picked.length + 1), names.ref(place.address), place.address, why.join("; ")), card: entry.card });
	}

	// The links among the cards picked: one read of the links over their stretches.
	const links: CardLinkItem[] = [];
	if (picked.length > 1) {
		const linkRead = await store.search(scope, {
			kinds: ["link"],
			within: picked.map(({ card }) => ({ file: card.file, t0: card.t0_ms, t1: Math.max(card.t1_ms, card.t0_ms + 1) })),
			limit: 2000,
		});
		reads.push(linkRead);
		const seen = new Set<string>();
		for (const { record } of linkRead.items) {
			if (record.kind !== "link") continue;
			const own = picked.filter((p) => p.card.file === record.file);
			for (const a of own.filter((p) => endIs(record.a, p.card))) {
				for (const b of own.filter((p) => p !== a && endIs(record.b, p.card))) {
					const key = `${a.item.ref}>${b.item.ref}:${record.link_kind}`;
					if (seen.has(key)) continue;
					seen.add(key);
					links.push({
						from: a.item.ref,
						to: b.item.ref,
						kind: record.link_kind,
						label: LINKS[record.link_kind]?.label ?? record.link_kind,
						why: cut(record.why, 160),
						...(record.strength !== undefined ? { strength: record.strength } : {}),
					});
				}
			}
		}
	}

	const notes = reads.reduce<ReadNotes>((all, r) => joinNotes(all, r), scopeNotes(scope));
	const more = sorted.length > picked.length || reads.some((r) => r.more);
	const answer: CardsAnswer = {
		...notes,
		...(more ? { more: true } : {}),
		files: names.list,
		cards: picked.map((p) => p.item),
		links,
		text: "",
	};
	if (q.as === "clips") answer.clips = clipsOf(picked, links);
	answer.text = cardsText(answer);
	return answer;
}

/** Candidate clips: cards joined by a typed or sequence link, in time order; a card alone is a clip of one. */
function clipsOf(picked: ReadonlyArray<{ item: CardItem; card: CardRecord }>, links: readonly CardLinkItem[]): ClipItem[] {
	const parent = new Map(picked.map((p) => [p.item.ref, p.item.ref]));
	const root = (ref: string): string => {
		let r = ref;
		while (parent.get(r) !== r) r = parent.get(r) ?? r;
		return r;
	};
	const reasons = new Map<string, string>();
	for (const l of links) {
		if (LINKS[l.kind]?.origin === "loose") continue;
		const a = root(l.from);
		const b = root(l.to);
		if (a !== b) parent.set(b, a);
		reasons.set(root(l.from), reasons.get(root(l.from)) ?? `${l.label}: ${l.why}`);
	}
	const groups = new Map<string, Array<{ item: CardItem; card: CardRecord }>>();
	for (const p of picked) {
		const r = root(p.item.ref);
		groups.set(r, [...(groups.get(r) ?? []), p]);
	}
	const clips: ClipItem[] = [];
	for (const [r, members] of groups) {
		const inTime = [...members].sort((a, b) => a.card.in_ms - b.card.in_ms);
		const at: Array<[number, number]> = [];
		for (const m of inTime) {
			const last = at[at.length - 1];
			if (last && m.item.at[0] - last[1] <= 1.5) last[1] = Math.max(last[1], m.item.at[1]);
			else at.push([m.item.at[0], m.item.at[1]]);
		}
		const seconds = Math.round(at.reduce((s, [a, b]) => s + Math.max(0, b - a), 0) * 10) / 10;
		const best = members.reduce((x, y) => (Number(y.item.ref) < Number(x.item.ref) ? y : x));
		clips.push({
			ref: "",
			file: inTime[0].item.file,
			cards: inTime.map((m) => m.item.ref),
			at,
			seconds,
			why: reasons.get(r) ?? best.item.why,
		});
	}
	clips.sort((a, b) => Math.min(...a.cards.map(Number)) - Math.min(...b.cards.map(Number)));
	return clips.map((c, i) => ({ ...c, ref: letter(i) }));
}

/** A, B, … Z, AA, AB, … */
function letter(i: number): string {
	let n = i;
	let out = "";
	do {
		out = String.fromCharCode(65 + (n % 26)) + out;
		n = Math.floor(n / 26) - 1;
	} while (n >= 0);
	return out;
}

function notesText(notes: ReadNotes): string[] {
	const out: string[] = [];
	if (notes.notSearched?.length) out.push(`Not searched: ${notes.notSearched.join(", ")}. The answer may miss what is there.`);
	if (notes.truncated || notes.gaps?.some((g) => g.how === "cut")) out.push("Only part of your files was searched.");
	if (notes.dropped) out.push(`${notes.dropped} of the files asked for could not be read.`);
	if (notes.more) out.push("More matched than are shown.");
	return out;
}

function filesText(files: readonly AnswerFile[]): string {
	return `Files: ${files.map((f) => `${f.ref} ${f.name ? JSON.stringify(f.name) : `${f.provider} ${f.fileId}`}`).join("; ")}`;
}

/** One card as a model reads it. */
export function cardLine(c: CardItem): string {
	const posts = c.posts.length ? ` [${c.posts.join("; ")}]` : "";
	return `${c.ref}. ${c.file} ${c.short} ${clock(c.at[0])}–${clock(c.at[1])} ${c.who ? `${c.who}: ` : ""}"${c.text}"${posts} (${c.why})`;
}

/** The read's notes without its items. */
function notesOf(read: ReadNotes & { items?: unknown }): ReadNotes {
	const out: ReadNotes & { items?: unknown } = { ...read };
	delete out.items;
	return out;
}

/** The answer as a model reads it: numbered cards, their links, the clips, what was not searched. */
export function cardsText(answer: Pick<CardsAnswer, "files" | "cards" | "links" | "clips"> & ReadNotes): string {
	const lines: string[] = [];
	if (!answer.cards.length) lines.push("No cards found.");
	else {
		lines.push(filesText(answer.files));
		for (const c of answer.cards) lines.push(cardLine(c));
		if (answer.links.length) {
			lines.push("Links:");
			for (const l of answer.links) lines.push(`${l.from} → ${l.to} ${l.label}: ${l.why}`);
		}
		if (answer.clips?.length) {
			lines.push("Clips:");
			for (const c of answer.clips) lines.push(`${c.ref}. cards ${c.cards.join(", ")}, ${c.seconds} s: ${c.why}`);
		}
	}
	lines.push(...notesText(answer));
	return lines.join("\n");
}

// ─── evidence ───────────────────────────────────────────────────────────────

const KIND_TITLE: Record<RecordKind, string> = {
	file: "File",
	chapter: "Chapters",
	segment: "Said",
	frame: "Seen",
	person: "People",
	card: "Cards",
	signpost: "Signposts",
	link: "Links",
	idea: "Clip ideas",
};
const KIND_ORDER: readonly RecordKind[] = ["chapter", "segment", "frame", "card", "person", "signpost", "idea", "link", "file"];

/** What a record says in one line. */
export function recordLine(r: SourceRecord): string {
	switch (r.kind) {
		case "segment":
			return cut(`${r.voice !== undefined ? `${voiceLabel(r.voice)}: ` : ""}${r.text}`);
		case "frame": {
			const parts = [r.seen[0]?.caption ?? ""];
			if (r.screen) parts.push(`on screen: ${r.screen}`);
			if (r.labels.length) parts.push(r.labels.slice(0, 6).join(", "));
			return cut(parts.filter(Boolean).join(" | "));
		}
		case "card":
			return cut(`${r.short_id} ${r.card_kind}: ${r.content || r.label || ""}`);
		case "person":
			return cut(`${r.label}${r.seconds ? ` (${Math.round(r.seconds)} s)` : ""}`);
		case "signpost":
			return cut(`${r.post_kind}: ${r.label}`);
		case "idea":
			return cut(`${r.title}: ${r.reason}`);
		case "link":
			return cut(`${LINKS[r.link_kind]?.label ?? r.link_kind}: ${r.why}`);
		default:
			return cut(r.text);
	}
}

/** Records by kind and model, in time order; a run of one text is one item spanning it. */
export function evidenceGroups(records: readonly SourceRecord[], address: ScopeAddress, shown = EVIDENCE_SHOWN): EvidenceGroup[] {
	const groups = new Map<string, { kind: RecordKind; model?: string; records: SourceRecord[] }>();
	for (const r of records) {
		const key = `${r.kind}\u0000${r.model ?? ""}`;
		let g = groups.get(key);
		if (!g) {
			g = { kind: r.kind, ...(r.model ? { model: r.model } : {}), records: [] };
			groups.set(key, g);
		}
		g.records.push(r);
	}
	const out: EvidenceGroup[] = [];
	for (const g of groups.values()) {
		const items: EvidenceItem[] = [];
		for (const r of [...g.records].sort((a, b) => a.t0_ms - b.t0_ms || (a.id < b.id ? -1 : 1))) {
			const text = recordLine(r);
			// On the address's clock; a record that began before the address starts shows from 0.
			const at: [number, number] = [Math.max(0, secOn(r.t0_ms, address)), Math.max(0, secOn(r.t1_ms, address))];
			const last = items[items.length - 1];
			if (last && last.text === text) last.at[1] = Math.max(last.at[1], at[1]);
			else items.push({ id: localId(r.id), at, text });
		}
		out.push({ kind: g.kind, ...(g.model ? { model: g.model } : {}), count: g.records.length, items: items.slice(0, shown) });
	}
	return out.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || ((a.model ?? "") < (b.model ?? "") ? -1 : 1));
}

function groupsText(groups: readonly EvidenceGroup[]): string[] {
	const lines: string[] = [];
	for (const g of groups) {
		lines.push(`${KIND_TITLE[g.kind]}${g.model ? ` (${g.model})` : ""}${g.count > g.items.length ? `, ${g.items.length} of ${g.count}` : ""}:`);
		for (const item of g.items) lines.push(`- ${clock(item.at[0])} ${item.text}`);
	}
	return lines;
}

/** A file as a client names it (the address it reached), or a file key for server code. */
export interface FileRef {
	provider?: string;
	fileId?: string;
	/** A file key: server code only. */
	file?: string;
}

/** The file and address a client's reference names in the scope, or null. Never a file outside it. */
export function resolveFile(scope: StoreScope, ref: FileRef): { file: ScopeFile; address: ScopeAddress } | null {
	if (ref.provider && ref.fileId) {
		for (const file of scope.files.values()) {
			const address = file.addresses.find((a) => a.provider === ref.provider && a.fileId === ref.fileId);
			if (address) return { file, address };
		}
		return null;
	}
	const file = ref.file ? scope.files.get(ref.file) : undefined;
	return file ? { file, address: file.addresses[0] } : null;
}

/** Every record in a stretch of a file (seconds on the address's clock), by kind and model. */
export async function evidenceIn(
	store: SourceStore,
	scope: StoreScope,
	ref: FileRef,
	fromSec: number,
	toSec: number,
	opts: { kinds?: readonly RecordKind[]; shown?: number } = {},
): Promise<EvidenceAnswer> {
	const at = resolveFile(scope, ref);
	const span: [number, number] = [Math.max(0, fromSec), Math.max(fromSec, toSec)];
	if (!at) {
		const notes = scopeNotes(scope, { dropped: 1 });
		return { ...notes, file: null, at: span, groups: [], text: ["That file is not one you can open.", ...notesText(notes)].join("\n") };
	}
	const t0 = Math.round(span[0] * 1000) + at.address.offsetMs;
	const t1 = Math.max(t0 + 1, Math.round(span[1] * 1000) + at.address.offsetMs);
	const kinds = opts.kinds ?? KIND_ORDER.filter((k) => k !== "file");
	const read = await store.fileRecords(at.file.key, { scope, kinds, t0, t1 });
	const names = new AnswerFiles();
	names.ref(at.address);
	const file = names.list[0];
	const groups = evidenceGroups(read.items, at.address, opts.shown);
	const lines = [`${filesText(names.list)}, ${clock(span[0])}–${clock(span[1])}`];
	lines.push(...(groups.length ? groupsText(groups) : ["Nothing is stored for this stretch."]), ...notesText(read));
	return { ...notesOf(read), file, at: span, groups, text: lines.join("\n") };
}

// ─── openCard ───────────────────────────────────────────────────────────────

/** A card as a client names it: the file it reached and the card's id after the file key. */
export interface CardRef extends FileRef {
	id: string;
}

/** [t0, t1] from a record id's times, when it has them. */
function idTimes(id: string): [number, number] | null {
	const m = /^[^:]+:[a-z]+:(\d+)(?:-(\d+))?(?:~\d+)?(?::|$)/.exec(id);
	if (!m) return null;
	const t0 = Number(m[1]);
	return [t0, m[2] === undefined ? t0 : Number(m[2])];
}

export async function openCard(store: SourceStore, scope: StoreScope, ref: CardRef): Promise<OpenCardAnswer> {
	const at = resolveFile(scope, ref);
	const empty = (notes: ReadNotes, why: string): OpenCardAnswer => ({ ...notes, files: [], card: null, links: [], evidence: [], text: [why, ...notesText(notes)].join("\n") });
	if (!at) return empty(scopeNotes(scope, { dropped: 1 }), "That card is not in a file you can open.");
	const id = `${at.file.key}:${localId(String(ref.id ?? "").trim())}`;
	const times = idTimes(id);
	if (!times) return empty(scopeNotes(scope), "That is not a card id.");
	const read = await store.fileRecords(at.file.key, { scope, t0: times[0], t1: Math.max(times[1], times[0] + 1) });
	const { items: records, ...notes } = read;
	const card = records.find((r): r is CardRecord => r.id === id && r.kind === "card");
	if (!card) return empty(notes, read.complete ? "No such card." : "The card could not be read.");
	const place = placeOf(scope, card);
	if (!place) return empty(notes, "No such card.");
	const names = new AnswerFiles();
	const item = cardItem(card, "1", names.ref(place.address), place.address, "opened");
	const links: OpenCardAnswer["links"] = [];
	for (const r of records) {
		if (r.kind !== "link") continue;
		const link = r as LinkRecord;
		const fromA = endIs(link.a, card);
		const fromB = endIs(link.b, card);
		if (!fromA && !fromB) continue;
		const other = fromA ? link.b : link.a;
		const text = fromA ? link.b_text || link.b_title : link.a_text || link.a_title;
		links.push({
			kind: link.link_kind,
			label: LINKS[link.link_kind]?.label ?? link.link_kind,
			why: cut(link.why, 160),
			...(link.strength !== undefined ? { strength: link.strength } : {}),
			other: { at: [secOn(other[0], place.address), secOn(other[1], place.address)], ...(text ? { text: cut(text, 160) } : {}) },
		});
	}
	const evidence = evidenceGroups(
		records.filter((r) => r.id !== card.id && r.kind !== "link" && r.kind !== "file"),
		place.address,
	);
	const lines = [filesText(names.list), cardLine(item)];
	if (links.length) {
		lines.push("Links:");
		for (const l of links) lines.push(`- ${l.label} ${clock(l.other.at[0])}–${clock(l.other.at[1])}${l.other.text ? ` "${l.other.text}"` : ""}: ${l.why}`);
	}
	lines.push(...groupsText(evidence), ...notesText(notes));
	return { ...notes, files: names.list, card: item, links, evidence, text: lines.join("\n") };
}

// ─── makeSequence ───────────────────────────────────────────────────────────

export interface SequenceRecipe {
	/** given: in the order picked (default); time: each file's spans in time order, files in the order first picked. */
	order?: "given" | "time";
	/** The longest the cut may run, seconds; spans past it are left out and named. */
	maxSec?: number;
	/** Spans of one file this close are played as one, seconds (default 1). */
	joinGapSec?: number;
	/** Added before and after each span, seconds (default 0). */
	padSec?: number;
	/** Reframe each span to the output's shape (default true). */
	reframe?: boolean;
	/** Burn captions in (default true). */
	captions?: boolean;
}

export interface CutList {
	/** The clip's own file: the first span's. Spans from other files name theirs. */
	provider?: string;
	fileId?: string;
	/** The body span (the longest of the clip's own file), as ClipSpan's startSec/endSec. */
	startSec: number;
	endSec: number;
	spans: ClipSpan[];
	totalSec: number;
	reframe: boolean;
	captions: boolean;
	/** The refs used, in play order. */
	used: string[];
	/** Picks left out, and why. */
	left: Array<{ ref: string; why: string }>;
	text: string;
}

interface Piece {
	ref: string;
	file: AnswerFile;
	at: [number, number];
}

/**
 * The picked cards ("3") and clips ("B") of an answer as one cut list:
 * clean in and out times, joined where close, at most MAX_CLIP_SPANS
 * stretches, in the clip-spans shape with each other file named. Code only.
 */
export function makeSequence(answer: Pick<CardsAnswer, "files" | "cards" | "clips">, picks: readonly string[], recipe: SequenceRecipe = {}): CutList {
	const files = new Map(answer.files.map((f) => [f.ref, f]));
	const cards = new Map(answer.cards.map((c) => [c.ref, c]));
	const clips = new Map((answer.clips ?? []).map((c) => [c.ref, c]));
	const left: CutList["left"] = [];
	const pieces: Piece[] = [];
	for (const raw of picks) {
		const ref = String(raw).trim().replace(/^#/, "").toUpperCase();
		const clip = clips.get(ref);
		const card = cards.get(ref);
		const file = files.get(clip?.file ?? card?.file ?? "");
		if (!file || (!clip && !card)) {
			left.push({ ref: String(raw), why: "not in the answer" });
			continue;
		}
		if (clip) for (const at of clip.at) pieces.push({ ref, file, at: [at[0], at[1]] });
		else if (card) pieces.push({ ref, file, at: [card.at[0], card.at[1]] });
	}
	if (recipe.order === "time") {
		const firstSeen = new Map<string, number>();
		pieces.forEach((p, i) => {
			if (!firstSeen.has(p.file.ref)) firstSeen.set(p.file.ref, i);
		});
		pieces.sort((a, b) => (firstSeen.get(a.file.ref) ?? 0) - (firstSeen.get(b.file.ref) ?? 0) || a.at[0] - b.at[0]);
	}
	const pad = Math.max(0, recipe.padSec ?? 0);
	const gap = Math.max(0, recipe.joinGapSec ?? 1);
	const joined: Array<Piece & { refs: string[] }> = [];
	for (const p of pieces) {
		const at: [number, number] = [Math.max(0, p.at[0] - pad), p.at[1] + pad];
		const last = joined[joined.length - 1];
		if (last && last.file.ref === p.file.ref && at[0] - last.at[1] <= gap && at[1] >= last.at[0]) {
			last.at[1] = Math.max(last.at[1], at[1]);
			if (!last.refs.includes(p.ref)) last.refs.push(p.ref);
		} else joined.push({ ...p, at, refs: [p.ref] });
	}
	const kept: typeof joined = [];
	let total = 0;
	for (const j of joined) {
		const length = j.at[1] - j.at[0];
		if (length < 0.5) {
			for (const ref of j.refs) left.push({ ref, why: "shorter than half a second" });
			continue;
		}
		if (kept.length >= MAX_CLIP_SPANS) {
			for (const ref of j.refs) left.push({ ref, why: `a clip holds at most ${MAX_CLIP_SPANS} stretches` });
			continue;
		}
		if (recipe.maxSec !== undefined && kept.length && total + length > recipe.maxSec) {
			for (const ref of j.refs) left.push({ ref, why: `past ${recipe.maxSec} s` });
			continue;
		}
		kept.push(j);
		total += length;
	}
	const own = kept[0]?.file;
	const r3 = (n: number) => Math.round(n * 1000) / 1000;
	const spans: ClipSpan[] = kept.map((j) => ({
		startSec: r3(j.at[0]),
		endSec: r3(j.at[1]),
		...(own && j.file.ref !== own.ref ? { provider: j.file.provider, providerFileId: j.file.fileId } : {}),
	}));
	const body = spans.filter((s) => !s.provider).reduce<ClipSpan | null>((best, s) => (!best || s.endSec - s.startSec > best.endSec - best.startSec ? s : best), null);
	const used = [...new Set(kept.flatMap((j) => j.refs))];
	const reframe = recipe.reframe !== false;
	const captions = recipe.captions !== false;
	const lines = spans.length
		? [
				`Cut of ${spans.length} stretch${spans.length === 1 ? "" : "es"}, ${Math.round(total * 10) / 10} s, from ${used.join(", ")}:`,
				...kept.map((j, i) => `${i + 1}. ${j.file.ref} ${clock(j.at[0])}–${clock(j.at[1])}`),
			]
		: ["Nothing to cut."];
	for (const l of left) lines.push(`Left out ${l.ref}: ${l.why}.`);
	return {
		...(own ? { provider: own.provider, fileId: own.fileId } : {}),
		startSec: body?.startSec ?? 0,
		endSec: body?.endSec ?? 0,
		spans,
		totalSec: Math.round(total * 1000) / 1000,
		reframe,
		captions,
		used,
		left,
		text: lines.join("\n"),
	};
}
