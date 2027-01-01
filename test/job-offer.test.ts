import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { machinesToOffer, OFFER_TIMEOUT_MS, offerTo } from "../lib/fleet/job-offer";
import type { MachineView } from "../lib/fleet/types";
import { UPKEEP_EVERY_MS, upkeepDue } from "../lib/fleet/upkeep";
import {
	claimedByMachine,
	JOB_STALE_AFTER_MS,
	jobStaleAfterMs,
	COMFY_STALE_AFTER_MS,
	MACHINE_SILENCE_MS,
	machineStalledMessage,
} from "../lib/mcp/job-staleness";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function machine(over: Partial<MachineView>): MachineView {
	return {
		instanceId: "m1",
		provider: "salad",
		status: "ready",
		enabled: true,
		controlUrl: "https://m1.example",
		controlToken: "tok",
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: Date.now(),
		imageFamily: "transcribe",
		imageTag: "transcribe-abc",
		features: {},
		...over,
	} as MachineView;
}

test("a job is offered only to up, reachable machines of a kind that runs it", () => {
	const now = Date.now();
	const ms = [
		machine({ instanceId: "ok" }),
		machine({ instanceId: "old", lastSeenAt: now - 10 * 60_000 }),
		machine({ instanceId: "sick", status: "unhealthy" }),
		machine({ instanceId: "off", enabled: false }),
		machine({ instanceId: "nourl", controlUrl: null }),
		machine({ instanceId: "vision", imageFamily: "vision", imageTag: "vision-abc" }),
	];
	assert.deepEqual(
		machinesToOffer(ms, ["salad_transcribe"], now).map((m) => m.instanceId),
		["ok"],
	);
	assert.deepEqual(machinesToOffer(ms, ["tab"], now), [], "a tab is never called");
});

test("a job is offered only to machines that may be handed this person's work", () => {
	const now = Date.now();
	const editor = { imageFamily: "browser-editor", imageTag: "browser-editor-abc", provider: "clore" } as const;
	const space = { ...editor, provider: "hf_space", llmTier: "gemma270m", controlUrl: null } as const;
	const ms = [
		machine({ ...editor, instanceId: "ours", llmTier: "qwen9b" }),
		machine({ ...editor, instanceId: "anas-own", llmTier: "qwen9b", dedicatedUserId: "ana" }),
		machine({ ...space, instanceId: "hfspace-ana", dedicatedUserId: "ana", sharedWith: ["cleo"] }),
		machine({ ...space, instanceId: "hfspace-dan", dedicatedUserId: "dan" }),
	];
	const offered = (userId: string | null, args: Record<string, unknown> | null = null) =>
		machinesToOffer(ms, ["box_chrome", "box_chrome_light"], now, 9, "editor", args, userId)
			.map((m) => m.instanceId)
			.sort();
	assert.deepEqual(offered("ana"), ["anas-own", "hfspace-ana", "ours"]);
	assert.deepEqual(offered("bob"), ["ours"]);
	assert.deepEqual(offered(null), ["ours"], "a job of nobody's");
	assert.deepEqual(offered("cleo"), ["ours"], "a Space she was lent takes only what is held for it");
	assert.deepEqual(offered("cleo", { __instanceId: "hfspace-ana" }), ["hfspace-ana"]);
	assert.deepEqual(offered("bob", { __instanceId: "hfspace-ana" }), [], "nobody lent it to him");
	// A pinned job is its machine's alone.
	assert.deepEqual(offered("ana", { __instanceId: "ours" }), ["ours"]);
	assert.deepEqual(offered("bob", { __instanceId: "anas-own" }), ["anas-own"], "a machine of the site's that support pinned a job to");
	assert.deepEqual(offered("ana", { __instanceId: "gone" }), []);
});

