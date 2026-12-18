/**
 * bge-small-en-v1.5 wired as the CLIP sentence windows are:
 * the card job's two halves agree (lib/text-embed/cards-job.ts and
 * workers/ai-image-video/src/embed-cards.mjs), a box runs it through the vision
 * dispatcher with a stub embedder, a meaning query reaches a box and comes
 * back as data whatever happens (lib/text-embed/query.ts), and the tab
 * family, the routing and the charging follow the sentence windows. No
 * model runs here; test/text-embed.test.ts holds the recipe itself.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isDeviceRefused } from "../lib/browser-ai/device-refused";
import { textEmbedFamily } from "../lib/browser-ai/families/text-embed";
import { labelFor } from "../lib/browser-ai/model-manager";
import { estimateFamilyBytes, familiesForTool, toolModelBytes } from "../lib/browser-ai/model-sizes";
import { MB, MODEL_FAMILIES } from "../lib/browser-ai/types";
import { FEATURE_LABELS, isSidecarTool, SIDECAR_FEATURES } from "../lib/fleet/features";
import { VISION_INDEX_TOOLS, VISION_PENDING_TOOLS } from "../lib/fleet/pending-scan";
import type { MachineView } from "../lib/fleet/types";
import { fleetFeatureForJob, isPlatformJob, trialCreditsForJob } from "../lib/job/requirements";
import { deviceCanHandle, toolDemand } from "../lib/mcp/device-capability-routing";
import { INDEX_TAB_TOOLS, tabCanIndex } from "../lib/mcp/index-route";
import { jobToolLabel } from "../lib/mcp/job-labels";
import { ALL_TOOLS, BROWSER_TOOL_NAMES } from "../lib/mcp/registry";
import { jobStaleAfterMs, QC_STALE_AFTER_MS } from "../lib/mcp/job-staleness";
import * as app from "../lib/text-embed/cards-job";
import {
	embedMeaningQueryDirect,
	embedMeaningQueryWith,
	MEANING_BREAKER_FAILURES,
	MEANING_BREAKER_HOLD_MS,
	MEANING_QUERY_CACHE_MAX_CHARS,
	MeaningBreaker,
	MeaningQueryCache,
	textEmbedTargets,
} from "../lib/text-embed/query";
import { MEANING_DIM, MEANING_NAME } from "../lib/text-embed/shared/multilingual";
import { TEXT_EMBED_DIM, TEXT_EMBED_NAME } from "../lib/text-embed/shared/recipe";
import { embedCardsInTab, embedMeaningQueryInTab } from "../packages/actioneditor-editor/services/browser-text-embed/cards";
import * as box from "../workers/ai-image-video/src/embed-cards.mjs";
import { runVisionTool, VISION_DISPATCH_TOOLS } from "../workers/ai-image-video/src/vision-dispatch.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const TOOL = "source_embed_cards";
const NOW = Date.parse("2026-11-16T12:00:00Z");

/** A stand-in for the model: a distinct, finite vector per text, in the embedder's reply shape. */
function stubEmbedder(calls: Array<{ texts: string[]; kind: unknown }> = []) {
	return async (texts: string[], opts: { kind?: unknown } = {}) => {
		calls.push({ texts: [...texts], kind: opts.kind });
		const vectors = new Float32Array(texts.length * TEXT_EMBED_DIM);
		texts.forEach((text, i) => {
			for (let d = 0; d < TEXT_EMBED_DIM; d++) vectors[i * TEXT_EMBED_DIM + d] = Math.sin(text.length + i * 7 + d * 0.01);
		});
		return { model: TEXT_EMBED_NAME, dim: TEXT_EMBED_DIM, vectors };
	};
}

/** The same for the tab's model: its own length (the box half still holds bge's 384). */
function tabVectors(texts: string[]): Float32Array {
	const vectors = new Float32Array(texts.length * MEANING_DIM);
	texts.forEach((text, i) => {
		for (let d = 0; d < MEANING_DIM; d++) vectors[i * MEANING_DIM + d] = Math.sin(text.length + i * 7 + d * 0.01);
	});
	return vectors;
}

const CARDS = [
	{ id: "card:1", text: "Two kinds of people buy a house." },
	{ id: "card:2", text: "The tiny home ships on a truck." },
];

// ─── The job's two halves ───────────────────────────────────────────────────

