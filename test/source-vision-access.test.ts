/**
 * Who may read a file's vision index, and when scene captions run.
 *
 * The index tables are keyed by (provider, file id) with no owner, so every
 * source-vision tool that names a file asks assertFileReachable first: a 404
 * reads, writes and queues nothing. On-screen text is the file's, whoever
 * indexed it. Scene captions settle on done or skipped unless forced, and a
 * captions pass that does not start is a failure when nothing else started.
 * A clip timeline names the library file it reads, so what it captions is
 * saved as that file's moments.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createSourceVisionTools, type SourceVisionToolDeps } from "../lib/mcp/tools/source-vision";
import { type McpToolContext, McpToolError, type ToolDef } from "../lib/mcp/types";
import { listReachableKeys } from "../lib/media/search/reachable";
import { validateToolArgs } from "../lib/mcp/validate-args";
import { enqueueEntityVisionLink, enqueueSourceVisionIndex, syncEntityVisionOnSave } from "../lib/source/vision/enqueue";
import { entityPhotoCounts, entityPhotoLabel } from "../lib/source/vision/entity-status";
import { entityFileId } from "../lib/source/vision/entity-refs";
import { loadTextRegions } from "../lib/source/vision/text-regions";
import { runClipTimeline } from "../lib/vision/clip-run";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const USER = "u-me";

type Row = Record<string, unknown>;
type Op = "select" | "insert" | "upsert" | "update" | "delete";
type Call = { table: string; op: Op; filters: Array<[string, string, unknown]>; payload?: unknown };

/**
 * A Supabase double over in-memory rows. A read returns the table's rows that
 * pass its eq and in filters (the others are recorded, not applied); a write
 * is recorded and changes nothing.
 */
function fakeDb(tables: Record<string, Row[]> = {}) {
	const calls: Call[] = [];
	const from = (table: string) => {
		const call: Call = { table, op: "select", filters: [] };
		const matches = () =>
			(tables[table] ?? []).filter((row) =>
				call.filters.every(([op, column, value]) =>
					op === "eq" ? row[column] === value : op === "in" ? (value as unknown[]).includes(row[column]) : true,
				),
			);
		const result = (one: boolean) => {
			calls.push(call);
			if (call.op !== "select") return { data: one ? null : [], error: null, count: null };
			const data = matches();
			return { data: one ? (data[0] ?? null) : data, error: null, count: data.length };
		};
		const builder: Record<string, unknown> = {};
		const chain =
			(fn: (...a: unknown[]) => void) =>
			(...a: unknown[]) => {
				fn(...a);
				return builder;
			};
		const filter = (op: string) => chain((column, value) => call.filters.push([op, String(column), value]));
		const write = (op: Op) => chain((payload) => Object.assign(call, { op, payload }));
		Object.assign(builder, {
			select: chain(() => {}),
			insert: write("insert"),
			upsert: write("upsert"),
			update: write("update"),
			delete: write("delete"),
			eq: filter("eq"),
			in: filter("in"),
			neq: filter("neq"),
			or: filter("or"),
			ilike: filter("ilike"),
			like: filter("like"),
			gte: filter("gte"),
			lte: filter("lte"),
			is: filter("is"),
			not: filter("not"),
			order: chain(() => {}),
			range: chain(() => {}),
			limit: chain(() => {}),
			maybeSingle: () => Promise.resolve(result(true)),
			single: () => Promise.resolve(result(true)),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
			then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
				Promise.resolve(result(false)).then(resolve, reject),
		});
		return builder;
	};
	return { client: { from } as never, calls };
}

type Dispatch = NonNullable<SourceVisionToolDeps["dispatch"]>;
type Job = { tool: string; files: string[]; args: Record<string, unknown> };

/** A relay double: records each job and answers with `reply` (a running handle by default). */
function dispatcher(reply: (tool: string) => unknown = (tool) => ({ status: "running", jobId: `job-${tool}` })) {
	const jobs: Job[] = [];
	const dispatch: Dispatch = async (opts) => {
		const args = (opts.args ?? {}) as Record<string, unknown>;
		const files = Array.isArray(args.files) ? (args.files as Array<{ fileId: string }>).map((f) => f.fileId) : [];
		jobs.push({ tool: opts.tool, files, args });
		return reply(opts.tool);
	};
	return { dispatch, jobs };
}

type Asked = { userId: string; provider: string; fileId: string; sourceId?: string };

