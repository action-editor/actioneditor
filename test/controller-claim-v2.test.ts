/**
 * The Clore controller on claim v2 (routing design §5 T12). The pure pieces
 * (workers/ai-image-video/src/controller-claims.mjs) against the app's lane model and
 * claim route (lib/mcp/job-lanes.ts, lib/fleet/claim-v2-flags.ts,
 * lib/fleet/claim-v2.ts); the claim and the lease beats the controller sends
 * through workers/ai-image-video/src/claim-v2-client.mjs; and the wiring in
 * workers/ai-image-video/src/controller.mjs, which runs main() when imported and so is
 * read as source. With no `claimV2` in the pending reply every path of the
 * drain tick is today's.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claimLanesFor, parseClaimV2Body } from "../lib/fleet/claim-v2";
import { claimV2ReplyFor, machineLoopLanes } from "../lib/fleet/claim-v2-flags";
import { requiredMachineFeature } from "../lib/fleet/features";
import type { MachineView } from "../lib/fleet/types";
import { buildWorkerRuntimePack } from "../lib/fleet/worker-runtime-pack";
import {
	LANE_TOOLS,
	type Lane,
	laneLeaseMs,
	type RunnerKind,
	runnerKindForMachine,
	runnerKindsFor,
} from "../lib/mcp/job-lanes";
import {
	CLAIM_MAX_LIMIT,
	RENEW_STATES,
	claimV2FromPending,
	createClaimV2Client,
	jobFromClaim,
	withLeaseEpoch,
} from "../workers/ai-image-video/src/claim-v2-client.mjs";
import { bundlesForComfyJob } from "../workers/ai-image-video/src/comfy-bundle-status.mjs";
import {
	CLAIM_FETCH_TIMEOUT_MS,
	CLAIM_V2_RETRY_MS,
	COMFY_BEAT_MS,
	COMFY_LANES,
	CONTROLLER_LANE_TOOLS,
	EMPTY_CLAIM_COOLDOWN_MS,
	SIDECAR_BEAT_MS,
	SIDECAR_LANES,
	claimBudget,
	claimDue,
	claimPlan,
	comfyClaimReady,
	controllerLaneOf,
	controllerRunnerKind,
	describePlan,
	emptyClaim,
	hintedJobs,
	hintedLanes,
	leaseStateAction,
	missingBundles,
	packComfyJobCount,
	planKey,
	v1SidecarJobs,
} from "../workers/ai-image-video/src/controller-claims.mjs";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const controller = read("workers/ai-image-video/src/controller.mjs");

/** The body of one function in controller.mjs, up to the next top-level declaration. */
function fn(name: string): string {
	const start = controller.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
	assert.ok(start >= 0, `controller.mjs has ${name}`);
	const rest = controller.slice(start + 1);
	const end = rest.search(/^(?:async function|function|const|let|\/\/ ───|\/\*\*)/m);
	return controller.slice(start, end < 0 ? undefined : start + 1 + end);
}

type Call = { url: string; init?: RequestInit; body: Record<string, unknown> };
type Reply = { status?: number; body?: unknown };

function fakeFetch(replies: (call: Call) => Reply) {
	const calls: Call[] = [];
	const fetchImpl = async (url: string, init?: RequestInit) => {
		const call = { url, init, body: init?.body ? JSON.parse(String(init.body)) : {} };
		calls.push(call);
		const r = replies(call);
		const status = r.status ?? 200;
		return { ok: status >= 200 && status < 300, status, json: async () => r.body ?? {} } as unknown as Response;
	};
	return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

async function flush() {
	for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

/** Timers that fire only when the test moves the clock. */
function fakeClock(start: number) {
	let t = start;
	let nextId = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		now: () => t,
		setTimeout: ((f: () => void, ms = 0) => {
			const id = nextId++;
			timers.set(id, { at: t + Math.max(0, ms), fn: f });
			return id;
		}) as unknown as typeof setTimeout,
		clearTimeout: ((id: number) => {
			timers.delete(id);
		}) as unknown as typeof clearTimeout,
		async advance(ms: number) {
			const end = t + ms;
			for (;;) {
				let id = -1;
				let next: { at: number; fn: () => void } | null = null;
				for (const [k, timer] of timers) {
					if (timer.at <= end && (!next || timer.at < next.at)) {
						next = timer;
						id = k;
					}
				}
				if (!next) break;
				t = next.at;
				timers.delete(id);
				next.fn();
				await flush();
			}
			t = end;
			await flush();
		},
	};
}

const T0 = Date.parse("2026-11-08T12:00:00.000Z");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		status: "ready",
		enabled: true,
		controlUrl: null,
		controlToken: null,
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: T0,
		priceUsdPerHour: null,
		gpuModel: "RTX 3090",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 24,
		cpuCores: 8,
		cpuModel: null,
		countryCode: null,
		features: {},
		expireAt: null,
		retireAt: null,
		commissionedAt: T0,
		commissionSeconds: 1200,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		...partial,
	};
}