test("the app and the box name the job, its model and its limits alike", () => {
	assert.equal(app.EMBED_CARDS_TOOL, TOOL);
	assert.equal(box.EMBED_CARDS_TOOL, TOOL);
	// The app's vectors are the multilingual model's, made on a person's own
	// machine (owner, 2026-12-18). The box half still holds bge and is not
	// asked: each refuses the other's name, so the two never share a store.
	assert.equal(app.EMBED_CARDS_MODEL, MEANING_NAME);
	assert.equal(app.EMBED_CARDS_MODEL, "Snowflake/snowflake-arctic-embed-m-v2.0#q8-cls-r1");
	assert.equal(box.EMBED_CARDS_MODEL, TEXT_EMBED_NAME);
	assert.equal(box.parseEmbedCardsArgs({ texts: CARDS, model: app.EMBED_CARDS_MODEL }).ok, false);
	assert.equal(app.parseEmbedCardsArgs({ texts: CARDS, model: box.EMBED_CARDS_MODEL }).ok, false);
	assert.deepEqual(
		[box.EMBED_CARDS_MAX_TEXTS, box.EMBED_CARDS_MAX_CHARS, box.EMBED_CARDS_MAX_TEXT_CHARS, box.EMBED_CARDS_MAX_ID_CHARS, box.EMBED_CARDS_ENCODING],
		[app.EMBED_CARDS_MAX_TEXTS, app.EMBED_CARDS_MAX_CHARS, app.EMBED_CARDS_MAX_TEXT_CHARS, app.EMBED_CARDS_MAX_ID_CHARS, app.EMBED_CARDS_ENCODING],
	);
	assert.deepEqual([app.EMBED_CARDS_MAX_TEXTS, app.EMBED_CARDS_MAX_CHARS, app.EMBED_CARDS_MAX_TEXT_CHARS, app.EMBED_CARDS_MAX_ID_CHARS], [128, 131_072, 50_000, 200]);
	assert.equal(app.isEmbedCardsTool(TOOL), true);
	assert.equal(app.isEmbedCardsTool("source_index_segments"), false);
	assert.equal(app.MEANING_SEARCH_UNAVAILABLE, "meaning search not available right now");
});