/** The tools with a stubbed file check (`reachable` says yes or no per file) and relay. */
function toolsWith(reachable: boolean | ((ref: Asked) => boolean), reply?: (tool: string) => unknown) {
	const asked: Asked[] = [];
	const relay = dispatcher(reply);
	const tools = createSourceVisionTools({
		assertFileReachable: async (_supabase, userId, ref) => {
			const entry = { userId, ...ref };
			asked.push(entry);
			if (!(typeof reachable === "function" ? reachable(entry) : reachable)) {
				throw new McpToolError("File not found", 404);
			}
		},
		dispatch: relay.dispatch,
	});
	const tool = (name: string): ToolDef => {
		const found = tools.find((t) => t.name === name);
		assert.ok(found?.handler, `${name} is a server tool`);
		return found;
	};
	return { tool, asked, jobs: relay.jobs };
}

const run = async (tool: ToolDef, args: Record<string, unknown>, supabase: unknown) =>
	(await tool.handler?.(args, { userId: USER, supabase: supabase as McpToolContext["supabase"] })) as Record<string, unknown>;

const is404 = (err: unknown) => err instanceof McpToolError && err.status === 404;

/**
 * The cloud worker switch on, so the index tool queues rather than answering
 * "Visuals need a cloud worker." (it does not ask for the tab only).
 */
