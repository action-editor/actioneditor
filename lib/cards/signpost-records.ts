/**
 * The records halves of hubs and related moments (plan D5; SOURCE_STORE_READ
 * and SOURCE_STORE_READ_SHADOW `hubs` and `related`).
 * Server only:
 * lib/cards/signpost-read.ts loads this with `await import` once a flag wants
 * it.
 *
 * One answer over both halves. The files whose records are current
 * (lib/source/store/reach-read.ts currentFiles: the gate seals the scope
 * from its own listing, then the store's file records and the marks) answer
 * from their signpost records (hubs) or card records (related); every other
 * file from source_card_signposts (lib/cards/store.ts signpostRows), as
 * today. The records are turned into the rows' shape first (a voice keyed by
 * its file is keyed by the file's address again, aliases applied after), so
 * one grouping (`groupSignposts`, scopeSignposts' own) and one ranking
 * (relatedByCards') serve both halves. A file whose records are of another
 * shape, a card cut past CARD_POSTS_MAX, or a write that began while they
 * were read: that file reads rows in the same request. The gate refusing,
 * the store held or failing: the whole request reads rows. Each is counted.
 *
 * Where the answers differ, by design:
 *   - hubs count every signpost of a current file. The rows' read stops at
 *     12,000 signpost rows per 150 files and at 900 files per provider
 *     (signpostRows), so on records a hub may count more cards and files,
 *     never fewer, and rank higher;
 *   - a hub's label is the one most of a file's cards gave it (the signpost
 *     record) where the rows take the first row's, in card id order;
 *   - which cards a hub shows as notes, and which of the cards tied on shared
 *     signposts fill a related list: rows take card id (uuid) order, records
 *     their record id order (file, kind, time).
 * The rest is the rows' rule, kept: related asks for the first 60 keys (the
 * rows' `in` cap), ranks all card kinds and keeps speech cards, three a file;
 * hubs keep signposts with two cards or more, an unnamed voice never.
 *
 * Shadow (SOURCE_STORE_READ_SHADOW): after the reply, the row reader and the
 * records half are run over the same current files, and the baselines'
 * metrics are logged (keyRecall and counts for hubs, the records answer
 * listed DEPTH deep as the ranked readers' are, so a hub the rows' cap
 * undercounted is found below its rows place, not lost; strengthRecall and
 * recall for related). The rest of a scope is rows on both sides, so it is
 * not read twice.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type LinkNote, noteId, type RelatedNote } from "@/lib/clip/links/types";
import { HUB_SIGNPOST_KINDS, isUnnamedVoice, SIGNPOSTS as SIGNPOST_RULES } from "@/lib/linking/registry";
import { reachableKeyOf } from "@/lib/media/search/types";
import { DEPTH } from "@/lib/source/store/baselines/compare";
import { type Answer, fileOf, hitsAnswer, hubsAnswer, ms } from "@/lib/source/store/baselines/shapes";
import {
	afterReply,
	type CurrentFiles,
	changedSince,
	countNotCurrent,
	currentFiles,
	type ReachDeps,
	reachCount,
	reachDeps,
	RowsInstead,
	shadowReport,
	storeOf,
	whyRows,
	withoutFiles,
} from "@/lib/source/store/reach-read";
import { cardOrder, signpostOrder } from "@/lib/source/store/read-order";
import { voiceKeyAt } from "@/lib/source/store/records/ids";
import { type CardRecord, RECORD_SHAPES, type SignpostRecord, type SourceRecord } from "@/lib/source/store/records/types";
import { RECORDS_PASS, type ReadNotes, type ScopeAddress, type ScopeFile, type SourceStore, type StoreScope } from "@/lib/source/store/store";
import { MAX_ROWS } from "@/lib/source/store/store/query";
import { cardsById, loadFileCards, relatedByCards, type ScopeSignpost, scopeSignposts, signpostRows } from "./store";
import { aliasSignpost, avatarSignpostKey, type Card, type PersonAliases, type Signpost, type SignpostKind } from "./types";

type Db = SupabaseClient;

/** A file as the reader was given it: an address, and its name to show. */
export interface FileRef {
	provider: string;
	fileId: string;
	name?: string;
}

