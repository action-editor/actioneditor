import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { liveJobWaits, readVisionPasses, readVisionPassesAndWaits } from "../lib/source/vision/enqueue";
import { visionPasses, visionProgress } from "../lib/source/vision/passes";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("a file is indexed only when every pass is done", () => {
	assert.equal(visionProgress({ index: "done", segments: "done", captions: "done" }).phase, "done");
	assert.equal(visionProgress({ index: "done", segments: "done", captions: "failed" }).phase, "partial");
	assert.equal(visionProgress({ index: "none", segments: "done", captions: "none" }).phase, "partial");
	assert.equal(visionProgress({ index: "none", segments: "none", captions: "none" }).phase, "none");
	assert.equal(visionProgress({ index: "done", segments: "running", captions: "failed" }).phase, "running");
	assert.equal(visionProgress({ index: "done", segments: "interrupted", captions: "done" }).phase, "partial");
});

test("counts what is done, and only skipped captions are forced", () => {
	const skipped = visionProgress({ index: "done", segments: "done", captions: "skipped" });
	assert.equal(skipped.phase, "partial");
	assert.equal(skipped.doneCount, 2);
	assert.equal(skipped.forceCaptions, true);
	assert.equal(visionProgress({ index: "done", segments: "done", captions: "failed" }).forceCaptions, false);
});

test("a file with no separate captions status counts two passes", () => {
	const local = visionProgress({ index: "done", segments: "done" });
	assert.equal(local.phase, "done");
	assert.equal(local.rows.length, 2);
});

test("without passes from the server the two older fields are read", () => {
	assert.deepEqual(visionPasses(null), { index: "none", segments: "none" });
	assert.deepEqual(
		visionPasses({ status: "failed", segmentStatus: "error" }),
		{ index: "failed", segments: "failed" },
	);
	const passes = { index: "done", segments: "done", captions: "skipped" } as const;
	assert.equal(visionPasses({ status: "none", segmentStatus: "none", passes }), passes);
});

function fakeDb(tables: Record<string, unknown[]>) {
	const seen: string[] = [];
	return {
		seen,
		client: {
			from(table: string) {
				seen.push(table);
				const chain: Record<string, unknown> = {};
				for (const m of ["select", "in", "eq", "order", "limit"]) chain[m] = () => chain;
				chain.then = (done: (v: unknown) => unknown) => done({ data: tables[table] ?? [], error: null });
				return chain;
			},
		} as never,
	};
}

test("a pass marked running with no live job reads as interrupted, and a live one as running", async () => {
	const rows = [
		{ provider: "Campaign", provider_file_id: "a", status: "running", moments_status: "skipped" },
		{ provider: "Campaign", provider_file_id: "b", status: "running", moments_status: "done" },
	];
	const db = fakeDb({
		source_vision_index: rows,
		mcp_jobs: [{ tool: "source_index_vision", args: { files: [{ provider: "Campaign", fileId: "b" }] } }],
	});
	const out = await readVisionPasses(db.client, [
		{ provider: "Campaign", fileId: "a" },
		{ provider: "Campaign", fileId: "b" },
		{ provider: "Campaign", fileId: "never" },
	]);
	assert.equal(out.get("Campaign::a")?.index, "interrupted");
	assert.equal(out.get("Campaign::a")?.captions, "skipped");
	assert.equal(out.get("Campaign::b")?.index, "running");
	assert.deepEqual(out.get("Campaign::never"), { index: "none", segments: "none", captions: "none" });
});

