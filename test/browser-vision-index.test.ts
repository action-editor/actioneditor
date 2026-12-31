/**
 * Phase 3 of the browser AI plan: a strong desktop tab runs the vision index
 * (YOLOS, DINOv2, YuNet + AuraFace, PP-OCR) and persists the same rows a box
 * would. Two things have to hold for that to be safe. The TypeScript decoders
 * the tab uses must agree, number for number, with the `.mjs` decoders the box
 * runs — otherwise a file indexed in a tab searches differently from one
 * indexed on a box. And the route must offer the job to a tab only when the
 * tab can carry it: a desktop with the cores or the GPU, headroom in its
 * budget, and no memory pressure, never a phone, and never while a box is up
 * unless the user asked for browser-first.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	FACE_SIDE,
	DINO_DIM,
	DINO_SIDE,
	MAX_STILLS,
	STRIDE_SEC,
	YOLOS_ID2LABEL,
	decodeYunet,
	faceLetterbox,
	largestPerson,
	pickYolosOutputs,
	squareFaceCrop,
	stillStride,
	stillTimes,
	yolosObjectsFromLogits,
} from "../lib/source/vision/shared/decode";
import {
	buildTextSpans,
	cutTextSpans,
	type TextFrame,
	ctcDecode,
	detSize,
	pickRead,
	recWidths,
	textBoxesFromProbMap,
	textSimilarity,
} from "../lib/source/vision/shared/ocr-decode";
import {
	CHUNK_STILLS,
	VISION_INDEX_FAMILIES,
	VISION_INDEX_FILES,
	visionIndexDownloadBytes,
	visionModelsFor,
} from "../lib/source/vision/shared/models";
import { clampBox, imagenetNchw, letterboxRgb, ocrBgrNchw, sampleRgb, shiftedNchw } from "../lib/source/vision/shared/pixels";
import { tabsTurnIsOver } from "../lib/fleet/quiet";
import { parseIndexPreference, routeIndexToBrowser, tabCanIndex } from "../lib/mcp/index-route";
import {
	type DeviceCapabilities,
	INDEX_MIN_CORES,
	INDEX_MIN_FREE_BYTES,
	capabilityRouteReason,
	deviceCanHandle,
	mobileCannotRun,
	toolDemand,
} from "../lib/mcp/device-capability-routing";
import { isBreakerClass } from "../lib/mcp/device-circuit-breaker";
import { familiesForTool, toolModelBytes } from "../lib/browser-ai/model-sizes";
import { toolWorkClass } from "../lib/browser-ai/work-gate";
import { jobHoldingFile } from "../lib/source/vision/persist";
import { indexStrideSec } from "../lib/source/vision/density";
import { fileIndexResume, planIndexStills, savedWindowStarts } from "../lib/source/vision/shared/index-resume";
import { indexStrideSec as boxIndexStride } from "../workers/ai-image-video/src/vision-density.mjs";
import {
	decodeYunet as boxDecodeYunet,
	squareFaceCrop as boxSquareFaceCrop,
	yolosObjectsFromLogits as boxYolosObjectsFromLogits,
} from "../workers/ai-image-video/src/vision-index.mjs";
import {
	buildTextSpans as boxBuildTextSpans,
	ctcDecode as boxCtcDecode,
	pickRead as boxPickRead,
	textBoxesFromProbMap as boxTextBoxesFromProbMap,
	textSimilarity as boxTextSimilarity,
} from "../workers/ai-image-video/src/text-ocr.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

// A fixed-seed generator so the parity tensors are the same on every run.
function rng(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

// ── Decoder parity with the box ─────────────────────────────────────────

test("YOLOS decoding in the tab matches the box on the same logits", () => {
	const rand = rng(7);
	const numQ = 100;
	const numClasses = 92;
	const logits = new Float32Array(numQ * numClasses);
	const boxes = new Float32Array(numQ * 4);
	for (let i = 0; i < numQ; i++) {
		for (let c = 0; c < numClasses; c++) logits[i * numClasses + c] = rand() * 2 - 1;
		// Every tenth query is a confident real class; the rest lean "no object".
		if (i % 10 === 0) logits[i * numClasses + (i % 80) + 1] = 9;
		else logits[i * numClasses + numClasses - 1] = 9;
		boxes[i * 4] = 0.2 + rand() * 0.6;
		boxes[i * 4 + 1] = 0.2 + rand() * 0.6;
		boxes[i * 4 + 2] = 0.1 + rand() * 0.3;
		boxes[i * 4 + 3] = 0.1 + rand() * 0.3;
	}
	const tensor = { data: logits, dims: [1, numQ, numClasses] };
	const ours = yolosObjectsFromLogits(tensor, { data: boxes, dims: [1, numQ, 4] }, 1280, 720);
	const theirs = boxYolosObjectsFromLogits(tensor, { data: boxes, dims: [1, numQ, 4] }, 1280, 720);
	assert.ok(ours.length > 0, "the confident queries are kept");
	assert.deepEqual(ours, theirs);
	// No-object (the last class) never becomes a label.
	assert.ok(ours.every((o) => YOLOS_ID2LABEL.includes(o.label) && o.label !== "N/A"));
});

test("pickYolosOutputs finds logits and boxes by shape, whatever ORT names them", () => {
	const logits = { data: new Float32Array(2 * 92), dims: [1, 2, 92] };
	const boxes = { data: new Float32Array(2 * 4), dims: [1, 2, 4] };
	assert.deepEqual(pickYolosOutputs({ foo: boxes, bar: logits }), { logits, boxes });
	assert.equal(pickYolosOutputs({ onlyBoxes: boxes }), null);
	const person = largestPerson([
		{ label: "person", score: 0.95, box: { x: 0, y: 0, width: 10, height: 10 } },
		{ label: "person", score: 0.91, box: { x: 0, y: 0, width: 100, height: 100 } },
		{ label: "dog", score: 0.99, box: { x: 0, y: 0, width: 500, height: 500 } },
	]);
	assert.deepEqual(person, { x: 0, y: 0, width: 100, height: 100 });
});

test("YuNet decoding and the face crop match the box", () => {
	const rand = rng(11);
	const { scale } = faceLetterbox(1280, 720);
	const heads = [8, 16, 32].map((stride) => {
		const cells = (640 / stride) ** 2;
		const cls = new Float32Array(cells);
		const obj = new Float32Array(cells);
		const bbox = new Float32Array(cells * 4);
		for (let i = 0; i < cells; i++) {
			cls[i] = rand() < 0.01 ? 0.7 + rand() * 0.3 : rand() * 0.3;
			obj[i] = 0.6 + rand() * 0.4;
			bbox[i * 4] = rand();
			bbox[i * 4 + 1] = rand();
			bbox[i * 4 + 2] = rand() * 2;
			bbox[i * 4 + 3] = rand() * 2;
		}
		return { cls, obj, bbox };
	});
	const ours = decodeYunet(heads, { scale, frameW: 1280, frameH: 720 });
	const theirs = boxDecodeYunet(heads, { scale, frameW: 1280, frameH: 720 });
	assert.ok(ours.length > 0 && ours.length <= 8, "NMS keeps at most eight faces");
	assert.deepEqual(ours, theirs);

	// One cell at stride 16 (col 10, row 5): centre (10.5, 5.25) strides, e^1 wide, e^0 tall.
	const cells = 40 * 40;
	const one = { cls: new Float32Array(cells), obj: new Float32Array(cells), bbox: new Float32Array(cells * 4) };
	one.cls[5 * 40 + 10] = 0.81;
	one.obj[5 * 40 + 10] = 1.2; // clamped to 1
	one.bbox.set([0.5, 0.25, 1, 0], (5 * 40 + 10) * 4);
	const [face, ...rest] = decodeYunet([null as never, one], { scale: 0.5, frameW: 1280, frameH: 720 });
	assert.equal(rest.length, 0);
	assert.ok(Math.abs(face.score - 0.9) < 1e-6, "the score is sqrt(cls * obj)");
	const w = Math.E * 16;
	assert.ok(Math.abs(face.x - (168 - w / 2) / 0.5) < 1e-3 && Math.abs(face.width - w / 0.5) < 1e-3);
	assert.ok(Math.abs(face.y - (84 - 8) / 0.5) < 1e-3 && Math.abs(face.height - 32) < 1e-3);
	for (const face of ours) {
		assert.deepEqual(squareFaceCrop(face, 1280, 720), boxSquareFaceCrop(face, 1280, 720));
	}
	const crop = squareFaceCrop({ x: 1200, y: 600, width: 100, height: 150 }, 1280, 720);
	assert.equal(crop.width, crop.height);
	assert.ok(crop.x + crop.width <= 1280 && crop.y + crop.height <= 720, "the crop stays inside the frame");
});

test("stills run one a second to 1,800, then wider, never more than 2 s apart, like the box", () => {
	assert.equal(STRIDE_SEC, 2);
	assert.equal(MAX_STILLS, 900);
	assert.deepEqual(stillTimes(0), [0]);
	assert.deepEqual(stillTimes(7), [0, 1, 2, 3, 4, 5, 6]);
	assert.equal(stillStride(7), 1);
	assert.equal(stillTimes(600).length, 600);
	assert.equal(stillTimes(1800).length, 1800);
	assert.equal(stillStride(2700), 1.5);
	const long = stillTimes(3600);
	assert.equal(long.length, 1800);
	assert.equal(stillStride(3600), 2);
	assert.equal(long[1], 2);
	assert.equal(stillStride(4 * 3600), 2);
	for (const d of [0, 0.5, 7, 600, 1800, 2700, 3600, 4324.28, 14400, Number.NaN]) {
		assert.equal(boxIndexStride(d), indexStrideSec(d), `index stride at ${d}`);
	}
	assert.match(read("workers/ai-image-video/src/vision-index.mjs"), /const stride = indexStrideSec\(dur\);/);
	assert.equal(FACE_SIDE, 112);
	assert.equal(DINO_SIDE, 224);
	assert.equal(DINO_DIM, 384);
});

test("OCR text boxes, CTC, read choice, similarity and spans match the box", () => {
	const rand = rng(23);
	const mapW = 120;
	const mapH = 68;
	const prob = new Float32Array(mapW * mapH);
	for (let i = 0; i < prob.length; i++) prob[i] = rand() * 0.2;
	// Two text blobs: a wide caption and a small badge.
	for (let y = 50; y < 58; y++) for (let x = 20; x < 100; x++) prob[y * mapW + x] = 0.85 + rand() * 0.1;
	for (let y = 5; y < 10; y++) for (let x = 100; x < 115; x++) prob[y * mapW + x] = 0.7 + rand() * 0.2;
	const opts = { frameW: 1280, frameH: 720 };
	const ours = textBoxesFromProbMap(prob, mapW, mapH, opts);
	const theirs = boxTextBoxesFromProbMap(prob, mapW, mapH, opts);
	assert.ok(ours.length >= 1);
	assert.deepEqual(ours, theirs);

	const keys = ["h", "e", "l", "o", "w", "r", "d"];
	const classes = keys.length + 2;
	const steps = 12;
	const probs = new Float32Array(steps * classes);
	const seq = [1, 1, 0, 2, 3, 0, 3, 4, classes - 1, 5, 4, 6];
	for (let t = 0; t < steps; t++) {
		for (let c = 0; c < classes; c++) probs[t * classes + c] = 0.01;
		probs[t * classes + seq[t]] = 0.9;
	}
	const read1 = ctcDecode(probs, steps, classes, keys);
	assert.deepEqual(read1, boxCtcDecode(probs, steps, classes, keys));
	assert.equal(read1.text, "hello wor");

	const multi = { text: "こんにちは", confidence: 0.7 };
	const english = { text: "hello", confidence: 0.95 };
	assert.deepEqual(pickRead(multi, english), boxPickRead(multi, english));
	assert.deepEqual(pickRead({ text: "he11o", confidence: 0.5 }, english), english);
	assert.deepEqual(pickRead({ text: "he11o", confidence: 0.5 }, { text: "hello", confidence: 0.3 }), {
		text: "he11o",
		confidence: 0.5,
	});

	for (const [a, b] of [
		["Hello World", "hello world"],
		["SUBSCRIBE", "SUBSCR1BE"],
		["", "x"],
		["abc", "xyz"],
	]) {
		assert.equal(textSimilarity(a, b), boxTextSimilarity(a, b));
	}

	const line = (t: number, text: string, y = 600) => ({
		t,
		lines: [{ x: 100, y, width: 800, height: 60, score: 0.9, text, textScore: 0.8 }],
	});
	const frames = [line(0, "first caption"), line(2, "first caption"), line(4, "first captlon"), line(6, "second caption"), line(8, "second caption")];
	const spans = buildTextSpans(frames, 2, 1280, 720);
	assert.deepEqual(spans, boxBuildTextSpans(frames, 2, 1280, 720));
	assert.equal(spans.length, 2, "a caption change in the same place starts a new span");
	assert.equal(spans[0].text, "first caption");
	assert.equal(spans[1].tSec, 6);
});

test("recognizer widths and the detector size follow PP-OCR's rules", () => {
	assert.deepEqual(recWidths({ x: 0, y: 0, width: 400, height: 40 }), { contentW: 480, padW: 480 });
	assert.deepEqual(recWidths({ x: 0, y: 0, width: 60, height: 40 }), { contentW: 72, padW: 320 });
	const det = detSize(1920, 1080);
	assert.equal(det.w % 32, 0);
	assert.equal(det.h % 32, 0);
	assert.ok(Math.max(det.w, det.h) <= 960);
	assert.deepEqual(detSize(640, 320), { w: 640, h: 320 });
});

// ── Pixel sampling ──────────────────────────────────────────────────────

function solidFrame(width: number, height: number, rgb: [number, number, number]) {
	const data = new Uint8ClampedArray(width * height * 4);
	for (let i = 0; i < width * height; i++) {
		data[i * 4] = rgb[0];
		data[i * 4 + 1] = rgb[1];
		data[i * 4 + 2] = rgb[2];
		data[i * 4 + 3] = 255;
	}
	return { data, width, height };
}

test("sampling keeps a solid colour, letterboxes top-left, and writes OCR planes as BGR", () => {
	const frame = solidFrame(64, 32, [200, 100, 50]);
	const small = sampleRgb(frame, { x: 0, y: 0, width: 64, height: 32 }, 8, 4);
	assert.equal(small.rgb.length, 8 * 4 * 3);
	assert.deepEqual(Array.from(small.rgb.subarray(0, 3)), [200, 100, 50]);

	const lb = letterboxRgb(frame, 16, { w: 16, h: 8 });
	assert.deepEqual(Array.from(lb.rgb.subarray(0, 3)), [200, 100, 50], "placed pixels start at the top-left");
	const belowPlaced = (9 * 16) * 3;
	assert.deepEqual(Array.from(lb.rgb.subarray(belowPlaced, belowPlaced + 3)), [0, 0, 0], "the rest is black");

	const t = imagenetNchw(small);
	assert.equal(t.length, 3 * 8 * 4);
	assert.ok(Math.abs(t[0] - (200 / 255 - 0.485) / 0.229) < 1e-5);
	const s = shiftedNchw(small, 127.5, 128);
	assert.ok(Math.abs(s[0] - (200 - 127.5) / 128) < 1e-5);

	const ocr = ocrBgrNchw(frame, { x: 0, y: 0, width: 64, height: 32 }, 8, 4, 12);
	const plane = 4 * 12;
	assert.equal(ocr.length, 3 * plane);
	assert.ok(Math.abs(ocr[0] - (50 / 255 - 0.5) / 0.5) < 1e-5, "the first plane is blue");
	assert.ok(Math.abs(ocr[2 * plane] - (200 / 255 - 0.5) / 0.5) < 1e-5, "the last plane is red");
	assert.equal(ocr[8], 0, "the pad past the content is zero");

	assert.deepEqual(clampBox({ x: -5, y: 10.4, width: 2000, height: 3 }, 1280, 720), { x: 0, y: 10, width: 1280, height: 8 });
});

// ── Model table ─────────────────────────────────────────────────────────

test("the browser index loads four families from pinned, CORS-open URLs", () => {
	assert.deepEqual([...VISION_INDEX_FAMILIES], ["detector", "dino", "face-embed", "ocr"]);
	assert.deepEqual([...familiesForTool("source_index_vision")].sort(), [...VISION_INDEX_FAMILIES].sort());
	assert.ok(!familiesForTool("source_index_vision").includes("segment-embed"), "sentence windows load CLIP apart from the index set");
	for (const f of VISION_INDEX_FILES) {
		assert.match(f.url, /^https:\/\/(huggingface\.co|raw\.githubusercontent\.com)\//);
		assert.ok(f.bytes > 0);
		assert.ok(VISION_INDEX_FAMILIES.includes(f.family));
	}
	assert.equal(visionModelsFor("face-embed").length, 2);
	assert.equal(visionModelsFor("ocr").length, 5);
	const total = visionIndexDownloadBytes();
	assert.ok(total > 200e6 && total < 400e6, `about 250 MB, got ${total}`);
	assert.ok(toolModelBytes("source_index_vision") > 0);
	assert.equal(CHUNK_STILLS, 8);
	assert.equal(toolWorkClass("source_index_vision"), "index");
	assert.ok(isBreakerClass("index"));
});

// ── Routing ─────────────────────────────────────────────────────────────

const STRONG: DeviceCapabilities = {
	tier: "high",
	cpuCores: 16,
	webgpu: true,
	isMobile: false,
	budgetBytes: 6 * 1024 ** 3,
	loadedBytes: 1 * 1024 ** 3,
	pressure: "ok",
};
const MANY_CORES_NO_GPU: DeviceCapabilities = { tier: "mid", cpuCores: 12, webgpu: false, isMobile: false };
const WEAK: DeviceCapabilities = { tier: "low", cpuCores: 4, webgpu: false, isMobile: false };
const PHONE: DeviceCapabilities = { tier: "mid", cpuCores: 8, webgpu: true, isMobile: true };
const WORKER: DeviceCapabilities = { headless: true, tier: "high", webgpu: true };

test("the index demand asks for a strong desktop and fails open on silence", () => {
	assert.equal(toolDemand("source_index_vision"), "index");
	assert.ok(mobileCannotRun("source_index_vision"));
	assert.equal(INDEX_MIN_CORES, 8);
	assert.equal(INDEX_MIN_FREE_BYTES, 1.2 * 1024 ** 3);
	assert.ok(deviceCanHandle("index", STRONG, "source_index_vision"));
	assert.ok(deviceCanHandle("index", MANY_CORES_NO_GPU, "source_index_vision"), "eight cores make up for no GPU");
	assert.ok(!deviceCanHandle("index", WEAK, "source_index_vision"));
	assert.ok(!deviceCanHandle("index", PHONE, "source_index_vision"));
	assert.ok(!deviceCanHandle("index", { ...STRONG, pressure: "elevated" }, "source_index_vision"), "elevated pressure is enough to refuse an index");
	assert.ok(!deviceCanHandle("index", { ...STRONG, pressure: "critical" }, "source_index_vision"));
	assert.ok(!deviceCanHandle("index", { ...STRONG, loadedBytes: 5 * 1024 ** 3 }, "source_index_vision"), "under 1.2 GB of headroom");
	assert.ok(!deviceCanHandle("index", { ...STRONG, degraded: ["index"] }, "source_index_vision"), "the breaker holds");
	assert.ok(deviceCanHandle("index", { tier: "mid" }, "source_index_vision"), "a device that reports nothing is still asked");
	assert.ok(deviceCanHandle("index", null, "source_index_vision"));
	assert.match(capabilityRouteReason("source_index_vision", [WEAK]), /source_index_vision/);
});

test("tabCanIndex excludes workers and phones before asking the capability", () => {
	assert.ok(tabCanIndex("source_index_vision", STRONG));
	assert.ok(!tabCanIndex("source_index_vision", WORKER));
	assert.ok(!tabCanIndex("source_index_vision", PHONE));
	assert.ok(!tabCanIndex("source_index_vision", null));
	assert.equal(parseIndexPreference("browser-first"), "browser-first");
	assert.equal(parseIndexPreference("box-first"), "box-first");
	assert.equal(parseIndexPreference("whatever"), "auto");
	assert.equal(parseIndexPreference(undefined), "auto");
});

test("routeIndexToBrowser: box-first never, browser-first when a desktop can, auto only when no box is live", () => {
	const base = { tool: "source_index_vision", devices: [WORKER, PHONE, STRONG] };
	assert.equal(routeIndexToBrowser({ ...base, preference: "box-first", boxLive: false }).browser, false);
	assert.equal(routeIndexToBrowser({ ...base, preference: "browser-first", boxLive: true }).browser, true);
	assert.equal(routeIndexToBrowser({ ...base, preference: "auto", boxLive: true }).browser, false);
	assert.equal(routeIndexToBrowser({ ...base, preference: "auto", boxLive: false }).browser, true);
	assert.equal(
		routeIndexToBrowser({ ...base, devices: [WORKER, PHONE, WEAK], preference: "browser-first", boxLive: false }).browser,
		false,
		"no capable desktop → box, whatever the preference",
	);
	assert.equal(routeIndexToBrowser({ ...base, devices: [], preference: "auto", boxLive: false }).browser, false);
	assert.equal(routeIndexToBrowser({ ...base, tool: "source_transcribe", preference: "browser-first", boxLive: false }).browser, false);
	const r = routeIndexToBrowser({ ...base, preference: "auto", boxLive: false });
	assert.match(r.reason, /WebGPU/);
});

test("jobHoldingFile finds the running index job that owns a file", () => {
	const jobs = [
		{ args: { files: [{ provider: "supabase", fileId: "a" }], pipelineId: "p1" } },
		{ args: { files: [{ provider: "box", fileId: "b" }, { provider: "supabase", fileId: "c" }] } },
		{ args: null },
	];
	assert.deepEqual(jobHoldingFile(jobs, "supabase", "a"), { pipelineId: "p1" });
	assert.deepEqual(jobHoldingFile(jobs, "supabase", "c"), { pipelineId: null });
	assert.equal(jobHoldingFile(jobs, "supabase", "b"), null, "provider must match too");
	assert.equal(jobHoldingFile([], "supabase", "a"), null);
});

// ── Wiring ──────────────────────────────────────────────────────────────

test("the relay offers a vision index to the tab only through browserIndexRoute", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /import \{ parseIndexPreference, routeIndexToBrowser, tabCanIndex \} from "@\/lib\/mcp\/index-route"/);
	assert.match(relay, /async function browserIndexRoute\(/);
	assert.match(relay, /__browserIndex: true,\s*preferContainer: false,/);
	assert.match(relay, /isSidecarTool\(opts\.tool, args\) && args\.__browserIndex !== true/, "a browser-routed index is not stamped sidecar");
	assert.match(relay, /fleetHasComfyFeature\(machines, "vision_index"\)/, "boxLive asks the fleet for the vision-index feature");
	assert.match(relay, /opts\.tool === "source_index_segments" \|\|\s*opts\.tool === "source_search_vision" \|\|\s*opts\.tool === "source_index_speakers"\s*\? await browserIndexRoute\(supabase, opts\)/);
	assert.match(relay, /opts\.tool === "media_understand" \|\| opts\.tool === "queue_qc_render" \|\| opts\.tool === "editor_compare_media"\s*\? await browserUnderstandRoute\(supabase, opts\)/);
	// Sentence work is CLIP everywhere: tab-only when no box has the CLIP
	// files and no editor's Chrome is up.
	assert.match(relay, /const segmentRunnerLive =\s*segmentBoxLive\(machines, now\) \|\| editorVisionLive\(machines, now\);/);
	assert.match(relay, /\(segmentJob && !segmentRunnerLive\) \|\| free/);
	// Card meaning vectors do not ask this rule: they go to the tab and
	// nowhere else, whatever the fleet and the preference say.
	assert.match(relay, /const indexInTab = isEmbedCardsTool\(opts\.tool\)\s*\? embedCardsTabRoute\(opts\)\s*: opts\.tool === "source_index_vision" \|\|/);
	assert.doesNotMatch(relay, /embedRunnerLive|textEmbedBoxLive/);
	assert.doesNotMatch(relay, /clipSearch|cosmos/i);
	assert.match(relay, /\.\.\.\(tabOnly \? \{ __tabOnly: true \} : \{\}\)/);
});

test("routeIndexToBrowser: the CLIP pair takes the same rule, and tab-only ignores the preference and the fleet", () => {
	for (const tool of ["source_index_segments", "source_search_vision"]) {
		const base = { tool, devices: [WORKER, PHONE, STRONG] };
		assert.equal(routeIndexToBrowser({ ...base, preference: "box-first", boxLive: false }).browser, false);
		assert.equal(routeIndexToBrowser({ ...base, preference: "auto", boxLive: true }).browser, false);
		assert.equal(routeIndexToBrowser({ ...base, preference: "auto", boxLive: false }).browser, true);
		assert.equal(routeIndexToBrowser({ ...base, preference: "box-first", boxLive: true, tabOnly: true }).browser, true, "tab only beats box-first");
		assert.equal(routeIndexToBrowser({ ...base, devices: [WORKER, PHONE], preference: "auto", boxLive: false, tabOnly: true }).browser, false, "tab only still needs a desktop");
	}
	// CLIP is one small model: a desktop without WebGPU or eight cores can still hold it.
	assert.equal(tabCanIndex("source_index_segments", WEAK), deviceCanHandle("model", WEAK, "source_index_segments"));
	// So is the card meaning model, asked of the device as a model load with its own size; a phone is never asked.
	for (const caps of [STRONG, WEAK, PHONE, WORKER]) {
		assert.equal(tabCanIndex("source_embed_cards", caps), caps === WORKER ? false : deviceCanHandle("model", caps, "source_embed_cards"));
	}
	assert.equal(tabCanIndex("source_embed_cards", PHONE), false);
});

test("routeIndexToBrowser: who is talking takes the index's rule and the index's device", () => {
	const base = { tool: "source_index_speakers", devices: [WORKER, PHONE, STRONG] };
	assert.equal(routeIndexToBrowser({ ...base, preference: "box-first", boxLive: false }).browser, false);
	assert.equal(routeIndexToBrowser({ ...base, preference: "browser-first", boxLive: true }).browser, true);
	assert.equal(routeIndexToBrowser({ ...base, preference: "auto", boxLive: true }).browser, false);
	assert.equal(routeIndexToBrowser({ ...base, preference: "auto", boxLive: false }).browser, true);
	assert.equal(routeIndexToBrowser({ ...base, preference: "box-first", boxLive: true, tabOnly: true }).browser, true);
	assert.equal(routeIndexToBrowser({ ...base, devices: [WORKER, PHONE], preference: "auto", boxLive: false }).browser, false);
	// The faces come from the index's own models, so the same desktops qualify.
	for (const caps of [STRONG, MANY_CORES_NO_GPU, WEAK, PHONE, WORKER]) {
		assert.equal(tabCanIndex("source_index_speakers", caps), tabCanIndex("source_index_vision", caps));
	}
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /speakersJob\s*\? fleetHasComfyFeature\(machines, "speakers"\)/, "boxLive asks for a replica with the voice models");
});

const NOW = Date.now();
/** An index written this long ago, as the pending route's time rule reads it. */
const waiting = (seconds: number, args: Record<string, unknown>) => ({ tool: "source_index_vision", args, created_at: new Date(NOW - seconds * 1000).toISOString() });

