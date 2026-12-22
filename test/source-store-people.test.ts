/**
 * Face, appearance and voice vectors live in the source store
 * (lib/source/store/people.ts): what a save sends, how a voice is given to a
 * face, how a file's people are matched to a user's other files, and how the
 * vectors saved in Postgres before the move are copied over.
 */
import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { storeFileKey } from "../lib/source/store/look";
import {
	clearFilePeople,
	countDetections,
	countSpeakers,
	DETECTION_NAMESPACE,
	detectionId,
	detectionsLike,
	listDetectionModels,
	matchPeople,
	matchSpeakers,
	PEOPLE_FILES_PER_QUERY,
	PEOPLE_MODEL,
	PERSON_NAMESPACE,
	putDetections,
	putPeople,
	putSpeakers,
	readDetections,
	readDetectionsById,
	readPeople,
	readSpeakers,
	rowIdOf,
	SPEAKER_NAMESPACE,
	speakerId,
} from "../lib/source/store/people";
import { isStoreUnavailable, resetStoreBreaker, STORE_BREAKER_FAILURES, storeBreakerStatus, storeQuery, storeRequest } from "../lib/source/store/turbopuffer";
import { labelFaceSpeakers } from "../lib/source/vision/face-speakers";
import {
	linkPipelineEntities,
	oneModel,
	peopleOf,
	persistVisionIndexResult,
	rematchUserFiles,
	type VisionIndexChunk,
	visionChunkWrite,
} from "../lib/source/vision/persist";
import { FACE_MODEL, faceModelNamed, faceModelOf, VISION_INDEX_FILES } from "../lib/source/vision/shared/models";
import type { WorkerFileIndex, WorkerVisionIndexResult } from "../lib/source/vision/types";
import { faceCompareReady, faceStack } from "../workers/ai-image-video/src/similarity.mjs";
import { memoryDb, memoryStore as sharedMemoryStore, vectorAt, withStore } from "./helpers/look-store";

import { schemaColumn, schemaColumns, schemaHasFunction } from "./helpers/schema-sql";


/** The namespaces the store's requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** The helper's store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function memoryStore() {
	const store = sharedMemoryStore();
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const ON = { TURBOPUFFER_API_KEY: "k" };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** A unit vector along one axis: two people are two axes. */
const axis = (dim: number, a: number) => Array.from({ length: dim }, (_, i) => (i === a ? 1 : 0));
/** A vector `cosine` like the person on axis `a`. */
const like = (dim: number, a: number, cosine: number, side = 100) => vectorAt(axis(dim, a), cosine, side);
const pg = (v: number[]) => `[${v.join(",")}]`;
/** A store that fails every request on its side. */
const refuse = async () => new Response("unavailable", { status: 503 });

/**
 * Three reads in a row the store failed: the breaker holds every read after
 * them (lib/source/store/turbopuffer.ts). It is module state, so a test that
 * opens it closes it again with resetStoreBreaker().
 */
async function openBreaker(): Promise<void> {
	resetStoreBreaker();
	for (let i = 0; i < STORE_BREAKER_FAILURES; i++) {
		await assert.rejects(storeQuery("ns", [{ rank_by: ["id", "asc"], limit: 1 }], { env: ON, fetch: refuse }));
	}
	assert.equal(storeBreakerStatus().state, "open");
}

/** What `fn` printed with console.warn. */
async function warnings(fn: () => Promise<unknown>): Promise<string[]> {
	const said: string[] = [];
	const warn = console.warn;
	console.warn = (...args: unknown[]) => {
		said.push(args.map(String).join(" "));
	};
	try {
		await fn();
	} finally {
		console.warn = warn;
	}
	return said;
}

test("a record is named by its file's hash and its row's id, and gives the row id back", async () => {
	const key = await storeFileKey("HighLevel", "f1");
	const id = detectionId(key, uuid(7));
	assert.equal(id, `${key}:${uuid(7).replace(/-/g, "")}`);
	assert.ok(id.length <= 64, "inside the store's id limit");
	assert.equal(rowIdOf(id), uuid(7));
});

test("a save removes the records at its still times and writes the new ones in the same request", async () => {
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const f = { provider: "HighLevel", fileId: "secret-file-id" };
	const first = [0, 1, 2].map((t) => ({ id: uuid(t), tSec: t, embedding: like(512, 0, 0.99, 10 + t) }));
	assert.deepEqual(await putDetections("face", f, first, [0, 1, 2], opts), { rows: 3, requests: 1 });
	// The still at 1 s is made again and now shows two faces; the still at 2 s shows none.
	const again = [
		{ id: uuid(11), tSec: 1, embedding: like(512, 0, 0.98, 20) },
		{ id: uuid(12), tSec: 1, embedding: like(512, 1, 0.98, 21) },
	];
	await putDetections("face", f, again, [1, 2], opts);
	const held = await readDetections("face", f, 100, opts);
	assert.deepEqual(held.map((d) => d.rowId).sort(), [uuid(0), uuid(11), uuid(12)].sort());
	assert.equal(await countDetections("face", f, opts), 3);
	assert.equal(store.requests.filter((r) => r.path === "").length, 2, "one request a save");
	// Each named the account's own namespace, never the shared name.
	assert.ok(sentTo.has(ns(DETECTION_NAMESPACE.face)));
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
	// A still with nothing on it any more: a removal alone, and quiet on a namespace never written to.
	await putDetections("appearance", f, [], [5], opts);
	assert.equal(await countDetections("appearance", f, opts), 0);
	// A vector of the wrong size is left out; nothing names the file but its hash.
	await putDetections("face", f, [{ id: uuid(30), tSec: 9, embedding: [1, 2, 3] }], [9], opts);
	assert.equal(await countDetections("face", f, opts), 3);
	const sent = JSON.stringify(store.requests);
	assert.ok(!sent.includes("secret-file-id") && !sent.includes("HighLevel"));
	// A long file is thinned evenly before any vector is read.
	const many = Array.from({ length: 40 }, (_, i) => ({ id: uuid(100 + i), tSec: 100 + i, embedding: like(512, 2, 0.99, 30 + i) }));
	await putDetections("face", f, many, [], opts);
	const thin = await readDetections("face", f, 10, opts);
	assert.equal(thin.length, 10);
	assert.ok(thin[thin.length - 1].tSec - thin[0].tSec > 20, "from the whole file, not its start");
	await clearFilePeople("face", f, opts);
	assert.equal(await countDetections("face", f, opts), 0);
});

test("the faces like a voice are found exactly, at or above the floor, each with its row id", async () => {
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const f = { provider: "HighLevel", fileId: "f1" };
	const other = { provider: "HighLevel", fileId: "f2" };
	await putDetections(
		"face",
		f,
		[
			{ id: uuid(1), tSec: 1, embedding: like(512, 0, 0.9) },
			{ id: uuid(2), tSec: 2, embedding: like(512, 0, 0.51) },
			{ id: uuid(3), tSec: 3, embedding: like(512, 0, 0.49) },
		],
		[],
		opts,
	);
	await putDetections("face", other, [{ id: uuid(9), tSec: 1, embedding: axis(512, 0) }], [], opts);
	const [found] = await detectionsLike("face", f, [axis(512, 0)], 0.5, [1, 2, 3], opts);
	assert.deepEqual(found.map((x) => x.rowId), [uuid(1), uuid(2)], "nearest first, the one under the floor left out, another file's never");
	const asked = store.requests.at(-1)?.body as { rank_by: unknown[] };
	assert.equal(asked.rank_by[1], "kNN", "an exact search: a missed neighbour would leave a face without its voice");
	// A file with more stills than one answer may hold is asked for in stretches of time.
	const times = Array.from({ length: 4500 }, (_, i) => i);
	await detectionsLike("face", f, [axis(512, 0)], 0.5, times, opts);
	const stretches = (store.requests.at(-1)?.body as { queries: Array<{ filters: [string, unknown[][]] }> }).queries;
	assert.equal(stretches.length, 3);
	assert.deepEqual(stretches[1].filters[1].slice(1), [["t_ms", "Gte", 2_000_000], ["t_ms", "Lte", 3_999_000]]);
	await assert.rejects(detectionsLike("face", f, [[1, 2]], 0.5, [1], opts), /cannot search/);
});

