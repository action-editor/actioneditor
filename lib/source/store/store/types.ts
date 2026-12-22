/**
 * The source store's one interface (plan Track D, D1 and D6a; Stage 4 rows
 * 4.4 and 4.5): what every reader and writer of the records calls, whether
 * the records live in turbopuffer (`tpuf.ts`, server only) or in the
 * browser bundle (`bundle.ts`, a tab's own files). Pure types and constants.
 *
 * Two rules every implementation keeps:
 *   - A read that serves a request takes a StoreScope: the files the person
 *     may read, made by lib/source/store/gate.ts on a server (or
 *     `localScope` in a tab). Never a list a client sent.
 *   - A read that could not run says so (`complete: false`, `notSearched`),
 *     never an empty answer that looks whole.
 */

import type { CardRecord, RecordKind, SourceRecord } from "../records/types";

/**
 * Numbers in a card's meaning vector in the card namespace:
 * snowflake-arctic-embed-m-v2.0 makes 768 (lib/text-embed/shared/multilingual.ts).
 * The one place the dimension is fixed; the namespace's schema is
 * `cardMeaningSchema(CARD_MEANING_DIM)`. The store refuses another length in
 * a namespace that holds vectors, and refuses a second vector attribute, so
 * a model of another length takes a new namespace (CARD_NAMESPACE).
 */
export const CARD_MEANING_DIM = 768;

/** What `notSearched` names when the text records were not read. */
export const RECORDS_PASS = "the source store";
/** What `notSearched` names when the card meaning vectors were not read. */
export const MEANINGS_PASS = "card meanings";

// ─── scope ──────────────────────────────────────────────────────────────────

/** One address a person reached a file by. */
export interface ScopeAddress {
	provider: string;
	fileId: string;
	/** Where this address starts on the whole file, in ms (a split upload's part; 0 for a copy). */
	offsetMs: number;
	/** What the person calls it, when the reach set knows. */
	name?: string;
}

/** A stretch of the whole file a person may read: [from, to) in ms; `to` null runs to the end. */
export interface ScopeRange {
	from: number;
	to: number | null;
}

/** One canonical file a read may touch. */
export interface ScopeFile {
	/** canonicalFileKey(canonical): what the store filters on. */
	key: string;
	/** The canonical id (a Local file's own id in a tab). Kept in server memory; no answer carries it. */
	canonical: string;
	/** The reachable addresses, by offset. Never empty. An answer names one of these, never another. */
	addresses: ScopeAddress[];
	/**
	 * Set when the person reaches only some parts of a split file: the
	 * stretches they may read. A record is read only when it lies wholly in
	 * one. Absent: the whole file.
	 */
	ranges?: ScopeRange[];
}

/** A reach source that did not answer in full (lib/media/search/reachable.ts ReachGap). */
export interface ScopeGap {
	source: string;
	how: "failed" | "cut";
	reason: string;
}

/** The files a read may touch. Made only by `sealScope` (scope.ts): the gate on a server, `localScope` in a tab. */
export interface StoreScope {
	readonly files: ReadonlyMap<string, ScopeFile>;
	/** Reach sources that failed or were cut: every answer carries them. */
	readonly gaps: readonly ScopeGap[];
	/** Reach sources the files could not be listed from (reachNotSearched): every answer names them. */
	readonly notSearched: readonly string[];
	/** Files asked for that are not reachable: left out and counted, never named. */
	readonly dropped: number;
	/** The reach set was cut. */
	readonly truncated: boolean;
	/** Reachable addresses no canonical id was made for yet: the store holds nothing of them. */
	readonly unnamed: number;
}

// ─── reads ──────────────────────────────────────────────────────────────────

/** What every read says beside its items. */
export interface ReadNotes {
	/** Every file in scope was read, nothing was skipped and the scope was whole. */
	complete: boolean;
	/** Passes and sources that did not run: the store (held or failed), a reach source that failed. */
	notSearched?: string[];
	/** Why a pass did not run: the breaker's message or the error. */
	why?: string;
	gaps?: ScopeGap[];
	dropped?: number;
	unnamed?: number;
	truncated?: boolean;
	/** More matched than the limit let through. */
	more?: boolean;
}

export interface Read<T> extends ReadNotes {
	items: T[];
}

/**
 * Which words a full-text attribute must hold, as a tree: one of `any`'s
 * words, every part of `all`, or one part of `either`. A word is one the
 * store's tokenizer keeps (text.ts ftsTokens: lower case, whole words); a
 * filter beside the ranking (turbopuffer ContainsAnyToken under And and Or,
 * https://turbopuffer.com/docs/query, read 2026-11-17). No list is empty.
 */
export type WordsFilter = { any: readonly string[] } | { all: readonly WordsFilter[] } | { either: readonly WordsFilter[] };