export interface SignpostReadOptions {
	/** The scope's pipeline, so the gate lists the same reach the caller's scopeFiles did. */
	pipelineId?: string;
	/** The store, gate, log and clock (tests and scripts); reach-read's defaults otherwise. */
	deps?: ReachDeps;
}

export interface HubOptions extends SignpostReadOptions {
	kinds?: readonly SignpostKind[];
	max?: number;
	aliases?: PersonAliases | null;
}

/** A signpost row as signpostRows gives it; one made from a signpost record also names the record. */
export interface PostRow {
	card_id: string;
	provider: string;
	fileId: string;
	kind: SignpostKind;
	key: string;
	label: string;
	/** Made from a signpost record: its file, its `${kind}:${key}` as the record keys it, and the card's short id. */
	record?: { file: string; key: string; short: string };
}

/** Card ids of record-made rows start with this, which no row id (a uuid) does. */
const RECORD_CARD = "\u0001";
const recordCardId = (file: string, short: string) => `${RECORD_CARD}${file}\u0000${short}`;
const isRecordCard = (id: string) => id.startsWith(RECORD_CARD);

/** Files whose signposts or cards one listing reads; a listing that says `more` is split in two. */
const FILES_PER_LISTING = 40;
const LISTINGS_AT_ONCE = 4;
/** The rows' related read asks for at most this many keys (lib/cards/store.ts signpostRows). */
const ASKED_KEYS = 60;

const addressOf = (f: FileRef) => ({ provider: f.provider, fileId: f.fileId });
const keyOfRef = (f: { provider: string; fileId: string }) => `${f.provider}\u0000${f.fileId}`;

async function pooled<T>(items: readonly T[], size: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
			while (next < items.length) await task(items[next++]);
		}),
	);
}

/** The store held or failed for this read: the request reads rows. */
function answered(read: ReadNotes): void {
	if (read.notSearched?.includes(RECORDS_PASS)) throw new RowsInstead("store");
}

/** A record of this kind in the shape this code reads; one of another shape sends its file to rows. */
function shaped<K extends "card" | "signpost">(r: SourceRecord, kind: K, odd: Set<string>): r is Extract<SourceRecord, { kind: K }> {
	if (r.kind !== kind) return false;
	if (r.shape === RECORD_SHAPES[kind]) return true;
	odd.add(r.file);
	return false;
}

/** The one address of a current file (reach-read keeps only files with one, at offset 0). */
function onlyAddress(scope: StoreScope, file: string): ScopeAddress | null {
	const f = scope.files.get(file);
	return f && f.addresses.length === 1 ? f.addresses[0] : null;
}

/**
 * Every record a query matches in these files: the files are read
 * FILES_PER_LISTING at a time, a listing past the store's row ceiling is
 * split, and a single file past it reads rows (its key in `odd`). In record
 * id order.
 */
async function listAll(store: SourceStore, scope: StoreScope, files: readonly ScopeFile[], query: Omit<Parameters<SourceStore["search"]>[1], "files" | "limit">, odd: Set<string>): Promise<{ items: SourceRecord[]; reads: number }> {
	const groups: ScopeFile[][] = [];
	for (let i = 0; i < files.length; i += FILES_PER_LISTING) groups.push(files.slice(i, i + FILES_PER_LISTING));
	const items: SourceRecord[] = [];
	let reads = 0;
	const read = async (group: ScopeFile[]): Promise<void> => {
		reads += 1;
		const got = await store.search(scope, { ...query, files: group.map((f) => f.key), limit: MAX_ROWS - 1 });
		answered(got);
		if (got.more) {
			if (group.length === 1) {
				odd.add(group[0].key);
				return;
			}
			const half = Math.ceil(group.length / 2);
			await Promise.all([read(group.slice(0, half)), read(group.slice(half))]);
			return;
		}
		for (const hit of got.items) items.push(hit.record);
	};
	await pooled(groups, LISTINGS_AT_ONCE, read);
	items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { items, reads };
}

// ─── Hubs ────────────────────────────────────────────────────────────────────

