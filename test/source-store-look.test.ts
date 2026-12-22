/**
 * Look-alike windows as source-store records (lib/source/store): the first
 * dual write of the plan's Track D. No network: the store's fetch is a fake.
 */

import { ns } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	LOOK_DIM,
	LOOK_NAMESPACE,
	LOOK_SCHEMA,
	lookRecords,
	lookCentrality,
	lookVectorsAt,
	lookVectorsInRanges,
	lookWindowId,
	putLookWindows,
	readLookWindows,
	searchLookWindows,
	storeFileKey,
} from "../lib/source/store/look";
import { STORE_WRITE_ROWS, sourceStoreWriteOn, storeUpsert } from "../lib/source/store/turbopuffer";
import { recordStore } from "./helpers/look-store";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const vec = (n: number) => Array.from({ length: LOOK_DIM }, (_, i) => (i === n % LOOK_DIM ? 1 : 0));
const ON = { SOURCE_STORE_WRITE: "1", TURBOPUFFER_API_KEY: "k", TURBOPUFFER_REGION: "r1" };

function fakeStore(status = 200) {
	const calls: Array<{ url: string; method: string; auth: string; body: Record<string, unknown> }> = [];
	const fetch = async (url: string, init: RequestInit) => {
		calls.push({
			url,
			method: String(init.method),
			auth: String((init.headers as Record<string, string>).Authorization),
			body: JSON.parse(String(init.body ?? "{}")),
		});
		return new Response(status === 200 ? "{}" : "refused", { status });
	};
	return { calls, fetch };
}

test("the dual write is on only with the flag and a key", () => {
	assert.equal(sourceStoreWriteOn({}), false);
	assert.equal(sourceStoreWriteOn({ SOURCE_STORE_WRITE: "1" }), false);
	assert.equal(sourceStoreWriteOn({ TURBOPUFFER_API_KEY: "k" }), false);
	assert.equal(sourceStoreWriteOn({ SOURCE_STORE_WRITE: "0", TURBOPUFFER_API_KEY: "k" }), false);
	assert.equal(sourceStoreWriteOn({ SOURCE_STORE_WRITE: "true", TURBOPUFFER_API_KEY: "k" }), true);
	assert.equal(sourceStoreWriteOn(ON), true);
});

test("a window's record names its file by a hash and its start in whole milliseconds", async () => {
	const key = await storeFileKey("ghl", "abc/def.mp4");
	assert.match(key, /^[0-9a-f]{20}$/);
	assert.equal(key, await storeFileKey("ghl", "abc/def.mp4"));
	assert.notEqual(key, await storeFileKey("ghl", "abc/def2.mp4"));
	assert.notEqual(await storeFileKey("a", "bc"), await storeFileKey("ab", "c"), "provider and id do not run together");
	assert.equal(lookWindowId(key, 12.345), `${key}:w:12345`);
	assert.ok(lookWindowId(key, 3 * 3600).length <= 64, "an id is at most 64 bytes");
	const rows = await lookRecords("ghl", "abc/def.mp4", [
		{ t0: 0, t1: 3.2, embedding: vec(1) },
		{ t0: 3.2, t1: 6.4, embedding: [1, 2, 3] },
		{ t0: 6.4, t1: 9.6, embedding: vec(2).map((n, i) => (i === 5 ? Number.NaN : n)) },
		{ t0: 9.6, t1: 12.8 },
	]);
	assert.equal(rows.length, 1, "a window without a whole vector is left out");
	assert.deepEqual({ ...rows[0], look: null }, { id: `${key}:w:0`, file: key, model: "clip_vit_b32", t0_ms: 0, t1_ms: 3200, look: null });
	const sent = JSON.stringify(rows);
	assert.ok(!sent.includes("abc") && !sent.includes("ghl"), "no provider or file id is sent");
});

