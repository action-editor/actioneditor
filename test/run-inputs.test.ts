/**
 * What a video run works from, and what it leaves behind, when an AI app asks for it.
 *
 * The page that renders may have opened the pipeline days ago (a machine's page stays open), so
 * each run reads the pipeline's sources and liked clips as they are stored now, a table it
 * imports is kept on the pipeline, and a run with nothing to render says why instead of
 * answering ok with 0 videos.
 *
 * The run itself, in the hidden Generate section, is test/browser/worker-generate.spec.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { clipsNotLiked, clipsUnreadReason, emptyRunReason, nothingMadeMessage } from "../lib/bulk-generate/empty-run";
import { createMergeRow, type MergeRow } from "../lib/bulk-generate/merge-data";
import { createMergeImport, MAX_MERGE_IMPORT_ROWS } from "../lib/bulk-generate/merge-imports";
import { parseMergeTableWrite, writeMergeTable } from "../lib/bulk-generate/table-write";
import { runNeedsClipList } from "../lib/bulk-generate/run-merge";
import { type BulkGenerateConfig, normalizeBulkGenerate } from "../lib/bulk-generate/types";
import { isRetryableBrowserError } from "../lib/mcp/retryable";
import { callRoute, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "run-inputs-test-secret";

const ANA = "user-ana";
const PIPELINE = "pipe-1";

const row = (id: string, values: Record<string, string>): MergeRow => ({ ...createMergeRow(values), id });

function stored(): BulkGenerateConfig {
	return normalizeBulkGenerate({
		selectedGroupId: "g2",
		reframe: { enabled: true, targetRatios: ["9:16"], outputQuality: "1080p" } as never,
		groups: [
			{ id: "g1", name: "One", templatesByRatio: { "9:16": "t1" }, mergeImports: [createMergeImport({ id: "i1", label: "Old", data: { rows: [row("a", { HEADLINE: "first" })] } })] },
			{ id: "g2", name: "Two", templatesByRatio: { "9:16": "t2" }, mergeData: { rows: [row("b", { HEADLINE: "second" })] } },
		],
	});
}
const groupOf = (c: BulkGenerateConfig | null, id: string) => c?.groups?.find((g) => g.id === id);

/* ── The table a run writes back ───────────────────────────────────── */

test("an imported table is added to its own group, checked, and nothing else changes", () => {
	const before = stored();
	const added = createMergeImport({ id: "new", source: "csv", label: "names.csv", data: { rows: [row("c", { HEADLINE: "third" }), row("d", { HEADLINE: "fourth" })] } });
	const after = writeMergeTable(before, { groupId: "g1", addImport: added });

	assert.deepEqual(groupOf(after, "g1")?.mergeImports?.map((i) => [i.id, i.selected]), [["i1", false], ["new", true]]);
	assert.deepEqual(groupOf(after, "g1")?.mergeData?.rows.map((r) => r.values.HEADLINE), ["third", "fourth"], "what renders is the checked table");
	assert.deepEqual(groupOf(after, "g2"), groupOf(before, "g2"), "the other group is as it was");
	assert.equal(after?.selectedGroupId, "g2", "the group the person has open stays open");
	assert.deepEqual(after?.reframe, before.reframe);

	// Sent twice (an answer that got lost), it is there once.
	const again = writeMergeTable(after, { groupId: "g1", addImport: added });
	assert.deepEqual(groupOf(again, "g1")?.mergeImports?.map((i) => i.id), ["i1", "new"]);
});

test("a group that is gone takes nothing, and too many rows are refused, not cut", () => {
	const table = createMergeImport({ data: { rows: [row("c", { A: "1" })] } });
	assert.equal(writeMergeTable(stored(), { groupId: "deleted", addImport: table }), null);
	const many = createMergeImport({ data: { rows: Array.from({ length: MAX_MERGE_IMPORT_ROWS }, (_, i) => row(`r${i}`, { A: String(i) })) } });
	assert.throws(() => writeMergeTable(stored(), { groupId: "g1", addImport: many }), /At most 2000 merge rows/);
});