test("a face gets the closest voice it is like, only changed rows are written, and no voices clears the labels", async () => {
	const store = memoryStore();
	const file = { provider: "HighLevel", fileId: "f1" };
	const match = { provider: "HighLevel", provider_file_id: "f1" };
	const db = memoryDb({
		source_vision_index: [{ ...match, speakers_status: "done", speakers_store_at: "2026-11-16T00:00:00Z" }],
		source_face_embeddings: [
			{ id: uuid(1), ...match, t_sec: 1, speaker: null },
			{ id: uuid(2), ...match, t_sec: 2, speaker: 1 },
			{ id: uuid(3), ...match, t_sec: 3, speaker: 0 },
			{ id: uuid(4), ...match, t_sec: 4, speaker: 1 },
			{ id: uuid(5), provider: "HighLevel", provider_file_id: "other", t_sec: 1, speaker: 1 },
		],
		// The rows hold no vector: each voice's face is in the store.
		source_speakers: [
			{ ...match, voice: 0 },
			{ ...match, voice: 1 },
			{ ...match, voice: 2 },
		],
	});
	const client = db.client as SupabaseClient;
	const by = (id: string) => db.tables.source_face_embeddings.find((r) => r.id === id)?.speaker;
	await withStore(store.fetch, async () => {
		// Voice 2 was matched to no face: it has no record.
		await putSpeakers(file, [
			{ voice: 0, embedding: axis(512, 0) },
			{ voice: 1, embedding: axis(512, 1) },
			{ voice: 2, embedding: null },
		]);
		// Row 1 is like both voices, closer to voice 0; row 2 is like voice 1; rows 3 and 4 are like no one.
		let asked: number[][] = [];
		const likeFake = async (_kind: string, _file: unknown, vectors: number[][]) => {
			asked = vectors;
			return [[{ rowId: uuid(1), score: 0.8 }], [{ rowId: uuid(1), score: 0.6 }, { rowId: uuid(2), score: 0.7 }]];
		};
		assert.equal(await labelFaceSpeakers(client, file, 0.5, { like: likeFake as never }), 2);
		assert.deepEqual(asked.map((v) => v.indexOf(1)), [0, 1], "each voice's face, read from the store in voice order");
		assert.deepEqual([by(uuid(1)), by(uuid(2)), by(uuid(3)), by(uuid(4)), by(uuid(5))], [0, 1, null, null, 1]);
		assert.deepEqual(
			db.writes.map((w) => [w.patch?.speaker, w.rows]).sort(),
			[[0, 1], [null, 2]].sort(),
			"row 2 already had its voice: it is not written again",
		);
		// The same again changes nothing.
		db.writes.length = 0;
		await labelFaceSpeakers(client, file, 0.5, { like: likeFake as never });
		assert.equal(db.writes.length, 0);
		// The voices are gone (a new who-is-talking pass found none): the labels go, and the faces are not searched.
		await putSpeakers(file, []);
		let searched = 0;
		const none = await labelFaceSpeakers(client, file, 0.5, {
			like: (async () => {
				searched++;
				return [];
			}) as never,
		});
		assert.equal(none, 0);
		assert.equal(searched, 0);
		assert.deepEqual([by(uuid(1)), by(uuid(2))], [null, null]);
	});
});

test("a voice's record is named by its file's hash and its number, and a save replaces the file's voices in one request", async () => {
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const f = { provider: "HighLevel", fileId: "secret-file-id" };
	const key = await storeFileKey(f.provider, f.fileId);
	assert.equal(speakerId(key, 12), `${key}:s:12`);
	assert.ok(speakerId(key, 2 ** 31 - 1).length <= 64, "inside the store's id limit");
	// Three voices, one matched to no face.
	const first = [
		{ voice: 0, embedding: like(512, 0, 0.99) },
		{ voice: 1, embedding: like(512, 1, 0.99) },
		{ voice: 2, embedding: null },
	];
	assert.equal(await putSpeakers(f, first, { ...opts, model: "pass-a" }), 2);
	assert.deepEqual(
		(await readSpeakers(f, opts)).map((s) => [s.voice, s.model, s.embedding.length]),
		[
			[0, "pass-a", 512],
			[1, "pass-a", 512],
		],
	);
	// Run again: voice 1 is not found any more and voice 3 is new; a voice named twice is written once.
	const writes = () => store.requests.filter((r) => r.path === "").length;
	const before = writes();
	await putSpeakers(
		f,
		[
			{ voice: 0, embedding: like(512, 0, 0.98, 7) },
			{ voice: 3, embedding: like(512, 3, 0.99) },
			{ voice: 3, embedding: like(512, 4, 0.99) },
		],
		{ ...opts, model: "pass-a" },
	);
	assert.equal(writes() - before, 1, "the removal and the write are one request");
	const held = await readSpeakers(f, opts);
	assert.deepEqual(held.map((s) => s.voice), [0, 3]);
	assert.ok(held[1].embedding[4] > 0.9, "the last of a voice named twice wins");
	assert.equal(await countSpeakers(f, opts), 2);
	// A run that matched no voice to a face leaves the file none; quiet on a namespace never written to.
	await putSpeakers(f, [{ voice: 0, embedding: null }], opts);
	assert.equal(await countSpeakers(f, opts), 0);
	await putSpeakers({ provider: "SharedStorage", fileId: "never" }, [], { env: ON, fetch: memoryStore().fetch });
	// Nothing names the file but its hash, and the vectors are kept at 16 bits.
	const sent = JSON.stringify(store.requests);
	assert.ok(!sent.includes("secret-file-id") && !sent.includes("HighLevel"));
	const schema = store.requests.find((r) => r.path === "")?.body.schema as Record<string, unknown>;
	assert.deepEqual(schema.v, { type: "[512]f16", ann: true });
	assert.deepEqual(Object.keys(schema).sort(), ["file", "model", "speaker", "v"]);
});