/** The current files' signposts of these kinds as signpost rows: one per card a signpost record names. */
export async function hubRecordRows(
	store: SourceStore,
	current: CurrentFiles,
	kinds: readonly SignpostKind[],
): Promise<{ rows: PostRow[]; odd: Set<string>; reads: number }> {
	const odd = new Set<string>();
	const { items, reads } = await listAll(store, current.scope, current.files, { kinds: ["signpost"], sub: kinds }, odd);
	const rows: PostRow[] = [];
	for (const r of items) {
		if (!shaped(r, "signpost", odd) || odd.has(r.file)) continue;
		const a = onlyAddress(current.scope, r.file);
		if (!a) continue;
		const s: SignpostRecord = r;
		const key = s.post_kind === "person" ? voiceKeyAt(s.key, a) : s.key;
		for (const short of s.cards) {
			rows.push({ card_id: recordCardId(s.file, short), provider: a.provider, fileId: a.fileId, kind: s.post_kind, key, label: s.label, record: { file: s.file, key: `${s.post_kind}:${s.key}`, short } });
		}
	}
	return { rows: rows.filter((r) => !r.record || !odd.has(r.record.file)), odd, reads };
}

export interface HubGroup {
	post: Signpost;
	/** The rows counted under it, one per card, in the order read. */
	rows: PostRow[];
	files: Set<string>;
}

/**
 * lib/cards/store.ts scopeSignposts' grouping, over rows from either half:
 * names and voices linked to one avatar are one signpost and a card under
 * two of them counts once; an unnamed voice is no hub; two cards at least;
 * the most files first, then cards, then label.
 */
export function groupSignposts(raw: readonly PostRow[], opts: { max?: number; aliases?: PersonAliases | null } = {}): HubGroup[] {
	const groups = new Map<string, HubGroup>();
	const counted = new Set<string>();
	for (const found of raw) {
		const row = aliasSignpost(found, opts.aliases);
		const id = `${row.card_id}\u0000${row.kind}\u0000${row.key}`;
		if (counted.has(id)) continue;
		counted.add(id);
		if (isUnnamedVoice(row)) continue;
		const at = `${row.kind}\u0000${row.key}`;
		const group = groups.get(at) ?? { post: { kind: row.kind, key: row.key, label: row.label }, rows: [], files: new Set<string>() };
		group.rows.push(row);
		group.files.add(keyOfRef(row));
		groups.set(at, group);
	}
	return [...groups.values()]
		.filter((g) => g.rows.length >= 2)
		.sort((a, b) => b.files.size - a.files.size || b.rows.length - a.rows.length || a.post.label.localeCompare(b.post.label))
		.slice(0, opts.max ?? 12);
}

type HubNote = ScopeSignpost["notes"][number];

/** A card record as a hub's note (scopeSignposts' fields). */
function recordNote(c: CardRecord, a: ScopeAddress, names: ReadonlyMap<string, string | undefined>): HubNote {
	const t0 = c.t0_ms / 1000;
	const t1 = c.t1_ms / 1000;
	return {
		id: noteId({ provider: a.provider, fileId: a.fileId, t0, t1 }),
		provider: a.provider,
		fileId: a.fileId,
		t0,
		t1,
		title: c.summary || undefined,
		text: (c.content ?? c.label ?? "").slice(0, 200),
		fileName: names.get(keyOfRef(a)),
	};
}

/** The first eight cards of each group as notes: row cards by id (cardsById), record cards from their records. */
async function hubNotes(db: Db, store: SourceStore, scope: StoreScope, top: readonly HubGroup[], names: ReadonlyMap<string, string | undefined>): Promise<ScopeSignpost[]> {
	const firsts = top.map((g) => g.rows.slice(0, 8));
	const rowIds = firsts.flat().filter((r) => !r.record).map((r) => r.card_id);
	const [rowCards, recordCards] = await Promise.all([
		rowIds.length ? cardsById(db, rowIds) : Promise.resolve(new Map<string, Card & { id: string; provider: string; fileId: string }>()),
		Promise.all(
			firsts.map(async (rows) => {
				const mine = rows.filter((r): r is PostRow & { record: NonNullable<PostRow["record"]> } => !!r.record);
				const out = new Map<string, HubNote>();
				if (!mine.length) return out;
				const files = [...new Set(mine.map((r) => r.record.file))];
				const read = await store.search(scope, { kinds: ["card"], files, signposts: [...new Set(mine.map((r) => r.record.key))], limit: MAX_ROWS - 1 });
				answered(read);
				// Every card under these keys in these files: a read past the ceiling may not hold the first eight, and a hub's notes are never quietly short.
				if (read.more) throw new RowsInstead("notes past the ceiling");
				for (const hit of read.items) {
					const c = hit.record;
					if (c.kind !== "card" || c.shape !== RECORD_SHAPES.card) continue;
					const a = onlyAddress(scope, c.file);
					if (a) out.set(recordCardId(c.file, c.short_id), recordNote(c, a, names));
				}
				return out;
			}),
		),
	]);
	return top.map((g, i) => ({
		...g.post,
		cards: g.rows.length,
		files: g.files.size,
		notes: firsts[i]
			.map((r): HubNote | undefined => {
				if (r.record) return recordCards[i].get(r.card_id);
				const c = rowCards.get(r.card_id);
				return c
					? { id: noteId(c), provider: c.provider, fileId: c.fileId, t0: c.t0, t1: c.t1, title: c.summary, text: (c.text ?? c.label ?? "").slice(0, 200), fileName: names.get(keyOfRef(c)) }
					: undefined;
			})
			.filter((n): n is HubNote => !!n),
	}));
}

