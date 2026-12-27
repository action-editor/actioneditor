import "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { trialCreditsForJob } from "../lib/job/requirements";
import { finishReindexJob, momentsResumeSince, reindexToken } from "../lib/source/vision/reindex";
import { FACE_MODEL } from "../lib/source/vision/shared/models";
import { fakeTables } from "./helpers/fake-tables";
import { storeLog, withStore } from "./helpers/look-store";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

type Call = { table: string; op: string; filters: Array<[string, string, unknown]>; payload?: unknown };

function fake(answer: (call: Call) => { data?: unknown; count?: number } | null) {
	const calls: Call[] = [];
	const from = (table: string) => {
		const call: Call = { table, op: "select", filters: [] };
		const done = () => {
			calls.push(call);
			const got = answer(call) ?? {};
			return { data: got.data ?? null, count: got.count ?? null, error: null };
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
			upsert: (payload: unknown) => {
				call.op = "upsert";
				call.payload = payload;
				return builder;
			},
			delete: () => {
				call.op = "delete";
				return builder;
			},
			update: (payload: unknown) => {
				call.op = "update";
				call.payload = payload;
				return builder;
			},
			eq: add("eq"),
			lt: add("lt"),
			gte: add("gte"),
			in: add("in"),
			not: add("not"),
			or: (filter: string) => {
				call.filters.push(["or", filter, true]);
				return builder;
			},
			order: () => builder,
			range: () => builder,
			limit: () => builder,
			maybeSingle: () => Promise.resolve(done()),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(done()).then(ok, bad),
		});
		return builder;
	};
	const rpc = (name: string) => {
		calls.push({ table: `rpc:${name}`, op: "rpc", filters: [] });
		return Promise.resolve({ data: 0, error: null });
	};
	return { client: { from, rpc } as unknown as SupabaseClient, calls };
}

const SINCE = "2026-11-05T10:00:00.000Z";
const args = { __reindex: "tok", files: [{ provider: "HighLevel", fileId: "f1" }] };
const deletes = (calls: Call[]) => calls.filter((c) => c.op === "delete");
const filter = (call: Call, column: string) => call.filters.find((f) => f[1] === column)?.[2];

test("a job that is not a reindex touches nothing", async () => {
	const { client, calls } = fake(() => null);
	await finishReindexJob(client, { id: "j", tool: "source_index_moments", args: { files: args.files } });
	await finishReindexJob(client, { id: "j", tool: "source_index_vision", args });
	assert.equal(calls.length, 0);
});

test("a finished captions job removes nothing and works the spans out again", async () => {
	const { client, calls } = fake(() => null);
	await finishReindexJob(client, { id: "j", tool: "source_index_moments", args });
	assert.equal(deletes(calls).length, 0);
	const order = calls.map((c) => `${c.table}:${c.op}`);
	assert.deepEqual(order, ["source_moments:update", "rpc:fill_moment_spans:rpc"]);
	assert.deepEqual(calls[0].payload, { t_end_sec: null });
	assert.equal(filter(calls[0], "kind"), "scene");
});

test("a sentence-window reindex needs no finish at all", async () => {
	const { client, calls } = fake(() => null);
	await finishReindexJob(client, { id: "j", tool: "source_index_segments", args });
	assert.equal(calls.length, 0);
});

