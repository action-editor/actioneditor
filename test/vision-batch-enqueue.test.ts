import "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	batchProgress,
	claimBatchFinish,
	groupVisionBatchJobs,
	isLastInBatch,
	visionPerFileJobsEnabled,
} from "../lib/source/vision/batch";
import { memoryStore, withStore } from "./helpers/look-store";

type Row = Record<string, unknown>;
type Op = { method: string; args: unknown[] };

/** A column, or a `json->>key` path read as text the way PostgREST reads it. */
function columnValue(row: Row, column: string): unknown {
	const path = /^(\w+)->>(\w+)$/.exec(column);
	if (!path) return row[column];
	const holder = row[path[1]];
	const value = holder && typeof holder === "object" ? (holder as Row)[path[2]] : undefined;
	return value === undefined || value === null ? null : String(value);
}

function same(a: unknown, b: unknown): boolean {
	if (a === null || a === undefined || b === null || b === undefined) return false;
	return String(a) === String(b);
}

/** `or()` terms as PostgREST writes them, `column.op.value`, a quoted value kept whole. */
function orTerms(expr: string): Array<{ column: string; op: string; value: string }> {
	const terms: string[] = [];
	let cur = "";
	let quoted = false;
	for (const ch of expr) {
		if (ch === '"') quoted = !quoted;
		if (ch === "," && !quoted) {
			terms.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur) terms.push(cur);
	return terms.map((term) => {
		const m = /^(.+?)\.(is|eq|neq)\.(.*)$/.exec(term);
		if (!m) throw new Error(`or term not understood: ${term}`);
		return { column: m[1], op: m[2], value: m[3].replace(/^"(.*)"$/, "$1") };
	});
}

const FILTERS = new Set(["eq", "neq", "in", "gt", "is", "or"]);

function passesFilter(row: Row, op: Op): boolean {
	const [column, value] = op.args as [string, unknown];
	const v = op.method === "or" ? null : columnValue(row, column);
	switch (op.method) {
		case "eq":
			return same(v, value);
		case "neq":
			return v !== null && v !== undefined && !same(v, value);
		case "in":
			return (value as unknown[]).some((x) => same(v, x));
		case "gt":
			return v !== null && v !== undefined && String(v) > String(value);
		case "is":
			return value === null ? v === null || v === undefined : v === value;
		case "or":
			return orTerms(String(op.args[0])).some((t) => {
				const x = columnValue(row, t.column);
				if (t.op === "is") return t.value === "null" ? x === null || x === undefined : String(x) === t.value;
				if (t.op === "eq") return same(x, t.value);
				return x !== null && x !== undefined && !same(x, t.value);
			});
		default:
			return true;
	}
}

/**
 * An in-memory PostgREST: eq / neq / in / gt / is / or filters (json `->>`
 * paths included), order, range, limit, counts, and insert / upsert / update /
 * delete with their returned rows. Other filters pass every row. Each query is
 * logged with its table.
 */
function fakeDb(seed: Record<string, Row[]> = {}) {
	const tables: Record<string, Row[]> = Object.fromEntries(
		Object.entries(seed).map(([name, rows]) => [name, rows.map((r) => ({ ...r }))]),
	);
	const log: Array<{ table: string; ops: Op[] }> = [];
	let seq = 0;
	let clock = Date.parse("2026-11-08T10:00:00.000Z");
	const nextId = (table: string) => `${table === "mcp_jobs" ? "job" : "row"}-${String(++seq).padStart(5, "0")}`;
	const execute = (table: string, ops: Op[]) => {
		log.push({ table, ops });
		tables[table] ??= [];
		const rows = tables[table];
		const filters = ops.filter((o) => FILTERS.has(o.method));
		const matches = (row: Row) => filters.every((f) => passesFilter(row, f));
		const write = ops.find((o) => ["insert", "upsert", "update", "delete"].includes(o.method));
		const list = () => (Array.isArray(write?.args[0]) ? write?.args[0] : [write?.args[0]]) as Row[];
		if (write?.method === "insert") {
			// One statement, one now(): the rows of a multi-row insert share it.
			clock += 1000;
			const at = new Date(clock).toISOString();
			const added = list().map((r) => ({ id: nextId(table), created_at: at, ...r }));
			rows.push(...added);
			return { data: added.map((r) => ({ ...r })), error: null, count: null };
		}
		if (write?.method === "upsert") {
			const keys = String((write.args[1] as { onConflict?: string } | undefined)?.onConflict ?? "id").split(",");
			for (const r of list()) {
				const hit = rows.find((x) => keys.every((k) => same(x[k], r[k])));
				if (hit) Object.assign(hit, r);
				else rows.push({ id: nextId(table), ...r });
			}
			return { data: list(), error: null, count: null };
		}
		if (write?.method === "update") {
			const hit = rows.filter(matches);
			for (const r of hit) Object.assign(r, write.args[0] as Row);
			return { data: hit.map((r) => ({ ...r })), error: null, count: null };
		}
		if (write?.method === "delete") {
			const hit = rows.filter(matches);
			tables[table] = rows.filter((r) => !hit.includes(r));
			return { data: hit, error: null, count: null };
		}
		let found = rows.filter(matches);
		const orders = ops.filter((o) => o.method === "order");
		if (orders.length) {
			found = [...found].sort((a, b) => {
				for (const o of orders) {
					const column = String(o.args[0]);
					const ascending = (o.args[1] as { ascending?: boolean } | undefined)?.ascending !== false;
					const x = String(a[column] ?? "");
					const y = String(b[column] ?? "");
					if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1);
				}
				return 0;
			});
		}
		const total = found.length;
		const range = ops.find((o) => o.method === "range");
		if (range) found = found.slice(Number(range.args[0]), Number(range.args[1]) + 1);
		const limit = ops.find((o) => o.method === "limit");
		if (limit) found = found.slice(0, Number(limit.args[0]));
		const select = ops.find((o) => o.method === "select");
		const options = (select?.args[1] ?? {}) as { count?: string; head?: boolean };
		return {
			data: options.head ? null : found.map((r) => ({ ...r })),
			error: null,
			count: options.count ? total : null,
		};
	};
	const from = (table: string) => {
		const ops: Op[] = [];
		const builder: object = new Proxy(
			{},
			{
				get(_target, prop) {
					if (prop === "then") {
						return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
							Promise.resolve()
								.then(() => execute(table, ops))
								.then(resolve, reject);
					}
					if (prop === "maybeSingle" || prop === "single") {
						return () =>
							Promise.resolve().then(() => {
								const out = execute(table, ops);
								return { ...out, data: Array.isArray(out.data) ? (out.data[0] ?? null) : out.data };
							});
					}
					return (...args: unknown[]) => {
						ops.push({ method: String(prop), args });
						return builder;
					};
				},
			},
		);
		return builder;
	};
	return { client: { from } as never, tables, log };
}

