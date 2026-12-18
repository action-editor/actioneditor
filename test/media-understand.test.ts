import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { classifyMediaLink, mediaLinkRejection } from "../lib/mcp/classify-media-link";
import { isChildRelatedPrompt } from "../lib/image/gen";
import {
	VISION_NON_JSON_ERROR,
	VISION_SYSTEM_BY_MODE,
	parseVisionMode,
	parseVisionStructured,
	visionUserPrompt,
} from "../lib/vision/understand";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("parseVisionMode defaults to describe", () => {
	assert.equal(parseVisionMode(undefined), "describe");
	assert.equal(parseVisionMode("ASK"), "ask");
	assert.equal(parseVisionMode("objects"), "objects");
});

test("parseVisionStructured reads describe JSON from model text", () => {
	const v = parseVisionStructured(
		"describe",
		'Here\n{"caption":"a desk","setting":"office","action":"typing","mood":"calm","camera":"wide"}',
	);
	assert.equal(v.ok, true);
	if (!v.ok) return;
	assert.equal("caption" in v.structured && v.structured.caption, "a desk");
	assert.equal("minor" in v.structured, false, "no minor field since the rule was dropped");
});

test("parseVisionStructured recovers objects and ocr", () => {
	const objects = parseVisionStructured(
		"objects",
		'{"people":["a chef"],"products":["bottle"],"logos":[],"furniture":["table"],"other":[]}',
	);
	assert.equal(objects.ok, true);
	if (objects.ok && "people" in objects.structured) {
		assert.deepEqual(objects.structured.people, ["a chef"]);
		assert.deepEqual(objects.structured.products, ["bottle"]);
	}
	const ocr = parseVisionStructured("ocr", '{"text":"SALE"}');
	assert.equal(ocr.ok, true);
	if (ocr.ok && "text" in ocr.structured) {
		assert.equal(ocr.structured.text, "SALE");
	}
});

test("a minor flag in the answer no longer redacts anything", () => {
	const v = parseVisionStructured(
		"describe",
		`{"caption":"x","setting":"y","action":"z","mood":"m","camera":"c","minor":true}`,
	);
	assert.equal(v.ok, true);
	if (!v.ok || !("caption" in v.structured)) return;
	assert.equal(v.structured.caption, "x");
	assert.equal("minor" in v.structured, false);
	for (const mode of Object.keys(VISION_SYSTEM_BY_MODE)) {
		assert.doesNotMatch(VISION_SYSTEM_BY_MODE[mode as keyof typeof VISION_SYSTEM_BY_MODE], /minor|child/i, `${mode} prompt carries no minor rule`);
	}
});

test("non-JSON fails open", () => {
	const v = parseVisionStructured("ocr", "sorry I cannot");
	assert.equal(v.ok, false);
	if (v.ok) return;
	assert.equal(v.error, VISION_NON_JSON_ERROR);
});

test("worker copies the same system prompts", () => {
	const src = read("workers/ai-image-video/src/vision-job.mjs");
	const studio = read("workers/gpu-panel/run-vision.mjs");
	const lib = read("lib/vision/understand.ts");
	for (const needle of [
		'{"caption":string,"setting":string,"action":string,"mood":string,"camera":string,"people":string[],"logos":string[],"products":string[],"onScreenText":string}',
		"- onScreenText: visible text (titles, captions, signs, UI) exactly, in reading order.",
		'{"people":string[],"products":string[],"logos":string[],"furniture":string[],"other":string[]}',
		'{"text":string}',
		'{"answer":string,"evidence":string}',
		'{"samePerson":boolean,"sameProduct":boolean,"differences":string[]}',
		"containing only the fields the question asks for",
	]) {
		assert.ok(src.includes(needle), `vision-job missing ${needle}`);
		assert.ok(studio.includes(needle), `run-vision missing ${needle}`);
		assert.ok(lib.includes(needle), `lib/vision/understand missing ${needle}`);
	}
	for (const [name, text] of [["vision-job", src], ["run-vision", studio]] as const) {
		assert.doesNotMatch(text, /unambiguously a young child|redactMinor|"minor":boolean/, `${name} carries no minor rule`);
	}
	assert.equal(
		Object.keys(VISION_SYSTEM_BY_MODE).join(","),
		"describe,objects,ocr,ask,compare",
	);
	assert.match(src, /prefetch qwen3vl-8b first/);
});

test("ask user prompt includes the question", () => {
	const p = visionUserPrompt({
		mode: "ask",
		question: "is the CTA cut off?",
		labels: ["Picture 1 (t=0.00s)"],
	});
	assert.match(p, /CTA cut off/);
	assert.match(p, /Picture 1/);
});

test("YouTube is refused with upload-link guidance", () => {
	const c = classifyMediaLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	assert.equal(c.ingestible, false);
	assert.match(mediaLinkRejection(c), /account_upload_link|upload/i);
	const tool = read("lib/mcp/tools/media-understand.ts");
	assert.match(tool, /classifyMediaLink/);
	assert.match(tool, /isChildRelatedPrompt/);
});

test("child-related questions use the still-gen regex", () => {
	assert.equal(isChildRelatedPrompt("what is the child holding?"), true);
	assert.equal(isChildRelatedPrompt("is the CTA cut off?"), false);
});
