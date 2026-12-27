/**
 * persistVisionIndexChunk (lib/source/vision/persist.ts): with
 * VISION_CHUNK_RPC=1 a vision index chunk is one persist_vision_chunk call
 * (the function in supabase/schema.sql) carrying
 * the same rows the table-by-table path inserts; on any error, and with the
 * flag off, it writes table by table as before.
 */
import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	persistVisionIndexChunk,
	visionChunkRpcEnabled,
	visionChunkRpcPayload,
	visionChunkWrite,
	type VisionIndexChunk,
} from "../lib/source/vision/persist";
import { FACE_MODEL } from "../lib/source/vision/shared/models";
import { storeLog as sharedStoreLog, withStore } from "./helpers/look-store";
import { schemaColumn, schemaFunction, schemaPrivileges } from "./helpers/schema-sql";


/** The namespaces the store's requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** The helper's store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function storeLog(tick?: () => number) {
	const store = sharedStoreLog(tick);
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

type Call = {
	table: string;
	op: string;
	filters: Array<[string, string, unknown]>;
	payload?: unknown;
	options?: unknown;
};

/**
 * A PostgREST-shaped fake: records every call, answers the label read with
 * ["cat"]. `row` is the file's index row before the chunk: running (the
 * conditional update takes it), done (only the keep-done update takes it) or
 * missing (the insert does).
 */
function fakeClient(
	rpcReply: () => Promise<{ data: unknown; error: { message: string } | null }> = async () => ({ data: { ok: true }, error: null }),
	row: "running" | "done" | "missing" = "running",
	/** Whose the row is; the chunk is u1's. */
	owner = "u1",
) {
	const calls: Call[] = [];
	const from = (table: string) => {
		const call: Call = { table, op: "select", filters: [] };
		const done = () => {
			calls.push(call);
			let data: unknown = null;
			if (table === "source_vision_index") {
				// Read by the id alone it is a list (whose row it is, index-row.ts); by provider and id one row's labels.
				const byId = call.filters.some(([kind]) => kind === "in");
				if (call.op === "select") data = byId ? (row === "missing" ? [] : [{ provider: "HighLevel", provider_file_id: "f1", user_id: owner }]) : { labels: ["cat"] };
				const notDone = call.filters.some(([kind]) => kind === "or");
				if (call.op === "update" && notDone) data = row === "running" ? [{ provider: "HighLevel" }] : [];
				const insertOnly = (call.options as { ignoreDuplicates?: boolean } | undefined)?.ignoreDuplicates;
				if (call.op === "upsert" && insertOnly) data = row === "missing" ? [{ provider: "HighLevel" }] : [];
			}
			return { data, error: null };
		};
		const builder: Record<string, unknown> = {};
		const add = (kind: string) => (column: string, value: unknown) => {
			call.filters.push([kind, column, value]);
			return builder;
		};
		Object.assign(builder, {
			select: () => builder,
			insert: (payload: unknown) => {
				call.op = "insert";
				call.payload = payload;
				return builder;
			},
			upsert: (payload: unknown, options: unknown) => {
				call.op = "upsert";
				call.payload = payload;
				call.options = options;
				return builder;
			},
			update: (payload: unknown) => {
				call.op = "update";
				call.payload = payload;
				return builder;
			},
			delete: () => {
				call.op = "delete";
				return builder;
			},
			eq: add("eq"),
			in: add("in"),
			or: (filter: string) => {
				call.filters.push(["or", filter, true]);
				return builder;
			},
			maybeSingle: () => Promise.resolve(done()),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(done()).then(ok, bad),
		});
		return builder;
	};
	const rpc = (name: string, args: unknown) => {
		calls.push({ table: `rpc:${name}`, op: "rpc", filters: [], payload: args });
		return rpcReply();
	};
	return { client: { from, rpc } as unknown as SupabaseClient, calls };
}

const box = { x: 10, y: 20, width: 60, height: 80 };
/** A row's id is made per save; every one reads "id" here so rows can be compared whole. */
const scrub = <T>(value: T): T =>
	JSON.parse(JSON.stringify(value).replace(/"id":"[0-9a-f-]{36}"/g, '"id":"id"')) as T;