test("an offer reads received, refused, or no response", async () => {
	const m = machine({ provider: "clore" });
	const job = { id: "j1", tool: "source_transcribe" };
	const ok = await offerTo(m, job, (async () => Response.json({ received: true })) as typeof fetch);
	assert.equal(ok.outcome, "received");
	assert.equal(ok.reached, undefined, "a machine from before does not say who it is");
	const answers = (body: unknown, on = m) => offerTo(on, job, (async () => Response.json(body)) as typeof fetch);
	assert.equal((await answers({ received: true, instanceId: "m1" })).reached, true);
	assert.equal((await answers({ received: true, instanceId: "m2" })).reached, undefined, "another machine at its address");
	assert.equal((await answers({ received: true, instanceId: "m1" }, machine({ provider: "salad" }))).reached, undefined, "one of a SaladCloud group");
	const busy = await offerTo(m, job, (async () => new Response("no", { status: 503 })) as typeof fetch);
	assert.equal(busy.outcome, "refused");
	const dead = await offerTo(m, job, (async () => {
		throw new Error("connect ECONNREFUSED");
	}) as typeof fetch);
	assert.equal(dead.outcome, "no_response");
});

test("a machine's job is stalled after two missed check-ins; pages and the desktop app keep their windows", () => {
	assert.ok(claimedByMachine("salad-74318ad0"));
	assert.ok(!claimedByMachine("dev_abc"));
	assert.ok(!claimedByMachine("gpu-desktop-1"));
	assert.ok(!claimedByMachine(null));
	assert.equal(MACHINE_SILENCE_MS, 25_000);
	assert.equal(jobStaleAfterMs("generate_run", null, null, "clore-123"), MACHINE_SILENCE_MS);
	assert.equal(jobStaleAfterMs("source_transcribe", null, null, "salad-1"), MACHINE_SILENCE_MS);
	assert.equal(jobStaleAfterMs("template_render_video", null, null, "dev_tab"), JOB_STALE_AFTER_MS);
	// The panel of a person's own AWS machine reports when a job starts and when it ends. A scene takes minutes.
	assert.ok(!claimedByMachine("gpu-aws-someone-i-0abc"));
	assert.equal(jobStaleAfterMs("editor_animate_scene", null, { progress: 6, message: "Starting on your machine" }, "gpu-aws-someone-i-0abc"), COMFY_STALE_AFTER_MS);
});

test("the stall message says whether the machine still answers and what happens next", () => {
	const p = { progress: 40, message: "Transcribing chunk 4 of 12" };
	assert.match(machineStalledMessage(p, 30_000, "not_responding", true), /does not respond\. Trying once more on another machine\./);
	assert.match(machineStalledMessage(p, 30_000, "responding", false), /still responds but stopped reporting on this job\. It was already retried once\./);
	assert.match(machineStalledMessage(p, 30_000, "unknown", true), /chunk 4 of 12/);
});

test("upkeep runs at most every 15 s per process and never twice at once", () => {
	assert.equal(UPKEEP_EVERY_MS, 15_000);
	assert.ok(upkeepDue(100_000, 0, false));
	assert.ok(!upkeepDue(100_000, 90_000, false));
	assert.ok(!upkeepDue(100_000, 0, true));
	assert.ok(upkeepDue(100_000, 200_000, false), "the clock was set back: the next pass does not wait until it is there again");
});

test("a call to a machine is given up after 4 seconds", () => {
	// An upkeep pass calls ten side by side, and the live host ends what follows a reply after 30 s.
	assert.equal(OFFER_TIMEOUT_MS, 4_000);
});

