/**
 * Where the records live in turbopuffer, as data, and a record's row there.
 *
 * D0 found that a namespace with a vector column refuses any record without
 * that vector, so records split by whether they carry one:
 *   - source-text-v1: every record kind of this module, none with a vector.
 *     Word search on `text` (and on a frame's on-screen `screen`); filters
 *     on file, kind, the kind within the kind (`sub`), time, rules, model,
 *     language, signpost keys and labels. One query by file and time
 *     returns everything in a range (D6a evidenceIn).
 *   - source-card-v2: one meaning vector per card, under the card record's
 *     id; the dimension is a parameter (CARD_MEANING_DIM fixes it). A card
 *     record exists before its vector does. v1 held the 384-number vectors
 *     of the first model for a day (2026-12-18); the store lets a namespace
 *     keep one vector length, so the 768-number model took a new name and
 *     nothing reads or writes v1.
 *   - the six namespaces of look.ts and people.ts, as they are: look
 *     windows, face and appearance detections, face and appearance people,
 *     voice faces. Records point into them: a frame's face by its row id, a
 *     person by `${file}:p:${cluster}` or `${file}:s:${voice}`.
 * The names of the existing ones are copied here rather than imported, so
 * this module never loads the store client; a test holds them equal.
 *
 * A row: the address and the filters as attributes, everything else as
 * one JSON string `body` (no index; up to 8 MiB). The store has no object
 * type (STORE_DOCS.schema), and a part list (words, faces) is read whole.
 */

import type { CardRecord, RecordKind, SourceRecord } from "./types";

export const TEXT_NAMESPACE = "source-text-v1";
export const CARD_NAMESPACE = "source-card-v2";

/** The turbopuffer pages this plan relies on (read 2026-11-16). */
export const STORE_DOCS = Object.freeze({
	/** Types (string, int, float, []string, [N]f16; no object type), filterable defaults, full_text_search (string and []string only, turns filterable off), in-place changes of filterable and full_text_search. */
	schema: "https://turbopuffer.com/docs/schema",
	/** id 64 bytes, value 8 MiB, document 64 MiB, filterable value 4 KiB, 1,024 attribute names of 128 bytes, 10k rows a query, 16 queries a request. */
	limits: "https://turbopuffer.com/docs/limits",
	/** upsert_rows, patch_rows, delete_by_filter, upsert_condition (insert-if-absent: ["id", "Eq", null]), one id once per request. */
	write: "https://turbopuffer.com/docs/write",
	/** filters, rank_by BM25 and ANN, aggregate_by and group_by, multi-query. */
	query: "https://turbopuffer.com/docs/query",
	/** BM25 settings (tokenizer, language, stemming, stopwords). */
	fts: "https://turbopuffer.com/docs/fts",
});

/** The store's limits this design is checked against (validate.ts checkRecords). */
export const STORE_LIMITS = Object.freeze({
	idBytes: 64,
	valueBytes: 8 * 1024 * 1024,
	recordBytes: 64 * 1024 * 1024,
	filterableValueBytes: 4 * 1024,
	attributeNames: 1024,
	attributeNameBytes: 128,
	rowsPerQuery: 10_000,
	queriesPerRequest: 16,
	/** Ours (lib/source/store/turbopuffer.ts STORE_WRITE_ROWS); a request may carry 512 MB. */
	writeRows: 2000,
});

/** The text namespace's schema. Full-text attributes are not filterable (the store's default for them). */
export const TEXT_SCHEMA = Object.freeze({
	file: { type: "string" },
	canonical: { type: "string", filterable: false },
	kind: { type: "string" },
	shape: { type: "int", filterable: false },
	t0_ms: { type: "int" },
	t1_ms: { type: "int" },
	rules: { type: "string" },
	model: { type: "string" },
	confidence: { type: "float" },
	language: { type: "string" },
	stamp: { type: "string", filterable: false },
	/** The kind within the kind: a card's kind, a link's, a signpost's, a person's source, an idea's method. */
	sub: { type: "string" },
	/** Signpost keys `${kind}:${key}` (cards, signposts), a voice's or person's key (segments, frames, people). */
	keys: { type: "[]string" },
	/** Object and name labels (frames), the file's labels. */
	labels: { type: "[]string" },
	/** D0 measured word search with the defaults; stemming and stop words can be turned on in place (an index rebuild). */
	text: { type: "string", full_text_search: true },
	/** A frame's on-screen text, searched apart from what is said and seen. */
	screen: { type: "string", full_text_search: true },
	body: { type: "string", filterable: false },
});

