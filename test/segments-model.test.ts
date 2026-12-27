/**
 * Sentence windows are CLIP everywhere (lib/source/vision/segments.ts): a
 * box, an editor's Chrome and a tab write the same rows. Rows the retired
 * box model made stay stored and unread; a file with only those is
 * re-indexed in CLIP.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	chooseSegmentSearchModel,
	listSegmentModels,
	persistSegmentChunk,
	persistSegmentIndexResult,
	SEGMENT_CLIP_DIM,
	SEGMENT_CLIP_MODEL,
	LEGACY_SEGMENT_ERROR,
	SEGMENT_DIM,
	SEGMENT_LEGACY_MODEL,
} from "../lib/source/vision/segments";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

type Call = { table: string; op: string; filters: Array<[string, string, unknown]>; payload?: unknown };

function fakeSupabase(answer: (call: Call) => unknown) {
	const calls: Call[] = [];
	const from = (table: string) => {
		const call: Call = { table, op: "select", filters: [] };
		const result = () => {
			calls.push(call);
			const data = answer(call) ?? null;
			return { data, error: null, count: Array.isArray(data) ? data.length : null };
		};
		const builder: Record<string, unknown> = {};
		const chain = (fn: (...a: unknown[]) => void) => (...a: unknown[]) => {
			fn(...a);
			return builder;
		};
		Object.assign(builder, {
			select: chain(() => {}),
			insert: chain((payload) => Object.assign(call, { op: "insert", payload })),
			upsert: chain((payload) => Object.assign(call, { op: "upsert", payload })),
			delete: chain(() => Object.assign(call, { op: "delete" })),
			eq: chain((column, value) => call.filters.push(["eq", String(column), value])),
			in: chain((column, value) => call.filters.push(["in", String(column), value])),
			limit: chain(() => {}),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
			then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
				Promise.resolve(result()).then(resolve, reject),
		});
		return builder;
	};
	return { client: { from } as never, calls };
}

/** The source store's write, kept in a list. */
function fakeStore() {
	const puts: Array<{ provider: string; fileId: string; windows: Array<{ t0?: number; t1?: number; embedding?: number[] }>; rowsWritten: number }> = [];
	const forCalls = (calls: Call[]) =>
		(async (provider: string, fileId: string, windows: Array<{ t0?: number; t1?: number; embedding?: number[] }>) => {
			puts.push({ provider, fileId, windows, rowsWritten: calls.filter((c) => c.table === "source_segment_embeddings" && c.op !== "select").length });
			return { rows: windows.length, requests: 1 };
		}) as never;
	return { puts, forCalls };
}

const LEGACY = SEGMENT_LEGACY_MODEL;
const CLIP = SEGMENT_CLIP_MODEL;

test("a search is always CLIP: stored CLIP windows are searched, a file with only retired windows is re-indexed first", () => {
	assert.equal(SEGMENT_DIM, SEGMENT_CLIP_DIM, "one model, one size");
	assert.deepEqual(chooseSegmentSearchModel({ models: [LEGACY, CLIP] }), { model: CLIP, reindex: false });
	assert.deepEqual(chooseSegmentSearchModel({ models: [CLIP] }), { model: CLIP, reindex: false });
	assert.deepEqual(chooseSegmentSearchModel({ models: [LEGACY] }), { model: CLIP, reindex: true });
	assert.equal(chooseSegmentSearchModel({ models: [] }), null);
});

