import { createRequire } from "node:module";
/**
 * The fleet gate in /api/worker/pending: unpaid jobs stay off shared boxes
 * unless ENTITLEMENTS_ENFORCE=0 (shadow mode), where they are only logged.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
	gateFleetJobs,
	gateFleetUsers,
	refusedJobError,
	splitFleetJobs,
	tabCanRun,
} from "../lib/fleet/entitlement-gate";
import type { Feature } from "../lib/plan/grants";

const require = createRequire(import.meta.url);

const pool = { instanceId: "clore-1", dedicatedUserId: null };

/** No account has trial credits left. */
const noTrial = async () => false;

/** Coverage from a table: user → features, plus pipeline → owner. */
function coverage(
	features: Record<string, Feature[]>,
	pipelineOwners: Record<string, string> = {},
) {
	const calls: Array<{ userId: string; feature: Feature; pipelineId: string | null }> = [];
	const check = async (
		userId: string,
		feature: Feature,
		opts: { pipelineId?: string | null; projectId?: string | null } = {},
	) => {
		calls.push({ userId, feature, pipelineId: opts.pipelineId ?? null });
		if (features[userId]?.includes(feature)) return true;
		const owner = opts.pipelineId ? pipelineOwners[opts.pipelineId] : undefined;
		return Boolean(owner && features[owner]?.includes(feature));
	};
	return { check, calls };
}

const job = (id: string, userId: string, tool: string, args: Record<string, unknown> = {}) => ({
	id,
	userId,
	tool,
	args,
});

// Unset now means enforced: "0" is shadow mode.
process.env.ENTITLEMENTS_ENFORCE = "0";
afterEach(() => {
	process.env.ENTITLEMENTS_ENFORCE = "0";
});

test("shadow mode hands every job on, paid or not", async () => {
	const { check } = coverage({});
	const jobs = [job("a", "free", "source_transcribe"), job("b", "free", "editor_compose_image")];
	assert.deepEqual(await gateFleetJobs(jobs, pool, check, noTrial), jobs);
});

test("enforced: Free gets nothing, Starter gets cloud compute but not Comfy", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check } = coverage({ starter: ["cloud_compute"], ai: ["cloud_compute", "comfy"] });
	const jobs = [
		job("1", "free", "source_transcribe"),
		job("2", "starter", "source_transcribe"),
		job("3", "starter", "editor_compose_image"),
		job("4", "ai", "editor_compose_image"),
	];
	const kept = await gateFleetJobs(jobs, pool, check, noTrial);
	assert.deepEqual(
		kept.map((j) => j.id),
		["2", "4"],
	);
});

test("enforced: the owner's own GPU machine or dedicated box runs their jobs on Free", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check, calls } = coverage({});
	const own = { instanceId: "gpu-aws-free", dedicatedUserId: "free" };
	const jobs = [job("1", "free", "source_transcribe"), job("2", "other", "source_transcribe")];
	const kept = await gateFleetJobs(jobs, own, check, noTrial);
	assert.deepEqual(
		kept.map((j) => j.id),
		["1"],
	);
	assert.ok(!calls.some((c) => c.userId === "free"), "no entitlement read for the owner's own box");
});

test("enforced: a free member's job in a paid owner's pipeline is covered", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check } = coverage({ owner: ["cloud_compute"] }, { "pipe-1": "owner" });
	const jobs = [
		job("1", "member", "generate_run", { pipelineId: "pipe-1" }),
		job("2", "member", "generate_run", { pipelineId: "pipe-2" }),
	];
	const kept = await gateFleetJobs(jobs, pool, check, noTrial);
	assert.deepEqual(
		kept.map((j) => j.id),
		["1"],
	);
});

test("enforced: an entitlement read that fails lets the job through", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const failing = async () => {
		throw new Error("503");
	};
	const jobs = [job("1", "paid", "source_transcribe")];
	assert.deepEqual(await gateFleetJobs(jobs, pool, failing), jobs);
});

test("enforced: worker editor sessions open only for users with cloud compute", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check } = coverage({ starter: ["cloud_compute"] });
	const rows = [
		{ userId: "free", pipelineId: null },
		{ userId: "starter", pipelineId: null },
	];
	const kept = await gateFleetUsers(rows, pool, check);
	assert.deepEqual(
		kept.map((r) => r.userId),
		["starter"],
	);
});