test("both halves read a job's args the same way and refuse the same ones", () => {
	const long = "x".repeat(app.EMBED_CARDS_MAX_TEXT_CHARS + 1);
	const many = Array.from({ length: app.EMBED_CARDS_MAX_TEXTS + 1 }, (_, i) => ({ id: `c${i}`, text: "t" }));
	const heavy = Array.from({ length: 3 }, (_, i) => ({ id: `c${i}`, text: "y".repeat(app.EMBED_CARDS_MAX_TEXT_CHARS) }));
	const cases: unknown[] = [
		{ texts: CARDS },
		{ texts: CARDS, kind: "query" },
		{ texts: [{ id: "  card:1  ", text: "  spaced  " }] },
		{ texts: CARDS, kind: "document" },
		{ texts: [] },
		{},
		null,
		{ texts: many },
		{ texts: [{ id: "a", text: "one" }, { id: "a", text: "two" }] },
		{ texts: [{ id: "", text: "one" }] },
		{ texts: [{ id: "i".repeat(app.EMBED_CARDS_MAX_ID_CHARS + 1), text: "one" }] },
		{ texts: [{ id: "a", text: "   " }] },
		{ texts: [{ id: "a", text: 5 }] },
		{ texts: [{ id: "a", text: long }] },
		{ texts: heavy },
	];
	for (const args of cases) {
		assert.deepEqual(box.parseEmbedCardsArgs(args), app.parseEmbedCardsArgs(args), JSON.stringify(args)?.slice(0, 80));
	}
	assert.deepEqual(app.parseEmbedCardsArgs({ texts: [{ id: "  card:1  ", text: "  spaced  " }] }), {
		ok: true,
		texts: [{ id: "card:1", text: "  spaced  " }],
		kind: "passage",
	});
	for (const [args, why] of [
		[{ texts: CARDS, model: "clip_vit_b32" }, /makes Snowflake\/snowflake-arctic-embed-m-v2\.0#q8-cls-r1/],
		[{ texts: many }, /at most 128 texts/],
		[{ texts: heavy }, /at most 131072 characters/],
		[{ texts: [{ id: "a", text: long }] }, /longer than 50000/],
	] as const) {
		const out = app.parseEmbedCardsArgs(args);
		assert.equal(out.ok, false);
		assert.match(out.ok ? "" : out.error, why);
	}
});

test("a vector travels as the same base64 from a box and a tab, and comes back whole", () => {
	const values = Float32Array.from({ length: MEANING_DIM }, (_, i) => Math.cos(i) / 3);
	const packed = app.packVector(values);
	assert.equal(packed, box.packVector(values));
	assert.equal(packed, Buffer.from(values.buffer).toString("base64"), "float32, little-endian");
	assert.equal(packed.length, 4096);
	assert.deepEqual(app.unpackVector(packed), values);
	// Every length's padding.
	for (const n of [1, 2, 3, 5]) {
		const v = Float32Array.from({ length: n }, (_, i) => i - 0.5);
		assert.equal(app.packVector(v), box.packVector(v));
		assert.deepEqual(app.unpackVector(app.packVector(v), n), v);
	}
	assert.equal(app.unpackVector(packed, 383), null, "another size");
	assert.equal(app.unpackVector(`${packed.slice(0, -4)}!!!!`), null, "not base64");
	assert.equal(app.unpackVector(app.packVector(new Float32Array(MEANING_DIM).fill(Number.NaN))), null, "not finite");
	assert.equal(app.unpackVector(42), null);
});

// ─── On a box ───────────────────────────────────────────────────────────────

test("a box runs a card job through the vision dispatcher with any embedder and saves one vector per card", async () => {
	assert.ok(VISION_DISPATCH_TOOLS.includes(TOOL));
	const patches: Array<Record<string, unknown>> = [];
	const calls: Array<{ texts: string[]; kind: unknown }> = [];
	const deps = {
		patchJob: async (body: Record<string, unknown>) => {
			patches.push(body);
			return { ok: true, saved: true };
		},
		instanceId: "salad-vision-1",
		appBaseUrl: "https://app.example",
		controlToken: "t",
		embedTexts: stubEmbedder(calls),
	};
	const out = (await runVisionTool({ jobId: "j1", tool: TOOL, args: { texts: CARDS, kind: "passage", model: TEXT_EMBED_NAME } }, deps)) as {
		handled: boolean;
		result: app.EmbedCardsResult;
	};
	assert.equal(out.handled, true);
	assert.deepEqual(calls, [{ texts: CARDS.map((c) => c.text), kind: "passage" }]);
	assert.equal(patches.length, 1, "nothing is saved before the result");
	assert.deepEqual(patches[0], { jobId: "j1", status: "done", result: out.result });
	assert.equal(out.result.where, "box");
	assert.equal(app.readEmbedCardsResult(out.result), null, "a box's bge vectors are not read as the app's");
	const expected = tabVectors(CARDS.map((c) => c.text));
	// The tab answers in the same shape, under its own model's name and length.
	const tab = app.embedCardsResult(CARDS, expected, "browser");
	assert.deepEqual(Object.keys(tab).sort(), Object.keys(out.result).sort());
	assert.deepEqual([tab.model, tab.dim, tab.encoding, tab.where], [MEANING_NAME, MEANING_DIM, out.result.encoding, "browser"]);
	const back = app.readEmbedCardsResult(tab);
	assert.ok(back);
	assert.deepEqual([...back.vectors.keys()], ["card:1", "card:2"]);
	assert.deepEqual(back.vectors.get("card:2"), expected.slice(MEANING_DIM, 2 * MEANING_DIM));
});

test("a box refuses a job it must not run, and an embedder that answers wrongly fails the job", async () => {
	const deps = { patchJob: async () => ({ ok: true, saved: true }), instanceId: "salad-vision-1", embedTexts: stubEmbedder() };
	await assert.rejects(runVisionTool({ jobId: "j2", tool: TOOL, args: { texts: CARDS, model: "clip_vit_b32" } }, deps), /makes BAAI/);
	await assert.rejects(runVisionTool({ jobId: "j3", tool: TOOL, args: { texts: [] } }, deps), /texts is required/);
	const wrongModel = async (texts: string[]) => ({ model: "other", dim: TEXT_EMBED_DIM, vectors: new Float32Array(texts.length * TEXT_EMBED_DIM) });
	await assert.rejects(box.runEmbedCards({ texts: CARDS }, { embedTexts: wrongModel }), /answered other/);
	const short = async () => ({ model: TEXT_EMBED_NAME, dim: TEXT_EMBED_DIM, vectors: new Float32Array(TEXT_EMBED_DIM) });
	await assert.rejects(box.runEmbedCards({ texts: CARDS }, { embedTexts: short }), /2 texts gave 1 vectors/);
});

test("a box answers a meaning query as data, one query at a time, with the words as sent", async () => {
	const calls: Array<{ texts: string[]; kind: unknown }> = [];
	const ready = () => true;
	const ok = (await box.runTextEmbedQuery({ query: "  a red car " }, { ready, embedTexts: stubEmbedder(calls) })) as {
		ok: boolean;
		model: string;
		dim: number;
		embedding: number[];
	};
	assert.equal(ok.ok, true);
	assert.equal(ok.model, TEXT_EMBED_NAME);
	assert.equal(ok.embedding.length, TEXT_EMBED_DIM);
	assert.deepEqual(calls, [{ texts: ["  a red car "], kind: "query" }], "bge's query instruction, the tokenizer trims");
	assert.deepEqual(await box.runTextEmbedQuery({ query: "   " }, { ready, embedTexts: stubEmbedder() }), { ok: false, error: "query required" });
	assert.deepEqual(await box.runTextEmbedQuery({}, { ready }), { ok: false, error: "query required" });
	assert.deepEqual(await box.runTextEmbedQuery({ query: "car" }, { ready: () => false }), {
		ok: false,
		error: "bge-small-en-v1.5 is not on this box",
	});
	const broken = async () => {
		throw new Error("session lost");
	};
	assert.deepEqual(await box.runTextEmbedQuery({ query: "car" }, { ready, embedTexts: broken }), { ok: false, error: "session lost" });
	const empty = async () => ({ model: TEXT_EMBED_NAME, dim: TEXT_EMBED_DIM, vectors: new Float32Array(0) });
	assert.deepEqual(await box.runTextEmbedQuery({ query: "car" }, { ready, embedTexts: empty }), { ok: false, error: "the text model gave no vector" });
	// One at a time, on the job's session.
	let running = 0;
	let most = 0;
	const slow = async (texts: string[], opts: { kind?: unknown }) => {
		running += 1;
		most = Math.max(most, running);
		await new Promise((resolve) => setTimeout(resolve, 5));
		running -= 1;
		return stubEmbedder()(texts, opts);
	};
	const all = await Promise.all(["a", "b", "c"].map((query) => box.runTextEmbedQuery({ query }, { ready, embedTexts: slow })));
	assert.ok(all.every((r) => (r as { ok: boolean }).ok));
	assert.equal(most, 1);
	// The vision server's control route answers it, behind the control token like /control/embed-text.
	const server = read("workers/vision/src/server.mjs");
	assert.match(server, /if \(req\.method === "POST" && path === "\/control\/embed-query"\) \{[\s\S]*?runTextEmbedQuery\(\{ query: body\?\.query \}\)/);
	assert.ok(server.indexOf('"/control/embed-query"') > server.indexOf('"/control/embed-text"'));
});

// ─── Jobs and results on the app's side ─────────────────────────────────────

test("card texts become as few jobs as the limits allow, cut where the recipe stops, bad items named", () => {
	const items = [
		...Array.from({ length: 130 }, (_, i) => ({ id: `c${i}`, text: `card ${i}` })),
		{ id: "c3", text: "again" },
		{ id: "", text: "no id" },
		{ id: "blank", text: "  " },
		{ id: 7, text: "number id" },
		{ id: "huge", text: "z".repeat(app.EMBED_CARDS_MAX_TEXT_CHARS + 500) },
	];
	const files = [{ provider: "HighLevel", fileId: "f1" }];
	const { jobs, skipped } = app.embedCardsJobArgs(items, { files });
	assert.deepEqual(jobs.map((j) => j.texts.length), [128, 3]);
	assert.ok(jobs.every((j) => j.kind === "passage" && j.model === MEANING_NAME));
	assert.deepEqual(jobs[0].files, files, "the files ride along for charging");
	assert.equal(jobs[1].texts[2].id, "huge");
	assert.equal(jobs[1].texts[2].text.length, app.EMBED_CARDS_MAX_TEXT_CHARS);
	assert.deepEqual(
		skipped.map((s) => s.reason),
		["id listed twice", "no usable id", "no text", "no usable id"],
	);
	for (const job of jobs) assert.equal(app.parseEmbedCardsArgs(job).ok, true, "a runner takes every job made here");
	// By characters: three 50,000-character texts never share a job.
	const heavy = app.embedCardsJobArgs(Array.from({ length: 3 }, (_, i) => ({ id: `h${i}`, text: "y".repeat(app.EMBED_CARDS_MAX_TEXT_CHARS) })));
	assert.deepEqual(heavy.jobs.map((j) => j.texts.length), [2, 1]);
	assert.equal(app.embedCardsJobArgs([]).jobs.length, 0);
	assert.ok(!("files" in app.embedCardsJobArgs(CARDS).jobs[0]));
});

test("a writer reads a finished job back only when it is this model's shape", async () => {
	const result = app.embedCardsResult(CARDS, tabVectors(CARDS.map((c) => c.text)), "browser");
	const back = app.readEmbedCardsResult(result);
	assert.ok(back);
	assert.equal(app.readEmbedCardsResult(await box.runEmbedCards({ texts: CARDS }, { embedTexts: stubEmbedder() })), null, "a box's bge answer");
	assert.equal(back.model, MEANING_NAME);
	assert.equal(back.vectors.size, 2);
	assert.equal(app.readEmbedCardsResult({ ...result, model: "clip_vit_b32" }), null);
	assert.equal(app.readEmbedCardsResult({ ...result, dim: 512 }), null);
	assert.equal(app.readEmbedCardsResult({ ...result, encoding: "json" }), null);
	assert.equal(app.readEmbedCardsResult({ resultRef: "mcp_job_results", bytes: 1 }), null, "an offloaded stub until readJobResult");
	assert.equal(app.readEmbedCardsResult(null), null);
	const torn = { ...result, vectors: [...result.vectors, { id: "card:3", vector: "AAAA" }, { id: "", vector: result.vectors[0].vector }] };
	assert.deepEqual([...(app.readEmbedCardsResult(torn)?.vectors.keys() ?? [])], ["card:1", "card:2"], "what did not decode is left out");
});

test("a full job asks and answers far inside a 4.5 MB request body", () => {
	const ids = (i: number) => `${"i".repeat(app.EMBED_CARDS_MAX_ID_CHARS - 4)}${String(i).padStart(4, "0")}`;
	const perText = app.EMBED_CARDS_MAX_CHARS / app.EMBED_CARDS_MAX_TEXTS;
	// Ordinary text at the caps, and the worst case: every character one JSON
	// writes as a six-byte escape.
	for (const [char, most] of [
		["e", 170_000],
		["語", 440_000],
		["\u0001", 840_000],
	] as const) {
		const texts = Array.from({ length: app.EMBED_CARDS_MAX_TEXTS }, (_, i) => ({ id: ids(i), text: char.repeat(perText) }));
		assert.equal(app.parseEmbedCardsArgs({ texts }).ok, true);
		const argsBytes = Buffer.byteLength(JSON.stringify({ texts, kind: "passage", model: MEANING_NAME }));
		assert.ok(argsBytes < most, `args ${argsBytes} B`);
	}
	const texts = Array.from({ length: app.EMBED_CARDS_MAX_TEXTS }, (_, i) => ({ id: ids(i), text: "e" }));
	const vectors = new Float32Array(app.EMBED_CARDS_MAX_TEXTS * MEANING_DIM).fill(0.05);
	const resultBytes = Buffer.byteLength(JSON.stringify(app.embedCardsResult(texts, vectors, "box")));
	assert.ok(resultBytes < 600_000, `result ${resultBytes} B`);
	assert.ok(resultBytes * 8 < 4.5 * 1024 * 1024);
});

// ─── A meaning query on the server ──────────────────────────────────────────

type Machine = Pick<MachineView, "instanceId" | "imageTag" | "enabled" | "status" | "gpuMode" | "features" | "lastSeenAt"> & {
	controlUrl?: string | null;
	controlToken?: string | null;
};

const replica = (instanceId: string, over: Partial<Machine> = {}): Machine => ({
	instanceId,
	imageTag: "vision-sha-1234567",
	enabled: true,
	status: "ready",
	gpuMode: "llm",
	features: { vision_index: "pass", segments_clip: "pass", text_embed: "pass" },
	lastSeenAt: NOW,
	controlUrl: "https://vision.example/",
	controlToken: "tok",
	...over,
});

function answering(vector: number[] = Array.from({ length: MEANING_DIM }, (_, i) => (i - 100) / 1000)) {
	const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
	const fetch = (async (url: string, init: RequestInit) => {
		calls.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("Authorization") });
		return new Response(JSON.stringify({ ok: true, model: MEANING_NAME, dim: MEANING_DIM, embedding: vector }), { status: 200 });
	}) as unknown as typeof globalThis.fetch;
	return { fetch, calls, vector };
}

