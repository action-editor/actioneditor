/**
 * Face (AuraFace, 512 numbers) and appearance (DINOv2, 384) vectors in the
 * source store. Postgres keeps one row per detection with its time, box and
 * voice and no vector (`source_face_embeddings`, `source_appearance_embeddings`:
 * what the previewer reads); the vectors are written, matched and read back
 * here. Nothing here walks a vector index in the database, which was the
 * largest share of its disk reads.
 *
 * Two namespaces per kind:
 *  - detections: one record per saved row, named by the file's hash and the
 *    row's id. Written before the rows, and a refused write fails the save.
 *  - people: one record per person per file (the mean of a cluster of that
 *    file's detections). Matching one file against a user's other files is a
 *    search of these few records, not a read of every detection.
 *
 * And one namespace for who is talking (`source-speaker-v1`): one record per
 * voice per file, the face whose mouth moved while that voice talked.
 * `source_speakers` keeps the voice's talk time, clips and votes, and no
 * vector.
 *
 * Searches here are exact (kNN under a file filter), not approximate: a face
 * is given a voice or not by a fixed likeness, and a missed neighbour would
 * leave it without one.
 *
 * As with the look-alike windows, a record names its file by a hash only: no
 * file id, name, URL or account id is sent.
 */

import { fanOut, fanOutExisting } from "./fan-out";
import { FACE_MODEL } from "@/lib/source/vision/shared/models";
import { storeFileKey } from "./look";
import { STORE_MAX_ROWS, STORE_WRITE_ROWS, type StoreFetch, type StoreRow, storeQuery, storeRequest, storeUpsert } from "./turbopuffer";

export type PeopleKind = "face" | "appearance";

type Env = Record<string, string | undefined>;
/**
 * `failFast: false` sends a read while the store's breaker holds reads
 * (lib/source/store/turbopuffer.ts): for a read a save depends on, which
 * would otherwise be skipped. Writes are always sent.
 */
type StoreOpts = { env?: Env; fetch?: StoreFetch; failFast?: boolean };
type FileRef = { provider: string; fileId: string };

export const PEOPLE_DIM: Record<PeopleKind, number> = { face: 512, appearance: 384 };
/** The model a record is saved under when the writer names none. */
export const PEOPLE_MODEL: Record<PeopleKind, string> = { face: FACE_MODEL, appearance: "dinov2_small" };
/**
 * What made a record's vector: the model it names, or the kind's
 * PEOPLE_MODEL when it names none, as a write that names none saves it
 * (putDetections, putPeople). Every face record in the store names its model.
 */
const modelOf = (kind: PeopleKind, said: unknown): string => (typeof said === "string" && said ? said : PEOPLE_MODEL[kind]);
export const DETECTION_NAMESPACE: Record<PeopleKind, string> = {
	face: "source-face-v1",
	appearance: "source-appearance-v1",
};
export const PERSON_NAMESPACE: Record<PeopleKind, string> = {
	face: "source-face-people-v1",
	appearance: "source-appearance-people-v1",
};

/** Declared on every write: the first one makes the namespace. Vectors are kept at 16 bits. */
export function detectionSchema(kind: PeopleKind) {
	return {
		file: { type: "string" },
		model: { type: "string" },
		t_ms: { type: "int" },
		v: { type: `[${PEOPLE_DIM[kind]}]f16`, ann: true },
	};
}

export function personSchema(kind: PeopleKind) {
	return { ...detectionSchema(kind), cluster: { type: "int" }, n: { type: "int" } };
}

const toMs = (sec: unknown) => Math.round((Number(sec) || 0) * 1000);
const writeExtra = (schema: unknown) => ({ distance_metric: "cosine_distance", schema });
const whole = (v: unknown, dim: number): v is number[] =>
	Array.isArray(v) && v.length === dim && v.every((n) => Number.isFinite(n));

