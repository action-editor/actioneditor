/**
 * A file's faces found again with today's face model
 * (lib/source/vision/face-reindex.ts): what a face re-index job carries, how
 * its chunks are saved (faces alone, the new ones in before any earlier one
 * goes), and how its finish replaces the earlier model's faces, people,
 * matches, voice and labels, in an order where a failure leaves the earlier
 * ones for the next try. Where the new model found no faces, or under a
 * tenth as many, the earlier ones go only on a run shown whole.
 */
import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isPlatformJob } from "../lib/job/requirements";
import { priorityFromArgs } from "../lib/mcp/job-lanes";
import { MCP_JOB_CANCELLED } from "../lib/mcp/job-cancelled";
import { storeFileKey } from "../lib/source/store/look";
import {
	DETECTION_NAMESPACE,
	detectionId,
	PERSON_NAMESPACE,
	putDetections,
	putPeople,
	putSpeakers,
	SPEAKER_NAMESPACE,
} from "../lib/source/store/people";
import { resetStoreBreaker, type StoreFetch } from "../lib/source/store/turbopuffer";
import {
	carryVoiceRows,
	FACE_REINDEX_TEXT_DONE_SEC,
	type FaceRowAt,
	type FaceRunProof,
	faceChunkCounts,
	faceReindexJobArgs,
	faceReindexJobState,
	faceReindexResultModel,
	faceReindexStills,
	faceRunCounts,
	faceRunProof,
	faceTallyOf,
	isFaceReindexJob,
	queueFaceReindex,
	replaceLegacyFaces,
	tallyFaces,
	VOICE_FACE_LOST_NOTE,
} from "../lib/source/vision/face-reindex";
import {
	finishChunkedVisionIndex,
	persistVisionIndexChunk,
	persistVisionIndexResult,
	rematchUserFiles,
	type VisionIndexChunk,
} from "../lib/source/vision/persist";
import { loadSavedVisionResume } from "../lib/source/vision/saved-resume";
import { stillTimes } from "../lib/source/vision/shared/decode";
import { FACE_MODEL } from "../lib/source/vision/shared/models";
import type { WorkerFaceRow, WorkerFileIndex, WorkerVisionIndexResult } from "../lib/source/vision/types";
import { detectFacesRun, embedStillFaces, makeFaceRunTally, yunetHeads } from "../workers/ai-image-video/src/vision-index.mjs";
import { memoryDb, memoryStore as sharedMemoryStore, vectorAt, withStore } from "./helpers/look-store";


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

type Rec = Record<string, unknown>;
type Ref = { provider: string; fileId: string };

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
/** The face model that made a file's faces before today's (FACE_MODEL): its vectors are never compared with today's. */
const EARLIER_MODEL = "earlier_face_model";
const USER = "u1";
const JOB = "job-1";
const VOICE_PASS = "pyannote-3.1";
const A = { provider: "HighLevel", fileId: "a" };
const B = { provider: "HighLevel", fileId: "b" };
/** A reference photo indexed with the new model, and one whose face is still the earlier model's. */
const AV1 = { provider: "avatar", fileId: "av1::img" };
const AV2 = { provider: "avatar", fileId: "av2::img" };
const ARGS = faceReindexJobArgs({ ...A, url: "https://files.example/a.mp4", name: "a.mp4" }, "token-1");

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const axis = (a: number, dim = 512) => Array.from({ length: dim }, (_, i) => (i === a ? 1 : 0));
/**
 * A face vector `cosine` like the person on axis `a`; `side` makes each one
 * different. The earlier model's X is on axis 0 and its Y on 3; the new
 * model's X is on 1 and its Y on 2, as two models' vectors never compare.
 */
const near = (a: number, side: number, cosine = 0.99) => vectorAt(axis(a), cosine, side);
const cos = (x: number[], y: number[]) => {
	let dot = 0;
	let nx = 0;
	let ny = 0;
	for (let i = 0; i < x.length; i++) {
		dot += x[i] * y[i];
		nx += x[i] * x[i];
		ny += y[i] * y[i];
	}
	return dot / Math.sqrt(nx * ny);
};

const FRAME = { frameWidth: 1280, frameHeight: 720 };
const BOX = { X: { x: 100, y: 80, width: 60, height: 60 }, Y: { x: 400, y: 90, width: 50, height: 50 } };
const NEW_BOX = { X: { x: 104, y: 84, width: 56, height: 58 }, Y: { x: 402, y: 92, width: 48, height: 49 } };

/** The earlier model's faces of file a: X at 1, 2 and 3 s, talking as voice 0; Y beside X at 3 s. */
const LEGACY = [
	{ id: uuid(1), t: 1, box: BOX.X, v: near(0, 10), speaker: 0 },
	{ id: uuid(2), t: 2, box: BOX.X, v: near(0, 11), speaker: 0 },
	{ id: uuid(3), t: 3, box: BOX.X, v: near(0, 12), speaker: 0 },
	{ id: uuid(4), t: 3, box: BOX.Y, v: near(3, 20), speaker: null },
];

/** The new model's faces of file a: X at each time, and Y beside X at 3 s. */
function newFaces(times = [1, 2, 3]): WorkerFaceRow[] {
	return times.flatMap((t, i) => [
		{ tSec: t, box: NEW_BOX.X, embedding: near(1, 30 + i), ...FRAME },
		...(t === 3 ? [{ tSec: t, box: NEW_BOX.Y, embedding: near(2, 40), ...FRAME }] : []),
	]);
}

/** A runner's chunk of file a at these stills where its face detector found nothing: appearance alone. */
function emptyChunk(times: number[], extra: Partial<VisionIndexChunk> = { replace: true }): VisionIndexChunk {
	return {
		...A,
		faceModel: FACE_MODEL,
		faces: [],
		appearance: times.map((t) => ({ tSec: t, box: NEW_BOX.X, embedding: axis(0, 384) })),
		objects: [],
		text: [],
		...extra,
	};
}

/** A box's step timing for one file (workers/ai-image-video/src/step-timer.mjs): the face detector on `stills` stills, a crop for each of `crops` faces it found. */
const timing = (stills: number, crops = 0) => ({
	wallMs: stills * 900,
	otherMs: 0,
	steps: {
		"faces.infer": { ms: stills * 6, count: stills },
		...(crops ? { "face.crop": { ms: crops, count: crops } } : {}),
	},
});

/** A file's entry in a chunked job's result: its counts and a box's step timing beside the index fields. */
type ResultFile = WorkerFileIndex & { faceCount?: number; timing?: unknown };

/**
 * A vision replica's done result for file a, 3.5 s long: its face models
 * ready, the detector run on every one of the 4 stills (0 to 3 s), and
 * `found` faces kept.
 */
const shownWhole = (found: number, file: Rec = {}): Partial<WorkerVisionIndexResult> & Rec => ({
	facesReady: true,
	files: [{ ...A, durationSec: 3.5, faceCount: found, timing: timing(4, found), ...file }] as ResultFile[],
});

/** A runner's chunk of file a: the faces, and the appearance, objects and text it also finds. */
function chunkOf(faces: WorkerFaceRow[], extra: Partial<VisionIndexChunk> = { replace: true }): VisionIndexChunk {
	const times = [...new Set(faces.map((f) => f.tSec))];
	return {
		...A,
		faceModel: FACE_MODEL,
		faces,
		appearance: times.map((t) => ({ tSec: t, box: NEW_BOX.X, embedding: axis(0, 384) })),
		objects: [{ tSec: times[0] ?? 0, label: "person", score: 0.9, box: NEW_BOX.X }],
		text: [{ tSec: times[0] ?? 0, score: 0.9, box: { x: 10, y: 600, width: 300, height: 40 }, ...FRAME, text: "HELLO" }],
		...extra,
	};
}

/**
 * File a indexed with the earlier model: its rows, its detections in the
 * store (each naming its model, as every record does), its people, voice 0
 * with X's earlier face, the rows labelled, and a match of its earlier
 * people. File b is the same X, indexed with the new model; av1 and av2 are
 * reference photos.
 */
async function scene(opts: { index?: Rec; extraLegacy?: number } = {}) {
	const store = memoryStore();
	const indexRow = (f: Ref, extra: Rec = {}) => ({
		user_id: USER,
		provider: f.provider,
		provider_file_id: f.fileId,
		status: "done",
		store_at: "2026-11-15T00:00:00.000Z",
		...extra,
	});
	const faceRow = (f: Ref, r: { id: string; t: number; box: unknown; v: number[]; speaker?: number | null }, model: string) => ({
		id: r.id,
		provider: f.provider,
		provider_file_id: f.fileId,
		t_sec: r.t,
		box: r.box,
		model,
		speaker: r.speaker ?? null,
	});
	const extra = Array.from({ length: opts.extraLegacy ?? 0 }, (_, i) => ({ id: uuid(200 + i), t: 10 + i, box: BOX.X, v: near(0, 100 + i) }));
	const db = memoryDb({
		source_vision_index: [
			indexRow(A, {
				indexed_at: "2026-11-01T00:00:00.000Z",
				store_at: "2026-11-15T00:00:00.000Z",
				speakers_store_at: "2026-11-15T00:00:00.000Z",
				speakers_status: "done",
				speakers_error: null,
				index_reach: { stills: 3, text: 3 },
				...opts.index,
			}),
			indexRow(B),
			indexRow(AV1),
			indexRow(AV2),
		],
		source_face_embeddings: [
			...[...LEGACY, ...extra].map((r) => faceRow(A, r, EARLIER_MODEL)),
			faceRow(AV1, { id: uuid(70), t: 0, box: BOX.X, v: near(1, 70, 0.97) }, FACE_MODEL),
			faceRow(AV2, { id: uuid(71), t: 0, box: BOX.X, v: near(0, 71, 0.97) }, EARLIER_MODEL),
		],
		source_character_matches: [
			{ id: uuid(90), from_provider: "HighLevel", from_file_id: "a", from_cluster_id: 0, to_provider: "HighLevel", to_file_id: "c", to_t_sec: 5, score: 0.8, kind: "face", pipeline_id: null, avatar_id: null },
			{ id: uuid(91), from_provider: "avatar", from_file_id: "av2::img", from_cluster_id: 0, to_provider: "HighLevel", to_file_id: "a", to_t_sec: 1, score: 0.8, kind: "face", pipeline_id: null, avatar_id: "av2" },
		],
		source_object_file_matches: [],
		mcp_jobs: [{ id: JOB, user_id: USER, tool: "source_index_vision", status: "running", args: ARGS }],
	});
	await withStore(store.fetch, async () => {
		await putDetections("face", A, LEGACY.map((r) => ({ id: r.id, tSec: r.t, embedding: r.v })), [], { model: EARLIER_MODEL });
		await putPeople("face", A, [{ cluster: 0, tSec: 1, count: 3, embedding: axis(0) }], { model: EARLIER_MODEL });
		await putSpeakers(A, [{ voice: 0, embedding: near(0, 50, 0.95) }], { model: VOICE_PASS });
		await putPeople("face", B, [{ cluster: 0, tSec: 30, count: 6, embedding: near(1, 60, 0.9) }]);
		await putDetections("face", AV1, [{ id: uuid(70), tSec: 0, embedding: near(1, 70, 0.97) }], [], { model: FACE_MODEL });
	});
	return { db, store, client: withRowIds(db.client) };
}