test("the boxes a meaning query may ask: live, ready, with the text model, one per control URL", () => {
	const tokenFor = (m: Machine) => m.controlToken ?? null;
	const machines = [
		replica("a"),
		replica("b"),
		replica("other", { controlUrl: "https://other.example" }),
		replica("old", { controlUrl: "https://old.example", features: { vision_index: "pass", segments_clip: "pass" } }),
		replica("failed", { controlUrl: "https://failed.example", features: { text_embed: "fail" } }),
		replica("gone", { controlUrl: "https://gone.example", lastSeenAt: NOW - 10 * 60_000 }),
		replica("cordoned", { controlUrl: "https://cordoned.example", enabled: false }),
		replica("warming", { controlUrl: "https://warming.example", status: "warming" }),
		replica("degraded", { controlUrl: "https://degraded.example", status: "degraded" }),
		replica("no-url", { controlUrl: null }),
		replica("no-token", { controlUrl: "https://no-token.example", controlToken: null }),
	];
	assert.deepEqual(textEmbedTargets(machines, NOW, tokenFor), [
		{ url: "https://vision.example", token: "tok" },
		{ url: "https://other.example", token: "tok" },
		{ url: "https://degraded.example", token: "tok" },
	]);
});

test("a meaning query asks a box once, with the model's name, and is kept by model and words", async () => {
	const box1 = answering();
	const cache = new MeaningQueryCache(2);
	const deps = { cache, breaker: new MeaningBreaker(), fetch: box1.fetch, loadTargets: async () => [{ url: "https://vision.example", token: "tok" }] };
	const first = await embedMeaningQueryWith("  a red   car\n", deps);
	assert.deepEqual(first, { ok: true, model: MEANING_NAME, vector: box1.vector, cached: false });
	assert.deepEqual(box1.calls, [{ url: "https://vision.example/control/embed-query", body: { query: "a red car", model: MEANING_NAME }, auth: "Bearer tok" }]);
	// The same words, spaced otherwise: one vector, from the cache.
	const again = await embedMeaningQueryWith("a red car", deps);
	assert.deepEqual(again, { ok: true, model: MEANING_NAME, vector: box1.vector, cached: true });
	assert.equal(box1.calls.length, 1);
	// Bounded: the least recently used goes first.
	await embedMeaningQueryWith("b", deps);
	await embedMeaningQueryWith("a red car", deps);
	await embedMeaningQueryWith("c", deps);
	assert.equal(cache.size, 2);
	assert.ok(cache.get(MeaningQueryCache.key(MEANING_NAME, "a red car")));
	assert.equal(cache.get(MeaningQueryCache.key(MEANING_NAME, "b")), null);
	assert.notEqual(MeaningQueryCache.key(MEANING_NAME, "car"), MeaningQueryCache.key("clip_vit_b32", "car"), "another model is another key");
	// A very long query is answered but not kept.
	const long = "word ".repeat(MEANING_QUERY_CACHE_MAX_CHARS);
	const before = box1.calls.length;
	assert.equal((await embedMeaningQueryWith(long, deps)).ok, true);
	assert.equal((await embedMeaningQueryWith(long, deps)).ok, true);
	assert.equal(box1.calls.length, before + 2);
	// A cached answer is a copy: changing it changes nothing kept.
	const kept = await embedMeaningQueryWith("a red car", deps);
	if (kept.ok) kept.vector[0] = 99;
	const fresh = await embedMeaningQueryWith("a red car", deps);
	assert.deepEqual(fresh.ok && fresh.vector, box1.vector);
});

