/**
 * lib/mcp/source-cards.ts — the source store's card functions as one tool
 * (`source_cards`, lib/mcp/tools/source-cards.ts), with their order held in
 * code: the 3B check made no
 * valid cut free (it cut refs it was never shown) and five of five guided.
 *
 *   find      findCards over the files the person reaches (storeGate), read
 *             only where the file's records are current; every other file is
 *             named as not searched. Returns the numbered answer and
 *             `answer`, a signed string of exactly what it showed.
 *   open      openCard: a card of that answer (or one named by id), its links
 *             with their reasons and the evidence in its stretch.
 *   evidence  evidenceIn: what is stored in a card's stretch, or a stretch.
 *   cut       makeSequence over the cards and clips the answer string holds:
 *             a pick it did not show is left out and named. No store call.
 *
 * Nothing fails for a store that is held or failing, or a file whose records
 * are not current: the answer says what was not searched. Only the gate
 * decides which files are read; a client's provider and file id only narrow
 * it, and no namespace or file list is taken from a client.
 *
 * Which files answer from records: the reach readers' rule
 * (lib/source/store/reach-read.ts): one store listing of the file records,
 * then the marks of those files' addresses, every address current. A split
 * upload's information-only note is current only where the cards reader
 * reads split uploads (SOURCE_STORE_READ_SPLIT) and only for whoever reaches
 * the whole file; a later part alone is named as not searched. With
 * SOURCE_STORE_WRITE off no mark is kept, so nothing is searched.
 *
 * Server only.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { capabilitySecret } from "@/lib/auth/capability-key";
import { isSignpostKind, signpostKey } from "@/lib/cards/types";
import type { CardKind } from "@/lib/linking/registry";
import { addressKey, type SourceAddress } from "@/lib/source/identity";
import { type GateDeps, type GateOptions, storeGate } from "@/lib/source/store/gate";
import { markNote } from "@/lib/source/store/mark-note";
import { markCurrent, readMarks } from "@/lib/source/store/reach-read";
import { storeSplitOn } from "@/lib/source/store/read-flags";
import { sourceCardVectorsOn } from "@/lib/source/store/records-hooks";
import { KIND_CODES } from "@/lib/source/store/records/ids";
import { RECORD_SHAPES } from "@/lib/source/store/records/types";
import {
	type AnswerFile,
	type CardItem,
	type CardsAnswer,
	type ClipItem,
	cardsText,
	type CutList,
	type EvidenceAnswer,
	evidenceIn,
	findCards,
	joinNotes,
	MAX_ROWS,
	makeSequence,
	type OpenCardAnswer,
	openCard,
	RECORDS_PASS,
	type ReadNotes,
	type ScopeFile,
	type SourceStore,
	type StoreScope,
	scopeNotes,
	sealScope,
} from "@/lib/source/store/store";
import { turbopufferStore } from "@/lib/source/store/store/tpuf";
import { sourceStoreWriteOn } from "@/lib/source/store/turbopuffer";
import type { MeaningQueryVector } from "@/lib/text-embed/own-query";
import { McpToolError } from "./types";

type Db = SupabaseClient;
type Env = Record<string, string | undefined>;

export const SOURCE_CARDS_TOOL = "source_cards";
export const SOURCE_CARDS_OPS = ["find", "open", "evidence", "cut"] as const;
export type SourceCardsOp = (typeof SOURCE_CARDS_OPS)[number];

/** How long an answer string can be cut from. */
export const ANSWER_TTL_MS = 24 * 60 * 60 * 1000;
/** Store asks (find, open, evidence) one person may make in a minute (plan F10). */
export const STORE_ASKS_PER_MINUTE = 30;
/** Picks one cut reads; more are left out. */
export const PICKS_MAX = 40;
/** The longest stretch an evidence ask reads, seconds. */
export const EVIDENCE_MAX_SEC = 600;
/** Files not searched that an answer lists one by one; the rest are counted. */
const WAITING_SHOWN = 10;
/** Not searched because the person's files could not be listed (the gate refused). */
export const FILES_PASS = "your files";

