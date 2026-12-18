import assert from "node:assert/strict";
import { test } from "node:test";
import {
	comfyProgressMessage,
	createComfyProgressTracker,
	mapFractionToBand,
	mapSamplerToBand,
	phaseStage,
	WORKFLOW_BANDS,
} from "../workers/ai-image-video/src/comfy-progress.mjs";
import {
	comfyWsUrl,
	normalizeComfyMessage,
} from "../workers/ai-image-video/src/comfy-ws.mjs";

test("i2v band maps a mid-sampler tick into the motion window", () => {
	const { lo, hi } = WORKFLOW_BANDS.i2v;
	assert.equal(mapSamplerToBand(10, 20, lo, hi), 42);
	assert.equal(comfyProgressMessage("i2v", 10, 20), "Wan sampling 10/20");
	assert.equal(comfyProgressMessage("talking_s2v", 3, 8), "Wan S2V sampling 3/8");
});

test("fraction maps into a band and clamps outside 0..1", () => {
	assert.equal(mapFractionToBand(0, 12, 72), 12);
	assert.equal(mapFractionToBand(0.5, 12, 72), 42);
	assert.equal(mapFractionToBand(1, 12, 72), 72);
	assert.equal(mapFractionToBand(4, 12, 72), 72);
	assert.equal(mapFractionToBand(Number.NaN, 12, 72), 12);
});

test("websocket frames normalize into progress events", () => {
	assert.deepEqual(
		normalizeComfyMessage(
			JSON.stringify({
				type: "progress",
				data: { value: 7, max: 20, node: "8", prompt_id: "p1" },
			}),
		),
		{ kind: "step", promptId: "p1", nodeId: "8", value: 7, max: 20 },
	);
	assert.deepEqual(
		normalizeComfyMessage({
			type: "executing",
			data: { node: "3", prompt_id: "p1" },
		}),
		{
			kind: "node-start",
			promptId: "p1",
			nodeId: "3",
		},
	);
	// `node: null` is Comfy's end-of-prompt marker, not a node id.
	assert.deepEqual(
		normalizeComfyMessage({
			type: "executing",
			data: { node: null, prompt_id: "p1" },
		}),
		{
			kind: "prompt-idle",
			promptId: "p1",
		},
	);
	assert.deepEqual(
		normalizeComfyMessage({
			type: "execution_cached",
			data: { nodes: [1, 2], prompt_id: "p1" },
		}),
		{ kind: "nodes-cached", promptId: "p1", nodeIds: ["1", "2"] },
	);
	const state = normalizeComfyMessage({
		type: "progress_state",
		data: {
			prompt_id: "p1",
			nodes: {
				"1": { state: "finished", value: 1, max: 1, node_id: "1" },
				"8": { state: "running", value: 4, max: 20, node_id: "8" },
			},
		},
	});
	assert.equal(state?.kind, "state");
	assert.deepEqual(state?.nodes?.[1], {
		nodeId: "8",
		state: "running",
		value: 4,
		max: 20,
	});
	// Junk and unrelated chatter are dropped rather than throwing.
	assert.equal(normalizeComfyMessage("not json"), null);
	assert.equal(normalizeComfyMessage({ type: "status", data: {} }), null);
	assert.equal(
		normalizeComfyMessage({ type: "progress", data: { value: 1, max: 0 } }),
		null,
	);
});

test("ws url carries the clientId the prompt will be posted with", () => {
	assert.equal(
		comfyWsUrl("http://127.0.0.1:8188", "abc-1"),
		"ws://127.0.0.1:8188/ws?clientId=abc-1",
	);
});

/** `onEvent` returns null for frames the tracker ignores; these must not be. */
function must<T>(value: T | null | undefined, what: string): T {
	assert.ok(value, `expected a snapshot for ${what}`);
	return value;
}

const TXT2IMG = {
	"1": { class_type: "UNETLoader" },
	"2": { class_type: "ModelSamplingAuraFlow" },
	"3": { class_type: "CLIPLoader" },
	"4": { class_type: "VAELoader" },
	"5": { class_type: "CLIPTextEncode" },
	"6": { class_type: "CLIPTextEncode" },
	"7": { class_type: "EmptySD3LatentImage" },
	"8": { class_type: "KSampler" },
	"9": { class_type: "VAEDecode" },
	"10": { class_type: "SaveImage" },
};

test("txt2img progress spends most of the bar in the sampler", () => {
	// Weights: 8+1+6+2+1+1+1+60+4+1 = 85.
	const tracker = createComfyProgressTracker({
		graph: TXT2IMG,
		workflow: "txt2img",
	});
	tracker.onEvent({ kind: "node-start", nodeId: "1" });
	const loading = tracker.snapshot();
	assert.equal(loading.label, "Loading the model");
	assert.ok(loading.fraction < 0.01);

	for (const id of ["2", "3", "4", "5", "6", "7"]) {
		tracker.onEvent({ kind: "node-done", nodeId: id });
	}
	tracker.onEvent({ kind: "node-done", nodeId: "1" });

	const half = must(
		tracker.onEvent({ kind: "step", nodeId: "8", value: 10, max: 20 }),
		"step",
	);
	// 20 units of loaders + half of the 60-unit sampler.
	assert.equal(Math.round(half.fraction * 1000), Math.round((50 / 85) * 1000));
	assert.equal(half.label, "Qwen Image 10/20");
	assert.equal(half.value, 10);
	assert.equal(half.max, 20);

	const decode = must(
		tracker.onEvent({ kind: "node-start", nodeId: "9" }),
		"decode",
	);
	assert.equal(decode.label, "Decoding the image");
	assert.ok(decode.fraction > half.fraction);

	assert.equal(
		must(tracker.onEvent({ kind: "prompt-idle" }), "prompt-idle").fraction,
		1,
	);
});