/** The database stand-in, with an id on each inserted row that has none, as the tables' default gives one. */
function withRowIds(client: unknown): SupabaseClient {
	const base = client as { from: (table: string) => Rec };
	return {
		from: (table: string) => {
			const builder = base.from(table);
			const insert = builder.insert as (rows: Rec | Rec[]) => unknown;
			builder.insert = (rows: Rec | Rec[]) => insert((Array.isArray(rows) ? rows : [rows]).map((r) => ({ id: crypto.randomUUID(), ...r })));
			return builder;
		},
	} as unknown as SupabaseClient;
}

type Scene = Awaited<ReturnType<typeof scene>>;

const saveChunk = (s: Scene, chunk: VisionIndexChunk, fetch: StoreFetch = s.store.fetch) =>
	withStore(fetch, () => persistVisionIndexChunk({ supabase: s.client, userId: USER, chunk, args: ARGS, jobId: JOB }));

/** The job's done result: its runner found `faceCount` faces in file a. */
const doneResult = (result: Partial<WorkerVisionIndexResult> & Rec = {}) =>
	({ ok: true, chunked: true, faceModel: FACE_MODEL, files: [{ ...A, faceCount: 4 }], ...result }) as WorkerVisionIndexResult;

/** The job's done PATCH: its runner found `faceCount` faces in file a. */
const finish = (s: Scene, result: Partial<WorkerVisionIndexResult> & Rec = {}, fetch: StoreFetch = s.store.fetch) =>
	withStore(fetch, () =>
		finishChunkedVisionIndex({
			supabase: s.client,
			userId: USER,
			result: doneResult(result),
			args: ARGS,
			jobId: JOB,
		}),
	);

/** The job's row as the done PATCH writes it before the finish runs (app/api/worker/jobs/route.ts). */
const markDone = (s: Scene, result: Partial<WorkerVisionIndexResult> & Rec) => {
	Object.assign(s.db.tables.mcp_jobs[0], { status: "done", result: doneResult(result) });
};

/** The rematch the finish runs: people from the new model's faces alone. */
const realRematch = (s: Scene) => (files: Ref[]) => rematchUserFiles(s.client, USER, null, files, { faceModel: FACE_MODEL });

const rowsOf = (s: Scene, f: Ref = A) => s.db.tables.source_face_embeddings.filter((r) => r.provider === f.provider && r.provider_file_id === f.fileId);
const legacyRows = (s: Scene) => rowsOf(s).filter((r) => r.model !== FACE_MODEL).length;
const indexRowOf = (s: Scene, f: Ref = A) =>
	s.db.tables.source_vision_index.find((r) => r.provider === f.provider && r.provider_file_id === f.fileId) as Rec;
const tallyOf = (s: Scene) => tallyFaces(faceTallyOf(indexRowOf(s).index_reach, JOB));
/** What made a record, as lib/source/store/people.ts reads it: one that names no model is today's. */
const modelOf = (r: Rec) => (typeof r.model === "string" && r.model ? r.model : FACE_MODEL);

async function recordsOf(s: Scene, f: Ref = A): Promise<Rec[]> {
	const key = await storeFileKey(f.provider, f.fileId);
	return s.store.records(DETECTION_NAMESPACE.face).filter((r) => r.file === key);
}
const legacyRecords = async (s: Scene) => (await recordsOf(s)).filter((r) => modelOf(r) !== FACE_MODEL).length;

async function voicesOf(s: Scene, f: Ref = A): Promise<Rec[]> {
	const key = await storeFileKey(f.provider, f.fileId);
	return s.store.records(SPEAKER_NAMESPACE).filter((r) => r.file === key);
}

/** What a re-run must leave as it was. Matches are compared without their ids: a rematch writes them anew. */
async function snapshot(s: Scene) {
	return {
		rows: rowsOf(s).map((r) => [r.id, r.model, r.speaker ?? null]).sort(),
		records: (await recordsOf(s)).map((r) => [r.id, modelOf(r)]).sort(),
		voices: (await voicesOf(s)).map((r) => [r.id, r.speaker, r.model, r.v]),
		people: s.store.records(PERSON_NAMESPACE.face).map((r) => [r.id, r.model, r.n, r.v]).sort(),
		matches: s.db.tables.source_character_matches
			.map((m) => [m.from_file_id, m.from_cluster_id, m.to_file_id, m.to_t_sec, m.kind, m.avatar_id ?? null, Number(m.score).toFixed(4)])
			.sort(),
		index: { ...indexRowOf(s) },
	};
}

/** Writes to the database and the store, in the order they were made: `db <op> <table>` and `store <namespace>`. */
function trace(s: Scene): { events: string[]; fetch: StoreFetch } {
	const events: string[] = [];
	const push = s.db.writes.push.bind(s.db.writes);
	s.db.writes.push = (...w) => {
		for (const x of w) events.push(`db ${x.op} ${x.table}`);
		return push(...w);
	};
	const fetch: StoreFetch = async (url, init) => {
		// By the name the code gave: the account's prefix (helpers/store-account.ts) is left off.
		const m = /\/v2\/namespaces\/(?:a[0-9a-f]{24}-)?([^/?]+)(\/[a-z]+)?/.exec(url);
		if (!m?.[2]) events.push(`store ${m?.[1] ?? ""}`);
		return s.store.fetch(url, init);
	};
	return { events, fetch };
}