/** A detection's record id: the file's hash and its row's id, so a row and its record name each other. */
export function detectionId(fileKey: string, rowId: string): string {
	return `${fileKey}:${rowId.replace(/-/g, "")}`;
}

/** The row id inside a detection's record id, dashed as Postgres prints it. */
export function rowIdOf(recordId: string): string {
	const hex = recordId.slice(recordId.indexOf(":") + 1);
	return hex.length === 32
		? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
		: hex;
}

export interface Detection {
	/** The Postgres row's id. */
	id: string;
	tSec: number;
	embedding: number[];
}

/** Times named in one delete; a chunk has a few dozen, a whole-file save thousands. */
const TIMES_PER_DELETE = 500;

/**
 * Write a file's detections, first removing the records at `clearSec` (the
 * stills this save writes again, as the rows at those times are removed).
 * The removal and the first write are one request, applied in that order.
 * Throws when the store refuses.
 */
async function putDetectionsHere(
	kind: PeopleKind,
	file: FileRef,
	rows: Detection[],
	clearSec: number[],
	opts: StoreOpts & {
		model?: string;
		/** Remove only the records `model` made at `clearSec`; another model's stay (a face re-index, lib/source/vision/face-reindex.ts). */
		clearOnlyModel?: boolean;
	} = {},
): Promise<{ rows: number; requests: number }> {
	const model = opts.model || PEOPLE_MODEL[kind];
	const key = await storeFileKey(file.provider, file.fileId);
	const records: StoreRow[] = [];
	for (const r of rows) {
		if (!whole(r.embedding, PEOPLE_DIM[kind]) || !r.id) continue;
		records.push({ id: detectionId(key, r.id), file: key, model, t_ms: toMs(r.tSec), v: r.embedding });
	}
	const times = [...new Set(clearSec.map(toMs))];
	const namespace = DETECTION_NAMESPACE[kind];
	const extra = writeExtra(detectionSchema(kind));
	let requests = 0;
	const deletes: unknown[] = [];
	const sameModel = opts.clearOnlyModel ? [["model", "Eq", model]] : [];
	for (let i = 0; i < times.length; i += TIMES_PER_DELETE) {
		deletes.push(["And", [["file", "Eq", key], ["t_ms", "In", times.slice(i, i + TIMES_PER_DELETE)], ...sameModel]]);
	}
	const writes: StoreRow[][] = [];
	for (let i = 0; i < records.length; i += STORE_WRITE_ROWS) writes.push(records.slice(i, i + STORE_WRITE_ROWS));
	// Every removal goes before any write; the last removal carries the first write.
	for (let i = 0; i < deletes.length - (writes.length ? 1 : 0); i++) {
		await removeOnly(namespace, { delete_by_filter: deletes[i], ...extra }, opts);
		requests += 1;
	}
	for (let i = 0; i < writes.length; i++) {
		const first = i === 0 && deletes.length ? { delete_by_filter: deletes[deletes.length - 1] } : {};
		await storeRequest(namespace, "", { ...first, upsert_rows: writes[i], ...extra }, opts);
		requests += 1;
	}
	return { rows: records.length, requests };
}

/** Remove everything the store holds of a file for this kind: its detections and its people. */
async function clearFilePeopleHere(kind: PeopleKind, file: FileRef, opts: StoreOpts = {}): Promise<void> {
	const key = await storeFileKey(file.provider, file.fileId);
	for (const [namespace, schema] of [
		[DETECTION_NAMESPACE[kind], detectionSchema(kind)],
		[PERSON_NAMESPACE[kind], personSchema(kind)],
	] as const) {
		await removeOnly(namespace, { delete_by_filter: ["file", "Eq", key], ...writeExtra(schema) }, opts);
	}
}

/** A removal with nothing to write: a namespace nothing was written to yet (404) has nothing to remove. */
async function removeOnly(namespace: string, body: Record<string, unknown>, opts: StoreOpts): Promise<void> {
	try {
		await storeRequest(namespace, "", body, opts);
	} catch (e) {
		if (e instanceof Error && / 404: /.test(e.message)) return;
		throw e;
	}
}