async function withCloudWorker<T>(fn: () => Promise<T>): Promise<T> {
	const env: Record<string, string> = { SALAD_FALLBACK_ENABLED: "1", WORKER_TOKEN_SECRET: "test-secret", FLEET_ENABLED: "1" };
	const before = Object.keys(env).map((k) => [k, process.env[k]] as const);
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

// ── Every tool that names a file checks it first ─────────────────────────────

const LINKED = { provider: "HighLevel", fileId: "f1", sourceId: "conn-1" };
const linkedRow = { provider: "HighLevel", provider_file_id: "f1" };
const indexFile = (provider: string, fileId: string, extra: Row = {}) => ({
	provider,
	fileId,
	url: `https://cdn.example.com/${fileId}.mp4`,
	name: `${fileId}.mp4`,
	contentType: "video/mp4",
	...extra,
});

type Case = {
	tool: string;
	args: Record<string, unknown>;
	tables: Record<string, Row[]>;
	/** What the call returns once the file is reachable. */
	check: (out: Record<string, unknown>, seen: { calls: Call[]; jobs: Job[] }) => void;
};

const CASES: Case[] = [
	{
		tool: "source_vision_status",
		args: { ...LINKED },
		tables: {
			source_segment_index: [{ ...linkedRow, status: "done", model: null }],
			source_vision_index: [
				{ ...linkedRow, user_id: "u-colleague", status: "done", moments_status: "done", moments_model: "qwen2.5-vl-3b", moments_error: null },
			],
			source_moments: [
				{ ...linkedRow, t_sec: 1 },
				{ ...linkedRow, t_sec: 2 },
			],
		},
		check: (out) =>
			assert.deepEqual(out, {
				ok: true,
				provider: "HighLevel",
				fileId: "f1",
				status: "done",
				moments: { status: "done", model: "qwen2.5-vl-3b", count: 2 },
			}),
	},
	{
		tool: "source_list_text",
		args: { ...LINKED },
		tables: {
			source_vision_index: [{ ...linkedRow, user_id: "u-colleague", status: "done" }],
			source_text_regions: [
				{
					...linkedRow,
					t_sec: 1,
					t_end_sec: 2.5,
					box: { x: 100, y: 50, width: 200, height: 100 },
					score: 0.9,
					frame_width: 1000,
					frame_height: 500,
					text: "SALE",
					text_score: 0.8,
				},
			],
		},
		check: (out) =>
			assert.deepEqual(out, {
				ok: true,
				indexed: true,
				lines: [{ text: "SALE", t0: 1, t1: 2.5, box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, confidence: 0.8 }],
				truncated: false,
			}),
	},
	{
		tool: "source_list_entities",
		args: { ...LINKED, kind: "logo" },
		tables: {
			source_entity_tags: [
				{ ...linkedRow, t_sec: 3, kind: "logo", label: "Acme", score: 0.9 },
				{ ...linkedRow, t_sec: 5, kind: "person", label: "Ana", score: 0.7 },
			],
		},
		check: (out) => assert.deepEqual(out, { ok: true, tags: [{ tSec: 3, kind: "logo", label: "Acme", score: 0.9 }] }),
	},
	{
		tool: "source_tag_entities",
		args: { ...LINKED, tags: [{ tSec: 2, kind: "product", label: "Acme cola", score: 0.8 }] },
		tables: {},
		check: (out, { calls }) => {
			assert.deepEqual(out, { ok: true, count: 1 });
			assert.deepEqual(
				calls.filter((c) => c.table === "source_entity_tags").map((c) => c.op),
				["delete", "insert"],
			);
		},
	},
	{
		tool: "source_search_vision",
		args: { ...LINKED, query: "a dog on a beach", fromSec: 10 },
		tables: { source_segment_index: [{ ...linkedRow, status: "done", model: "clip_vit_b32" }] },
		check: (out, { jobs }) => {
			assert.equal(out.status, "running");
			assert.equal(out.jobId, "job-source_search_vision");
			assert.deepEqual(
				jobs.map((j) => [j.tool, j.args]),
				[["source_search_vision", { provider: "HighLevel", fileId: "f1", query: "a dog on a beach", model: "clip_vit_b32", fromSec: 10, preferContainer: true }]],
			);
		},
	},
	{
		tool: "source_find_character",
		args: { ...LINKED },
		tables: {
			source_vision_index: [{ provider: "HighLevel", provider_file_id: "f2", user_id: USER, status: "done" }],
			source_character_matches: [
				{ from_provider: "HighLevel", from_file_id: "f1", to_provider: "HighLevel", to_file_id: "f2", to_t_sec: 4, score: 0.9, kind: "face" },
				// Not a file the caller indexed: never named back.
				{ from_provider: "HighLevel", from_file_id: "f1", to_provider: "HighLevel", to_file_id: "f9", to_t_sec: 1, score: 0.95, kind: "face" },
			],
		},
		check: (out) =>
			assert.deepEqual(out, { ok: true, matches: [{ provider: "HighLevel", fileId: "f2", tSec: 4, score: 0.9, kind: "face" }] }),
	},
	{
		tool: "source_index_vision",
		args: { files: [indexFile("HighLevel", "f1", { sourceId: "conn-1" })] },
		tables: {},
		check: (out, { jobs }) => {
			assert.equal(out.status, "running");
			assert.deepEqual(
				jobs.map((j) => [j.tool, j.files]),
				[
					["source_index_vision", ["f1"]],
					["source_index_segments", ["f1"]],
					["source_index_moments", ["f1"]],
					// Who is talking rides along, on a vision box.
					["source_index_speakers", ["f1"]],
				],
			);
		},
	},
];

for (const c of CASES) {
	test(`${c.tool}: a file the caller cannot open is a 404, and nothing is read, written or queued`, async () => {
		const { tool, asked, jobs } = toolsWith(false);
		const db = fakeDb(c.tables);
		await withCloudWorker(() => assert.rejects(run(tool(c.tool), c.args, db.client), is404));
		assert.deepEqual(asked, [{ userId: USER, ...LINKED }], "the check gets the caller and the file, with its connection");
		assert.deepEqual(db.calls, []);
		assert.deepEqual(jobs, []);
	});

	test(`${c.tool}: a file the caller can open goes ahead`, async () => {
		const { tool, asked, jobs } = toolsWith(true);
		const db = fakeDb(c.tables);
		const out = await withCloudWorker(() => run(tool(c.tool), c.args, db.client));
		assert.deepEqual(asked, [{ userId: USER, ...LINKED }]);
		c.check(out, { calls: db.calls, jobs });
	});
}

test("source_index_vision checks each file once and names the first it cannot open", async () => {
	const { tool, asked, jobs } = toolsWith((ref) => ref.fileId !== "f2");
	const db = fakeDb();
	const files = [indexFile("HighLevel", "f1", { sourceId: "conn-1" }), indexFile("SharedStorage", "f2"), indexFile("HighLevel", "f1", { sourceId: "conn-1" })];
	await withCloudWorker(() =>
		assert.rejects(
			run(tool("source_index_vision"), { files }, db.client),
			(err) => is404(err) && (err as Error).message === "File not found: SharedStorage f2",
		),
	);
	assert.deepEqual(asked, [
		{ userId: USER, ...LINKED },
		{ userId: USER, provider: "SharedStorage", fileId: "f2" },
	]);
	assert.deepEqual(db.calls, [], "no file is marked running");
	assert.deepEqual(jobs, []);
});

test("source_index_vision passes captions on: false skips them, force captions a done file again", async () => {
	const settled = {
		source_vision_index: [
			{ ...linkedRow, status: "done", moments_status: "done", moments_model: null, moments_error: null, speakers_status: "done" },
		],
		source_segment_index: [{ ...linkedRow, status: "done", model: null }],
	};
	const files = [indexFile("HighLevel", "f1", { sourceId: "conn-1" })];
	const tools = (reply?: (tool: string) => unknown) => toolsWith(true, reply);

	const fresh = tools();
	await withCloudWorker(() => run(fresh.tool("source_index_vision"), { files, captions: false }, fakeDb().client));
	assert.deepEqual(fresh.jobs.map((j) => j.tool), ["source_index_vision", "source_index_segments", "source_index_speakers"]);

	const plain = tools();
	const skipped = await withCloudWorker(() => run(plain.tool("source_index_vision"), { files }, fakeDb(settled).client));
	assert.equal(skipped.status, "skipped");
	assert.deepEqual(plain.jobs, []);

	const forced = tools();
	const again = await withCloudWorker(() =>
		run(forced.tool("source_index_vision"), { files, captions: "force" }, fakeDb(settled).client),
	);
	assert.deepEqual(forced.jobs.map((j) => [j.tool, j.files]), [["source_index_moments", ["f1"]]]);
	assert.equal(again.momentsJobId, "job-source_index_moments");

	const due = { ...settled, source_vision_index: [{ ...settled.source_vision_index[0], moments_status: "none" }] };
	const refused = tools((tool) => (tool === "source_index_moments" ? { ok: false, error: "No worker can take it." } : undefined));
	const failed = await withCloudWorker(() => run(refused.tool("source_index_vision"), { files }, fakeDb(due).client));
	assert.equal(failed.ok, false, "the only pass due did not start");
	assert.equal(failed.status, "failed");
	assert.equal(failed.error, "moments index did not start: No worker can take it.");
});

test("source_index_vision takes captions as true, false or \"force\" and nothing else", () => {
	const tool = createSourceVisionTools().find((t) => t.name === "source_index_vision");
	assert.ok(tool);
	const files = [{ provider: "HighLevel", fileId: "f1" }];
	for (const captions of [true, false, "force"]) {
		const r = validateToolArgs(tool, { files, captions });
		assert.ok(r.ok, `${JSON.stringify(captions)} is accepted: ${JSON.stringify(r)}`);
		if (r.ok) assert.equal(r.args.captions, captions);
	}
	assert.equal(validateToolArgs(tool, { files, captions: "sometimes" }).ok, false);
});

// ── On-screen text is the file's ────────────────────────────────────────────

test("loadTextRegions reads a file another user indexed; no index is indexed false", async () => {
	const region = {
		provider: "SharedStorage",
		provider_file_id: "s1",
		t_sec: 4,
		t_end_sec: 6,
		box: { x: 0, y: 0, width: 10, height: 10 },
		score: 0.9,
		frame_width: 100,
		frame_height: 100,
		text: "OPEN",
		text_score: 0.95,
	};
	const db = fakeDb({
		source_vision_index: [{ provider: "SharedStorage", provider_file_id: "s1", user_id: "u-colleague", status: "done" }],
		source_text_regions: [region],
	});
	const out = await loadTextRegions(db.client, { userId: USER, provider: "SharedStorage", fileId: "s1" });
	assert.equal(out.indexed, true);
	assert.deepEqual(out.regions.map((r) => [r.text, r.tSec, r.tEndSec]), [["OPEN", 4, 6]]);
	const indexRead = db.calls.find((c) => c.table === "source_vision_index");
	assert.ok(indexRead);
	assert.ok(!indexRead.filters.some(([, column]) => column === "user_id"), "the index read is not narrowed to the caller");

	const unindexed = fakeDb({ source_text_regions: [region] });
	assert.deepEqual(await loadTextRegions(unindexed.client, { userId: USER, provider: "SharedStorage", fileId: "s1" }), {
		indexed: false,
		regions: [],
	});
	assert.ok(!unindexed.calls.some((c) => c.table === "source_text_regions"), "no index, no text read");
});

test("the text-regions route checks the file before it reads the index", () => {
	const route = read("app/api/source-vision/text-regions/route.ts");
	const check = route.indexOf("await assertFileReachable(supabase, userId");
	assert.ok(check > 0, "the route asks assertFileReachable");
	assert.ok(check < route.indexOf("await loadTextRegions("), "before the read");
	assert.match(route, /err instanceof McpToolError[\s\S]{0,120}status: err\.status/);
});

// ── Scene captions: what is settled, and a pass that does not start ─────────

const shared = (fileId: string) => indexFile("SharedStorage", fileId);
const visionRow = (fileId: string, moments: string, status = "done") => ({
	provider: "SharedStorage",
	provider_file_id: fileId,
	user_id: USER,
	status,
	moments_status: moments,
	moments_model: null,
	moments_error: null,
});
const segmentRow = (fileId: string) => ({ provider: "SharedStorage", provider_file_id: fileId, status: "done", model: null });
const momentsWrites = (calls: Call[]) =>
	calls
		.filter((c) => c.table === "source_vision_index" && c.op === "update")
		.map((c) => {
			const p = c.payload as Row;
			return [p.moments_status, p.moments_error ?? null];
		});
const enqueue = (db: ReturnType<typeof fakeDb>, dispatch: Dispatch, ids: string[], captions?: boolean | "force") =>
	enqueueSourceVisionIndex({
		supabase: db.client,
		userId: USER,
		files: ids.map(shared),
		browserOnly: true, speakers: false,
		dispatch,
		...(captions === undefined ? {} : { captions }),
	});

test("captions: done and skipped are settled by default; failed runs again", async () => {
	const tables = {
		source_vision_index: [visionRow("a", "skipped"), visionRow("b", "done"), visionRow("c", "failed")],
		source_segment_index: ["a", "b", "c"].map(segmentRow),
	};
	const relay = dispatcher();
	const out = await enqueue(fakeDb(tables), relay.dispatch, ["a", "b", "c"]);
	assert.deepEqual(relay.jobs.map((j) => [j.tool, j.files]), [["source_index_moments", ["c"]]]);
	assert.equal(out.momentsJobId, "job-source_index_moments");

	const idle = dispatcher();
	const db = fakeDb(tables);
	const skipped = await enqueue(db, idle.dispatch, ["a", "b"]);
	assert.deepEqual(skipped, { available: true, status: "skipped", skipped: 2 });
	assert.deepEqual(idle.jobs, []);
	assert.deepEqual(momentsWrites(db.calls), []);
});

test("captions: force captions done, skipped and failed files again, but never one a live job holds", async () => {
	const db = fakeDb({
		source_vision_index: [visionRow("a", "skipped"), visionRow("b", "done"), visionRow("c", "failed"), visionRow("d", "running")],
		source_segment_index: ["a", "b", "c", "d"].map(segmentRow),
		mcp_jobs: [{ tool: "source_index_moments", status: "running", args: { files: [{ provider: "SharedStorage", fileId: "d" }] } }],
	});
	const relay = dispatcher();
	const out = await enqueue(db, relay.dispatch, ["a", "b", "c", "d"], "force");
	assert.deepEqual(relay.jobs.map((j) => [j.tool, j.files]), [["source_index_moments", ["a", "b", "c"]]]);
	assert.equal(out.status, "running");
	assert.equal(out.momentsJobId, "job-source_index_moments");
	assert.deepEqual(momentsWrites(db.calls), [["running", null]]);
});

test("captions: false queues no captions pass, even for a file never captioned", async () => {
	const db = fakeDb({ source_vision_index: [visionRow("a", "none")], source_segment_index: [segmentRow("a")] });
	const relay = dispatcher();
	const out = await enqueue(db, relay.dispatch, ["a"], false);
	assert.deepEqual(out, { available: true, status: "skipped", skipped: 1 });
	assert.deepEqual(relay.jobs, []);
	assert.deepEqual(momentsWrites(db.calls), []);
});

test("a captions pass that does not start is a failure when nothing else started", async () => {
	const NOT_STARTED = "moments index did not start";
	const replies: Array<[() => unknown, string]> = [
		[() => ({ ok: false, error: "No worker can take it." }), `${NOT_STARTED}: No worker can take it.`],
		[() => Promise.reject(new Error("402 Payment Required")), `${NOT_STARTED}: 402 Payment Required`],
		[() => ({ ok: false }), NOT_STARTED],
	];
	for (const [reply, error] of replies) {
		const db = fakeDb({ source_vision_index: [visionRow("a", "none")], source_segment_index: [segmentRow("a")] });
		const relay = dispatcher(reply);
		const out = await enqueue(db, relay.dispatch, ["a"]);
		assert.deepEqual(out, { available: true, status: "failed", error });
		assert.deepEqual(momentsWrites(db.calls), [
			["running", null],
			["failed", NOT_STARTED],
		], "the row keeps the short reason");
	}

	// The sentence windows were due too and did not start either.
	const both = fakeDb({ source_vision_index: [visionRow("a", "none")] });
	const refusing = dispatcher(() => ({ ok: false }));
	const out = await enqueue(both, refusing.dispatch, ["a"]);
	assert.deepEqual(out, { available: true, status: "failed", error: `segment index did not start; ${NOT_STARTED}` });
	assert.deepEqual(refusing.jobs.map((j) => j.tool), ["source_index_segments", "source_index_moments"]);
});

test("beside a pass that started, a captions pass that did not is momentsError", async () => {
	const db = fakeDb({ source_vision_index: [visionRow("a", "none", "none")], source_segment_index: [segmentRow("a")] });
	const relay = dispatcher((tool) =>
		tool === "source_index_moments" ? { ok: false, error: "busy" } : { status: "running", jobId: `job-${tool}` },
	);
	const out = await enqueue(db, relay.dispatch, ["a"]);
	assert.equal(out.status, "running");
	assert.equal(out.jobId, "job-source_index_vision");
	assert.equal(out.momentsJobId, undefined);
	assert.equal(out.momentsError, "moments index did not start: busy");
	assert.equal(out.error, undefined);
});

// ── A clip timeline names its library file ──────────────────────────────────

type Reply = { status: number; body: unknown };

function fetchStub(replies: Reply[]) {
	const bodies: Array<{ tool: string; args: Record<string, unknown> }> = [];
	const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
		bodies.push(JSON.parse(String(init?.body ?? "{}")));
		const reply = replies[Math.min(bodies.length, replies.length) - 1];
		return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.body };
	}) as unknown as typeof fetch;
	return { fetchImpl, bodies };
}