test("machines answer the wake: the box controller, the transcription and vision servers", () => {
	assert.match(read("workers/ai-image-video/src/rest.mjs"), /app\.post\("\/control\/wake", requireControl/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /onControlWake\(\(\) => drainLoop\?\.wake\(\)\)/);
	assert.match(read("workers/transcribe/src/server.mjs"), /path === "\/control\/wake"[\s\S]*?loop\.wake\(\)/);
	assert.match(read("workers/vision/src/server.mjs"), /path === "\/control\/wake"[\s\S]*?loop\.wake\(\)/);
	assert.match(read("workers/transcribe/Dockerfile"), /box-guards\.mjs/);
	assert.match(read("lib/mcp/relay.ts"), /offerJob\(\{ id: jobId/);
});

test("the desktop app counts as a machine once its job says it checks in", async () => {
	const { DESKTOP_CHECKIN_KEY, checkInRunner } = await import("../lib/mcp/job-staleness");
	assert.ok(!claimedByMachine("gpu-desktop-1"), "an older desktop app keeps the tool's window");
	assert.ok(claimedByMachine("gpu-desktop-1", { [DESKTOP_CHECKIN_KEY]: 10_000 }));
	assert.ok(!claimedByMachine("gpu-desktop-1", { [DESKTOP_CHECKIN_KEY]: 60_000 }), "only a beat as often as the site expects");
	assert.equal(jobStaleAfterMs("editor_generate_image", {}, { checkInEveryMs: 10_000 }, "gpu-desktop-1"), MACHINE_SILENCE_MS);
	assert.equal(checkInRunner("gpu-desktop-1"), "desktop");
	assert.equal(checkInRunner("dev_abc"), "browser");
	assert.equal(checkInRunner("salad-1"), "machine");
	assert.equal(checkInRunner(null), null);
	const desktop = read("desktop/src/comfy-fleet.ts");
	assert.match(desktop, /export const CHECK_IN_MS = 10_000;/);
	assert.match(desktop, /progress: \{ checkInEveryMs: CHECK_IN_MS \}/);
});

test("lane holds: parsed safely, one per lane, cleared one or all; three failures in a row hold", async () => {
	const { heldLanesOf, nextLaneFailures, parseLaneHolds, withHold, withoutHold, LANE_FAILS_TO_HOLD } = await import("../lib/fleet/lane-holds");
	assert.deepEqual(parseLaneHolds(null), []);
	const holds = parseLaneHolds([{ lane: "comfy", reason: "stalled", at: 1 }, { lane: "comfy", reason: "x" }, { nope: 1 }, { lane: "vision_llm", reason: "odd" }]);
	assert.deepEqual(holds.map((h) => [h.lane, h.reason]), [["comfy", "stalled"], ["vision_llm", "stalled"]]);
	assert.deepEqual(heldLanesOf(holds, { instanceId: "salad-1", provider: "salad" }), ["comfy", "vision_llm"], "a site's machine waits for the owner, however long");
	assert.equal(withHold(holds, { lane: "comfy", reason: "step_stuck", jobId: null, tool: null, at: 2 }).length, 2);
	assert.deepEqual(withoutHold(holds, "comfy").map((h) => h.lane), ["vision_llm"]);
	assert.deepEqual(withoutHold(holds, null), []);
	let f: unknown = {};
	for (let i = 1; i < LANE_FAILS_TO_HOLD; i++) {
		const n = nextLaneFailures(f, "comfy", false);
		assert.equal(n.hold, false);
		f = n.failures;
	}
	assert.equal(nextLaneFailures(f, "comfy", false).hold, true);
	assert.deepEqual(nextLaneFailures(f, "comfy", true).failures, {}, "a finished job resets the count");
});

test("a job that failed on a page older than the site's build is not counted against the machine", async () => {
	const { recordLaneOutcome, LANE_FAILS_TO_HOLD } = await import("../lib/fleet/lane-holds");
	const row = { held_lanes: [] as unknown, lane_failures: { language: LANE_FAILS_TO_HOLD - 1 } as unknown };
	let writes = 0;
	const db = {
		from: () => ({
			select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row }) }) }),
			update: (patch: Record<string, unknown>) => {
				writes += 1;
				Object.assign(row, patch);
				return { eq: async () => ({ error: null }) };
			},
		}),
	};
	const stale = "page.evaluate: TypeError: Failed to fetch dynamically imported module: https://x/assets/clip-ideas-browser-run-C4pCZdoa.js";
	await recordLaneOutcome(db as never, "hfspace-1", "language", { ok: false, jobId: "j1", tool: "clip_generate_ideas", error: stale });
	assert.equal(writes, 0, "the count stays, and nothing is held");
	await recordLaneOutcome(db as never, "hfspace-1", "language", { ok: false, jobId: "j2", tool: "clip_generate_ideas", error: "The model returned nothing." });
	assert.equal(writes, 1);
	assert.equal((row.held_lanes as { lane: string }[])[0]?.lane, "language", "a real third failure still holds the lane");
});