export interface StoredDetection {
	/** The Postgres row's id. */
	rowId: string;
	tSec: number;
	embedding: number[];
	/** What made the vector. */
	model: string;
}

/** Rows in one read with vectors: 512 numbers a row as JSON. */
const VECTOR_PAGE = 500;

/** A file's detections with their vectors, in time order; at most `max`, spread evenly over the file when it has more. */
export async function readDetections(kind: PeopleKind, file: FileRef, max: number, opts: StoreOpts = {}): Promise<StoredDetection[]> {
	const key = await storeFileKey(file.provider, file.fileId);
	const namespace = DETECTION_NAMESPACE[kind];
	// Ids first (small), so a long file is thinned before any vector is read.
	const ids: string[] = [];
	for (let after = ""; ; ) {
		const [rows] = await storeQuery(
			namespace,
			[
				{
					rank_by: ["id", "asc"],
					filters: after ? ["And", [["file", "Eq", key], ["id", "Gt", after]]] : ["file", "Eq", key],
					limit: STORE_MAX_ROWS,
				},
			],
			opts,
		);
		for (const r of rows) ids.push(String(r.id));
		if (rows.length < STORE_MAX_ROWS) break;
		after = ids[ids.length - 1];
	}
	const step = Math.max(1, ids.length / Math.max(1, max));
	const picked: string[] = [];
	for (let i = 0; i < ids.length && picked.length < max; i += step) picked.push(ids[Math.floor(i)]);
	const out: StoredDetection[] = [];
	for (let i = 0; i < picked.length; i += VECTOR_PAGE) {
		const [rows] = await storeQuery(
			namespace,
			[
				{
					rank_by: ["id", "asc"],
					filters: ["And", [["file", "Eq", key], ["id", "In", picked.slice(i, i + VECTOR_PAGE)]]],
					limit: VECTOR_PAGE,
					include_attributes: ["t_ms", "v", "model"],
				},
			],
			opts,
		);
		for (const r of rows) {
			if (whole(r.v, PEOPLE_DIM[kind])) out.push({ rowId: rowIdOf(String(r.id)), tSec: Number(r.t_ms) / 1000, embedding: r.v, model: modelOf(kind, r.model) });
		}
	}
	return out.sort((a, b) => a.tSec - b.tSec);
}

/** How many records a namespace holds of a file; none when nothing was written to it yet. */
async function countFileRecords(namespace: string, file: FileRef, opts: StoreOpts): Promise<number> {
	const key = await storeFileKey(file.provider, file.fileId);
	const { json } = await storeRequest(namespace, "/query", { aggregate_by: { n: ["Count"] }, filters: ["file", "Eq", key] }, opts).catch((e) => {
		if (e instanceof Error && / 404: /.test(e.message)) return { json: {} as Record<string, unknown> };
		throw e;
	});
	return Number((json.aggregations as { n?: number } | undefined)?.n) || 0;
}

/** How many detections the store holds of a file. */
export async function countDetections(kind: PeopleKind, file: FileRef, opts: StoreOpts = {}): Promise<number> {
	return countFileRecords(DETECTION_NAMESPACE[kind], file, opts);
}

/**
 * Every detection the store holds of a file, as its row id and the model that
 * made it (modelOf), without vectors. None for a namespace nothing was
 * written to yet.
 */