const PIPELINE = "6f0c1a52-3b41-4c4b-9a5e-0d5b2c9f1e11";

/** Rows every kind of filter drops, beside the ones that are written. Its runner names today's face model. */
const CHUNK = {
	provider: " HighLevel ",
	fileId: "f1",
	durationSec: 75.5,
	replace: false,
	replaceFromSec: 8,
	faceModel: FACE_MODEL,
	faces: [
		{ tSec: 8, box, embedding: new Array(512).fill(0.25), frameWidth: 1280, frameHeight: 720 },
		{ tSec: 9, box: { x: 0, y: 0, width: 4, height: 4 }, embedding: new Array(512).fill(0.25), frameWidth: 1280, frameHeight: 720 },
		{ tSec: 9, box, embedding: new Array(100).fill(0.25), frameWidth: 1280, frameHeight: 720 },
	],
	appearance: [
		{ tSec: 8, box, embedding: new Array(384).fill(-0.125) },
		{ tSec: 10, box, embedding: new Array(383).fill(0) },
	],
	objects: [
		{ tSec: 8, label: "Dog", score: 0.97, box },
		{ tSec: 11, label: "cell_phone", score: 0.91, box },
		{ tSec: 12, label: "dog", score: 0.4, box },
		{ tSec: 12, label: "unicorn", score: 0.99, box },
	],
	text: [
		{ tSec: 3, tEndSec: 5.25, text: "  Order now  ", textScore: 0.8, box, score: 0.9, frameWidth: 1280.4, frameHeight: 720 },
		{ tSec: 3, text: "", box, score: 0.5, frameWidth: 1280, frameHeight: 720 },
		{ tSec: 4, box: { x: 0, y: 0, width: 0, height: 1 }, score: 0.5, frameWidth: 1280, frameHeight: 720 },
	],
} as unknown as VisionIndexChunk;

const FILE = { provider: "HighLevel", provider_file_id: "f1" };
/** What the table-by-table path wrote for CHUNK before VISION_CHUNK_RPC (main at 5a2fa41c). */
const TEXT_ROWS = [
	{ ...FILE, t_sec: 3, t_end_sec: 5.25, box, score: 0.9, frame_width: 1280, frame_height: 720, text: "Order now", text_score: 0.8 },
	{ ...FILE, t_sec: 3, t_end_sec: null, box, score: 0.5, frame_width: 1280, frame_height: 720, text: null, text_score: null },
];
const FACE_ROWS = [{ id: "id", ...FILE, t_sec: 8, box, model: FACE_MODEL }];
const APPEARANCE_ROWS = [{ id: "id", ...FILE, t_sec: 8, box, model: "dinov2_small" }];
const OBJECT_ROWS = [
	{ ...FILE, t_sec: 8, label: "dog", score: 0.97, box },
	{ ...FILE, t_sec: 11, label: "cell phone", score: 0.91, box },
];
const fileFilters: Array<[string, string, unknown]> = [
	["eq", "provider", "HighLevel"],
	["eq", "provider_file_id", "f1"],
];
const WHOSE_ROW: Call = { table: "source_vision_index", op: "select", filters: [["in", "provider_file_id", ["f1"]]] };
const TABLE_BY_TABLE: Call[] = [
	WHOSE_ROW,
	{ table: "source_face_embeddings", op: "delete", filters: [...fileFilters, ["in", "t_sec", [8, 11]]] },
	{ table: "source_appearance_embeddings", op: "delete", filters: [...fileFilters, ["in", "t_sec", [8, 11]]] },
	{ table: "source_object_tags", op: "delete", filters: [...fileFilters, ["in", "t_sec", [8, 11]]] },
	{ table: "source_text_regions", op: "delete", filters: [...fileFilters, ["eq", "source", "index"], ["in", "t_sec", [3]]] },
	{ table: "source_text_regions", op: "insert", filters: [], payload: TEXT_ROWS },
	{ table: "source_face_embeddings", op: "insert", filters: [], payload: FACE_ROWS },
	{ table: "source_appearance_embeddings", op: "insert", filters: [], payload: APPEARANCE_ROWS },
	{ table: "source_object_tags", op: "insert", filters: [], payload: OBJECT_ROWS },
	{ table: "source_vision_index", op: "select", filters: fileFilters },
	{
		table: "source_vision_index",
		op: "update",
		filters: [...fileFilters, ["or", "status.is.null,status.neq.done", true]],
		payload: {
			user_id: "u1",
			...FILE,
			pipeline_id: PIPELINE,
			status: "running",
			labels: ["cat", "dog", "cell phone"],
			duration_sec: 75.5,
			error: null,
		},
	},
];
const RPC_PAYLOAD = {
	provider: "HighLevel",
	fileId: "f1",
	userId: "u1",
	pipelineId: PIPELINE,
	durationSec: 75.5,
	clear: { stills: [8, 11], text: [3] },
	text: TEXT_ROWS,
	faces: FACE_ROWS,
	appearance: APPEARANCE_ROWS,
	objects: OBJECT_ROWS,
	labels: ["dog", "cell phone"],
};