test("voices are matched across files by an exact search among the named files, only with voices the same pass matched", async () => {
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const b = { provider: "HighLevel", fileId: "b" };
	const c = { provider: "SharedStorage", fileId: "c" };
	const d = { provider: "HighLevel", fileId: "d" };
	await putSpeakers(b, [{ voice: 0, embedding: like(512, 0, 0.8) }, { voice: 1, embedding: like(512, 0, 0.7, 101) }], { ...opts, model: "m" });
	await putSpeakers(c, [{ voice: 2, embedding: like(512, 0, 0.95) }], { ...opts, model: "m" });
	await putSpeakers(d, [{ voice: 0, embedding: axis(512, 0) }], { ...opts, model: "other" });
	const [found, nobody] = await matchSpeakers([axis(512, 0), axis(512, 9)], [b, c, d], 0.75, { ...opts, model: "m" });
	assert.deepEqual(
		found.map((m) => [m.provider, m.fileId, m.voice]),
		[
			["SharedStorage", "c", 2],
			["HighLevel", "b", 0],
		],
		"nearest first, one under the floor left out, another pass's voice never",
	);
	assert.ok(Math.abs(found[0].score - 0.95) < 1e-6);
	assert.deepEqual(nobody, []);
	const asked = store.requests.at(-1)?.body as { queries: Array<{ rank_by: unknown[] }> };
	assert.ok(asked.queries.every((q) => q.rank_by[1] === "kNN"), "an exact search");
	assert.deepEqual((await matchSpeakers([axis(512, 0)], [b], 0.75, { ...opts, model: "m" }))[0].map((m) => m.fileId), ["b"], "only the files named");
	assert.deepEqual((await matchSpeakers([axis(512, 0)], [d], 0.75, opts))[0].map((m) => m.fileId), ["d"], "no pass named: any pass");
	assert.deepEqual((await matchSpeakers([axis(512, 0)], [b, c], 0.75, { ...opts, model: "m", limit: 1 }))[0].map((m) => m.fileId), ["c"]);
	// More files than one query names: still the nearest `limit` across all of them.
	const many = [b, ...Array.from({ length: PEOPLE_FILES_PER_QUERY }, (_, i) => ({ provider: "SharedStorage", fileId: `x${i}` })), c];
	const wide = await matchSpeakers([axis(512, 0)], many, 0.75, { ...opts, model: "m", limit: 1 });
	assert.equal((store.requests.at(-1)?.body as { queries?: unknown[] }).queries?.length, 2, "two queries");
	assert.deepEqual(wide[0].map((m) => m.fileId), ["c"]);
	assert.deepEqual(await matchSpeakers([axis(512, 0)], [], 0.75, opts), [[]]);
	await assert.rejects(matchSpeakers([[1, 2]], [b], 0.75, opts), /cannot search 512-d speaker records/);
});

test("faces are labelled only from the voices in the store; a vector left in a voice's row is never read", async () => {
	const store = memoryStore();
	const file = { provider: "HighLevel", fileId: "old" };
	const match = { provider: "HighLevel", provider_file_id: "old" };
	const db = memoryDb({
		source_vision_index: [{ ...match, status: "done", speakers_status: "running", speakers_store_at: null }],
		source_face_embeddings: [{ id: uuid(1), ...match, t_sec: 1, speaker: null }],
		// A row as a pass saved it before the move: its vector is not read.
		source_speakers: [{ ...match, voice: 0, model: "m", embedding: pg(axis(512, 0)) }],
	});
	const client = db.client as SupabaseClient;
	await withStore(store.fetch, async () => {
		await putDetections("face", file, [{ id: uuid(1), tSec: 1, embedding: like(512, 0, 0.9) }], []);
		assert.equal(await labelFaceSpeakers(client, file, 0.5), 0, "no voice in the store: no label");
		assert.equal(store.records(SPEAKER_NAMESPACE).length, 0, "nothing is copied from the row");
		await putSpeakers(file, [{ voice: 4, embedding: axis(512, 0) }], { model: "m" });
		assert.equal(await labelFaceSpeakers(client, file, 0.5), 1);
		assert.equal(db.tables.source_face_embeddings[0].speaker, 4, "labelled by the stored voice");
	});
});
test("labelling sends its store reads while the breaker holds reads only when a save asks it to, and writes no label when they fail", async () => {
	const store = memoryStore();
	const file = { provider: "HighLevel", fileId: "held" };
	const match = { provider: "HighLevel", provider_file_id: "held" };
	const db = memoryDb({
		source_vision_index: [{ ...match, status: "done", store_at: "2026-11-15T00:00:00Z", speakers_status: "done", speakers_store_at: "2026-11-16T00:00:00Z" }],
		source_face_embeddings: [{ id: uuid(1), ...match, t_sec: 1, speaker: 3 }],
	});
	const client = db.client as SupabaseClient;
	try {
		await withStore(store.fetch, async () => {
			await putSpeakers(file, [{ voice: 0, embedding: axis(512, 0) }]);
			await putDetections("face", file, [{ id: uuid(1), tSec: 1, embedding: like(512, 0, 0.9) }], []);
			await openBreaker();
			const sent = store.requests.length;
			await assert.rejects(labelFaceSpeakers(client, file, 0.5), (e: unknown) => isStoreUnavailable(e));
			assert.equal(store.requests.length, sent, "held: nothing was sent");
			assert.equal(db.tables.source_face_embeddings[0].speaker, 3, "and no label written");
			assert.equal(await labelFaceSpeakers(client, file, 0.5, { failFast: false }), 1);
			assert.equal(db.tables.source_face_embeddings[0].speaker, 0);
		});
		// A store that does not answer fails them anyway, before any label is written.
		resetStoreBreaker();
		db.tables.source_face_embeddings[0].speaker = 3;
		await withStore(refuse, () => assert.rejects(labelFaceSpeakers(client, file, 0.5, { failFast: false }), / 503: /));
		assert.equal(db.tables.source_face_embeddings[0].speaker, 3);
	} finally {
		resetStoreBreaker();
	}
});

test("no voice's face vector is written to or read from Postgres", () => {
	const speakers = read("lib/source/vision/speakers.ts");
	assert.doesNotMatch(speakers, /formatVector|parseVector|embedding: embedding/);
	for (const f of ["lib/source/vision/face-speakers.ts", "lib/clip/links/store.ts"]) {
		assert.doesNotMatch(read(f), /\.from\("source_speakers"\)/, `${f} reads the voices from the store`);
	}
	// Nothing reads the old column: the copy to the store is done and the column is dropped.
	assert.doesNotMatch(read("lib/clip/links/store.ts"), /ensureSpeakersInStore/);
	assert.doesNotMatch(read("lib/source/vision/people-copy.ts"), /\.from\("source_speakers"\)|embedding/);
	// The table keeps no vector; the file's row says when its voices reached the store.
	assert.ok(!schemaColumns("source_speakers").includes("embedding"));
	assert.equal(schemaColumn("source_vision_index", "speakers_store_at"), '"speakers_store_at" timestamp with time zone');
});

test("a file's people are the clusters of its detections, each with its mean, first time and size", () => {
	const rows = [
		{ tSec: 4, embedding: like(512, 0, 0.99, 10) },
		{ tSec: 5, embedding: like(512, 0, 0.98, 11) },
		{ tSec: 9, embedding: like(512, 1, 0.99, 12) },
	];
	const people = peopleOf("face", rows);
	assert.deepEqual(people.map((p) => [p.cluster, p.tSec, p.count]), [[0, 4, 2], [1, 9, 1]]);
	assert.equal(people[0].embedding.length, 512);
});