const comfyBox = machine({
	instanceId: "clore-106231",
	imageFamily: "ai-image-video",
	imageTag: "clore-sha-4afcdc0",
	features: { comfy_install: "pass", comfy_i2v: "pass", comfy_s2v: "pass" },
});
const editorBox = machine({
	instanceId: "clore-80994",
	imageFamily: "browser-editor",
	imageTag: "browser-editor-sha-4afcdc0",
	llmTier: "qwen9b",
	vramGb: 12,
	features: { llm_qwen9b: "pass", webgpu_adapter: "pass", stt_whisper: "pass" },
});
const lightBox = machine({
	instanceId: "clore-53032",
	imageFamily: "browser-editor",
	imageTag: "browser-editor-sha-4afcdc0",
	llmTier: "gemma270m",
	vramGb: 8,
	features: { llm_gemma270m: "pass" },
});
const ENV = { JOB_CLAIM_V2_FAMILIES: "ai-image-video,browser-editor" };

/** The plan for a box as the pending route would describe it (claimV2ReplyFor → claimV2FromPending → claimPlan). */
function planFor(box: MachineView, family: string, llmTier: string | null, comfyReady = true, env: Record<string, string> = ENV) {
	const said = claimV2FromPending({ claimV2: claimV2ReplyFor(box, env) }, controllerRunnerKind({ family, llmTier }));
	return claimPlan({ claimV2: said, now: T0, comfyReady, comfyMissing: comfyReady ? [] : ["wan-s2v-14b"] });
}

test("the controller claims as the runner kind the app reads the box as", () => {
	assert.equal(controllerRunnerKind({ family: "ai-image-video", llmTier: null }), "clore_comfy");
	assert.equal(runnerKindForMachine(comfyBox), "clore_comfy");
	assert.equal(controllerRunnerKind({ family: "browser-editor", llmTier: "qwen9b" }), runnerKindForMachine(editorBox));
	assert.equal(controllerRunnerKind({ family: "browser-editor", llmTier: "qwen4b" }), "box_chrome");
	assert.equal(controllerRunnerKind({ family: "browser-editor", llmTier: "gemma270m" }), runnerKindForMachine(lightBox));
	assert.equal(runnerKindForMachine(lightBox), "box_chrome_light");
	// A Clore vision box and the transcribe image claim in their own servers, not here.
	for (const family of ["vision", "transcribe", "", null, undefined]) {
		assert.equal(controllerRunnerKind({ family, llmTier: null }), null, String(family));
	}
	// The controller reads the kind from the image family and its tier, as the drain tick does.
	assert.match(
		fn("claimPlanFor"),
		/claimV2FromPending\(pending, controllerRunnerKind\(\{ family: config\.family, llmTier: config\.llmTier \}\)\)/,
	);
});

test("each lane the controller claims names the tools the app files under it, and no vision lane is one", () => {
	for (const lane of [...COMFY_LANES, ...SIDECAR_LANES] as Lane[]) {
		const app = LANE_TOOLS[lane].filter((tool) => tool !== "translate");
		const local = CONTROLLER_LANE_TOOLS[lane as keyof typeof CONTROLLER_LANE_TOOLS];
		assert.deepEqual([...local].sort(), [...app].sort(), `${lane} lane`);
		// The pending route stamps `__comfyJob` on every row it hands a machine's
		// loop; such a row is still this controller's kind's to claim.
		const kind: RunnerKind = lane === "language" ? "box_chrome" : "clore_comfy";
		for (const tool of local) {
			assert.equal(controllerLaneOf(tool), lane);
			assert.ok(runnerKindsFor(tool, { __comfyJob: true }).includes(kind), `${kind} claims ${tool}`);
		}
	}
	// Only the tab translates; the language lane of the controller leaves it out.
	assert.ok(LANE_TOOLS.language.includes("translate"));
	assert.equal(controllerLaneOf("translate"), null);
	assert.equal(controllerLaneOf("media_understand"), null);
	assert.equal(controllerLaneOf(undefined), null);
	// Every lane the controller's runner kinds claim in their own loop is one of its groups.
	const groups = new Set<string>([...COMFY_LANES, ...SIDECAR_LANES]);
	assert.deepEqual(machineLoopLanes("clore_comfy"), ["compare", "comfy", "blender"]);
	assert.deepEqual(machineLoopLanes("box_chrome"), ["language"]);
	// A person's own light Space runs its owner's Blender work in its loop (studio-space-blender.md stage 4).
	assert.deepEqual(machineLoopLanes("box_chrome_light"), ["blender"]);
	for (const kind of ["clore_comfy", "box_chrome", "box_chrome_light"] as const) {
		for (const lane of machineLoopLanes(kind)) assert.ok(groups.has(lane), `${kind} claims ${lane} in its loop`);
	}
	for (const lane of ["vision_llm", "vision_index", "speakers", "transcribe"]) assert.ok(!groups.has(lane), lane);
});