/** Saves with the source store standing by: it takes the chunk's vectors and says nothing. */
const persistChunk = (client: SupabaseClient, chunk: VisionIndexChunk = CHUNK, store = storeLog()) =>
	withStore(store.fetch, () => persistVisionIndexChunk({ supabase: client, userId: "u1", pipelineId: PIPELINE, chunk }));

afterEach(() => {
	delete process.env.VISION_CHUNK_RPC;
});

test("the flag is off unless VISION_CHUNK_RPC is 1 or true, read at call time", () => {
	assert.equal(visionChunkRpcEnabled({}), false);
	assert.equal(visionChunkRpcEnabled({ VISION_CHUNK_RPC: "" }), false);
	assert.equal(visionChunkRpcEnabled({ VISION_CHUNK_RPC: "0" }), false);
	assert.equal(visionChunkRpcEnabled({ VISION_CHUNK_RPC: "yes" }), false);
	assert.equal(visionChunkRpcEnabled({ VISION_CHUNK_RPC: "1" }), true);
	assert.equal(visionChunkRpcEnabled({ VISION_CHUNK_RPC: " TRUE " }), true);
	process.env.VISION_CHUNK_RPC = "1";
	assert.equal(visionChunkRpcEnabled(), true);
	delete process.env.VISION_CHUNK_RPC;
	assert.equal(visionChunkRpcEnabled(), false);
});

test("flag off: the chunk is written table by table, exactly as before", async () => {
	const { client, calls } = fakeClient();
	await persistChunk(client);
	assert.deepEqual(scrub(calls), TABLE_BY_TABLE);
});

test("a chunk that lands after its pass finished leaves the done row done; a missing row is added running", async () => {
	const indexWrites = (calls: Call[]) =>
		calls.filter((c) => c.table === "source_vision_index" && c.op !== "select");
	const late = fakeClient(undefined, "done");
	await persistChunk(late.client);
	const lateWrites = indexWrites(late.calls);
	assert.deepEqual(
		lateWrites.map((c) => c.op),
		["update", "upsert", "update"],
		"the running update misses a done row, the insert finds it there, and the last update keeps it done",
	);
	assert.deepEqual(lateWrites[1].options, { onConflict: "provider,provider_file_id", ignoreDuplicates: true });
	const kept = lateWrites[2];
	assert.deepEqual(kept.filters, fileFilters, "the keep-done update is not limited by status");
	assert.equal("status" in (kept.payload as object), false, "the keep-done update never names a status");
	assert.equal("error" in (kept.payload as object), false);
	assert.deepEqual((kept.payload as { labels: string[] }).labels, ["cat", "dog", "cell phone"], "the chunk's labels still join");

	const fresh = fakeClient(undefined, "missing");
	await persistChunk(fresh.client);
	const freshWrites = indexWrites(fresh.calls);
	assert.deepEqual(freshWrites.map((c) => c.op), ["update", "upsert"], "a missing row is inserted and nothing follows");
	assert.equal((freshWrites[1].payload as { status: string }).status, "running");

	const sql = schemaFunction("persist_vision_chunk");
	assert.match(sql, /status = case when v\.status = 'done' then v\.status else excluded\.status end/);
	assert.match(sql, /error = case when v\.status = 'done' then v\.error else excluded\.error end/);
});