type Db = ReturnType<typeof fakeDb>;

/** The relay as enqueueJob writes a row: its routing stamps and pin on the row it inserts. */
function fakeRelay(db: Db, opts: { writes?: boolean } = {}) {
	const calls: Array<{ tool: string; args: Row; handoff?: boolean; claimTimeoutMs?: number }> = [];
	const dispatch = async (o: { userId: string; tool: string; args: Row; handoff?: boolean; claimTimeoutMs?: number }) => {
		calls.push(o);
		if (opts.writes === false) return { status: "running", jobId: `unread-${calls.length}` };
		const args = { ...o.args, __workerOnly: true, __sidecarJob: true, __instanceId: "box-1" };
		const client = db.client as unknown as { from: (t: string) => { insert: (r: Row) => { select: (c: string) => { single: () => Promise<{ data: Row }> } } } };
		const { data } = await client
			.from("mcp_jobs")
			.insert({ user_id: o.userId, tool: o.tool, args, status: "pending", attempts: 0, instance_id: "box-1" })
			.select("id")
			.single();
		return { status: "running", jobId: String(data.id) };
	};
	return { calls, dispatch: dispatch as never };
}

const CLOUD = { SALAD_FALLBACK_ENABLED: "1", WORKER_TOKEN_SECRET: "test-secret", FLEET_ENABLED: "1" };
const PER_FILE = { ...CLOUD, VISION_PER_FILE_JOBS: "1", JOB_EXPIRY_V2: "1" };
const FLAGS = ["SALAD_FALLBACK_ENABLED", "WORKER_TOKEN_SECRET", "FLEET_ENABLED", "VISION_PER_FILE_JOBS", "JOB_EXPIRY_V2"];

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
	const before = FLAGS.map((k) => [k, process.env[k]] as const);
	for (const k of FLAGS) Reflect.deleteProperty(process.env, k);
	Object.assign(process.env, env);
	try {
		return await fn();
	} finally {
		for (const [k, v] of before) {
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		}
	}
}