test("the pending reply's claimV2, as the app builds it, plans each group of the box", () => {
	// The ComfyUI box with every weight: both groups through v2.
	const comfy = planFor(comfyBox, "ai-image-video", null);
	assert.equal(comfy.v2, true);
	assert.equal(comfy.runnerKind, "clore_comfy");
	assert.equal(comfy.sidecar, "v2");
	assert.deepEqual(comfy.sidecarLanes, ["blender"]);
	assert.equal(comfy.comfy, "v2");
	assert.deepEqual(comfy.comfyLanes, ["comfy", "compare"]);
	// Without the weights the app does not check, Comfy work keeps today's offer; sidecars still claim.
	const partial = planFor(comfyBox, "ai-image-video", null, false);
	assert.equal(partial.comfy, "v1");
	assert.equal(partial.sidecar, "v2");
	assert.equal(partial.note, "until wan-s2v-14b is on disk");
	// A box the app gives no lane (cordoned, not ready, language only) runs nothing of either group.
	for (const box of [
		machine({ ...comfyBox, enabled: false }),
		machine({ ...comfyBox, status: "warming" }),
		machine({ ...comfyBox, gpuMode: "llm" }),
	]) {
		const off = planFor(box, "ai-image-video", null);
		assert.equal(off.v2, true);
		assert.equal(off.sidecar, "off");
		assert.equal(off.comfy, "off");
	}
	// The 9B editor: its controller answers language jobs; every other lane is its Chrome page's.
	const editor = planFor(editorBox, "browser-editor", "qwen9b");
	assert.equal(editor.sidecar, "v2");
	assert.deepEqual(editor.sidecarLanes, ["language"]);
	assert.equal(editor.comfy, "off");
	// The Gemma editor's pages claim everything it runs.
	const light = planFor(lightBox, "browser-editor", "gemma270m");
	assert.deepEqual([light.sidecar, light.comfy], ["off", "off"]);
	// Nobody on v2, this family not on v2, or the app reading the box as another kind: today's drain.
	for (const plan of [
		planFor(comfyBox, "ai-image-video", null, true, {}),
		planFor(comfyBox, "ai-image-video", null, true, { JOB_CLAIM_V2_FAMILIES: "transcribe" }),
		planFor(editorBox, "browser-editor", "gemma270m"),
	]) {
		assert.equal(plan.v2, false);
		assert.deepEqual([plan.sidecar, plan.comfy], ["v1", "v1"]);
	}
	// Within CLAIM_V2_RETRY_MS of the claim route saying no, the box is on /pending.
	const said = claimV2FromPending({ claimV2: claimV2ReplyFor(comfyBox, ENV) }, "clore_comfy");
	const waiting = claimPlan({ claimV2: said, now: T0, retryAt: T0 + CLAIM_V2_RETRY_MS, comfyReady: true });
	assert.deepEqual([waiting.v2, waiting.sidecar, waiting.comfy], [false, "v1", "v1"]);
	assert.equal(claimPlan({ claimV2: said, now: T0 + CLAIM_V2_RETRY_MS, retryAt: T0 + CLAIM_V2_RETRY_MS, comfyReady: true }).v2, true);
});