test("runClipTimeline sends file to media_understand, never a Local one, and runs without it when the check says no", async () => {
	const done: Reply = { status: 200, body: { result: { durationSec: 30, frames: [{ t: 2, description: "a dog on a beach" }] } } };
	const videoUrl = "https://cdn.example.com/v.mp4";

	const box = fetchStub([done]);
	const out = await runClipTimeline({
		videoUrl,
		times: [2],
		file: { provider: "HighLevel", fileId: "f1", sourceId: " conn-1 ", name: "v.mp4" },
		fetchImpl: box.fetchImpl,
	});
	assert.deepEqual(out.frames, [{ t: 2, description: "a dog on a beach" }]);
	assert.equal(box.bodies.length, 1);
	assert.equal(box.bodies[0].tool, "media_understand");
	assert.deepEqual(box.bodies[0].args.file, { provider: "HighLevel", fileId: "f1", sourceId: "conn-1", name: "v.mp4" });

	for (const file of [undefined, { provider: "Local", fileId: "l1" }, { provider: "HighLevel", fileId: " " }]) {
		const stub = fetchStub([done]);
		await runClipTimeline({ videoUrl, times: [1], file, fetchImpl: stub.fetchImpl });
		assert.ok(!("file" in stub.bodies[0].args), `no file for ${JSON.stringify(file)}`);
	}

	const refused = fetchStub([{ status: 404, body: { error: "File not found" } }, done]);
	const retried = await runClipTimeline({ videoUrl, times: [2], file: { provider: "HighLevel", fileId: "f9" }, fetchImpl: refused.fetchImpl });
	assert.equal(refused.bodies.length, 2, "one retry");
	assert.ok("file" in refused.bodies[0].args);
	assert.ok(!("file" in refused.bodies[1].args), "the retry runs the timeline without the moments");
	assert.equal(retried.frames.length, 1);

	const broken = fetchStub([{ status: 500, body: { error: "boom" } }]);
	await assert.rejects(
		runClipTimeline({ videoUrl, times: [2], file: { provider: "HighLevel", fileId: "f1" }, fetchImpl: broken.fetchImpl }),
		/boom/,
	);
	assert.equal(broken.bodies.length, 1, "only a refused file check is retried");
});