test("a finished file's people are matched to the user's other files in the store, never by reading every vector", async () => {
	const store = memoryStore();
	const a = { provider: "HighLevel", fileId: "a" };
	const b = { provider: "HighLevel", fileId: "b" };
	const avatar = { provider: "avatar", fileId: "av1::img" };
	const stranger = { provider: "HighLevel", fileId: "someone-elses" };
	const index = (f: { provider: string; fileId: string }, user: string) => ({
		user_id: user,
		provider: f.provider,
		provider_file_id: f.fileId,
		status: "done",
		store_at: "2026-11-15T00:00:00Z",
	});
	const db = memoryDb({
		source_vision_index: [index(a, "u1"), index(b, "u1"), index(avatar, "u1"), index(stranger, "u2")],
		source_character_matches: [{ id: uuid(90), from_provider: "HighLevel", from_file_id: "a", pipeline_id: null, stale: true }],
		source_object_file_matches: [],
	});
	await withStore(store.fetch, async () => {
		// File a shows two people; its detections are in the store, as a save leaves them.
		await putDetections(
			"face",
			a,
			[
				{ id: uuid(1), tSec: 4, embedding: like(512, 0, 0.99, 10) },
				{ id: uuid(2), tSec: 5, embedding: like(512, 0, 0.98, 11) },
				{ id: uuid(3), tSec: 9, embedding: like(512, 1, 0.99, 12) },
			],
			[],
		);
		// The other files' people, as their own finish (or the backfill) saved them.
		await putPeople("face", b, [{ cluster: 0, tSec: 30, count: 6, embedding: like(512, 0, 0.9, 20) }]);
		await putPeople("face", avatar, [{ cluster: 0, tSec: 0, count: 1, embedding: like(512, 1, 0.9, 21) }]);
		await putPeople("face", stranger, [{ cluster: 0, tSec: 1, count: 9, embedding: axis(512, 0) }]);
		await rematchUserFiles(db.client as SupabaseClient, "u1", null, [a]);
	});
	const pairs = db.tables.source_character_matches;
	assert.equal(pairs.some((p) => p.stale), false, "the file's earlier matches are replaced");
	assert.deepEqual(
		pairs.map((p) => [p.from_file_id, p.from_cluster_id, p.to_file_id, p.to_t_sec, p.kind]),
		[["a", 0, "b", 30, "face"]],
		"the same person in the user's other video; a reference photo is never a match's far end, another user's file never named",
	);
	assert.ok(Math.abs((pairs[0].score as number) - 0.9) < 0.02);
	// File a's own people were saved for the next file to match against.
	assert.equal(store.records(PERSON_NAMESPACE.face).length, 5, "two for file a beside the three that were there");
	const reads = store.requests.filter((r) => r.namespace === DETECTION_NAMESPACE.face && r.path === "/query");
	assert.ok(reads.length > 0 && reads.every((r) => JSON.stringify(r.body).includes("Eq")), "only the finished file's detections are read");
});

test("a rematch reads the store while the breaker holds reads; a store or a file list that does not answer leaves the earlier matches", async () => {
	const a = { provider: "HighLevel", fileId: "a" };
	const b = { provider: "HighLevel", fileId: "b" };
	const scene = async () => {
		const store = memoryStore();
		const opts = { env: ON, fetch: store.fetch };
		await putDetections("face", a, [{ id: uuid(1), tSec: 4, embedding: like(512, 0, 0.99, 10) }], [], opts);
		await putPeople("face", b, [{ cluster: 0, tSec: 30, count: 6, embedding: like(512, 0, 0.9, 20) }], opts);
		const db = memoryDb({
			source_vision_index: [a, b].map((f) => ({ user_id: "u1", provider: f.provider, provider_file_id: f.fileId, status: "done", store_at: "2026-11-15T00:00:00Z" })),
			// File a's match from an earlier pass, to a file it no longer matches.
			source_character_matches: [{ id: uuid(90), from_provider: "HighLevel", from_file_id: "a", from_cluster_id: 0, to_provider: "HighLevel", to_file_id: "c", kind: "face", pipeline_id: null }],
			source_object_file_matches: [],
		});
		const matches = () => db.tables.source_character_matches.map((m) => `${m.from_file_id}>${m.to_file_id}`);
		return { store, db, matches };
	};
	try {
		// Searches failed elsewhere on this server and the breaker holds reads: a
		// rematch runs once, when its pass is saved, so its reads are sent anyway.
		const held = await scene();
		await openBreaker();
		await withStore(held.store.fetch, () => rematchUserFiles(held.db.client as SupabaseClient, "u1", null, [a]));
		assert.deepEqual(held.matches(), ["a>b"], "the earlier match replaced by the one found");
		assert.equal(held.store.records(PERSON_NAMESPACE.face).length, 2, "file a's person saved beside file b's");
		assert.equal(storeBreakerStatus().state, "closed", "the store answered, and reads are sent again");

		// The store does not answer: the rematch fails before any match is removed.
		resetStoreBreaker();
		const down = await scene();
		await assert.rejects(
			withStore(refuse, () => rematchUserFiles(down.db.client as SupabaseClient, "u1", null, [a])),
			/ 503: /,
		);
		assert.deepEqual(down.matches(), ["a>c"]);

		// The user's files were not read: a failure, not "no other files", which
		// would remove the file's matches and write none.
		resetStoreBreaker();
		const lost = await scene();
		const client = {
			from: (table: string) => {
				const query = (lost.db.client as { from: (t: string) => Record<string, unknown> }).from(table);
				// The file list is read a page at a time; the page read fails.
				if (table === "source_vision_index") query.range = async () => ({ data: null, error: { message: "canceling statement due to statement timeout" } });
				return query;
			},
		} as unknown as SupabaseClient;
		await assert.rejects(
			withStore(lost.store.fetch, () => rematchUserFiles(client, "u1", null, [a])),
			/statement timeout/,
		);
		assert.deepEqual(lost.matches(), ["a>c"]);
	} finally {
		resetStoreBreaker();
	}
});

test("a rematch writes the new matches before it removes the earlier ones: an insert that fails leaves the earlier matches, a removal that fails leaves both", async () => {
	const a = { provider: "HighLevel", fileId: "a" };
	const b = { provider: "HighLevel", fileId: "b" };
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	await putDetections("face", a, [{ id: uuid(1), tSec: 4, embedding: like(512, 0, 0.99, 10) }], [], opts);
	await putPeople("face", b, [{ cluster: 0, tSec: 30, count: 6, embedding: like(512, 0, 0.9, 20) }], opts);
	const scene = (fail: "insert" | "delete") => {
		const db = memoryDb({
			source_vision_index: [a, b].map((f) => ({ user_id: "u1", provider: f.provider, provider_file_id: f.fileId, status: "done", store_at: "2026-11-15T00:00:00Z" })),
			source_character_matches: [{ id: uuid(90), from_provider: "HighLevel", from_file_id: "a", from_cluster_id: 0, to_provider: "HighLevel", to_file_id: "c", kind: "face", pipeline_id: null }],
			source_object_file_matches: [],
		});
		const refused = async () => ({ data: null, error: { message: "canceling statement due to statement timeout" } });
		const client = {
			from: (table: string) => {
				const query = (db.client as { from: (t: string) => Record<string, unknown> }).from(table);
				if (table === "source_character_matches" && fail === "insert") query.insert = refused;
				if (table === "source_character_matches" && fail === "delete") query.delete = () => ({ in: refused });
				return query;
			},
		} as unknown as SupabaseClient;
		return { client, matches: () => db.tables.source_character_matches.map((m) => `${m.from_file_id}>${m.to_file_id}`).sort() };
	};
	const noInsert = scene("insert");
	await assert.rejects(withStore(store.fetch, () => rematchUserFiles(noInsert.client, "u1", null, [a])), /source_character_matches: canceling statement/);
	assert.deepEqual(noInsert.matches(), ["a>c"], "the earlier match stays");
	const noRemoval = scene("delete");
	await assert.rejects(withStore(store.fetch, () => rematchUserFiles(noRemoval.client, "u1", null, [a])), /source_character_matches: canceling statement/);
	assert.deepEqual(noRemoval.matches(), ["a>b", "a>c"], "the new match beside the earlier one: never fewer than before");
});

