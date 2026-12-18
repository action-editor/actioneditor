/**
 * cards/signpost-index.ts: the cards of many files, filed under their
 * signposts and their words, so what relates to a stretch of one file and
 * what a set of files gathers around are answered across files with no
 * server (plan Track E: "Linking across open files runs locally over an
 * inverted index from signpost key to cards").
 *
 * The index only finds the cards worth asking about: one that shares a
 * signpost that ties cards together, or two or more words that are not said
 * everywhere. The reasons are the kernel's: `relate()` (lib/linking/relate.ts)
 * gives every link between the stretch and each of those cards, one per
 * reason, with word rarity taken from the index itself.
 *
 * Answers come in the shapes the server gives, so one UI shows either:
 * `related` is relatedByCards' list (lib/cards/store.ts) with one entry per
 * other card and kind as mergeRelated keeps them (lib/clip/links/store.ts);
 * `hubs` is scopeSignposts' list; `relatedAnswer` and `hubsAnswer` are the
 * bodies of GET /api/clip-links/related and /api/clip-links/hubs.
 *
 * Pure: no I/O, no server imports. services/local-card-index.ts keeps one
 * for the files on this computer.
 */

import { fileKey, type LinkKind, type LinkNote, noteId, noteKey, type RelatedNote } from "@/lib/clip/links/types";
import { HUB_SIGNPOST_KINDS, isUnnamedVoice, SIGNPOSTS } from "@/lib/linking/registry";
import { type RelatableCard, type Relation, relate } from "@/lib/linking/relate";
import { contentWords } from "@/lib/linking/text";
import type { Card, Signpost, SignpostKind } from "./types";

/** A file the index holds, as answers name it. */
export interface IndexFile {
	provider: string;
	fileId: string;
	name?: string;
}

/** A card as the index holds it: with its file, and the id answers give the stretch. */
export interface IndexedCard extends Card {
	provider: string;
	fileId: string;
	/** noteId of the stretch: the id the server gives it in a related list. */
	id: string;
}

/** One of a hub's cards, as GET /api/clip-links/hubs lists it. */
export interface HubNote {
	id: string;
	provider: string;
	fileId: string;
	t0: number;
	t1: number;
	title?: string;
	text?: string;
	fileName?: string;
}

/** A signpost with its cards across the files: lib/cards/store.ts ScopeSignpost. */
export interface ScopeHub extends Signpost {
	cards: number;
	files: number;
	/** A few of its cards, spread over its files. */
	notes: HubNote[];
}

/** The body of GET /api/clip-links/related (lib/clip/links/store.ts RelatedResult). */
export interface RelatedAnswer {
	related: RelatedNote[];
	/** Files in the scope, and how many of them have cards. */
	files: number;
	analysed: number;
	/** Always false here: every file in the scope is compared. */
	truncated: boolean;
	hubs?: Array<{ topic: string; count: number; files: number }>;
}

/** The body of GET /api/clip-links/hubs, each hub with its kind as scopeHubs gives it. */
export interface HubsAnswer {
	hubs: Array<{ topic: string; kind: SignpostKind; count: number; files: number; notes: HubNote[] }>;
	files: number;
	analysed: number;
	truncated: boolean;
}

export interface RelatedOptions {
	/** Most entries returned (an entry is one other card and one kind). */
	limit?: number;
	/** Most cards from one file, the stretch's own file included. */
	perFile?: number;
	/** Only links of these kinds. */
	kinds?: readonly LinkKind[];
	/** Only cards of the files this says yes to (a pipeline's files); the stretch's own file is always asked. */
	inScope?: (file: IndexFile) => boolean;
}

export interface HubOptions {
	kinds?: readonly SignpostKind[];
	/** Most hubs. */
	max?: number;
	/** Most notes listed per hub. */
	notes?: number;
	inScope?: (file: IndexFile) => boolean;
}

/** relate() asks about at most this many cards per question, the ones sharing the most first. */
export const MAX_CANDIDATES = 300;
/** A word said in more cards than this finds no candidates on its own (it still counts in relate's score). */
const WORD_POSTING_CAP = (speechCards: number) => Math.max(40, Math.ceil(speechCards * 0.2));

interface Filed {
	card: IndexedCard;
	/** Its distinct content words as relate() reads them; speech cards only. */
	words: readonly string[];
}

interface FileEntry {
	file: IndexFile;
	stamp: string;
	cards: Filed[];
}

const postId = (s: { kind: string; key: string }) => `${s.kind}\u0000${s.key}`;

/** The distinct content words relate() compares a card on (its summary, then its words). */
export function cardWords(card: Pick<Card, "summary" | "text">): string[] {
	return [...new Set(contentWords([card.summary, card.text].filter(Boolean).join(". ")))];
}

