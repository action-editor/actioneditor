/**
 * The card meaning job (`source_embed_cards`, lib/text-embed/cards-job.ts)
 * and where it runs: only in a tab of the person's own. Its args, its packed
 * vectors and its result shape; the search's query cache
 * (lib/text-embed/own-query.ts); the tab family that holds the model; and
 * the routing, which shows the job to no box and no editor box's Chrome,
 * with no charge. No model runs here; test/text-embed-multilingual.test.ts
 * holds the recipe and test/text-embed.test.ts the guards that no worker
 * carries a text model.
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
import { EDITOR_VISION_TOOLS, editorVisionCapable, visionAnswerers } from "../lib/fleet/editor-vision-fallback";
import { FEATURE_LABELS, isSidecarTool, SIDECAR_FEATURES } from "../lib/fleet/features";
import { VISION_INDEX_TOOLS, VISION_PENDING_TOOLS } from "../lib/fleet/pending-scan";
import { isPlatformJob, trialCreditsForJob } from "../lib/job/requirements";
import { deviceCanHandle, toolDemand } from "../lib/mcp/device-capability-routing";
import { INDEX_TAB_TOOLS, tabCanIndex } from "../lib/mcp/index-route";
import { jobToolLabel } from "../lib/mcp/job-labels";
import { ALL_TOOLS, BROWSER_TOOL_NAMES } from "../lib/mcp/registry";
import { jobStaleAfterMs, QC_STALE_AFTER_MS } from "../lib/mcp/job-staleness";
import * as app from "../lib/text-embed/cards-job";
import { MEANING_QUERY_CACHE_MAX, MEANING_QUERY_CACHE_MAX_CHARS, MeaningQueryCache } from "../lib/text-embed/own-query";
import { MEANING_DIM, MEANING_NAME } from "../lib/text-embed/shared/multilingual";
import { embedCardsInTab, embedMeaningQueryInTab } from "../packages/actioneditor-editor/services/browser-text-embed/cards";
import { runnerKindsFor } from "../lib/mcp/job-lanes";
import { isVisionDispatchTool, VISION_DISPATCH_TOOLS } from "../workers/ai-image-video/src/vision-dispatch.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const TOOL = "source_embed_cards";
/** A stand-in for the model: a distinct, finite vector per text, at the model's own length. */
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

// ─── The job ────────────────────────────────────────────────────────────────

test("the job, its model and its limits", () => {
	assert.equal(app.EMBED_CARDS_TOOL, TOOL);
	// The vectors are the multilingual model's, made on a person's own machine
	// (owner, 2026-12-18). The boxes' old model's name is refused.
	assert.equal(app.EMBED_CARDS_MODEL, MEANING_NAME);
	assert.equal(app.EMBED_CARDS_MODEL, "Snowflake/snowflake-arctic-embed-m-v2.0#q8-cls-r1");
	assert.equal(app.parseEmbedCardsArgs({ texts: CARDS, model: "BAAI/bge-small-en-v1.5#fp32-cls-r1" }).ok, false);
	assert.equal(app.EMBED_CARDS_ENCODING, "f32le-base64");
	assert.deepEqual([app.EMBED_CARDS_MAX_TEXTS, app.EMBED_CARDS_MAX_CHARS, app.EMBED_CARDS_MAX_TEXT_CHARS, app.EMBED_CARDS_MAX_ID_CHARS], [128, 131_072, 50_000, 200]);
	assert.equal(app.isEmbedCardsTool(TOOL), true);
	assert.equal(app.isEmbedCardsTool("source_index_segments"), false);
	assert.equal(app.MEANING_SEARCH_UNAVAILABLE, "meaning search not available right now");
});