/** The files of `files` the records do not answer: the rows half's. */
const rowsHalf = <T extends FileRef>(files: readonly T[], answeredBy: CurrentFiles | null): T[] =>
	answeredBy ? files.filter((f) => !answeredBy.addresses.has(reachableKeyOf(f.provider, f.fileId))) : [...files];

/** Which of the reader's files are current; null when none is or the gate or the store refused (counted, the caller reads rows). */
async function split(reader: "hubs" | "related", db: Db, userId: string, files: readonly FileRef[], opts: SignpostReadOptions, deps: ReachDeps, shadow: boolean): Promise<CurrentFiles | null> {
	const rowsWhy = (why: string) => reachCount(reader, shadow ? `shadow: rows only (${why})` : `rows: ${why}`, deps);
	try {
		const current = await currentFiles(db, userId, null, { pipelineId: opts.pipelineId, requested: files.map(addressOf) }, deps);
		if (!shadow) {
			reachCount(reader, "files: records", deps, current.files.length);
			reachCount(reader, "files: rows", deps, Math.max(0, new Set(files.map(keyOfRef)).size - current.files.length));
			countNotCurrent(reader, current, deps);
		}
		if (current.files.length) return current;
		rowsWhy("nothing current");
	} catch (e) {
		rowsWhy(whyRows(e));
	}
	return null;
}

/** The current files' signpost rows, less the files sent back to rows (another shape, a listing past the ceiling, a write meanwhile). */
async function hubRecordsKept(db: Db, store: SourceStore, current: CurrentFiles, kinds: readonly SignpostKind[], deps: ReachDeps, shadow: boolean) {
	const recs = await hubRecordRows(store, current, kinds);
	const moved = await changedSince(db, current);
	const back = new Set([...recs.odd, ...moved.files]);
	reachCount("hubs", `${shadow ? "shadow: " : ""}files: rows (shape or changed)`, deps, back.size);
	const kept = withoutFiles(current, back);
	return { kept, rows: recs.rows.filter((r) => r.record && !back.has(r.record.file)) };
}

/** scopeSignposts with the current files' signposts from records and the rest from rows. Falls back to rows whole on a refusal. */
export async function hubsFromRecords(db: Db, userId: string, files: readonly FileRef[], opts: HubOptions = {}): Promise<ScopeSignpost[]> {
	const deps = reachDeps(opts.deps);
	const rowsOnly = () => scopeSignposts(db, files, { kinds: opts.kinds, max: opts.max, aliases: opts.aliases });
	const current = await split("hubs", db, userId, files, opts, deps, false);
	if (!current) return rowsOnly();
	const kinds = opts.kinds ?? HUB_SIGNPOST_KINDS;
	const store = storeOf(deps);
	try {
		const { kept, rows } = await hubRecordsKept(db, store, current, kinds, deps, false);
		const raw = [...(await signpostRows(db, rowsHalf(files, kept), kinds)), ...rows];
		const top = groupSignposts(raw, { max: opts.max, aliases: opts.aliases });
		const out = await hubNotes(db, store, current.scope, top, new Map(files.map((f) => [keyOfRef(f), f.name])));
		reachCount("hubs", "records", deps);
		return out;
	} catch (e) {
		reachCount("hubs", `rows: ${whyRows(e)}`, deps);
		return rowsOnly();
	}
}