const FILES = Array.from({ length: 43 }, (_, i) => ({
	provider: "SharedStorage",
	fileId: `f${String(i).padStart(2, "0")}`,
	url: `https://cdn.example.com/f${i}.mp4`,
	name: `f${i}.mp4`,
	contentType: "video/mp4",
}));

const PASSES = ["source_index_vision", "source_index_segments", "source_index_moments", "source_index_speakers"];

const filesOf = (args: unknown) => ((args as { files?: Array<{ fileId: string }> }).files ?? []).map((f) => f.fileId);

async function press43(db: Db, dispatch: never) {
	const { enqueueSourceVisionIndex } = await import("../lib/source/vision/enqueue");
	return enqueueSourceVisionIndex({
		supabase: db.client,
		userId: "u1",
		pipelineId: "pipe-1",
		files: FILES,
		avatarIds: ["av-1"],
		objectIds: ["ob-1"],
		reindex: true,
		trial: true,
		dispatch,
	});
}

test("43 files and 4 passes queue 172 one-file rows: one __batchId per pass, the pass's args on every row", async () => {
	const db = fakeDb();
	const relay = fakeRelay(db);
	const out = await withEnv(PER_FILE, () => press43(db, relay.dispatch));
	const rows = db.tables.mcp_jobs ?? [];
	assert.equal(rows.length, 172);
	assert.equal(relay.calls.length, 4, "each pass routes its first file; the other 42 copy that row in one insert");
	for (const call of relay.calls) {
		assert.equal(call.handoff, true);
		assert.equal(call.claimTimeoutMs, 0, "no file's claim is waited on");
		assert.equal(filesOf(call.args).length, 1);
	}
	const presses = new Set<string>();
	for (const tool of PASSES) {
		const pass = rows.filter((r) => r.tool === tool);
		assert.equal(pass.length, 43, tool);
		const ids = new Set(pass.map((r) => (r.args as Row).__batchId));
		assert.equal(ids.size, 1, `${tool}: one __batchId`);
		const batchId = String([...ids][0]);
		assert.ok(batchId.startsWith(`${tool}:`), batchId);
		presses.add(batchId.slice(tool.length + 1));
		assert.deepEqual(pass.flatMap((r) => filesOf(r.args)).sort(), FILES.map((f) => f.fileId), "every file once");
		for (const r of pass) {
			const args = r.args as Row;
			assert.equal(filesOf(args).length, 1, "args.files.length === 1");
			assert.deepEqual((args.files as Row[])[0], FILES.find((f) => f.fileId === filesOf(args)[0]), "the file as the pass carries it");
			assert.equal(args.__batchSize, 43);
			assert.equal(args.pipelineId, "pipe-1");
			assert.equal(args.__trial, true);
			assert.equal(typeof args.__reindex, "string");
			assert.equal(args.preferContainer, true);
			assert.equal(args.__workerOnly, true, "the routing's stamps ride along");
			assert.equal(args.__sidecarJob, true);
			assert.equal(r.instance_id, "box-1", "and its pin, in the column too");
			assert.equal(r.status, "pending");
			assert.equal(r.user_id, "u1");
			if (tool === "source_index_vision") {
				assert.deepEqual(args.avatarIds, ["av-1"]);
				assert.deepEqual(args.objectIds, ["ob-1"]);
			}
		}
	}
	assert.equal(presses.size, 1, "the passes of one press share its id");
	assert.equal(new Set(rows.map((r) => (r.args as Row).__reindex)).size, 1, "one reindex token");
	assert.equal(out.status, "running");
	assert.equal(out.indexed, 172);
	assert.equal(out.jobIds?.length, 172);
	assert.deepEqual(new Set(out.jobIds), new Set(rows.map((r) => r.id)));
	const lastOf = (tool: string) => rows.filter((r) => r.tool === tool).at(-1)?.id;
	assert.equal(out.jobId, lastOf("source_index_segments"), "the last file's sentence-window row, as the pass's job before");
	assert.equal(out.momentsJobId, lastOf("source_index_moments"));
	assert.equal(out.speakersJobId, lastOf("source_index_speakers"));
});