/** Run `fn` with console.log and console.warn kept, for the lines the finish prints. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ value: T; said: string[] }> {
	const said: string[] = [];
	const { log, warn } = console;
	const keep = (...args: unknown[]) => {
		said.push(args.map(String).join(" "));
	};
	console.log = keep;
	console.warn = keep;
	try {
		return { value: await fn(), said };
	} finally {
		console.log = log;
		console.warn = warn;
	}
}

// ─── The job ─────────────────────────────────────────────────────────────────

test("a face re-index is platform work on any file, queued behind the crons' background work, never in a user's tab, and reads no text", async () => {
	assert.equal(isFaceReindexJob(ARGS), true);
	assert.equal(isFaceReindexJob({ ...ARGS, __faceReindex: EARLIER_MODEL }), false, "only today's model names one");
	assert.equal(isPlatformJob("source_index_vision", ARGS), true, "a HighLevel file: no plan or credit is checked");
	assert.equal(isPlatformJob("source_index_vision", { ...ARGS, __faceReindex: undefined }), false, "otherwise a vision index is not platform work");
	assert.equal(isPlatformJob("source_index_vision", { ...ARGS, __platform: undefined }), false, "the platform flag is needed too");
	assert.equal(isPlatformJob("source_index_speakers", ARGS), false, "only the index pass");
	assert.equal(priorityFromArgs(ARGS), 18);
	const cronBackground = { __platform: true, __workerOnly: true, __background: true, __priority: -1 };
	assert.ok(priorityFromArgs(ARGS) < priorityFromArgs(cronBackground), "after the crons' background work, and so after every user's own work");
	assert.equal(ARGS.__workerOnly, true);
	assert.equal(ARGS.__reindex, "token-1", "a finished file is not skipped");
	assert.deepEqual(ARGS.files, [{ provider: "HighLevel", fileId: "a", url: "https://files.example/a.mp4", name: "a.mp4" }]);
	assert.deepEqual(ARGS.resume, { files: [], text: { "HighLevel::a": FACE_REINDEX_TEXT_DONE_SEC } });
	assert.equal("__instanceId" in ARGS, false);
	const pinned = faceReindexJobArgs({ ...A, url: "u" }, "t", { pin: "clore-1" });
	assert.equal(pinned.__instanceId, "clore-1");
	assert.equal(pinned.__pinHard, true, "a pin that never lapses to another box");

	// A box given a text start past the file's end reads no text.
	assert.match(read("workers/ai-image-video/src/text-ocr.mjs"), /if \(startSec > 0 && durationSec > 0 && startSec >= durationSec\) return \[\];/);
	// A box that takes the job over is told the same, and nothing else: no file and no still is skipped, and nothing is read.
	const unread = { from: () => assert.fail("a face re-index's resume reads nothing") } as unknown as SupabaseClient;
	assert.deepEqual(await loadSavedVisionResume(unread, { tool: "source_index_vision", args: ARGS }), ARGS.resume);
	assert.equal(await loadSavedVisionResume(unread, { tool: "source_index_vision", args: ARGS, filesOnly: true }), null);
});

test("queuing makes one pending job under the file's owner, its pin in the column as well as the args", async () => {
	const made: Rec[] = [];
	const client = (answer: { data: unknown; error: { message: string } | null }) =>
		({
			from: (table: string) => ({
				insert: (row: Rec) => {
					made.push({ table, ...row });
					return { select: () => ({ single: async () => answer }) };
				},
			}),
		}) as unknown as SupabaseClient;
	const id = await queueFaceReindex(client({ data: { id: "job-9" }, error: null }), { userId: USER, file: { ...A, url: "u" }, token: "t", pin: "clore-1" });
	assert.equal(id, "job-9");
	assert.equal(made.length, 1);
	const { args, ...row } = made[0];
	assert.deepEqual(row, { table: "mcp_jobs", user_id: USER, tool: "source_index_vision", status: "pending", attempts: 0, instance_id: "clore-1" });
	assert.equal(isFaceReindexJob(args), true);
	await assert.rejects(queueFaceReindex(client({ data: null, error: { message: "refused" } }), { userId: USER, file: { ...A, url: "u" } }), /refused/);
});

test("the routes give a face re-index's chunks and finish their job, prefer a user's own index of the same file, and note no resume point for it", () => {
	const worker = read("app/api/worker/jobs/route.ts");
	assert.match(worker, /chunk: body\.visionChunk,\s*args,\s*jobId: body\.jobId,/);
	assert.match(worker, /A per-file job \(__batchId\)[^\n]*\n\s*args,\s*jobId: body\.jobId,/);
	assert.match(worker, /body\.result !== undefined && !isFaceReindexJob\(row\.args\)\)/);
	const tab = read("app/api/source-vision/persist/route.ts");
	assert.match(tab, /holdingJobs\.find\(\(j\) => !isFaceReindexJob\(j\.args\)\) \?\? holdingJobs\[0\]/);
	assert.match(tab, /args: \(holderJob\.args \?\? null\)[^\n]*\n\s*jobId: String\(holderJob\.id\),/);
	assert.match(tab, /typeof body\.reach === "object" && !isFaceReindexJob\(holderJob\.args\)/);
	assert.match(read("app/api/mcp/jobs/route.ts"), /A per-file job \(__batchId\)[^\n]*\n\s*args,\s*jobId: String\(body\.jobId\),/);
});

// ─── A chunk ─────────────────────────────────────────────────────────────────

test("a chunk keeps its faces alone: no appearance, objects or text, the file's index status and resume point as they were, its faces counted", async () => {
	const s = await scene();
	const before = s.store.requests.length;
	await saveChunk(s, chunkOf(newFaces()));
	assert.deepEqual([...new Set(s.db.writes.map((w) => w.table))].sort(), ["source_face_embeddings", "source_vision_index"]);
	assert.ok(
		s.db.writes.filter((w) => w.table === "source_vision_index").every((w) => Object.keys(w.patch ?? {}).join() === "index_reach"),
		"only the tally is written on the index row",
	);
	assert.deepEqual(
		s.store.requests.slice(before).filter((r) => r.path === "").map((r) => r.namespace),
		[DETECTION_NAMESPACE.face],
		"one store write, of faces",
	);
	// Sent to the account's own namespaces, never the shared names.
	assert.ok(sentTo.has(ns(DETECTION_NAMESPACE.face)) && sentTo.has(ns(PERSON_NAMESPACE.face)));
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
	assert.equal(indexRowOf(s).status, "done");
	assert.equal(rowsOf(s).filter((r) => r.model === FACE_MODEL).length, 4);
	assert.equal(legacyRows(s), 4, "the earlier faces stay until the job is done");
	assert.equal(await legacyRecords(s), 4);
	assert.equal(tallyOf(s), 4);
	const reach = indexRowOf(s).index_reach as Rec;
	assert.equal(reach.stills, 3, "the index's own resume point stays");
	assert.equal(reach.text, 3);
});

test("a chunk saved again leaves one set of the new faces: the new ones are written before the set before them goes, and the earlier model's are not touched", async () => {
	const s = await scene();
	const chunk = chunkOf(newFaces());
	await saveChunk(s, chunk);
	const first = rowsOf(s).filter((r) => r.model === FACE_MODEL).map((r) => r.id);
	const { events, fetch } = trace(s);
	await saveChunk(s, chunk, fetch);
	assert.deepEqual(events, [
		`store ${DETECTION_NAMESPACE.face}`,
		"db insert source_face_embeddings",
		"db delete source_face_embeddings",
		"db update source_vision_index",
	]);
	const write = s.store.requests.filter((r) => r.namespace === DETECTION_NAMESPACE.face && r.path === "").at(-1)?.body ?? {};
	assert.match(JSON.stringify(write.delete_by_filter), new RegExp(`\\["model","Eq","${FACE_MODEL}"\\]`), "the store removes only the new model's records at those stills");
	const now = rowsOf(s).filter((r) => r.model === FACE_MODEL);
	assert.equal(now.length, 4);
	assert.ok(now.every((r) => !first.includes(r.id)), "the first save's rows are gone");
	const records = (await recordsOf(s)).filter((r) => modelOf(r) === FACE_MODEL);
	assert.equal(records.length, 4);
	const key = await storeFileKey(A.provider, A.fileId);
	assert.deepEqual(records.map((r) => r.id).sort(), now.map((r) => detectionId(key, String(r.id))).sort(), "each row and its record name each other");
	assert.equal(legacyRows(s), 4);
	assert.equal(await legacyRecords(s), 4);
	assert.equal(tallyOf(s), 4, "counted once");
});

test("the tally counts each still once, and starts again where a run starts again", async () => {
	const s = await scene();
	const at = (t: number, n = 1): WorkerFaceRow[] =>
		Array.from({ length: n }, (_, i) => ({ tSec: t, box: { ...NEW_BOX.X, x: 100 + 200 * i }, embedding: near(1, 80 + t * 4 + i), ...FRAME }));
	// A box's run: its first chunk says so; the next goes on from there.
	await saveChunk(s, chunkOf([...at(1), ...at(2, 2)], { replace: true }));
	await saveChunk(s, chunkOf([...at(3), ...at(4)], {}));
	assert.equal(tallyOf(s), 5);
	// The second chunk sent again (its answer never reached the box).
	await saveChunk(s, chunkOf([...at(3), ...at(4)], {}));
	assert.equal(tallyOf(s), 5);
	// The box tries the file again from the start: only the new run counts.
	await saveChunk(s, chunkOf([...at(1)], { replace: true }));
	assert.equal(tallyOf(s), 1);
	// Another runner takes the job over from 2 s on: the stills before it stay counted.
	await saveChunk(s, chunkOf([...at(2)], { replaceFromSec: 2 }));
	assert.equal(tallyOf(s), 2);
	// A Chrome page marks no start: its chunk starts at its first still with anything found.
	await saveChunk(s, chunkOf([...at(2, 2)], {}));
	assert.equal(tallyOf(s), 3);
});

test("a chunk's faces are counted still by still, as its runner counts them, from where its run starts", () => {
	const f = (tSec: number) => ({ tSec });
	assert.deepEqual(faceChunkCounts({ faces: [f(1), f(1), f(2)], replace: true }, [1, 2]), {
		fromMs: Number.NEGATIVE_INFINITY,
		faces: new Map([
			[1000, 2],
			[2000, 1],
		]),
	});
	assert.deepEqual(faceChunkCounts({ faces: [f(13)], replaceFromSec: 12 }, [13, 14]), { fromMs: 12_000, faces: new Map([[13_000, 1]]) });
	assert.deepEqual(faceChunkCounts({ faces: [f(5.5)] }, [4.25, 5.5]), { fromMs: 4250, faces: new Map([[5500, 1]]) });
	assert.equal(faceChunkCounts({ faces: [] }, []).fromMs, Number.POSITIVE_INFINITY, "a chunk with nothing found drops no count");
});

test("a runner that names no face model, or another, stops the job at its first chunk, and nothing of the file changes", async () => {
	for (const [faceModel, named] of [
		// A runner without face models, or from before today's model, names none.
		[undefined, "none"],
		[EARLIER_MODEL, `"${EARLIER_MODEL}"`],
	] as const) {
		const s = await scene();
		const store = s.store.requests.length;
		const writes = s.db.writes.length;
		const message = `the runner's face model is ${named}, not ${FACE_MODEL}`;
		const { said } = await quiet(() =>
			assert.rejects(saveChunk(s, { ...chunkOf(newFaces()), faceModel }), (e: Error) => e.name === "FaceReindexStop" && e.message === message),
		);
		assert.equal(s.store.requests.length, store, `${named}: nothing sent to the store`);
		assert.deepEqual(
			s.db.writes.slice(writes).map((w) => `${w.op} ${w.table}`),
			["update mcp_jobs"],
		);
		assert.ok(!said.some((l) => l.includes("left out")), "a re-index stops: it does not save the rest as an index would");
		const job = s.db.tables.mcp_jobs[0];
		assert.equal(job.status, "error");
		assert.equal(job.error, MCP_JOB_CANCELLED, "a box stops at its next write");
		assert.deepEqual((job.result as Rec).faceReindex, { stopped: "face-model", message });
		assert.deepEqual(faceReindexJobState(job, A, legacyRows(s)), { state: "stopped", why: `face-model: ${message}`, model: true });

		// Its finish, had it got there, keeps the earlier faces too.
		const t = await scene();
		const { value, said: finished } = await quiet(() => finish(t, { faceModel }));
		assert.deepEqual(value, { persisted: 0, failed: 1 });
		assert.ok(finished.some((l) => l.includes(`face re-index ${JOB}: ${message}: the earlier faces stay`)), finished.join("\n"));
		assert.equal(legacyRows(t), 4);
		assert.equal(await legacyRecords(t), 4);
	}

	// A box without face models names none either, so a chunk with nothing found in it stops the job the same way.
	const u = await scene();
	await assert.rejects(saveChunk(u, { ...emptyChunk([0, 1, 2, 3]), faceModel: undefined }), (e: Error) => e.name === "FaceReindexStop");
	assert.equal((u.db.tables.mcp_jobs[0].result as { faceReindex: { stopped: string } }).faceReindex.stopped, "face-model");
	assert.equal(tallyOf(u), 0);
	assert.equal(faceTallyOf(indexRowOf(u).index_reach, JOB), null, "nothing counted");
});

test("a chunk the store refuses is tried once more and then stops the job; a chunk of a file the job does not name stops it too", async () => {
	const s = await scene();
	let refused = 0;
	const refuse: StoreFetch = async (url, init) => {
		if (url.includes(`/namespaces/${ns(DETECTION_NAMESPACE.face)}`) && !url.includes("/query")) {
			refused += 1;
			return new Response("unavailable", { status: 503 });
		}
		return s.store.fetch(url, init);
	};
	try {
		await assert.rejects(saveChunk(s, chunkOf(newFaces()), refuse), /503/);
	} finally {
		resetStoreBreaker();
	}
	assert.equal(refused, 2);
	assert.equal(rowsOf(s).filter((r) => r.model === FACE_MODEL).length, 0, "no row without its record");
	assert.equal(legacyRows(s), 4);
	const job = s.db.tables.mcp_jobs[0];
	assert.equal(job.status, "error");
	assert.equal((job.result as { faceReindex: { stopped: string } }).faceReindex.stopped, "not-saved");

	const t = await scene();
	await assert.rejects(saveChunk(t, { ...chunkOf(newFaces()), fileId: "z" }), /does not name HighLevel::z/);
	assert.equal(t.db.tables.mcp_jobs[0].status, "error");
	assert.equal(t.db.tables.source_face_embeddings.some((r) => r.provider_file_id === "z"), false);
});

// ─── The finish ──────────────────────────────────────────────────────────────

test("the finish leaves file a with one model's faces, and its people, matches, voice and labels found again from them", async () => {
	const s = await scene();
	await saveChunk(s, chunkOf(newFaces()));
	const { value, said } = await quiet(() => finish(s));
	assert.deepEqual(value, { persisted: 1, failed: 0 });
	assert.ok(said.some((l) => l.includes("[vision] face re-index of HighLevel::a done")));

	// One model: in Postgres and in the store.
	assert.deepEqual([...new Set(rowsOf(s).map((r) => r.model))], [FACE_MODEL]);
	assert.equal(rowsOf(s).length, 4);
	assert.deepEqual([...new Set((await recordsOf(s)).map(modelOf))], [FACE_MODEL]);
	assert.equal((await recordsOf(s)).length, 4);

	// Voice 0 has X's face from the new model, under its number and its pass.
	const voices = await voicesOf(s);
	assert.equal(voices.length, 1);
	assert.equal(voices[0].speaker, 0);
	assert.equal(voices[0].model, VOICE_PASS);
	assert.ok(cos(voices[0].v as number[], axis(1)) > 0.95, "the new model's X");

	// X's new faces talk as voice 0; Y's do not.
	assert.deepEqual(
		rowsOf(s)
			.map((r) => [r.t_sec, (r.box as { x: number }).x, r.speaker ?? null])
			.sort(),
		[
			[1, 104, 0],
			[2, 104, 0],
			[3, 104, 0],
			[3, 402, null],
		],
	);

	// The file's people are the new model's, matched to b's X.
	const keyA = await storeFileKey(A.provider, A.fileId);
	const people = s.store.records(PERSON_NAMESPACE.face).filter((r) => r.file === keyA);
	assert.equal(people.length, 2);
	assert.ok(people.every((p) => p.model === FACE_MODEL));
	const matches = s.db.tables.source_character_matches.map((m) => [m.from_file_id, m.to_file_id, m.kind, m.avatar_id ?? null].join(" "));
	assert.ok(matches.includes("a b face "), "a's X is b's X");
	assert.ok(!matches.includes("a c face "), "the match of the earlier people is gone");
	assert.ok(matches.includes("av1::img a face av1"), "a photo indexed with the new model is matched to the video again");
	assert.ok(
		s.db.tables.source_character_matches.some((m) => m.id === uuid(91)),
		"a photo whose face is the earlier model's keeps its matches until its own re-index",
	);

	// The tally is off the row; the rest of it, the status and the voices' state stay.
	const row = indexRowOf(s);
	assert.equal(faceTallyOf(row.index_reach, JOB), null);
	assert.equal((row.index_reach as Rec).stills, 3);
	assert.equal(row.status, "done");
	assert.equal(row.speakers_error, null);
});

test("the finish carries the voice and finds the people and labels again before any earlier face goes, and the earlier rows leave Postgres last", async () => {
	const s = await scene();
	await saveChunk(s, chunkOf(newFaces()));
	const { events, fetch } = trace(s);
	const atRematch: Rec = {};
	const out = await withStore(fetch, () =>
		replaceLegacyFaces(s.client, A, {
			saved: { jobId: JOB, faces: 4 },
			rematch: async (files) => {
				events.push("rematch");
				atRematch.files = files;
				atRematch.legacyRows = legacyRows(s);
				atRematch.legacyRecords = await legacyRecords(s);
				atRematch.voice = cos((await voicesOf(s))[0].v as number[], axis(1));
			},
		}),
	);
	assert.deepEqual(out, { faces: 4, legacyRows: 4, legacyRecords: 4, withoutReplacement: 0, voices: { kept: 0, carried: 1, dropped: 0, unjudged: 0 } });
	assert.deepEqual(atRematch.files, [A]);
	assert.equal(atRematch.legacyRows, 4, "every earlier row is there while the people are found again");
	assert.equal(atRematch.legacyRecords, 4);
	assert.ok((atRematch.voice as number) > 0.95, "the voice already has the new face");
	const at = (e: string) => {
		const i = events.indexOf(e);
		assert.ok(i >= 0, `${e} in ${events.join(", ")}`);
		return i;
	};
	assert.ok(at(`store ${SPEAKER_NAMESPACE}`) < at("rematch"));
	assert.ok(at("rematch") < at("db update source_face_embeddings"), "labels after the people");
	assert.ok(at("db update source_face_embeddings") < at(`store ${DETECTION_NAMESPACE.face}`), "the earlier records go after the labels");
	assert.ok(at(`store ${DETECTION_NAMESPACE.face}`) < at("db delete source_face_embeddings"), "the earlier rows go last");
	assert.equal(events.at(-1), "db update source_vision_index", "then the tally is taken off");
	assert.equal(legacyRows(s), 0);
	assert.equal(await legacyRecords(s), 0);
});

test("a finish that fails part way leaves the earlier faces, and the next try finishes the file", async () => {
	// The matches are not saved.
	const s = await scene();
	await saveChunk(s, chunkOf(newFaces()));
	await assert.rejects(
		withStore(s.store.fetch, () =>
			replaceLegacyFaces(s.client, A, {
				saved: { jobId: JOB, faces: 4 },
				rematch: async () => {
					throw new Error("the matches were not saved");
				},
			}),
		),
		/the matches were not saved/,
	);
	assert.equal(legacyRows(s), 4);
	assert.equal(await legacyRecords(s), 4);
	assert.equal(tallyOf(s), 4, "the tally stays for the next try");
	assert.ok(s.db.tables.source_character_matches.some((m) => m.id === uuid(90)), "the earlier matches stay");
	const again = await withStore(s.store.fetch, () => replaceLegacyFaces(s.client, A, { saved: { jobId: JOB, faces: 4 }, rematch: realRematch(s) }));
	assert.deepEqual(again.voices, { kept: 1, carried: 0, dropped: 0, unjudged: 0 }, "the voice the first try carried is the new model's");
	assert.equal(again.legacyRows, 4);
	assert.equal(legacyRows(s), 0);
	assert.equal(await legacyRecords(s), 0);
	assert.deepEqual([...new Set(rowsOf(s).map((r) => r.speaker ?? null))].sort(), [0, null]);

	// The store does not remove the earlier records.
	const t = await scene();
	await saveChunk(t, chunkOf(newFaces()));
	// Only the removal by row id fails (lib/source/store/people.ts removeDetections).
	const refuseRemoval: StoreFetch = async (url, init) => {
		if (url.endsWith(`/namespaces/${ns(DETECTION_NAMESPACE.face)}`) && String(init.body ?? "").includes('["id","In"')) {
			return new Response("unavailable", { status: 503 });
		}
		return t.store.fetch(url, init);
	};
	try {
		await assert.rejects(
			withStore(refuseRemoval, () => replaceLegacyFaces(t.client, A, { saved: { jobId: JOB, faces: 4 }, rematch: realRematch(t) })),
			/503/,
		);
	} finally {
		resetStoreBreaker();
	}
	assert.equal(legacyRows(t), 4, "no earlier row goes while its record is in the store");
	assert.equal(await legacyRecords(t), 4);
	const { value } = await quiet(() => finish(t));
	assert.deepEqual(value, { persisted: 1, failed: 0 });
	assert.equal(legacyRows(t), 0);
	assert.equal(await legacyRecords(t), 0);
});

test("finishing a finished file again, or the same job's finish twice, removes nothing and leaves the same people, matches and labels", async () => {
	const s = await scene();
	await saveChunk(s, chunkOf(newFaces()));
	await quiet(() => finish(s));
	const done = await snapshot(s);
	const speakerWrites = () => s.store.requests.filter((r) => r.namespace === SPEAKER_NAMESPACE && r.path === "").length;
	const voiceWrites = speakerWrites();

	// A second done for the same job: its tally is gone, so nothing is removed.
	const twice = await quiet(() => finish(s));
	assert.deepEqual(twice.value, { persisted: 0, failed: 1 });
	assert.ok(twice.said.some((l) => /not every face the runner found was saved \(0 of 4\)/.test(l)));
	assert.deepEqual(await snapshot(s), done);

	// The file finished again: nothing earlier is left, and the same is found.
	const out = await withStore(s.store.fetch, () => replaceLegacyFaces(s.client, A, { rematch: realRematch(s) }));
	assert.deepEqual(out, { faces: 4, legacyRows: 0, legacyRecords: 0, withoutReplacement: 0, voices: { kept: 1, carried: 0, dropped: 0, unjudged: 0 } });
	assert.deepEqual(await snapshot(s), done);
	assert.equal(speakerWrites(), voiceWrites, "the voice is not written again");
});

test("a runner that sends its rows with its result has them saved first, then the earlier faces replaced", async () => {
	const s = await scene();
	const chunk = chunkOf(newFaces());
	const { value } = await quiet(() =>
		withStore(s.store.fetch, () =>
			persistVisionIndexResult({
				supabase: s.client,
				userId: USER,
				result: { ok: true, faceModel: FACE_MODEL, files: [{ ...A, faces: chunk.faces, appearance: chunk.appearance, objects: chunk.objects }] },
				args: ARGS,
				jobId: JOB,
			}),
		),
	);
	assert.deepEqual(value, { persisted: 1, failed: 0 });
	assert.deepEqual([...new Set(rowsOf(s).map((r) => r.model))], [FACE_MODEL]);
	assert.equal(rowsOf(s).length, 4);
	assert.equal(await legacyRecords(s), 0);
	assert.ok(cos((await voicesOf(s))[0].v as number[], axis(1)) > 0.95);
	assert.equal(s.db.writes.some((w) => w.table === "source_appearance_embeddings" || w.table === "source_object_tags"), false);
});

test("a runner that sends its rows with its result and found no faces: the earlier faces go when its run is shown whole, and stay when not", async () => {
	const inline = (s: Scene, extra: Rec) =>
		quiet(() =>
			withStore(s.store.fetch, () =>
				persistVisionIndexResult({
					supabase: s.client,
					userId: USER,
					result: {
						ok: true,
						faceModel: FACE_MODEL,
						files: [
							{ ...A, durationSec: 3.5, faces: [], appearance: emptyChunk([0, 1, 2, 3]).appearance, objects: [], timing: timing(4) },
						] as ResultFile[],
						...extra,
					} as WorkerVisionIndexResult,
					args: ARGS,
					jobId: JOB,
				}),
			),
		);
	const held = await scene();
	const before = await snapshot(held);
	const kept = await inline(held, {});
	assert.deepEqual(kept.value, { persisted: 0, failed: 1 });
	assert.ok(kept.said.some((l) => /and the runner did not say its face models were ready: left for a look/.test(l)), kept.said.join("\n"));
	assert.deepEqual(await snapshot(held), before);

	const s = await scene();
	const { value } = await inline(s, { facesReady: true });
	assert.deepEqual(value, { persisted: 1, failed: 0 });
	assert.equal(rowsOf(s).length, 0);
	assert.equal(await legacyRecords(s), 0);
	assert.equal((await voicesOf(s)).length, 0);
});

test("a voice whose earlier face the new model did not find loses its face, and the file says who is talking should run again", async () => {
	const s = await scene();
	// The new model found only Y, at 8 and 9 s.
	await saveChunk(
		s,
		chunkOf([8, 9].map((t, i) => ({ tSec: t, box: NEW_BOX.Y, embedding: near(2, 41 + i), ...FRAME }))),
	);
	const out = await withStore(s.store.fetch, () => replaceLegacyFaces(s.client, A, { saved: { jobId: JOB, faces: 2 }, rematch: realRematch(s) }));
	assert.deepEqual(out.voices, { kept: 0, carried: 0, dropped: 1, unjudged: 0 });
	assert.equal((await voicesOf(s)).length, 0);
	assert.equal(indexRowOf(s).speakers_error, VOICE_FACE_LOST_NOTE);
	assert.ok(rowsOf(s).every((r) => r.speaker == null));
	assert.equal(legacyRows(s), 0);
});

test("the earlier faces stay while the file is not ready for them to go", async () => {
	// Every other guard holds on a run shown whole; where the new model found no faces or few, one not shown whole holds too.
	const whole: FaceRunProof = { ok: true, stills: 70, reachSec: 70 };
	const cases: Array<{
		name: string;
		index?: Rec;
		chunk?: boolean;
		extraLegacy?: number;
		saved?: { jobId: string; faces: number } | null;
		proof?: FaceRunProof | null;
		error: RegExp;
	}> = [
		{ name: "its index is running", index: { status: "running" }, error: /not done/ },
		{ name: "who is talking is running on it", index: { speakers_status: "running" }, error: /who-is-talking pass is running/ },
		{ name: "a chunk the runner sent was not saved", saved: { jobId: JOB, faces: 5 }, error: /\(4 of 5\)/ },
		{ name: "another job's tally", saved: { jobId: "job-2", faces: 4 }, error: /\(0 of 4\)/ },
		{ name: "an index of the file finished while the job ran", index: { indexed_at: "2999-01-01T00:00:00.000Z" }, error: /finished while this one ran/ },
		{
			name: "the new model found no faces, and nothing shows the run was whole",
			chunk: false,
			saved: null,
			proof: null,
			error: /found no faces where the earlier one found 4, and nothing shows the run looked at the whole file: left for a look/,
		},
		{
			name: "the new model found no faces, on a runner without face models",
			chunk: false,
			saved: null,
			proof: { ok: false, why: "the runner did not say its face models were ready" },
			error: /found no faces where the earlier one found 4, and the runner did not say its face models were ready: left for a look/,
		},
		{
			name: "the new model found no faces, on stills that stop short of the earlier faces",
			chunk: false,
			saved: null,
			proof: { ok: true, stills: 1, reachSec: 1 },
			error: /found no faces where the earlier one found 4, and its stills reach 1 s and the earlier model found a face at 3 s/,
		},
		{
			name: "the new model found under a tenth as many, and nothing shows the run was whole",
			extraLegacy: 56,
			proof: null,
			error: /found 4 faces where the earlier one found 60, and nothing shows the run looked at the whole file/,
		},
		{
			name: "the new model found under a tenth as many, on a run whose detector missed stills",
			extraLegacy: 56,
			proof: { ok: false, why: "the face detector ran on 30 of its 66 stills" },
			error: /found 4 faces where the earlier one found 60, and the face detector ran on 30 of its 66 stills/,
		},
	];
	for (const c of cases) {
		const s = await scene({ index: c.index, extraLegacy: c.extraLegacy });
		if (c.chunk !== false) await saveChunk(s, chunkOf(newFaces()));
		const before = await snapshot(s);
		const writes = s.store.requests.filter((r) => r.path === "").length;
		const dbWrites = s.db.writes.length;
		await assert.rejects(
			withStore(s.store.fetch, () =>
				replaceLegacyFaces(s.client, A, {
					saved: c.saved === undefined ? { jobId: JOB, faces: 4 } : c.saved,
					proof: c.proof === undefined ? whole : c.proof,
					rematch: realRematch(s),
				}),
			),
			c.error,
			c.name,
		);
		assert.deepEqual(await snapshot(s), before, c.name);
		assert.equal(s.store.requests.filter((r) => r.path === "").length, writes, `${c.name}: nothing written to the store`);
		assert.equal(s.db.writes.length, dbWrites, `${c.name}: nothing written to the database`);
	}
});

// ─── No faces, or few ────────────────────────────────────────────────────────

test("a run is shown whole only by a result with the new model, its face models ready, no error, the detector on every still and every face it found kept", () => {
	type ProofResult = Parameters<typeof faceRunProof>[0];
	type ProofFile = Parameters<typeof faceRunProof>[1];
	const result = (extra: Partial<WorkerVisionIndexResult> = {}): ProofResult => ({ faceModel: FACE_MODEL, facesReady: true, ...extra });
	// What production returned for the screen recording: 185 stills through faces.infer, no face. A box on
	// an image from before the runner counted its face models' work sends no `faceRun`: the step timer's count stands.
	const recording: ProofFile = { ...A, durationSec: 184.6, faceCount: 0, timing: timing(185) };
	assert.deepEqual(faceRunProof(result(), recording), { ok: true, stills: 185, reachSec: 185 });
	// A photo: one still at 0 s.
	assert.deepEqual(faceRunProof(result(), { ...A, durationSec: 0, faceCount: 1, timing: timing(1, 1) }), { ok: true, stills: 1, reachSec: 1 });
	// A result that carries its rows counts the faces it holds.
	assert.equal(faceRunProof(result(), { ...A, durationSec: 3.5, faces: newFaces(), timing: timing(4, 4) }).ok, true);

	const why = (r: ProofResult, f: ProofFile) => {
		const proof = faceRunProof(r, f);
		assert.equal(proof.ok, false);
		return (proof as { why: string }).why;
	};
	// A box's Chrome names the model on everything and sends neither readiness nor step counts.
	assert.equal(why({ faceModel: FACE_MODEL }, { ...A, durationSec: 184.6, faceCount: 0 }), "the runner did not say its face models were ready");
	assert.equal(why(result({ facesReady: false }), recording), "the runner did not say its face models were ready");
	assert.equal(why({ facesReady: true }, recording), `the runner's face model is none, not ${FACE_MODEL}`);
	assert.equal(why(result({ faceModel: EARLIER_MODEL }), recording), `the runner's face model is "${EARLIER_MODEL}", not ${FACE_MODEL}`);
	// The model is the result's own, else the first a file names; none when nothing names one.
	assert.equal(faceReindexResultModel({ faceModel: FACE_MODEL, files: [{ ...A, faceModel: EARLIER_MODEL }] }), FACE_MODEL);
	assert.equal(faceReindexResultModel({ files: [{ ...A }, { ...B, faceModel: FACE_MODEL }] }), FACE_MODEL);
	assert.equal(faceReindexResultModel({ faceModel: "", files: [{ ...A, faceModel: EARLIER_MODEL }] }), EARLIER_MODEL);
	assert.equal(faceReindexResultModel({ files: [{ ...A }] }), null);
	assert.equal(faceReindexResultModel(null), null);
	assert.equal(why(result(), { ...recording, error: "fetch 404" }), "the runner failed on the file (fetch 404)");
	assert.equal(why(result(), { ...recording, timing: undefined }), "the result does not say how many stills went through the face detector");
	assert.equal(why(result(), { ...recording, timing: timing(120) }), "the face detector ran on 120 of its 185 stills");
	assert.equal(why(result(), { ...recording, durationSec: undefined }), "the result does not say how long the file is");
	assert.equal(why(result(), { ...recording, faceCount: undefined }), "the result does not say how many faces the runner found");
	// The detector found faces the recognizer did not embed: it could not have found the people either.
	assert.equal(why(result(), { ...recording, timing: timing(185, 3) }), "the detector found 3 faces and the runner kept 0");

	// A box that counts what its face models did (workers/ai-image-video/src/vision-index.mjs makeFaceRunTally) is read by its count.
	const clean = { stills: 185, stillsFailed: 0, faces: 0, facesFailed: 0 };
	const counted = (faceRun: unknown, extra: Partial<ProofFile> = {}): ProofFile => ({ ...recording, faceRun, ...extra });
	assert.deepEqual(faceRunProof(result(), counted(clean)), { ok: true, stills: 185, reachSec: 185 });
	assert.deepEqual(faceRunProof(result(), counted({ ...clean, faces: 3 }, { faceCount: 3, timing: timing(185, 3) })), { ok: true, stills: 185, reachSec: 185 });
	// The hole it closes: a detector that loaded and then threw on every still, each run counted by the step timer (timing(185)).
	assert.equal(
		why(result(), counted({ ...clean, stills: 0, stillsFailed: 185, error: "CUDA failure 700: an illegal memory access" })),
		"the face detector failed on 185 of its 185 stills (CUDA failure 700: an illegal memory access)",
	);
	// One still is enough to hold the file: it is a still the new model did not look at.
	assert.equal(
		why(result(), counted({ ...clean, stills: 184, stillsFailed: 1, error: "the face detector gave no cls_8" })),
		"the face detector failed on 1 of its 185 stills (the face detector gave no cls_8)",
	);
	assert.equal(why(result(), counted({ ...clean, stills: 120 })), "the face detector finished 120 of its 185 stills");
	// Faces the detector found that were not embedded, counted where they failed.
	assert.equal(
		why(result(), counted({ ...clean, faces: 2, facesFailed: 1, error: "AuraFace run failed" }, { faceCount: 2, timing: timing(185, 3) })),
		"1 of the 3 faces the detector found were not embedded (AuraFace run failed)",
	);
	// A count that is not one is never read as a whole run.
	for (const bad of [null, "185", [], { ...clean, stillsFailed: -1 }, { ...clean, stills: 1.5 }, { stills: 185 }]) {
		assert.equal(why(result(), counted(bad)), "the runner's count of what its face models did cannot be read", JSON.stringify(bad));
	}
	// Everything else still applies to a counted run.
	assert.equal(why(result({ facesReady: false }), counted(clean)), "the runner did not say its face models were ready");
	assert.equal(why(result(), counted(clean, { faceCount: undefined })), "the result does not say how many faces the runner found");
	assert.equal(why(result(), counted(clean, { timing: timing(185, 3) })), "the detector found 3 faces and the runner kept 0");
});

/** YuNet's output for a 640 square: no face, or one at a stride-32 cell (workers/ai-image-video/src/vision-index.mjs decodeYunet). */
function yunetOut(face?: { col: number; row: number }): Rec {
	const out: Rec = {};
	for (const stride of [8, 16, 32]) {
		const cols = 640 / stride;
		const cls = new Float32Array(cols * cols);
		const obj = new Float32Array(cols * cols);
		const bbox = new Float32Array(cols * cols * 4);
		if (face && stride === 32) {
			const i = face.row * cols + face.col;
			cls[i] = 1;
			obj[i] = 1;
			bbox.set([0.5, 0.5, Math.log(2), Math.log(2)], i * 4);
		}
		Object.assign(out, { [`cls_${stride}`]: { data: cls }, [`obj_${stride}`]: { data: obj }, [`bbox_${stride}`]: { data: bbox } });
	}
	return out;
}