export interface SearchQuery {
	/** Words searched in what a record says and shows (the `text` attribute). */
	text?: string;
	/** Words searched in a frame's on-screen text (the `screen` attribute). */
	screen?: string;
	/** Words `text` must hold, beside the words it is ranked by. */
	textHas?: WordsFilter;
	/** Words `screen` must hold, beside the words it is ranked by. */
	screenHas?: WordsFilter;
	kinds?: readonly RecordKind[];
	/** The kind within the kind: card kinds, link kinds, a person's source (the `sub` attribute). */
	sub?: readonly string[];
	/** File keys to narrow to inside the scope; one outside it is dropped and counted, never read. */
	files?: readonly string[];
	/** Object and name labels, lower case: any of them. */
	labels?: readonly string[];
	/**
	 * Object and name labels holding one of these anywhere in them, lower case
	 * (turbopuffer Glob `*term*` on `labels`): any of them. A term may not
	 * hold a glob character (`*`, `?`, `[`, `]`, `\`, `{`, `}`).
	 */
	labelsHolding?: readonly string[];
	/** Signpost and person keys (`topic:pricing`, `voice:<file>:1`): any of them. */
	signposts?: readonly string[];
	/** Records overlapping [t0, t1) in ms on the whole file. */
	time?: { t0?: number; t1?: number };
	/** Records overlapping one of these stretches (ms on the whole file); each file must be in scope. */
	within?: ReadonlyArray<{ file: string; t0: number; t1: number }>;
	/** Most hits returned (default 20, at most 10,000). */
	limit?: number;
}

export interface SearchHit {
	record: SourceRecord;
	/** BM25 score for a word search; null for a listing. */
	score: number | null;
}

/** A read of one file: request-serving reads name their scope, writers and jobs say they are internal. */
export type FileReadAccess = { scope: StoreScope; internal?: undefined } | { internal: true; scope?: undefined };

export interface FileRecordsOptions {
	kinds?: readonly RecordKind[];
	/** Records overlapping [t0, t1) in ms on the whole file. */
	t0?: number;
	t1?: number;
}

/**
 * The end of the id of a spoken card's second vector, made from its sentence
 * alone. Its first is made from the ready text, which adds what is seen
 * while it runs; a plain paraphrase of the words scores about 0.08 lower
 * against that (measured 2026-12-22 on 525 cards), so both are kept and a
 * search takes the higher.
 */
export const OWN_VECTOR_SUFFIX = "~own";

export interface CardVectorIn {
	card: Pick<CardRecord, "id" | "file" | "card_kind" | "t0_ms" | "t1_ms">;
	/** "own": the vector of the card's sentence alone, kept as a second row (OWN_VECTOR_SUFFIX). */
	part?: "own";
	vector: readonly number[];
	/**
	 * 16 hex: the hash of the text the vector was made from (the card
	 * record's `ready`, lib/source/store/card-vectors.ts), kept beside the
	 * vector as `text_hash` so a card whose text did not change is never
	 * embedded again.
	 */
	textHash?: string;
}

/** What the card namespace holds of one card's vector: the model that made it and the hash of its text (null when written without one). */
export interface CardVectorStamp {
	model: string | null;
	textHash: string | null;
}

export interface VectorQuery {
	/** A query vector of CARD_MEANING_DIM numbers. */
	vector: readonly number[];
	/** The name the vectors were made under: only rows of that name are compared. */
	model: string;
	sub?: readonly string[];
	files?: readonly string[];
	limit?: number;
}

export interface VectorHit {
	/** The card record's id. */
	id: string;
	file: string;
	/** Cosine similarity, 1 - the store's cosine distance. */
	similarity: number;
}

export interface PutResult {
	/** Rows sent, each id once. */
	rows: number;
	requests: number;
	/** Rows written. A row the store already held unchanged is skipped. */
	written: number;
	/** Rows skipped because the store held them unchanged; null when the store did not say. */
	unchanged: number | null;
}

export interface DeleteResult {
	/** Rows removed, as the store counted them; null when it did not say. */
	deleted: number | null;
}

export interface SourceStore {
	readonly backend: "turbopuffer" | "bundle";
	/** Validate and write records; a record written again unchanged is a no-op. */
	putRecords(records: readonly SourceRecord[]): Promise<PutResult>;
	/** One file's records (by its key or canonical id) in id order, kinds and time optional. */
	fileRecords(file: string, opts: FileRecordsOptions & FileReadAccess): Promise<Read<SourceRecord>>;
	/** Records by id, each in scope; unknown ids are left out. */
	recordsById(scope: StoreScope, ids: readonly string[]): Promise<Read<SourceRecord>>;
	/** The ids of a file's records of one kind, for resume. Throws when the store cannot answer. Writers only. */
	existingIds(file: string, kind: RecordKind): Promise<Set<string>>;
	/** Word search over the text namespace with its filters; without words, a listing in id order. */
	search(scope: StoreScope, query: SearchQuery): Promise<Read<SearchHit>>;
	/** Remove every record of a file (key or canonical id), card meaning vectors included. */
	deleteFileRecords(file: string): Promise<DeleteResult>;
	/**
	 * Remove these records of a file (key or canonical id) by id, and a card's
	 * meaning vector with its card: what a rebuild no longer makes. An id of
	 * another file is left alone. Writers only.
	 */
	deleteRecords(file: string, ids: readonly string[]): Promise<DeleteResult>;
	/** One meaning vector per card, under the card's id. */
	putCardVectors(rows: readonly CardVectorIn[], model: string): Promise<PutResult>;
	/**
	 * The meaning vectors a file (key or canonical id) has, by card id: the
	 * model and text hash of each, never the numbers. Read with strong
	 * consistency. Throws when the store cannot answer. Writers only.
	 */
	cardVectorStamps(file: string): Promise<Map<string, CardVectorStamp>>;
	/** The nearest cards to a vector, in scope. */
	searchCardVectors(scope: StoreScope, query: VectorQuery): Promise<Read<VectorHit>>;
}

/** A write the store refused before sending: a record or vector the shape rules or limits refuse. */
export class StoreWriteError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreWriteError";
	}
}

/** A read handed something that is not a sealed scope, or a file outside it. */
export class StoreScopeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreScopeError";
	}
}