test("a routed row that cannot be read back sends each file through the dispatch, stamped the same", async () => {
	const db = fakeDb();
	const relay = fakeRelay(db, { writes: false });
	const out = await withEnv(PER_FILE, () => press43(db, relay.dispatch));
	assert.equal(relay.calls.length, 172);
	for (const tool of PASSES) {
		const calls = relay.calls.filter((c) => c.tool === tool);
		assert.equal(calls.length, 43);
		assert.equal(new Set(calls.map((c) => c.args.__batchId)).size, 1);
		assert.deepEqual(calls.flatMap((c) => filesOf(c.args)).sort(), FILES.map((f) => f.fileId));
		for (const c of calls) assert.equal(c.claimTimeoutMs, 0);
	}
	assert.equal(out.jobIds?.length, 172);
});

test("the flag needs JOB_EXPIRY_V2: without it, many files queue one job per pass, as today", async () => {
	const db = fakeDb();
	const relay = fakeRelay(db);
	await withEnv({ ...CLOUD, VISION_PER_FILE_JOBS: "1" }, () => press43(db, relay.dispatch));
	assert.equal(relay.calls.length, 4);
	assert.equal((db.tables.mcp_jobs ?? []).length, 4);
	for (const call of relay.calls) {
		assert.equal(filesOf(call.args).length, 43);
		assert.equal(call.args.__batchId, undefined);
	}
	assert.equal(relay.calls.find((c) => c.tool === "source_index_vision")?.claimTimeoutMs, undefined, "today's claim wait");
	assert.equal(visionPerFileJobsEnabled({ VISION_PER_FILE_JOBS: "1" }), false);
	assert.equal(visionPerFileJobsEnabled({ VISION_PER_FILE_JOBS: "true", JOB_EXPIRY_V2: "1" }), true);
	assert.equal(visionPerFileJobsEnabled({}), false);
});

const BATCH = "source_index_vision:press-1";

function batchRow(id: string, fileId: string, status: string, extra: Row = {}): Row {
	return {
		id,
		user_id: "u1",
		tool: "source_index_vision",
		status,
		progress: null,
		created_at: "2026-11-08T09:00:00.000Z",
		args: {
			__batchId: BATCH,
			__batchSize: 3,
			pipelineId: "pipe-1",
			avatarIds: [],
			objectIds: ["ob-1"],
			files: [{ provider: "SharedStorage", fileId, url: `https://cdn.example.com/${fileId}.mp4` }],
		},
		...extra,
	};
}

const indexRow = (fileId: string, status: string): Row => ({
	user_id: "u1",
	provider: "SharedStorage",
	provider_file_id: fileId,
	status,
});

const setStatus = (db: Db, id: string, status: string) => {
	const row = (db.tables.mcp_jobs ?? []).find((r) => r.id === id);
	if (row) row.status = status;
};

/**
 * Which files the rematch rewrote, and whether the pipeline's objects were linked, since `from`.
 * The rematch reads each file's earlier matches (their ids) once, writes the new ones, then removes those.
 */