test("windows go to one namespace with the schema, each id once, in bounded writes", async () => {
	const store = fakeStore();
	const out = await putLookWindows(
		"ghl",
		"f1",
		[
			{ t0: 0, t1: 4, embedding: vec(1) },
			{ t0: 4, t1: 8, embedding: vec(2) },
			{ t0: 0, t1: 4, embedding: vec(3) },
		],
		{ env: ON, fetch: store.fetch },
	);
	assert.deepEqual(out, { rows: 2, requests: 1 });
	// The account's own namespace (helpers/store-account.ts), never the shared name.
	assert.equal(store.calls[0].url, `https://r1.turbopuffer.com/v2/namespaces/${ns(LOOK_NAMESPACE)}`);
	assert.equal(store.calls[0].auth, "Bearer k");
	assert.equal(store.calls[0].body.distance_metric, "cosine_distance");
	assert.deepEqual(store.calls[0].body.schema, LOOK_SCHEMA);
	assert.equal(LOOK_SCHEMA.look.type, "[512]f16");
	const sent = store.calls[0].body.upsert_rows as Array<{ id: string; look: number[] }>;
	assert.equal(sent.length, 2);
	assert.equal(sent.find((r) => r.id.endsWith(":w:0"))?.look[3], 1, "the window made last replaces the one before");

	const many = fakeStore();
	const rows = Array.from({ length: STORE_WRITE_ROWS + 5 }, (_, i) => ({ id: `x:${i}` }));
	assert.deepEqual(await storeUpsert("ns", rows, {}, { env: ON, fetch: many.fetch }), { rows: STORE_WRITE_ROWS + 5, requests: 2 });
	assert.deepEqual(await putLookWindows("ghl", "f1", [], { env: ON, fetch: many.fetch }), { rows: 0, requests: 0 });
});

test("a search names only the caller's files, keeps to the time asked and gives each hit its file back", async () => {
	const a = { provider: "ghl", fileId: "a" };
	const b = { provider: "ghl", fileId: "b" };
	const hidden = { provider: "ghl", fileId: "not-mine" };
	const records = [
		...(await lookRecords(a.provider, a.fileId, [0, 4, 8, 12].map((t) => ({ t0: t, t1: t + 4, embedding: vec(t) })))),
		...(await lookRecords(b.provider, b.fileId, [{ t0: 0, t1: 4, embedding: vec(8) }])),
		...(await lookRecords(hidden.provider, hidden.fileId, [{ t0: 0, t1: 4, embedding: vec(8) }])),
	];
	const store = recordStore(records);
	const opts = { env: ON, fetch: store.fetch };
	const hits = await searchLookWindows({ files: [a, b], embedding: vec(8), limit: 3 }, opts);
	assert.deepEqual(hits.slice(0, 2).map((h) => `${h.fileId}@${h.t0}`).sort(), ["a@8", "b@0"]);
	assert.equal(hits[0].score, 1);
	assert.ok(hits.every((h) => h.fileId !== "not-mine"), "a file not named is never returned");
	assert.deepEqual((store.asked[0].filters as unknown[])[0], "file", "one filter when no time is asked");
	const timed = await searchLookWindows({ files: [a], embedding: vec(8), fromSec: 9, toSec: 20, limit: 5 }, opts);
	assert.deepEqual(timed.map((h) => h.t0).sort((x, y) => x - y), [8, 12], "a window overlapping the stretch");
	assert.deepEqual(await searchLookWindows({ files: [], embedding: vec(1), limit: 5 }, opts), []);
	await assert.rejects(searchLookWindows({ files: [a], embedding: [1, 2], limit: 5 }, opts), /cannot search/);
	// More files than one filter names run as more queries in one request.
	const many = Array.from({ length: 401 }, (_, i) => ({ provider: "p", fileId: `f${i}` }));
	const before = store.asked.length;
	await searchLookWindows({ files: many, embedding: vec(1), limit: 5 }, opts);
	assert.equal(store.asked.length - before, 2);
	const sent = JSON.stringify(store.asked);
	assert.ok(!sent.includes("not-mine") && !sent.includes('"f400"'), "files are named by hash only");
});

