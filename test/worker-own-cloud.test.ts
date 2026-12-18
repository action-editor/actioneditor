import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	cpuEditorEnabled,
	editorGpuPass,
	idleExitDue,
	idleExitMs,
	runIdleExitCmd,
} from "../workers/ai-image-video/src/own-cloud.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("default env: a box without a GPU pass is not ready (Clore/Salad unchanged)", () => {
	assert.equal(cpuEditorEnabled({}), false);
	assert.equal(editorGpuPass("pass", {}), true);
	assert.equal(editorGpuPass("not-applicable", {}), false);
	assert.equal(editorGpuPass("fail", {}), false);
	assert.equal(editorGpuPass("pending", {}), false);
});

test("WORKER_CPU_EDITOR=1 accepts only not-applicable, never a failed GPU", () => {
	const env = { WORKER_CPU_EDITOR: "1" };
	assert.equal(editorGpuPass("not-applicable", env), true);
	assert.equal(editorGpuPass("pass", env), true);
	assert.equal(editorGpuPass("fail", env), false);
	assert.equal(editorGpuPass("pending", env), false);
});

test("idle exit is off unless WORKER_IDLE_EXIT_MS is at least a minute", () => {
	assert.equal(idleExitMs({}), 0);
	assert.equal(idleExitMs({ WORKER_IDLE_EXIT_MS: "abc" }), 0);
	assert.equal(idleExitMs({ WORKER_IDLE_EXIT_MS: "5000" }), 0);
	assert.equal(idleExitMs({ WORKER_IDLE_EXIT_MS: "600000" }), 600_000);
});

test("idleExitDue counts from the last busy tick", () => {
	const state = { lastBusyAt: 0 };
	const limitMs = 60_000;
	assert.equal(idleExitDue({ busy: false, now: 1_000, state, limitMs }), false); // first tick arms
	assert.equal(idleExitDue({ busy: false, now: 50_000, state, limitMs }), false);
	assert.equal(idleExitDue({ busy: true, now: 55_000, state, limitMs }), false);
	assert.equal(idleExitDue({ busy: false, now: 110_000, state, limitMs }), false);
	assert.equal(idleExitDue({ busy: false, now: 115_000, state, limitMs }), true);
	assert.equal(idleExitDue({ busy: false, now: 999_999, state: { lastBusyAt: 1 }, limitMs: 0 }), false);
});

test("no stop command configured runs nothing", () => {
	assert.deepEqual(runIdleExitCmd({}), { ran: false });
});

test("payload stamp keeps its old path by default", () => {
	assert.match(
		read("workers/ai-image-video/scripts/load-after-boot.sh"),
		/stamp="\$\{WORKER_PAYLOAD_STAMP:-\/var\/lib\/openreel\/image-payload\.json\}"/,
	);
});

test("readiness call sites go through editorGpuPass", () => {
	assert.match(read("workers/ai-image-video/src/rest.mjs"), /editorGpuPass\(gate\.status\)/);
	assert.match(
		read("workers/ai-image-video/src/controller.mjs"),
		/gpuPass: editorGpuPass\(gpuGateStatus\(\)\.status\)/,
	);
});

test("the fulfill size line moves only when WORKER_FULFILL_MAX_BYTES is set", async () => {
	const { fulfillMaxBytes } = await import("../workers/ai-image-video/src/hf-cache.mjs");
	assert.equal(fulfillMaxBytes({}), 400_000_000);
	assert.equal(fulfillMaxBytes({ WORKER_FULFILL_MAX_BYTES: "" }), 400_000_000);
	assert.equal(fulfillMaxBytes({ WORKER_FULFILL_MAX_BYTES: "64000000" }), 64_000_000);
	const space = readFileSync(join(process.cwd(), "workers/browser-editor-space/Dockerfile"), "utf8");
	assert.match(space, /WORKER_FULFILL_MAX_BYTES=64000000/);
	const shared = readFileSync(join(process.cwd(), "workers/browser-editor/Dockerfile"), "utf8");
	assert.doesNotMatch(shared, /WORKER_FULFILL_MAX_BYTES/);
});

test("CPU Chrome turns the loopback check off only for a user's own CPU machine", async () => {
	const { chromeArgs } = await import("../workers/ai-image-video/src/config.mjs");
	const prev = process.env.WORKER_CPU_EDITOR;
	try {
		delete process.env.WORKER_CPU_EDITOR;
		const plain = chromeArgs({ gpuEnabled: false });
		assert.ok(plain.includes("--disable-gpu"));
		assert.ok(!plain.some((a: string) => a.includes("LocalNetworkAccessChecks")), "Clore/Salad CPU launch unchanged");
		process.env.WORKER_CPU_EDITOR = "1";
		assert.ok(chromeArgs({ gpuEnabled: false }).includes("--disable-features=LocalNetworkAccessChecks"));
	} finally {
		if (prev === undefined) delete process.env.WORKER_CPU_EDITOR;
		else process.env.WORKER_CPU_EDITOR = prev;
	}
});

test("the Space image lets uid 1000 finish the translate install", () => {
	const space = readFileSync(join(process.cwd(), "workers/browser-editor-space/Dockerfile"), "utf8");
	assert.match(space, /rm -rf \/root\/\.npm 2>\/dev\/null \|\| true/);
	const shared = readFileSync(join(process.cwd(), "workers/ai-image-video/scripts/install-translate.sh"), "utf8");
	assert.match(shared, /^rm -rf \/root\/\.npm$/m, "the sed in the Space Dockerfile still matches the shared script");
});