export async function listDetectionModels(kind: PeopleKind, file: FileRef, opts: StoreOpts = {}): Promise<Array<{ rowId: string; model: string }>> {
	const key = await storeFileKey(file.provider, file.fileId);
	const out: Array<{ rowId: string; model: string }> = [];
	for (let after = ""; ; ) {
		const [rows] = await storeQuery(
			DETECTION_NAMESPACE[kind],
			[
				{
					rank_by: ["id", "asc"],
					filters: after ? ["And", [["file", "Eq", key], ["id", "Gt", after]]] : ["file", "Eq", key],
					limit: STORE_MAX_ROWS,
					include_attributes: ["model"],
				},
			],
			opts,
		);
		for (const r of rows) out.push({ rowId: rowIdOf(String(r.id)), model: modelOf(kind, r.model) });
		if (rows.length < STORE_MAX_ROWS) break;
		after = String(rows[rows.length - 1].id);
	}
	return out;
}

/** Row ids named in one removal. */
const IDS_PER_DELETE = 500;

/** Remove these detections of a file, by their rows' ids. Throws when the store refuses. */
async function removeDetectionsHere(kind: PeopleKind, file: FileRef, rowIds: string[], opts: StoreOpts = {}): Promise<number> {
	const key = await storeFileKey(file.provider, file.fileId);
	const ids = [...new Set(rowIds.filter(Boolean).map((id) => detectionId(key, id)))];
	for (let i = 0; i < ids.length; i += IDS_PER_DELETE) {
		await removeOnly(
			DETECTION_NAMESPACE[kind],
			{ delete_by_filter: ["And", [["file", "Eq", key], ["id", "In", ids.slice(i, i + IDS_PER_DELETE)]]], ...writeExtra(detectionSchema(kind)) },
			opts,
		);
	}
	return ids.length;
}

/** These detections of a file with their vectors, by their rows' ids; an id the store does not hold is left out. */
export async function readDetectionsById(kind: PeopleKind, file: FileRef, rowIds: string[], opts: StoreOpts = {}): Promise<StoredDetection[]> {
	const key = await storeFileKey(file.provider, file.fileId);
	const ids = [...new Set(rowIds.filter(Boolean).map((id) => detectionId(key, id)))];
	const out: StoredDetection[] = [];
	for (let i = 0; i < ids.length; i += VECTOR_PAGE) {
		const [rows] = await storeQuery(
			DETECTION_NAMESPACE[kind],
			[
				{
					rank_by: ["id", "asc"],
					filters: ["And", [["file", "Eq", key], ["id", "In", ids.slice(i, i + VECTOR_PAGE)]]],
					limit: VECTOR_PAGE,
					include_attributes: ["t_ms", "v", "model"],
				},
			],
			opts,
		);
		for (const r of rows) {
			if (whole(r.v, PEOPLE_DIM[kind])) out.push({ rowId: rowIdOf(String(r.id)), tSec: Number(r.t_ms) / 1000, embedding: r.v, model: modelOf(kind, r.model) });
		}
	}
	return out.sort((a, b) => a.tSec - b.tSec);
}

/**
 * For each vector, the file's detections at least `min` like it (cosine),
 * nearest first, by an exact search. `slices` cuts a long file into
 * stretches of time so no one answer passes the store's row limit; give the
 * file's saved times.
 */
export async function detectionsLike(
	kind: PeopleKind,
	file: FileRef,
	vectors: number[][],
	min: number,
	timesSec: number[],
	opts: StoreOpts = {},
): Promise<Array<Array<{ rowId: string; score: number }>>> {
	const key = await storeFileKey(file.provider, file.fileId);
	const times = [...new Set(timesSec.map(toMs))].sort((a, b) => a - b);
	// Stretches holding at most this many stills; a still seldom has more than a few detections.
	const STILLS = 2000;
	const slices: unknown[][] = [];
	if (times.length <= STILLS) slices.push([]);
	else {
		for (let i = 0; i < times.length; i += STILLS) {
			const last = times[Math.min(times.length, i + STILLS) - 1];
			slices.push([["t_ms", "Gte", times[i]], ["t_ms", "Lte", last]]);
		}
	}
	const queries: Array<Record<string, unknown>> = [];
	for (const v of vectors) {
		if (!whole(v, PEOPLE_DIM[kind])) throw new Error(`a ${(v as unknown[])?.length ?? 0}-d vector cannot search ${PEOPLE_DIM[kind]}-d ${kind} records`);
		for (const slice of slices) {
			queries.push({
				rank_by: ["v", "kNN", v],
				filters: slice.length ? ["And", [["file", "Eq", key], ...slice]] : ["file", "Eq", key],
				limit: STORE_MAX_ROWS,
			});
		}
	}
	const answers = await storeQuery(DETECTION_NAMESPACE[kind], queries, opts);
	return vectors.map((_, i) => {
		const out: Array<{ rowId: string; score: number }> = [];
		for (let s = 0; s < slices.length; s++) {
			for (const r of answers[i * slices.length + s] ?? []) {
				const score = 1 - (Number(r.$dist) || 0);
				if (score >= min) out.push({ rowId: rowIdOf(String(r.id)), score });
			}
		}
		return out.sort((a, b) => b.score - a.score);
	});
}