test("a CLIP pass sends the vectors to the store first and keeps a row of times; a result from the retired model is refused, not saved", async () => {
	const { client, calls } = fakeSupabase(() => []);
	const store = fakeStore();
	await persistSegmentIndexResult({
		supabase: client,
		userId: "u1",
		putWindows: store.forCalls(calls),
		result: {
			ok: true,
			model: CLIP,
			where: "browser",
			files: [{ provider: "Supabase", fileId: "f", durationSec: 8, windows: [{ t0: 0, t1: 4, embedding: new Array(SEGMENT_CLIP_DIM).fill(0.1) }] }],
		} as never,
		files: [{ provider: "Supabase", fileId: "f" }],
	});
	const del = calls.find((c) => c.table === "source_segment_embeddings" && c.op === "delete");
	assert.ok(del);
	assert.deepEqual(del.filters, [["eq", "provider", "Supabase"], ["eq", "provider_file_id", "f"], ["eq", "model", CLIP], ["in", "t0", [0]]]);
	const ins = calls.find((c) => c.table === "source_segment_embeddings" && c.op === "insert");
	const rows = ins?.payload as Array<Record<string, unknown>>;
	assert.equal(rows.length, 1);
	assert.equal(rows[0].model, CLIP);
	assert.deepEqual(Object.keys(rows[0]).sort(), ["model", "provider", "provider_file_id", "t0", "t1"], "times and model, no vector");
	assert.equal(store.puts.length, 1);
	assert.equal(store.puts[0].rowsWritten, 0, "the store takes the windows before any row is touched");
	const sent = store.puts[0].windows[0].embedding ?? [];
	assert.equal(sent.length, SEGMENT_CLIP_DIM);
	assert.ok(Math.abs(Math.hypot(...sent) - 1) < 1e-9, "unit length, as searched");
	const index = calls.find((c) => c.table === "source_segment_index" && c.op === "upsert");
	const [saved] = index?.payload as Array<Record<string, unknown>>;
	assert.deepEqual([saved.model, saved.status, saved.user_id], [CLIP, "done", "u1"]);

	// A box on an image from before the change names the retired model: nothing
	// of it is written or deleted, and the file's row says why.
	const old = fakeSupabase(() => []);
	await persistSegmentIndexResult({
		supabase: old.client,
		userId: "u1",
		putWindows: store.forCalls(old.calls),
		result: { ok: true, model: LEGACY, files: [{ provider: "Supabase", fileId: "f", windows: [{ t0: 0, t1: 4, embedding: new Array(256).fill(0.1) }] }] } as never,
		files: [{ provider: "Supabase", fileId: "f" }],
	});
	assert.ok(!old.calls.some((c) => c.table === "source_segment_embeddings"), "the stored rows are left alone");
	assert.equal(store.puts.length, 1, "and nothing of it goes to the store");
	const refused = old.calls.find((c) => c.table === "source_segment_index" && c.op === "upsert")?.payload as Array<Record<string, unknown>>;
	assert.equal(refused[0].status, "error");
	assert.equal(refused[0].error, LEGACY_SEGMENT_ERROR);
});

test("an incremental chunk replaces only its windows and keeps the index row running until the complete one", async () => {
	const { client, calls } = fakeSupabase((call) => (call.op === "select" ? [{ id: 1 }, { id: 2 }] : []));
	const window = (t0: number) => ({ t0, t1: t0 + 8, embedding: new Array(SEGMENT_DIM).fill(0.1) });
	const store = fakeStore();
	const putWindows = store.forCalls(calls);
	await persistSegmentChunk({
		supabase: client,
		userId: "u1",
		putWindows,
		chunk: { provider: "Supabase", fileId: "f", durationSec: 64, windows: [window(0), window(4)], incremental: true },
	});
	const del = calls.find((c) => c.table === "source_segment_embeddings" && c.op === "delete");
	assert.deepEqual(del?.filters, [["eq", "provider", "Supabase"], ["eq", "provider_file_id", "f"], ["eq", "model", CLIP], ["in", "t0", [0, 4]]], "only these starts, the rest of the file stays");
	const ins = calls.find((c) => c.table === "source_segment_embeddings" && c.op === "insert");
	assert.equal((ins?.payload as unknown[]).length, 2);
	assert.ok(!("embedding_clip" in (ins?.payload as Array<Record<string, unknown>>)[0]), "the row holds no vector");
	assert.deepEqual(store.puts.map((p) => [p.windows.length, p.rowsWritten]), [[2, 0]], "the store first, then the rows");

	// A store that refuses the windows fails the save before a row is touched: the pass sends the chunk again.
	const refused = fakeSupabase(() => []);
	await assert.rejects(
		persistSegmentChunk({
			supabase: refused.client,
			userId: "u1",
			putWindows: (async () => {
				throw new Error("turbopuffer POST 500");
			}) as never,
			chunk: { provider: "Supabase", fileId: "f", windows: [window(0)], incremental: true },
		}),
		/turbopuffer/,
	);
	assert.equal(refused.calls.length, 0);
	const [running] = calls.find((c) => c.table === "source_segment_index" && c.op === "upsert")?.payload as Array<Record<string, unknown>>;
	assert.equal(running.status, "running");
	assert.equal(running.duration_sec, 64);
	assert.ok(!calls.some((c) => c.table === "source_segment_embeddings" && c.op === "select"), "no count until the file completes");

	calls.length = 0;
	await persistSegmentChunk({
		supabase: client,
		userId: "u1",
		putWindows,
		chunk: { provider: "Supabase", fileId: "f", durationSec: 64, windows: [window(8)], incremental: true, complete: true },
	});
	const [doneRow] = calls.find((c) => c.table === "source_segment_index" && c.op === "upsert")?.payload as Array<Record<string, unknown>>;
	assert.equal(doneRow.status, "done");
	assert.equal(doneRow.model, CLIP);
	assert.equal(typeof doneRow.indexed_at, "string");

	// A complete chunk with nothing saved for the model is an error row, not a done one.
	const empty = fakeSupabase(() => []);
	await persistSegmentChunk({
		supabase: empty.client,
		userId: "u1",
		chunk: { provider: "Supabase", fileId: "g", windows: [], incremental: true, complete: true },
	});
	const [errorRow] = empty.calls.find((c) => c.table === "source_segment_index" && c.op === "upsert")?.payload as Array<Record<string, unknown>>;
	assert.deepEqual([errorRow.status, errorRow.error, errorRow.model], ["error", "no segment windows", null]);
	assert.ok(!empty.calls.some((c) => c.op === "delete" || c.op === "insert"), "no empty delete or insert");
});