test("enforced: a refused Comfy job fails at once; a refused tab job waits for the tab", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check } = coverage({});
	const { refused } = await splitFleetJobs(
		[job("c", "free", "editor_compose_image"), job("t", "free", "source_transcribe")],
		pool,
		check,
		noTrial,
	);
	assert.deepEqual(
		refused.map((r) => [r.job.id, tabCanRun(r.job.tool, r.job.args)]),
		[
			["c", false],
			["t", true],
		],
	);
	assert.equal(tabCanRun("source_transcribe", { __workerOnly: true }), false);
	assert.equal(tabCanRun("media_understand", {}), false);
	assert.match(refusedJobError("comfy"), /^upgrade_required:comfy: /);
});

test("shadow mode refuses nothing", async () => {
	const { check } = coverage({});
	const { allowed, refused } = await splitFleetJobs([job("c", "free", "editor_compose_image")], pool, check, noTrial);
	assert.equal(allowed.length, 1);
	assert.equal(refused.length, 0);
});

test("enforced: our own trend polling is never charged to the account it borrows", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check } = coverage({});
	const jobs = [job("p", "free", "trend_poll", { __workerOnly: true })];
	assert.deepEqual(await gateFleetJobs(jobs, pool, check, noTrial), jobs);
});

test("enforced: a Free account's trial credit lets a refused job through", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check } = coverage({});
	const asked: string[] = [];
	const trial = async (j: { id?: string }) => {
		asked.push(j.id ?? "");
		return j.id === "t1";
	};
	const jobs = [job("t1", "free", "source_transcribe", { fileId: "f1" }), job("t2", "free", "source_transcribe", { fileId: "f2" })];
	const kept = await gateFleetJobs(jobs, pool, check, trial);
	assert.deepEqual(
		kept.map((j) => j.id),
		["t1"],
	);
	// Covered once, it is not asked again on the next poll.
	await gateFleetJobs(jobs, pool, check, trial);
	assert.deepEqual(asked, ["t1", "t2", "t2"]);
});

test("shadow mode never spends trial credits", async () => {
	const { check } = coverage({});
	let spent = 0;
	const trial = async () => {
		spent++;
		return true;
	};
	await gateFleetJobs([job("s1", "free", "source_transcribe", { fileId: "f" })], pool, check, trial);
	assert.equal(spent, 0);
});

test("a job the owner's own GPU machine takes is left for it: not handed on, not refused, no credit spent", async () => {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	const { check } = coverage({});
	let spent = 0;
	const trial = async () => {
		spent += 1;
		return true;
	};
	const { ownMachineTakes } = await import("../lib/fleet/own-gpu");
	const now = Date.now();
	const aws = {
		instanceId: "gpu-aws-free-gpu",
		provider: "own_gpu",
		imageTag: "own-gpu",
		dedicatedUserId: "free",
		enabled: true,
		status: "ready",
		lastSeenAt: now,
	} as Parameters<typeof ownMachineTakes>[0][number];
	const jobs = [job("img", "free", "editor_generate_image", { provider: "comfy" }), job("other", "someone", "editor_generate_image", { provider: "comfy" })];
	const takes = (j: (typeof jobs)[number]) => ownMachineTakes([aws], j, pool.instanceId, now);
	const split = await splitFleetJobs(jobs, pool, check, trial, takes);
	assert.deepEqual(split.allowed.map((j) => j.id), ["other"]);
	assert.deepEqual(split.refused, []);
	assert.equal(spent, 1, "only the other account's job asked for a credit");
	// The machine itself is handed it, on a Free plan, with no credit.
	const own = await splitFleetJobs(jobs.slice(0, 1), { instanceId: aws.instanceId, dedicatedUserId: "free" }, check, trial, (j) => ownMachineTakes([aws], j, aws.instanceId, now));
	assert.deepEqual(own.allowed.map((j) => j.id), ["img"]);
	// A machine that stopped heartbeating no longer holds the job back.
	assert.equal(ownMachineTakes([{ ...aws, lastSeenAt: now - 60 * 60_000 }], jobs[0], pool.instanceId, now), false);
	// Transcription is not a machine job.
	assert.equal(ownMachineTakes([aws], job("t", "free", "source_transcribe"), pool.instanceId, now), false);
});

test("both claim paths pass the owner's-machine rule to the gate", () => {
	const read = (p: string) => require("node:fs").readFileSync(p, "utf8") as string;
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /const gate = \(jobs: PendingJob\[\]\) =>\s*splitFleetJobs\(jobsForInstance\(jobs, instanceId, \{ now \}\), machine, undefined, undefined, \(job\) => ownMachineTakes\(fleet, job, machine\.instanceId, now\)\);/);
	assert.match(pending, /Promise\.all\(\[gate\(interactiveJobs\), gate\(backgroundJobs\)\]\)/);
	assert.match(read("lib/fleet/claim-v2.ts"), /\(job\) => ownMachineTakes\(ctx\.machines, job, ctx\.machine\.instanceId, now\)/);
});