/** A hubs answer as the baselines keep it. */
export function hubsAnswerOf(hubs: ReadonlyArray<{ kind: string; key: string; label: string; cards: number; files: number }>): Answer {
	return hubsAnswer(hubs.map((h) => ({ key: `${h.kind}:${h.key}`, label: h.label, cards: h.cards, files: h.files })));
}

/**
 * After the reply: the row reader and the records half over the same current
 * files, scored with the baselines' hubs metrics. The records are listed
 * DEPTH deep: a hub the rows' 12,000-row cap undercounted ranks lower on rows
 * than on records, and is found there. Never throws.
 */
export async function shadowHubs(db: Db, userId: string, files: readonly FileRef[], opts: HubOptions = {}): Promise<void> {
	const deps = reachDeps(opts.deps);
	await afterReply(async () => {
		try {
			const current = await split("hubs", db, userId, files, opts, deps, true);
			if (!current) return;
			const kinds = opts.kinds ?? HUB_SIGNPOST_KINDS;
			const { kept, rows } = await hubRecordsKept(db, storeOf(deps), current, kinds, deps, true);
			if (!kept.files.length) {
				reachCount("hubs", "shadow: rows only (shape or changed)", deps);
				return;
			}
			const same = files.filter((f) => kept.addresses.has(reachableKeyOf(f.provider, f.fileId)));
			const viaRows = await scopeSignposts(db, same, { kinds, max: opts.max, aliases: opts.aliases });
			const viaRecords = groupSignposts(rows, { max: DEPTH, aliases: opts.aliases }).map((g) => ({ ...g.post, cards: g.rows.length, files: g.files.size }));
			shadowReport("hubs", hubsAnswerOf(viaRows), hubsAnswerOf(viaRecords), { current: kept.files.length, files: files.length }, deps);
		} catch (e) {
			reachCount("hubs", `shadow: rows only (${whyRows(e)})`, deps);
		}
	}, deps);
}

// ─── Related ─────────────────────────────────────────────────────────────────

type Note = LinkNote & { fileName?: string };

/**
 * The note's own cards that overlap it, signposts in the rows' order: from
 * its records when its file is current, else from rows (with no database,
 * as over records alone, that is an error).
 */
async function ownCards(db: Db | null, store: SourceStore, current: CurrentFiles, note: Note): Promise<{ cards: Array<Pick<Card, "t0" | "t1" | "signposts">>; file: string | null }> {
	const fromRows = async (why: string) => {
		if (!db) throw new RowsInstead(why);
		return { cards: (await loadFileCards(db, note)).filter((c) => c.t0 < note.t1 && c.t1 > note.t0), file: null };
	};
	const file = current.files.find((f) => f.addresses.some((a) => a.provider === note.provider && a.fileId === note.fileId));
	if (!file) return fromRows("the note's file is not current");
	const a = file.addresses[0];
	// A stretch a little wider than the note: the rows' test (start before its end, end after its start, in seconds) is applied below.
	const read = await store.fileRecords(file.key, { scope: current.scope, kinds: ["card"], t0: Math.max(0, Math.floor(note.t0 * 1000) - 1), t1: Math.ceil(note.t1 * 1000) + 1 });
	answered(read);
	const odd = new Set<string>();
	const cards: Array<Pick<Card, "kind" | "label" | "t0" | "t1" | "signposts">> = [];
	for (const r of read.items) {
		if (!shaped(r, "card", odd)) continue;
		if (r.cut) return fromRows("cut");
		cards.push({
			kind: r.card_kind,
			label: r.label ?? "",
			t0: (r.t0_ms - a.offsetMs) / 1000,
			t1: (r.t1_ms - a.offsetMs) / 1000,
			signposts: r.posts.map((p) => ({ kind: p.kind, key: p.kind === "person" ? voiceKeyAt(p.key, a) : p.key, label: p.label })).sort(signpostOrder),
		});
	}
	if (odd.size) return fromRows("shape");
	// loadFileCards' order (cardOrder), so the keys are asked in the rows' order and the same 60 are kept.
	return { cards: cards.filter((c) => c.t0 < note.t1 && c.t1 > note.t0).sort((x, y) => cardOrder(x as Card, y as Card)), file: file.key };
}

