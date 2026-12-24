/**
 * A person's own cloud machine runs the video index and who-is-talking for its owner when the
 * press asks for it by name, or when the site has nowhere else to run it
 * (lib/fleet/own-machine-index.ts). A
 * shared light box never takes one. Scene captions go with the rest.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const now = Date.now();
const STAMPED = { __ownMachineIndex: true, __workerOnly: true, __sidecarJob: true, __instanceId: "hfspace-u1", __editorVision: "hfspace-u1", __editorVisionAt: now };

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

async function seated(m: never, userId: string, tool: string, args: Record<string, unknown>): Promise<boolean> {
	const { assignForInstance } = await import("../lib/fleet/scheduler");
	const job = { id: "v1", userId, tool, args: { files: [{ provider: "HighLevel", fileId: "f" }], ...args }, createdAt: now };
	const out = assignForInstance({
		instanceId: (m as { instanceId: string }).instanceId,
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [job as never],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	return [...out.users, ...out.backgroundUsers].some((u) => u.userId === userId);
}

test("only the index tools, and only with the arg, count as sent to the person's own machine", async () => {
	const { isOwnMachineIndexJob, OWN_MACHINE_INDEX_TOOLS } = await import("../lib/fleet/own-machine-index");
	assert.deepEqual([...OWN_MACHINE_INDEX_TOOLS], ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]);
	for (const tool of OWN_MACHINE_INDEX_TOOLS) {
		assert.equal(isOwnMachineIndexJob(tool, { __ownMachineIndex: true }), true, tool);
		assert.equal(isOwnMachineIndexJob(tool, {}), false, `${tool} without the arg`);
	}
	assert.equal(isOwnMachineIndexJob("media_understand", { __ownMachineIndex: true }), false, "only the index passes");
});

test("the owner's CPU Space is seated for a job stamped for it; an unstamped one never reaches it", async () => {
	for (const tool of ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]) {
		assert.equal(await seated(machine({}), "u1", tool, STAMPED), true, tool);
		assert.equal(await seated(machine({}), "u1", tool, { __sidecarJob: true }), false, `${tool} not sent by name`);
	}
});

test("a light machine is among the job's runners only when it was sent there by name", async () => {
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	for (const tool of ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]) {
		assert.ok(runnerKindsFor(tool, STAMPED).includes("box_chrome_light"), tool);
		assert.ok(!runnerKindsFor(tool, STAMPED).includes("tab"), `${tool}: never a tab`);
		assert.ok(!runnerKindsFor(tool, { __sidecarJob: true }).includes("box_chrome_light"), `${tool} unasked`);
		assert.ok(!runnerKindsFor(tool, {}).includes("box_chrome_light"), `${tool} plain`);
	}
});

test("an owned light Space scans for the index tools; a shared light box does not", async () => {
	const { pendingScansForMachine } = await import("../lib/fleet/pending-scan");
	const light = { imageTag: "browser-editor", imageFamily: "browser-editor", llmTier: "gemma270m" } as never;
	const lists = (owned: boolean) =>
		pendingScansForMachine(light, { userOwned: owned }).flatMap((s) => (s.kind === "tools" ? [...s.tools] : []));
	for (const tool of ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]) {
		assert.ok(lists(true).includes(tool), tool);
		assert.ok(!lists(false).includes(tool), `${tool} on a shared light box`);
	}
});

test("the press, the hold and the relay carry it to the machine, and nothing else changes", () => {
	const route = readFileSync("app/api/source-vision/index/route.ts", "utf8");
	assert.match(route, /const ownMachine = body\.ownMachine === true;/);
	assert.match(route, /if \(ownMachine && !\(await hasOwnCloud\(supabase, userId\)\.catch\(\(\) => false\)\)\) \{/);
	assert.match(route, /trial: !ownMachine && /);
	const enqueue = readFileSync("lib/source/vision/enqueue.ts", "utf8");
	assert.match(enqueue, /const tabOnly = opts\.ownMachine \? \{ \[OWN_MACHINE_INDEX_ARG\]: true \} : opts\.browserOnly \? \{ __tabOnly: true \} : \{\};/);
	// Scene captions go to the machine with the rest.
	assert.doesNotMatch(enqueue, /opts\.speakersOnly \|\| opts\.ownMachine/);
	assert.equal(enqueue.match(/!opts\.ownMachine && !opts\.browserOnly && !isContainerFallbackEnabled\(\)/g)?.length, 3);
	// A press the site would refuse goes to the person's own machine, after the tab had its turn.
	assert.match(
		enqueue,
		/opts = \{ \.\.\.opts, browserOnly: true \};\s*\}[\s\S]{0,400}?if \(!opts\.ownMachine && !opts\.browserOnly && !isContainerFallbackEnabled\(\) && \(await hasOwnCloud\(opts\.supabase, opts\.userId\)\.catch\(\(\) => false\)\)\) \{\s*opts = \{ \.\.\.opts, ownMachine: true, trial: false \};/,
	);
	const ownCloud = readFileSync("lib/fleet/own-cloud.ts", "utf8");
	assert.match(ownCloud, /const ownIndex = \(kind === "box_chrome" \|\| kind === "box_chrome_light"\) && isOwnMachineIndexJob\(opts\.tool, opts\.args\);/);
	assert.match(ownCloud, /if \(ownIndex\) Object\.assign\(held, \{ \[EDITOR_VISION_STAMP\]: picked\.conn\.instanceId, \[EDITOR_VISION_STAMP_AT\]: now \}\);/);
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	assert.match(relay, /if \(isOwnMachineIndexJob\(opts\.tool, opts\.args\)\) \{\s*return enqueueForWorker\(supabase, \{ \.\.\.opts, args: \{ \.\.\.opts\.args, __workerOnly: true \} \}, "own-machine-index"\);/);
	const liveness = readFileSync("lib/fleet/lane-liveness.ts", "utf8");
	assert.match(liveness, /return isOwnCloudProvider\(machine\.provider\) && isOwnMachineIndexJob\(tool, args\);/);
});
