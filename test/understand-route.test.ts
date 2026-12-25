/**
 * media_understand in the user's own tab: describe, ask, compare, objects
 * and OCR go to a desktop that can hold the small vision model when the
 * preference, an idle fleet or a plan without cloud processing says so; the
 * scene timeline stays on the Qwen3-VL box. Sentence windows follow the index
 * rule with CLIP (test/browser-vision-index.test.ts).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { DeviceCapabilities } from "../lib/mcp/device-capability-routing";
import { TAB_UNDERSTAND_MODES, routeUnderstandToBrowser, tabCanUnderstand } from "../lib/mcp/understand-route";
import {
	SEGMENT_CLIP_DIM,
	SEGMENT_CLIP_MODEL,
	SEGMENT_LEGACY_MODEL,
	SEGMENT_DIM,
	isClipSegmentModel,
	parseSegmentModel,
	segmentDim,
} from "../lib/source/vision/segments";
import { familiesForTool } from "../lib/browser-ai/model-sizes";
import { toolDemand } from "../lib/mcp/device-capability-routing";
import { getModelById } from "../lib/llm/backends/model-catalog";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const GB = 1024 ** 3;

const STRONG: DeviceCapabilities = {
	tier: "high",
	cpuCores: 12,
	memoryGb: 32,
	webgpu: true,
	isMobile: false,
	budgetBytes: 12 * GB,
	loadedBytes: 0,
	pressure: "ok",
} as DeviceCapabilities;
const PHONE: DeviceCapabilities = { ...STRONG, isMobile: true, cpuCores: 6 } as DeviceCapabilities;
const WORKER: DeviceCapabilities = { ...STRONG, headless: true } as DeviceCapabilities;
const FULL: DeviceCapabilities = { ...STRONG, budgetBytes: 2 * GB, loadedBytes: 1.9 * GB } as DeviceCapabilities;

test("every mode but the scene timeline is offered to the tab", () => {
	assert.deepEqual([...TAB_UNDERSTAND_MODES], ["describe", "ask", "compare", "objects", "ocr"]);
	const base = { devices: [STRONG], preference: "auto" as const, boxLive: false };
	for (const mode of TAB_UNDERSTAND_MODES) {
		assert.equal(routeUnderstandToBrowser({ ...base, mode }).browser, true, mode);
	}
	assert.equal(routeUnderstandToBrowser({ ...base, mode: "timeline" }).browser, false, "an unknown mode");
	assert.equal(routeUnderstandToBrowser({ ...base, mode: "describe", boxOnly: true }).browser, false, "a scene timeline or a pinned box");
});

test("routeUnderstandToBrowser: box-first never, browser-first when a desktop can, auto only when no box is live", () => {
	const base = { mode: "ask", devices: [WORKER, PHONE, STRONG] };
	assert.equal(routeUnderstandToBrowser({ ...base, preference: "box-first", boxLive: false }).browser, false);
	assert.equal(routeUnderstandToBrowser({ ...base, preference: "browser-first", boxLive: true }).browser, true);
	assert.equal(routeUnderstandToBrowser({ ...base, preference: "auto", boxLive: true }).browser, false);
	assert.equal(routeUnderstandToBrowser({ ...base, preference: "auto", boxLive: false }).browser, true);
	assert.equal(routeUnderstandToBrowser({ ...base, devices: [WORKER, PHONE, FULL], preference: "browser-first", boxLive: false }).browser, false, "no room for the model → box");
	assert.equal(routeUnderstandToBrowser({ ...base, preference: "box-first", boxLive: true, tabOnly: true }).browser, true, "a plan without cloud processing: its own desktop");
	assert.equal(routeUnderstandToBrowser({ ...base, devices: [PHONE], preference: "auto", boxLive: false, tabOnly: true }).browser, false);
});

test("a phone or a box's page never holds the picture model", () => {
	assert.equal(tabCanUnderstand(PHONE), false);
	assert.equal(tabCanUnderstand(WORKER), false);
	assert.equal(tabCanUnderstand(STRONG), true);
	assert.equal(toolDemand("media_understand"), "model");
	assert.deepEqual(familiesForTool("media_understand"), ["vlm"]);
	assert.deepEqual(familiesForTool("source_index_segments"), ["clip"]);
	assert.deepEqual(familiesForTool("source_search_vision"), ["clip"]);
});

test("the vision catalog entries carry a projector and stay out of the text pickers", () => {
	for (const id of ["qwen3-vl-2b"]) {
		const entry = getModelById(id);
		assert.ok(entry, id);
		assert.equal(entry.backend, "wllama");
		assert.match(entry.mmprojUrl ?? "", /mmproj.*\.gguf$/);
		assert.equal(entry.vision, true);
		assert.equal(entry.workerOnly, true);
	}
});

test("segment models: CLIP at 512-d is the only one made; the retired box model is only a name for old rows", () => {
	assert.equal(parseSegmentModel(undefined), SEGMENT_CLIP_MODEL);
	assert.equal(parseSegmentModel("clip_vit_b32"), SEGMENT_CLIP_MODEL);
	assert.equal(parseSegmentModel("anything else"), SEGMENT_CLIP_MODEL);
	assert.equal(parseSegmentModel("cosmos_embed1_224p"), SEGMENT_LEGACY_MODEL);
	assert.equal(SEGMENT_DIM, SEGMENT_CLIP_DIM);
	assert.equal(segmentDim(SEGMENT_CLIP_MODEL), SEGMENT_CLIP_DIM);
	assert.equal(isClipSegmentModel("clip_vit_b32"), true);
	assert.equal(isClipSegmentModel(null), false);
});

test("the wllama worker loads a projector and puts pictures in front of the last user message", () => {
	const worker = read("public/wllama/llm-worker.js");
	assert.match(worker, /const source = mmprojUrl \? \{ url: modelUrl, mmprojUrl \} : modelUrl;/);
	assert.match(worker, /images\.map\(\(buf\) => \(\{ type: "image", data: buf \}\)\)/);
	assert.match(worker, /supportInputModality\("image"\)/);
	const backend = read("lib/llm/backends/wllama-backend.ts");
	assert.match(backend, /mmprojUrl: modelEntry\.mmprojUrl/);
	assert.match(backend, /\.\.\.\(images\.length \? \{ images \} : \{\}\),\s*\},\s*images,/, "the buffers are transferred");
});

test("the tab answers both relay jobs in the box's shape, and the Director never calls them directly", () => {
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	for (const name of ["source_index_segments: sourceIndexSegments", "source_search_vision: sourceSearchVision", "media_understand: mediaUnderstand"]) {
		assert.ok(handlers.includes(name), name);
	}
	const runner = read("lib/ai-director/run-mcp-tool.ts");
	assert.match(runner, /"source_search_vision",\s*"media_understand",\s*\]\);/);
	const understand = read("packages/actioneditor-editor/services/browser-understand.ts");
	assert.match(understand, /where: "browser"/);
	assert.match(understand, /VISION_SYSTEM_BY_MODE\[mode\]/);
	assert.match(understand, /schema: VISION_SCHEMA_BY_MODE\[mode\]/, "the tab model decodes under a grammar: a small model narrated past the JSON ask");
	const vlm = read("lib/browser-ai/families/vlm.ts");
	assert.match(vlm, /VLM_DEFAULT_MODEL = "qwen3-vl-2b"/, "Apache-2.0; Qwen2.5-VL 3B is research-licensed and the 500M SmolVLM2 answered true to every constrained yes/no");
	const searchTool = read("lib/mcp/tools/source-vision.ts");
	assert.match(searchTool, /Array\.isArray\(\(outcome as \{ hits\?: unknown \}\)\.hits\)/, "a search the tab finished inside the handoff wait is returned, not reported as not started");
	assert.match(understand, /promptCloudForDevice\(UNDERSTAND_REFUSED_DETAIL\)/);
	assert.match(understand, /const refusal = await tabRefusal\(\);/, "the server's tab rule runs in the tab before any download: a guest's phone or a tight budget is refused up front, since the manager loads past the budget with a warning");
	assert.match(understand, /if \(tabCanUnderstand\(caps\)\) return null;/);
	assert.ok(understand.indexOf("const refusal = await tabRefusal();") < understand.indexOf("const frames = await framesFor(args, onProgress, signal);"), "refused before the video is fetched");
	assert.match(understand, /await registerDefaultFamilies\(\);/, "a box's headless page has no BrowserAiBoot: an unregistered family is leased without loading, and the ask failed with \"The picture model is not loaded.\"");
	assert.ok(understand.indexOf("await registerDefaultFamilies();") < understand.indexOf('acquire("vlm"'), "registered before the lease");
	const segments = read("packages/actioneditor-editor/services/browser-segments.ts");
	assert.match(segments, /model: SEGMENT_CLIP_MODEL/);
	assert.match(segments, /await registerDefaultFamilies\(\);/);
	assert.match(segments, /promptCloudForDevice\(CLIP_REFUSED_DETAIL\)/);
	const jobs = read("app/api/mcp/jobs/route.ts");
	assert.match(jobs, /job\?\.tool === "source_index_segments"/);
	const worker = read("app/api/worker/jobs/route.ts");
	// The hits go in with the finish: written a moment after "done", a caller that read the row in
	// between found the bare embedding and said "vision search did not start" (2026-12-25).
	for (const [name, route, write] of [
		["page", jobs, 'let write = supabase.from("mcp_jobs").update(update)'],
		["machine", worker, "const fields = withRowExtras(update, {"],
	] as const) {
		assert.equal(route.split("finishSegmentSearch({").length - 1, 1, `${name}: one place`);
		assert.ok(route.indexOf("finishSegmentSearch({") < route.indexOf(write), `${name}: before the write`);
	}
});

test("every vision mode has a schema that names the fields its prompt asks for, and no minor field", async () => {
	const { VISION_SCHEMA_BY_MODE, VISION_SYSTEM_BY_MODE, VISION_MODES } = await import("../lib/vision/understand");
	for (const mode of VISION_MODES) {
		const schema = VISION_SCHEMA_BY_MODE[mode] as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
		const asked = VISION_SYSTEM_BY_MODE[mode].match(/\{("[a-zA-Z]+":[^,}]+,?)+\}/)?.[0] ?? "";
		for (const key of Object.keys(schema.properties)) {
			assert.ok(asked.includes(`"${key}":`), `${mode} prompt asks for ${key}`);
		}
		assert.ok(!("minor" in schema.properties), `${mode} has no minor field`);
		assert.equal(schema.additionalProperties, false);
	}
	// Uncapped, every model tried repeated one item to the token limit on a market stall, and the cut-off answer was not JSON.
	const lists = (VISION_SCHEMA_BY_MODE.objects as { properties: Record<string, { maxItems?: number; items?: { maxLength?: number } }> }).properties;
	for (const [key, list] of Object.entries(lists)) {
		assert.equal(list.maxItems, 12, `objects.${key} is capped`);
		assert.equal(list.items?.maxLength, 60, `objects.${key} items are short`);
	}
});

test("a guest's Director has a local media_understand, and a Free account's index goes to its own tab", () => {
	const guest = read("lib/ai-director/guest-tools.ts");
	assert.match(guest, /name: "media_understand"/);
	assert.match(guest, /understandInTab\(/);
	const index = read("app/api/source-vision/index/route.ts");
	assert.match(index, /userTabCanRun\(userId, "source_index_vision"\)/);
	assert.match(index, /browserOnly: browserOnly && !ownMachine,/);
	const search = read("app/api/source-vision/search/route.ts");
	assert.match(search, /if \(!isClipSegmentModel\(index\.model\)\)/, "a CLIP index is searched on any plan");
	const enqueue = read("lib/source/vision/enqueue.ts");
	assert.match(enqueue, /opts\.browserOnly \? \{ __tabOnly: true \} : \{\};/);
	assert.match(enqueue, /opts\.trial && !opts\.browserOnly \? \{ __trial: true \}/, "no credit is spent on a tab index");
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/understand-route\.test\.ts/);
});

test("the tab's describe has the box's field limits, room for the longest answer, and a retry that is not a repeat", async () => {
	const tab = await import("../lib/vision/understand");
	const box = await import("../workers/ai-image-video/src/vision-job.mjs");
	const tabDescribe = tab.VISION_SCHEMA_BY_MODE.describe as { properties: Record<string, unknown> };
	assert.deepEqual(tabDescribe.properties, (box.DESCRIBE_SCHEMA as { properties: Record<string, unknown> }).properties);
	assert.equal(tab.VISION_DESCRIBE_MAX_TOKENS, box.DESCRIBE_MAX_TOKENS);
	assert.equal(tab.VISION_DESCRIBE_RETRY_TEMPERATURE, box.DESCRIBE_RETRY_TEMPERATURE);
	const timeline = read("packages/actioneditor-editor/services/browser-clip-timeline.ts");
	assert.match(timeline, /maxTokens: VISION_DESCRIBE_MAX_TOKENS,/);
	assert.match(timeline, /await ask\(\{ \.\.\.request, temperature: VISION_DESCRIBE_RETRY_TEMPERATURE \}\)/);
	const understand = read("packages/actioneditor-editor/services/browser-understand.ts");
	assert.match(understand, /temperature: a\.temperature \?\? VISION_TEMPERATURE,/);
	assert.match(understand, /mode === "describe" \? \{ maxTokens: Math\.max\(VISION_MAX_TOKENS, VISION_DESCRIBE_MAX_TOKENS\) \}/);
});
