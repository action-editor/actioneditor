import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_NUDENET_CONFIDENCE,
	mapNsfwScore,
	NSFW_MARK_CONFIDENCE,
	NSFW_MODEL,
	NUDENET_CLOUD_LEVELS,
	NUDENET_LEVELS,
	NUDENET_SIDE,
	normalizeNudenetLevel,
	nsfwCropOffsets,
	nsfwProbability,
	nsfwResizeSize,
	nudenetInputTensor,
} from "../lib/vision/nudenet-policy";

const SCORES = [0, 0.2, 0.54, 0.69, 0.7, 0.85, 0.899, 0.9, 0.97, 1];

test("the score policy: fail at the floor, mark nsfw from the mark, strict fails what is marked", () => {
	assert.equal(DEFAULT_NUDENET_CONFIDENCE, 0.9);
	assert.equal(NSFW_MARK_CONFIDENCE, 0.7);
	const clean = mapNsfwScore(0.2);
	assert.deepEqual([clean.pass, clean.nsfw, clean.kind, clean.issues], [true, false, null, []]);
	const suggestive = mapNsfwScore(0.8);
	assert.deepEqual([suggestive.pass, suggestive.nsfw, suggestive.kind], [true, true, null]);
	const explicit = mapNsfwScore(0.95);
	assert.deepEqual([explicit.pass, explicit.nsfw, explicit.kind], [false, true, "nudity"]);
	assert.deepEqual(explicit.issues, ["NSFW (0.95)"]);
	assert.deepEqual(explicit.detections, [{ label: "NSFW", score: 0.95 }]);
	assert.equal(explicit.hasFace, false, "the classifier finds no faces");
	const strict = mapNsfwScore(0.8, { strict: true });
	assert.deepEqual([strict.pass, strict.kind], [false, "nudity"]);
	assert.equal(mapNsfwScore(0.6, { strict: true }).pass, true, "below the mark passes even under strict");
	assert.equal(mapNsfwScore(Number.NaN).pass, true);
	assert.equal(mapNsfwScore(0.5, { confidence: 0.5 }).pass, false, "the caller's floor wins");
});

test("worker nudenet.mjs stays in lockstep with lib/vision/nudenet-policy.ts", async () => {
	const worker = await import("../workers/ai-image-video/src/nudenet.mjs");
	assert.deepEqual({ ...worker.NSFW_MODEL }, { ...NSFW_MODEL });
	assert.equal(worker.NUDENET_SIDE, NUDENET_SIDE);
	assert.equal(worker.DEFAULT_NUDENET_CONFIDENCE, DEFAULT_NUDENET_CONFIDENCE);
	assert.equal(worker.NSFW_MARK_CONFIDENCE, NSFW_MARK_CONFIDENCE);
	for (const s of SCORES) {
		for (const strict of [false, true]) {
			assert.deepEqual(worker.mapNsfwScore(s, { strict }), mapNsfwScore(s, { strict }), `${s} strict=${strict}`);
		}
	}
	for (const [w, h] of [[1920, 1080], [1080, 1920], [500, 500], [4000, 1000], [383, 200]]) {
		assert.deepEqual(worker.nsfwResizeSize(w, h), nsfwResizeSize(w, h));
	}
	const rgb = new Uint8Array(683 * 384 * 3).map((_, i) => (i * 7) % 256);
	for (const off of nsfwCropOffsets(683, 384)) {
		assert.deepEqual(worker.nudenetInputTensor(rgb, 683, 384, 3, off), nudenetInputTensor(rgb, 683, 384, 3, off));
	}
	assert.equal(worker.nsfwProbability([2, 0]), nsfwProbability([2, 0]));
});

test("the model is pinned: ICIJ's ONNX of Marqo/nsfw-image-detection-384 at a commit, by size and sha256", () => {
	assert.equal(NSFW_MODEL.repo, "ICIJ/nsfw-image-detection-384-onnx");
	assert.match(NSFW_MODEL.revision, /^[0-9a-f]{40}$/);
	assert.equal(NSFW_MODEL.bytes, 22_450_955);
	assert.match(NSFW_MODEL.sha256, /^[0-9a-f]{64}$/);
});

test("logits are [NSFW, SFW]: the score is softmax of index 0", () => {
	assert.equal(nsfwProbability([0, 0]), 0.5);
	assert.ok(nsfwProbability([3, -3]) > 0.99);
	assert.ok(nsfwProbability([-3, 3]) < 0.01);
	assert.ok(Math.abs(nsfwProbability([1000, 999]) - 1 / (1 + Math.exp(-1))) < 1e-9, "stable for large logits");
});