test("a pipeline's object is linked to its label in every file the user indexed, past the 1000 rows one read returns, and a failed insert keeps its earlier links", async () => {
	const H = "HighLevel";
	const mine = Array.from({ length: 1200 }, (_, i) => `f${String(i).padStart(4, "0")}`);
	const scene = () =>
		memoryDb({
			source_vision_index: [
				...mine.map((id) => ({ user_id: "u1", provider: H, provider_file_id: id, status: "done" })),
				{ user_id: "u2", provider: H, provider_file_id: "theirs", status: "done" },
			],
			user_objects: [{ id: "obj1", name: "Car" }],
			source_object_tags: [
				{ provider: H, provider_file_id: "f0001", t_sec: 3, score: 0.8, label: "car" },
				{ provider: H, provider_file_id: "f1150", t_sec: 12, score: 0.9, label: "car" },
				{ provider: H, provider_file_id: "f1151", t_sec: 4, score: 0.9, label: "dog" },
				{ provider: H, provider_file_id: "theirs", t_sec: 1, score: 0.9, label: "car" },
			],
			source_object_file_matches: [{ id: uuid(91), object_id: "obj1", coco_label: "car", provider: H, provider_file_id: "gone", t_sec: 1, score: 0.5, pipeline_id: "p1" }],
		});
	/** PostgREST answers one read with 1000 rows at most (max_rows), whatever it asked for. */
	const capped = (db: ReturnType<typeof memoryDb>, failInsert = false) =>
		({
			from: (table: string) => {
				const query = (db.client as { from: (t: string) => Record<string, unknown> }).from(table);
				const then = query.then as (ok: (res: { data: unknown }) => unknown) => Promise<unknown>;
				// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
				query.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
					then((res) => (Array.isArray(res.data) && res.data.length > 1000 ? { ...res, data: res.data.slice(0, 1000) } : res)).then(ok, bad);
				if (failInsert && table === "source_object_file_matches") {
					query.insert = async () => ({ data: null, error: { message: "canceling statement due to statement timeout" } });
				}
				return query;
			},
		}) as unknown as SupabaseClient;
	const linked = (db: ReturnType<typeof memoryDb>) => db.tables.source_object_file_matches.map((r) => `${r.provider_file_id}@${r.t_sec}`).sort();
	const link = (client: SupabaseClient) => linkPipelineEntities({ supabase: client, userId: "u1", pipelineId: "p1", avatarIds: [], objectIds: ["obj1"] });

	const db = scene();
	await link(capped(db));
	assert.deepEqual(linked(db), ["f0001@3", "f1150@12"], "file 1150 is past the first 1000 of the user's files; another user's file is never linked");

	const failed = scene();
	await assert.rejects(link(capped(failed, true)), /source_object_file_matches: canceling statement/);
	assert.deepEqual(linked(failed), ["gone@1"], "the earlier link stays");
});

test("people matched across files come from the people records, among the named files only", async () => {
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const b = { provider: "HighLevel", fileId: "b" };
	const c = { provider: "SharedStorage", fileId: "c" };
	await putPeople("appearance", b, [{ cluster: 2, tSec: 12.5, count: 4, embedding: like(384, 0, 0.8) }], opts);
	await putPeople("appearance", c, [{ cluster: 0, tSec: 1, count: 2, embedding: like(384, 0, 0.95) }], opts);
	const [found, nobody] = await matchPeople("appearance", [axis(384, 0), axis(384, 9)], [b, c], 0.55, opts);
	assert.deepEqual(found.map((m) => [m.provider, m.fileId, m.cluster, m.tSec]), [["SharedStorage", "c", 0, 1], ["HighLevel", "b", 2, 12.5]]);
	assert.deepEqual(nobody, []);
	assert.deepEqual((await matchPeople("appearance", [axis(384, 0)], [b], 0.55, opts))[0].map((m) => m.fileId), ["b"]);
	assert.deepEqual(await matchPeople("appearance", [axis(384, 0)], [], 0.55, opts), [[]]);
	// Saving a file's people again replaces them; saving none removes them.
	await putPeople("appearance", b, [], opts);
	assert.deepEqual((await matchPeople("appearance", [axis(384, 0)], [b], 0.55, opts))[0], []);
});