test("flag on: one persist_vision_chunk call carries the very rows the inserts send, and nothing else is called", async () => {
	process.env.VISION_CHUNK_RPC = "1";
	const { client, calls } = fakeClient();
	await persistChunk(client);
	assert.equal(calls.length, 2, "whose row it is, then one statement per chunk");
	assert.deepEqual(calls[0], WHOSE_ROW);
	assert.equal(calls[1].table, "rpc:persist_vision_chunk");
	assert.deepEqual(scrub(calls[1].payload), { p: RPC_PAYLOAD });
	// The payload survives JSON unchanged (what PostgREST receives).
	assert.equal(JSON.stringify(calls[1].payload).includes("embedding"), false, "no vector goes to the database");
});

test("a chunk leaves the file's row with the first account that had it indexed, flag on or off", async () => {
	for (const flag of ["0", "1"]) {
		process.env.VISION_CHUNK_RPC = flag;
		for (const row of ["running", "done"] as const) {
			const { client, calls } = fakeClient(undefined, row, "somebody-else");
			await persistChunk(client);
			const written = calls.filter((c) => c.table === "source_vision_index" && c.op !== "select").map((c) => (c.payload as { user_id: string }).user_id);
			const sent = calls.filter((c) => c.op === "rpc").map((c) => (c.payload as { p: { userId: string } }).p.userId);
			assert.deepEqual([...new Set([...written, ...sent])], ["somebody-else"], `flag ${flag}, a ${row} row`);
		}
	}
});

test("the builder gives the same rows, clear times and labels whichever path sends them", () => {
	const write = visionChunkWrite("HighLevel", "f1", CHUNK);
	const byTable = (table: string, op: string) => TABLE_BY_TABLE.find((c) => c.table === table && c.op === op);
	assert.deepEqual(write.text, byTable("source_text_regions", "insert")?.payload);
	assert.deepEqual(scrub(write.faces), byTable("source_face_embeddings", "insert")?.payload);
	assert.deepEqual(scrub(write.appearance), byTable("source_appearance_embeddings", "insert")?.payload);
	assert.deepEqual(write.objects, byTable("source_object_tags", "insert")?.payload);
	assert.deepEqual(write.clear.stills, byTable("source_face_embeddings", "delete")?.filters.at(-1)?.[2]);
	assert.deepEqual(write.clear.text, byTable("source_text_regions", "delete")?.filters.at(-1)?.[2]);
	const payload = visionChunkRpcPayload("HighLevel", "f1", write, { userId: "u1", pipelineId: PIPELINE, durationSec: 75.5 });
	assert.deepEqual(scrub(payload), RPC_PAYLOAD);
	assert.deepEqual(write.vectors.faces, [{ id: write.faces[0].id, tSec: 8, embedding: new Array(512).fill(0.25) }], "a vector is kept beside its row, by the row's id");
	assert.notEqual(write.faces[0].id, write.appearance[0].id);
	assert.deepEqual(visionChunkRpcPayload("HighLevel", "f1", write, { userId: "u1" }).pipelineId, null);
	assert.deepEqual(visionChunkRpcPayload("HighLevel", "f1", write, { userId: "u1" }).durationSec, null);
});

test("an empty chunk sends no rows and clears nothing, either way", async () => {
	const empty = { provider: "HighLevel", fileId: "f1", replace: true } as VisionIndexChunk;
	const off = fakeClient();
	await persistChunk(off.client, empty);
	assert.deepEqual(off.calls.map((c) => `${c.table}:${c.op}`), ["source_vision_index:select", "source_vision_index:select", "source_vision_index:update"]);
	process.env.VISION_CHUNK_RPC = "1";
	const on = fakeClient();
	await persistChunk(on.client, empty);
	assert.deepEqual(on.calls[1].payload, {
		p: {
			provider: "HighLevel",
			fileId: "f1",
			userId: "u1",
			pipelineId: PIPELINE,
			durationSec: null,
			clear: { stills: [], text: [] },
			text: [],
			faces: [],
			appearance: [],
			objects: [],
			labels: [],
		},
	});
});