test("a job's args are read one way, and a bad job is refused with the reason", () => {
	const long = "x".repeat(app.EMBED_CARDS_MAX_TEXT_CHARS + 1);
	const many = Array.from({ length: app.EMBED_CARDS_MAX_TEXTS + 1 }, (_, i) => ({ id: `c${i}`, text: "t" }));
	const heavy = Array.from({ length: 3 }, (_, i) => ({ id: `c${i}`, text: "y".repeat(app.EMBED_CARDS_MAX_TEXT_CHARS) }));
	assert.equal(app.parseEmbedCardsArgs({ texts: CARDS }).ok, true);
	assert.deepEqual(app.parseEmbedCardsArgs({ texts: CARDS, kind: "query" }), { ok: true, texts: CARDS, kind: "query" });
	const refused: unknown[] = [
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
	for (const args of refused) {
		assert.equal(app.parseEmbedCardsArgs(args).ok, false, JSON.stringify(args)?.slice(0, 80));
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

test("a vector travels as base64 and comes back whole", () => {
	const values = Float32Array.from({ length: MEANING_DIM }, (_, i) => Math.cos(i) / 3);
	const packed = app.packVector(values);
	assert.equal(packed, Buffer.from(values.buffer).toString("base64"), "float32, little-endian");
	assert.equal(packed.length, 4096);
	assert.deepEqual(app.unpackVector(packed), values);
	// Every length's padding.
	for (const n of [1, 2, 3, 5]) {
		const v = Float32Array.from({ length: n }, (_, i) => i - 0.5);
		assert.equal(app.packVector(v), Buffer.from(v.buffer).toString("base64"));
		assert.deepEqual(app.unpackVector(app.packVector(v), n), v);
	}
	assert.equal(app.unpackVector(packed, 383), null, "another size");
	assert.equal(app.unpackVector(`${packed.slice(0, -4)}!!!!`), null, "not base64");
	assert.equal(app.unpackVector(app.packVector(new Float32Array(MEANING_DIM).fill(Number.NaN))), null, "not finite");
	assert.equal(app.unpackVector(42), null);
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
	assert.deepEqual([result.model, result.dim, result.encoding, result.where], [MEANING_NAME, MEANING_DIM, "f32le-base64", "browser"]);
	assert.deepEqual([...back.vectors.keys()], ["card:1", "card:2"]);
	assert.deepEqual(back.vectors.get("card:2"), tabVectors(CARDS.map((c) => c.text)).slice(MEANING_DIM, 2 * MEANING_DIM));
	const old = { ok: true, model: "BAAI/bge-small-en-v1.5#fp32-cls-r1", dim: 384, encoding: "f32le-base64", vectors: [{ id: "card:1", vector: app.packVector(new Float32Array(384).fill(0.05)) }], where: "box" };
	assert.equal(app.readEmbedCardsResult(old), null, "the boxes' old model is not read");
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
	const resultBytes = Buffer.byteLength(JSON.stringify(app.embedCardsResult(texts, vectors, "browser")));
	assert.ok(resultBytes < 600_000, `result ${resultBytes} B`);
	assert.ok(resultBytes * 8 < 4.5 * 1024 * 1024);
});

// ─── A search's words ───────────────────────────────────────────────────────

test("a query's vector is kept by model and words, a bounded number of them, as a copy", () => {
	assert.equal(new MeaningQueryCache().max, MEANING_QUERY_CACHE_MAX);
	assert.equal(MEANING_QUERY_CACHE_MAX_CHARS, 2_000);
	const cache = new MeaningQueryCache(2);
	const key = (words: string) => MeaningQueryCache.key(MEANING_NAME, words);
	cache.set(key("a red car"), [1, 2, 3]);
	cache.set(key("b"), [4]);
	// Bounded: the least recently used goes first.
	assert.deepEqual(cache.get(key("a red car")), [1, 2, 3]);
	cache.set(key("c"), [5]);
	assert.equal(cache.size, 2);
	assert.ok(cache.get(key("a red car")));
	assert.equal(cache.get(key("b")), null);
	assert.notEqual(key("car"), MeaningQueryCache.key("clip_vit_b32", "car"), "another model is another key");
	// A kept answer is a copy: changing it changes nothing kept.
	const kept = cache.get(key("a red car"));
	if (kept) kept[0] = 99;
	assert.deepEqual(cache.get(key("a red car")), [1, 2, 3]);
	const none = new MeaningQueryCache(0);
	none.set(key("x"), [1]);
	assert.equal(none.size, 0);
	// The server asks no box: the only way to a query vector is the person's own tab.
	const cards = read("lib/mcp/source-cards.ts");
	assert.match(cards, /import\("@\/lib\/text-embed\/own-query"\)\)\.embedMeaningQueryOnOwnMachine\(user, w\)/);
	assert.ok(!cards.includes("text-embed/query"));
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
	// Offered to a tab only, and never claimed by a box's page.
	const editorList = client.slice(client.indexOf("const EDITOR_VISION_TOOLS = new Set(["), client.indexOf("/** The box a vision job is stamped for"));
	assert.ok(editorList.includes('"source_index_segments"') && !editorList.includes("source_embed_cards"));
	assert.match(client, /if \(job\.tool === "source_embed_cards" && job\.args\?\.__browserIndex !== true && !ownMachineCards\(job\)\) return false;/);
	assert.match(client, /if \(job\.tool === "source_embed_cards" && isSaladWorker\(\) && !ownMachineCards\(job\)\) return false;/);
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

// ─── Routing and charging ───────────────────────────────────────────────────

test("the card job is a tab's alone: no scan, no scheduler, no editor Chrome, no box feature", () => {
	// Its lane keeps the vision_index name (the lanes SQL names it there), and nothing else of a box's.
	assert.ok((VISION_INDEX_TOOLS as readonly string[]).includes(TOOL));
	assert.ok((VISION_PENDING_TOOLS as readonly string[]).includes(TOOL), "with its lane; the stamp and the scheduler keep it off every box");
	assert.equal(isSidecarTool(TOOL), true, "listed with its lane");
	assert.deepEqual(runnerKindsFor(TOOL, { __browserIndex: true, __tabOnly: true }), ["tab"]);
	assert.ok(!EDITOR_VISION_TOOLS.includes(TOOL));
	assert.equal(editorVisionCapable({ tool: TOOL, args: {} }), false);
	const withOldFeature = { instanceId: "v1", imageTag: "vision-sha-1234567", enabled: true, status: "ready" as const, gpuMode: "llm" as const, features: { vision_index: "pass", segments_clip: "pass", text_embed: "pass" } as never, lastSeenAt: 1_000 };
	assert.deepEqual(visionAnswerers({ tool: TOOL, args: {} }, [withOldFeature], 1_000), [], "a box that still reports the old model answers none");
	assert.ok(!(SIDECAR_FEATURES as readonly string[]).includes("text_embed"));
	assert.equal((FEATURE_LABELS as Record<string, string>).text_embed, undefined);
	assert.equal(jobStaleAfterMs(TOOL), QC_STALE_AFTER_MS);
	assert.equal(jobToolLabel(TOOL), "Embedding card texts");
	// The scheduler hands it to no machine, before any other rule is read.
	assert.match(read("lib/fleet/scheduler.ts"), /if \(!isVisionBoxTool\(tool\)\) return false;[^}]*?if \(isEmbedCardsTool\(tool\)\) return false;/);
	// A box's workers do not know the job.
	assert.ok(!VISION_DISPATCH_TOOLS.includes(TOOL));
	assert.equal(isVisionDispatchTool(TOOL), false);
	assert.ok(!read("workers/ai-image-video/src/controller.mjs").includes("textEmbed"));
	// No MCP tool of its own: tools/list is unchanged (test/mcp-tool-registry-parity.test.ts INTERNAL_ONLY).
	assert.ok(!ALL_TOOLS.some((t) => t.name === TOOL));
	assert.ok(!BROWSER_TOOL_NAMES.has(TOOL));
});

test("a card job costs no credit: only the person's own tab runs it", () => {
	const mine = [{ provider: "Supabase", fileId: "f9" }];
	assert.equal(isPlatformJob(TOOL, { __platform: true, files: mine }), false);
	assert.equal(trialCreditsForJob(TOOL, { __trial: true, files: mine }, "j1"), null);
	assert.equal(trialCreditsForJob(TOOL, { files: mine }, "j1"), null);
	// The sentence windows, which a box may run, still share the file's one credit.
	assert.deepEqual(trialCreditsForJob("source_index_segments", { __trial: true, files: mine }, "j2"), [{ bucket: "vision_index", ref: "Supabase:f9" }]);
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/text-embed-wiring\.test\.ts/);
});
