import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildFrameEdit,
	editProblems,
	extractOutputSpec,
	hasFrameOutputSpec,
	outputSpecFromJobPayload,
} from "../integrations/agentcash/shotstack-frames";

describe("extractOutputSpec", () => {
	it("reads resolution and aspectRatio", () => {
		assert.deepEqual(
			extractOutputSpec({
				output: { format: "mp4", resolution: "hd", aspectRatio: "9:16", fps: 25 },
			}),
			{ resolution: "hd", aspectRatio: "9:16" },
		);
	});

	it("prefers explicit size", () => {
		assert.deepEqual(
			extractOutputSpec({
				output: { size: { width: 720, height: 1280 } },
			}),
			{ size: { width: 720, height: 1280 } },
		);
	});

	it("returns empty for missing output", () => {
		assert.deepEqual(extractOutputSpec({}), {});
		assert.deepEqual(extractOutputSpec(null), {});
	});
});

describe("buildFrameEdit", () => {
	it("applies aspectRatio so stills are not default 16:9", () => {
		const edit = buildFrameEdit("https://example.com/v.mp4", 3.25, {
			resolution: "hd",
			aspectRatio: "9:16",
		});
		assert.deepEqual(edit.output, {
			format: "jpg",
			resolution: "hd",
			aspectRatio: "9:16",
		});
	});

	it("uses size when provided", () => {
		const edit = buildFrameEdit("https://example.com/v.mp4", 0, {
			size: { width: 720, height: 1280 },
		});
		assert.deepEqual(edit.output, {
			format: "jpg",
			size: { width: 720, height: 1280 },
		});
	});
});

describe("outputSpecFromJobPayload", () => {
	it("reads nested output from agent job payload", () => {
		const spec = outputSpecFromJobPayload({
			kind: "render",
			duration_seconds: 15,
			output: { resolution: "hd", aspectRatio: "9:16" },
		});
		assert.equal(hasFrameOutputSpec(spec), true);
		assert.equal(spec.aspectRatio, "9:16");
	});
});

describe("editProblems", () => {
	it("rejects the empty edit ShotStack answered with a 400", () => {
		const problems = editProblems({
			timeline: { tracks: [] },
			output: { format: "mp4" },
		});
		assert.equal(problems.length, 2);
		assert.match(problems.join("\n"), /at least one track/);
		assert.match(problems.join("\n"), /resolution.*size/);
	});

	it("needs a clip, not just a track", () => {
		assert.deepEqual(
			editProblems({
				timeline: { tracks: [{ clips: [] }] },
				output: { format: "mp4", size: { width: 1080, height: 1920 } },
			}),
			["edit.timeline.tracks needs at least one clip"],
		);
	});

	it("accepts a minimal valid edit", () => {
		assert.deepEqual(
			editProblems({
				timeline: {
					tracks: [{ clips: [{ asset: { type: "title" }, start: 0, length: 5 }] }],
				},
				output: { format: "mp4", resolution: "hd" },
			}),
			[],
		);
	});
});
