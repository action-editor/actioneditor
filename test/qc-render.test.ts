/**
 * lib/render/qc.ts mirrors the box's QC (workers/ai-image-video/src/qc-job.mjs,
 * ffmpeg-media.mjs) so the tab's queue_qc_render answers the same way; this
 * test holds the two in lockstep.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	beatQuestion,
	beatSampleTimes,
	beatWindows,
	brandTextVerdict,
	LAYOUT_SCHEMA,
	LAYOUT_SYSTEM,
	layoutIssues,
	layoutTimes,
	parseLayout,
	qcSampleTimes,
} from "../lib/render/qc";
import { qcSampleTimes as boxSampleTimes } from "../workers/ai-image-video/src/ffmpeg-media.mjs";
import {
	beatQuestion as boxBeatQuestion,
	beatSampleTimes as boxBeatSampleTimes,
	beatWindows as boxBeatWindows,
	brandTextVerdict as boxBrandTextVerdict,
	layoutIssues as boxLayoutIssues,
	parseLayout as boxParseLayout,
} from "../workers/ai-image-video/src/qc-job.mjs";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

const beats = [
	{ id: "hook", label: "Hook", startSec: 0, endSec: 3, visualAny: ["the product"] },
	{ label: "Brand name on screen", startSec: 2.5, endSec: 8, onScreenAny: ["FOLDHOME"], avoid: ["competitor logos"] },
	{ id: "open", label: "CTA", startSec: 20 },
	{ id: "bad", label: "ends before it starts", startSec: 9, endSec: 4 },
	null,
];

test("sample times match the box for short, long and odd durations", () => {
	for (const dur of [0, 0.3, 1, 7.5, 24, 61.2, 600]) {
		assert.deepEqual(qcSampleTimes(dur), boxSampleTimes(dur), `duration ${dur}`);
		assert.deepEqual(qcSampleTimes(dur, { maxGrid: 4 }), boxSampleTimes(dur, { maxGrid: 4 }), `grid 4 at ${dur}`);
	}
});

test("beat windows, their stills and their questions match the box", () => {
	for (const dur of [10, 24, 2]) {
		const ours = beatWindows(beats, dur);
		const box = boxBeatWindows(beats, dur);
		assert.deepEqual(ours, box, `windows at ${dur}`);
		assert.deepEqual(beatSampleTimes(ours, dur), boxBeatSampleTimes(box, dur), `stills at ${dur}`);
		for (const [i, w] of ours.entries()) assert.equal(beatQuestion(w), boxBeatQuestion(box[i]), w.label);
	}
	assert.deepEqual(beatWindows("nope", 10), []);
	assert.deepEqual(beatWindows(beats, 24).map((b) => b.id), ["hook", "Brand name on screen", "open"]);
});

test("the brand-text verdict matches the box: found, misspelled, missing, skipped", () => {
	const cases: Array<[Array<{ text: string } | string>, string[] | undefined, string[]]> = [
		[[{ text: "FOLDHOME homes" }], ["FOLDHOME"], []],
		[[{ text: "F0LDHOME" }], ["FOLDHOME"], []],
		[["foldhme today"], [], ["Foldhome"]],
		[[{ text: "nothing here" }], ["FOLDHOME"], []],
		[[{ text: "nothing here" }], [], []],
		[[], ["ab"], []],
		[[{ text: "" }, "NO SIGNUPS!"], [], ["signups"]],
	];
	for (const [lines, wanted, brand] of cases) {
		assert.deepEqual(brandTextVerdict(lines, wanted, brand), boxBrandTextVerdict(lines, wanted, brand), JSON.stringify([wanted, brand]));
	}
	assert.equal(brandTextVerdict([{ text: "F0LDHOME" }], ["FOLDHOME"]).status, "misspelled");
	assert.equal(brandTextVerdict([{ text: "foldhome" }], ["FOLDHOME"]).status, "found");
});

test("the layout verdict and its issues match the box", () => {
	const texts = [
		'{"cutoff":true,"safeArea":false,"unreadable":false,"notes":"CTA clipped"}',
		'{"text":"","cutoff":true,"subjectCropped":true,"safeArea":false,"unreadable":false,"notes":"The speaker\'s face is partially cut off by the frame edge."}',
		'{"text":"Follow for more","cutoff":true,"subjectCropped":false,"safeArea":false,"unreadable":false,"notes":"CTA clipped"}',
		'{"cutoff":true,"safeArea":false,"unreadable":false,"notes":"The text \'Follow for more\' is clipped by the frame edge."}',
		'Sure:\n{"cutoff":false,"safeArea":true,"unreadable":true,"onScreen":false,"notes":"tiny"}',
		'{"cutoff":false,"safeArea":true,"unreadable":false,"minor":true,"notes":"an older answer with the dropped field"}',
		"not json at all",
		'{"onScreen":true,"notes":123}',
	];
	for (const text of texts) {
		const ours = parseLayout(text);
		const box = boxParseLayout(text);
		assert.deepEqual(ours, box, text);
		for (const q of ["", "Is the CTA shown?"]) {
			assert.deepEqual(layoutIssues(ours, 12.345, q), boxLayoutIssues(box, 12.345, q), `${text} / ${q}`);
			for (const ocr of [
				{ lines: [], width: 1080, height: 1920 },
				{ lines: [{ x: 0, y: 900, width: 400, height: 60, text: "Follow fo" }], width: 1080, height: 1920 },
				{ lines: [{ x: 300, y: 1800, width: 400, height: 60, text: "Follow for more" }], width: 1080, height: 1920 },
			]) {
				assert.deepEqual(layoutIssues(ours, 12.345, q, ocr), boxLayoutIssues(box, 12.345, q, ocr), `${text} / ${q} / ocr`);
			}
		}
	}
});

test("the layout prompt is the box's, the grammar names its fields, and the review stills are first, middle, last", () => {
	const box = read("workers/ai-image-video/src/qc-job.mjs");
	const m = box.match(/const LAYOUT_SYSTEM = `([\s\S]*?)`;/);
	assert.ok(m, "the box's prompt");
	assert.equal(LAYOUT_SYSTEM, m[1]);
	assert.deepEqual(LAYOUT_SCHEMA.required, ["text", "cutoff", "subjectCropped", "safeArea", "unreadable", "notes"]);
	assert.equal(Object.keys(LAYOUT_SCHEMA.properties)[0], "text", "the model names the words before it judges them");
	assert.doesNotMatch(LAYOUT_SYSTEM, /minor|child/i, "no minor rule in the layout review");
	assert.ok("onScreen" in LAYOUT_SCHEMA.properties);
	assert.deepEqual(layoutTimes([0, 1, 2, 3, 4], 10), [0, 2, 4]);
	assert.deepEqual(layoutTimes([], 10), [0, 5, 10]);
});

test("the tab handler is wired like the box's QC", () => {
	const qc = read("packages/actioneditor-editor/services/browser-qc.ts");
	assert.match(qc, /detectNudenetInTab\(bitmap, \{ level \}\)/);
	const nudenet = read("packages/actioneditor-editor/services/browser-nudenet/client.ts");
	assert.match(nudenet, /await registerDefaultFamilies\(\);\n\tconst lease = await acquire\("nudenet"/, "a headless box page registers the family before the lease");
	assert.match(qc, /withPictureModel\(\s*onProgress,\s*"layout QC"/);
	assert.match(qc, /system: LAYOUT_SYSTEM/);
	assert.match(qc, /readStillText\(/, "PP-OCR reads the beat's stills");
	assert.match(qc, /where: "browser"/);
	assert.match(qc, /visionReady: vision/);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /queue_qc_render: queueQcRender/);
	assert.match(handlers, /editor_compare_media: editorCompareMedia/);
	const worker = read("packages/actioneditor-editor/services/browser-vision-index/index.worker.ts");
	assert.match(worker, /only\?: "text" \| "faces"/);
	const client = read("packages/actioneditor-editor/services/browser-vision-index/client.ts");
	assert.match(client, /export async function readStillText\(/);
	assert.match(client, /export async function embedStillFaces\(/);
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/qc-render\.test\.ts/);
});