export interface Person {
	cluster: number;
	/** The first time the person is seen. */
	tSec: number;
	/** How many detections the mean was made from. */
	count: number;
	embedding: number[];
}

/** Replace a file's people with these. Throws when the store refuses. */
async function putPeopleHere(kind: PeopleKind, file: FileRef, people: Person[], opts: StoreOpts & { model?: string } = {}): Promise<number> {
	const key = await storeFileKey(file.provider, file.fileId);
	const records: StoreRow[] = people
		.filter((p) => whole(p.embedding, PEOPLE_DIM[kind]))
		.map((p) => ({
			id: `${key}:p:${p.cluster}`,
			file: key,
			model: opts.model || PEOPLE_MODEL[kind],
			t_ms: toMs(p.tSec),
			cluster: p.cluster,
			n: p.count,
			v: p.embedding,
		}));
	const body: Record<string, unknown> = { delete_by_filter: ["file", "Eq", key], ...writeExtra(personSchema(kind)) };
	if (records.length) {
		await storeRequest(PERSON_NAMESPACE[kind], "", { ...body, upsert_rows: records }, opts);
	} else await removeOnly(PERSON_NAMESPACE[kind], body, opts);
	return records.length;
}

/** A person record as the store holds it, without its vector. */
export interface StoredPerson {
	cluster: number;
	/** The first time the person is seen, in ms on the address. */
	t_ms: number;
	/** Detections the mean was made from. */
	n: number;
	model: string;
}

/**
 * A file's people as their records name them, without vectors, in cluster
 * order; none when nothing was written. What the file's person records in the
 * text namespace are built from (lib/source/store/write.ts).
 */
export async function readPeople(kind: PeopleKind, file: FileRef, opts: StoreOpts = {}): Promise<StoredPerson[]> {
	const key = await storeFileKey(file.provider, file.fileId);
	const out: StoredPerson[] = [];
	for (let after = ""; ; ) {
		const [rows] = await storeQuery(
			PERSON_NAMESPACE[kind],
			[
				{
					rank_by: ["id", "asc"],
					filters: after ? ["And", [["file", "Eq", key], ["id", "Gt", after]]] : ["file", "Eq", key],
					limit: STORE_MAX_ROWS,
					include_attributes: ["cluster", "t_ms", "n", "model"],
				},
			],
			opts,
		);
		for (const r of rows) {
			if (Number.isInteger(r.cluster)) out.push({ cluster: Number(r.cluster), t_ms: Number(r.t_ms) || 0, n: Number(r.n) || 0, model: modelOf(kind, r.model) });
		}
		if (rows.length < STORE_MAX_ROWS) break;
		after = String(rows[rows.length - 1].id);
	}
	return out.sort((a, b) => a.cluster - b.cluster);
}

const inFiles = (keys: string[]): unknown[] => (keys.length === 1 ? ["file", "Eq", keys[0]] : ["file", "In", keys]);