/** relatedByCards' signposts to look for: each own card's signposts that relate, aliased, and the raw keys to ask for (an avatar under each name and voice linked to it). */
function postsToAsk(own: ReadonlyArray<Pick<Card, "signposts">>, aliases?: PersonAliases | null): { posts: Map<string, Signpost>; askKeys: Set<string> } {
	const posts = new Map<string, Signpost>();
	const askKeys = new Set<string>();
	for (const card of own) {
		for (const found of card.signposts) {
			const s = aliasSignpost(found, aliases);
			if (!SIGNPOST_RULES[s.kind].relates) continue;
			if (isUnnamedVoice(s)) continue;
			posts.set(`${s.kind}\u0000${s.key}`, s);
			askKeys.add(found.key);
			if (s !== found) for (const [key, alias] of aliases ?? []) if (avatarSignpostKey(alias.avatarId) === s.key) askKeys.add(key);
		}
	}
	return { posts, askKeys };
}

interface RecordHit {
	id: string;
	card: CardRecord;
	address: ScopeAddress;
	under: Signpost[];
}

/** The current files' cards under any asked key, each with the note's signposts it is filed under (relatedByCards' `shared`). */
async function relatedRecordHits(
	store: SourceStore,
	current: CurrentFiles,
	asked: readonly string[],
	kinds: readonly SignpostKind[],
	posts: ReadonlyMap<string, Signpost>,
	aliases: PersonAliases | null | undefined,
): Promise<{ hits: RecordHit[]; odd: Set<string> }> {
	const odd = new Set<string>();
	// The keys as the records file them: a voice under its file's key, every other key under each asked kind.
	const voiceFiles = new Map<string, string>();
	for (const f of current.files) for (const a of f.addresses) voiceFiles.set(`voice:${a.provider}:${a.fileId}:`, f.key);
	const values = new Set<string>();
	for (const k of asked) {
		const voice = /^(voice:.+:)(\d+)$/.exec(k);
		if (voice) {
			const file = voiceFiles.get(voice[1]);
			if (file && kinds.includes("person")) values.add(`person:voice:${file}:${voice[2]}`);
			continue;
		}
		for (const kind of kinds) values.add(`${kind}:${k}`);
	}
	if (!values.size) return { hits: [], odd };
	const { items } = await listAll(store, current.scope, current.files, { kinds: ["card"], signposts: [...values] }, odd);
	const askedSet = new Set(asked);
	const hits: RecordHit[] = [];
	for (const r of items) {
		if (!shaped(r, "card", odd) || odd.has(r.file)) continue;
		const a = onlyAddress(current.scope, r.file);
		if (!a) continue;
		if (r.cut) {
			// Signposts past CARD_POSTS_MAX were left out of the record: its file reads rows.
			odd.add(r.file);
			continue;
		}
		const under: Signpost[] = [];
		// A card's signpost rows come in kind, then key order (signpostRows orders by card, kind, key), and the reason names the first three.
		const found = r.posts.map((p) => ({ kind: p.kind, key: p.kind === "person" ? voiceKeyAt(p.key, a) : p.key, label: p.label })).sort(signpostOrder);
		for (const { kind, key, label } of found) {
			if (!kinds.includes(kind)) continue;
			if (!askedSet.has(key)) continue;
			const s = aliasSignpost({ kind, key, label }, aliases);
			const post = posts.get(`${s.kind}\u0000${s.key}`);
			if (post && !under.includes(post)) under.push(post);
		}
		if (under.length) hits.push({ id: recordCardId(r.file, r.short_id), card: r, address: a, under });
	}
	return { hits: hits.filter((h) => !odd.has(h.card.file)), odd };
}

/** A row of signpostRows, the rows half's answer for related. */
type SignpostRow = Awaited<ReturnType<typeof signpostRows>>[number];

/**
 * relatedByCards' ranking over both halves: each card with the note's
 * signposts it is filed under (rows in the rows' order, then the records'
 * cards), the most shared first, the first limit * 6 read, then speech cards
 * outside the note, three a file, until `limit`. Row cards are read by id
 * (cardsById); record cards are already known.
 */