test("an RPC error, or a call that throws, falls back to the table-by-table writes", async () => {
	process.env.VISION_CHUNK_RPC = "1";
	const warn = console.warn;
	const warned: string[] = [];
	console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
	try {
		const missing = fakeClient(async () => ({
			data: null,
			error: { message: "Could not find the function public.persist_vision_chunk(p) in the schema cache" },
		}));
		await persistChunk(missing.client);
		assert.equal(missing.calls[1].table, "rpc:persist_vision_chunk");
		assert.deepEqual(scrub(missing.calls.filter((c) => c.op !== "rpc")), TABLE_BY_TABLE);
		const thrown = fakeClient(async () => {
			throw new Error("fetch failed");
		});
		await persistChunk(thrown.client);
		assert.deepEqual(scrub(thrown.calls.filter((c) => c.op !== "rpc")), TABLE_BY_TABLE);
	} finally {
		console.warn = warn;
	}
	assert.equal(warned.length, 2);
	assert.match(warned[0], /persist_vision_chunk failed, saving table by table: Could not find the function/);
	assert.match(warned[1], /fetch failed/);
});

test("the chunk's vectors go to the source store before any row, with the records at its still times removed", async () => {
	for (const flag of ["0", "1"]) {
		process.env.VISION_CHUNK_RPC = flag;
		let n = 0;
		const store = storeLog(() => ++n);
		const { client, calls } = fakeClient();
		await persistChunk(client, CHUNK, store);
		assert.equal(store.requests.length, 2, "one request a kind");
		// Each to the account's own namespace, never the shared name.
		assert.ok(sentTo.has(ns("source-face-v1")) && sentTo.has(ns("source-appearance-v1")));
		assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
		for (const [namespace, table, dim] of [
			["source-face-v1", "source_face_embeddings", 512],
			["source-appearance-v1", "source_appearance_embeddings", 384],
		] as const) {
			const [write] = store.writes(namespace);
			const [, [byFile, byTime]] = write.body.delete_by_filter as [string, Array<[string, string, unknown]>];
			assert.deepEqual(byTime, ["t_ms", "In", [8000, 11000]], "the chunk's still times, as the rows are cleared");
			const rows = write.body.upsert_rows as Array<{ id: string; file: string; t_ms: number; v: number[] }>;
			assert.equal(rows.length, 1);
			assert.equal(rows[0].file, byFile[2]);
			assert.match(rows[0].file, /^[0-9a-f]{20}$/, "the file is named by a hash");
			assert.equal(rows[0].t_ms, 8000);
			assert.equal(rows[0].v.length, dim);
			const sent = flag === "1" ? (calls[1].payload as { p: Record<string, Array<{ id: string }>> }).p[table === "source_face_embeddings" ? "faces" : "appearance"] : (calls.find((c) => c.table === table && c.op === "insert")?.payload as Array<{ id: string }>);
			assert.equal(rows[0].id, `${rows[0].file}:${sent[0].id.replace(/-/g, "")}`, "the record is named by its row's id");
			assert.equal(JSON.stringify(write.body).includes("HighLevel"), false, "no provider or file id is sent");
		}
	}
	// A store that refuses fails the save before the database is touched.
	delete process.env.VISION_CHUNK_RPC;
	const { client, calls } = fakeClient();
	await assert.rejects(
		withStore(
			async () => new Response("no", { status: 500 }),
			() => persistVisionIndexChunk({ supabase: client, userId: "u1", pipelineId: PIPELINE, chunk: CHUNK }),
		),
		/turbopuffer POST source-(face|appearance)-v1 500/,
	);
	assert.equal(calls.length, 0);
});