export type TextAttribute = keyof typeof TEXT_SCHEMA;

/** The text namespace's attributes a query can filter on. */
export const TEXT_FILTERS: readonly TextAttribute[] = (Object.keys(TEXT_SCHEMA) as TextAttribute[]).filter((k) => {
	const spec = TEXT_SCHEMA[k] as { filterable?: boolean; full_text_search?: unknown };
	return spec.filterable !== false && !spec.full_text_search;
});

/** The card namespace's schema for meaning vectors of `dim` numbers (16-bit, as the look windows). */
export function cardMeaningSchema(dim: number) {
	if (!Number.isInteger(dim) || dim <= 0 || dim > 10_752) throw new Error(`a card meaning vector needs 1 to 10752 numbers, not ${dim}`);
	return {
		file: { type: "string" },
		sub: { type: "string" },
		t0_ms: { type: "int" },
		t1_ms: { type: "int" },
		model: { type: "string" },
		meaning: { type: `[${dim}]f16`, ann: true },
	} as const;
}

/** A card's meaning vector as a row of the card namespace: the card record's id, so the two join. */
export function cardMeaningRow(card: Pick<CardRecord, "id" | "file" | "card_kind" | "t0_ms" | "t1_ms">, vector: readonly number[], model: string): StoreRowOut {
	if (!model.trim()) throw new Error("a card meaning vector names its model");
	if (!vector.length || !vector.every(Number.isFinite)) throw new Error("a card meaning vector needs finite numbers");
	return { id: card.id, file: card.file, sub: card.card_kind, t0_ms: card.t0_ms, t1_ms: card.t1_ms, model, meaning: [...vector] };
}

export interface NamespacePlan {
	name: string;
	/** new: this module's; reserved: planned, empty until its writer exists; existing: written today. */
	status: "new" | "reserved" | "existing";
	holds: string;
	/** The record kinds in it (the text namespace). */
	kinds?: readonly RecordKind[];
	/** The schema, or for an existing namespace the module that declares it. */
	schema: Readonly<Record<string, unknown>> | string;
	vector?: { attribute: string; dim: number | "parameter"; type: "f16"; metric: "cosine_distance" };
	id: string;
	filters: readonly string[];
	search: readonly string[];
	/** Who writes it today, or which plan step will. */
	writer: string;
}

export const NAMESPACE_PLAN: readonly NamespacePlan[] = Object.freeze([
	{
		name: TEXT_NAMESPACE,
		status: "new",
		holds: "every record of lib/source/store/records: file, chapter, segment, frame, person, card, signpost, link, idea",
		kinds: ["file", "chapter", "segment", "frame", "person", "card", "signpost", "link", "idea"],
		schema: TEXT_SCHEMA,
		id: "<file>:<code>[:<t0>[-<t1>]][:<tag>] (ids.ts)",
		filters: TEXT_FILTERS,
		search: ["text", "screen"],
		writer: "D2 dual write (none yet)",
	},
	{
		name: CARD_NAMESPACE,
		status: "reserved",
		holds: "one meaning vector per card, id = the card record's id",
		schema: "cardMeaningSchema(dim)",
		vector: { attribute: "meaning", dim: "parameter", type: "f16", metric: "cosine_distance" },
		id: "the card record's id",
		filters: ["file", "sub", "t0_ms", "t1_ms", "model"],
		search: [],
		writer: "G2 embed_cards (not built)",
	},
	{
		name: "source-look-clip-v1",
		status: "existing",
		holds: "CLIP look windows",
		schema: "lib/source/store/look.ts LOOK_SCHEMA",
		vector: { attribute: "look", dim: 512, type: "f16", metric: "cosine_distance" },
		id: "<file>:w:<t0_ms>",
		filters: ["file", "model", "t0_ms", "t1_ms"],
		search: [],
		writer: "lib/source/vision/segments.ts through look.ts putLookWindows",
	},
	{
		name: "source-face-v1",
		status: "existing",
		holds: "face detections (a frame's face names its row id)",
		schema: "lib/source/store/people.ts detectionSchema('face')",
		vector: { attribute: "v", dim: 512, type: "f16", metric: "cosine_distance" },
		id: "<file>:<row id without dashes>",
		filters: ["file", "model", "t_ms"],
		search: [],
		writer: "lib/source/vision/persist.ts through people.ts putDetections",
	},
	{
		name: "source-appearance-v1",
		status: "existing",
		holds: "whole-person look detections",
		schema: "lib/source/store/people.ts detectionSchema('appearance')",
		vector: { attribute: "v", dim: 384, type: "f16", metric: "cosine_distance" },
		id: "<file>:<row id without dashes>",
		filters: ["file", "model", "t_ms"],
		search: [],
		writer: "lib/source/vision/persist.ts through people.ts putDetections",
	},
	{
		name: "source-face-people-v1",
		status: "existing",
		holds: "one face person per file (a cluster's mean); a person record points here",
		schema: "lib/source/store/people.ts personSchema('face')",
		vector: { attribute: "v", dim: 512, type: "f16", metric: "cosine_distance" },
		id: "<file>:p:<cluster>",
		filters: ["file", "model", "t_ms", "cluster"],
		search: [],
		writer: "lib/source/vision/persist.ts rematchUserFiles through people.ts putPeople",
	},
	{
		name: "source-appearance-people-v1",
		status: "existing",
		holds: "one look person per file (a cluster's mean)",
		schema: "lib/source/store/people.ts personSchema('appearance')",
		vector: { attribute: "v", dim: 384, type: "f16", metric: "cosine_distance" },
		id: "<file>:p:<cluster>",
		filters: ["file", "model", "t_ms", "cluster"],
		search: [],
		writer: "lib/source/vision/persist.ts rematchUserFiles through people.ts putPeople",
	},
	{
		name: "source-speaker-v1",
		status: "existing",
		holds: "each voice's face vector; a voice person record points here",
		schema: "lib/source/store/people.ts speakerSchema()",
		vector: { attribute: "v", dim: 512, type: "f16", metric: "cosine_distance" },
		id: "<file>:s:<voice>",
		filters: ["file", "model", "speaker"],
		search: [],
		writer: "lib/source/vision/speakers.ts through people.ts putSpeakers",
	},
] satisfies NamespacePlan[]);