/** ORT's Tensor, for a session double that does not read its input. */
class InputTensor {
	constructor(
		readonly type: string,
		readonly data: Float32Array,
		readonly dims: number[],
	) {}
}

test("a box counts each still its face detector finished or failed on, and each face it found that was not embedded", async () => {
	const frame = { width: 128, height: 72, data: new Uint8Array(128 * 72 * 3).fill(90) };
	const runs: Array<() => Rec> = [];
	const deps = { ready: () => FACE_MODEL, Tensor: InputTensor, session: { inputNames: ["input"], run: async () => (runs.shift() as () => Rec)() } };
	const detect = (answer: () => Rec) => {
		runs.push(answer);
		return detectFacesRun(frame, frame.width, frame.height, deps);
	};

	const found = await detect(() => yunetOut({ col: 5, row: 4 }));
	assert.equal(found.ok, true);
	assert.equal(found.boxes.length, 1, "one face, in frame pixels");
	const nobody = await detect(() => yunetOut());
	assert.deepEqual(nobody, { boxes: [], ok: true });
	// What the step timer cannot tell from nobody: a run that throws, and outputs under other names.
	const thrown = await detect(() => {
		throw new Error("CUDA failure 700: an illegal memory access\n    at InferenceSession.run");
	});
	assert.deepEqual(thrown, { boxes: [], ok: false, error: "CUDA failure 700: an illegal memory access" });
	const renamed = Object.fromEntries(Object.entries(yunetOut({ col: 5, row: 4 })).map(([k, v]) => [`out_${k}`, v]));
	const misnamed = await detect(() => renamed);
	assert.deepEqual(misnamed, { boxes: [], ok: false, error: "the face detector gave no cls_8" });
	assert.equal(yunetHeads(yunetOut()).missing, null);
	// No face models on the box: nothing was asked of the detector, and nothing is counted.
	const off = await detectFacesRun(frame, frame.width, frame.height, { ...deps, ready: () => null });
	assert.deepEqual(off, { boxes: [], ok: null });

	const tally = makeFaceRunTally();
	for (const run of [found, nobody, thrown, misnamed, off]) tally.still(run);
	// Three faces found: one embedded, one whose recognizer run threw, one with no recognizer.
	let n = 0;
	const embedded = await embedStillFaces(frame, [found.boxes[0], found.boxes[0], found.boxes[0]], 2, tally, async () => {
		n += 1;
		if (n === 2) throw new Error("AuraFace run failed");
		return n === 1 ? [1, 0, 0] : null;
	});
	assert.equal(embedded.length, 1);
	assert.deepEqual({ ...embedded[0], box: undefined }, { tSec: 2, box: undefined, embedding: [1, 0, 0], frameWidth: 128, frameHeight: 72 });
	const sent = tally.summary();
	assert.deepEqual(sent, { stills: 2, stillsFailed: 2, faces: 1, facesFailed: 2, error: "CUDA failure 700: an illegal memory access" });

	// What the box sends is what the app reads, and it holds the file.
	assert.deepEqual(faceRunCounts(sent), sent);
	const proof = faceRunProof({ faceModel: FACE_MODEL, facesReady: true }, { ...A, durationSec: 3.5, faceCount: 1, timing: timing(4, 3), faceRun: sent });
	assert.deepEqual(proof, { ok: false, why: "the face detector failed on 2 of its 4 stills (CUDA failure 700: an illegal memory access)" });
	assert.deepEqual(makeFaceRunTally().summary(), { stills: 0, stillsFailed: 0, faces: 0, facesFailed: 0 }, "no failure, no error");

	// The index counts every still and face on the file's own tally, and the count rides on the file's entry, chunked or not.
	const src = read("workers/ai-image-video/src/vision-index.mjs");
	assert.match(src, /const detected = await detectFacesRun\(frame, frameWidth, frameHeight\);\s*faceRun\?\.still\(detected\);\s*const faces = await embedStillFaces\(frame, detected\.boxes, tSec, faceRun\);/);
	assert.match(src, /const faceRun = makeFaceRunTally\(\);/);
	assert.equal((src.match(/await indexStill\(frame, (?:0|t), faceRun\)/g) ?? []).length, 2, "a photo's still and each video still");
	assert.match(src, /counts: saver\.counts\(\),\s*faceRun: ran,/);
	assert.match(src, /\.\.\.\(file\.faceRun \? \{ faceRun: file\.faceRun \} : \{\}\),/);
});

