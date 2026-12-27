/**
 * A person's own CPU Space runs their clip ideas and social copy when their own
 * AI key answers them: the page sends each prompt through a one-job pass, so
 * the Space's light tier needs no model. Only the owner's jobs, never anyone
 * else's; our boxes keep needing the 9B for these.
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
		gpuMode: "idle",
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

type Job = { id: string; userId: string; tool: string; args: Record<string, unknown>; createdAt: number; ownKeyAnswers?: boolean };

async function handed(m: never, j: Job): Promise<boolean> {
	const { assignForInstance } = await import("../lib/fleet/scheduler");
	const out = assignForInstance({
		instanceId: (m as { instanceId: string }).instanceId,
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [j],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	return out.comfyJobs.some((c) => c.jobId === j.id);
}

const job = (id: string, userId: string, ownKeyAnswers?: boolean, tool = "clip_generate_ideas"): Job => ({
	id,
	userId,
	tool,
	args: { fileId: "f", __workerOnly: true },
	createdAt: now,
	...(ownKeyAnswers ? { ownKeyAnswers } : {}),
});

test("the owner's CPU Space takes their own-key clip ideas and social copy, not a job no key answers", async () => {
	const space = machine({});
	assert.equal(await handed(space, job("mine", "u1", true)), true);
	assert.equal(await handed(space, job("mine-copy", "u1", true, "generate_social_meta")), true);
	assert.equal(await handed(space, job("plain", "u1")), false, "with no key the 9B is needed");
});

test("someone else's own-key job never reaches a person's Space", async () => {
	assert.equal(await handed(machine({}), job("theirs", "u2", true)), false);
	// An owner-less Space row receives nothing either.
	assert.equal(await handed(machine({ dedicatedUserId: null }), job("orphan", "u1", true)), false);
});

test("our own light boxes do not take own-key jobs: only the person's own machine does", async () => {
	const fleetBox = machine({ instanceId: "salad-light-1", provider: "salad", dedicatedUserId: null });
	assert.equal(await handed(fleetBox, job("fleet", "u1", true)), false);
});

test("the gate names the jobs a person's own key answers, apart from a workflow's key", async () => {
	const { splitFleetJobs } = await import("../lib/fleet/entitlement-gate");
	const keyed = job("k", "u1");
	const plain = job("p", "u1");
	const out = await splitFleetJobs(
		[keyed, plain],
		{ instanceId: "hfspace-u1", dedicatedUserId: "u1" },
		async () => true,
		async () => false,
		() => false,
		async (jobs) => ({ offered: jobs, keyed: new Set([keyed]) }),
	);
	assert.deepEqual([...out.ownKeyed], [keyed]);
	assert.ok(out.allowed.includes(plain));
});

test("the pending route marks own-key jobs, and a light Space holds them only for its owner's key", () => {
	const pending = readFileSync("app/api/worker/pending/route.ts", "utf8");
	assert.match(pending, /gate\.ownKeyed\.has\(job\) \? \{ \.\.\.job, ownKeyAnswers: true \}/);
	const ownCloud = readFileSync("lib/fleet/own-cloud.ts", "utf8");
	assert.match(ownCloud, /kind === "box_chrome_light" &&\s*\(await ownKeyAnswersTool\(supabase as never, opts\.userId, opts\.tool\)\)/);
	const scheduler = readFileSync("lib/fleet/scheduler.ts", "utf8");
	assert.match(scheduler, /isUserOwnedMachine\(machine\) && !!machine\.dedicatedUserId && machine\.dedicatedUserId === job\.userId/);
});