test("a chunk whose runner names no face model, or another, writes none of its faces and the rest as ever, flag on or off, and says so once", async () => {
	const warn = console.warn;
	const warned: string[] = [];
	console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
	try {
		for (const flag of ["0", "1"]) {
			process.env.VISION_CHUNK_RPC = flag;
			for (const [faceModel, named] of [
				[undefined, "none"],
				["earlier_face_model", '"earlier_face_model"'],
			] as const) {
				const why = `flag ${flag}, face model ${named}`;
				const { client, calls } = fakeClient();
				const store = storeLog();
				warned.length = 0;
				await persistChunk(client, { ...CHUNK, faceModel }, store);
				if (flag === "1") {
					assert.equal(calls.length, 2, why);
					assert.deepEqual(scrub(calls[1].payload), { p: { ...RPC_PAYLOAD, faces: [] } }, why);
				} else {
					assert.deepEqual(
						scrub(calls),
						TABLE_BY_TABLE.filter((c) => !(c.table === "source_face_embeddings" && c.op === "insert")),
						`${why}: the same writes, no face row among them`,
					);
				}
				// The face records at the chunk's stills are cleared as their rows are, and none is written.
				const [faces] = store.writes("source-face-v1");
				assert.equal(faces.body.upsert_rows, undefined, why);
				assert.deepEqual((faces.body.delete_by_filter as [string, unknown[]])[1][1], ["t_ms", "In", [8000, 11000]], why);
				assert.equal((store.writes("source-appearance-v1")[0].body.upsert_rows as unknown[]).length, 1, why);
				assert.deepEqual(warned, [`[vision] HighLevel::f1: left out 1 faces: the runner's face model is ${named}, not ${FACE_MODEL}`], why);
			}
		}
		// Today's model: the face row and its record are written, and nothing is said.
		warned.length = 0;
		process.env.VISION_CHUNK_RPC = "0";
		const { client, calls } = fakeClient();
		const store = storeLog();
		await persistChunk(client, CHUNK, store);
		assert.deepEqual(scrub(calls.find((c) => c.table === "source_face_embeddings" && c.op === "insert")?.payload), FACE_ROWS);
		assert.deepEqual((store.writes("source-face-v1")[0].body.upsert_rows as Array<{ model: string }>).map((r) => r.model), [FACE_MODEL]);
		assert.deepEqual(warned, []);
	} finally {
		console.warn = warn;
	}
});

test("a chunk without a file is refused before anything is written, flag on or off", async () => {
	for (const flag of ["0", "1"]) {
		process.env.VISION_CHUNK_RPC = flag;
		const { client, calls } = fakeClient();
		await assert.rejects(persistChunk(client, { provider: " ", fileId: "f1" } as VisionIndexChunk), /vision chunk needs a file/);
		assert.equal(calls.length, 0);
	}
});

// ── The function in the schema ──────────────────────────────────────────

const sql = schemaFunction("persist_vision_chunk");
/** The SQL without its comments. */
const code = sql.replace(/--[^\n]*/g, "");

test("the function is security definer with an empty search_path, and only the service role may call it", () => {
	assert.match(code, /^CREATE OR REPLACE FUNCTION "public"\."persist_vision_chunk"\("p" "jsonb"\) RETURNS "jsonb"\s+LANGUAGE "plpgsql" SECURITY DEFINER\s+SET "search_path" TO ''\s+AS \$\$/);
	assert.equal(
		schemaPrivileges("persist_vision_chunk"),
		[
			'REVOKE ALL ON FUNCTION "public"."persist_vision_chunk"("p" "jsonb") FROM PUBLIC;',
			'GRANT ALL ON FUNCTION "public"."persist_vision_chunk"("p" "jsonb") TO "service_role";',
		].join("\n"),
	);
});

test("there is one function, and it names every table with its schema", () => {
	assert.equal((code.match(/CREATE OR REPLACE FUNCTION/g) ?? []).length, 1);
	// Every table name is qualified: the search_path is empty.
	for (const table of ["source_face_embeddings", "source_appearance_embeddings", "source_object_tags", "source_text_regions", "source_vision_index"]) {
		const all = code.match(new RegExp(`\\b${table}\\b`, "g"))?.length ?? 0;
		const qualified = code.match(new RegExp(`\\bpublic\\.${table}\\b`, "g"))?.length ?? 0;
		assert.ok(all > 0, `${table} is written`);
		assert.equal(qualified, all, `${table} is always schema-qualified`);
	}
});