test("no box, a broken box, a failed fleet read: meaning search is not available, as data, never thrown", async () => {
	const unavailable = (r: unknown) => {
		const v = r as { ok: boolean; unavailable?: boolean; message?: string; reason?: string };
		assert.equal(v.ok, false);
		assert.equal(v.unavailable, true);
		assert.equal(v.message, "meaning search not available right now");
		return v.reason ?? "";
	};
	const target = [{ url: "https://vision.example", token: "tok" }];
	assert.match(unavailable(await embedMeaningQueryWith("car", { loadTargets: async () => [] })), /no box with the text model is up/);
	assert.match(
		unavailable(
			await embedMeaningQueryWith("car", {
				loadTargets: async () => {
					throw new Error("db down");
				},
			}),
		),
		/fleet read failed \(db down\)/,
	);
	assert.match(unavailable(await embedMeaningQueryWith("   ", { loadTargets: async () => target })), /no words/);
	const status = (code: number, body: unknown) =>
		(async () => new Response(JSON.stringify(body), { status: code })) as unknown as typeof fetch;
	assert.match(unavailable(await embedMeaningQueryWith("car", { loadTargets: async () => target, fetch: status(404, {}) })), /older image/);
	assert.match(
		unavailable(await embedMeaningQueryWith("car", { loadTargets: async () => target, fetch: status(400, { ok: false, error: "bge-small-en-v1.5 is not on this box" }) })),
		/not on this box/,
	);
	assert.match(
		unavailable(await embedMeaningQueryWith("car", { loadTargets: async () => target, fetch: status(200, { model: "clip_vit_b32", embedding: [1, 2] }) })),
		/http 200/,
		"another model's vector is no answer",
	);
	const throwing = (() => {
		throw new Error("socket hang up");
	}) as unknown as typeof fetch;
	assert.match(unavailable(await embedMeaningQueryWith("car", { loadTargets: async () => target, fetch: throwing })), /did not answer \(socket hang up\)/);
	// Two boxes at most, the second when the first fails.
	let asked = 0;
	const firstFails = (async (url: string) => {
		asked += 1;
		if (url.startsWith("https://a.")) throw new Error("down");
		return new Response(JSON.stringify({ model: MEANING_NAME, embedding: new Array(MEANING_DIM).fill(0.1) }), { status: 200 });
	}) as unknown as typeof fetch;
	const three = ["a", "b", "c"].map((h) => ({ url: `https://${h}.example`, token: "t" }));
	assert.ok("vector" in (await embedMeaningQueryDirect("car", three, { fetch: firstFails })));
	assert.equal(asked, 2);
	// The server route's own entry point, with no fleet to read, is data too.
	const { embedMeaningQuery } = await import("../lib/text-embed/query");
	const broken = {
		from: () => {
			throw new Error("no database here");
		},
	};
	assert.match(unavailable(await embedMeaningQuery(broken as never, "car")), /no database here/);
});