test("only a table for a named group is a table write", () => {
	assert.equal(parseMergeTableWrite(undefined), null);
	assert.equal(parseMergeTableWrite({ addImport: createMergeImport({ id: "x" }) }), null);
	assert.equal(parseMergeTableWrite({ groupId: "g1" }), null);
	const write = parseMergeTableWrite({ groupId: " g1 ", addImport: { id: "x", data: { rows: [{ id: "a", values: { headline: 7 } }] } } });
	assert.equal(write?.groupId, "g1");
	assert.deepEqual(write?.addImport.data.rows, [{ id: "a", values: { HEADLINE: "7" } }], "cleaned as any stored table");
});

/* ── A run with nothing to render ──────────────────────────────────── */

test("a run with nothing to render says what is missing", () => {
	const perClip = { perClip: true, rows: 0, liked: [] };
	assert.match(emptyRunReason({ ...perClip, sources: { files: 0, ideas: 0 } }), /no video or audio file selected as a source/);
	assert.match(emptyRunReason({ ...perClip, sources: { files: 1, ideas: 0 } }), /the file selected in this pipeline has no clip ideas yet/);
	assert.match(emptyRunReason({ ...perClip, sources: { files: 3, ideas: 0 } }), /the 3 files selected in this pipeline have no clip ideas yet/);
	assert.match(emptyRunReason({ ...perClip, sources: { files: 3, ideas: 12 } }), /none of the 12 clip ideas on this pipeline's selected files is liked/);
	assert.match(emptyRunReason(perClip), /has no liked clips/, "a page that read nothing for the run");

	const liked = Array.from({ length: 10 }, (_, i) => ({ id: `HighLevel:f:${i}`, title: `Clip ${i}` }));
	const wrong = emptyRunReason({ perClip: true, rows: 0, liked, chosen: ["nope"] });
	assert.match(wrong, /the chosen clip is not a liked clip/);
	assert.match(wrong, /HighLevel:f:0 \(Clip 0\)/);
	assert.match(wrong, /and 2 more\.$/);
	assert.match(emptyRunReason({ perClip: true, rows: 0, liked, chosen: ["a", "b"] }), /none of the 2 chosen clips is a liked clip/);

	assert.match(emptyRunReason({ perClip: false, rows: 3, liked: [], range: { from: 7, to: 7 } }), /row 7 does not exist\. There are 3 rows/);
	assert.match(emptyRunReason({ perClip: false, rows: 1, liked: [], range: { from: 2, to: 5 } }), /rows 2 to 5 do not exist\. There is 1 row /);
	assert.match(emptyRunReason({ perClip: false, rows: 3, liked: [], range: { from: 9, to: Number.MAX_SAFE_INTEGER } }), /rows from 9 on do not exist/);
});

test("none of those reasons sends the job on to another machine, a lost connection does", () => {
	const perClip = { perClip: true, rows: 0, liked: [] };
	for (const reason of [
		emptyRunReason({ ...perClip, sources: { files: 0, ideas: 0 } }),
		emptyRunReason({ ...perClip, sources: { files: 2, ideas: 0 } }),
		emptyRunReason({ ...perClip, sources: { files: 2, ideas: 5 } }),
		emptyRunReason({ perClip: true, rows: 0, liked: [{ id: "a" }], chosen: ["b"] }),
		emptyRunReason({ perClip: false, rows: 3, liked: [], range: { from: 7, to: 7 } }),
	]) {
		assert.equal(isRetryableBrowserError(nothingMadeMessage([reason])), false, reason);
	}
	assert.equal(isRetryableBrowserError(nothingMadeMessage([clipsUnreadReason("Failed to fetch")])), true);
});

test("a run that needs a clip it could not read does not go on with other footage", () => {
	const clips = [{ id: "a", startSec: 1, endSec: 9 }, { id: "b", startSec: 1, endSec: 9 }];
	const needs = (rows: Array<Partial<MergeRow>>, clipMatch = {}) => runNeedsClipList({ rows: rows.map((r, i) => ({ ...row(`r${i}`, {}), ...r })) }, clipMatch, clips);
	const kept = { id: "z", title: "Kept", startSec: 1, endSec: 2 };

	assert.equal(needs([]), true, "an empty table makes one video per liked clip");
	assert.equal(needs([{ values: { HEADLINE: "Hi" } }], { expand: "clips×rows" }), true);
	assert.equal(needs([{ values: { CLIP_SRC: "2" } }]), true, "clip 2 of a list that misses some is another clip");
	assert.equal(needs([{ values: { CLIP_SRC: "z" } }]), true);
	assert.equal(needs([{ values: { CLIP_SRC: "a" }, clipBindings: { CLIP_SRC: "z" } }]), true, "the clip the row is bound to comes first");
	assert.equal(needs([{ values: { HEADLINE: "Hi" } }], { defaultClipId: "z" }), true);

	assert.equal(needs([{ values: { HEADLINE: "Hi" } }]), false, "words only");
	assert.equal(needs([{ values: { CLIP_SRC: "https://files.test/own.mp4" } }], { defaultClipId: "z" }), false);
	assert.equal(needs([{ values: { CLIP_SRC: "a" } }]), false);
	assert.equal(needs([{ values: {}, clipBindings: { CLIP_SRC: "b" } }]), false);
	assert.equal(needs([{ values: {}, clipBindings: { CLIP_SRC: "z" }, clipIdeas: { CLIP_SRC: kept } }]), false, "a row keeps its clip itself");
	assert.equal(needs([{ values: { HEADLINE: "Hi" } }], { defaultClipId: "a" }), false);
	assert.equal(needs([{ values: { HEADLINE: "Hi" } }, { values: { CLIP_SRC: "1" } }]), true, "one row is enough");
});

test("the message of a run that made nothing carries its reasons once each", () => {
	assert.equal(nothingMadeMessage(["Render Ana · 9:16: the file came out black"]), "No video was made. Render Ana · 9:16: the file came out black");
	assert.equal(nothingMadeMessage(["No video was made: x."]), "No video was made: x.", "a full sentence is not wrapped again");
	assert.equal(nothingMadeMessage(["a", "a", "b", "c", "d", "e", ""]), "No video was made. a | b | c | d | and 1 more");
	assert.match(nothingMadeMessage([]), /gave no reason/);
	assert.deepEqual(clipsNotLiked(["a", "z"], [{ id: "a" }]), ["z"]);
	assert.deepEqual(clipsNotLiked(undefined, [{ id: "a" }]), []);
});

/* ── Reading the liked clips as they are stored ────────────────────── */

type Asked = { url: URL; method: string; body: Record<string, unknown> | null };
const realFetch = globalThis.fetch;
/** A stand-in for the site and the database, by address. */
function serve(answer: (asked: Asked) => unknown): Asked[] {
	const asked: Asked[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const url = new URL(href, "https://app.test");
		const one: Asked = { url, method: (init?.method ?? "GET").toUpperCase(), body: typeof init?.body === "string" ? JSON.parse(init.body) : null };
		asked.push(one);
		const out = answer(one);
		if (out instanceof Response) return out;
		return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	return asked;
}
test.afterEach(() => {
	globalThis.fetch = realFetch;
});

const idea = (start: number, liked: boolean) => ({ start_sec: start, end_sec: start + 10, title: `At ${start}`, text: "words", ...(liked ? { liked: true } : {}) });

test("the liked clips are read per provider, without the transcripts, and keep a split file's parts", async () => {
	const { readStoredLikedClips } = await import("../packages/actioneditor-editor/services/stored-run-inputs");
	const parts = [
		{ url: "https://files.test/1.mp4", fileId: "long", startSec: 0, endSec: 600 },
		{ url: "https://files.test/2.mp4", fileId: "long-2", startSec: 600, endSec: 1200 },
	];
	const items: Record<string, unknown> = {
		long: { clip_analysis_status: "partial", clip_analysis_json: [idea(5, true), idea(700, true), idea(30, false)], parts_json: { version: 1, parts } },
		drive: { clip_analysis_status: "done", clip_analysis_json: [idea(1, true)] },
		running: { clip_analysis_status: "processing", clip_analysis_json: [idea(2, true)] },
	};
	const asked = serve(({ url }) => ({
		items: Object.fromEntries((url.searchParams.get("fileIds") ?? "").split(",").filter((id) => items[id]).map((id) => [id, items[id]])),
	}));
	const read = await readStoredLikedClips({
		id: PIPELINE,
		generation_settings: { selectedFiles: { stale: { fileId: "stale", provider: "HighLevel", name: "Old" } } },
		source_kit: {
			selectedFiles: {
				a: { fileId: "long", provider: "HighLevel", name: "Talk.mp4", url: "https://files.test/1.mp4" },
				b: { fileId: "drive", provider: "gdrive", name: "Drive.mp4", url: "https://files.test/d.mp4" },
				c: { fileId: "running", provider: "HighLevel", name: "Busy.mp4" },
				d: { fileId: "feed", provider: "HighLevel", name: "Notes", contentType: "text/rss" },
			},
		},
	});
	assert.deepEqual(asked.map(({ url }) => [url.pathname, url.searchParams.get("provider"), url.searchParams.get("fileIds"), url.searchParams.get("clips")]).sort(), [
		["/api/external-transcripts", "HighLevel", "long,running", "1"],
		["/api/external-transcripts", "gdrive", "drive", "1"],
	]);
	assert.deepEqual(read.clips.map((c) => [c.id, c.sourceName, c.parts?.length ?? 0]), [
		["HighLevel:long:5000-15000", "Talk.mp4", 2],
		["HighLevel:long:700000-710000", "Talk.mp4", 2],
		["gdrive:drive:1000-11000", "Drive.mp4", 0],
	]);
	assert.deepEqual([read.files, read.ideas, read.unread], [3, 4, undefined]);
});

test("more than a hundred files are asked for in turns, and one that fails leaves the rest", async () => {
	const { readStoredLikedClips } = await import("../packages/actioneditor-editor/services/stored-run-inputs");
	const selectedFiles = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`f${i}`, { fileId: `f${i}`, provider: "HighLevel", name: `f${i}` }]));
	const asked = serve(({ url }) => {
		const ids = (url.searchParams.get("fileIds") ?? "").split(",");
		if (ids.includes("f0")) return new Response("{}", { status: 500 });
		return { items: Object.fromEntries(ids.map((id) => [id, { clip_analysis_status: "done", clip_analysis_json: [idea(1, id === "f149")] }])) };
	});
	const read = await readStoredLikedClips({ id: PIPELINE, source_kit: { selectedFiles } });
	assert.deepEqual(asked.map(({ url }) => url.searchParams.get("fileIds")?.split(",").length).sort(), [100, 100, 50], "the one that failed is asked twice");
	assert.deepEqual(read.clips.map((c) => c.providerFileId), ["f149"]);
	assert.equal(read.unread, "the server answered 500");
	assert.equal(read.files, 150);
});