function distinctPosts(posts: readonly Signpost[]): Signpost[] {
	const seen = new Set<string>();
	const out: Signpost[] = [];
	for (const s of posts) {
		const id = postId(s);
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(s);
	}
	return out;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Several reasons of one kind as one strength: each is a separate chance the two are related. */
function together(links: readonly Relation[]): number {
	return r3(1 - links.reduce((left, l) => left * (1 - l.strength), 1));
}

/** mergeRelated's order (lib/clip/links/store.ts): a kind that says more than "similar" leads at equal strength. */
const rankOf = (r: RelatedNote) => r.strength + (r.kind === "topic" || r.kind === "look" ? 0 : 0.05) + (r.pinned ? 1 : 0);

export class SignpostIndex {
	private readonly entries = new Map<string, FileEntry>();
	/** Signpost id → every card of any kind filed under it. */
	private readonly byPost = new Map<string, Set<Filed>>();
	/** Content word → the speech cards that say it. */
	private readonly byWord = new Map<string, Set<Filed>>();
	private speech = 0;
	private cardTotal = 0;

	/** Put a file's cards in, in place of what it held before. */
	setFile(file: IndexFile, stamp: string, cards: readonly Card[]): void {
		this.removeFile(file.provider, file.fileId);
		const filed: Filed[] = [];
		for (const card of cards) {
			if (!(card.t1 > card.t0)) continue;
			const signposts = distinctPosts(Array.isArray(card.signposts) ? card.signposts : []);
			const held: IndexedCard = {
				...card,
				signposts,
				provider: file.provider,
				fileId: file.fileId,
				id: noteId({ provider: file.provider, fileId: file.fileId, t0: card.t0, t1: card.t1 }),
			};
			const entry: Filed = { card: held, words: card.kind === "speech" ? cardWords(card) : [] };
			filed.push(entry);
			for (const s of signposts) add(this.byPost, postId(s), entry);
			if (card.kind === "speech") {
				this.speech += 1;
				for (const w of entry.words) add(this.byWord, w, entry);
			}
		}
		this.cardTotal += filed.length;
		this.entries.set(fileKey(file.provider, file.fileId), { file: { ...file }, stamp, cards: filed });
	}

	/** Take a file's cards out. False when it held none. */
	removeFile(provider: string, fileId: string): boolean {
		const key = fileKey(provider, fileId);
		const entry = this.entries.get(key);
		if (!entry) return false;
		for (const filed of entry.cards) {
			for (const s of filed.card.signposts) drop(this.byPost, postId(s), filed);
			if (filed.card.kind === "speech") {
				this.speech -= 1;
				for (const w of filed.words) drop(this.byWord, w, filed);
			}
		}
		this.cardTotal -= entry.cards.length;
		this.entries.delete(key);
		return true;
	}

	/** What the file's cards were built from, as the holder stamped it; undefined when the file is not in. */
	stampOf(provider: string, fileId: string): string | undefined {
		return this.entries.get(fileKey(provider, fileId))?.stamp;
	}

	/** The files held, with their names. */
	files(): IndexFile[] {
		return [...this.entries.values()].map((e) => ({ ...e.file }));
	}

	/** Files with at least one card. */
	get fileCount(): number {
		return this.filesWithCards();
	}

	/** Files with at least one card, of those `inScope` says yes to. */
	filesWithCards(inScope?: (file: IndexFile) => boolean): number {
		let n = 0;
		for (const e of this.entries.values()) if (e.cards.length > 0 && (!inScope || inScope(e.file))) n += 1;
		return n;
	}

	get cardCount(): number {
		return this.cardTotal;
	}

	/** How rare a content word is among the speech cards held: rarityOf's number (lib/linking/relate.ts) over all of them. */
	rarity(word: string): number {
		return Math.log(1 + this.speech / (this.byWord.get(word)?.size || 1));
	}

	/** Every card filed under the signpost, in file and time order. */
	cardsUnder(kind: SignpostKind, key: string): IndexedCard[] {
		return [...(this.byPost.get(postId({ kind, key })) ?? [])].map((f) => f.card).sort(byFileAndTime);
	}

	/**
	 * What relates to a stretch of a held file: speech cards of every file
	 * (its own too, outside the stretch), each with its reasons from relate().
	 * The stretch is read as one card: the words of its speech cards and the
	 * signposts of every card under it. One entry per other card and kind,
	 * strongest first.
	 */
	related(note: LinkNote, opts: RelatedOptions = {}): RelatedNote[] {
		const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 12)));
		const perFile = Math.max(1, Math.floor(opts.perFile ?? 3));
		const own = this.entries.get(fileKey(note.provider, note.fileId));
		if (!own) return [];
		const under = own.cards.filter((f) => f.card.t0 < note.t1 && f.card.t1 > note.t0);
		if (under.length === 0) return [];
		const said = under.filter((f) => f.card.kind === "speech").map((f) => f.card);
		const self: RelatableCard = {
			provider: note.provider,
			fileId: note.fileId,
			t0: note.t0,
			t1: note.t1,
			text: said.map((c) => c.text ?? "").filter((s) => s.trim()).join(" ") || undefined,
			summary: said.map((c) => c.summary ?? "").filter((s) => s.trim()).join(" ") || undefined,
			signposts: distinctPosts(under.flatMap((f) => f.card.signposts)),
		};
		const ownKey = fileKey(note.provider, note.fileId);
		const fileOk = new Map<string, boolean>();
		const asked = (f: Filed) => {
			const key = fileKey(f.card.provider, f.card.fileId);
			if (key === ownKey) return !(f.card.t0 < note.t1 && f.card.t1 > note.t0);
			if (!opts.inScope) return true;
			let ok = fileOk.get(key);
			if (ok === undefined) {
				const entry = this.entries.get(key);
				ok = !!entry && opts.inScope(entry.file);
				fileOk.set(key, ok);
			}
			return ok;
		};

		// Who to ask: a card under a signpost that ties cards together, or one saying two of the same less common words.
		const tally = new Map<Filed, { posts: number; words: number; weight: number }>();
		const hit = (f: Filed) => {
			let t = tally.get(f);
			if (!t) {
				t = { posts: 0, words: 0, weight: 0 };
				tally.set(f, t);
			}
			return t;
		};
		for (const post of self.signposts ?? []) {
			if (!SIGNPOSTS[post.kind]?.relates || isUnnamedVoice(post)) continue;
			for (const f of this.byPost.get(postId(post)) ?? []) if (f.card.kind === "speech" && asked(f)) hit(f).posts += 1;
		}
		const cap = WORD_POSTING_CAP(this.speech);
		for (const w of cardWords(self)) {
			const cards = this.byWord.get(w);
			if (!cards || cards.size > cap) continue;
			const weight = this.rarity(w);
			for (const f of cards) {
				if (!asked(f)) continue;
				const t = hit(f);
				t.words += 1;
				t.weight += weight;
			}
		}
		const candidates = [...tally.entries()]
			.filter(([, t]) => t.posts > 0 || t.words >= 2)
			.sort(([a, x], [b, y]) => y.posts - x.posts || y.weight - x.weight || byFileAndTime(a.card, b.card))
			.slice(0, MAX_CANDIDATES)
			.map(([f]) => f.card);

		const rarity = (w: string) => this.rarity(w);
		const out: RelatedNote[] = [];
		for (const card of candidates) {
			const links = relate(self, card, { rarity });
			const byKind = new Map<LinkKind, Relation[]>();
			for (const l of links) {
				if (opts.kinds && !opts.kinds.includes(l.kind)) continue;
				const list = byKind.get(l.kind);
				if (list) list.push(l);
				else byKind.set(l.kind, [l]);
			}
			for (const [kind, of] of byKind) {
				out.push({
					note: {
						id: card.id,
						provider: card.provider,
						fileId: card.fileId,
						t0: card.t0,
						t1: card.t1,
						title: card.summary,
						text: (card.text ?? "").slice(0, 240),
						fileName: this.entries.get(fileKey(card.provider, card.fileId))?.file.name,
					},
					kind,
					strength: together(of),
					why: of
						.slice(0, 3)
						.map((l) => l.sentence)
						.join(" "),
					outgoing: true,
					sameFile: of[0].sameFile,
				});
			}
		}

		out.sort((x, y) => rankOf(y) - rankOf(x) || noteKey(x.note).localeCompare(noteKey(y.note)) || x.kind.localeCompare(y.kind));
		// A busy file does not crowd out the rest: so many cards a file, its entries kept together.
		const cardsOfFile = new Map<string, Set<string>>();
		const kept: RelatedNote[] = [];
		for (const r of out) {
			const key = fileKey(r.note.provider, r.note.fileId);
			const cards = cardsOfFile.get(key) ?? new Set<string>();
			if (!cards.has(noteKey(r.note)) && cards.size >= perFile) continue;
			cards.add(noteKey(r.note));
			cardsOfFile.set(key, cards);
			kept.push(r);
			if (kept.length >= limit) break;
		}
		return kept;
	}

	/**
	 * The signposts the files are filed under, the ones that span the most
	 * files first: scopeSignposts' rule (two cards or more, never a voice
	 * nobody named), over every card held. The label is the one most of its
	 * cards gave it; the notes are spread over its files, what is said first.
	 */
	hubs(opts: HubOptions = {}): ScopeHub[] {
		const kinds = new Set<string>(opts.kinds ?? HUB_SIGNPOST_KINDS);
		const perHub = Math.max(0, Math.floor(opts.notes ?? 8));
		const fileOk = new Map<string, boolean>();
		const inScope = (card: IndexedCard) => {
			if (!opts.inScope) return true;
			const key = fileKey(card.provider, card.fileId);
			let ok = fileOk.get(key);
			if (ok === undefined) {
				const entry = this.entries.get(key);
				ok = !!entry && opts.inScope(entry.file);
				fileOk.set(key, ok);
			}
			return ok;
		};
		const groups: Array<{ post: Signpost; cards: IndexedCard[]; files: number }> = [];
		for (const [id, filed] of this.byPost) {
			if (filed.size < 2) continue;
			const kind = id.slice(0, id.indexOf("\u0000"));
			if (!kinds.has(kind)) continue;
			const cards = [...filed].map((f) => f.card).filter(inScope);
			if (cards.length < 2) continue;
			const key = id.slice(kind.length + 1);
			if (isUnnamedVoice({ kind, key })) continue;
			const labels = new Map<string, number>();
			for (const card of cards) {
				const label = card.signposts.find((s) => s.kind === kind && s.key === key)?.label ?? key;
				labels.set(label, (labels.get(label) ?? 0) + 1);
			}
			const label = [...labels.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
			groups.push({ post: { kind: kind as SignpostKind, key, label }, cards, files: new Set(cards.map((c) => fileKey(c.provider, c.fileId))).size });
		}
		groups.sort((a, b) => b.files - a.files || b.cards.length - a.cards.length || a.post.label.localeCompare(b.post.label) || a.post.kind.localeCompare(b.post.kind));
		return groups.slice(0, opts.max ?? 12).map((g) => ({
			...g.post,
			cards: g.cards.length,
			files: g.files,
			notes: spread(g.cards, perHub).map((c) => ({
				id: c.id,
				provider: c.provider,
				fileId: c.fileId,
				t0: c.t0,
				t1: c.t1,
				title: c.summary,
				text: (c.text ?? c.label ?? "").slice(0, 200),
				fileName: this.entries.get(fileKey(c.provider, c.fileId))?.file.name,
			})),
		}));
	}
}