test("clip ideas name the file their timelines read, and merge over the row's frames", () => {
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.equal(relay.match(/file: timelineFile,/g)?.length, 2, "the sampled and the finer timelines");
	assert.match(relay, /return mergeVisionFrames\(body\.items\?\.\[fileId\]\?\.vision_frames, next\);/);

	assert.match(read("lib/clip/ideas-data.ts"), /async function momentsFileFor\([\s\S]{0,700}await assertFileReachable\(/);

	const panel = read("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx");
	assert.match(panel, /file: \{ provider: file\.provider, fileId: file\.id, name: file\.name \}/);
});

function urlTools(urls: Record<string, string>) {
	const relay = dispatcher();
	const tools = createSourceVisionTools({
		assertFileReachable: async () => {},
		dispatch: relay.dispatch,
		listReachableKeys: (async (_sb: unknown, _user: unknown, opts: { fileIds?: string[] }) => ({
			keys: new Map(
				(opts.fileIds ?? [])
					.filter((id) => urls[id])
					.map((id) => [`SharedStorage::${id}`, { provider: "SharedStorage", fileId: id, sourceId: "", name: `${id}.mp4`, url: urls[id], via: "myfiles" }]),
			),
		})) as never,
	});
	const tool = tools.find((t) => t.name === "source_index_vision");
	assert.ok(tool);
	return { tool, jobs: relay.jobs };
}

test("a file named without a URL uses the one its reachable row holds", async () => {
	const { tool, jobs } = urlTools({ a: "https://cdn.test/a.mp4" });
	const out = await withCloudWorker(() => run(tool, { files: [{ provider: "SharedStorage", fileId: "a" }] }, fakeDb().client));
	assert.equal(out.status, "running");
	assert.equal(out.noUrl, undefined);
	assert.deepEqual(jobs[0].files, ["a"]);
	assert.equal((jobs[0].args.files as Array<{ url: string; name: string }>)[0].url, "https://cdn.test/a.mp4");
	assert.equal((jobs[0].args.files as Array<{ url: string; name: string }>)[0].name, "a.mp4");
});

test("a video kept in My Files by its link is indexed by its item's id, from the address the item holds; another person's is a 404", async () => {
	const mine = "aaaaaaaa-0000-4000-8000-000000000001";
	const theirs = "bbbbbbbb-0000-4000-8000-000000000001";
	const kept = (id: string, user_id: string, name: string) => ({ id, user_id, source: "url", source_id: null, name, mime_type: "video/mp4", url: `https://media.example.com/${name}`, source_meta: {} });
	const tables = { library_items: [kept(mine, USER, "talk.mp4"), kept(theirs, "u-them", "private.mp4")] };
	const relay = dispatcher();
	// The real file check and the real list; only HighLevel's own listing is left out.
	const tool = createSourceVisionTools({
		dispatch: relay.dispatch,
		listReachableKeys: (db, user, opts) =>
			listReachableKeys(db, user, opts, {
				ownSharedStorageListing: async () => ({ files: [], fromIndex: false, complete: true, asOf: null }),
				indexedFileUrls: async () => new Map(),
			}),
	}).find((t) => t.name === "source_index_vision");
	assert.ok(tool);

	const out = await withCloudWorker(() => run(tool, { files: [{ provider: "url", fileId: mine }] }, fakeDb(tables).client));
	assert.equal(out.status, "running");
	assert.equal(out.noUrl, undefined);
	const [sent] = relay.jobs[0].args.files as Array<{ provider: string; fileId: string; url: string; name: string }>;
	assert.deepEqual([sent.provider, sent.fileId, sent.url, sent.name], ["url", mine, "https://media.example.com/talk.mp4", "talk.mp4"]);

	const before = relay.jobs.length;
	await assert.rejects(
		withCloudWorker(() => run(tool, { files: [{ provider: "url", fileId: theirs, url: "https://media.example.com/private.mp4" }] }, fakeDb(tables).client)),
		is404,
	);
	assert.equal(relay.jobs.length, before, "nothing was queued");
});

test("a file with no URL anywhere is named, beside the files that did queue", async () => {
	const { tool, jobs } = urlTools({ a: "https://cdn.test/a.mp4" });
	const out = await withCloudWorker(() =>
		run(tool, { files: [{ provider: "SharedStorage", fileId: "a" }, { provider: "HighLevel", fileId: "lost", name: "lost.mp4" }] }, fakeDb().client),
	);
	assert.equal(out.status, "running");
	assert.deepEqual(jobs[0].files, ["a"]);
	assert.deepEqual(out.noUrl, [{ provider: "HighLevel", fileId: "lost", name: "lost.mp4" }]);
	assert.match(String(out.reason), /No fetchable URL for "lost\.mp4"/);
});

test("nothing queued for lack of a URL is a miss that names the file, not skipped", async () => {
	const { tool, jobs } = urlTools({});
	const out = await withCloudWorker(() => run(tool, { files: [{ provider: "HighLevel", fileId: "lost" }] }, fakeDb().client));
	assert.equal(out.ok, false);
	assert.equal(out.status, "none");
	assert.deepEqual(out.noUrl, [{ provider: "HighLevel", fileId: "lost" }]);
	assert.match(String(out.reason), /"lost"/);
	assert.deepEqual(jobs, []);
});

test("settled kit photos do not hide a file that could not be queued", async () => {
	const photo = { provider: "avatar", provider_file_id: entityFileId("av1", "https://cdn.test/face.jpg"), status: "done" };
	const db = fakeDb({
		user_avatars: [{ id: "av1", source_images: [{ url: "https://cdn.test/face.jpg", name: "face.jpg" }] }],
		avatar_clips: [],
		source_vision_index: [photo],
		source_segment_index: [photo],
	});
	const relay = dispatcher();
	const lost = { provider: "HighLevel", fileId: "lost", name: "lost.mp4" };
	const out = await withCloudWorker(() =>
		enqueueSourceVisionIndex({ supabase: db.client, userId: USER, avatarIds: ["av1"], files: [lost], dispatch: relay.dispatch }),
	);
	assert.deepEqual(relay.jobs, [], "the photo is settled, so nothing is queued");
	assert.equal(out.status, "none", "not skipped: the one file asked for did not run");
	assert.equal(out.available, false);
	assert.equal(out.skipped, 1);
	assert.deepEqual(out.noUrl, [lost]);
	assert.match(String(out.reason), /"lost\.mp4"/);

	// One asked file settled beside one with no URL: skipped stands, and the lost one is still named.
	const mixed = await withCloudWorker(() =>
		enqueueSourceVisionIndex({
			supabase: db.client,
			userId: USER,
			files: [lost, { provider: "avatar", fileId: entityFileId("av1", "https://cdn.test/face.jpg"), url: "https://cdn.test/face.jpg" }],
			dispatch: relay.dispatch,
		}),
	);
	assert.equal(mixed.status, "skipped");
	assert.deepEqual(mixed.noUrl, [lost]);
});

test("a changed avatar indexes only its new photo, never its clips, and drops what it no longer has", async () => {
	const kept = "https://cdn.test/kept.jpg";
	const added = "https://cdn.test/new.jpg";
	const clip = "https://cdn.test/clip.mp4";
	const done = (url: string) => ({ provider: "avatar", provider_file_id: entityFileId("av1", url), status: "done", user_id: USER });
	const gone = done("https://cdn.test/removed.jpg");
	const db = fakeDb({
		user_avatars: [{ id: "av1", source_images: [{ url: kept }, { url: added }] }],
		avatar_clips: [{ avatar_id: "av1", url: clip, name: "clip.mp4" }],
		source_vision_index: [done(kept), done(clip), gone],
		source_segment_index: [done(kept), done(clip)],
	});
	const relay = dispatcher();
	await withCloudWorker(() => enqueueEntityVisionLink({ supabase: db.client, userId: USER, avatarIds: ["av1"], dispatch: relay.dispatch }));
	const queued = relay.jobs.flatMap((j) => j.files);
	assert.ok(queued.includes(entityFileId("av1", added)), "the new photo runs");
	assert.ok(!queued.includes(entityFileId("av1", kept)), "a photo already done does not");
	assert.ok(!queued.includes(entityFileId("av1", clip)), "a clip does not");
	const dropped = db.calls
		.filter((c) => c.table === "source_vision_index" && c.op === "delete")
		.flatMap((c) => c.filters.filter(([, column]) => column === "provider_file_id").map(([, , value]) => value));
	assert.deepEqual(dropped, [gone.provider_file_id], "only the removed photo's row goes");
});

test("saving an avatar drops stale photo rows and indexes nothing", async () => {
	const kept = "https://cdn.test/kept.jpg";
	const added = "https://cdn.test/new.jpg";
	const done = (url: string) => ({ provider: "avatar", provider_file_id: entityFileId("av1", url), status: "done", user_id: USER });
	const gone = done("https://cdn.test/removed.jpg");
	const db = fakeDb({
		user_avatars: [{ id: "av1", source_images: [{ url: kept }, { url: added }] }],
		avatar_clips: [],
		source_vision_index: [done(kept), gone],
		source_segment_index: [done(kept)],
	});
	const relay = dispatcher();
	const before = process.env.AUTO_MEDIA_ANALYSIS;
	delete process.env.AUTO_MEDIA_ANALYSIS;
	try {
		const out = await withCloudWorker(() =>
			syncEntityVisionOnSave({ supabase: db.client, userId: USER, avatarIds: ["av1"], dispatch: relay.dispatch }),
		);
		assert.equal(out.status, "skipped");
	} finally {
		if (before !== undefined) process.env.AUTO_MEDIA_ANALYSIS = before;
	}
	assert.deepEqual(relay.jobs, [], "the new photo waits for the Vision Index button");
	const dropped = db.calls
		.filter((c) => c.table === "source_vision_index" && c.op === "delete")
		.flatMap((c) => c.filters.filter(([, column]) => column === "provider_file_id").map(([, , value]) => value));
	assert.deepEqual(dropped, [gone.provider_file_id], "the removed photo's row still goes");
});

test("an avatar's photo counts say how far its index is", () => {
	const files = ["a", "b", "c"].map((id) => ({ provider: "avatar", fileId: id }));
	const row = (id: string, status: string) => ({ provider: "avatar", provider_file_id: id, status });
	assert.equal(entityPhotoCounts([], []).phase, "empty");
	assert.deepEqual(entityPhotoCounts(files, []), { photos: 3, indexed: 0, running: 0, failed: 0, phase: "none" });
	assert.equal(entityPhotoCounts(files, [row("a", "done")]).phase, "partial");
	assert.equal(entityPhotoCounts(files, [row("a", "done"), row("b", "running")]).phase, "running");
	assert.equal(entityPhotoCounts(files, [row("a", "done"), row("b", "done"), row("c", "done")]).phase, "done");
	// A row of another provider with the same id is not this photo.
	assert.equal(entityPhotoCounts(files, [{ provider: "object", provider_file_id: "a", status: "done" }]).indexed, 0);
	assert.equal(entityPhotoLabel(entityPhotoCounts(files, [])), "Vision Index 3 photos");
	assert.equal(entityPhotoLabel(entityPhotoCounts(files, [row("a", "done")])), "Vision Index · 1 of 3 photos done");
});