test("a read the server did not answer is asked once more, a refused one is not", async () => {
	const { readStoredLikedClips, readStoredPipeline } = await import("../packages/actioneditor-editor/services/stored-run-inputs");
	const pipeline = { id: PIPELINE, source_kit: { selectedFiles: { a: { fileId: "a", provider: "HighLevel", name: "a" } } } };
	const down = (times: number, status = 500) => {
		let left = times;
		return serve(({ url }) => {
			if (left-- > 0) return new Response("{}", { status });
			return url.pathname === "/api/pipeline-configs" ? { configs: [pipeline] } : { items: { a: { clip_analysis_status: "done", clip_analysis_json: [idea(1, true)] } } };
		});
	};
	let asked = down(1);
	const read = await readStoredLikedClips(pipeline);
	assert.deepEqual([read.clips.length, read.unread, asked.length], [1, undefined, 2]);
	asked = down(1, 503);
	assert.equal((await readStoredPipeline(PIPELINE))?.id, PIPELINE);
	assert.equal(asked.length, 2);
	asked = down(9, 401);
	await assert.rejects(readStoredPipeline(PIPELINE), /settings could not be read \(the server answered 401\)/);
	assert.equal(asked.length, 1);
});

/* ── The two routes ────────────────────────────────────────────────── */