function linkWork(db: Db, from: number) {
	const entries = db.log.slice(from);
	const rematched = entries
		.filter((e) => e.table === "source_character_matches" && e.ops.some((o) => o.method === "select"))
		.map((e) => String(e.ops.find((o) => o.method === "eq" && o.args[0] === "from_file_id")?.args[1]));
	const linked = entries.filter((e) => e.table === "user_objects").length;
	return { rematched: rematched.sort(), linked };
}

test("isLastInBatch is true only once every sibling has ended", async () => {
	const db = fakeDb({
		mcp_jobs: [
			batchRow("job-a", "a", "done"),
			batchRow("job-b", "b", "running"),
			batchRow("job-c", "c", "pending"),
			// Another batch's live row does not hold this one.
			{ ...batchRow("job-x", "x", "running"), args: { __batchId: "source_index_vision:other", files: [] } },
		],
	});
	const args = batchRow("job-a", "a", "done").args;
	assert.equal(await isLastInBatch(db.client, args), false);
	for (const live of ["pending", "running", "paused"]) {
		setStatus(db, "job-b", "done");
		setStatus(db, "job-c", live);
		assert.equal(await isLastInBatch(db.client, args), false, `a ${live} sibling`);
	}
	setStatus(db, "job-c", "error");
	assert.equal(await isLastInBatch(db.client, args), true, "done and error both end a row");
	assert.equal(await isLastInBatch(db.client, { files: [{ provider: "SharedStorage", fileId: "a" }] }), true, "a job made the old way is its own batch");
	const count = db.log.find((e) => e.table === "mcp_jobs")?.ops ?? [];
	assert.ok(count.some((o) => o.method === "eq" && o.args[0] === "args->>__batchId" && o.args[1] === BATCH), "reads siblings by the indexed expression");
	assert.deepEqual(await batchProgress(db.client, args), { batchId: BATCH, size: 3, done: 2, live: 0, failed: 1 });
});

test("the batch's links run once, from its last job: not from the others, once of two that end together, again for a retry", async () => {
	const { finishChunkedVisionIndex } = await import("../lib/source/vision/persist");
	const db = fakeDb({
		mcp_jobs: [batchRow("job-a", "a", "done"), batchRow("job-b", "b", "running"), batchRow("job-c", "c", "done")],
		source_vision_index: [indexRow("a", "running"), indexRow("b", "running"), indexRow("c", "done")],
		user_objects: [{ id: "ob-1", name: "chair" }],
	});
	// The rematch finds each file's people in the source store; here it holds nothing.
	const store = memoryStore();
	const finish = (id: string, fileId: string) =>
		withStore(store.fetch, () =>
			finishChunkedVisionIndex({
				supabase: db.client,
				userId: "u1",
				pipelineId: "pipe-1",
				result: { ok: true, chunked: true, files: [{ provider: "SharedStorage", fileId }] } as never,
				avatarIds: [],
				objectIds: ["ob-1"],
				args: batchRow(id, fileId, "done").args as Row,
			}),
		);

	let mark = db.log.length;
	await finish("job-a", "a");
	assert.deepEqual(linkWork(db, mark), { rematched: [], linked: 0 }, "b is still running: a leaves the links to the last job");

	// b's end is written before its side effects, as both job routes do.
	setStatus(db, "job-b", "done");
	mark = db.log.length;
	await finish("job-b", "b");
	assert.deepEqual(linkWork(db, mark), { rematched: ["a", "b", "c"], linked: 1 }, "every done file of the batch, once");
	const head = (db.tables.mcp_jobs ?? []).find((r) => r.id === "job-a");
	assert.equal((head?.progress as Row | null)?.batchFinish, "n3_job-c", "claimed on the batch's first row");

	// c ends at the same moment, after b's claim: the step is b's.
	mark = db.log.length;
	await finish("job-c", "c");
	assert.deepEqual(linkWork(db, mark), { rematched: [], linked: 0 });

	// Two that end together: one runs it.
	const both = fakeDb({
		mcp_jobs: [batchRow("job-a", "a", "done"), batchRow("job-b", "b", "done"), batchRow("job-c", "c", "done")],
	});
	const turns = await Promise.all([
		claimBatchFinish(both.client, batchRow("job-b", "b", "done").args),
		claimBatchFinish(both.client, batchRow("job-c", "c", "done").args),
	]);
	assert.deepEqual([...turns].sort(), ["run", "taken"]);

	// A retry joins the batch later (the pending route keeps __batchId): its end runs the step again.
	(db.tables.mcp_jobs ?? []).push(batchRow("job-d", "b", "done", { created_at: "2026-11-08T09:30:00.000Z" }));
	mark = db.log.length;
	await finish("job-d", "b");
	assert.deepEqual(linkWork(db, mark), { rematched: ["a", "b", "c"], linked: 1 });
	assert.equal(await claimBatchFinish(db.client, batchRow("job-d", "b", "done").args), "taken", "and only once");
});