async function rankRelated(
	db: Db | null,
	note: Note,
	inScope: ReadonlyMap<string, FileRef>,
	posts: ReadonlyMap<string, Signpost>,
	rows: readonly SignpostRow[],
	records: readonly RecordHit[],
	limit: number,
	aliases: PersonAliases | null | undefined,
): Promise<RelatedNote[]> {
	const shared = new Map<string, Signpost[]>();
	for (const found of rows) {
		const row = aliasSignpost(found, aliases);
		const post = posts.get(`${row.kind}\u0000${row.key}`);
		if (!post) continue;
		const under = shared.get(row.card_id) ?? [];
		if (!under.includes(post)) under.push(post);
		shared.set(row.card_id, under);
	}
	const byId = new Map<string, RecordHit>();
	for (const h of records) {
		byId.set(h.id, h);
		shared.set(h.id, h.under);
	}
	const ranked = [...shared.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, limit * 6);
	const rowIds = ranked.map(([id]) => id).filter((id) => !isRecordCard(id));
	const rowCards = db && rowIds.length ? await cardsById(db, rowIds) : new Map<string, Card & { id: string; provider: string; fileId: string }>();
	const out: RelatedNote[] = [];
	const perFile = new Map<string, number>();
	for (const [id, under] of ranked) {
		const card = isRecordCard(id) ? recordCardOf(byId.get(id)) : rowCards.get(id);
		if (!card || card.kind !== "speech") continue;
		const sameFile = card.provider === note.provider && card.fileId === note.fileId;
		if (sameFile && card.t0 < note.t1 && card.t1 > note.t0) continue;
		const fk = keyOfRef(card);
		if ((perFile.get(fk) ?? 0) >= 3) continue;
		perFile.set(fk, (perFile.get(fk) ?? 0) + 1);
		const topic = under.some((s) => s.kind === "topic");
		out.push({
			note: { id: noteId(card), provider: card.provider, fileId: card.fileId, t0: card.t0, t1: card.t1, title: card.summary, text: (card.text ?? "").slice(0, 240), fileName: inScope.get(fk)?.name },
			kind: topic ? "topic" : "entity",
			strength: Math.min(0.9, 0.4 + under.length * 0.12),
			why: `Both are filed under ${under
				.slice(0, 3)
				.map((s) => `"${s.label}"`)
				.join(", ")}.`,
			outgoing: true,
			sameFile,
		});
		if (out.length >= limit) break;
	}
	return out;
}

/** The scope relatedByCards reads: the given files and the note's own. */
function scopeOfNote(note: Note, files: readonly FileRef[]): Map<string, FileRef> {
	const inScope = new Map(files.map((f) => [keyOfRef(f), f]));
	inScope.set(keyOfRef(note), { provider: note.provider, fileId: note.fileId, name: note.fileName });
	return inScope;
}

/**
 * relatedByCards over both halves. `current` is the request's split; the rows
 * half reads every file of `files` (and the note's) the records do not
 * answer. Throws when the store refuses (the caller reads rows) or when the
 * note's own records changed while they were read.
 */
async function relatedMixed(
	db: Db,
	store: SourceStore,
	current: CurrentFiles,
	note: Note,
	files: readonly FileRef[],
	limit: number,
	aliases: PersonAliases | null | undefined,
	deps: ReachDeps,
	shadow: boolean,
): Promise<RelatedNote[]> {
	const own = await ownCards(db, store, current, note);
	const { posts, askKeys } = postsToAsk(own.cards, aliases);
	if (posts.size === 0) return [];
	const inScope = scopeOfNote(note, files);
	const kinds = [...new Set([...posts.values()].map((s) => s.kind))];
	const recs = await relatedRecordHits(store, current, [...askKeys].slice(0, ASKED_KEYS), kinds, posts, aliases);
	const moved = await changedSince(db, current);
	if (own.file && moved.files.has(own.file)) throw new RowsInstead("changed");
	const back = new Set([...recs.odd, ...moved.files]);
	reachCount("related", `${shadow ? "shadow: " : ""}files: rows (shape or changed)`, deps, back.size);
	const rowsFiles = rowsHalf([...inScope.values()], withoutFiles(current, back));
	const rows = rowsFiles.length ? await signpostRows(db, rowsFiles, kinds, [...askKeys]) : [];
	return rankRelated(
		db,
		note,
		inScope,
		posts,
		rows,
		recs.hits.filter((h) => !back.has(h.card.file)),
		limit,
		aliases,
	);
}