test("a hold on a person's own machine ends by itself, and one more failure puts it back", async () => {
	const { heldLanesOf, OWN_MACHINE_HOLD_MS, recordLaneOutcome } = await import("../lib/fleet/lane-holds");
	const { adminMachineFromRow } = await import("../lib/fleet/admin-machines");
	const { asMachine } = await import("../lib/fleet/registry");
	const now = Date.now();
	const hold = (ago: number) => [{ lane: "language", reason: "failed_in_a_row", jobId: null, tool: "generate_social_meta", at: now - ago }];
	const space = { instanceId: "hfspace-u1", provider: "hf_space", now };
	assert.deepEqual(heldLanesOf(hold(60_000), space), ["language"], "held at first");
	assert.deepEqual(heldLanesOf(hold(OWN_MACHINE_HOLD_MS + 1), space), [], "then given the work again");
	assert.deepEqual(heldLanesOf(hold(OWN_MACHINE_HOLD_MS + 1), { instanceId: "clore-1", provider: "clore", now }), ["language"], "a site's machine is not");

	const lapsed: Record<string, unknown> = { instance_id: "hfspace-u1", provider: "hf_space", held_lanes: hold(2 * OWN_MACHINE_HOLD_MS), lane_failures: { language: 3 } };
	assert.deepEqual(asMachine(lapsed, {}).heldLanes, [], "routing hands it the next job");
	assert.deepEqual(adminMachineFromRow(lapsed).holds, [], "and Admin → Machines does not call it held");
	const db = {
		from: () => ({
			select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: lapsed }) }) }),
			update: (patch: Record<string, unknown>) => {
				Object.assign(lapsed, patch);
				return { eq: async () => ({ error: null }) };
			},
		}),
	};
	await recordLaneOutcome(db as never, "hfspace-u1", "language", { ok: false, jobId: "j9", tool: "generate_social_meta", error: "The model returned nothing." });
	assert.deepEqual(asMachine(lapsed, {}).heldLanes, ["language"], "the next failure holds it again");
	assert.equal((lapsed.held_lanes as unknown[]).length, 1, "with one hold, not two");
});

test("a held lane is neither offered nor claimed", async () => {
	const { claimLanesFor } = await import("../lib/fleet/claim-v2");
	const now = Date.now();
	const ms = [machine({ instanceId: "held", heldLanes: ["transcribe"] }), machine({ instanceId: "free" })];
	assert.deepEqual(machinesToOffer(ms, ["salad_transcribe"], now, 3, "transcribe").map((m) => m.instanceId), ["free"]);
	const free = claimLanesFor("salad_transcribe", machine({}), null, false);
	assert.ok(free.includes("transcribe"));
	assert.ok(!claimLanesFor("salad_transcribe", machine({ heldLanes: ["transcribe"] }), null, false).includes("transcribe"));
	assert.match(read("app/api/worker/pending/route.ts"), /const held = new Set\(machine\.heldLanes \?\? \[\]\);/);
});

test("the step time moves only when the step does; a machine stuck on one step is caught", async () => {
	const { stepAtFor } = await import("../lib/mcp/job-progress");
	const { isStepStuck, toolStaleAfterMs } = await import("../lib/mcp/job-staleness");
	assert.equal(stepAtFor(null, { progress: 5 }, 100), 100, "the first report starts the clock");
	const prev = { progress: 40, message: "Drawing", stepAt: 100 };
	assert.equal(stepAtFor(prev, { progress: 40, message: "Drawing" }, 500), 100, "the same report keeps it");
	assert.equal(stepAtFor(prev, { progress: 39 }, 500), 100, "a lower percent is not a move");
	assert.equal(stepAtFor(prev, { progress: 41 }, 500), 500);
	assert.equal(stepAtFor(prev, { message: "Saving" }, 500), 500);
	assert.equal(stepAtFor(prev, { checkInEveryMs: 10_000 }, 500), 100, "a check-in is not a step");
	const window = toolStaleAfterMs("editor_generate_image");
	const now = 10_000_000_000;
	const row = { status: "running", tool: "editor_generate_image", claimed_by: "clore-1", progress: { stepAt: now - window - 1 } };
	assert.ok(isStepStuck(row, now));
	assert.ok(!isStepStuck({ ...row, progress: { stepAt: now - window + 1000 } }, now));
	assert.ok(!isStepStuck({ ...row, claimed_by: "dev_tab" }, now), "a page keeps its own rules");
	assert.ok(!isStepStuck({ ...row, progress: {} }, now), "no step time, nothing to judge");
});