test("the pending route never lists a tab-only job for a box", () => {
	assert.equal(tabsTurnIsOver(waiting(3600, { __tabOnly: true, __workerOnly: true }), NOW), false);
	assert.match(read("app/api/worker/pending/route.ts"), /const jobs = ownRows\(rawJobs \?\? \[\]\)\.filter\(\(j\) => tabsTurnIsOver\(j, now\)\);/);
	const gate = read("lib/fleet/entitlement-gate.ts");
	assert.match(gate, /if \(args\.__browserIndex === true\) return true;/, "a job offered to the tab is tab-runnable whatever the plan");
});

test("the pending route's grace window lets a tab claim a browser-routed index", () => {
	assert.equal(tabsTurnIsOver(waiting(1, {}), NOW), true, "an index no tab was offered is a box's at once");
	// The tab polls every 30 s; a tab-first index must outlive a missed nudge before a box may take it.
	assert.deepEqual([44, 46].map((s) => tabsTurnIsOver(waiting(s, { __browserIndex: true }), NOW)), [false, true]);
	const pending = read("app/api/worker/pending/route.ts");
	// And the tab must stay inside the 90 s presence window, or routing never sees it.
	assert.match(read("app/(workspace)/workspace/media/components/use-page-presence.ts"), /const HEARTBEAT_MS = 60_000/);
	assert.match(pending, /const PRESENCE_WINDOW_MS = 90_000/);
});