const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
	const route = path.startsWith("/api/pipeline-configs") ? await import("../app/api/pipeline-configs/route") : await import("../app/api/external-transcripts/route");
	return callRoute((route as unknown as Record<string, unknown>)[init.method ?? "GET"], path, { ...init, userId: ANA });
};

test("a table sent alone is written into the settings as they are stored, and no other setting moves", async () => {
	const settings = { bulkGenerate: stored(), agent: { enabled: true }, minClipLength: 20 };
	const tables = { pipeline_configs: [{ id: PIPELINE, user_id: ANA, name: "Mine", generation_settings: settings }] };
	restDatabase(tables);
	const added = createMergeImport({ id: "new", source: "csv", label: "names.csv", data: { rows: [row("c", { HEADLINE: "third" })] } });
	const answer = await call("/api/pipeline-configs", { method: "PATCH", body: { id: PIPELINE, mergeTable: { groupId: "g1", addImport: added } } });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	const now = tables.pipeline_configs[0].generation_settings as unknown as Record<string, unknown>;
	const bulk = now.bulkGenerate as BulkGenerateConfig;
	assert.deepEqual(groupOf(bulk, "g1")?.mergeImports?.map((i) => [i.label, i.selected]), [["Old", false], ["names.csv", true]]);
	assert.equal(bulk.selectedGroupId, "g2");
	assert.equal(now.minClipLength, 20);
	assert.deepEqual(now.agent, { enabled: true });

	const gone = await call("/api/pipeline-configs", { method: "PATCH", body: { id: PIPELINE, mergeTable: { groupId: "gone", addImport: added } } });
	assert.equal(gone.status, 409);
	const bad = await call("/api/pipeline-configs", { method: "PATCH", body: { id: PIPELINE, mergeTable: { groupId: "g1" } } });
	assert.equal(bad.status, 400);
	const other = await call("/api/pipeline-configs", { method: "PATCH", body: { id: "someone-elses", mergeTable: { groupId: "g1", addImport: added } } });
	assert.equal(other.status, 404);
});