test("a batch whose last job fails still links what the others did; a failed file is not rematched", async () => {
	const { syncDomainOnJobEnd } = await import("../lib/mcp/job-domain-sync");
	const db = fakeDb({
		mcp_jobs: [batchRow("job-a", "a", "done"), batchRow("job-b", "b", "error"), batchRow("job-c", "c", "done")],
		source_vision_index: [indexRow("a", "done"), indexRow("b", "running"), indexRow("c", "done")],
		user_objects: [{ id: "ob-1", name: "chair" }],
	});
	const mark = db.log.length;
	await withStore(memoryStore().fetch, () =>
		syncDomainOnJobEnd(
			db.client,
			{ id: "job-b", tool: "source_index_vision", user_id: "u1", args: batchRow("job-b", "b", "error").args as Row },
			{ status: "error", error: "the box died" },
		),
	);
	assert.equal((db.tables.source_vision_index ?? []).find((r) => r.provider_file_id === "b")?.status, "failed");
	assert.deepEqual(linkWork(db, mark), { rematched: ["a", "c"], linked: 1 });

	// A job made the old way reads nothing of batches on its way out.
	const plain = fakeDb();
	await syncDomainOnJobEnd(
		plain.client,
		{ id: "job-z", tool: "source_index_vision", user_id: "u1", args: { files: [{ provider: "SharedStorage", fileId: "z" }] } },
		{ status: "error", error: "x" },
	);
	assert.ok(!plain.log.some((e) => e.table === "mcp_jobs"));
});