/** Files named in one query's filter; more files run as more queries. */
export const PEOPLE_FILES_PER_QUERY = 400;
/** People returned for one person from one group of files. */
export const PEOPLE_MATCH_LIMIT = 1000;

export interface PersonMatch extends FileRef {
	cluster: number;
	tSec: number;
	/** Cosine similarity, 1 − distance. */
	score: number;
}

/**
 * For each vector, the records of `namespace` at least `min` like it among
 * these files, by an exact search, nearest first: each with its file and the
 * attributes asked for. With `model`, only records that model made.
 */
async function nearestInFiles(
	namespace: string,
	vectors: number[][],
	files: FileRef[],
	min: number,
	ask: { dim: number; what: string; model?: string; limit: number; attributes: string[] },
	opts: StoreOpts,
): Promise<Array<Array<{ file: FileRef; row: Record<string, unknown>; score: number }>>> {
	const byKey = new Map<string, FileRef>();
	for (const f of files) byKey.set(await storeFileKey(f.provider, f.fileId), { provider: f.provider, fileId: f.fileId });
	const keys = [...byKey.keys()];
	if (!keys.length || !vectors.length) return vectors.map(() => []);
	const groups: string[][] = [];
	for (let i = 0; i < keys.length; i += PEOPLE_FILES_PER_QUERY) groups.push(keys.slice(i, i + PEOPLE_FILES_PER_QUERY));
	const queries: Array<Record<string, unknown>> = [];
	for (const v of vectors) {
		if (!whole(v, ask.dim)) throw new Error(`a ${(v as unknown[])?.length ?? 0}-d vector cannot search ${ask.dim}-d ${ask.what} records`);
		for (const some of groups) {
			queries.push({
				rank_by: ["v", "kNN", v],
				filters: typeof ask.model === "string" ? ["And", [inFiles(some), ["model", "Eq", ask.model]]] : inFiles(some),
				limit: ask.limit,
				include_attributes: ["file", ...ask.attributes],
			});
		}
	}
	const answers = await storeQuery(namespace, queries, opts);
	return vectors.map((_, i) => {
		const out: Array<{ file: FileRef; row: Record<string, unknown>; score: number }> = [];
		for (let g = 0; g < groups.length; g++) {
			for (const row of answers[i * groups.length + g] ?? []) {
				const file = byKey.get(String(row.file));
				const score = 1 - (Number(row.$dist) || 0);
				if (!file || score < min) continue;
				out.push({ file, row, score });
			}
		}
		return out.sort((a, b) => b.score - a.score);
	});
}

/**
 * For each vector, the people at least `min` like it among these files
 * (the files the caller may reach), by an exact search. With `model`, only
 * people whose vectors that model made: likeness across two models means
 * nothing.
 */
export async function matchPeople(
	kind: PeopleKind,
	vectors: number[][],
	files: FileRef[],
	min: number,
	opts: StoreOpts & { model?: string } = {},
): Promise<PersonMatch[][]> {
	const found = await nearestInFiles(
		PERSON_NAMESPACE[kind],
		vectors,
		files,
		min,
		{ dim: PEOPLE_DIM[kind], what: kind, model: opts.model || undefined, limit: PEOPLE_MATCH_LIMIT, attributes: ["t_ms", "cluster"] },
		opts,
	);
	return found.map((list) =>
		list.map(({ file, row, score }) => ({ ...file, cluster: Number(row.cluster) || 0, tSec: Number(row.t_ms) / 1000, score })),
	);
}

// ─── Who is talking ──────────────────────────────────────────────────────────

/**
 * Each voice's face: one record per voice per file, named by the file's hash
 * and the voice's number, as `source_speakers` keys its rows (provider, file,
 * voice). The vector is the face whose mouth moved while the voice talked (the
 * face model's 512 numbers), not a voiceprint. `model` is the who-is-talking
 * pass that matched it, as its row names it: voices are compared across files
 * only with voices the same pass matched.
 */