test("windows are read back in time order, by start, by stretch, and as how typical each is", async () => {
	const f = { provider: "ghl", fileId: "a" };
	const unit = (v: number[]) => {
		const n = Math.hypot(...v);
		return v.map((x) => x / n);
	};
	// Ten windows near one direction, one far from it.
	const windows = Array.from({ length: 11 }, (_, i) => ({
		t0: i * 4,
		t1: i * 4 + 4,
		embedding: unit(vec(0).map((x, k) => x + (k === 1 ? (i === 10 ? 5 : 0.01 * i) : 0))),
	}));
	const store = recordStore(await lookRecords(f.provider, f.fileId, windows));
	const opts = { env: ON, fetch: store.fetch };
	const all = await readLookWindows({ ...f }, opts);
	assert.deepEqual(all.map((w) => w.t0), windows.map((w) => w.t0));
	assert.equal(all[0].embedding, undefined, "no vectors unless asked");
	assert.equal((await readLookWindows({ ...f, vectors: true, max: 3 }, opts)).filter((w) => w.embedding?.length === LOOK_DIM).length, 3);
	const at = await lookVectorsAt(f, [8, 40, 999], opts);
	assert.deepEqual(at.map((w) => w.t0).sort((x, y) => x - y), [8, 40]);
	const ranges = await lookVectorsInRanges(f, [{ t0: 4, t1: 12 }, { t0: 100, t1: 120 }], 24, opts);
	assert.deepEqual(ranges.map((r) => r.length), [2, 0], "a window that only touches the edge is not in the stretch");
	const typical = await lookCentrality(f, opts);
	assert.equal(typical.length, 11);
	assert.deepEqual(typical.map((t) => t.t0), windows.map((w) => w.t0));
	assert.ok(typical[10].likeness < Math.min(...typical.slice(0, 10).map((t) => t.likeness)), "the odd window is the least typical");
	const centre = new Array<number>(LOOK_DIM).fill(0);
	for (const w of windows) w.embedding.forEach((x, i) => (centre[i] += x));
	const exact = windows[3].embedding.reduce((d, x, i) => d + x * centre[i], 0) / Math.hypot(...centre);
	assert.ok(Math.abs(typical[3].likeness - exact) < 1e-9, "a short file is measured against the mean of every window");
	assert.deepEqual(await lookCentrality({ provider: "ghl", fileId: "none" }, opts), []);
});

test("a store that refuses a write fails the save, and a namespace not made yet reads as empty", async () => {
	const down = fakeStore(500);
	await assert.rejects(putLookWindows("ghl", "f1", [{ t0: 0, t1: 4, embedding: vec(1) }], { env: ON, fetch: down.fetch }), /turbopuffer POST .* 500/);
	await assert.rejects(putLookWindows("ghl", "f1", [{ t0: 0, t1: 4, embedding: vec(1) }], { env: {}, fetch: down.fetch }), /TURBOPUFFER_API_KEY is not set/);
	const none = async () => new Response("namespace not found", { status: 404 });
	assert.deepEqual(await readLookWindows({ provider: "ghl", fileId: "f1" }, { env: ON, fetch: none }), []);
	assert.deepEqual(await searchLookWindows({ files: [{ provider: "ghl", fileId: "f1" }], embedding: vec(1), limit: 5 }, { env: ON, fetch: none }), []);
});

test("the store is where a window's vector lives: written before its row, searched and read from there", () => {
	const src = read("lib/source/vision/segments.ts");
	assert.equal(src.match(/await \(opts\.putWindows \?\? putLookWindows\)\(/g)?.length, 2, "the whole-file save and the incremental one");
	assert.doesNotMatch(src, /embedding_clip|match_source_segments/, "no vector is written to or searched in Postgres");
	const whole = src.indexOf("await (opts.putWindows ?? putLookWindows)(provider, fileId, unit);");
	assert.ok(whole > 0 && whole < src.indexOf(".delete()", whole), "the store first");
	const some = src.indexOf("await (opts.putWindows ?? putLookWindows)(\n");
	assert.ok(some > 0 && some < src.indexOf(".delete()", some), "the store first on an incremental save too");
	assert.match(src, /return \(opts\.searchWindows \?\? searchLookWindows\)\(\{\s*files: opts\.fileIds\.map/);
	assert.match(read("lib/source/vision/centrality.ts"), /await lookCentrality\(ref\)/);
	assert.match(read("lib/media/search/similar.ts"), /ctx\.windowVectors \?\? lookVectorsAt/);
	assert.match(read("lib/clip/links/store.ts"), /await lookVectorsInRanges\(file, /);
	for (const f of ["lib/source/vision/centrality.ts", "lib/media/search/similar.ts", "lib/clip/links/store.ts"]) {
		assert.doesNotMatch(read(f), /embedding_clip|source_segment_centrality/, f);
	}
	assert.doesNotMatch(read("lib/source/store/look.ts") + read("lib/source/store/turbopuffer.ts"), /from "node:/, "segments.ts is bundled for the browser too");
	assert.match(read("package.json"), /tsx --test test\/source-store-look\.test\.ts/, "the unit chain runs this file");
});