test("after three unanswered asks the boxes are left alone for a while, then one ask tries again", async () => {
	let clock = NOW;
	const breaker = new MeaningBreaker();
	breaker.now = () => clock;
	let calls = 0;
	let up = false;
	const fetch = (async () => {
		calls += 1;
		if (!up) throw new Error("down");
		return new Response(JSON.stringify({ model: MEANING_NAME, embedding: new Array(MEANING_DIM).fill(0.2) }), { status: 200 });
	}) as unknown as typeof globalThis.fetch;
	let loads = 0;
	const deps = {
		breaker,
		fetch,
		loadTargets: async () => {
			loads += 1;
			return [{ url: "https://vision.example", token: "tok" }];
		},
	};
	for (let i = 0; i < MEANING_BREAKER_FAILURES; i++) {
		assert.equal((await embedMeaningQueryWith(`q${i}`, deps)).ok, false);
	}
	assert.equal(calls, MEANING_BREAKER_FAILURES);
	// Held: answered at once, nothing asked, the fleet not read.
	const held = await embedMeaningQueryWith("q-held", deps);
	assert.equal(held.ok, false);
	assert.match(held.ok ? "" : held.reason, /asked again in 30 s/);
	assert.equal(calls, MEANING_BREAKER_FAILURES);
	assert.equal(loads, MEANING_BREAKER_FAILURES);
	// The hold ends: one trial goes out; it fails, so the hold starts again.
	clock += MEANING_BREAKER_HOLD_MS;
	assert.equal((await embedMeaningQueryWith("q-trial", deps)).ok, false);
	assert.equal(calls, MEANING_BREAKER_FAILURES + 1);
	assert.equal((await embedMeaningQueryWith("q-held-again", deps)).ok, false);
	assert.equal(calls, MEANING_BREAKER_FAILURES + 1);
	// The box is back: the next trial answers and the breaker closes.
	up = true;
	clock += MEANING_BREAKER_HOLD_MS;
	assert.equal((await embedMeaningQueryWith("q-back", deps)).ok, true);
	assert.equal((await embedMeaningQueryWith("q-next", deps)).ok, true);
	assert.equal(calls, MEANING_BREAKER_FAILURES + 3);
	// No box to ask is not a box that stopped answering: it never trips the breaker.
	const quiet = new MeaningBreaker();
	for (let i = 0; i < 5; i++) await embedMeaningQueryWith(`none${i}`, { breaker: quiet, loadTargets: async () => [] });
	assert.equal(quiet.held(), null);
	// Failures spread wider than the window do not add up.
	const spread = new MeaningBreaker();
	let t = NOW;
	spread.now = () => t;
	for (let i = 0; i < 5; i++) {
		spread.unanswered();
		t += 31_000;
	}
	assert.equal(spread.held(), null);
});