test("the tab claims a vision index only when the relay routed it there or stamped this box", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(
		client,
		/job\.tool === "source_index_vision" &&\s*job\.args\?\.__browserIndex !== true &&\s*!editorVisionHere/,
	);
	assert.doesNotMatch(client, /tool === "source_index_vision"\)\s*return false/, "no by-name skip remains");
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /const sourceIndexVision: McpRelayHandler/);
	assert.match(handlers, /source_index_vision: sourceIndexVision,/);
	assert.match(handlers, /browser-vision-index\/client/);
});

test("the four index families are registered with the manager and share one worker", () => {
	const families = read("lib/browser-ai/families/index.ts");
	assert.match(families, /import\("\.\/vision-index"\)/);
	const spec = read("lib/browser-ai/families/vision-index.ts");
	for (const f of VISION_INDEX_FAMILIES) assert.match(spec, new RegExp(`"${f}"`));
	assert.match(spec, /noteUnloaded\(/, "unloading one family tells the ledger the siblings went with it");
	assert.match(spec, /__ecVisionIndexLoaded/);
	const client = read("packages/actioneditor-editor/services/browser-vision-index/client.ts");
	assert.match(client, /\/api\/source-vision\/persist/);
	assert.match(client, /replace: !replaced/, "the first chunk replaces old rows, later ones append — as the box does");
	assert.match(client, /engine: "browser"/);
	assert.match(client, /scratchBytes\(/);
	const worker = read("packages/actioneditor-editor/services/browser-vision-index/index.worker.ts");
	assert.match(worker, /onnxruntime-web\/webgpu/);
	assert.match(worker, /configureOrtAsyncify/);
	assert.match(worker, /openreel-browser-ai-v1-vision-index/);
});

test("tab chunks persist through an authed route that checks the job owns the file", () => {
	const route = read("app/api/source-vision/persist/route.ts");
	assert.match(route, /jobHoldingFile\(/);
	assert.match(route, /persistVisionIndexChunk\(/);
	assert.match(route, /status: 409/);
	assert.doesNotMatch(route, /^export (async )?(function|const) (?!POST\b|maxDuration\b)/m, "route files export handlers and segment config only");
	const jobs = read("app/api/mcp/jobs/route.ts");
	assert.match(jobs, /finishChunkedVisionIndex/);
	assert.match(jobs, /persistVisionIndexResult/);
	assert.match(jobs, /syncDomainOnJobEnd/, "a failed tab index marks the files errored like a failed box one");
});

test("the tool description names the tab tier without growing tools/list", () => {
	const tool = read("lib/mcp/tools/source-vision.ts");
	assert.match(tool, /Index videos on a vision box, or in a strong connected desktop tab\./);
	assert.doesNotMatch(tool, /vision 3060 \(not the Qwen/);
});

test("a frame that finds the worker empty reloads the models and tries once more", () => {
	const client = read("packages/actioneditor-editor/services/browser-vision-index/client.ts");
	const worker = read("packages/actioneditor-editor/services/browser-vision-index/index.worker.ts");
	const notLoaded = "The vision-index models are not loaded.";
	assert.ok(client.includes(`const NOT_LOADED = "${notLoaded}"`));
	assert.ok(worker.includes(notLoaded), "the worker's message matches the one the client retries on");
	assert.match(client, /lastCrash = err\.message;/);
	assert.match(client, /message !== NOT_LOADED && !lastCrash\) throw e;/);
	assert.match(client, /The vision-index worker crashed \(\$\{crash\}\)/);
});

test("text saved as it finishes gives the spans one build over every frame gives", () => {
	const rand = rng(91);
	const line = (text: string, x: number, y: number) => ({ x, y, width: 300, height: 40, score: 0.9, text, textScore: 0.9 });
	let cutRounds = 0;
	for (let round = 0; round < 40; round++) {
		const step = [0.5, 1, 2][round % 3];
		// Captions that come and go, one that drops a frame, and (every fourth round) a mark that never leaves.
		const frames: TextFrame[] = [];
		let caption = 0;
		for (let i = 0; i < 120; i++) {
			if (rand() < 0.15) caption += 1;
			const lines = [];
			if (caption % 3 !== 0 && rand() > 0.1) lines.push(line(`caption number ${caption} says this`, 100, 600));
			if (rand() < 0.2) lines.push(line(`lower third ${i}`, 700, 100));
			if (round % 4 === 0) lines.push(line("WATERMARK", 20, 20));
			frames.push({ t: Number((i * step).toFixed(2)), lines });
		}
		const whole = buildTextSpans(frames, step, 1280, 720);
		// The tab's loop: frames arrive, a cut is tried every 8, the rest is built at the end.
		const saved: ReturnType<typeof buildTextSpans> = [];
		let held: TextFrame[] = [];
		let reach: number | null = null;
		for (let i = 0; i < frames.length; i++) {
			held.push(frames[i]);
			if (held.length % 8 !== 0) continue;
			const cut = cutTextSpans(held, step, 1280, 720);
			if (cut.reachSec === null) continue;
			assert.ok(reach === null || cut.reachSec > reach, "the reach only moves forward");
			assert.ok(cut.spans.every((sp) => sp.tSec <= cut.reachSec!), "a saved span starts at or before the reach");
			assert.ok(cut.keep.every((f) => f.t > cut.reachSec!), "the frames kept come after it");
			saved.push(...cut.spans);
			held = cut.keep;
			reach = cut.reachSec;
		}
		saved.push(...buildTextSpans(held, step, 1280, 720));
		const key = (sp: { tSec: number; tEndSec: number; text: string }) => `${sp.tSec}|${sp.tEndSec}|${sp.text}`;
		assert.deepEqual(saved.map(key).sort(), whole.map(key).sort(), `round ${round}`);
		// A run that died and read the frames after the reach again ends with the same spans too.
		if (reach !== null) {
			const again = buildTextSpans(frames.filter((f) => f.t > reach!), step, 1280, 720);
			const before = whole.filter((sp) => sp.tSec <= reach!);
			assert.deepEqual([...before, ...again].map(key).sort(), whole.map(key).sort(), `resume in round ${round}`);
		}
		if (round % 4 === 0) assert.equal(reach, null, "a line on screen throughout holds every frame");
		else if (reach !== null && reach > 60 * step) cutRounds += 1;
	}
	assert.ok(cutRounds >= 25, `text was saved well into the file in ${cutRounds} of 30 rounds`);
	assert.deepEqual(cutTextSpans([], 1, 10, 10), { spans: [], keep: [], reachSec: null });
});

test("a tab picks a file's index up after the stills saved, reading again only the text that was still open", () => {
	const file = { provider: "ghl", fileId: "f1" };
	const none = fileIndexResume(null, file);
	assert.equal(none.active, false);
	assert.deepEqual(planIndexStills([0, 1, 2], none), [0, 1, 2].map((t) => ({ t, textOnly: false })));
	const from = fileIndexResume(
		{ stills: { "ghl::f1": 6, "ghl::other": 99 }, text: { "ghl::f1": 3 }, counts: { "ghl::f1": { faces: 4, objects: 9, bad: -1 } } },
		file,
	);
	assert.deepEqual(from, { stills: 6, text: 3, active: true, counts: { faces: 4, appearance: 0, objects: 9, text: 0 } });
	assert.deepEqual(planIndexStills([0, 1, 2, 3, 4, 5, 6, 7, 8], from), [
		{ t: 4, textOnly: true },
		{ t: 5, textOnly: true },
		{ t: 6, textOnly: true },
		{ t: 7, textOnly: false },
		{ t: 8, textOnly: false },
	]);
	// A box's stills with no text saved yet: every saved still is read for text.
	const boxed = fileIndexResume({ stills: { "ghl::f1": 2 } }, file);
	assert.deepEqual(planIndexStills([0, 1, 2, 3], boxed).map((p) => p.textOnly), [true, true, true, false]);
	// A denser run after a coarser one takes the stills past the reach at its own times.
	assert.deepEqual(planIndexStills([5, 5.5, 6, 6.5, 7], from).filter((p) => !p.textOnly).map((p) => p.t), [6.5, 7]);
	assert.deepEqual([...savedWindowStarts({ windows: { "ghl::f1": [0, 4, 8.004, Number.NaN] } }, file)], [0, 4, 8]);
	assert.equal(savedWindowStarts(null, file).size, 0);

	const client = read("packages/actioneditor-editor/services/browser-vision-index/client.ts");
	assert.match(client, /planIndexStills\(times, from\)/);
	assert.match(client, /indexStill\(frame, t, true, "text"\)/);
	assert.match(client, /JSON\.stringify\(\{ chunk, \.\.\.\(reach \? \{ reach \} : \{\}\) \}\)/);
	assert.match(client, /opts\.persistChunk \? null : /, "a caller's own saver has no saved place to read");
	const segments = read("packages/actioneditor-editor/services/browser-segments.ts");
	assert.match(segments, /TAB_SEGMENT_SAVE_EVERY = 12/);
	assert.match(read("workers/ai-image-video/src/vision-dispatch.mjs"), /SEGMENT_SAVE_EVERY = 12/);
	assert.match(segments, /if \(!saved\.has\(Number\(w\.t0\.toFixed\(2\)\)\)\)/);
	assert.match(segments, /saving \? \{ chunked: true, windowCount: windows\.length \} : \{ windows: rows \}/);
	const route = read("app/api/source-vision/persist/route.ts");
	assert.match(route, /const RESUME_TOOLS = \["source_index_vision", "source_index_segments"\]/);
	assert.match(route, /\.eq\("tool", tool\)\s*\.eq\("status", "running"\)/, "only the user's running job for that pass");
	assert.match(route, /loadSavedVisionResume\(supabase, \{/);
	assert.match(route, /incremental: true \}/, "a tab's windows never rewrite the file");
	assert.match(route, /noteVisionIndexReach\(supabase, String\(holderJob\.id\)/);
});

test("the unit chain runs this file", () => {
	const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
	assert.match(pkg.scripts["test:unit"], /tsx --test test\/browser-vision-index\.test\.ts/);
});

test("the box's Chrome indexes a still a second and runs waiting jobs between stills", () => {
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /const BOX_INDEX_STILL_SEC = 1;/);
	assert.match(handlers, /stillSec: BOX_INDEX_STILL_SEC/);
	assert.match(handlers, /await runWaitingJobs\(\)/);
	const client = read("packages/actioneditor-editor/services/browser-vision-index/client.ts");
	assert.match(client, /opts\.stillSec \? normalizeIndexStillSec\(opts\.stillSec\) : preferredStillSec\(\)/);
	assert.match(client, /if \(n > 0\) await opts\.betweenStills\?\.\(\);/);
	const relay = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(relay, /export async function runWaitingJobs\(\)/);
	assert.match(relay, /if \(!isSaladWorker\(\) \|\| runningWaiting\) return 0;/);
	assert.match(relay, /\(cls !== "render" \|\| own\) && cls !== "stt" && cls !== "index" && isRunnableHere\(job\)/);
	assert.match(relay, /await lendWork\(/);
});

test("every vision model file is fetched at one revision, the same one on a box and in a tab", async () => {
	const { VISION_INDEX_FILES } = await import("../lib/source/vision/shared/models");
	for (const f of VISION_INDEX_FILES) {
		assert.doesNotMatch(f.url, /\/(resolve|raw)\/main\//, `${f.key} follows a branch`);
		assert.match(f.url, /[0-9a-f]{40}|\/releases\/download\/|\/v\d/, `${f.key} names no revision`);
	}
	const bake = read("workers/ai-image-video/scripts/bake-vision-weights.sh");
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	for (const key of ["yolos", "dino"] as const) {
		const file = VISION_INDEX_FILES.find((f) => f.key === key);
		assert.ok(file);
		assert.ok(bake.includes(`"${file.url}"`), `the box bakes another ${key} file`);
		assert.ok(plan.includes(`url: "${file.url}"`), `the box's plan names another ${key} file`);
		// The address it had before: a copy kept under it is still read.
		assert.equal(file.was?.length, 1);
		assert.match(file.was?.[0] ?? "", /\/resolve\/main\/onnx\/model_quantized\.onnx$/);
	}
	assert.match(bake, /3afdc8bc63b50558d6e5770f5b799bb82455c2311183a2de43803f343a29d917 {2}\/opt\/vision-index\/dinov2-small\.onnx/);
	assert.match(bake, /82b5c1de8aaaffd763c67d67b09b742a1c53628acfee3077af3fa59233e86b6b {2}\/opt\/vision-index\/yolos-tiny\.onnx/);
	const worker = read("packages/actioneditor-editor/services/browser-vision-index/index.worker.ts");
	assert.match(worker, /for \(const old of file\.was \?\? \[\]\)/);
	const added = read("desktop/src/artifact/added-files.ts");
	assert.match(added, /for \(const old of VISION_WAS\.get\(key\) \?\? \[\]\)/);
});

test("a caption Claude wrote is saved under Claude's name, ranked with the best", async () => {
	const vlm = read("lib/browser-ai/families/vlm.ts");
	assert.match(vlm, /export const CLAUDE_PICTURE_MODEL = "claude";/);
	assert.match(vlm, /return remoteId \?\? \(byClaude && loadedId \? CLAUDE_PICTURE_MODEL : loadedId\);/);
	assert.match(vlm, /new ClaudePlanBackend\("wllama"\);\n\t\t\tloadedId = id;\n\t\t\tbyClaude = true;/);
	const { FRAME_MODEL_RANK } = await import("../lib/source/store/records/frames");
	assert.equal(FRAME_MODEL_RANK.claude, FRAME_MODEL_RANK["qwen3vl-8b"]);
	assert.ok(FRAME_MODEL_RANK.claude > FRAME_MODEL_RANK["qwen3-vl-2b"]);
});

test("the removed body-pose reader has no code left on a box", () => {
	const pose = read("workers/ai-image-video/src/pose-skeleton.mjs");
	assert.doesNotMatch(pose, /onnxruntime|InferenceSession|\/opt\/pose|\.onnx/);
	assert.match(pose, /export function hasRoomToStand\(/);
});

test("a tab that is open but full of models is told apart from no tab that could index", async () => {
	const { tabIndexBlock, VISION_TAB_FULL_REASON } = await import("../lib/mcp/index-route");
	const GB = 1024 ** 3;
	const roomy = { webgpu: true, cpuCores: 8, budgetBytes: 8 * GB, loadedBytes: 0 };
	const full = { ...roomy, loadedBytes: 8 * GB };
	const tool = "source_index_vision";
	assert.equal(tabCanIndex(tool, roomy), true);
	assert.equal(tabCanIndex(tool, full), false, "no room left");
	assert.equal(tabIndexBlock(tool, [full]), "full", "a reload would free it");
	assert.equal(tabIndexBlock(tool, [{ ...roomy, pressure: "elevated" as const }]), "full");
	assert.equal(tabIndexBlock(tool, []), "none", "no tab open");
	assert.equal(tabIndexBlock(tool, [{ ...full, isMobile: true }]), "none", "a phone could not index even when empty");
	assert.equal(tabIndexBlock(tool, [{ webgpu: false, cpuCores: 2 }]), "none", "a weak desktop could not either");
	assert.match(VISION_TAB_FULL_REASON, /Reload this page/);
	// The refusal uses it, and the credit gate is skipped where no cloud worker could run the index.
	const fs = await import("node:fs");
	const src = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	assert.match(src("lib/source/vision/enqueue.ts"), /reason: full \? VISION_TAB_FULL_REASON : "Visuals need a cloud worker/);
	assert.match(src("app/api/source-vision/index/route.ts"), /\} else if \(isContainerFallbackEnabled\(\)\) \{/);
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		assert.ok(JSON.stringify(JSON.parse(src(`lib/i18n/messages/${lang}/statusText.json`))).includes('"visualsTabFull"'), lang);
	}
});