test("the claim the controller sends is the route's, and the route serves exactly the group's lanes", async () => {
	const { calls, fetchImpl } = fakeFetch(() => ({
		body: { v2: true, runnerKind: "clore_comfy", lanes: ["compare", "comfy"], jobs: [] },
	}));
	const client = createClaimV2Client({
		appBaseUrl: "https://app.example",
		controlToken: "tok",
		instanceId: comfyBox.instanceId,
		runnerKind: "clore_comfy",
		fetch: fetchImpl,
		fetchTimeoutMs: CLAIM_FETCH_TIMEOUT_MS,
	});
	const plan = planFor(comfyBox, "ai-image-video", null);
	const reply = await client.claim({ limit: 1, waitMs: 0, lanes: plan.comfyLanes, textLlm: true });
	assert.equal(reply.v2, true);
	assert.equal(calls[0].url, `https://app.example/api/worker/claim?instanceId=${comfyBox.instanceId}`);
	assert.equal(calls[0].init?.method, "POST");
	assert.deepEqual(calls[0].body, {
		instanceId: comfyBox.instanceId,
		runnerKind: "clore_comfy",
		limit: 1,
		waitMs: 0,
		lanes: ["comfy", "compare"],
		textLlm: true,
	});
	const parsed = parseClaimV2Body(calls[0].body, comfyBox.instanceId);
	assert.ok("request" in parsed);
	assert.equal(parsed.request.runnerKind, "clore_comfy");
	assert.deepEqual([parsed.request.limit, parsed.request.waitMs, parsed.request.textLlm], [1, 0, true]);
	assert.deepEqual(claimLanesFor("clore_comfy", comfyBox, parsed.request.lanes, parsed.request.textLlm === true), [
		"compare",
		"comfy",
	]);
	assert.deepEqual(claimLanesFor("clore_comfy", comfyBox, plan.sidecarLanes, true), ["blender"]);
	// The editor's language lane needs textLlm, as /pending's textLlm=1 does.
	assert.deepEqual(claimLanesFor("box_chrome", editorBox, ["language"], true), ["language"]);
	assert.deepEqual(claimLanesFor("box_chrome", editorBox, ["language"], false), []);
	// The controller's call is that one: one job, no long poll (the drain tick is the poll).
	assert.match(fn("claimFrom"), /\.claim\(\{ limit: 1, waitMs: 0, lanes, textLlm: true \}\)/);
	// A claim reply cut off after the claim went through would strand the job: the client waits the route out.
	const maxDuration = Number(/export const maxDuration = (\d+);/.exec(read("app/api/worker/claim/route.ts"))?.[1]);
	assert.ok(maxDuration > 0);
	assert.ok(CLAIM_FETCH_TIMEOUT_MS > maxDuration * 1000);
	assert.match(fn("claimClient"), /fetchTimeoutMs: CLAIM_FETCH_TIMEOUT_MS/);
});

