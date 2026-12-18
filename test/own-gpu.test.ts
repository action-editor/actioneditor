/**
 * A buyer's AWS Marketplace GPU machine links to their Action Editor account
 * with an API key (any plan). It is its own provider, "own_gpu", and runs only
 * its owner's image, video and compare jobs (lib/fleet/own-gpu.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	isOwnGpuInstanceId,
	OWN_GPU_IMAGE_TAG,
	OWN_GPU_PROVIDER,
	ownGpuInstanceId,
	ownGpuMachineUp,
	ownGpuTakes,
	ownGpuTakesComfy,
	ownGpuTakesCompare,
	ownMachineTakes,
} from "../lib/fleet/own-gpu";
import { runnerKindForMachine as laneKind } from "../lib/fleet/lane-liveness";
import { pendingScansForMachine } from "../lib/fleet/pending-scan";
import { runnerKindForMachine, runnerKindsFor } from "../lib/mcp/job-lanes";

const now = Date.now();
const mine = {
	instanceId: "gpu-aws-owner-1-i-0abc",
	provider: OWN_GPU_PROVIDER,
	imageTag: OWN_GPU_IMAGE_TAG,
	dedicatedUserId: "owner-1",
	enabled: true,
	status: "ready" as const,
	lastSeenAt: now,
	features: {},
};

test("an own GPU machine's worker id has its own prefix", () => {
	const id = ownGpuInstanceId("user-1", "i-0abc123DEF456");
	assert.equal(id, "gpu-aws-user-1-i-0abc123def456");
	assert.ok(isOwnGpuInstanceId(id));
	assert.ok(!isOwnGpuInstanceId("clore-1"));
});

test("it takes its owner's pictures, video and compare, nothing else", () => {
	assert.equal(ownGpuTakesComfy(mine, { userId: "owner-1", tool: "editor_compose_image" }), true);
	assert.equal(ownGpuTakesComfy(mine, { userId: "owner-1", tool: "editor_upscale_video" }), true);
	assert.equal(ownGpuTakesComfy(mine, { userId: "owner-1", tool: "editor_generate_mesh" }), false, "mesh stays on Clore");
	assert.equal(ownGpuTakesComfy(mine, { userId: "other", tool: "editor_compose_image" }), false);
	assert.equal(
		ownGpuTakesComfy(mine, { userId: "owner-1", tool: "editor_compose_image", args: { __cloudGpu: true } }),
		false,
		"a Cloud GPU pick stays off the machine",
	);
	assert.equal(ownGpuTakesCompare(mine, { userId: "owner-1", tool: "editor_compare_media" }), true);
	assert.equal(ownGpuTakes(mine, { userId: "owner-1", tool: "source_transcribe" }), false);
	assert.equal(ownGpuTakes(mine, { userId: "owner-1", tool: "editor_export_video" }), false);
	assert.equal(ownGpuTakes(mine, { userId: "owner-1", tool: "generate_social_meta" }), false);
});

test("other boxes leave a job to the owner's machine only while it is up", () => {
	const job = { userId: "owner-1", tool: "editor_compose_image" };
	assert.equal(ownGpuMachineUp(mine, now), true);
	assert.equal(ownMachineTakes([mine], job, "clore-1", now), true);
	assert.equal(ownMachineTakes([mine], job, mine.instanceId, now), false);
	assert.equal(ownMachineTakes([{ ...mine, lastSeenAt: now - 10 * 60_000 }], job, "clore-1", now), false);
	assert.equal(ownMachineTakes([{ ...mine, enabled: false }], job, "clore-1", now), false);
});

test("it claims as own_gpu and scans only its Comfy tools", () => {
	assert.equal(runnerKindForMachine(mine), "own_gpu");
	assert.equal(laneKind(mine), "own_gpu");
	assert.ok(runnerKindsFor("editor_compose_image", {}).includes("own_gpu"));
	assert.ok(runnerKindsFor("editor_compare_media", {}).includes("own_gpu"));
	assert.ok(!runnerKindsFor("editor_generate_mesh", {}).includes("own_gpu"));
	assert.ok(!runnerKindsFor("source_transcribe", {}).includes("own_gpu"));
	const scans = pendingScansForMachine(mine);
	assert.equal(scans.length, 1);
	const tools = scans[0].kind === "tools" ? scans[0].tools : [];
	assert.ok(tools.includes("editor_compose_image"));
	assert.ok(!tools.includes("editor_generate_mesh"));
});

test("the AWS link route needs only an API key and writes an own_gpu row", () => {
	const route = readFileSync("app/api/worker/aws-gpu-link/route.ts", "utf8");
	assert.match(route, /getUserForApiKey\(req\)/);
	assert.match(route, /ownGpuInstanceId\(user\.userId, name\)/);
	assert.match(route, /provider: OWN_GPU_PROVIDER/);
	assert.match(route, /image_tag: OWN_GPU_IMAGE_TAG/);
	const panel = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	assert.match(panel, /imageTag: HOST\.id === "aws" \? "own-gpu" : "lightning-gpu"/);
	assert.match(panel, /\^\(\?:lt\|gpu-aws\)-/);
});