test("an index chunk replaces only the times it writes, whatever the worker asks", async () => {
	const { persistVisionIndexChunk } = await import("../lib/source/vision/persist");
	const { client, calls } = fake((call) =>
		call.table === "source_vision_index" ? { data: call.filters.some(([kind]) => kind === "in") ? [] : { labels: ["cat"] } } : null,
	);
	const row = { tSec: 8, box: [0, 0, 1, 1], embedding: new Array(512).fill(0.1) };
	// The vectors go to the source store, which clears the same times there.
	const store = storeLog();
	await withStore(store.fetch, () =>
		persistVisionIndexChunk({
			supabase: client,
			userId: "u",
			chunk: {
				provider: "HighLevel",
				fileId: "f1",
				replace: true,
				replaceFromSec: 0,
				replaceTextFromSec: 0,
				// Its runner names today's face model, so its face is written.
				faceModel: FACE_MODEL,
				faces: [row] as never,
				objects: [{ tSec: 12, label: "dog", score: 0.9, box: [0, 0, 1, 1] }] as never,
			},
		}),
	);
	for (const write of store.requests) {
		assert.deepEqual((write.body.delete_by_filter as [string, unknown[][]])[1][1], ["t_ms", "In", [8000, 12000]]);
	}
	const gone = deletes(calls);
	assert.deepEqual(gone.map((c) => c.table), ["source_face_embeddings", "source_appearance_embeddings", "source_object_tags"]);
	for (const call of gone) {
		assert.deepEqual(call.filters.find((f) => f[0] === "in"), ["in", "t_sec", [8, 12]]);
		assert.equal(call.filters.some((f) => f[0] === "gte"), false);
	}
	const state = calls.find((c) => c.table === "source_vision_index" && c.op === "upsert");
	assert.deepEqual((state?.payload as { labels: string[] }).labels.sort(), ["cat", "dog"], "earlier labels stay");
});

test("a chunk with no rows removes nothing", async () => {
	const { persistVisionIndexChunk } = await import("../lib/source/vision/persist");
	const { client, calls } = fake(() => null);
	await persistVisionIndexChunk({ supabase: client, userId: "u", chunk: { provider: "HighLevel", fileId: "f1", replace: true } });
	assert.equal(deletes(calls).length, 0);
});

test("a whole-file segment result keeps this model's windows at other starts", async () => {
	const { persistSegmentIndexResult } = await import("../lib/source/vision/segments");
	const { client, calls } = fake(() => null);
	await persistSegmentIndexResult({
		supabase: client,
		userId: "u",
		files: [{ provider: "HighLevel", fileId: "f1" }],
		result: {
			model: "clip_vit_b32",
			files: [{ provider: "HighLevel", fileId: "f1", windows: [{ t0: 4, t1: 8, embedding: new Array(512).fill(0.1) }] }],
		} as never,
		// The vectors go to the source store; here it takes them and says nothing.
		putWindows: async (_provider, _fileId, windows) => ({ rows: windows.length, requests: 1 }),
	});
	const gone = deletes(calls);
	assert.ok(gone.length >= 1);
	for (const call of gone) assert.deepEqual(call.filters.find((f) => f[0] === "in"), ["in", "t0", [4]]);
});

const caption = (tSec: number) => ({ tSec, kind: "scene", caption: "A line", stillUrl: "https://x/s.jpg" });

test("a smaller model's captions add rows but never replace a better model's copies", async () => {
	const { persistMomentChunk } = await import("../lib/source/vision/moments");
	const { client, calls } = fake((call) =>
		call.table === "source_moments" && call.op === "select" ? { data: [{ t_sec: 4, model: "qwen3vl-8b" }] } : null,
	);
	const saved = await persistMomentChunk(client, {
		provider: "HighLevel",
		fileId: "f1",
		model: "qwen2.5-vl-3b",
		moments: [caption(4), caption(6)],
	} as never);
	assert.equal(saved, 2, "both moment rows are saved, each beside other models");
	const lines = calls.flatMap((c) =>
		c.op === "upsert" || c.op === "update" || c.op === "insert"
			? [(c.payload as { vision_frames?: Array<{ t: number }> })?.vision_frames].filter(Boolean)
			: [],
	);
	assert.ok(lines.every((frames) => (frames ?? []).every((f) => f.t !== 4)), "the 8B line at 4 s stands");
});