/**
 * relatedByCards over records alone, every file of `current` taken as
 * current: what scripts/store-baselines/records-reader.ts runs against a
 * baseline's bundle. Throws when the note's own cards are not in the records.
 */
export async function relatedOverRecords(store: SourceStore, current: CurrentFiles, note: Note, limit = 12, aliases: PersonAliases | null = null): Promise<RelatedNote[]> {
	const own = await ownCards(null, store, current, note);
	const { posts, askKeys } = postsToAsk(own.cards, aliases);
	if (posts.size === 0) return [];
	const files = current.files.map((f) => ({ provider: f.addresses[0].provider, fileId: f.addresses[0].fileId, name: f.addresses[0].name }));
	const kinds = [...new Set([...posts.values()].map((s) => s.kind))];
	const recs = await relatedRecordHits(store, current, [...askKeys].slice(0, ASKED_KEYS), kinds, posts, aliases);
	if (recs.odd.size) throw new RowsInstead(`${recs.odd.size} files of another shape`);
	return rankRelated(null, note, scopeOfNote(note, files), posts, [], recs.hits, limit, aliases);
}

/** A card record as cardsById gives a card: what relatedByCards reads of it. */
function recordCardOf(h: RecordHit | undefined): (Pick<Card, "kind" | "t0" | "t1" | "summary" | "text"> & { provider: string; fileId: string }) | undefined {
	if (!h) return undefined;
	const c = h.card;
	return {
		kind: c.card_kind,
		provider: h.address.provider,
		fileId: h.address.fileId,
		t0: (c.t0_ms - h.address.offsetMs) / 1000,
		t1: (c.t1_ms - h.address.offsetMs) / 1000,
		...(c.summary ? { summary: c.summary } : {}),
		...(c.content !== undefined ? { text: c.content } : {}),
	};
}

/** relatedByCards with the current files' cards from records and the rest from rows. Falls back to rows whole on a refusal. */
export async function relatedFromRecords(
	db: Db,
	userId: string,
	note: Note,
	files: readonly FileRef[],
	limit = 12,
	aliases?: PersonAliases | null,
	opts: SignpostReadOptions = {},
): Promise<RelatedNote[]> {
	const deps = reachDeps(opts.deps);
	const rowsOnly = () => relatedByCards(db, note, files, limit, aliases);
	const current = await split("related", db, userId, [...files, { provider: note.provider, fileId: note.fileId }], opts, deps, false);
	if (!current) return rowsOnly();
	try {
		const out = await relatedMixed(db, storeOf(deps), current, note, files, limit, aliases, deps, false);
		reachCount("related", "records", deps);
		return out;
	} catch (e) {
		reachCount("related", `rows: ${whyRows(e)}`, deps);
		return rowsOnly();
	}
}

/** A related answer as the baselines keep it: each moment with its kind and strength. */
export function relatedAnswerOf(notes: readonly RelatedNote[]): Answer {
	return hitsAnswer(
		"related",
		notes.map((r) => ({ file: fileOf(r.note.provider, r.note.fileId), t0: ms(r.note.t0), t1: ms(r.note.t1), label: r.kind, score: r.strength })),
	);
}

/**
 * After the reply: relatedByCards and the records over the same current files
 * (and the note's own), scored with the baselines' related metrics. Never
 * throws.
 */
export async function shadowRelated(db: Db, userId: string, note: Note, files: readonly FileRef[], limit = 12, aliases?: PersonAliases | null, opts: SignpostReadOptions = {}): Promise<void> {
	const deps = reachDeps(opts.deps);
	await afterReply(async () => {
		try {
			const current = await split("related", db, userId, [...files, { provider: note.provider, fileId: note.fileId }], opts, deps, true);
			if (!current) return;
			const same = files.filter((f) => current.addresses.has(reachableKeyOf(f.provider, f.fileId)));
			const [viaRows, viaRecords] = await Promise.all([
				relatedByCards(db, note, same, limit, aliases),
				relatedMixed(db, storeOf(deps), current, note, same, limit, aliases, deps, true),
			]);
			shadowReport("related", relatedAnswerOf(viaRows), relatedAnswerOf(viaRecords), { current: current.files.length, files: files.length }, deps);
		} catch (e) {
			reachCount("related", `shadow: rows only (${whyRows(e)})`, deps);
		}
	}, deps);
}