export interface SourceCardsDeps {
	store?: SourceStore;
	gate?: (db: Db, userId: string, opts: GateOptions, deps?: GateDeps) => Promise<StoreScope>;
	env?: Env;
	/** What answer strings are signed from; default capabilitySecret(). Null: no answer string, and cut refuses. */
	secret?: string | null;
	now?: () => number;
	/** A query's meaning vector (lib/text-embed/own-query.ts: from a tab of the person's own), asked only with SOURCE_CARD_VECTORS on. */
	embed?: (db: Db, words: string, userId: string) => Promise<MeaningQueryVector>;
}

let defaults: SourceCardsDeps = {};

/** What calls use when their caller passes nothing (or `{}` to clear). Tests and scripts only. */
export function setSourceCardsDefaults(deps: SourceCardsDeps): void {
	defaults = { ...deps };
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

// ─── per-person ask budget ───────────────────────────────────────────────────

const asks = new Map<string, number[]>();

/** Count one store ask; refuse past STORE_ASKS_PER_MINUTE. In memory, per instance, as lib/mcp/rate-limit.ts. */
function countAsk(userId: string, now: number): void {
	const recent = (asks.get(userId) ?? []).filter((t) => now - t < 60_000);
	if (recent.length >= STORE_ASKS_PER_MINUTE) {
		asks.set(userId, recent);
		throw new McpToolError(`More than ${STORE_ASKS_PER_MINUTE} card searches in a minute: wait a moment, then try again.`, 429);
	}
	recent.push(now);
	asks.set(userId, recent);
	if (asks.size > 10_000) {
		for (const [key, times] of asks) if (!times.some((t) => now - t < 60_000)) asks.delete(key);
	}
}

/** Forget every count. Tests only. */
export function resetSourceCardsAsks(): void {
	asks.clear();
}

// ─── which files answer from records ─────────────────────────────────────────

export interface NotInStore {
	provider: string;
	fileId: string;
	name?: string;
	why: string;
}

/** The files of a request not searched because their records are not current: counted, the first WAITING_SHOWN named. */
export interface NotInStoreNote {
	count: number;
	files: NotInStore[];
}

export interface FindAnswer extends CardsAnswer {
	op: "find";
	/** What open, evidence and cut take: exactly the cards and clips shown, signed for this person. Null when nothing was shown. */
	answer: string | null;
	/** With words: whether meaning search ranked too (off: SOURCE_CARD_VECTORS is off). */
	meaning?: "used" | "off" | "unavailable";
	notInStore?: NotInStoreNote;
}

export interface OpenAnswer extends OpenCardAnswer {
	op: "open";
	notInStore?: NotInStoreNote;
}

export interface EvidenceOpAnswer extends EvidenceAnswer {
	op: "evidence";
	notInStore?: NotInStoreNote;
}

export type CutAnswer = { op: "cut"; nextStep?: Record<string, unknown> } & CutList;

const WAIT_WHY: Record<string, string> = {
	"no mark": "not in the store yet",
	"never written": "not in the store yet",
	due: "being updated",
	noted: "not current",
};

type Current = { current: ScopeFile[]; waiting: NotInStore[] } | { failed: ReadNotes };

function waitingOf(file: ScopeFile, reason: string): NotInStore {
	const a = file.addresses[0];
	return { provider: a.provider, fileId: a.fileId, ...(a.name ? { name: a.name } : {}), why: reason };
}

/**
 * The files of a sealed scope whose records answer, and why each other one
 * does not. One store listing of the whole files' file records, then the
 * marks of the listed files' addresses. `failed`: the store did not list.
 */
export async function currentInStore(db: Db, scope: StoreScope, store: SourceStore, env: Env): Promise<Current> {
	const files = [...scope.files.values()];
	const waiting: NotInStore[] = [];
	const whole: ScopeFile[] = [];
	for (const f of files) {
		// A later part of a split upload alone: its records answer for every part, its rows for its own.
		if (f.ranges) waiting.push(waitingOf(f, "part of a split upload"));
		else whole.push(f);
	}
	if (!whole.length) return { current: [], waiting };
	let listing: Awaited<ReturnType<SourceStore["search"]>>;
	try {
		listing = await store.search(scope, { kinds: ["file"], files: whole.map((f) => f.key), limit: MAX_ROWS - 1 });
	} catch (e) {
		return { failed: { complete: false, notSearched: [RECORDS_PASS], why: why(e) } };
	}
	if (listing.notSearched?.includes(RECORDS_PASS)) {
		const { items: _items, ...notes } = listing;
		return { failed: notes };
	}
	const withRecords = new Set<string>();
	for (const hit of listing.items) {
		const r = hit.record;
		if (r.kind === "file" && r.shape === RECORD_SHAPES.file) withRecords.add(r.file);
	}
	const listed: ScopeFile[] = [];
	for (const f of whole) {
		if (withRecords.has(f.key)) listed.push(f);
		// Past the listing's ceiling a file may have records: it was not checked.
		else waiting.push(waitingOf(f, listing.more ? "could not be checked" : "not in the store yet"));
	}
	if (!listed.length) return { current: [], waiting };
	let marks: Awaited<ReturnType<typeof readMarks>>;
	try {
		marks = await readMarks(
			db,
			listed.flatMap((f) => f.addresses),
		);
	} catch {
		return { current: [], waiting: [...waiting, ...listed.map((f) => waitingOf(f, "could not be checked"))] };
	}
	const split = storeSplitOn("cards", env);
	const current: ScopeFile[] = [];
	for (const f of listed) {
		let reason: string | null = null;
		for (const a of f.addresses) {
			const key = addressKey(a);
			if (marks.unread.has(key)) {
				reason = "could not be checked";
				break;
			}
			const row = marks.rows.get(key);
			const state = markCurrent(row);
			if (state.current) continue;
			if (state.why === "noted" && markNote(row?.error) === "information") {
				if (split) continue;
				reason = "a split upload";
				break;
			}
			reason = WAIT_WHY[state.why] ?? "not current";
			break;
		}
		if (reason) waiting.push(waitingOf(f, reason));
		else current.push(f);
	}
	return { current, waiting };
}

/** The scope cut to some of its own files, the others named as not searched. Never wider than the scope. */
function narrowed(scope: StoreScope, keep: readonly ScopeFile[], notSearched: readonly string[]): StoreScope {
	for (const f of keep) {
		if (scope.files.get(f.key) !== f) throw new Error("a narrowed scope holds only the gate's own files");
	}
	return sealScope({
		files: keep,
		gaps: scope.gaps,
		notSearched: [...scope.notSearched, ...notSearched],
		dropped: scope.dropped,
		truncated: scope.truncated,
		unnamed: scope.unnamed,
	});
}

/** The not-searched line for files whose records do not answer (and reachable files the store holds nothing of). */
function waitingLine(waiting: readonly NotInStore[], unnamed: number, total: number): string | null {
	const n = waiting.length + unnamed;
	if (!n) return null;
	if (n <= 3 && !unnamed) return waiting.map((w) => `${w.name ? JSON.stringify(w.name) : `${w.provider} ${w.fileId}`} (${w.why})`).join(", ");
	return `${n} of ${total} files (not current in the store)`;
}

// ─── the read every op starts with ───────────────────────────────────────────

interface Reading {
	store: SourceStore;
	/** The files whose records answer; the rest named in its notSearched. */
	scope: StoreScope;
	notInStore?: NotInStoreNote;
}

/** Why nothing was read: the store is off here, the gate refused, or the store did not list. */
type NotRead = { notes: ReadNotes };

async function readingFor(db: Db, userId: string, opts: GateOptions, deps: SourceCardsDeps): Promise<Reading | NotRead> {
	const env = deps.env ?? process.env;
	if (!sourceStoreWriteOn(env)) return { notes: { complete: false, notSearched: [RECORDS_PASS], why: "the source store is off on this server" } };
	let scope: StoreScope;
	try {
		scope = await (deps.gate ?? storeGate)(db, userId, opts);
	} catch (e) {
		// A pipeline the person may not open is their answer; any other failure is no scope at all.
		if (e instanceof McpToolError) throw e;
		console.warn(`[${SOURCE_CARDS_TOOL}] the gate gave no scope: ${why(e)}`);
		return { notes: { complete: false, notSearched: [FILES_PASS], why: "the list of your files could not be read" } };
	}
	const store = deps.store ?? turbopufferStore({ env });
	const state = await currentInStore(db, scope, store, env);
	if ("failed" in state) return { notes: joinNotes(scopeNotes(scope), state.failed) };
	const line = waitingLine(state.waiting, scope.unnamed, scope.files.size + scope.unnamed);
	const count = state.waiting.length + scope.unnamed;
	return {
		store,
		scope: narrowed(scope, state.current, line ? [line] : []),
		...(count ? { notInStore: { count, files: state.waiting.slice(0, WAITING_SHOWN) } } : {}),
	};
}

const notesLines = (notes: ReadNotes) => cardsText({ files: [], cards: [], links: [], ...notes }).split("\n").slice(1);

/** The one file asked about is reachable but its records are not current: say so, rather than "not a file you can open". */
function notCurrentOnly(reading: Reading): { notes: ReadNotes; notInStore: NotInStoreNote; text: string } | null {
	if (reading.scope.files.size || !reading.notInStore) return null;
	const notes = scopeNotes(reading.scope);
	return { notes, notInStore: reading.notInStore, text: notesLines(notes).join("\n") };
}

// ─── answer strings ──────────────────────────────────────────────────────────

/** What a cut needs of an answer, and nothing else. */
export type HeldAnswer = Pick<CardsAnswer, "files" | "cards" | "clips">;

interface HeldBody {
	/** Expiry, seconds since 1970. */
	e: number;
	/** Files: ref, provider, file id. */
	f: Array<[string, string, string]>;
	/** Cards: ref, file ref, in and out in hundredths of a second, id, short id. */
	c: Array<[string, string, number, number, string, string]>;
	/** Clips: ref, file ref, stretches in hundredths, card refs. */
	k?: Array<[string, string, Array<[number, number]>, string[]]>;
}

const TOKEN_VERSION = "c1";
const TOKEN_MAX_CHARS = 16_384;
/** Bytes of the MAC kept: 128 bits. */
const MAC_BYTES = 16;
const KIND_BY_CODE = new Map<string, CardKind>(Object.entries(KIND_CODES.card).map(([kind, code]) => [code, kind as CardKind]));

/** This kind's own key, as lib/auth/capability-key.ts keys each kind: no answer MAC is ever a session's or a link's. */
function answerKey(secret: string): Buffer {
	return createHmac("sha256", secret).update("ae:card-answer-token:v1").digest();
}

function mac(secret: string, userId: string, body: string): string {
	return createHmac("sha256", answerKey(secret)).update(`${userId}\u0000${body}`).digest().subarray(0, MAC_BYTES).toString("base64url");
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	const own = bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
	return new Uint8Array(await new Response(new Blob([own]).stream().pipeThrough(stream)).arrayBuffer());
}

/** The signing secret: the caller's, else WORKER_TOKEN_SECRET or GHL_SHARED_SECRET. */
const secretOf = (deps: SourceCardsDeps) => (deps.secret === undefined ? capabilitySecret((deps.env ?? process.env) as NodeJS.ProcessEnv) : deps.secret);

const cs = (sec: number) => Math.round(sec * 100);

/** An answer's cards and clips, signed for this person, valid for ANSWER_TTL_MS. */
export async function answerString(answer: HeldAnswer, userId: string, secret: string, now: number): Promise<string> {
	const body: HeldBody = {
		e: Math.floor((now + ANSWER_TTL_MS) / 1000),
		f: answer.files.map((f) => [f.ref, f.provider, f.fileId]),
		c: answer.cards.map((c) => [c.ref, c.file, cs(c.at[0]), cs(c.at[1]), c.id, c.short]),
		...(answer.clips?.length ? { k: answer.clips.map((k) => [k.ref, k.file, k.at.map(([a, b]) => [cs(a), cs(b)] as [number, number]), [...k.cards]]) } : {}),
	};
	// "deflate", not "deflate-raw": every runtime with CompressionStream has it, older Node lacks the raw form.
	const packed = Buffer.from(await pipe(new TextEncoder().encode(JSON.stringify(body)), new CompressionStream("deflate"))).toString("base64url");
	return `${TOKEN_VERSION}.${packed}.${mac(secret, userId, packed)}`;
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPair = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && isNum(v[0]) && isNum(v[1]);

function bodyOf(raw: unknown): HeldBody | null {
	if (!raw || typeof raw !== "object") return null;
	const b = raw as Record<string, unknown>;
	if (!isNum(b.e) || !Array.isArray(b.f) || !Array.isArray(b.c)) return null;
	if (!b.f.every((f) => Array.isArray(f) && f.length === 3 && f.every(isStr))) return null;
	if (!b.c.every((c) => Array.isArray(c) && c.length === 6 && isStr(c[0]) && isStr(c[1]) && isNum(c[2]) && isNum(c[3]) && isStr(c[4]) && isStr(c[5]))) return null;
	if (b.k !== undefined) {
		if (!Array.isArray(b.k)) return null;
		if (!b.k.every((k) => Array.isArray(k) && k.length === 4 && isStr(k[0]) && isStr(k[1]) && Array.isArray(k[2]) && k[2].every(isPair) && Array.isArray(k[3]) && k[3].every(isStr))) return null;
	}
	return b as unknown as HeldBody;
}

/** The answer an answer string holds, or why it cannot be used. */
export async function heldAnswer(token: string, userId: string, secret: string | null, now: number): Promise<HeldAnswer | { refused: string }> {
	const stale = "That answer cannot be used: run op find again and pick from its answer.";
	if (!secret) return { refused: "Cutting from an answer is not available on this server." };
	const raw = String(token ?? "").trim();
	if (raw.length > TOKEN_MAX_CHARS) return { refused: stale };
	const parts = raw.split(".");
	if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return { refused: stale };
	const [, packed, sig] = parts;
	const want = Buffer.from(mac(secret, userId, packed), "base64url");
	const got = Buffer.from(sig, "base64url");
	if (got.length !== want.length || !timingSafeEqual(got, want)) return { refused: stale };
	let body: HeldBody | null;
	try {
		body = bodyOf(JSON.parse(new TextDecoder().decode(await pipe(Buffer.from(packed, "base64url"), new DecompressionStream("deflate")))));
	} catch {
		body = null;
	}
	if (!body) return { refused: stale };
	if (body.e * 1000 <= now) return { refused: "That answer is more than a day old: run op find again." };
	const sec = (n: number) => n / 100;
	const files: AnswerFile[] = body.f.map(([ref, provider, fileId]) => ({ ref, provider, fileId }));
	const cards: CardItem[] = body.c.map(([ref, file, a, b, id, short]) => ({
		ref,
		file,
		id,
		short,
		kind: KIND_BY_CODE.get(id.split(":")[0]) ?? "speech",
		at: [sec(a), sec(b)],
		text: "",
		posts: [],
		why: "",
	}));
	const clips: ClipItem[] | undefined = body.k?.map(([ref, file, at, members]) => {
		const spans = at.map(([a, b]) => [sec(a), sec(b)] as [number, number]);
		return { ref, file, cards: members, at: spans, seconds: Math.round(spans.reduce((s, [a, b]) => s + Math.max(0, b - a), 0) * 10) / 10, why: "" };
	});
	return { files, cards, ...(clips ? { clips } : {}) };
}

/** A pick as written: "3", "#3", "card 3", "b", "B.", a short id or a card id. */
const cleanPick = (raw: unknown) =>
	String(raw ?? "")
		.trim()
		.replace(/^(?:card|clip)\s*/i, "")
		.replace(/^#/, "")
		.replace(/[.,;:)]+$/, "")
		.trim();

/**
 * A pick as the answer's ref: a card number or clip letter it showed, else
 * a card's id or short id when exactly one card of the answer has it. Null
 * when the answer did not show it; `many` when a short id names several.
 */
function refOf(held: HeldAnswer, raw: unknown): string | null | { many: true } {
	const pick = cleanPick(raw);
	if (!pick) return null;
	const upper = pick.toUpperCase();
	if (held.cards.some((c) => c.ref === upper) || held.clips?.some((k) => k.ref === upper)) return upper;
	// Two files of one answer can hold cards with the same id or short id (the same talk cut twice).
	for (const same of [held.cards.filter((c) => c.id === pick), held.cards.filter((c) => c.short.toLowerCase() === pick.toLowerCase())]) {
		if (same.length === 1) return same[0].ref;
		if (same.length > 1) return { many: true };
	}
	return null;
}

// ─── the ops ─────────────────────────────────────────────────────────────────

export interface FindArgs {
	words?: string;
	/** Signposts as written: "person: Name", "topic: words", or words alone for a topic. */
	about?: string[];
	as?: "cards" | "clips";
	count?: number;
	provider?: string;
	fileId?: string;
	pipelineId?: string;
}

/** "person: Jane" → the store's signpost key (lib/cards/types.ts signpostKey); words alone are a topic. */
export function aboutKeys(about: readonly string[]): string[] {
	const keys: string[] = [];
	for (const raw of about) {
		const m = /^\s*([a-z]+)\s*:\s*(.+)$/i.exec(raw);
		const named = m ? m[1].toLowerCase() : "";
		const kind = isSignpostKind(named) ? named : "topic";
		const label = (isSignpostKind(named) ? m?.[2] : raw) ?? "";
		const key = signpostKey(kind, label.replace(/\s+/g, " ").trim());
		if (key && !keys.includes(`${kind}:${key}`)) keys.push(`${kind}:${key}`);
	}
	return keys;
}

const MEANING_OFF = "Matched by words only: meaning search is not on here.";
const MEANING_DOWN = "Matched by words only: none of your browsers was open with the editor to read the search by meaning.";

export async function findOp(db: Db, userId: string, args: FindArgs, deps: SourceCardsDeps = {}): Promise<FindAnswer> {
	const now = (deps.now ?? Date.now)();
	if ((args.provider === undefined) !== (args.fileId === undefined)) throw new McpToolError("provider and fileId go together: give both for one file, or neither.");
	countAsk(userId, now);
	const words = args.words?.trim() ?? "";
	const signposts = aboutKeys(args.about ?? []);
	const requested: SourceAddress[] | undefined = args.provider && args.fileId ? [{ provider: args.provider, fileId: args.fileId }] : undefined;
	const reading = await readingFor(db, userId, { ...(args.pipelineId ? { pipelineId: args.pipelineId } : {}), ...(requested ? { requested } : {}) }, deps);
	if ("notes" in reading) {
		const empty = { files: [], cards: [], links: [], ...reading.notes };
		return { op: "find", answer: null, ...empty, text: cardsText(empty) };
	}
	const env = deps.env ?? process.env;
	let vector: { values: readonly number[]; model: string } | undefined;
	let meaning: "used" | "off" | "unavailable" = "off";
	if (words && sourceCardVectorsOn(env)) {
		// From a tab of the person's own that is open now; the server and our boxes make no vector.
		const embed = deps.embed ?? (async (_d: Db, w: string, user: string) => (await import("@/lib/text-embed/own-query")).embedMeaningQueryOnOwnMachine(user, w));
		const got = await embed(db, words, userId).catch(() => null);
		if (got?.ok) {
			vector = { values: got.vector, model: got.model };
			meaning = "used";
		} else meaning = "unavailable";
	}
	const found = await findCards(reading.store, reading.scope, {
		...(words ? { words } : {}),
		...(vector ? { vector } : {}),
		...(signposts.length ? { signposts } : {}),
		...(args.count !== undefined ? { count: args.count } : {}),
		as: args.as === "clips" ? "clips" : "cards",
	});
	const secret = secretOf(deps);
	const shown = found.cards.length > 0;
	const answer = shown && secret ? await answerString(found, userId, secret, now) : null;
	const lines = [found.text];
	if (words && meaning !== "used") lines.push(meaning === "off" ? MEANING_OFF : MEANING_DOWN);
	if (answer) lines.push(`To cut: op cut with this answer and the ${found.clips?.length ? "card numbers or clip letters" : "card numbers"} you pick, in play order.`);
	return {
		op: "find",
		answer,
		...found,
		...(words ? { meaning } : {}),
		...(reading.notInStore ? { notInStore: reading.notInStore } : {}),
		text: lines.join("\n"),
	};
}

export interface OpenArgs {
	answer?: string;
	pick?: string;
	provider?: string;
	fileId?: string;
	id?: string;
}

/** The card a pick of an answer names, with the file it was shown in. */
async function pickedCard(userId: string, answer: string, pick: string, deps: SourceCardsDeps): Promise<{ card: CardItem; file: AnswerFile }> {
	const held = await heldAnswer(answer, userId, secretOf(deps), (deps.now ?? Date.now)());
	if ("refused" in held) throw new McpToolError(held.refused);
	const ref = refOf(held, pick);
	if (ref && typeof ref === "object") throw new McpToolError(`${pick} names more than one card in that answer: pick its number.`);
	const card = ref ? held.cards.find((c) => c.ref === ref) : undefined;
	const file = card ? held.files.find((f) => f.ref === card.file) : undefined;
	if (!card || !file) throw new McpToolError(`${pick} is not a card in that answer: pick a number it showed.`);
	return { card, file };
}

export async function openOp(db: Db, userId: string, args: OpenArgs, deps: SourceCardsDeps = {}): Promise<OpenAnswer> {
	let target: { provider: string; fileId: string; id: string };
	if (args.answer || args.pick) {
		if (!args.answer || !args.pick) throw new McpToolError("open takes answer and pick together (or provider, fileId and id).");
		const { card, file } = await pickedCard(userId, args.answer, args.pick, deps);
		target = { provider: file.provider, fileId: file.fileId, id: card.id };
	} else {
		if (!args.provider || !args.fileId || !args.id) throw new McpToolError("open takes answer and pick from op find, or provider, fileId and id.");
		target = { provider: args.provider, fileId: args.fileId, id: args.id };
	}
	countAsk(userId, (deps.now ?? Date.now)());
	const reading = await readingFor(db, userId, { requested: [{ provider: target.provider, fileId: target.fileId }] }, deps);
	if ("notes" in reading) return { op: "open", ...reading.notes, files: [], card: null, links: [], evidence: [], text: notesLines(reading.notes).join("\n") };
	const waiting = notCurrentOnly(reading);
	if (waiting) return { op: "open", ...waiting.notes, files: [], card: null, links: [], evidence: [], notInStore: waiting.notInStore, text: waiting.text };
	const opened = await openCard(reading.store, reading.scope, target);
	return { op: "open", ...opened, ...(reading.notInStore ? { notInStore: reading.notInStore } : {}) };
}

export interface EvidenceArgs extends Omit<OpenArgs, "id"> {
	fromSec?: number;
	toSec?: number;
}

export async function evidenceOp(db: Db, userId: string, args: EvidenceArgs, deps: SourceCardsDeps = {}): Promise<EvidenceOpAnswer> {
	let target: { provider: string; fileId: string; from: number; to: number };
	if (args.answer || args.pick) {
		if (!args.answer || !args.pick) throw new McpToolError("evidence takes answer and pick together (or provider, fileId, fromSec and toSec).");
		const { card, file } = await pickedCard(userId, args.answer, args.pick, deps);
		target = { provider: file.provider, fileId: file.fileId, from: card.at[0], to: card.at[1] };
	} else {
		if (!args.provider || !args.fileId || args.fromSec === undefined || args.toSec === undefined) {
			throw new McpToolError("evidence takes answer and pick from op find, or provider, fileId, fromSec and toSec.");
		}
		const from = Math.max(0, args.fromSec);
		target = { provider: args.provider, fileId: args.fileId, from, to: Math.min(Math.max(from, args.toSec), from + EVIDENCE_MAX_SEC) };
	}
	countAsk(userId, (deps.now ?? Date.now)());
	const reading = await readingFor(db, userId, { requested: [{ provider: target.provider, fileId: target.fileId }] }, deps);
	const at: [number, number] = [target.from, target.to];
	if ("notes" in reading) return { op: "evidence", ...reading.notes, file: null, at, groups: [], text: notesLines(reading.notes).join("\n") };
	const waiting = notCurrentOnly(reading);
	if (waiting) return { op: "evidence", ...waiting.notes, file: null, at, groups: [], notInStore: waiting.notInStore, text: waiting.text };
	const read = await evidenceIn(reading.store, reading.scope, { provider: target.provider, fileId: target.fileId }, target.from, target.to);
	return { op: "evidence", ...read, ...(reading.notInStore ? { notInStore: reading.notInStore } : {}) };
}

export interface CutArgs {
	answer?: string;
	picks?: unknown;
	order?: "given" | "time";
	maxSec?: number;
}

/** Picks as given: a list, or one string of them ("1, 3 and B", "card 2; clip A", "1 3 B"). */
function picksOf(raw: unknown): string[] {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" || typeof raw === "number" ? String(raw).split(/[,;]+|\s+(?:and|then)\s+/i) : [];
	const out: string[] = [];
	for (const item of list) {
		const pick = cleanPick(item);
		if (pick) out.push(...pick.split(/\s+/));
	}
	return out;
}

/** The cut list of an answer's picks (makeSequence), each pick it did not show left out and named. No store call. */
export async function cutOp(userId: string, args: CutArgs, deps: SourceCardsDeps = {}): Promise<CutAnswer> {
	if (!args.answer) throw new McpToolError("cut needs the answer string from op find: run find first, then pick from its answer.");
	const picks = picksOf(args.picks);
	if (!picks.length) throw new McpToolError("picks: the card numbers or clip letters from that answer, in play order.");
	const held = await heldAnswer(args.answer, userId, secretOf(deps), (deps.now ?? Date.now)());
	if ("refused" in held) throw new McpToolError(held.refused);
	const refs: string[] = [];
	const left: CutList["left"] = [];
	for (const [i, raw] of picks.entries()) {
		if (i >= PICKS_MAX) {
			left.push({ ref: raw, why: `at most ${PICKS_MAX} picks` });
			continue;
		}
		const ref = refOf(held, raw);
		if (ref && typeof ref === "object") left.push({ ref: raw, why: "names more than one card in the answer" });
		else refs.push(ref ?? raw);
	}
	const cut = makeSequence(held, refs, {
		...(args.order === "time" ? { order: "time" as const } : {}),
		...(args.maxSec !== undefined && args.maxSec > 0 ? { maxSec: args.maxSec } : {}),
	});
	const out: CutAnswer = { op: "cut", ...cut, left: [...left, ...cut.left], text: [cut.text, ...left.map((l) => `Left out ${l.ref}: ${l.why}.`)].join("\n") };
	if (cut.spans.length !== 1 || !cut.provider || !cut.fileId) return out;
	// One stretch of one file is a clip idea's own shape.
	return {
		...out,
		nextStep: {
			workflow: "source-cards",
			step: 3,
			label: "Keep this cut as a clip idea of its file",
			tool: "clip_add_idea",
			args: { provider: cut.provider, fileId: cut.fileId, start_sec: cut.startSec, end_sec: cut.endSec },
			askUser: "Save this cut as a clip idea?",
		},
	};
}

// ─── the tool's arguments ────────────────────────────────────────────────────

const text = (args: Record<string, unknown>, key: string): string | undefined => {
	const v = args[key];
	if (typeof v === "number" && Number.isFinite(v)) return String(v);
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

const num = (args: Record<string, unknown>, key: string): number | undefined => {
	const v = args[key];
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : undefined;
};

function strings(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
	return typeof raw === "string" && raw.trim() ? [raw.trim()] : [];
}

/** One call of the tool: its op, read from its arguments. */
export async function runSourceCards(db: Db, userId: string, args: Record<string, unknown>, given: SourceCardsDeps = {}): Promise<unknown> {
	const deps = { ...defaults, ...given };
	const op = String(args.op ?? "")
		.trim()
		.toLowerCase();
	switch (op) {
		case "find": {
			const as = text(args, "as");
			if (as !== undefined && as !== "cards" && as !== "clips") throw new McpToolError('as: "cards" or "clips".');
			return findOp(
				db,
				userId,
				{
					words: text(args, "words"),
					about: strings(args.about),
					...(as ? { as } : {}),
					count: num(args, "count"),
					provider: text(args, "provider"),
					fileId: text(args, "fileId"),
					pipelineId: text(args, "pipelineId"),
				},
				deps,
			);
		}
		case "open":
			return openOp(db, userId, { answer: text(args, "answer"), pick: text(args, "pick"), provider: text(args, "provider"), fileId: text(args, "fileId"), id: text(args, "id") }, deps);
		case "evidence":
			return evidenceOp(
				db,
				userId,
				{
					answer: text(args, "answer"),
					pick: text(args, "pick"),
					provider: text(args, "provider"),
					fileId: text(args, "fileId"),
					fromSec: num(args, "fromSec"),
					toSec: num(args, "toSec"),
				},
				deps,
			);
		case "cut": {
			const order = text(args, "order");
			if (order !== undefined && order !== "given" && order !== "time") throw new McpToolError('order: "given" or "time".');
			return cutOp(userId, { answer: text(args, "answer"), picks: args.picks ?? args.pick, ...(order ? { order } : {}), maxSec: num(args, "maxSec") }, deps);
		}
		default:
			throw new McpToolError("op: find, open, evidence or cut. Run find first: the others take its answer.");
	}
}