test("clip ideas alone are read without the transcript or the frames", async () => {
	const transcripts = [
		{
			provider: "HighLevel",
			provider_file_id: "long",
			created_by: ANA,
			transcript_status: "done",
			transcript_json: { words: [{ word: "hello", start: 0, end: 1 }] },
			clip_analysis_status: "done",
			clip_analysis_json: [idea(5, true)],
			vision_frames: [{ t: 0 }],
			parts_json: null,
		},
	];
	const asked = restDatabase({ external_media_transcripts: transcripts });
	const { status, json } = await call("/api/external-transcripts?provider=HighLevel&fileIds=long&clips=1");
	assert.equal(status, 200, JSON.stringify(json));
	const item = (json.items as Record<string, Record<string, unknown>>).long;
	assert.deepEqual(item.clip_analysis_json, [idea(5, true)]);
	assert.equal("transcript_json" in item, false);
	const selects = asked.filter(({ url }) => url.pathname.endsWith("/external_media_transcripts")).map(({ url }) => url.searchParams.get("select") ?? "");
	assert.ok(selects.some((s) => s.includes("clip_analysis_json")));
	assert.ok(selects.every((s) => !/transcript_json|vision_frames|transcript_text/.test(s)), selects.join(" | "));

	// The previewer's light rows stay as light as they were.
	const light = await call("/api/external-transcripts?provider=HighLevel&fileIds=long&full=other");
	assert.equal("clip_analysis_json" in (light.json.items as Record<string, Record<string, unknown>>).long, false);
});