test("listSegmentModels asks for one row per model, so a long file's windows of one cannot hide the other", async () => {
	const { client, calls } = fakeSupabase((call) =>
		call.table === "source_segment_embeddings" ? [{ model: "any" }] : [],
	);
	assert.deepEqual(await listSegmentModels(client, "Supabase", "f"), [LEGACY, CLIP]);
	assert.deepEqual(calls[0].filters, [["eq", "provider", "Supabase"], ["eq", "provider_file_id", "f"], ["eq", "model", LEGACY]]);
	assert.deepEqual(calls[1].filters, [["eq", "provider", "Supabase"], ["eq", "provider_file_id", "f"], ["eq", "model", CLIP]]);
	const none = fakeSupabase(() => []);
	assert.deepEqual(await listSegmentModels(none.client, "Supabase", "f"), []);
});

test("the search tool re-indexes retired windows through the enqueue, and a box takes sentence work only with the CLIP files", () => {
	const tool = read("lib/mcp/tools/source-vision.ts");
	assert.match(tool, /chooseSegmentSearchModel\(\{ models \}\)/);
	assert.doesNotMatch(tool, /cosmos/i);
	assert.match(tool, /forceSegment: true,\s*segmentModel: choice\.model,\s*captions: false,/);
	assert.match(tool, /reindex: choice\.model,/);
	assert.match(tool, /model: choice\.model,/);
	const enqueue = read("lib/source/vision/enqueue.ts");
	assert.match(enqueue, /\.\.\.\(opts\.segmentModel \? \{ __reindexModel: opts\.segmentModel \} : \{\}\),/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /segmentBoxLive\(machines, now\) \|\| editorVisionLive\(machines, now\);/);
	assert.match(relay, /\(segmentJob && !segmentRunnerLive\) \|\| free/, "tab-only when no box and no editor's Chrome can embed");
	const scheduler = read("lib/fleet/scheduler.ts");
	assert.match(scheduler, /if \(isSegmentTool\(tool\) && !segmentBoxSees\(machine\)\) return false;/);
	// A box says it has the CLIP files; the heartbeat keeps that as a feature.
	assert.match(read("lib/fleet/worker-heartbeat.ts"), /segments_clip/);
	assert.match(read("workers/vision/src/server.mjs"), /segmentsClip/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /segmentsClip/);
	assert.match(read("package.json"), /tsx --test test\/segments-model\.test\.ts/);
});