export const SPEAKER_NAMESPACE = "source-speaker-v1";
const SPEAKER_DIM = PEOPLE_DIM.face;

/** Declared on every write: the first one makes the namespace. Vectors are kept at 16 bits. */
export function speakerSchema() {
	return {
		file: { type: "string" },
		model: { type: "string" },
		speaker: { type: "int" },
		v: { type: `[${SPEAKER_DIM}]f16`, ann: true },
	};
}

/** A voice's record id: the file's hash and the voice's number, so a voice saved again replaces its record. */
export function speakerId(fileKey: string, voice: number): string {
	return `${fileKey}:s:${voice}`;
}

export interface SpeakerVector {
	voice: number;
	/** The face whose mouth moved while the voice talked. */
	embedding: number[];
	/** The who-is-talking pass that matched it; "" when its row names none. */
	model: string;
}

const isVoice = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0;

const speakerRecord = (fileKey: string, s: SpeakerVector): StoreRow => ({
	id: speakerId(fileKey, s.voice),
	file: fileKey,
	model: s.model,
	speaker: s.voice,
	v: s.embedding,
});

/**
 * Replace a file's voices in the store with these. The voices it had go in the
 * same request, so a voice a new run no longer finds loses its record. A voice
 * with no whole vector (no face was matched to it) has no record. Throws when
 * the store refuses.
 */
async function putSpeakersHere(
	file: FileRef,
	voices: Array<{ voice: number; embedding: number[] | null }>,
	opts: StoreOpts & { model?: string | null } = {},
): Promise<number> {
	const key = await storeFileKey(file.provider, file.fileId);
	// One write may not name an id twice: the last of a voice wins.
	const byId = new Map<string, StoreRow>();
	for (const s of voices) {
		if (!isVoice(s.voice) || !whole(s.embedding, SPEAKER_DIM)) continue;
		const record = speakerRecord(key, { voice: s.voice, embedding: s.embedding, model: opts.model ?? "" });
		byId.set(record.id, record);
	}
	const records = [...byId.values()];
	const body: Record<string, unknown> = { delete_by_filter: ["file", "Eq", key], ...writeExtra(speakerSchema()) };
	if (records.length) await storeRequest(SPEAKER_NAMESPACE, "", { ...body, upsert_rows: records }, opts);
	else await removeOnly(SPEAKER_NAMESPACE, body, opts);
	return records.length;
}

/**
 * Add voices as their rows saved them before the move, removing nothing: the
 * copy (lib/source/vision/people-copy.ts), many files to a write. Throws when
 * the store refuses.
 */
export async function addSpeakers(voices: Array<FileRef & SpeakerVector>, opts: StoreOpts = {}): Promise<{ rows: number; requests: number }> {
	// By file: each file's voices go to every account that holds that file (./fan-out.ts).
	const byFile = new Map<string, { file: FileRef; records: StoreRow[] }>();
	for (const s of voices) {
		if (!isVoice(s.voice) || !whole(s.embedding, SPEAKER_DIM)) continue;
		const key = await storeFileKey(s.provider, s.fileId);
		const entry = byFile.get(key) ?? { file: { provider: s.provider, fileId: s.fileId }, records: [] };
		entry.records.push(speakerRecord(key, s));
		byFile.set(key, entry);
	}
	const out = { rows: 0, requests: 0 };
	for (const { file, records } of byFile.values()) {
		const done = await fanOut(file, () => storeUpsert(SPEAKER_NAMESPACE, records, writeExtra(speakerSchema()), opts));
		out.rows += done.rows;
		out.requests += done.requests;
	}
	return out;
}