test("progress never goes backward when a sampler restarts", () => {
	const tracker = createComfyProgressTracker({
		graph: TXT2IMG,
		workflow: "txt2img",
	});
	tracker.onEvent({ kind: "node-start", nodeId: "8" });
	const high = must(
		tracker.onEvent({ kind: "step", nodeId: "8", value: 18, max: 20 }),
		"step 18",
	);
	const restart = must(
		tracker.onEvent({ kind: "step", nodeId: "8", value: 2, max: 20 }),
		"step 2",
	);
	assert.equal(restart.fraction, high.fraction);
});

test("a single-node graph crawls while it loads weights, then tracks steps", () => {
	const graph = {
		"1": { class_type: "LoadImage" },
		"2": { class_type: "ImageToVideo" },
		"3": { class_type: "OpenReelSaveVideo" },
	};
	let clock = 0;
	const tracker = createComfyProgressTracker({
		graph,
		workflow: "i2v",
		now: () => clock,
		warmupMs: 120_000,
	});
	tracker.onEvent({ kind: "node-done", nodeId: "1" });
	tracker.onEvent({ kind: "node-start", nodeId: "2" });
	const cold = tracker.snapshot();
	assert.equal(cold.label, "Loading Wan weights");

	clock = 60_000;
	const warming = tracker.snapshot();
	// Weights: 1 + 100 + 4 = 105. Half of the warm-up window is an eighth of
	// the node, and the crawl never claims more than a quarter of it.
	assert.ok(warming.fraction > cold.fraction);
	assert.equal(
		Math.round(warming.fraction * 1000),
		Math.round(((1 + 100 * 0.125) / 105) * 1000),
	);

	clock = 10 * 120_000;
	assert.ok(tracker.snapshot().fraction <= (1 + 100 * 0.25) / 105 + 1e-9);

	const sampling = must(
		tracker.onEvent({ kind: "step", nodeId: "2", value: 10, max: 20 }),
		"step",
	);
	assert.equal(sampling.label, "Wan sampling 10/20");
	assert.equal(
		Math.round(sampling.fraction * 1000),
		Math.round(((1 + 100 * 0.5) / 105) * 1000),
	);
});

test("the stage advances with the node the graph is on", () => {
	const tracker = createComfyProgressTracker({ graph: TXT2IMG, workflow: "txt2img" });
	assert.equal(must(tracker.onEvent({ kind: "node-start", nodeId: "1" }), "loader").stage, "warmup");
	assert.equal(must(tracker.onEvent({ kind: "node-start", nodeId: "5" }), "encode").stage, "warmup");
	assert.equal(must(tracker.onEvent({ kind: "node-start", nodeId: "8" }), "sampler").stage, "creating");
	assert.equal(must(tracker.onEvent({ kind: "node-start", nodeId: "9" }), "decode").stage, "polishing");
	// Saving a still is still the tail of one asset; the job raises `saving`.
	assert.equal(must(tracker.onEvent({ kind: "node-start", nodeId: "10" }), "save").stage, "polishing");
});

test("an unknown node class holds the stage instead of guessing", () => {
	const graph = {
		"1": { class_type: "KSampler" },
		"2": { class_type: "SomeThirdPartyNode" },
	};
	const tracker = createComfyProgressTracker({ graph, workflow: "txt2img" });
	assert.equal(must(tracker.onEvent({ kind: "node-start", nodeId: "1" }), "sampler").stage, "creating");
	assert.equal(must(tracker.onEvent({ kind: "node-start", nodeId: "2" }), "unknown").stage, "creating");
});

test("scene milestones map onto the same five stages", () => {
	assert.equal(phaseStage("prepare"), "warmup");
	assert.equal(phaseStage("tts"), "polishing");
	assert.equal(phaseStage("musetalk"), null, "MuseTalk is removed");
	assert.equal(phaseStage("mux"), "saving");
	assert.equal(phaseStage("upload"), "saving");
	assert.equal(phaseStage("something-new"), null);
});

test("progress_state finishes nodes and follows the running one", () => {
	const tracker = createComfyProgressTracker({
		graph: TXT2IMG,
		workflow: "txt2img",
	});
	const snap = must(
		tracker.onEvent({
			kind: "state",
			nodes: [
				{ nodeId: "1", state: "finished", value: 1, max: 1 },
				{ nodeId: "3", state: "finished", value: 1, max: 1 },
				// max <= 1 is "started, no step granularity", not a one-step bar.
				{ nodeId: "8", state: "running", value: 0, max: 1 },
			],
		}),
		"progress_state",
	);
	assert.equal(snap.nodeId, "8");
	assert.equal(snap.value, null);
	assert.equal(snap.label, "Warming up the sampler");
	assert.equal(Math.round(snap.fraction * 1000), Math.round((14 / 85) * 1000));
});