function add(map: Map<string, Set<Filed>>, key: string, entry: Filed): void {
	const set = map.get(key);
	if (set) set.add(entry);
	else map.set(key, new Set([entry]));
}

function drop(map: Map<string, Set<Filed>>, key: string, entry: Filed): void {
	const set = map.get(key);
	if (!set) return;
	set.delete(entry);
	if (set.size === 0) map.delete(key);
}

function byFileAndTime(a: IndexedCard, b: IndexedCard): number {
	return a.provider.localeCompare(b.provider) || a.fileId.localeCompare(b.fileId) || a.t0 - b.t0 || a.t1 - b.t1 || a.kind.localeCompare(b.kind);
}

/** Up to `n` cards taking turns between their files; within a file, speech cards first, then by time. */
function spread(cards: readonly IndexedCard[], n: number): IndexedCard[] {
	const byFile = new Map<string, IndexedCard[]>();
	for (const card of cards) {
		const key = fileKey(card.provider, card.fileId);
		const list = byFile.get(key);
		if (list) list.push(card);
		else byFile.set(key, [card]);
	}
	const queues = [...byFile.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([, list]) => list.sort((x, y) => Number(y.kind === "speech") - Number(x.kind === "speech") || x.t0 - y.t0 || x.t1 - y.t1));
	const out: IndexedCard[] = [];
	for (let round = 0; out.length < n; round++) {
		let any = false;
		for (const q of queues) {
			if (round < q.length && out.length < n) {
				out.push(q[round]);
				any = true;
			}
		}
		if (!any) break;
	}
	return out;
}

/** The scope's size every answer carries beside how many of its files have cards. */
export interface AnswerScope {
	/** Files in the scope, with or without cards. */
	files: number;
}

/** The body GET /api/clip-links/related gives, answered from the index. */
export function relatedAnswer(index: SignpostIndex, note: LinkNote, scope: AnswerScope, opts: RelatedOptions = {}): RelatedAnswer {
	const analysed = index.filesWithCards(opts.inScope);
	return {
		related: index.related(note, opts),
		files: Math.max(scope.files, analysed),
		analysed,
		truncated: false,
		hubs: index.hubs({ max: 8, notes: 0, inScope: opts.inScope }).map((h) => ({ topic: h.label, count: h.cards, files: h.files })),
	};
}

/** The body GET /api/clip-links/hubs gives, answered from the index. */
export function hubsAnswer(index: SignpostIndex, scope: AnswerScope, opts: HubOptions = {}): HubsAnswer {
	const analysed = index.filesWithCards(opts.inScope);
	return {
		hubs: index.hubs(opts).map((h) => ({ topic: h.label, kind: h.kind, count: h.cards, files: h.files, notes: h.notes })),
		files: Math.max(scope.files, analysed),
		analysed,
		truncated: false,
	};
}