test("the best model does not look for a better one", async () => {
	const { persistMomentChunk } = await import("../lib/source/vision/moments");
	const { client, calls } = fake(() => null);
	await persistMomentChunk(client, {
		provider: "HighLevel",
		fileId: "f1",
		model: "qwen3vl-8b",
		moments: [caption(4)],
	} as never);
	assert.equal(calls.filter((c) => c.table === "source_moments" && c.op === "select").length, 0);
});

test("a rerun with no still keeps the one saved for that time", async () => {
	const { persistMomentChunk } = await import("../lib/source/vision/moments");
	const { client, calls } = fake((call) =>
		call.table === "source_moments" && call.op === "select"
			? { data: [{ t_sec: 4, kind: "scene", caption: "Old", still_url: "https://x/old.jpg" }] }
			: null,
	);
	await persistMomentChunk(client, {
		provider: "HighLevel",
		fileId: "f1",
		model: "qwen3vl-8b",
		moments: [{ tSec: 4, kind: "scene", caption: "New" }],
	} as never);
	const row = (calls.find((c) => c.table === "source_moments" && c.op === "upsert")?.payload as Array<Record<string, unknown>>)[0];
	assert.equal(row.caption, "New");
	assert.equal(row.still_url, "https://x/old.jpg");
});

test("a press on a split upload covers its parts, once, on one credit", async () => {
	const { withSplitParts } = await import("../lib/source/vision/enqueue");
	const manifest = {
		version: 1,
		totalDurationSec: 20,
		parts: [
			{ fileId: "p1", url: "https://x/1", startSec: 0, endSec: 10, overlapSec: 0, durationSec: 10 },
			{ fileId: "p2", url: "https://x/2", startSec: 10, endSec: 20, overlapSec: 1, durationSec: 10 },
			{ fileId: "p3", startSec: 20, endSec: 30, overlapSec: 1, durationSec: 10 },
		],
	};
	const tables = { external_media_transcripts: [{ provider: "HighLevel", provider_file_id: "p1", created_by: "u", parts_json: manifest }] as Array<Record<string, unknown>> };
	const { client } = fakeTables(tables);
	const out = await withSplitParts(client, [{ provider: "HighLevel", fileId: "p1", url: "https://x/1", name: "Ep" }], "u");
	assert.deepEqual(out.map((f) => f.fileId), ["p1", "p2"], "a part with no URL is left out");
	assert.equal(out[1].creditFileId, "p1");
	const refs = out.flatMap((f) => trialCreditsForJob("source_index_vision", { __trial: true, files: [f] }, "j") ?? []);
	assert.deepEqual(refs.map((c) => c.ref), ["HighLevel:p1", "HighLevel:p1"]);
	const one = [{ provider: "HighLevel", fileId: "x", url: "u" }];
	assert.deepEqual(await withSplitParts(client, one, "u"), one);
	// A manifest is what a browser sent: a part that is somebody else's file is not worked on for whoever wrote it.
	const theirs = fakeTables({ ...tables, source_vision_index: [{ provider: "HighLevel", provider_file_id: "p2", user_id: "somebody" }] });
	assert.deepEqual((await withSplitParts(theirs.client, [{ provider: "HighLevel", fileId: "p1", url: "https://x/1" }], "u")).map((f) => f.fileId), ["p1"]);
});

