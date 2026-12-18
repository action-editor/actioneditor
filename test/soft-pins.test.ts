/**
 * Soft pins (lib/fleet/retry-pin.ts): a box pin on a box-run sidecar job and
 * the editor-Chrome stamp lapse after JOB_SOFT_PIN_MS, so any box that can
 * run the job takes it; `__pinHard`, realm pins and Street Interview jobs
 * hold for good, and JOB_SOFT_PIN_MS=0 is the old behaviour.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	busyVisionSince,
	EDITOR_VISION_GRACE_MS,
	EDITOR_VISION_SPILL_MS,
	EDITOR_VISION_STAMP_AT,
	type EditorVisionStampInput,
	editorVisionStampedAt,
	shouldStampEditorVision,
	stripEditorVisionStamp,
} from "../lib/fleet/editor-vision-fallback";
import { isSidecarTool } from "../lib/fleet/features";
import {
	DEFAULT_SOFT_PIN_MS,
	dropDeadPin,
	isHardPin,
	PIN_HARD_ARG,
	pinnedSinceMs,
	pinOf,
	softPinExpired,
	softPinMs,
	softPinReleased,
	softPinTool,
} from "../lib/fleet/retry-pin";
import { assignForInstance, jobsForInstance } from "../lib/fleet/scheduler";
import type { MachineView, PendingJob } from "../lib/fleet/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const MIN = 60_000;
const NOW = Date.parse("2026-11-08T12:00:00Z");
const ON: Record<string, string | undefined> = {};
const OFF = { JOB_SOFT_PIN_MS: "0" };

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		providerServerId: "1",
		status: "ready",
		enabled: true,
		controlUrl: "https://m1.example",
		controlToken: "t",
		maxContexts: 3,
		gpuMode: "chrome",
		contexts: 0,
		lastSeenAt: NOW,
		priceUsdPerHour: 1,
		gpuModel: "RTX 3060",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 12,
		cpuCores: 8,
		cpuModel: null,
		countryCode: "US",
		features: {},
		expireAt: null,
		retireAt: null,
		commissionedAt: NOW,
		commissionSeconds: 600,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		...partial,
	};
}

const editor = (instanceId = "clore-editor") =>
	machine({
		instanceId,
		imageTag: "browser-editor-sha-d0fdd00",
		imageFamily: "browser-editor",
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass", webgpu_f16: "pass" },
	});
const vision = () =>
	machine({
		instanceId: "salad-vision",
		provider: "salad",
		imageTag: "vision-sha-d0fdd00",
		imageFamily: "vision",
		gpuMode: "llm",
		features: { llm_qwen38_vision: "pass", vision_index: "pass" },
	});

function job(tool: string, ageMs: number, args: Record<string, unknown> = {}): PendingJob {
	const base: Record<string, unknown> =
		tool === "media_understand" ? { mode: "describe", videoUrl: "https://cdn.example/clip.mp4" } : {};
	return { id: `${tool}-1`, userId: "owner", tool, args: { ...base, ...args }, createdAt: NOW - ageMs };
}

function withEnv<T>(value: string | undefined, run: () => T): T {
	const prev = process.env.JOB_SOFT_PIN_MS;
	if (value === undefined) delete process.env.JOB_SOFT_PIN_MS;
	else process.env.JOB_SOFT_PIN_MS = value;
	try {
		return run();
	} finally {
		if (prev === undefined) delete process.env.JOB_SOFT_PIN_MS;
		else process.env.JOB_SOFT_PIN_MS = prev;
	}
}

test("the pin is __instanceId, else the caller's instanceId", () => {
	assert.equal(pinOf({ __instanceId: " a ", instanceId: "b" }), "a");
	assert.equal(pinOf({ instanceId: "b" }), "b");
	assert.equal(pinOf({ __instanceId: "  ", instanceId: "b" }), "b");
	assert.equal(pinOf({ __instanceId: 7 }), null);
	assert.equal(pinOf({}), null);
	assert.equal(pinOf(null), null);
	// The retry path reads the same pin as before.
	const machines = [{ instanceId: "live", lastSeenAt: NOW }];
	assert.deepEqual(dropDeadPin({ a: 1, instanceId: "gone" }, machines, NOW), { a: 1 });
	assert.deepEqual(dropDeadPin({ a: 1, instanceId: "live" }, machines, NOW), { a: 1, instanceId: "live" });
});

test("hard pins: __pinHard, an editor session's realm, a Street Interview and its children, a model warm-up", () => {
	const pin = { __instanceId: "box" };
	assert.equal(isHardPin(pin), false);
	assert.equal(isHardPin({ ...pin, [PIN_HARD_ARG]: true }), true);
	assert.equal(isHardPin({ ...pin, __pinHard: "true" }), false, "only a real true");
	assert.equal(isHardPin({ ...pin, __sessionId: "s1" }), true);
	assert.equal(isHardPin({ ...pin, __deviceId: "d1" }), true);
	assert.equal(isHardPin({ ...pin, __sessionId: " " }), false);
	assert.equal(isHardPin({ ...pin, __parallelBoxes: 2 }), true, "street interview parent");
	assert.equal(isHardPin({ ...pin, __parallelBoxes: 0 }), true);
	assert.equal(isHardPin({ ...pin, __parentJobId: "p1", __plate: { index: 1 } }), true, "plate candidate");
	assert.equal(isHardPin({ ...pin, __line: { index: 0 } }), true, "interview line");
	assert.equal(isHardPin({ ...pin, __parentJobId: "p1" }), true);
	assert.equal(isHardPin({ ...pin, __aiLoadRouted: true }), true, "ai_load_model warms that one box");
	assert.equal(isHardPin(null), false);
});

test("JOB_SOFT_PIN_MS: 5 min by default, 0 or off for the old behaviour", () => {
	assert.equal(DEFAULT_SOFT_PIN_MS, 300_000);
	assert.equal(softPinMs({}), 300_000);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: "" }), 300_000);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: "120000" }), 120_000);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: " 60000 " }), 60_000);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: "0" }), 0);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: "-5" }), 0);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: "off" }), 0);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: "FALSE" }), 0);
	assert.equal(softPinMs({ JOB_SOFT_PIN_MS: "5m" }), 300_000, "unreadable keeps the default, not 5 ms");
	assert.equal(withEnv("90000", () => softPinMs()), 90_000, "read from process.env at call time");
});

test("a soft pin lapses after the window, counted from creation or the last requeue", () => {
	const args = { __instanceId: "box" };
	assert.equal(softPinExpired(args, NOW - 6 * MIN, NOW, ON), true);
	assert.equal(softPinExpired(args, NOW - 5 * MIN, NOW, ON), true, "at the window");
	assert.equal(softPinExpired(args, NOW - 4 * MIN, NOW, ON), false);
	assert.equal(softPinExpired({ instanceId: "box" }, NOW - 6 * MIN, NOW, ON), true);
	assert.equal(softPinExpired({}, NOW - 60 * MIN, NOW, ON), false, "no pin to lapse");
	assert.equal(softPinExpired({ ...args, __pinHard: true }, NOW - 24 * 60 * MIN, NOW, ON), false);
	assert.equal(softPinExpired({ ...args, __sessionId: "s1" }, NOW - 24 * 60 * MIN, NOW, ON), false);
	assert.equal(softPinExpired(args, NOW - 6 * MIN, NOW, OFF), false, "JOB_SOFT_PIN_MS=0");
	assert.equal(softPinExpired(args, NOW - 6 * MIN, NOW, { JOB_SOFT_PIN_MS: "600000" }), false);
	assert.equal(softPinExpired({ ...args, __requeuedAt: NOW - 2 * MIN }, NOW - 30 * MIN, NOW, ON), false, "a requeue restarts the window");
	assert.equal(softPinExpired({ ...args, __requeuedAt: NOW - 7 * MIN }, NOW - 30 * MIN, NOW, ON), true);
	assert.equal(softPinExpired(args, Number.NaN, NOW, ON), false, "an unreadable clock keeps the pin");
	assert.equal(pinnedSinceMs({ __requeuedAt: NOW - MIN }, NOW - 9 * MIN), NOW - MIN);
	assert.equal(pinnedSinceMs({ __requeuedAt: NOW - 9 * MIN }, NOW - MIN), NOW - MIN);
	assert.equal(pinnedSinceMs({}, NOW - MIN), NOW - MIN);
});

test("only the box-run sidecars hold a soft pin while Chrome pages claim the old way", () => {
	for (const tool of [
		"media_understand",
		"queue_qc_render",
		"editor_compare_media",
		"source_index_vision",
		"source_index_moments",
		"source_index_segments",
		"source_search_vision",
		"source_index_speakers",
		"set_generate_room",
		"object_bake_blender",
		"object_edit_mesh",
	]) {
		assert.equal(softPinTool(tool), true, tool);
		assert.equal(softPinTool(tool), isSidecarTool(tool), tool);
	}
	// A Chrome page's claim (isRunnableHere, POST /api/mcp/jobs) refuses a job
	// pinned to another box; language, transcription and Comfy keep theirs too.
	for (const tool of [
		"template_render_video",
		"generate_run",
		"editor_begin",
		"editor_add_text",
		"ai_load_model",
		"source_transcribe",
		"campaign_transcribe",
		"generate_social_meta",
		"director_ask",
		"clip_generate_ideas",
		"editor_interview",
		"editor_animate_scene",
		"editor_generate_image",
	]) {
		assert.equal(softPinTool(tool), false, tool);
		assert.equal(softPinReleased(job(tool, 60 * MIN, { __instanceId: "box" }), NOW, ON), false, tool);
	}
	assert.equal(softPinReleased(job("media_understand", 6 * MIN, { __instanceId: "box" }), NOW, ON), true);
	assert.equal(softPinReleased(job("media_understand", 4 * MIN, { __instanceId: "box" }), NOW, ON), false);
});

test("jobsForInstance: a lapsed soft pin goes to any box, its own box keeps it, __pinHard holds for good", () => {
	const soft = job("media_understand", 6 * MIN, { __instanceId: "clore-editor" });
	assert.equal(jobsForInstance([soft], "salad-vision", { now: NOW, env: ON }).length, 1, "another box");
	assert.equal(jobsForInstance([soft], "clore-editor", { now: NOW, env: ON }).length, 1, "its own box");
	const young = job("media_understand", MIN, { __instanceId: "clore-editor" });
	assert.equal(jobsForInstance([young], "salad-vision", { now: NOW, env: ON }).length, 0, "inside the window");
	const hard = job("media_understand", 6 * MIN, { __instanceId: "clore-editor", __pinHard: true });
	assert.equal(jobsForInstance([hard], "salad-vision", { now: NOW, env: ON }).length, 0);
	assert.equal(jobsForInstance([hard], "salad-vision", { now: NOW + 24 * 60 * MIN, env: ON }).length, 0, "a day later");
	assert.equal(jobsForInstance([hard], "clore-editor", { now: NOW, env: ON }).length, 1);
	// No clock, or the flag at 0: every pin holds, as before.
	assert.equal(jobsForInstance([soft], "salad-vision").length, 0);
	assert.equal(jobsForInstance([soft], "salad-vision", { now: NOW, env: OFF }).length, 0);
	// A Chrome-claimed or interview job pinned an hour ago stays with its box.
	for (const pinned of [
		job("template_render_video", 60 * MIN, { __instanceId: "clore-editor" }),
		job("source_transcribe", 60 * MIN, { __instanceId: "clore-editor", __workerOnly: true }),
		job("director_ask", 60 * MIN, { __instanceId: "clore-editor" }),
		job("editor_interview", 60 * MIN, { __instanceId: "clore-3090", __parallelBoxes: 2 }),
		job("editor_begin", 60 * MIN, { __instanceId: "clore-editor", __sessionId: "s1" }),
	]) {
		assert.equal(jobsForInstance([pinned], "other-box", { now: NOW, env: ON }).length, 0, pinned.tool);
	}
	// Unpinned jobs are untouched.
	assert.equal(jobsForInstance([job("media_understand", 0)], "salad-vision", { now: NOW, env: ON }).length, 1);
});

test("JOB_SOFT_PIN_MS=0: jobsForInstance gives what it gave before soft pins, for every age and pin", () => {
	const jobs: PendingJob[] = [];
	for (const tool of ["media_understand", "source_index_vision", "template_render_video", "source_transcribe"]) {
		for (const age of [0, MIN, 5 * MIN, 6 * MIN, 120 * MIN]) {
			for (const args of [{}, { __instanceId: "a" }, { __instanceId: "b" }, { __instanceId: "a", __pinHard: true }]) {
				jobs.push({ ...job(tool, age, args), id: `${tool}-${age}-${JSON.stringify(args)}` });
			}
		}
	}
	for (const box of ["a", "b", "c"]) {
		assert.deepEqual(jobsForInstance(jobs, box, { now: NOW, env: OFF }), jobsForInstance(jobs, box), box);
	}
});

test("a Salad vision replica takes a describe pinned to an editor box once the window has passed", () => {
	const box = editor();
	const eyes = vision();
	const machines = [box, eyes];
	const poll = (pinned: PendingJob) =>
		assignForInstance({
			instanceId: eyes.instanceId,
			machine: eyes,
			machines,
			occupancy: [],
			interactiveJobs: [pinned],
			backgroundJobs: [],
			now: NOW,
			quantumJobs: 1,
			quantumSec: 0,
		});
	const lapsed = job("media_understand", 6 * MIN, { __sidecarJob: true, __workerOnly: true, __instanceId: box.instanceId, instanceId: box.instanceId });
	const fresh = { ...lapsed, createdAt: NOW - MIN };
	const hard = { ...lapsed, args: { ...lapsed.args, __pinHard: true } };
	withEnv(undefined, () => {
		assert.ok(poll(lapsed).comfyJobs.some((j) => j.jobId === lapsed.id), "lapsed: the replica takes it");
		assert.equal(poll(fresh).comfyJobs.length, 0, "inside the window it waits for the editor");
		assert.equal(poll(hard).comfyJobs.length, 0, "__pinHard");
	});
	withEnv("0", () => {
		assert.equal(poll(lapsed).comfyJobs.length, 0, "JOB_SOFT_PIN_MS=0");
	});
	// Another editor's Chrome is not seated for it: its page could not claim
	// a job pinned elsewhere, and a sidecar needs a stamp for that box.
	const other = editor("clore-editor-2");
	const onOther = withEnv(undefined, () =>
		assignForInstance({
			instanceId: other.instanceId,
			machine: other,
			machines: [box, other],
			occupancy: [],
			interactiveJobs: [lapsed],
			backgroundJobs: [],
			now: NOW,
			quantumJobs: 1,
			quantumSec: 0,
		}),
	);
	assert.equal(onOther.users.length, 0);
	assert.equal(onOther.comfyJobs.length, 0);
});

function stampInput(partial: Partial<EditorVisionStampInput> & { job: PendingJob }): EditorVisionStampInput {
	const box = editor();
	const holder = editor("clore-editor-2");
	return { machine: box, machines: [box, holder], now: NOW, env: ON, ...partial };
}

test("a stamp moves off a live holder that has been busy longer than the window, to a free editor", () => {
	const j = job("media_understand", 6 * MIN, { __editorVision: "clore-editor-2" });
	const since = (ms: number) => new Map([["clore-editor-2", NOW - ms]]);
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: since(6 * MIN) })), true, "busy all window");
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: since(5 * MIN) })), true, "at the window");
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: since(4 * MIN) })), false, "busy for less");
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: new Map([["clore-editor-2", Number.NaN]]) })), false, "no start time");
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: new Set(["clore-editor-2"]) })), false, "a plain busy set has no times");
	assert.equal(shouldStampEditorVision(stampInput({ job: j })), false, "an idle live holder keeps a stamp with no time");
	// Two busy editors do not pass it back and forth.
	const both = new Map([
		["clore-editor-2", NOW - 20 * MIN],
		["clore-editor", NOW - MIN],
	]);
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: both })), false, "this box is busy too");
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: since(6 * MIN), env: OFF })), false, "JOB_SOFT_PIN_MS=0");
	assert.equal(shouldStampEditorVision(stampInput({ job: j, busy: since(3 * MIN), env: { JOB_SOFT_PIN_MS: "120000" } })), true, "a shorter window");
	// The legacy stamp names move the same way.
	const legacy = job("source_index_vision", 6 * MIN, { files: [{ provider: "Supabase", fileId: "f" }], __chromeIndex: "clore-editor-2" });
	assert.equal(shouldStampEditorVision(stampInput({ job: legacy, busy: since(6 * MIN) })), true);
});

test("a stamp older than the window by __editorVisionAt moves to a free editor; a fresh one or a retry's waits", () => {
	const stamped = (ageMs: number, stampAgeMs: number, extra: Record<string, unknown> = {}) =>
		job("media_understand", ageMs, { __editorVision: "clore-editor-2", [EDITOR_VISION_STAMP_AT]: NOW - stampAgeMs, ...extra });
	assert.equal(shouldStampEditorVision(stampInput({ job: stamped(7 * MIN, 6 * MIN) })), true);
	assert.equal(shouldStampEditorVision(stampInput({ job: stamped(7 * MIN, 4 * MIN) })), false);
	assert.equal(shouldStampEditorVision(stampInput({ job: stamped(MIN, 9 * MIN) })), false, "a retry carrying an old stamp waits from its own creation");
	assert.equal(shouldStampEditorVision(stampInput({ job: stamped(9 * MIN, 9 * MIN, { __requeuedAt: NOW - MIN }) })), false, "requeued a minute ago");
	assert.equal(shouldStampEditorVision(stampInput({ job: stamped(7 * MIN, 6 * MIN), env: OFF })), false, "JOB_SOFT_PIN_MS=0");
	assert.equal(shouldStampEditorVision(stampInput({ job: stamped(7 * MIN, 6 * MIN), busy: new Set(["clore-editor"]) })), false, "this box is busy");
	assert.equal(shouldStampEditorVision(stampInput({ job: stamped(7 * MIN, 6 * MIN, { __editorVision: "clore-editor" }) })), false, "already ours");
	// A job pinned to another box is never stamped here, lapsed or not: this
	// box's page could not claim it.
	const pinned = stamped(7 * MIN, 6 * MIN, { __instanceId: "clore-editor-2" });
	assert.equal(shouldStampEditorVision(stampInput({ job: pinned, busy: new Map([["clore-editor-2", NOW - 20 * MIN]]) })), false);
	// The grace and replica rules still come first.
	assert.equal(shouldStampEditorVision(stampInput({ job: { ...stamped(7 * MIN, 6 * MIN), createdAt: NOW - EDITOR_VISION_GRACE_MS + 1_000 } })), false, "inside the grace");
	const eyes = vision();
	assert.equal(
		shouldStampEditorVision(
			stampInput({
				job: { ...stamped(7 * MIN, 6 * MIN), createdAt: NOW - EDITOR_VISION_SPILL_MS + 1_000 },
				machines: [editor(), editor("clore-editor-2"), eyes],
			}),
		),
		false,
		"a live replica has it inside the spill window",
	);
});

test("JOB_SOFT_PIN_MS=0: the stamp rule is the one before soft pins", () => {
	const holderStates: Partial<MachineView>[] = [{}, { lastSeenAt: NOW - 2 * MIN }, { gpuMode: "llm" }];
	for (const holderState of holderStates) {
		for (const ageMs of [30_000, 2 * MIN, 6 * MIN, 60 * MIN]) {
			for (const stampAgeMs of [null, MIN, 6 * MIN]) {
				const args: Record<string, unknown> = { __editorVision: "clore-editor-2" };
				if (stampAgeMs != null) args[EDITOR_VISION_STAMP_AT] = NOW - stampAgeMs;
				const j = job("media_understand", ageMs, args);
				const machines = [editor(), { ...editor("clore-editor-2"), ...holderState }];
				const busy = new Map([["clore-editor-2", NOW - 30 * MIN]]);
				const before = shouldStampEditorVision({
					machine: editor(),
					machines,
					now: NOW,
					job: { ...j, args: stripEditorVisionStamp(j.args) },
					busy: new Set(busy.keys()),
					env: OFF,
				});
				const restamped = { ...j, args: { ...stripEditorVisionStamp(j.args), __editorVision: "clore-editor-2" } };
				const old = shouldStampEditorVision({ machine: editor(), machines, now: NOW, job: restamped, busy: new Set(busy.keys()), env: OFF });
				const off = shouldStampEditorVision({ machine: editor(), machines, now: NOW, job: j, busy, env: OFF });
				assert.equal(off, old, `${JSON.stringify(holderState)} age ${ageMs} stamp ${stampAgeMs}`);
				assert.equal(before, ageMs >= EDITOR_VISION_GRACE_MS, "an unstamped job stamps past the grace");
			}
		}
	}
});

test("the busy set keeps each holder's oldest running start; the stamp time reads and strips", () => {
	const busy = busyVisionSince([
		{ instance_id: "a", started_at: "2026-11-08T11:50:00Z" },
		{ instance_id: "a", started_at: "2026-11-08T11:40:00Z" },
		{ instance_id: "a", started_at: "2026-11-08T11:55:00Z" },
		{ instance_id: "b", started_at: null },
		{ instance_id: "c", started_at: null },
		{ instance_id: "c", started_at: "2026-11-08T11:30:00Z" },
		{ instance_id: "", started_at: "2026-11-08T11:30:00Z" },
		{ instance_id: null, started_at: "2026-11-08T11:30:00Z" },
	]);
	assert.deepEqual([...busy.keys()], ["a", "b", "c"]);
	assert.equal(busy.get("a"), Date.parse("2026-11-08T11:40:00Z"));
	assert.ok(Number.isNaN(busy.get("b")), "busy, start unknown");
	assert.equal(busy.get("c"), Date.parse("2026-11-08T11:30:00Z"));
	assert.equal(busy.has("a"), true, "still a busy set for the spill rule");
	assert.equal(editorVisionStampedAt({ [EDITOR_VISION_STAMP_AT]: NOW }), NOW);
	assert.equal(editorVisionStampedAt({ [EDITOR_VISION_STAMP_AT]: String(NOW) }), null);
	assert.equal(editorVisionStampedAt({ [EDITOR_VISION_STAMP_AT]: true }), null);
	assert.equal(editorVisionStampedAt({}), null);
	assert.deepEqual(stripEditorVisionStamp({ a: 1, __editorVision: "x", [EDITOR_VISION_STAMP_AT]: NOW }), { a: 1 });
});

test("the pending route stamps the time and passes start times; worker_test pins hard; the scheduler passes its clock", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /\[EDITOR_VISION_STAMP\]: machine\.instanceId, \[EDITOR_VISION_STAMP_AT\]: now/);
	assert.match(pending, /\.select\("instance_id, started_at"\)/);
	assert.match(pending, /return busyVisionSince\(data \?\? \[\]\);/);
	assert.match(pending, /shouldStampEditorVision\(\{ machine, job, machines, now, busy \}\)/);
	const ops = read("lib/fleet/ops.ts");
	assert.match(ops, /async function enqueuePinnedJob[\s\S]{0,400}__instanceId: opts\.instanceId,\s*__pinHard: true,/);
	const scheduler = read("lib/fleet/scheduler.ts");
	const assign = scheduler.slice(scheduler.indexOf("export function assignForInstance"));
	assert.equal(assign.match(/jobsForInstance\([\s\S]{0,160}?instanceId,\s*\{ now \},\s*\)/g)?.length, 2, "both lists are filtered with the poll's clock");
	assert.match(read("package.json"), /tsx --test test\/soft-pins\.test\.ts/);
});