test("the function clears the same times the table-by-table path clears, and only the index's own text", () => {
	for (const table of ["source_face_embeddings", "source_appearance_embeddings", "source_object_tags"]) {
		assert.match(code, new RegExp(`delete from public\\.${table}\\s+where provider = v_provider and provider_file_id = v_file_id\\s+and t_sec = any \\(v_stills\\);`));
	}
	assert.match(code, /delete from public\.source_text_regions\s+where provider = v_provider and provider_file_id = v_file_id\s+and source = 'index'\s+and t_sec = any \(v_lines\);/);
	assert.match(code, /on conflict \(provider, provider_file_id\) do update/);
	assert.match(code, /'running',/);
	assert.match(code, /unnest\(v\.labels \|\| excluded\.labels\) with ordinality/, "earlier labels first, then the chunk's");
});

test("the SQL reads exactly the payload's keys and inserts exactly the payload rows' columns", () => {
	const payload = visionChunkRpcPayload("HighLevel", "f1", visionChunkWrite("HighLevel", "f1", CHUNK), { userId: "u1" });
	const read = new Set<string>();
	for (const m of code.matchAll(/\bp\s*->>?\s*'(\w+)'/g)) read.add(m[1]);
	for (const m of code.matchAll(/\bp\s*#>\s*'\{(\w+),(\w+)\}'/g)) read.add(`${m[1]}.${m[2]}`);
	const sent = new Set<string>();
	for (const [key, value] of Object.entries(payload)) {
		if (key === "clear") for (const sub of Object.keys(value as object)) sent.add(`clear.${sub}`);
		else sent.add(key);
	}
	assert.deepEqual([...read].sort(), [...sent].sort());

	const rowsFor: Record<string, Array<Record<string, unknown>>> = {
		source_text_regions: payload.text,
		source_face_embeddings: payload.faces,
		source_appearance_embeddings: payload.appearance,
		source_object_tags: payload.objects,
	};
	for (const [table, rows] of Object.entries(rowsFor)) {
		const m = code.match(new RegExp(`insert into public\\.${table}\\s*\\(([^)]*)\\)\\s*select ([\\s\\S]*?)\\s+from jsonb_populate_recordset\\(\\s*null::public\\.${table},\\s*coalesce\\(p -> '(\\w+)'`));
		assert.ok(m, `${table} is inserted from its own row type`);
		const columns = m[1].split(",").map((c) => c.trim());
		const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
		assert.deepEqual([...columns].sort(), [...keys].sort(), `${table}: the insert's columns are the TS row's keys`);
		const values = m[2].split(",").map((v) => v.trim());
		assert.deepEqual(values.slice(0, 2), ["v_provider", "v_file_id"], `${table}: the file comes from the top of p`);
		assert.deepEqual(values.slice(2), columns.slice(2).map((c) => `r.${c}`), `${table}: every other column from the row`);
		assert.equal(payload[m[3] as keyof typeof payload], rows, `${table} reads p.${m[3]}, which holds its rows`);
	}
});

test("the function inserts each face row's own model, so the column's default (today's model) never names one", () => {
	assert.match(
		code,
		/insert into public\.source_face_embeddings\s*\(provider, provider_file_id, id, t_sec, box, model\)\s*select v_provider, v_file_id, r\.id, r\.t_sec, r\.box, r\.model\s/,
	);
	const faces = visionChunkWrite("HighLevel", "f1", CHUNK).faces;
	assert.ok(faces.length > 0 && faces.every((r) => r.model === FACE_MODEL), "every row the builder makes names its model");
	assert.equal(schemaColumn("source_face_embeddings", "model"), `"model" "text" DEFAULT '${FACE_MODEL}'::"text" NOT NULL`);
});

test("persist.ts calls the function the schema has", () => {
	const persist = read("lib/source/vision/persist.ts");
	assert.match(persist, /supabase\.rpc\("persist_vision_chunk", \{\s*p: visionChunkRpcPayload\(/);
	assert.match(code, /FUNCTION "public"\."persist_vision_chunk"\("p" "jsonb"\)/);
});