test("mcp_job_list shows a per-file press as one entry per file, its passes together with their batch progress", async () => {
	const { jobTools } = await import("../lib/mcp/tools/jobs");
	const list = jobTools.find((t) => t.name === "mcp_job_list");
	assert.ok(list?.handler);
	const press = "press-9";
	let minute = 0;
	const at = () => new Date(Date.parse("2026-11-08T08:00:00.000Z") + ++minute * 60_000).toISOString();
	const passRow = (tool: string, fileId: string, status: string): Row => {
		const created = at();
		return {
			id: `job-${tool.replace("source_index_", "")}-${fileId}`,
			user_id: "u1",
			tool,
			status,
			progress: null,
			error: status === "error" ? "boom" : null,
			queue_position: null,
			created_at: created,
			updated_at: created,
			args: {
				__batchId: `${tool}:${press}`,
				__batchSize: 2,
				files: [{ provider: "SharedStorage", fileId, name: `${fileId}.mp4` }],
			},
		};
	};
	const old = {
		id: "job-old",
		user_id: "u1",
		tool: "source_index_vision",
		status: "done",
		progress: null,
		error: null,
		queue_position: null,
		created_at: at(),
		updated_at: at(),
		args: { files: [{ provider: "SharedStorage", fileId: "p" }, { provider: "SharedStorage", fileId: "q" }] },
	};
	const db = fakeDb({
		mcp_jobs: [
			old,
			passRow("source_index_vision", "a", "done"),
			passRow("source_index_vision", "b", "pending"),
			passRow("source_index_segments", "a", "running"),
			passRow("source_index_segments", "b", "pending"),
			passRow("source_index_moments", "a", "pending"),
			passRow("source_index_moments", "b", "pending"),
			passRow("source_index_speakers", "a", "pending"),
			passRow("source_index_speakers", "b", "pending"),
			{ ...old, id: "job-render", tool: "editor_export_video", status: "running", created_at: at(), args: {} },
			{ ...old, id: "job-elsewhere", user_id: "u2", created_at: at() },
		],
	});
	const out = (await list.handler?.({}, { userId: "u1", supabase: db.client } as never)) as { jobs: Row[] };
	assert.deepEqual(
		out.jobs.map((j) => j.jobId),
		["job-render", "job-vision-b", "job-segments-a", "job-old"],
		"newest first; one entry per file, where its newest row stood, named by the pass to watch",
	);
	const a = out.jobs[2];
	assert.deepEqual(a.file, { provider: "SharedStorage", fileId: "a", name: "a.mp4" });
	assert.equal(a.status, "running", "the busiest of its passes");
	assert.equal(a.tool, "source_index_segments", "the pass to watch");
	const passes = a.passes as Row[];
	assert.deepEqual(
		passes.map((p) => [p.tool, p.status]),
		[
			["source_index_vision", "done"],
			["source_index_segments", "running"],
			["source_index_moments", "pending"],
			["source_index_speakers", "pending"],
		],
	);
	assert.deepEqual(passes[0].batch, { id: `source_index_vision:${press}`, done: 1, of: 2 }, "1 of 2 done");
	assert.deepEqual(passes[1].batch, { id: `source_index_segments:${press}`, done: 0, of: 2 });
	const b = out.jobs[1];
	assert.equal(b.status, "pending");
	assert.equal(b.tool, "source_index_vision", "nothing at work yet: the first pass waiting");
	assert.deepEqual((b.passes as Row[]).map((p) => p.jobId), ["job-vision-b", "job-segments-b", "job-moments-b", "job-speakers-b"]);
	assert.equal(out.jobs[0].passes, undefined, "other jobs are as they were");
	assert.equal(out.jobs[3].passes, undefined, "so is a vision job made the old way");

	// Nothing to group: the list as before, with no further query.
	const flat = fakeDb({ mcp_jobs: [old] });
	const plain = (await list.handler?.({}, { userId: "u1", supabase: flat.client } as never)) as { jobs: Row[] };
	assert.deepEqual(Object.keys(plain.jobs[0]).sort(), [
		"createdAt",
		"dependentJobIds",
		"dependsOnJobId",
		"error",
		"jobId",
		"progress",
		"queuePosition",
		"status",
		"tool",
		"updatedAt",
	]);
	assert.equal(flat.log.length, 1);
	assert.equal(groupVisionBatchJobs([], []).length, 0);
});

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the wiring: both job routes hand the job's args to the vision finish, and the tab's two-minute offer skips per-file rows", () => {
	for (const route of ["app/api/worker/jobs/route.ts", "app/api/mcp/jobs/route.ts"]) {
		assert.match(
			read(route),
			/objectIds: Array\.isArray\(args\.objectIds\)[\s\S]{0,300}?\n\s*args,\n\s*jobId: [^\n]+,\n\s*\};\s*if \(result\?\.chunked\) await finishChunkedVisionIndex\(save\);/,
			route,
		);
	}
	assert.match(read("app/api/mcp/jobs/route.ts"), /unclaimedPastFallback\(j\.createdAt, now\) && !visionBatchOf\(j\.args\)/);
	assert.match(
		read("lib/mcp/job-domain-sync.ts"),
		/markVisionError\(supabase, jobFilesFromArgs\(args\), error\);\s*\/\/[^\n]*\n\s*await finishVisionBatchOnJobEnd\(supabase, row\);/,
	);
	assert.match(read("lib/mcp/tools/jobs.ts"), /jobs: await groupVisionBatchList\(ctx\.supabase, data, jobs\)/);
});