test("a file the new model found no faces in loses its earlier faces on a run shown whole: dependents first, then the earlier records, the earlier rows last", async () => {
	const s = await scene();
	await saveChunk(s, emptyChunk([0, 1, 2, 3]));
	assert.equal(tallyOf(s), 0);
	assert.ok(faceTallyOf(indexRowOf(s).index_reach, JOB), "a chunk with nothing found is counted too");
	markDone(s, shownWhole(0));
	const { events, fetch } = trace(s);
	const { value, said } = await quiet(() => finish(s, shownWhole(0), fetch));
	assert.deepEqual(value, { persisted: 1, failed: 0 });
	assert.ok(
		said.some((l) =>
			l.includes("[vision] face re-index of HighLevel::a done without replacement: 4 earlier faces removed, the new model found 0 (job job-1)"),
		),
		said.join("\n"),
	);

	// Nothing of either model is left of a's faces: rows, records, people, face matches.
	assert.equal(rowsOf(s).length, 0);
	assert.equal((await recordsOf(s)).length, 0);
	const keyA = await storeFileKey(A.provider, A.fileId);
	assert.deepEqual(
		s.store.records(PERSON_NAMESPACE.face).filter((r) => r.file === keyA),
		[],
		"no person is rebuilt from the earlier faces",
	);
	assert.equal(
		s.db.tables.source_character_matches.some((m) => m.from_file_id === "a"),
		false,
		"the match of the earlier people is gone, and none is made from them",
	);
	assert.ok(
		s.db.tables.source_character_matches.some((m) => m.id === uuid(91)),
		"a photo whose face is the earlier model's keeps its matches until its own re-index",
	);

	// The voice the earlier face was given loses it, and who is talking is asked for again.
	assert.equal((await voicesOf(s)).length, 0);
	const row = indexRowOf(s);
	assert.equal(row.speakers_error, VOICE_FACE_LOST_NOTE);
	assert.equal(row.status, "done");
	assert.equal(faceTallyOf(row.index_reach, JOB), null, "the tally is off the row");
	assert.equal((row.index_reach as Rec).stills, 3);

	// The order: the voice, the people and matches, the labels, then the earlier records, then the earlier rows.
	const at = (e: string) => {
		const i = events.indexOf(e);
		assert.ok(i >= 0, `${e} in ${events.join(", ")}`);
		return i;
	};
	assert.ok(at(`store ${SPEAKER_NAMESPACE}`) < at(`store ${PERSON_NAMESPACE.face}`));
	assert.ok(at(`store ${PERSON_NAMESPACE.face}`) < at("db delete source_character_matches"));
	assert.ok(at("db delete source_character_matches") < at("db update source_face_embeddings"), "the labels after the people");
	assert.ok(at("db update source_face_embeddings") < at(`store ${DETECTION_NAMESPACE.face}`), "the earlier records go after the labels");
	assert.ok(at(`store ${DETECTION_NAMESPACE.face}`) < at("db delete source_face_embeddings"), "the earlier rows go last");
	assert.equal(events.at(-1), "db update mcp_jobs", "then the job's result is noted");

	// The job's result says so, beside what the runner sent, and the driver reads the file as finished.
	const job = s.db.tables.mcp_jobs[0];
	const result = job.result as Rec;
	assert.deepEqual((result.faceReindex as Rec).withoutReplacement, { "HighLevel::a": { earlier: 4, found: 0 } });
	assert.equal((result.files as Rec[])[0].faceCount, 0);
	assert.equal(result.facesReady, true);
	assert.deepEqual(faceReindexJobState(job, A, 0), { state: "done", withoutReplacement: { earlier: 4, found: 0 } });

	// Twice changes nothing: the same job's done again (its tally is gone), and the file finished again.
	const done = await snapshot(s);
	const noted = structuredClone(job.result);
	const again = await quiet(() => finish(s, shownWhole(0)));
	assert.deepEqual(again.value, { persisted: 0, failed: 1 });
	assert.deepEqual(await snapshot(s), done);
	const out = await withStore(s.store.fetch, () => replaceLegacyFaces(s.client, A, { rematch: realRematch(s) }));
	assert.deepEqual(out, { faces: 0, legacyRows: 0, legacyRecords: 0, withoutReplacement: 0, voices: { kept: 0, carried: 0, dropped: 0, unjudged: 0 } });
	assert.deepEqual(await snapshot(s), done);
	assert.deepEqual(job.result, noted);
});