test("frames: short side 384, long side capped at twice that, read as one crop or two at both ends", () => {
	assert.deepEqual(nsfwResizeSize(1920, 1080), { width: 683, height: 384 });
	assert.deepEqual(nsfwResizeSize(1080, 1920), { width: 384, height: 683 });
	assert.deepEqual(nsfwResizeSize(512, 512), { width: 384, height: 384 });
	assert.deepEqual(nsfwResizeSize(4000, 1000), { width: 768, height: 384 }, "squeezed past 2:1");
	assert.deepEqual(nsfwCropOffsets(384, 384), [0]);
	assert.deepEqual(nsfwCropOffsets(683, 384), [0, 299]);
	assert.deepEqual(nsfwCropOffsets(384, 683), [0, 299]);
});

test("the input tensor: NCHW, RGB, (v/255 - 0.5)/0.5, alpha dropped, the crop taken at its offset", () => {
	const w = 400;
	const h = NUDENET_SIDE;
	const rgba = new Uint8ClampedArray(w * h * 4);
	const put = (x: number, y: number, r: number, g: number, b: number) => {
		const i = (y * w + x) * 4;
		rgba[i] = r;
		rgba[i + 1] = g;
		rgba[i + 2] = b;
		rgba[i + 3] = 7;
	};
	put(0, 0, 255, 0, 51);
	put(16, 0, 0, 255, 127.5);
	const n = NUDENET_SIDE * NUDENET_SIDE;
	const first = nudenetInputTensor(rgba, w, h, 4, 0);
	assert.equal(first.length, 3 * n);
	assert.equal(first[0], 1);
	assert.equal(first[n], -1);
	assert.ok(Math.abs(first[2 * n] - (51 / 127.5 - 1)) < 1e-6);
	const second = nudenetInputTensor(rgba, w, h, 4, 16);
	assert.equal(second[0], -1, "the second crop starts 16 pixels in");
	assert.equal(second[n], 1);
	const tall = new Uint8Array(NUDENET_SIDE * 400 * 3);
	tall[(10 * NUDENET_SIDE) * 3] = 255;
	assert.equal(nudenetInputTensor(tall, NUDENET_SIDE, 400, 3, 10)[0], 1, "a portrait frame crops down its height");
});

test("levels: off only where allowed, unknown is the default, the cloud offers default and strict", () => {
	assert.deepEqual([...NUDENET_LEVELS], ["off", "default", "strict"]);
	assert.deepEqual([...NUDENET_CLOUD_LEVELS], ["default", "strict"]);
	assert.equal(normalizeNudenetLevel("off", { allowOff: true }), "off");
	assert.equal(normalizeNudenetLevel("off", { allowOff: false }), "default");
	assert.equal(normalizeNudenetLevel("strict", { allowOff: false }), "strict");
	assert.equal(normalizeNudenetLevel("loose", { allowOff: true }), "default");
	assert.equal(normalizeNudenetLevel(undefined, { allowOff: true }), "default");
});

test("a box without the model skips the check and says so", async () => {
	const worker = await import("../workers/ai-image-video/src/nudenet.mjs");
	const saved = process.env.NUDENET_ONNX;
	process.env.NUDENET_ONNX = "/nonexistent/model.onnx";
	try {
		assert.equal(worker.nudenetReady(), false);
		const v = await worker.detectNudenetJpeg(new Uint8Array([1, 2, 3]));
		assert.equal(v.pass, true);
		assert.equal((v as { skipped?: string }).skipped, "nudenet-missing");
	} finally {
		if (saved === undefined) delete process.env.NUDENET_ONNX;
		else process.env.NUDENET_ONNX = saved;
	}
});

test("gate-still: hasFace comes from YuNet; no answer from it never rejects for no-face", async () => {
	const gate = await import("../workers/ai-image-video/src/gate-still.mjs");
	assert.equal(await gate.stillHasFace(new Uint8Array(), { ready: () => false }), null);
	const frame = { data: new Uint8Array(12), width: 2, height: 2 };
	const deps = (run: unknown) => ({ ready: () => true, decode: async () => frame, detect: async () => run });
	assert.equal(await gate.stillHasFace(new Uint8Array(), deps({ ok: true, boxes: [{}] })), true);
	assert.equal(await gate.stillHasFace(new Uint8Array(), deps({ ok: true, boxes: [] })), false);
	assert.equal(await gate.stillHasFace(new Uint8Array(), deps({ ok: false, boxes: [] })), null);
	const saved = process.env.NUDENET_ONNX;
	process.env.NUDENET_ONNX = "/nonexistent/model.onnx";
	try {
		const noFace = await gate.gateGeneratedStill(new Uint8Array(), { hasFace: async () => false });
		assert.equal(noFace.reason, "no-face");
		const unknown = await gate.gateGeneratedStill(new Uint8Array(), { hasFace: async () => null });
		assert.deepEqual([unknown.keep, unknown.hasFace, unknown.useAsReference], [true, false, false]);
		const face = await gate.gateGeneratedStill(new Uint8Array(), { hasFace: async () => true });
		assert.deepEqual([face.keep, face.hasFace, face.useAsReference], [true, true, true]);
	} finally {
		if (saved === undefined) delete process.env.NUDENET_ONNX;
		else process.env.NUDENET_ONNX = saved;
	}
});