test("the enqueue queues all three passes for a finished file on a reindex, and leaves a live job alone", async () => {
	const { enqueueSourceVisionIndex } = await import("../lib/source/vision/enqueue");
	const file = (fileId: string) => ({ provider: "SharedStorage", fileId, url: `https://x/${fileId}.mp4`, name: `${fileId}.mp4` });
	const row = (fileId: string) => ({ provider: "SharedStorage", provider_file_id: fileId, status: "done", moments_status: "done" });
	const answer = (call: Call) => {
		if (call.table === "source_vision_index" || call.table === "source_segment_index") return { data: [row("a"), row("b")] };
		if (call.table === "mcp_jobs" && call.op === "select") {
			return {
				data: ["source_index_vision", "source_index_segments", "source_index_moments"].map((tool) => ({
					tool,
					args: { files: [{ provider: "SharedStorage", fileId: "b" }] },
				})),
			};
		}
		return { data: [] };
	};
	const run = async (reindex: boolean) => {
		const sent: Array<{ tool: string; args: { __reindex?: string; files: Array<{ fileId: string }> } }> = [];
		const { client } = fake(answer);
		await enqueueSourceVisionIndex({
			supabase: client,
			userId: "u",
			files: [file("a"), file("b")],
			browserOnly: true, speakers: false,
			...(reindex ? { reindex: true } : {}),
			dispatch: async (opts) => {
				sent.push(opts as never);
				return { status: "running", jobId: `job-${opts.tool}` };
			},
		});
		return sent;
	};
	assert.equal((await run(false)).length, 0, "without the flag a finished file is left alone");
	const sent = await run(true);
	assert.deepEqual(sent.map((j) => j.tool), ["source_index_vision", "source_index_segments", "source_index_moments"]);
	for (const job of sent) assert.deepEqual(job.args.files.map((f) => f.fileId), ["a"]);
	assert.equal(new Set(sent.map((j) => j.args.__reindex)).size, 1, "one token across the passes");
	assert.ok(sent[0].args.__reindex);
});

test("a resume reads back only a reindex job's own moments", () => {
	assert.equal(momentsResumeSince({ args, created_at: SINCE }), SINCE);
	assert.equal(momentsResumeSince({ args: { files: [] }, created_at: SINCE }), null);
	assert.equal(momentsResumeSince(null), null);
	assert.equal(reindexToken({ __reindex: "" }), null);
});

test("a reindex spends one new credit across its three passes", () => {
	const ref = (tool: string, extra: object) =>
		(trialCreditsForJob(tool, { files: args.files, __trial: true, ...extra }, "job") ?? []).map((c) => c.ref);
	assert.deepEqual(ref("source_index_vision", {}), ["HighLevel:f1"]);
	const first = ref("source_index_vision", { __reindex: "tok" });
	assert.notDeepEqual(first, ["HighLevel:f1"]);
	assert.deepEqual(ref("source_index_moments", { __reindex: "tok" }), first);
	assert.deepEqual(ref("source_index_segments", { __reindex: "tok" }), first);
	assert.notDeepEqual(ref("source_index_vision", { __reindex: "other" }), first);
});

test("the wiring: enqueue, routes, finish hooks and the button", () => {
	const enqueue = read("lib/source/vision/enqueue.ts");
	assert.equal(enqueue.match(/\.\.\.reindexArgs,/g)?.length, 4, "faces, segments, captions and who is talking");
	assert.match(enqueue, /if \(opts\.reindex\) return !live\.vision\.has\(key\)/);
	assert.match(enqueue, /if \(opts\.reindex\) return !live\.segments\.has\(key\)/);
	assert.match(read("app/api/source-vision/index/route.ts"), /body\.reindex === true/);
	for (const route of ["app/api/worker/jobs/route.ts", "app/api/mcp/jobs/route.ts"]) {
		assert.match(read(route), /finishReindexJob\(supabase/);
	}
	for (const route of ["app/api/worker/moments/route.ts", "app/api/source-vision/moments/route.ts"]) {
		const source = read(route);
		assert.match(source, /momentsResumeSince/);
		assert.match(source, /created_at/);
	}
	const control = read("packages/actioneditor-editor/editor/VisionIndexControl.tsx");
	assert.match(control, /isLocal \|\| lock\.guest \|\| busy \|\| running \|\| progress\.phase === "none" \? null : confirming/);
	assert.equal(control.match(/\{reindexControl\}/g)?.length, 2, "on finished and on partly finished files");
	assert.match(read("lib/mcp/tools/source-vision.ts"), /args\.reindex === true/);
	assert.match(control, /reindex: true/);
});