// ─── In a tab ───────────────────────────────────────────────────────────────

test("text-embed is a tab family of its own: sized, registered, labelled, and leased by the card job", () => {
	assert.ok(MODEL_FAMILIES.includes("text-embed"));
	assert.deepEqual(familiesForTool(TOOL), ["text-embed"]);
	assert.deepEqual(estimateFamilyBytes("text-embed", null), { ramBytes: 600 * MB, vramBytes: 0, peakRamBytes: 1200 * MB });
	assert.equal(toolModelBytes(TOOL), 600 * MB);
	assert.equal(toolModelBytes(TOOL, { ready: ["text-embed"] }), 0, "a tab already holding it needs nothing more");
	assert.equal(textEmbedFamily.family, "text-embed");
	assert.equal(textEmbedFamily.singleVariant, true);
	assert.equal(textEmbedFamily.isLoaded?.(null), false);
	assert.equal(labelFor("text-embed", null), "meaning search");
	assert.match(read("lib/browser-ai/families/index.ts"), /const \{ textEmbedFamily \} = await import\("\.\/text-embed"\);\s*if \(!hasFamily\("text-embed"\)\) registerFamily\(textEmbedFamily\);/);
	const family = read("lib/browser-ai/families/text-embed.ts");
	assert.match(family, /loadTextEmbedModel\(\{ onProgress, signal \}\)/);
	assert.match(family, /__ecTextEmbedLoaded/);
	const cards = read("packages/actioneditor-editor/services/browser-text-embed/cards.ts");
	assert.match(cards, /acquire\("text-embed", \{ reason, priority, onProgress \}\)/);
	assert.match(cards, /await registerDefaultFamilies\(\);/);
	assert.match(cards, /embedCardsResult\(parsed\.texts, vectors, "browser"\)/);
	assert.doesNotMatch(cards, /promptCloudForDevice/, "background work opens no sign-up or upgrade prompt");
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /source_embed_cards: sourceEmbedCards,/);
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /const EDITOR_VISION_TOOLS = new Set\(\[[^\]]*"source_embed_cards",[^\]]*\]\);/);
	assert.match(client, /if \(job\.tool === "source_embed_cards" && job\.args\?\.__browserIndex !== true && !editorVisionHere\) return false;/);
});

test("a tab asks for the model within its budget, never on a phone or a box's headless page", () => {
	const desktop = { tier: "mid" as const, cpuCores: 4, webgpu: false, isMobile: false };
	assert.equal(toolDemand(TOOL), "model");
	assert.ok(INDEX_TAB_TOOLS.includes(TOOL));
	assert.equal(tabCanIndex(TOOL, desktop), true, "one small model: no WebGPU or eight cores needed");
	assert.equal(tabCanIndex(TOOL, { ...desktop, budgetBytes: 1024 * MB, loadedBytes: 300 * MB }), true);
	assert.equal(tabCanIndex(TOOL, { ...desktop, budgetBytes: 1024 * MB, loadedBytes: 500 * MB }), false, "no room for 600 MB");
	assert.equal(tabCanIndex(TOOL, { ...desktop, budgetBytes: 1024 * MB, loadedBytes: 1000 * MB, ready: ["text-embed"] }), true, "already held");
	assert.equal(tabCanIndex(TOOL, { ...desktop, pressure: "critical" }), false);
	assert.equal(tabCanIndex(TOOL, { ...desktop, isMobile: true }), false);
	assert.equal(tabCanIndex(TOOL, { headless: true, tier: "high", webgpu: true }), false);
	assert.equal(deviceCanHandle("model", { ...desktop, isMobile: true }, TOOL), false);
});