test("the pending reply's comfyJobs only say which group has work to claim", () => {
	const comfyJobs = [
		{ jobId: "a", tool: "object_edit_mesh" },
		{ jobId: "b", tool: "editor_animate_scene" },
		{ jobId: "c", tool: "object_bake_blender" },
		{ jobId: "d", tool: "editor_compare_media" },
		{ jobId: "e", tool: "media_understand" },
		{ jobId: "f", tool: "clip_generate_ideas" },
		{ jobId: "g", tool: "set_generate_room" },
		{ jobId: "h", tool: "editor_interview" },
	];
	assert.deepEqual(hintedJobs(comfyJobs, ["blender"]).map((j) => j.jobId), ["a", "c", "g"]);
	assert.deepEqual(hintedJobs(comfyJobs, ["comfy", "compare"]).map((j) => j.jobId), ["b", "d", "h"]);
	assert.deepEqual(hintedJobs(comfyJobs, ["language"]).map((j) => j.jobId), ["f"]);
	assert.deepEqual(hintedJobs(comfyJobs, []), []);
	assert.deepEqual(hintedJobs(undefined, ["comfy"]), []);
	// A claim asks only the lanes the reply listed work in, in the plan's order.
	const blenderOnly = hintedJobs([{ jobId: "c", tool: "object_bake_blender" }], ["blender", "language"]);
	assert.deepEqual(hintedLanes(blenderOnly, ["blender", "language"]), ["blender"]);
	assert.deepEqual(hintedLanes(hintedJobs(comfyJobs, ["blender", "language"]), ["blender", "language"]), ["blender", "language"]);
	assert.deepEqual(hintedLanes(hintedJobs(comfyJobs, ["comfy", "compare"]), ["comfy", "compare"]), ["comfy", "compare"]);
	assert.deepEqual(hintedLanes([{ jobId: "h", tool: "editor_interview" }], ["comfy", "compare"]), ["comfy"]);
	assert.deepEqual(hintedLanes([], ["comfy"]), []);
	assert.match(fn("claimSidecarJobs"), /const lanes = hintedLanes\(hinted, plan\.sidecarLanes\);/);
	assert.match(fn("claimSidecarJobs"), /claimFrom\("sidecar", plan, lanes, hinted\)/);
	// The rows that run come from the claim; the listed jobs are never run on v2.
	assert.match(controller, /const comfyQueue = \(v2Plan\.comfy === "v1" \? \(comfyJobs \?\? \[\]\) : \[\]\)\.filter\(/);
	assert.match(controller, /partitionVisionSidecars\(\n\t\tv1SidecarJobs\(sidecarJobs, v2Plan\.sidecar\),\n\t\tchromeActive,\n\t\)/);
	assert.doesNotMatch(fn("claimSidecarJobs"), /runSidecarJob\(hinted|for \(const job of hinted\)/);
	assert.doesNotMatch(fn("claimComfyJob"), /runComfyJob\(hinted|for \(const job of hinted\)/);
});

test("a group claims again for new work, or a minute after a claim came back empty", () => {
	const hinted = [{ jobId: "a" }, { jobId: "b" }];
	assert.equal(claimDue({ hinted: [], now: T0 }), false);
	assert.equal(claimDue({ hinted, now: T0 }), true);
	const empty = emptyClaim(hinted, T0);
	assert.deepEqual(empty, { at: T0, ids: ["a", "b"] });
	assert.equal(claimDue({ hinted, lastEmpty: empty, now: T0 + 15_000 }), false);
	assert.equal(claimDue({ hinted: [{ jobId: "b" }], lastEmpty: empty, now: T0 + 15_000 }), false);
	assert.equal(claimDue({ hinted: [...hinted, { jobId: "c" }], lastEmpty: empty, now: T0 + 15_000 }), true);
	assert.equal(claimDue({ hinted, lastEmpty: empty, now: T0 + EMPTY_CLAIM_COOLDOWN_MS }), true);
	assert.equal(claimBudget(hinted), 2);
	assert.equal(claimBudget(Array.from({ length: 25 }, (_, i) => ({ jobId: `j${i}` }))), CLAIM_MAX_LIMIT);
	assert.equal(claimBudget([]), 0);
	// The drain keeps the empty claim per group and asks claimDue before a Comfy claim starts ComfyUI.
	assert.match(controller, /claimDue\(\{ hinted: comfyClaimable, lastEmpty: claimV2\.lastEmpty\.comfy \}\)/);
	assert.match(fn("claimSidecarJobs"), /claimDue\(\{ hinted, lastEmpty: claimV2\.lastEmpty\.sidecar \}\)/);
	assert.match(fn("claimFrom"), /claimV2\.lastEmpty\[group\] = emptyClaim\(hinted\);/);
	assert.match(fn("claimFrom"), /claimV2\.retryAt = Date\.now\(\) \+ CLAIM_V2_RETRY_MS;/);
});

test("the Comfy group claims through v2 only with every weight the app does not check", () => {
	const all = comfyClaimReady({ codeReady: true, bundlesFor: bundlesForComfyJob, bundleReady: () => true });
	assert.equal(all.ready, true);
	for (const bundle of ["qwen-image", "wan-i2v-14b", "wan-s2v-14b"]) assert.ok(all.needed.includes(bundle), bundle);
	assert.ok(all.needed.includes("flux2-klein"), "the compose bundle");
	// What the app leaves to the box: an interview names no feature, and a scene with a
	// line is checked for its backend alone (lib/fleet/features.ts requiredMachineFeature).
	assert.equal(requiredMachineFeature("editor_interview", [comfyBox], {}), null);
	assert.equal(requiredMachineFeature("editor_animate_scene", [comfyBox], { script: "A line." }), "comfy_s2v");
	const noSync = comfyClaimReady({ codeReady: true, bundlesFor: bundlesForComfyJob, bundleReady: (b: string) => b !== "wan-s2v-14b" });
	assert.deepEqual([noSync.ready, noSync.missing], [false, ["wan-s2v-14b"]]);
	assert.deepEqual(comfyClaimReady({ codeReady: false, bundlesFor: bundlesForComfyJob, bundleReady: () => true }), {
		ready: false,
		needed: [],
		missing: ["the Comfy install"],
	});
	// What a claimed job still lacks, for the warning when the app's features went stale.
	const none = { bundlesFor: bundlesForComfyJob, bundleReady: () => false };
	assert.deepEqual(missingBundles({ tool: "editor_generate_mesh", args: {} }, none), ["trellis"]);
	assert.deepEqual(missingBundles({ tool: "editor_upscale_video", args: {} }, none), []);
	// The drain reads the gate only when the reply gives the box a Comfy lane.
	assert.match(fn("claimPlanFor"), /said\.lanes\.some\(\(lane\) => COMFY_LANES\.includes\(lane\)\)/);
	assert.match(
		fn("claimPlanFor"),
		/comfyClaimReady\(\{ codeReady: comfyCodeReady\(\), bundlesFor: bundlesForComfyJob, bundleReady \}\)/,
	);
});

test("the Comfy group hands the card to ComfyUI before it claims, and back to idle when nothing came", () => {
	const body = fn("claimComfyJob");
	const recycle = body.indexOf("shouldRecycleLeftoverChromeForComfy(");
	const guard = body.indexOf("(await pool.totalActiveJobs()) !== 0 || isLlmPinned() || getGpuMode() === \"llm\"");
	const toComfy = body.indexOf("await switchToComfy(pool);");
	const claim = body.indexOf('claimFrom("comfy", plan, hintedLanes(hinted, plan.comfyLanes), hinted)');
	const run = body.indexOf("runClaimed(job, plan, COMFY_BEAT_MS, (lease) => runComfyJob(job, pool, lease))");
	const idle = body.indexOf("if (!started && !gpuAlreadyBusy) {");
	for (const [name, at] of Object.entries({ recycle, guard, toComfy, claim, run, idle })) {
		assert.ok(at >= 0, `claimComfyJob has ${name}`);
	}
	assert.ok(recycle < guard && guard < toComfy && toComfy < claim && claim < run && run < idle);
	assert.match(body, /if \(comfyBusy\(\)\) \{\n\t\t\t\tgpuAlreadyBusy = true;\n\t\t\t\tbreak;\n\t\t\t\}/);
	assert.match(body, /if \(!outcome\?\.skipped\) started = true;/);
	assert.match(body, /if \(Date\.now\(\) < claimV2\.retryAt\) return;/);
	// Sidecars switch the card themselves, as before.
	assert.match(fn("claimSidecarJobs"), /runClaimed\(job, plan, SIDECAR_BEAT_MS, \(lease\) => runSidecarJob\(job, pool, lease\)\)/);
	assert.match(fn("claimSidecarJobs"), /if \(getLivestreamMode\(\) === "live"\) break;/);
});

test("beats become renews on an app with the renew branch and stay today's beats without it", async () => {
	const job = jobFromClaim({
		jobId: "job-1",
		tool: "editor_animate_scene",
		args: {},
		lane: "comfy",
		leaseMs: laneLeaseMs("comfy"),
		epoch: 3,
	});
	assert.ok(job);
	// PATCH /api/worker/jobs answers a renew { ok, state, leaseUntil } (T14).
	const leasedClock = fakeClock(T0);
	const leased = fakeFetch((call) =>
		call.body.renew ? { body: { ok: true, state: "ok", leaseUntil: "2026-11-08T12:02:40.000Z" } } : { body: { ok: true } },
	);
	const leasedBeats: number[] = [];
	const renewer = createClaimV2Client({
		appBaseUrl: "https://app.example",
		controlToken: "tok",
		instanceId: comfyBox.instanceId,
		runnerKind: "clore_comfy",
		fetch: leased.fetchImpl,
		now: leasedClock.now,
		setTimeout: leasedClock.setTimeout,
		clearTimeout: leasedClock.clearTimeout,
	}).startRenewing(job, { beatMs: COMFY_BEAT_MS, beat: () => leasedBeats.push(leasedClock.now() - T0) });
	await leasedClock.advance(30_000);
	// The site's 10 s check-in (lib/mcp/job-staleness.ts MACHINE_CHECKIN_MS), and no beat.
	assert.deepEqual(
		leased.calls.map((c) => c.body),
		[1, 2, 3].map(() => ({ jobId: "job-1", renew: { epoch: 3 }, instance_id: comfyBox.instanceId })),
	);
	assert.deepEqual(leasedBeats, []);
	renewer.stop();

	// Today's route reads the renew as a plain write ({ ok: true }): the job is beaten every 10 s, as runComfyJob beats one it claimed itself.
	const plainClock = fakeClock(T0);
	const plain = fakeFetch(() => ({ body: { ok: true } }));
	const plainBeats: number[] = [];
	const beater = createClaimV2Client({
		appBaseUrl: "https://app.example",
		controlToken: "tok",
		instanceId: comfyBox.instanceId,
		runnerKind: "clore_comfy",
		fetch: plain.fetchImpl,
		now: plainClock.now,
		setTimeout: plainClock.setTimeout,
		clearTimeout: plainClock.clearTimeout,
	}).startRenewing(job, { beatMs: COMFY_BEAT_MS, beat: () => plainBeats.push(plainClock.now() - T0) });
	await plainClock.advance(70_000);
	assert.equal(plain.calls.length, 1);
	assert.deepEqual(plainBeats, [10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000]);
	assert.equal(beater.mode, "beat");
	beater.stop();

	// The beats match runComfyJob's and runSidecarJob's own, and the beat is today's body.
	assert.equal(COMFY_BEAT_MS, 10_000);
	assert.equal(SIDECAR_BEAT_MS, 10_000);
	assert.match(fn("runComfyJob"), /if \(!lease\) \{\n\t\t\t\/\/ Every 10 s, not 30[^\n]*\n\t\t\tbeat = setInterval\(\(\) => \{[\s\S]{0,200}\}, 10_000\);\n\t\t\}/);
	assert.match(fn("runSidecarJob"), /const beat = lease\n\t\t\? null\n\t\t: setInterval\(\(\) => \{[\s\S]{0,200}\}, 10_000\);/);
	const hold = fn("holdLease");
	assert.match(hold, /client\.startRenewing\(job, \{\n\t\tbeatMs,\n\t\tbeat: \(\) => patchJob\(\{ jobId, status: "running", claimed_by: config\.instanceId \}\),/);
});

test("a renew's answer stops, cancels or lets the job run on, as the Salad loop reads it", () => {
	assert.equal(leaseStateAction("ok"), "none");
	assert.equal(leaseStateAction("ok", { failedBefore: 2 }), "recovered");
	assert.equal(leaseStateAction("cancelled"), "cancel");
	for (const state of ["lost", "done", "missing"]) assert.equal(leaseStateAction(state), "stop", state);
	assert.equal(leaseStateAction("paused", { previous: "ok" }), "note");
	assert.equal(leaseStateAction("paused", { previous: "paused" }), "none");
	assert.equal(leaseStateAction("error", { previous: "ok" }), "note");
	for (const state of RENEW_STATES) assert.ok(["none", "recovered", "cancel", "stop", "note"].includes(leaseStateAction(state)));
	// Cancel and stop both end the work through job-cancel.mjs, as patchJob's cancelled and lost replies do.
	const hold = fn("holdLease");
	assert.match(hold, /leaseStateAction\(state, \{ previous: entry\.state, failedBefore: info\?\.failedBefore \?\? 0 \}\)/);
	assert.match(hold, /action === "cancel"\) \{\n\t\t\t\tif \(cancelJob\(jobId\)\)/);
	assert.match(hold, /action === "stop"\) \{[\s\S]{0,200}cancelJob\(jobId\);/);
	// The lease stops with the run, and a language job handed back for the next user stops renewing first.
	assert.match(fn("runClaimed"), /try \{\n\t\treturn await runWithJobCancel\(job\.jobId, \(\) => run\(lease\)\);\n\t\} finally \{\n\t\tlease\.stop\(\);\n\t\}/);
	const sidecar = fn("runSidecarJob");
	// A yield, a vision wait, and a page-language job put back for a page on an older bundle.
	assert.equal(sidecar.match(/clearInterval\(beat\);\n\t*(?:\/\/[^\n]*\n\t*)?lease\?\.stop\(\);/g)?.length, 3);
});

test("a job's last write names its lease epoch only while this box holds its lease", () => {
	assert.deepEqual(withLeaseEpoch({ jobId: "job-1", status: "done", result: { ok: true } }, 3, "job-1"), {
		jobId: "job-1",
		status: "done",
		result: { ok: true },
		leaseEpoch: 3,
	});
	assert.deepEqual(withLeaseEpoch({ jobId: "job-1", status: "error", error: "x" }, 3, "job-1").leaseEpoch, 3);
	assert.deepEqual(withLeaseEpoch({ jobId: "job-1", status: "running" }, 3, "job-1"), { jobId: "job-1", status: "running" });
	// patchOnce looks the lease up by the body's job, so an interview's child rows (claimed by PATCH) and every v1 job go out as before.
	const patch = fn("patchOnce");
	assert.match(patch, /const lease = claimV2\.held\.get\(body\?\.jobId\);\n\tconst sent = lease \? withLeaseEpoch\(body, lease\.epoch, body\.jobId\) : body;/);
	assert.match(patch, /body: JSON\.stringify\(\{ \.\.\.sent, instance_id: config\.instanceId \}\)/);
	// patchOnce's cancelled and lost replies still stop the work.
	assert.match(patch, /if \(reply\?\.cancelled === true && typeof body\?\.jobId === "string"\) \{\s*if \(cancelJob\(body\.jobId\)\)/);
	const hold = fn("holdLease");
	assert.match(hold, /claimV2\.held\.set\(jobId, entry\);/);
	assert.match(hold, /if \(claimV2\.held\.get\(jobId\) === entry\) claimV2\.held\.delete\(jobId\);/);
});

test("with no claimV2 in the pending reply the drain tick runs today's paths", () => {
	const v1 = claimPlan({ claimV2: null });
	assert.deepEqual(v1, { v2: false, runnerKind: null, sidecar: "v1", comfy: "v1", sidecarLanes: [], comfyLanes: [], note: null });
	assert.equal(describePlan(v1), "claim v2 off: Comfy and sidecar jobs come from /api/worker/pending");
	// The plan is made right after /pending answers, before the runtime pack check.
	assert.ok(controller.indexOf("const v2Plan = claimPlanFor(pending);") < controller.indexOf("await maybeApplyRuntimePack({"));
	// runtimePackCanApply counts what it counted, plus any job this box holds a v2 lease on.
	assert.match(controller, /comfyJobs: packComfyJobCount\(comfyJobs, claimV2\.held\.size\),/);
	assert.equal(packComfyJobCount([{}, {}], 0), 2);
	assert.equal(packComfyJobCount(undefined, 0), 0);
	assert.equal(packComfyJobCount([{}], 2), 3);
	assert.equal(packComfyJobCount(null, -1), 0);
	assert.match(read("workers/ai-image-video/src/runtime-pack.mjs"), /comfyJobs/);
	// Today's sidecar and Comfy loops, unchanged; the v2 claims sit beside them.
	assert.match(controller, /for \(const job of sidecarRun\) \{[\s\S]*?runWithJobCancel\(job\.jobId, \(\) => runSidecarJob\(job, pool\)\)[\s\S]*?else await run\(\);/);
	assert.match(
		controller,
		/const outcome = await runWithJobCancel\(job\.jobId, \(\) => runComfyJob\(job, pool\)\);\s*\n\s*if \(outcome\?\.skipped\) continue;\s*\n\s*started = true;\s*\n\s*break;/,
	);
	assert.match(controller, /if \(v2Plan\.sidecar === "v2"\) await claimSidecarJobs\(pool, v2Plan, comfyJobs\);/);
	assert.match(controller, /const comfyClaimable = v2Plan\.comfy === "v2" \? hintedJobs\(comfyJobs, v2Plan\.comfyLanes\) : \[\];/);
	// Work waiting to be claimed keeps the card off idle, as a listed Comfy job did.
	assert.match(controller, /comfyQueue\.length === 0 &&\n\t\tcomfyClaimable\.length === 0 &&/);
	// A box never on v2 logs nothing about it.
	assert.match(fn("claimPlanFor"), /if \(plan\.v2 \|\| claimV2\.planKey\.startsWith\("v2"\) \|\| said\?\.mismatch === true\) \{/);
});

test("plans read the same from tick to tick, and a change reads as one line", () => {
	const lanes = ["compare", "comfy", "blender"];
	const on = claimPlan({ claimV2: { enabled: true, runnerKind: "clore_comfy", lanes }, comfyReady: true });
	assert.equal(
		describePlan(on),
		"claim v2 on as clore_comfy: sidecars (blender) through /api/worker/claim; Comfy (comfy, compare) through /api/worker/claim",
	);
	const waiting = claimPlan({
		claimV2: { enabled: true, runnerKind: "clore_comfy", lanes },
		comfyReady: false,
		comfyMissing: ["qwen-image", "wan-s2v-14b"],
	});
	assert.equal(
		describePlan(waiting),
		"claim v2 on as clore_comfy: sidecars (blender) through /api/worker/claim; Comfy (comfy, compare) from /api/worker/pending until qwen-image, wan-s2v-14b are on disk",
	);
	assert.equal(planKey(on), planKey(claimPlan({ claimV2: { enabled: true, runnerKind: "clore_comfy", lanes }, comfyReady: true })));
	assert.notEqual(planKey(on), planKey(waiting));
	assert.equal(
		describePlan(claimPlan({ claimV2: { enabled: true, runnerKind: "box_chrome_light", lanes: [] } })),
		"claim v2 on as box_chrome_light: no lane this controller claims",
	);
	assert.match(
		describePlan(claimPlan({ claimV2: { enabled: false, reason: "this machine is not on v2" } })),
		/^claim v2 off \(this machine is not on v2\)/,
	);
});

test("the runtime pack carries the controller and its claim modules; the new one imports only the claim client", () => {
	const src = read("workers/ai-image-video/src/controller-claims.mjs");
	assert.deepEqual([...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]), ["./claim-v2-client.mjs"]);
	assert.doesNotMatch(src, /\bimport\s*\(/);
	const pack = new Set(buildWorkerRuntimePack(ROOT).files.map((f) => f.path));
	for (const file of ["src/controller.mjs", "src/controller-claims.mjs", "src/claim-v2-client.mjs"]) {
		assert.ok(pack.has(file), `the runtime pack carries ${file}`);
	}
	// The ComfyUI image is not rebuilt for worker JS: the pack carries it.
	assert.match(read(".github/workflows/build-ai-image-video.yml"), /"!workers\/ai-image-video\/src\/\*\*"/);
	assert.match(controller, /from "\.\/controller-claims\.mjs";/);
	assert.match(controller, /import \{ claimV2FromPending, createClaimV2Client, leaseEpochOf, withLeaseEpoch \} from "\.\/claim-v2-client\.mjs";/);
});

test("vision jobs listed to a ComfyUI box still run the v1 way on v2 (cloreVisionFallback)", () => {
	const listed = [
		{ jobId: "q", tool: "queue_qc_render" },
		{ jobId: "u", tool: "media_understand" },
		{ jobId: "m", tool: "source_index_moments" },
		{ jobId: "b", tool: "object_bake_blender" },
		{ jobId: "l", tool: "generate_social_meta" },
	];
	assert.deepEqual(v1SidecarJobs(listed, "v1").map((j) => j.jobId), ["q", "u", "m", "b", "l"]);
	assert.deepEqual(v1SidecarJobs(listed, "v2").map((j) => j.jobId), ["q", "u", "m"]);
	assert.deepEqual(v1SidecarJobs(undefined, "v2"), []);
});