test("a file the new model found under a tenth as many faces in loses its earlier faces on a run shown whole", async () => {
	const s = await scene({ extraLegacy: 56 });
	await saveChunk(s, chunkOf(newFaces()));
	// 66 s: stills 0 to 65, reaching the last earlier face at 65 s.
	const result = shownWhole(4, { durationSec: 66, timing: timing(66, 4) });
	markDone(s, result);
	const { value, said } = await quiet(() => finish(s, result));
	assert.deepEqual(value, { persisted: 1, failed: 0 });
	assert.ok(said.some((l) => l.includes("done without replacement: 60 earlier faces removed, the new model found 4")), said.join("\n"));
	assert.deepEqual([...new Set(rowsOf(s).map((r) => r.model))], [FACE_MODEL]);
	assert.equal(rowsOf(s).length, 4);
	assert.equal(await legacyRecords(s), 0);
	const keyA = await storeFileKey(A.provider, A.fileId);
	assert.ok(s.store.records(PERSON_NAMESPACE.face).filter((r) => r.file === keyA).every((p) => p.model === FACE_MODEL));
	assert.ok(cos((await voicesOf(s))[0].v as number[], axis(1)) > 0.95, "the voice is carried to the face the new model found");
	assert.deepEqual(((s.db.tables.mcp_jobs[0].result as Rec).faceReindex as Rec).withoutReplacement, { "HighLevel::a": { earlier: 60, found: 4 } });
});