/** A row as a namespace takes it. */
export type StoreRowOut = Record<string, unknown> & { id: string };

/** The record field that becomes `sub`, per kind. */
const SUB_FIELD: Partial<Record<RecordKind, string>> = { card: "card_kind", link: "link_kind", signpost: "post_kind", person: "source", idea: "method" };
/** The kinds whose `keys` and `labels` fields are lists the record always has (an empty one is no attribute). */
const KEY_KINDS = new Set<RecordKind>(["segment", "frame", "person", "card", "signpost"]);
const LABEL_KINDS = new Set<RecordKind>(["frame", "file"]);
const ATTRIBUTES = ["id", "file", "canonical", "kind", "shape", "t0_ms", "t1_ms", "rules", "model", "confidence", "language", "stamp", "text"] as const;

/** A record as its row in the text namespace. */
export function toStoreRow(record: SourceRecord): StoreRowOut {
	const rest: Record<string, unknown> = { ...record };
	const row: Record<string, unknown> = { id: record.id };
	for (const key of ATTRIBUTES) {
		if (rest[key] !== undefined) row[key] = rest[key];
		delete rest[key];
	}
	const sub = SUB_FIELD[record.kind];
	if (sub) {
		row.sub = rest[sub];
		delete rest[sub];
	}
	if (KEY_KINDS.has(record.kind)) {
		const keys = rest.keys as string[];
		if (keys.length) row.keys = keys;
		delete rest.keys;
	}
	if (LABEL_KINDS.has(record.kind)) {
		const labels = rest.labels as string[];
		if (labels.length) row.labels = labels;
		delete rest.labels;
	}
	if (record.kind === "frame") {
		if (record.screen) row.screen = record.screen;
		delete rest.screen;
	}
	row.body = JSON.stringify(rest);
	return row as StoreRowOut;
}

/** A text namespace row back as its record. */
export function fromStoreRow(row: Record<string, unknown>): SourceRecord {
	const kind = row.kind as RecordKind;
	const body = typeof row.body === "string" && row.body ? (JSON.parse(row.body) as Record<string, unknown>) : {};
	const out: Record<string, unknown> = {};
	for (const key of ATTRIBUTES) if (row[key] !== undefined && row[key] !== null) out[key] = row[key];
	const sub = SUB_FIELD[kind];
	if (sub && row.sub !== undefined && row.sub !== null) out[sub] = row.sub;
	if (KEY_KINDS.has(kind)) out.keys = Array.isArray(row.keys) ? row.keys : [];
	if (LABEL_KINDS.has(kind)) out.labels = Array.isArray(row.labels) ? row.labels : [];
	if (kind === "frame") out.screen = typeof row.screen === "string" ? row.screen : "";
	return { ...body, ...out } as unknown as SourceRecord;
}