/** A file's voices that have a face, in voice order. */
export async function readSpeakers(file: FileRef, opts: StoreOpts = {}): Promise<SpeakerVector[]> {
	const key = await storeFileKey(file.provider, file.fileId);
	const out: SpeakerVector[] = [];
	for (let after = -1; ; ) {
		const [rows] = await storeQuery(
			SPEAKER_NAMESPACE,
			[
				{
					rank_by: ["speaker", "asc"],
					filters: ["And", [["file", "Eq", key], ["speaker", "Gt", after]]],
					limit: VECTOR_PAGE,
					include_attributes: ["speaker", "model", "v"],
				},
			],
			opts,
		);
		for (const r of rows) {
			if (isVoice(r.speaker) && whole(r.v, SPEAKER_DIM)) out.push({ voice: r.speaker, embedding: r.v, model: String(r.model ?? "") });
		}
		if (rows.length < VECTOR_PAGE) break;
		after = Number(rows[rows.length - 1].speaker);
	}
	return out;
}

/** How many voices of a file the store holds a face for. */
export async function countSpeakers(file: FileRef, opts: StoreOpts = {}): Promise<number> {
	return countFileRecords(SPEAKER_NAMESPACE, file, opts);
}

/** Voices returned for one vector from one group of files. */
export const SPEAKER_MATCH_LIMIT = 1000;

export interface SpeakerMatch extends FileRef {
	voice: number;
	/** Cosine similarity, 1 − distance. */
	score: number;
}

/**
 * For each vector, the voices at least `min` like it among these files (the
 * files the caller may reach), by an exact search, nearest first and at most
 * `limit` of them however many queries the files take. With `model`, only
 * voices that pass matched.
 */
export async function matchSpeakers(
	vectors: number[][],
	files: FileRef[],
	min: number,
	opts: StoreOpts & { model?: string; limit?: number } = {},
): Promise<SpeakerMatch[][]> {
	const limit = Math.max(1, opts.limit ?? SPEAKER_MATCH_LIMIT);
	const found = await nearestInFiles(
		SPEAKER_NAMESPACE,
		vectors,
		files,
		min,
		{ dim: SPEAKER_DIM, what: "speaker", model: opts.model, limit, attributes: ["speaker"] },
		opts,
	);
	return found.map((list) => list.slice(0, limit).map(({ file, row, score }) => ({ ...file, voice: Number(row.speaker), score })));
}

/** `putDetectionsHere` for every account that holds the file, the current person's included (./fan-out.ts). */
export async function putDetections(...a: Parameters<typeof putDetectionsHere>): ReturnType<typeof putDetectionsHere> {
	return fanOut(a[1], () => putDetectionsHere(...a));
}

/** `clearFilePeopleHere` for every account that holds the file (./fan-out.ts). */
export async function clearFilePeople(...a: Parameters<typeof clearFilePeopleHere>): ReturnType<typeof clearFilePeopleHere> {
	let out: Awaited<ReturnType<typeof clearFilePeopleHere>> | undefined;
	await fanOutExisting(a[1], async () => {
		out = await clearFilePeopleHere(...a);
	});
	return out as Awaited<ReturnType<typeof clearFilePeopleHere>>;
}

/** `removeDetectionsHere` for every account that holds the file (./fan-out.ts). */
export async function removeDetections(...a: Parameters<typeof removeDetectionsHere>): ReturnType<typeof removeDetectionsHere> {
	let out: Awaited<ReturnType<typeof removeDetectionsHere>> | undefined;
	await fanOutExisting(a[1], async () => {
		out = await removeDetectionsHere(...a);
	});
	return out as Awaited<ReturnType<typeof removeDetectionsHere>>;
}

/** `putPeopleHere` for every account that holds the file, the current person's included (./fan-out.ts). */
export async function putPeople(...a: Parameters<typeof putPeopleHere>): ReturnType<typeof putPeopleHere> {
	return fanOut(a[1], () => putPeopleHere(...a));
}

/** `putSpeakersHere` for every account that holds the file, the current person's included (./fan-out.ts). */
export async function putSpeakers(...a: Parameters<typeof putSpeakersHere>): ReturnType<typeof putSpeakersHere> {
	return fanOut(a[0], () => putSpeakersHere(...a));
}