test("no face or appearance vector is written to or read from Postgres by the code that saves and matches", () => {
	const persist = read("lib/source/vision/persist.ts");
	assert.doesNotMatch(persist, /formatVector|parseVector|rpc\("label_face_speakers"/);
	assert.doesNotMatch(persist, /"provider, provider_file_id, t_sec, embedding"/, "the user's every vector is no longer loaded");
	assert.equal(persist.split("await storeChunkVectors(").length - 1, 2, "the chunk save and the whole-file save");
	const chunk = persist.indexOf("await storeChunkVectors({ provider, fileId }, write);");
	assert.ok(chunk > 0 && chunk < persist.indexOf("if (visionChunkRpcEnabled()) {", chunk), "the store before any row");
	// Nothing reads the old columns: the copy to the store is done and the columns are dropped.
	assert.match(read("lib/source/vision/details.ts"), /FACE_COLUMNS = "t_sec, box, speaker";[\s\S]*APPEARANCE_COLUMNS = "t_sec, box";/);
	assert.doesNotMatch(read("lib/source/vision/face-speakers.ts"), /\.select\("[^"]*embedding[^"]*"\)\s*\.match\(match\)\s*\.order/, "face rows are read without a vector");
	assert.match(read("lib/source/vision/face-speakers.ts"), /\.select\("id, t_sec, speaker"\)/);
	assert.doesNotMatch(read("lib/source/vision/people-copy.ts"), /source_(face|appearance)_embeddings|\.not\("embedding"/);
	for (const table of ["source_face_embeddings", "source_appearance_embeddings", "source_speakers"]) {
		assert.ok(!schemaColumns(table).includes("embedding"), `${table} has no vector column`);
	}
	assert.equal(schemaHasFunction("label_face_speakers"), false);
	assert.equal(schemaColumn("source_vision_index", "store_at"), '"store_at" timestamp with time zone');
	assert.match(read("package.json"), /tsx --test test\/source-store-people\.test\.ts/, "the unit chain runs this file");
});

test("a moved file's records follow its new id in every namespace, and a file never indexed costs no store call", async () => {
	const { moveFileRecords, rekeyMovedFile, FILE_NAMESPACES } = await import("../lib/source/store/rekey");
	const { putLookWindows, readLookWindows } = await import("../lib/source/store/look");
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const before = { provider: "HighLevel", fileId: "old-id" };
	const after = { provider: "HighLevel", fileId: "new-id" };
	const bystander = { provider: "HighLevel", fileId: "other" };
	await putDetections("face", before, [{ id: uuid(1), tSec: 4, embedding: axis(512, 0) }], [], opts);
	await putDetections("face", bystander, [{ id: uuid(2), tSec: 4, embedding: axis(512, 0) }], [], opts);
	await putPeople("face", before, [{ cluster: 0, tSec: 4, count: 1, embedding: axis(512, 0) }], opts);
	await putLookWindows("HighLevel", "old-id", [{ t0: 0, t1: 4, embedding: axis(512, 1) }, { t0: 4, t1: 8, embedding: axis(512, 2) }], opts);
	await putSpeakers(before, [{ voice: 0, embedding: axis(512, 3) }, { voice: 1, embedding: axis(512, 4) }], { ...opts, model: "m" });
	await putSpeakers(bystander, [{ voice: 0, embedding: axis(512, 3) }], { ...opts, model: "m" });
	// The database rows already carry the new id, as replace_storage_ref leaves them.
	const db = memoryDb({
		source_vision_index: [{ provider: "HighLevel", provider_file_id: "new-id" }],
		source_segment_index: [{ provider: "HighLevel", provider_file_id: "new-id" }],
	});
	assert.equal(await rekeyMovedFile(db.client as SupabaseClient, "old-id", "new-id", opts), 6);
	assert.deepEqual((await readDetections("face", after, 10, opts)).map((d) => d.rowId), [uuid(1)], "a detection keeps its row's id");
	assert.equal(await countDetections("face", before, opts), 0);
	assert.equal(await countDetections("face", bystander, opts), 1);
	assert.deepEqual((await readLookWindows({ ...after, vectors: true }, opts)).map((w) => [w.t0, w.embedding?.length]), [[0, 512], [4, 512]]);
	assert.deepEqual(await readLookWindows(before, opts), []);
	assert.deepEqual((await matchPeople("face", [axis(512, 0)], [after], 0.5, opts))[0].map((m) => m.fileId), ["new-id"]);
	assert.deepEqual((await readSpeakers(after, opts)).map((s) => [s.voice, s.model, s.embedding.indexOf(1)]), [[0, "m", 3], [1, "m", 4]], "a voice keeps its number, its pass and its face");
	assert.equal(await countSpeakers(before, opts), 0);
	assert.equal(await countSpeakers(bystander, opts), 1);
	const newKey = await storeFileKey("HighLevel", "new-id");
	assert.ok(store.records("source-look-clip-v1").every((r) => String(r.id).startsWith(`${newKey}:w:`)), "ids are renamed with the file");
	assert.deepEqual(store.records(SPEAKER_NAMESPACE).map((r) => r.id).filter((id) => String(id).startsWith(newKey)).sort(), [speakerId(newKey, 0), speakerId(newKey, 1)]);
	assert.equal(FILE_NAMESPACES.length, 6, "every namespace that holds records by file");
	assert.ok(FILE_NAMESPACES.includes(SPEAKER_NAMESPACE));
	assert.equal(await moveFileRecords("source-face-v1", newKey, newKey, opts), 0);
	const quiet = store.requests.length;
	assert.equal(await rekeyMovedFile(memoryDb({}).client as SupabaseClient, "x", "y", opts), 0);
	assert.equal(store.requests.length, quiet);
	for (const f of ["integrations/highlevel/media-relocate.ts"]) {
		assert.match(read(f), /await rekeyMovedFileQuietly\(supabase, /, f);
	}
});

test("a move made while the breaker holds reads still moves the file's records; one the store cannot take is logged as skipped or failed", async () => {
	const { rekeyMovedFile, rekeyMovedFileQuietly } = await import("../lib/source/store/rekey");
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const before = { provider: "HighLevel", fileId: "old-id" };
	const after = { provider: "HighLevel", fileId: "new-id" };
	await putDetections("face", before, [{ id: uuid(1), tSec: 4, embedding: axis(512, 0) }], [], opts);
	await putSpeakers(before, [{ voice: 0, embedding: axis(512, 3) }], { ...opts, model: "m" });
	// The rows carry the new ids already, as replace_storage_ref leaves them.
	const db = memoryDb({ source_vision_index: ["new-id", "newer-id"].map((id) => ({ provider: "HighLevel", provider_file_id: id })) });
	const supabase = db.client as SupabaseClient;
	try {
		// Its reads are part of a write: skipped, the records would stay under the old id.
		await openBreaker();
		assert.equal(await rekeyMovedFile(supabase, "old-id", "new-id", opts), 2);
		assert.equal(storeBreakerStatus().state, "closed", "the store answered, and reads are sent again");
		assert.equal(await countDetections("face", after, opts), 1);
		assert.equal(await countSpeakers(after, opts), 1);
		assert.equal(await countDetections("face", before, opts), 0);
		assert.equal(await countSpeakers(before, opts), 0);

		// The quiet move, as the callers make it: a server with no store key skips it, a store that fails fails it.
		const key = process.env.TURBOPUFFER_API_KEY;
		delete process.env.TURBOPUFFER_API_KEY;
		try {
			const skipped = await warnings(() => rekeyMovedFileQuietly(supabase, "new-id", "newer-id"));
			assert.equal(skipped.length, 1);
			assert.match(skipped[0], /did not follow it \(skipped \(store unavailable\)\)/);
		} finally {
			if (key === undefined) delete process.env.TURBOPUFFER_API_KEY;
			else process.env.TURBOPUFFER_API_KEY = key;
		}
		const failed = await warnings(() => withStore(refuse, () => rekeyMovedFileQuietly(supabase, "new-id", "newer-id")));
		assert.equal(failed.length, 1);
		assert.match(failed[0], /did not follow it \(failed\).* 503: /);
	} finally {
		resetStoreBreaker();
	}
});

/** A face model other than today's, as an earlier one was: its vectors are never compared with FACE_MODEL's. */
const EARLIER_MODEL = "earlier_face_model";

test("faces made by two models are kept apart: a record says which made it, and a match stays inside one", async () => {
	const store = memoryStore();
	const opts = { env: ON, fetch: store.fetch };
	const before = { provider: "HighLevel", fileId: "before" };
	const after = { provider: "HighLevel", fileId: "after" };
	// The same axis under two models: alike as numbers, and never to be matched.
	await putDetections("face", before, [{ id: uuid(1), tSec: 1, embedding: axis(512, 0) }], [], { ...opts, model: EARLIER_MODEL });
	await putDetections("face", after, [{ id: uuid(2), tSec: 1, embedding: axis(512, 0) }], [], opts);
	assert.deepEqual((await readDetections("face", before, 10, opts)).map((d) => d.model), [EARLIER_MODEL]);
	assert.deepEqual((await readDetections("face", after, 10, opts)).map((d) => d.model), [FACE_MODEL], "a save that names no model is the current one");

	await putPeople("face", before, [{ cluster: 0, tSec: 1, count: 1, embedding: axis(512, 0) }], { ...opts, model: EARLIER_MODEL });
	await putPeople("face", after, [{ cluster: 0, tSec: 1, count: 1, embedding: axis(512, 0) }], { ...opts, model: FACE_MODEL });
	const match = async (model: string) => (await matchPeople("face", [axis(512, 0)], [before, after], 0.5, { ...opts, model }))[0].map((m) => m.fileId);
	assert.deepEqual(await match(FACE_MODEL), ["after"]);
	assert.deepEqual(await match(EARLIER_MODEL), ["before"]);

	// A record that names no model reads as its kind's own in every read (the store holds none such).
	const bare = { provider: "HighLevel", fileId: "bare" };
	const key = await storeFileKey(bare.provider, bare.fileId);
	await storeRequest(DETECTION_NAMESPACE.face, "", { upsert_rows: [{ id: detectionId(key, uuid(3)), file: key, t_ms: 1000, v: axis(512, 0) }] }, opts);
	await storeRequest(DETECTION_NAMESPACE.appearance, "", { upsert_rows: [{ id: detectionId(key, uuid(4)), file: key, t_ms: 1000, v: axis(384, 0) }] }, opts);
	await storeRequest(PERSON_NAMESPACE.face, "", { upsert_rows: [{ id: `${key}:p:0`, file: key, t_ms: 1000, cluster: 0, n: 1, v: axis(512, 0) }] }, opts);
	assert.deepEqual((await readDetections("face", bare, 10, opts)).map((d) => d.model), [FACE_MODEL]);
	assert.deepEqual((await readDetectionsById("face", bare, [uuid(3)], opts)).map((d) => d.model), [FACE_MODEL]);
	assert.deepEqual(await listDetectionModels("face", bare, opts), [{ rowId: uuid(3), model: FACE_MODEL }], "so a face re-index leaves it");
	assert.deepEqual((await readPeople("face", bare, opts)).map((p) => p.model), [FACE_MODEL]);
	assert.deepEqual((await readDetections("appearance", bare, 10, opts)).map((d) => d.model), [PEOPLE_MODEL.appearance]);

	// A file indexed again holds both for a while: the current model's detections are its people.
	const mixed = [
		{ model: EARLIER_MODEL, n: 1 },
		{ model: FACE_MODEL, n: 2 },
		{ model: EARLIER_MODEL, n: 3 },
	];
	assert.deepEqual(oneModel("face", mixed), { model: FACE_MODEL, rows: [{ model: FACE_MODEL, n: 2 }] });
	assert.deepEqual(oneModel("face", [mixed[0], mixed[2]]).model, EARLIER_MODEL);
	assert.equal(oneModel("face", []).model, FACE_MODEL);
});

test("a chunk's faces are written only when its runner names today's face model; one that names none, or another, has them left out and the rest written", () => {
	const box = { x: 10, y: 10, width: 50, height: 60 };
	const face = { tSec: 1, box, embedding: axis(512, 0), frameWidth: 640, frameHeight: 360 };
	const chunk: VisionIndexChunk = {
		provider: "HighLevel",
		fileId: "f",
		// The face at 2 s is on a still nothing else was found on.
		faces: [face, { ...face, tSec: 2 }],
		appearance: [{ tSec: 1, box, embedding: axis(384, 0) }],
		objects: [{ tSec: 3, label: "dog", score: 0.9, box }],
		text: [{ tSec: 4, box, score: 0.9, frameWidth: 640, frameHeight: 360, text: "SALE" }],
	};
	const now = visionChunkWrite("HighLevel", "f", { ...chunk, faceModel: FACE_MODEL });
	assert.deepEqual(now.faces.map((r) => r.model), [FACE_MODEL, FACE_MODEL], "each row names its model");
	assert.deepEqual(now.vectors.faces.map((v) => v.id), now.faces.map((r) => r.id));
	assert.equal(now.facesLeftOut, null);
	assert.deepEqual(now.clear, { stills: [1, 2, 3], text: [4] });
	for (const [said, named] of [
		[undefined, "none"],
		[null, "none"],
		["", "none"],
		[EARLIER_MODEL, `"${EARLIER_MODEL}"`],
		[` ${FACE_MODEL}`, `" ${FACE_MODEL}"`],
	] as const) {
		const write = visionChunkWrite("HighLevel", "f", { ...chunk, faceModel: said } as VisionIndexChunk);
		const why = `faceModel ${JSON.stringify(said)}`;
		assert.deepEqual(write.facesLeftOut, { said: named, count: 2 }, why);
		assert.deepEqual([write.faces, write.vectors.faces], [[], []], why);
		// The rest as with today's model: only the still with nothing but a face is not cleared.
		assert.deepEqual(write.appearance.map((r) => [r.t_sec, r.model]), [[1, "dinov2_small"]], why);
		assert.equal(write.vectors.appearance.length, 1, why);
		assert.deepEqual(write.objects, now.objects, why);
		assert.deepEqual(write.text, now.text, why);
		assert.deepEqual(write.labels, ["dog"], why);
		assert.deepEqual(write.clear, { stills: [1, 3], text: [4] }, why);
	}
	// A chunk with nothing usable in its faces leaves none out.
	assert.deepEqual(visionChunkWrite("HighLevel", "f", { ...chunk, faces: [] }).facesLeftOut, { said: "none", count: 0 });
	assert.equal(faceModelOf(FACE_MODEL), FACE_MODEL);
	for (const said of [undefined, null, "", EARLIER_MODEL, FACE_MODEL.toUpperCase(), 1]) assert.equal(faceModelOf(said), null, String(said));
	assert.equal(faceModelNamed(undefined), "none");
	assert.equal(faceModelNamed(7), "none");
	assert.equal(faceModelNamed(`${EARLIER_MODEL}\nforged line`), `"${EARLIER_MODEL}\\nforged line"`, "one line in a log");
	assert.equal(faceModelNamed("x".repeat(200)).length, 82);
	// Both runners say what they used; a box with no YuNet and AuraFace indexes no faces, whatever else is on it.
	assert.match(read("packages/actioneditor-editor/services/browser-vision-index/client.ts"), /faceModel: FACE_MODEL,\n\t\t\tfaces: buf\.faces/);
	assert.match(read("workers/ai-image-video/src/vision-index.mjs"), /faceModel: faceStack\(\)/);
	assert.equal(faceStack((p) => String(p).startsWith("/opt/vision-index/")), FACE_MODEL);
	assert.equal(faceStack((p) => String(p).includes("buffalo_l")), null);
	assert.doesNotMatch(read("workers/ai-image-video/src/vision-index.mjs"), /buffalo_l|SCRFD|det_10g|w600k/);
	// The picture compare too: AuraFace or no score, and a generation box fetches it from its heartbeat.
	assert.doesNotMatch(read("workers/ai-image-video/src/similarity.mjs"), /buffalo_l|det_10g|w600k/);
	assert.equal(faceCompareReady((p) => String(p).includes("buffalo_l")), false);
	assert.equal(faceCompareReady((p) => p === "/opt/vision-index/auraface.onnx"), true);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /if \(!config\.browserEditor && !config\.browserEditorVision\) void ensureFaceModels\(\);/);
	assert.equal(faceStack(() => false), null);
	// The tab and the weight bake load the same two files.
	const bake = read("workers/ai-image-video/scripts/bake-vision-weights.sh");
	for (const key of ["yunet", "auraface"] as const) {
		const file = VISION_INDEX_FILES.find((f) => f.key === key);
		assert.ok(file && bake.includes(file.url), `${key} is baked from the address the tab loads`);
	}
	assert.doesNotMatch(bake, /buffalo_l|deepinsight/i);
});

test("a whole result saves a file's faces only under today's face model, named on the file or on the result, and the rest of every file either way", async () => {
	const box = { x: 10, y: 10, width: 50, height: 60 };
	const file = (fileId: string, faceModel?: string): WorkerFileIndex => ({
		provider: "HighLevel",
		fileId,
		durationSec: 4,
		...(faceModel ? { faceModel } : {}),
		faces: [{ tSec: 1, box, embedding: axis(512, 0), frameWidth: 640, frameHeight: 360 }],
		appearance: [{ tSec: 1, box, embedding: axis(384, 0) }],
		objects: [{ tSec: 2, label: "dog", score: 0.9, box }],
		text: [{ tSec: 3, box, score: 0.9, frameWidth: 640, frameHeight: 360, text: "SALE" }],
	});
	const store = memoryStore();
	const db = memoryDb({});
	const save = (result: Omit<WorkerVisionIndexResult, "ok">) =>
		withStore(store.fetch, () => persistVisionIndexResult({ supabase: db.client as SupabaseClient, userId: "u1", result: { ok: true, ...result } }));
	const said = await warnings(async () => {
		// A box names its face model on each file and on the result, a tab on the result alone; a file's own name wins.
		assert.deepEqual(await save({ files: [file("box", FACE_MODEL), file("none"), file("other", EARLIER_MODEL)] }), { persisted: 3, failed: 0 });
		assert.deepEqual(await save({ faceModel: FACE_MODEL, files: [file("tab"), file("own", EARLIER_MODEL)] }), { persisted: 2, failed: 0 });
	});
	assert.deepEqual(
		said.filter((l) => l.includes("left out")),
		[
			`[vision] HighLevel::none: left out 1 faces: the runner's face model is none, not ${FACE_MODEL}`,
			`[vision] HighLevel::other: left out 1 faces: the runner's face model is "${EARLIER_MODEL}", not ${FACE_MODEL}`,
			`[vision] HighLevel::own: left out 1 faces: the runner's face model is "${EARLIER_MODEL}", not ${FACE_MODEL}`,
		],
		"one line a file, never a silent drop",
	);
	const filesIn = (table: string) => [...new Set(db.tables[table].map((r) => String(r.provider_file_id)))].sort();
	assert.deepEqual(filesIn("source_face_embeddings"), ["box", "tab"]);
	assert.ok(db.tables.source_face_embeddings.every((r) => r.model === FACE_MODEL));
	const names = new Map<string, string>();
	for (const f of ["box", "none", "other", "own", "tab"]) names.set(await storeFileKey("HighLevel", f), f);
	const faceRecords = store.records(DETECTION_NAMESPACE.face);
	assert.deepEqual(faceRecords.map((r) => names.get(String(r.file))).sort(), ["box", "tab"]);
	assert.ok(faceRecords.every((r) => r.model === FACE_MODEL));
	// Everything else of every file is saved, and each file's index is done.
	for (const table of ["source_appearance_embeddings", "source_object_tags", "source_text_regions"]) {
		assert.deepEqual(filesIn(table), ["box", "none", "other", "own", "tab"], table);
	}
	assert.equal(store.records(DETECTION_NAMESPACE.appearance).length, 5);
	assert.deepEqual(
		db.tables.source_vision_index.map((r) => [r.provider_file_id, r.status, r.labels]).sort(),
		["box", "none", "other", "own", "tab"].map((f) => [f, "done", ["dog"]]),
	);
});

test("a generation box fetches the open face models once, checks them, and the face script prefers them", async () => {
	const { ensureFaceModels, FACE_MODEL_FILES, faceModelsOnDisk } = await import("../workers/ai-image-video/src/face-models.mjs");
	// The same two face files the tab loads, and the CLIP picture model at the revision every runner uses.
	for (const [id, key] of [["yunet", "yunet"], ["auraface", "auraface"]] as const) {
		const mine = FACE_MODEL_FILES.find((f) => f.id === id);
		const tab = VISION_INDEX_FILES.find((f) => f.key === key);
		assert.ok(mine && tab);
		assert.equal(`https://huggingface.co/${mine.repo}/resolve/${mine.revision}/${mine.hfPath}`, tab.url);
		assert.equal(mine.bytes, tab.bytes);
	}
	const bake = read("workers/ai-image-video/scripts/bake-vision-weights.sh");
	// MediaPipe's landmark model and segmenter went with MuseTalk (2026-12-03): every face model is baked.
	assert.ok(!FACE_MODEL_FILES.some((f) => (f as { id?: string }).id === "face-landmarks" || (f as { id?: string }).id === "face-segmenter"));
	// The person segmenter (subject-matte.py, D18) is for generation boxes; the vision image does not cut out.
	const forFaces = FACE_MODEL_FILES.filter((f) => f.id !== "person-segmenter");
	const segmenter = FACE_MODEL_FILES.find((f) => f.id === "person-segmenter");
	assert.match(String(segmenter?.url), /^https:\/\/storage\.googleapis\.com\/mediapipe-models\/image_segmenter\/selfie_multiclass_256x256\//);
	assert.ok(read("workers/ai-image-video/scripts/subject-matte.py").includes(`"${segmenter?.absPath}"`));
	for (const f of forFaces) assert.ok(bake.includes(`"${f.absPath}"`), `${f.id} is baked at the path the box reads`);
	for (const f of forFaces.filter((x) => x.id !== "clip-vision")) assert.ok(bake.includes(f.sha256), `${f.id}'s checksum is the bake's`);

	// A file short of its size is not there.
	const sizes = new Map<string, number>(FACE_MODEL_FILES.map((f) => [f.absPath, f.bytes]));
	const size = (p: unknown) => sizes.get(String(p)) ?? 0;
	assert.equal(faceModelsOnDisk((p) => sizes.has(String(p)), size), true);
	sizes.set(FACE_MODEL_FILES[1].absPath, 10);
	assert.equal(faceModelsOnDisk((p) => sizes.has(String(p)), size), false);
	// All there: nothing is fetched.
	sizes.set(FACE_MODEL_FILES[1].absPath, FACE_MODEL_FILES[1].bytes);
	const never = (() => {
		throw new Error("fetched");
	}) as unknown as typeof fetch;
	assert.equal(await ensureFaceModels({ exists: (p: unknown) => sizes.has(String(p)), size, fetch: never }), true);
	// Nothing answers: it gives up quietly, and does not ask again for a while.
	let asked = 0;
	const down = (async () => {
		asked += 1;
		return new Response("no", { status: 503 });
	}) as unknown as typeof fetch;
	const none = { exists: () => false, size: () => 0, fetch: down, now: () => 1000, mkdir: async () => undefined };
	assert.equal(await ensureFaceModels(none), false);
	const first = asked;
	assert.ok(first >= 1);
	assert.equal(await ensureFaceModels(none), false);
	assert.equal(asked, first, "no second try inside the wait");

	const script = read("workers/ai-image-video/scripts/face-box.py");
	assert.match(script, /def _load_app\(thresh: float\):\n\tif not open_models_ready\(\):\n\t\traise SystemExit/);
	for (const f of forFaces) assert.ok(script.includes(`"${f.absPath}"`), `face-box.py reads ${f.id} where it is fetched`);
	// YuNet scores a drawn face as high as a real one, so the photo-or-drawn rule reads CLIP's score on its tracks.
	assert.match(script, /CLIP_PHOTO_DIR_F16 = "/);
	assert.match(script, /box\["photo_score"\] = round\(float\(photo\), 2\)/);
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.doesNotMatch(jobs, /fw \* 0\.2/);
	assert.match(script, /def drop_unsure\(hits\)/);
	// YuNet's det_score is no rule for real or drawn: the start still takes the track's CLIP read,
	// and a track CLIP never read is judged by the head's size and the mouth's texture alone.
	assert.match(read("workers/ai-image-video/src/speaker-face.mjs"), /box\.photo_score = Number\(raw\.photo_score\)/);
	const node = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(node, /if not os\.path\.isfile\(_YUNET_ONNX\):\n\t\t\treturn None\n\t\treturn _yunet_mouth_y\(bgr\)/);
	assert.match(read("workers/ai-image-video/src/face-box.mjs"), /await ensureFaceModels\(\);/);
	for (const text of [script, node]) assert.doesNotMatch(text, /from insightface|FaceAnalysis\(|INSIGHTFACE_ROOT|name="buffalo_l"/);
});
