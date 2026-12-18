import assert from "node:assert/strict";
import { test } from "node:test";
import { partitionVisionSidecars } from "../workers/ai-image-video/src/vision-queue.mjs";

test("a chrome edit leaves GPU vision pending and still runs the CPU index", () => {
	const jobs = [
		{ tool: "media_understand", jobId: "u" },
		{ tool: "source_index_segments", jobId: "s" },
		{ tool: "source_index_vision", jobId: "f" },
		{ tool: "set_generate_room", jobId: "g" },
	];
	const { wait, run } = partitionVisionSidecars(jobs, 1);
	assert.deepEqual(
		wait.map((j) => j.tool),
		["media_understand", "source_index_segments"],
	);
	assert.deepEqual(
		run.map((j) => j.tool),
		["source_index_vision", "set_generate_room"],
	);
});

test("an idle chrome pool lets the vision job run", () => {
	const jobs = [
		{ tool: "queue_qc_render", jobId: "q" },
		{ tool: "source_search_vision", jobId: "find" },
	];
	const { wait, run } = partitionVisionSidecars(jobs, 0);
	assert.equal(wait.length, 0);
	assert.equal(run.length, 2);
});