test("a file the new model found no faces in, whose people the store does not take, keeps its earlier faces, and the next try finishes it", async () => {
	const s = await scene();
	await saveChunk(s, emptyChunk([0, 1, 2, 3]));
	markDone(s, shownWhole(0));
	const keyA = await storeFileKey(A.provider, A.fileId);
	// Every write of face people fails: the file's earlier people cannot be taken off.
	const refusePeople: StoreFetch = async (url, init) => {
		if (url.endsWith(`/namespaces/${ns(PERSON_NAMESPACE.face)}`)) return new Response("unavailable", { status: 503 });
		return s.store.fetch(url, init);
	};
	try {
		const { value, said } = await quiet(() => finish(s, shownWhole(0), refusePeople));
		assert.deepEqual(value, { persisted: 0, failed: 1 });
		assert.ok(said.some((l) => /face re-index of HighLevel::a kept the earlier faces: .*503/.test(l)), said.join("\n"));
	} finally {
		resetStoreBreaker();
	}
	assert.equal(legacyRows(s), 4);
	assert.equal(await legacyRecords(s), 4);
	assert.ok(s.store.records(PERSON_NAMESPACE.face).some((r) => r.file === keyA), "the earlier people stay with the faces they point at");
	assert.ok(s.db.tables.source_character_matches.some((m) => m.id === uuid(90)), "the earlier matches stay");
	assert.ok(faceTallyOf(indexRowOf(s).index_reach, JOB), "the tally stays for the next try");
	assert.equal(((s.db.tables.mcp_jobs[0].result as Rec).faceReindex as Rec | undefined)?.withoutReplacement, undefined, "nothing noted");

	const { value } = await quiet(() => finish(s, shownWhole(0)));
	assert.deepEqual(value, { persisted: 1, failed: 0 });
	assert.equal(rowsOf(s).length, 0);
	assert.equal(await legacyRecords(s), 0);
	assert.deepEqual(
		s.store.records(PERSON_NAMESPACE.face).filter((r) => r.file === keyA),
		[],
	);
	assert.equal(
		s.db.tables.source_character_matches.some((m) => m.id === uuid(90)),
		false,
	);
	assert.equal(indexRowOf(s).speakers_error, VOICE_FACE_LOST_NOTE);
});

test("a file the new model found no faces in keeps its earlier faces when the run is not shown whole", async () => {
	const cases: Array<{ name: string; result: Partial<WorkerVisionIndexResult> & Rec; said: RegExp }> = [
		{
			// A box's Chrome: the model named, nothing else (packages/actioneditor-editor/services/browser-vision-index/client.ts).
			name: "a runner that does not say its face models were ready",
			result: { files: [{ ...A, durationSec: 3.5, faceCount: 0 }] as ResultFile[] },
			said: /found no faces where the earlier one found 4, and the runner did not say its face models were ready: left for a look/,
		},
		{
			name: "a runner that says its face models are not ready",
			result: { ...shownWhole(0), facesReady: false },
			said: /and the runner did not say its face models were ready/,
		},
		{
			// A box without face models names none (its chunks stop the job before this, as above).
			name: "a runner that names no face model",
			result: { ...shownWhole(0), faceModel: undefined, facesReady: false },
			said: /face re-index job-1: the runner's face model is none, not auraface_v1: the earlier faces stay/,
		},
		{
			name: "another model's faces",
			result: { ...shownWhole(0), faceModel: EARLIER_MODEL },
			said: /face re-index job-1: the runner's face model is "earlier_face_model", not auraface_v1: the earlier faces stay/,
		},
		{
			name: "a file that failed",
			result: shownWhole(0, { error: "fetch 404", faceCount: undefined, timing: undefined }),
			said: /face re-index of HighLevel::a kept the earlier faces: fetch 404/,
		},
		{ name: "the detector on part of the stills", result: shownWhole(0, { timing: timing(2) }), said: /and the face detector ran on 2 of its 4 stills/ },
		{
			name: "a probe that failed: one still at 0 s",
			result: shownWhole(0, { durationSec: 0, timing: timing(1) }),
			said: /and its stills reach 1 s and the earlier model found a face at 3 s/,
		},
		{ name: "faces the recognizer dropped", result: shownWhole(0, { timing: timing(4, 2) }), said: /and the detector found 2 faces and the runner kept 0/ },
		{
			// The step timer counted all 4 runs (timing(4)); the box's own count says each one failed.
			name: "a detector that failed on every still",
			result: shownWhole(0, { faceRun: { stills: 0, stillsFailed: 4, faces: 0, facesFailed: 0, error: "CUDA failure 700" } }),
			said: /found no faces where the earlier one found 4, and the face detector failed on 4 of its 4 stills \(CUDA failure 700\): left for a look/,
		},
	];
	for (const c of cases) {
		const s = await scene();
		await saveChunk(s, emptyChunk([0, 1, 2, 3]));
		markDone(s, c.result);
		const before = await snapshot(s);
		const job = structuredClone(s.db.tables.mcp_jobs[0]);
		const writes = s.store.requests.filter((r) => r.path === "").length;
		const dbWrites = s.db.writes.length;
		const { value, said } = await quiet(() => finish(s, c.result));
		assert.deepEqual(value, { persisted: 0, failed: 1 }, c.name);
		assert.ok(said.some((l) => c.said.test(l)), `${c.name}: ${said.join("\n")}`);
		assert.deepEqual(await snapshot(s), before, c.name);
		assert.deepEqual(s.db.tables.mcp_jobs[0], job, `${c.name}: the job's result is not noted`);
		assert.equal(s.store.requests.filter((r) => r.path === "").length, writes, `${c.name}: nothing written to the store`);
		assert.equal(s.db.writes.length, dbWrites, `${c.name}: nothing written to the database`);
		assert.equal(faceReindexJobState(s.db.tables.mcp_jobs[0], A, legacyRows(s)).state, "kept", c.name);
	}
});

