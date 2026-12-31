/**
 * A person's own CPU Space transcribes their files: its page loads Whisper as a tab does, so the
 * light tier runs it, for its owner only. A stalled transcription's retry is held for that machine
 * as a new job is (it resumes from the saved chunks there), and a transcription may be retried
 * three times, since each retry starts where the last page stopped.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const now = Date.now();

function machine(over: Record<string, unknown>) {
	return {
		instanceId: "hfspace-u1",
		provider: "hf_space",
		providerServerId: null,
		status: "ready",
		enabled: true,
		controlUrl: "https://space.example",
		controlToken: "t",
		maxContexts: 1,
		gpuMode: "chrome",
		contexts: 0,
		lastSeenAt: now,
		priceUsdPerHour: 0,
		gpuModel: null,
		gpuArch: null,
		gpuCount: 0,
		vramGb: 0,
		cpuCores: 2,
		cpuModel: null,
		countryCode: null,
		features: { llm_gemma270m: "pass", render_export: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: now,
		commissionSeconds: 0,
		spot: false,
		imageTag: "browser-editor",
		imageFamily: "browser-editor",
		llmTier: "gemma270m",
		dedicatedUserId: "u1",
		appVersion: null,
		notes: null,
		...over,
	} as never;
}

async function seated(m: never, userId: string): Promise<boolean> {
	const { assignForInstance } = await import("../lib/fleet/scheduler");
	const job = { id: "t1", userId, tool: "source_transcribe", args: { fileId: "f", __workerOnly: true }, createdAt: now };
	const out = assignForInstance({
		instanceId: (m as { instanceId: string }).instanceId,
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [job as never],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	return [...out.users, ...out.backgroundUsers].some((u) => u.userId === userId);
}

test("the owner's CPU Space takes their transcription; nobody else's, and our shared light boxes take none", async () => {
	assert.equal(await seated(machine({}), "u1"), true);
	assert.equal(await seated(machine({}), "u2"), false, "another person's transcript never reaches someone's Space");
	assert.equal(
		await seated(machine({ instanceId: "salad-light", provider: "salad", dedicatedUserId: null }), "u1"),
		false,
		"a shared light box still does not transcribe",
	);
});

test("an owned light Space scans for transcription; a shared light box does not", async () => {
	const { pendingScansForMachine } = await import("../lib/fleet/pending-scan");
	const { SALAD_TRANSCRIBE_TOOLS } = await import("../lib/fleet/transcribe-replica");
	const light = { imageTag: "browser-editor", imageFamily: "browser-editor", llmTier: "gemma270m" } as never;
	const lists = (owned: boolean) =>
		pendingScansForMachine(light, { userOwned: owned }).flatMap((s) => (s.kind === "tools" ? [...s.tools] : []));
	for (const tool of SALAD_TRANSCRIBE_TOOLS) assert.ok(lists(true).includes(tool), tool);
	assert.ok(!lists(false).includes("source_transcribe"));
});

test("a transcription gets three resuming retries; other stalls keep one", async () => {
	const { stallRetryCap, TRANSCRIBE_MAX_RETRIES } = await import("../lib/mcp/job-staleness");
	assert.equal(TRANSCRIBE_MAX_RETRIES, 3);
	assert.equal(stallRetryCap("source_transcribe", false), 3);
	assert.equal(stallRetryCap("clip_generate_ideas", false), 1);
});

test("a retry is held for the person's own machine, and the hold covers a transcript on a light Space", () => {
	const staleness = readFileSync("lib/mcp/job-staleness.ts", "utf8");
	assert.match(staleness, /holdForOwnCloud\(supabase as never, \{ userId: row\.user_id, tool: row\.tool, args: workerArgs \}\)/);
	assert.match(staleness, /args: tabArgs \?\? held\?\.args \?\? workerArgs/);
	assert.match(staleness, /offerJob\(\{ id: retryId, tool: row\.tool, userId: row\.user_id, args: held\?\.args \?\? retryArgs \}\)/);
	assert.match(staleness, /holdForOwnCloud\(supabase as never, \{ userId, tool: String\(j\.tool \?\? ""\), args: retryArgs \}\)/);
	const ownCloud = readFileSync("lib/fleet/own-cloud.ts", "utf8");
	assert.match(ownCloud, /const ownTranscript = kind === "box_chrome_light" && isSaladTranscribeTool\(opts\.tool\);/);
	assert.match(ownCloud, /keyedPage \|\|\s*ownTranscript \|\|/);
});

test("a publish mid-job, or a job with nothing to work with, does not count toward holding a machine's lane", async () => {
	const { failureCountsAgainstMachine } = await import("../lib/fleet/lane-holds");
	assert.equal(
		failureCountsAgainstMachine(
			"page.evaluate: TypeError: Failed to fetch dynamically imported module: https://site.example/assets/clip-ideas-browser-run-C4pCZdoa.js",
		),
		false,
	);
	assert.equal(failureCountsAgainstMachine("page.evaluate: Execution context was destroyed, most likely because of a navigation."), false);
	const itsOwnFault = ["Translation came back empty.", "page.evaluate: Error: This file has no speech, and its scenes have not been read yet. Open it in Action Editor and read its scenes, then run this step again."];
	for (const error of itsOwnFault) assert.equal(failureCountsAgainstMachine(error), false, error);
	assert.equal(failureCountsAgainstMachine("Whisper ran out of memory"), true);
	assert.equal(failureCountsAgainstMachine(null), true);
	const route = readFileSync("app/api/worker/jobs/route.ts", "utf8");
	assert.match(route, /countsAgainstMachine &&\s*caller &&\s*checkInRunner\(caller\) === "machine"/);
});