test("a running pass whose job no machine has taken says what it waits on, as the job queue does", async () => {
	const was = process.env.JOB_EXPIRY_V2;
	process.env.JOB_EXPIRY_V2 = "1";
	try {
		const old = new Date(Date.now() - 10 * 60_000).toISOString();
		const fresh = new Date(Date.now() - 5_000).toISOString();
		const file = (fileId: string) => ({ files: [{ provider: "Campaign", fileId }] });
		const jobs = [
			{ id: "j1", tool: "source_index_moments", status: "pending", created_at: old, args: file("a") },
			// Just queued: the queue says nothing for the first minute.
			{ id: "j2", tool: "source_index_moments", status: "pending", created_at: fresh, args: file("b") },
			// A machine has it.
			{ id: "j3", tool: "source_index_vision", status: "running", created_at: old, args: file("c") },
			// Parked behind a live index run: it waits on that, not on a machine.
			{ id: "j4", tool: "source_index_moments", status: "pending", created_at: old, args: { ...file("c"), __visionWait: "j3" } },
		];
		const waits = liveJobWaits(jobs);
		assert.deepEqual(waits.get("Campaign::a"), { captions: "a vision machine" });
		assert.equal(waits.get("Campaign::b"), undefined);
		assert.equal(waits.get("Campaign::c"), undefined);

		const db = fakeDb({
			source_vision_index: [
				{ provider: "Campaign", provider_file_id: "a", status: "done", moments_status: "running" },
				// Its captions are done: a job still queued for them says nothing on the file.
				{ provider: "Campaign", provider_file_id: "d", status: "running", moments_status: "done" },
			],
			mcp_jobs: [
				jobs[0],
				{ id: "j5", tool: "source_index_moments", status: "pending", created_at: old, args: file("d") },
				{ id: "j6", tool: "source_index_vision", status: "running", created_at: old, args: file("d") },
			],
		});
		const out = await readVisionPassesAndWaits(db.client, [
			{ provider: "Campaign", fileId: "a" },
			{ provider: "Campaign", fileId: "d" },
		]);
		assert.equal(out.passes.get("Campaign::a")?.captions, "running");
		assert.deepEqual(out.waits.get("Campaign::a"), { captions: "a vision machine" });
		assert.equal(out.waits.get("Campaign::d"), undefined);
	} finally {
		if (was === undefined) delete process.env.JOB_EXPIRY_V2;
		else process.env.JOB_EXPIRY_V2 = was;
	}
});

test("the status route hands the wait to the file, and the one button says it", () => {
	assert.match(read("app/api/source-vision/status/route.ts"), /waitingOn \? \{ waitingOn \} : \{\}/);
	const button = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	assert.match(button, /t\("waitingOnMachine"/);
	assert.match(button, /status\?\.waitingOn/);
});

test("settled files never read the job table", async () => {
	const db = fakeDb({ source_vision_index: [{ provider: "Campaign", provider_file_id: "a", status: "done", moments_status: "done" }] });
	await readVisionPasses(db.client, [{ provider: "Campaign", fileId: "a" }]);
	assert.ok(!db.seen.includes("mcp_jobs"));
});

test("selecting, adding, uploading and recording a file start no index", () => {
	for (const path of [
		"app/api/upload-link/complete/route.ts",
		"app/api/recorder/complete/route.ts",
		"lib/mcp/tools/pipelines.ts",
		"lib/mcp/tools/sources.ts",
	]) {
		assert.doesNotMatch(read(path), /enqueueSourceVisionIndex/, path);
	}
	for (const path of [
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
		"packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx",
		"packages/actioneditor-editor/editor/VisionWorkbench.tsx",
	]) {
		assert.doesNotMatch(read(path), /enqueueSourceVision\b/, path);
	}
	assert.match(read("packages/actioneditor-editor/editor/VisionIndexControl.tsx"), /enqueueSourceVision\(/);
	// The Reframe tab's button asks for the who-is-talking pass alone, and only on a press.
	const reframe = read("packages/actioneditor-editor/editor/VisionReframe.tsx");
	assert.equal(reframe.match(/enqueueSourceVision\(/g)?.length, 1);
	assert.match(reframe, /enqueueSourceVision\(\{ files: \[file\], speakers: "only" \}\)/);
});

test("captions are only forced when the request says so", () => {
	assert.match(read("app/api/source-vision/index/route.ts"), /body\.captions === "force" \? \{ captions: "force" as const \} : \{\}/);
});

test("a press that started nothing counts down no credit", () => {
	const route = read("app/api/source-vision/index/route.ts");
	assert.match(route, /const started = out\.available && \(out\.status === "running" \|\| out\.status === "done"\);/);
	assert.match(route, /return started \? withTrialNote\(request, Response\.json\(out\)\) : Response\.json\(out\);/);
});

test("the Finish indexing control calls a pass whose download was declined not run, not failed", () => {
	const control = read("packages/actioneditor-editor/editor/VisionIndexControl.tsx");
	assert.match(control, /const declinedLocal = localNote !== null && downloadConsentDeclined\(new Error\(localNote\)\) === true;/);
	assert.match(control, /row\.state !== "failed" \? row\.state : stoppedLocal \? "stopped" : declinedLocal \? "none" : row\.state/);
});