test("a box that counts what its face models did shows a run whole with no still or face failed", async () => {
	const s = await scene();
	await saveChunk(s, emptyChunk([0, 1, 2, 3]));
	const counted = shownWhole(0, { faceRun: { stills: 4, stillsFailed: 0, faces: 0, facesFailed: 0 } });
	markDone(s, counted);
	const { value, said } = await quiet(() => finish(s, counted));
	assert.deepEqual(value, { persisted: 1, failed: 0 }, said.join("\n"));
	assert.ok(said.some((l) => l.includes("done without replacement: 4 earlier faces removed, the new model found 0")), said.join("\n"));
	assert.equal(rowsOf(s).length, 0);
	assert.equal(await legacyRecords(s), 0);
});

test("the driver reads a file whose earlier faces went without replacement as finished, and a kept one with how many faces its runner found", () => {
	const done = (result: Rec) => ({ status: "done", error: null, result });
	const note = { faceReindex: { withoutReplacement: { "HighLevel::a": { earlier: 7, found: 0 } } } };
	assert.deepEqual(faceReindexJobState(done({ ok: true, ...note }), A, 0), { state: "done", withoutReplacement: { earlier: 7, found: 0 } });
	assert.deepEqual(faceReindexJobState(done({ ok: true }), A, 0), { state: "done" });
	// Kept before the change, as production holds them: --retry-kept queues them again.
	assert.deepEqual(faceReindexJobState(done({ ok: true, facesReady: true, files: [{ ...A, faceCount: 0 }] }), A, 7), {
		state: "kept",
		why: "a guard held them (server log: face re-index of …); the runner found 0 faces where the earlier model has 7",
	});
	assert.deepEqual(faceReindexJobState(done({ ok: true, files: [{ ...A, error: "fetch 404" }] }), A, 7), { state: "kept", why: "the runner: fetch 404" });
	// A box's own count of what failed rides on the note.
	const failedRun = { stills: 0, stillsFailed: 185, faces: 0, facesFailed: 0, error: "CUDA failure 700" };
	assert.deepEqual(faceReindexJobState(done({ ok: true, facesReady: true, files: [{ ...A, faceCount: 0, faceRun: failedRun }] }), A, 7), {
		state: "kept",
		why:
			"a guard held them (server log: face re-index of …); the runner found 0 faces where the earlier model has 7;" +
			" the face detector failed on 185 stills and 0 faces were not embedded (CUDA failure 700)",
	});
	const cleanRun = { stills: 185, stillsFailed: 0, faces: 0, facesFailed: 0 };
	assert.equal(
		(faceReindexJobState(done({ ok: true, facesReady: true, files: [{ ...A, faceCount: 0, faceRun: cleanRun }] }), A, 7) as { why: string }).why,
		"a guard held them (server log: face re-index of …); the runner found 0 faces where the earlier model has 7",
	);
	assert.deepEqual(faceReindexJobState({ status: "running", result: { partial: true } }, A, 7), { state: "live" });
	assert.deepEqual(
		faceReindexJobState(
			{ status: "error", error: MCP_JOB_CANCELLED, result: { faceReindex: { stopped: "face-model", message: `the runner's face model is none, not ${FACE_MODEL}` } } },
			A,
			7,
		),
		{ state: "stopped", why: `face-model: the runner's face model is none, not ${FACE_MODEL}`, model: true },
	);
	assert.deepEqual(faceReindexJobState({ status: "error", error: "stalled" }, A, 7), { state: "failed", why: "stalled" });
	assert.deepEqual(faceReindexJobState({ status: "error", error: "stalled" }, A, 0), { state: "done" });

	// The driver classes its ledger's jobs so, and --retry-kept lets a kept file through to be queued again.
	const driver = read("scripts/reindex-legacy-faces.ts");
	assert.match(driver, /faceReindexJobState\(r, entry, legacy\.get\(k\)\?\.rows \?\? 0\)/);
	assert.match(driver, /else if \(state\?\.state === "kept" && !has\("retry-kept"\)\)/);
	// The ledger keeps the last job queued for each file.
	assert.match(driver, /if \(e\?\.jobId && e\.provider && e\.fileId\) out\.set\(keyOf\(e\), e\);/);
});

test("the driver counts a file's stills by the box's rule, and a file whose index row gives no duration from its last earlier face", () => {
	// The index row's duration, by stillTimes: the count faceRunProof holds a run to.
	assert.deepEqual(faceReindexStills({ durationSec: 184.6, lastFaceSec: 12 }), { durationSec: 184.6, stills: 185, estimated: false });
	assert.deepEqual(faceReindexStills({ durationSec: 3600 }), { durationSec: 3600, stills: 1800, estimated: false }, "2 s apart past 30 minutes");
	// None given: a face on the still at 1799 s means the file runs past it. A floor, said to be one.
	for (const durationSec of [null, undefined, 0]) {
		assert.deepEqual(faceReindexStills({ durationSec, lastFaceSec: 1799 }), { durationSec: 1800, stills: 1800, estimated: true }, String(durationSec));
	}
	assert.deepEqual(faceReindexStills({ durationSec: null, lastFaceSec: 7198 }), { durationSec: 7199, stills: 3600, estimated: true }, "never more than 2 s apart");
	assert.equal(faceReindexStills({ durationSec: null, lastFaceSec: 1799 }).stills, stillTimes(1799.5).length, "a file just past the face has as many");
	// No face past the first still: one still, as a photo (a box writes its duration as 0); estimated only with no duration at all.
	assert.deepEqual(faceReindexStills({ durationSec: 0, lastFaceSec: 0 }), { durationSec: 0, stills: 1, estimated: false });
	assert.deepEqual(faceReindexStills({ durationSec: null }), { durationSec: 0, stills: 1, estimated: true });
	assert.deepEqual(faceReindexStills({ durationSec: Number.NaN, lastFaceSec: Number.NaN }), { durationSec: 0, stills: 1, estimated: false });

	// The driver reads the last face with the rows it already pages through, and one row for --file.
	const driver = read("scripts/reindex-legacy-faces.ts");
	assert.match(driver, /\.select\("id, provider, provider_file_id, t_sec"\)\.neq\("model", FACE_MODEL\)\.order\("id"\)\.limit\(PAGE\)/);
	assert.match(driver, /\.select\("t_sec"\)[\s\S]{0,200}\.order\("t_sec", \{ ascending: false \}\)\s*\.limit\(1\)/);
	assert.match(driver, /const cost = faceReindexStills\(\{ durationSec: row\.durationSec, lastFaceSec: f\.lastSec \}\);/);
	assert.match(driver, /durationSec: r\.duration_sec == null \? null : Number\(r\.duration_sec\) \|\| 0,/);
	assert.match(driver, /\$\{c\.stills\} stills\$\{c\.estimated \? ESTIMATED : ""\}/);
	// --videos-first: every file of more than one still before any photo; otherwise reference photos last, shorter first.
	assert.match(
		driver,
		/\(videosFirst \? Number\(a\.stills <= 1\) - Number\(b\.stills <= 1\) : 0\) \|\|\s*Number\(isEntityVisionProvider\(a\.provider\)\) - Number\(isEntityVisionProvider\(b\.provider\)\) \|\|\s*a\.stills - b\.stills \|\|/,
	);
});

// ─── The voices' faces ───────────────────────────────────────────────────────

test("an earlier face is the new face in the same place at the same still, or at the nearest still within half a second", () => {
	const voice = (n: number, score = 0.8) => ({ voice: n, score });
	// Two faces in each model, read at different sizes so no boxes overlap: the same order left to right.
	const legacy: FaceRowAt[] = [
		{ id: "l1", tSec: 1, box: { x: 600, y: 100, width: 80, height: 80 } },
		{ id: "l2", tSec: 1, box: { x: 100, y: 100, width: 80, height: 80 } },
	];
	const current: FaceRowAt[] = [
		{ id: "n1", tSec: 1, box: { x: 50, y: 50, width: 40, height: 40 } },
		{ id: "n2", tSec: 1, box: { x: 300, y: 50, width: 40, height: 40 } },
	];
	assert.deepEqual(
		carryVoiceRows(legacy, current, new Map([["l1", voice(0)], ["l2", voice(1)]])),
		new Map([
			[0, ["n2"]],
			[1, ["n1"]],
		]),
	);
	// A face only the new model found: the overlap decides, at 0.3 or more.
	const one: FaceRowAt[] = [{ id: "l1", tSec: 2, box: { x: 100, y: 100, width: 100, height: 100 } }];
	const two = (x: number): FaceRowAt[] => [
		{ id: "n1", tSec: 2, box: { x, y: 105, width: 100, height: 100 } },
		{ id: "n2", tSec: 2, box: { x: 600, y: 100, width: 100, height: 100 } },
	];
	assert.deepEqual(carryVoiceRows(one, two(110), new Map([["l1", voice(0)]])), new Map([[0, ["n1"]]]));
	assert.deepEqual(carryVoiceRows(one, two(175), new Map([["l1", voice(0)]])), new Map());
	// The nearest still within half a second, and none further.
	const at = (t: number): FaceRowAt[] => [{ id: "n", tSec: t, box: { x: 100, y: 100, width: 50, height: 50 } }];
	const l: FaceRowAt[] = [{ id: "l", tSec: 3, box: { x: 100, y: 100, width: 50, height: 50 } }];
	assert.deepEqual(carryVoiceRows(l, [...at(3.4), { id: "far", tSec: 9, box: null }], new Map([["l", voice(2)]])), new Map([[2, ["n"]]]));
	assert.deepEqual(carryVoiceRows(l, at(3.6), new Map([["l", voice(2)]])), new Map());
	// A face no voice was like carries nothing.
	assert.deepEqual(carryVoiceRows(l, at(3), new Map()), new Map());
});