test("a tab whose model cannot load gives the same 'not available' data, and refuses a card job without a prompt", async () => {
	// Node has no Worker: the load fails as it would on a device that cannot hold the model.
	const query = await embedMeaningQueryInTab("a red car");
	assert.equal(query.ok, false);
	assert.equal(!query.ok && query.message, "meaning search not available right now");
	assert.deepEqual(await embedMeaningQueryInTab("  "), {
		ok: false,
		unavailable: true,
		message: "meaning search not available right now",
		reason: "no words to search",
	});
	await assert.rejects(embedCardsInTab({ texts: CARDS }, () => {}), (err: unknown) => isDeviceRefused(err));
	await assert.rejects(embedCardsInTab({ texts: [] }, () => {}), /texts is required/, "bad args fail before any load");
});

// ─── Routing and charging, as the sentence windows ───────────────────────────

test("the card job routes as the sentence windows do: vision lists, sidecar, its own feature", () => {
	for (const list of [VISION_PENDING_TOOLS, VISION_INDEX_TOOLS] as const) assert.ok((list as readonly string[]).includes(TOOL));
	assert.equal(isSidecarTool(TOOL), true);
	assert.ok((SIDECAR_FEATURES as readonly string[]).includes("text_embed"));
	assert.match(FEATURE_LABELS.text_embed ?? "", /bge-small-en-v1\.5/);
	assert.equal(jobStaleAfterMs(TOOL), QC_STALE_AFTER_MS);
	assert.equal(jobToolLabel(TOOL), "Embedding card texts");
	// The heartbeat keeps what a box reports as a feature, beside segments_clip.
	const heartbeat = read("lib/fleet/worker-heartbeat.ts");
	assert.match(heartbeat, /const textEmbed = p\.get\("textEmbed"\);\s*if \(textEmbed === "1" \|\| textEmbed === "0"\) wantCaps\.push\("text_embed"\);/);
	assert.match(heartbeat, /feature: "text_embed",[\s\S]*?detail: \{ source: "heartbeat", model: TEXT_EMBED_NAME \}/);
	// Every runner that reports it: the vision server and the controller (only where the file is).
	assert.match(read("workers/vision/src/server.mjs"), /textEmbed: textEmbedFilesReady\(\) \? "1" : "0",/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /if \(existsSync\(textEmbedPaths\(\)\.onnx\)\) \{\s*params\.set\("textEmbed", textEmbedFilesReady\(\) \? "1" : "0"\);/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /job\.tool === EMBED_CARDS_TOOL \|\|/);
	// The scheduler gives it only to a vision box with the files.
	assert.match(read("lib/fleet/scheduler.ts"), /if \(isEmbedCardsTool\(tool\)\) \{\s*return textEmbedBoxSees\(machine\) && isVisionFamily\(machine\);/);
	// No MCP tool of its own: tools/list is unchanged (test/mcp-tool-registry-parity.test.ts INTERNAL_ONLY).
	assert.ok(!ALL_TOOLS.some((t) => t.name === TOOL));
	assert.ok(!BROWSER_TOOL_NAMES.has(TOOL));
});

test("charging is the sentence windows': cloud work on the fleet, free in a tab, one trial credit per file", () => {
	const files = [{ provider: "HighLevel", fileId: "f1" }];
	for (const tool of [TOOL, "source_index_segments"]) {
		assert.equal(fleetFeatureForJob(tool, { files }), "cloud_compute", tool);
		// Only a face re-index of source_index_vision is ours since the campaign catalog went (2026-12-02).
		assert.equal(isPlatformJob(tool, { __platform: true, files }), false, `${tool}: a stamp alone is not ours`);
		assert.equal(isPlatformJob(tool, { __platform: true }), false, `${tool}: no files, not ours`);
		assert.equal(isPlatformJob(tool, { files }), false, `${tool}: not stamped`);
	}
	const mine = [{ provider: "Supabase", fileId: "f9" }];
	// A card job and a sentence pass over one file share its one credit.
	assert.deepEqual(trialCreditsForJob(TOOL, { __trial: true, files: mine }, "j1"), trialCreditsForJob("source_index_segments", { __trial: true, files: mine }, "j2"));
	assert.deepEqual(trialCreditsForJob(TOOL, { __trial: true, files: mine }, "j1"), [{ bucket: "vision_index", ref: "Supabase:f9" }]);
	assert.equal(trialCreditsForJob(TOOL, { files: mine }, "j1"), null, "background work spends nothing");
	assert.equal(trialCreditsForJob(TOOL, { __trial: true }, "j1"), null, "no files, no credit");
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/text-embed-wiring\.test\.ts/);
});