test("rooms and bakes get the long step window: a wall fix may wait for a studio Space to start (2026-12-22)", async () => {
	const { toolStaleAfterMs, COMFY_STALE_AFTER_MS, JOB_STALE_AFTER_MS } = await import("../lib/mcp/job-staleness");
	for (const tool of ["set_generate_room", "object_bake_blender", "object_edit_mesh"]) {
		assert.equal(toolStaleAfterMs(tool, "hfspace-u1"), COMFY_STALE_AFTER_MS, tool);
	}
	assert.equal(toolStaleAfterMs("editor_add_text", "hfspace-u1"), JOB_STALE_AFTER_MS, "editing keeps two minutes");
});

test("a machine that was started for a translation has the time to fetch its program; a page that translates keeps two minutes", async () => {
	const { isStepStuck, TRANSLATE_STALE_AFTER_MS, toolStaleAfterMs, JOB_STALE_AFTER_MS } = await import("../lib/mcp/job-staleness");
	assert.equal(toolStaleAfterMs("translate", "hfspace-c-house"), TRANSLATE_STALE_AFTER_MS);
	for (const claimedBy of ["dev_tab", null]) assert.equal(toolStaleAfterMs("translate", claimedBy), JOB_STALE_AFTER_MS);
	// The machine gives up by itself first, with its own reason.
	const [, minutes] = /const PROGRAM_WAIT = \{ forMs: (\d+) \* 60_000,/.exec(read("workers/ai-image-video/src/translate-box.mjs")) ?? [];
	assert.ok(Number(minutes) >= 10 && Number(minutes) * 60_000 < TRANSLATE_STALE_AFTER_MS);
	const now = 10_000_000_000;
	const row = { status: "running", tool: "translate", claimed_by: "hfspace-c-house", progress: { progress: 5, message: "Loading the translation model…", stepAt: now - 9 * 60_000 } };
	assert.ok(!isStepStuck(row, now));
	assert.ok(isStepStuck({ ...row, progress: { ...row.progress, stepAt: now - TRANSLATE_STALE_AFTER_MS - 1 } }, now));
});

test("a machine that writes a caption has the time to start its model; a page that writes one keeps two minutes", async () => {
	const { isStepStuck, LLM_STALE_AFTER_MS, toolStaleAfterMs, JOB_STALE_AFTER_MS } = await import("../lib/mcp/job-staleness");
	assert.equal(toolStaleAfterMs("generate_social_meta", "hfspace-c-house"), LLM_STALE_AFTER_MS);
	assert.equal(toolStaleAfterMs("generate_social_meta", "hfspace-c-house"), toolStaleAfterMs("clip_generate_ideas", "hfspace-c-house"), "the same model on the same machine");
	for (const claimedBy of ["dev_tab", null]) assert.equal(toolStaleAfterMs("generate_social_meta", claimedBy), JOB_STALE_AFTER_MS);
	// The machine gives up by itself first, with its own reason.
	const [, minutes] = /const START_TIMEOUT_MS = (\d+) \* 60_000;/.exec(read("workers/ai-image-video/src/machine-llm.mjs")) ?? [];
	assert.ok(Number(minutes) * 60_000 > JOB_STALE_AFTER_MS && Number(minutes) * 60_000 < LLM_STALE_AFTER_MS, String(minutes));
	const now = 10_000_000_000;
	const row = { status: "running", tool: "generate_social_meta", claimed_by: "hfspace-c-house", progress: { progress: 5, message: "Starting the model…", stepAt: now - 3 * 60_000 } };
	assert.ok(!isStepStuck(row, now));
	assert.ok(isStepStuck({ ...row, progress: { ...row.progress, stepAt: now - LLM_STALE_AFTER_MS - 1 } }, now));
});

test("the job list carries who checks in and how often", async () => {
	const { checkInFor } = await import("../lib/mcp/job-queue-server");
	const base = { status: "running", tool: "source_transcribe", args: {}, progress: {} };
	assert.deepEqual(checkInFor({ ...base, claimed_by: "salad-1" }), { runner: "machine", everyMs: 10_000, staleAfterMs: MACHINE_SILENCE_MS });
	assert.equal(checkInFor({ ...base, claimed_by: "dev_tab" })?.everyMs, null);
	assert.equal(checkInFor({ ...base, status: "pending", claimed_by: null }), null);
	assert.match(read("app/(workspace)/workspace/job-queue-panel.tsx"), /<CheckInLine job=\{job\} \/>/);
});
