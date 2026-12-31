/**
 * Fleet scheduler: occupancy vs history, yield when full, one class per
 * user per box (Chrome does not swallow Comfy), background grant, Chrome XOR Comfy.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { liveInterviewComfyBox } from "../lib/fleet/features";
import { workerJobWriteGate } from "../lib/fleet/job-claim";

import {
	canStartChrome,
	canStartComfy,
	nextModeAfterJobs,
} from "../lib/fleet/gpu-mode";
import { reconcileWeightFeatures } from "../lib/fleet/prefetch-status";
import { readyBrowserEditor } from "../lib/fleet/browser-editor-replica";
import {
	browserExportInProgress,
	pickEditorBumpVictim,
} from "../lib/fleet/editor-slots";
import {
	assignForInstance,
	languageOnly,
	chooseDirectorQuestionBox,
	directorAskTarget,
	contendingUsers,
	isLiveOccupancy,
	isMachineBusy,
	pickMachineForUser,
	shouldGrantBackground,
	shouldYieldQuantum,
} from "../lib/fleet/scheduler";
import type { MachineView, OccupancyRow, PendingJob } from "../lib/fleet/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		providerServerId: "120877",
		status: "ready",
		enabled: true,
		controlUrl: "https://m1.example",
		controlToken: "t",
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: Date.now(),
		priceUsdPerHour: 0.4,
		gpuModel: "RTX 3090",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 24,
		cpuCores: 8,
		cpuModel: null,
		countryCode: "US",
		features: {
			webgpu_adapter: "pass",
			txt2img: "pass",
			render_export: "pass",
		},
		expireAt: null,
		retireAt: null,
		commissionedAt: Date.now(),
		commissionSeconds: 1200,
		spot: false,
		imageTag: "ai-image-video",
		appVersion: null,
		notes: null,
		...partial,
	};
}

function job(userId: string, tool = "template_render_video"): PendingJob {
	return { id: `${userId}-1`, userId, tool, args: {}, createdAt: Date.now() };
}

function comfyPool(job: { id: string; userId: string; tool: string; args: Record<string, unknown>; createdAt: number }, now: number) {
	const weights = {
		comfy_install: "pass" as const,
		comfy_txt2img: "pass" as const,
		comfy_image_edit: "pass" as const,
		comfy_i2v: "pass" as const,
		comfy_talking_scene: "pass" as const,
	};
	const france = machine({
		instanceId: "clore-france",
		providerServerId: "118024",
		imageFamily: "ai-image-video",
		features: weights,
	});
	const ukraine = machine({
		instanceId: "clore-ukraine",
		providerServerId: "117322",
		imageFamily: "ai-image-video",
		features: weights,
	});
	const editor = machine({
		instanceId: "clore-editor",
		providerServerId: "80994",
		imageFamily: "browser-editor",
		features: weights,
	});
	const machines = [france, ukraine, editor];
	const on = (m: MachineView) =>
		assignForInstance({
			machines,
			occupancy: [],
			interactiveJobs: [job],
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
			instanceId: m.instanceId,
			machine: m,
		});
	return { france, ukraine, editor, on };
}

test("a street interview is offered to every ComfyUI box and no editor box", () => {
	const now = Date.now();
	const { france, ukraine, editor, on } = comfyPool(
		{ id: "iv-1", userId: "owner", tool: "editor_interview", args: {}, createdAt: now },
		now,
	);
	assert.equal(on(france).comfyJobs[0]?.tool, "editor_interview");
	assert.equal(on(ukraine).comfyJobs[0]?.tool, "editor_interview");
	assert.equal(on(editor).comfyJobs.length, 0);
});

test("ComfyUI jobs are offered to every ComfyUI box and no editor box", () => {
	const now = Date.now();
	const { france, ukraine, editor, on } = comfyPool(
		{
			id: "img-1",
			userId: "owner",
			tool: "editor_generate_image",
			args: { provider: "comfy", prompt: "a red cup" },
			createdAt: now,
		},
		now,
	);
	assert.equal(on(france).comfyJobs[0]?.tool, "editor_generate_image");
	assert.equal(on(ukraine).comfyJobs[0]?.tool, "editor_generate_image");
	assert.equal(on(editor).comfyJobs.length, 0);
});

test("two boxes that read one pending job cannot both win it", () => {
	const first = workerJobWriteGate({
		nextStatus: "running",
		rowStatus: "pending",
		heldBy: null,
		caller: "clore-france",
	});
	assert.deepEqual(first, { action: "write", statuses: ["pending"] });
	const second = workerJobWriteGate({
		nextStatus: "running",
		rowStatus: "running",
		heldBy: "clore-france",
		caller: "clore-ukraine",
	});
	assert.deepEqual(second, { action: "skip" });
});

test("a street interview pins to a finished box, an idle one first", () => {
	const now = Date.now();
	const box = (instanceId: string, partial: Partial<MachineView>) =>
		machine({ instanceId, imageFamily: "ai-image-video", lastSeenAt: now, ...partial });
	const installed = { comfy_install: "pass" as const };
	const installing = box("clore-installing", { features: { comfy_install: "unknown" } });
	const busy = box("clore-busy", { gpuMode: "comfy", features: installed });
	const idle = box("clore-idle", { features: installed });
	assert.equal(liveInterviewComfyBox([installing], now), null);
	assert.equal(liveInterviewComfyBox([installing, busy], now)?.instanceId, "clore-busy");
	assert.equal(liveInterviewComfyBox([installing, busy, idle], now)?.instanceId, "clore-idle");
	assert.equal(
		liveInterviewComfyBox([box("clore-cordoned", { enabled: false, features: installed })], now),
		null,
	);
	assert.equal(
		liveInterviewComfyBox([machine({ imageFamily: "browser-editor", lastSeenAt: now, features: installed })], now),
		null,
	);
});

test("look ideas are paused and clip ideas go to the 9B editor", () => {
	const now = Date.now();
	const old27b = machine({
		instanceId: "clore-old-27b",
		providerServerId: "106235",
		imageTag: "clore-sha",
		gpuMode: "llm",
		features: { llm_qwen38: "pass" },
		lastSeenAt: now,
	});
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		gpuMode: "idle",
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const comfy = machine({
		instanceId: "clore-france",
		providerServerId: "120877",
		imageTag: "clore-sha-d09d3de",
		gpuMode: "idle",
		features: { llm_qwen38: "pass" },
		lastSeenAt: now,
	});
	const vision = machine({
		instanceId: "clore-vision",
		providerServerId: "111556",
		imageTag: "browser-editor-vision",
		features: { llm_qwen38_vision: "pass", llm_qwen9b: "fail" },
		lastSeenAt: now,
	});
	const look = { id: "look-1", userId: "owner", tool: "look_plan_ideas", args: { prompt: "three morning looks" }, createdAt: now };
	const ideas = { id: "ideas-1", userId: "owner", tool: "clip_generate_ideas", args: {}, createdAt: now };
	const machines = [old27b, comfy, vision, editor];
	const on = (m: typeof editor) => assignForInstance({
		instanceId: m.instanceId,
		machine: m,
		machines: machines,
		occupancy: [],
		interactiveJobs: [look, ideas],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(on(editor).comfyJobs.map((job) => job.tool).join(","), "clip_generate_ideas");
	for (const other of [old27b, comfy, vision]) {
		assert.equal(on(other).comfyJobs.length, 0, other.instanceId);
		assert.equal(on(other).users.length, 0, other.instanceId);
	}
});

test("no language job reaches a box that still reports Qwen 3.8 27B", () => {
	const now = Date.now();
	const old27b = machine({
		instanceId: "clore-old-27b",
		providerServerId: "106235",
		imageTag: "clore-sha",
		gpuMode: "llm",
		features: { llm_qwen38: "pass" },
		lastSeenAt: now,
	});
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		gpuMode: "idle",
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const tools = ["generate_social_meta", "clip_generate_ideas", "director_ask"];
	const jobs = tools.map((tool, i) => ({ id: `job-${i}`, userId: `user-${i}`, tool, args: { prompt: "p", transcript: "t" }, createdAt: now }));
	const machines = [old27b, editor];
	for (const one of jobs) {
		const on27 = assignForInstance({
		instanceId: old27b.instanceId,
		machine: old27b,
		machines: machines,
		occupancy: [],
		interactiveJobs: [one],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
		const on9 = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: machines,
		occupancy: [],
		interactiveJobs: [one],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
		assert.equal(on27.comfyJobs.length, 0, one.tool);
		assert.equal(on27.users.length, 0, one.tool);
		assert.ok(on9.comfyJobs.some((job) => job.tool === one.tool), one.tool);
	}
	// Even a job pinned to it, and even as the only box up.
	const pinned = { ...jobs[2], args: { prompt: "p", __instanceId: old27b.instanceId } };
	assert.equal(assignForInstance({
		instanceId: old27b.instanceId,
		machine: old27b,
		machines: [old27b],
		occupancy: [],
		interactiveJobs: [pinned],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	}).comfyJobs.length, 0);
	assert.equal(assignForInstance({
		instanceId: old27b.instanceId,
		machine: old27b,
		machines: [old27b],
		occupancy: [],
		interactiveJobs: [jobs[0]],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	}).comfyJobs.length, 0);
	assert.equal(directorAskTarget([old27b], now), "none");
	assert.equal(directorAskTarget(machines, now), "qwen9b");
	assert.equal(chooseDirectorQuestionBox([old27b], [], now, []), null);
	// An editor that fails the 9B check takes none of it either.
	const noWeights = { ...editor, features: { llm_qwen9b: "fail" as const } };
	assert.equal(assignForInstance({
		instanceId: noWeights.instanceId,
		machine: noWeights,
		machines: [noWeights],
		occupancy: [],
		interactiveJobs: [jobs[0]],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	}).comfyJobs.length, 0);
});

test("a vision box takes vision jobs and does not open Chrome", () => {
	const now = Date.now();
	const vision = machine({
		instanceId: "clore-vision",
		imageTag: "browser-editor-vision",
		maxContexts: 3,
		vramGb: 12,
		features: {
			webgpu_adapter: "pass",
			llm_qwen38_vision: "pass",
			llm_qwen9b: "fail",
		},
	});
	const result = assignForInstance({
		instanceId: "clore-vision",
		machine: vision,
		machines: [vision],
		occupancy: [],
		interactiveJobs: [
			job("editor", "template_render_video"),
			job("ideas", "clip_generate_ideas"),
			{ id: "see-1", userId: "see", tool: "media_understand", args: {}, createdAt: now },
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.users.filter((u) => u.userId === "editor").length, 0);
	assert.equal(result.users.filter((u) => u.userId === "ideas").length, 0);
	assert.ok(result.comfyJobs.some((j) => j.tool === "media_understand"));
});

test("a language-only box never opens Chrome, whatever gpu_mode it shows", () => {
	const now = Date.now();
	// The 27B box idle between questions: gpu_mode idle, eight contexts, Chrome allowed on paper.
	const language = machine({
		instanceId: "clore-27b",
		providerServerId: "106235",
		imageTag: "clore-sha-d09d3de",
		gpuMode: "idle",
		llmOnly: true,
		maxContexts: 8,
		notes: "llm-only",
		features: { webgpu_adapter: "pass", llm_qwen38: "pass", txt2img: "pass", render_export: "pass" },
	});
	const result = assignForInstance({
		instanceId: "clore-27b",
		machine: language,
		machines: [language],
		occupancy: [],
		interactiveJobs: [job("editor", "template_render_video"), job("ideas", "clip_generate_ideas")],
		backgroundJobs: [job("bg", "template_render_video")],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.users.filter((u) => u.userId === "editor").length, 0, "no Chrome user for the render");
	assert.equal(result.users.filter((u) => u.userId === "bg").length, 0, "no background Chrome either");
	// A box left in gpuMode llm takes neither: no language job goes to a 27B box.
	const loaded = { ...language, gpuMode: "llm" as const };
	const whenLoaded = assignForInstance({
		instanceId: "clore-27b",
		machine: loaded,
		machines: [loaded],
		occupancy: [],
		interactiveJobs: [job("editor", "template_render_video"), job("ideas", "clip_generate_ideas")],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(whenLoaded.comfyJobs.length, 0);
	assert.equal(whenLoaded.users.length, 0);
	assert.equal(languageOnly({ gpuMode: "idle", llmOnly: true }), true);
	assert.equal(languageOnly({ gpuMode: "llm" }), true);
	assert.equal(languageOnly({ gpuMode: "idle" }), false);
	// The controller skips Chrome on that box too, in both drains.
	const controller = readFileSync(join(process.cwd(), "workers/ai-image-video/src/controller.mjs"), "utf8");
	assert.ok((controller.match(/llmOnlyBox\(\)\) \{\s*console\.log\(`\[drain\] skip/g) ?? []).length >= 1);
	assert.match(controller, /WORKER_NO_CHROME === "1" \|\| llmOnlyBox\(\)/);
});

test("a render goes to the 9B editor when it is up, so the vision card stays free for QC", () => {
	const now = Date.now();
	const qwen = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		vramGb: 12,
		maxContexts: 3,
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const vision = machine({
		instanceId: "clore-vision",
		imageTag: "browser-editor-vision",
		vramGb: 12,
		maxContexts: 3,
		features: { webgpu_adapter: "pass", llm_qwen38_vision: "pass", llm_qwen9b: "fail" },
		lastSeenAt: now,
	});
	const jobs = [job("render", "generate_run"), job("edit", "editor_set_text")];
	const run = (target: typeof qwen) =>
		assignForInstance({
			instanceId: target.instanceId,
			machine: target,
			machines: [qwen, vision],
			occupancy: [],
			interactiveJobs: jobs,
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		});
	const onVision = run(vision);
	assert.equal(onVision.users.filter((u) => u.userId === "render").length, 0);
	assert.equal(onVision.users.filter((u) => u.userId === "edit").length, 0);
	assert.ok(run(qwen).users.some((u) => u.userId === "render"));
	assert.ok(run(qwen).users.some((u) => u.userId === "edit"));
});

test("a render waits when the 9B editor is down instead of opening Chrome on vision", () => {
	const now = Date.now();
	const qwen = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		vramGb: 12,
		maxContexts: 3,
		status: "unhealthy",
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now - 10 * 60_000,
	});
	const vision = machine({
		instanceId: "clore-vision",
		imageTag: "browser-editor-vision",
		vramGb: 12,
		maxContexts: 3,
		features: { webgpu_adapter: "pass", llm_qwen38_vision: "pass", llm_qwen9b: "fail" },
		lastSeenAt: now,
	});
	const jobs = [job("render", "generate_run"), job("edit", "editor_set_text")];
	const onVision = assignForInstance({
		instanceId: vision.instanceId,
		machine: vision,
		machines: [qwen, vision],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onVision.users.filter((u) => u.userId === "render").length, 0);
	assert.equal(onVision.users.filter((u) => u.userId === "edit").length, 0);
});

test("a full editor fleet gives the new user the seat that has gone longest without an edit", () => {
	const now = 10_000;
	const seat = (
		userId: string,
		instanceId: string,
		_lastEditAt: number,
		assignedAt: number,
	): OccupancyRow => ({
		userId,
		instanceId,
		occupying: true,
		assignedAt,
		lastServedAt: null,
		jobsServedThisTurn: 1,
		jobClass: "chrome_interactive",
	});
	const qwen = machine({
		instanceId: "qwen",
		imageTag: "browser-editor",
		maxContexts: 3,
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass" },
		lastSeenAt: now,
	});
	const vision = machine({
		instanceId: "vision",
		imageTag: "browser-editor-vision",
		maxContexts: 3,
		features: { llm_gemma270m: "pass", llm_qwen38_vision: "pass", webgpu_adapter: "pass" },
		lastSeenAt: now,
	});
	const edits = new Map<string, number>([
		["oldest", 1],
		["middle", 2],
		["bumper", 3],
		["v1", 4],
		["v2", 5],
		["v3", 6],
	]);
	const occupancy: OccupancyRow[] = [
		seat("oldest", "qwen", 1, 1),
		seat("middle", "qwen", 2, 2),
		seat("bumper", "qwen", 3, 100),
		seat("v1", "vision", 4, 4),
		seat("v2", "vision", 5, 5),
		seat("v3", "vision", 6, 6),
	];
	const fresh = assignForInstance({
		instanceId: "qwen",
		machine: qwen,
		machines: [qwen, vision],
		occupancy,
		interactiveJobs: [{ id: "n", userId: "newer", tool: "editor_set_text", args: {}, createdAt: 200 }],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
		editorLastEditAt: edits,
	});
	assert.equal(
		fresh.occupancyUpdates.find((u) => u.op === "yield")?.userId,
		"oldest",
	);
	assert.equal(
		fresh.occupancyUpdates.filter((u) => u.op === "yield").length,
		1,
	);

	const rendering = assignForInstance({
		instanceId: "qwen",
		machine: qwen,
		machines: [qwen, vision],
		occupancy,
		interactiveJobs: [{ id: "n", userId: "newer", tool: "editor_set_text", args: {}, createdAt: 200 }],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
		editorLastEditAt: edits,
		renderingUserIds: new Set(["oldest"]),
	});
	assert.equal(
		rendering.occupancyUpdates.find((u) => u.op === "yield")?.userId,
		"middle",
	);

	const laterEdits = new Map(edits);
	laterEdits.set("bumper", 1);
	laterEdits.set("middle", 4);
	const bumped: OccupancyRow[] = [
		...occupancy
			.filter((row) => row.userId !== "oldest")
			.map((row) =>
				row.userId === "bumper" ? { ...row, assignedAt: 160 } : row,
			),
		seat("sat", "qwen", 30, 3),
		{
			userId: "oldest",
			instanceId: "qwen",
			occupying: false,
			assignedAt: 1,
			lastServedAt: 150,
			jobsServedThisTurn: 0,
			jobClass: "chrome_interactive",
		},
	];
	laterEdits.set("sat", 30);
	const again = assignForInstance({
		instanceId: "qwen",
		machine: qwen,
		machines: [qwen, vision],
		occupancy: bumped,
		interactiveJobs: [
			{ id: "ask", userId: "oldest", tool: "editor_set_text", args: {}, createdAt: 300 },
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
		editorLastEditAt: laterEdits,
	});
	assert.equal(
		again.occupancyUpdates.find((u) => u.op === "yield")?.userId,
		"middle",
		"the returning user takes the longest-idle edit, not the person who just sat down",
	);
});

test("video, audio, gif, and frame exports keep their editor seat", () => {
	for (const tool of [
		"generate_run",
		"template_render_video",
		"editor_export_audio",
		"template_render_audio",
		"editor_render_gif",
		"template_render_gif",
		"queue_render_frames",
	]) {
		assert.equal(browserExportInProgress(tool), true, tool);
	}
	assert.equal(browserExportInProgress("editor_set_text"), false);
	const victim = pickEditorBumpVictim({
		seats: [
			{ userId: "exporting", instanceId: "qwen", assignedAt: 1, lastEditAt: 1 },
			{ userId: "idle", instanceId: "qwen", assignedAt: 2, lastEditAt: 5 },
		],
		renderingUserIds: new Set(["exporting"]),
		seatedAfter: null,
	});
	assert.equal(victim?.userId, "idle");
});

test("a Qwen 9B 3060 does not take vision jobs", () => {
	const now = Date.now();
	const qwen = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		vramGb: 12,
		gpuModel: "RTX 3060",
		features: { llm_qwen9b: "pass", llm_qwen38_vision: "fail" },
	});
	const vision = machine({
		instanceId: "vision-3060",
		provider: "salad",
		imageTag: "browser-editor-vision",
		vramGb: 12,
		gpuModel: "RTX 3060",
		features: {
			llm_qwen9b: "fail",
			llm_qwen38_vision: "pass",
			vision_index: "pass",
			segments_clip: "pass",
		},
	});
	const jobs = [
		{ id: "see", userId: "see", tool: "media_understand", args: {}, createdAt: now },
		{ id: "idx", userId: "idx", tool: "source_index_vision", args: {}, createdAt: now },
		{ id: "seg", userId: "seg", tool: "source_index_segments", args: {}, createdAt: now },
		{ id: "ideas", userId: "ideas", tool: "clip_generate_ideas", args: {}, createdAt: now },
	];
	const onQwen = assignForInstance({
		instanceId: "qwen-9b",
		machine: qwen,
		machines: [qwen, vision],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		onQwen.comfyJobs.map((job) => job.tool),
		["clip_generate_ideas"],
	);
	assert.equal(onQwen.users.filter((u) => u.userId === "ideas").length, 0);
	const onVision = assignForInstance({
		instanceId: "vision-3060",
		machine: vision,
		machines: [qwen, vision],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onVision.users.filter((u) => u.userId === "ideas").length, 0);
	const tools = onVision.comfyJobs.map((j) => j.tool).sort();
	assert.deepEqual(tools, [
		"media_understand",
		"source_index_segments",
		"source_index_vision",
	]);
});

test("a vision box does not take work whose weights are still downloading", () => {
	const now = Date.now();
	const vision = machine({
		instanceId: "vision-3060",
		imageTag: "browser-editor-vision",
		features: { llm_qwen38_vision: "pass", llm_qwen9b: "fail" },
	});
	const jobs = [
		{ id: "see", userId: "see", tool: "media_understand", args: {}, createdAt: now },
		{ id: "idx", userId: "idx", tool: "source_index_vision", args: {}, createdAt: now },
	];
	const waiting = assignForInstance({
		instanceId: vision.instanceId,
		machine: vision,
		machines: [vision],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		waiting.comfyJobs.map((job) => job.tool),
		["media_understand"],
	);
	const cold = machine({
		...vision,
		features: { llm_qwen9b: "fail" },
	});
	const none = assignForInstance({
		instanceId: cold.instanceId,
		machine: cold,
		machines: [cold],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(none.comfyJobs.length, 0);
});

test("card meaning vectors go to no machine: only a person's own tab makes them", () => {
	const now = Date.now();
	const vision = (instanceId: string, features: Record<string, "pass" | "fail">, imageTag = "vision-sha-d0fdd00") =>
		machine({ instanceId, provider: "salad", imageTag, gpuMode: "llm", features, lastSeenAt: now });
	const withText = vision("vision-text", { vision_index: "pass", segments_clip: "pass", text_embed: "pass" });
	const before = vision("vision-before", { vision_index: "pass", segments_clip: "pass" });
	const missing = vision("vision-missing", { vision_index: "pass", segments_clip: "pass", text_embed: "fail" });
	const cloreVision = vision("clore-vision", { llm_qwen38_vision: "pass", text_embed: "pass" }, "browser-editor-vision-sha-d0fdd00");
	const gpu = machine({
		instanceId: "gpu-aws-owner",
		provider: "own_gpu",
		imageTag: "own-gpu",
		dedicatedUserId: "owner",
		features: { vision_index: "pass", text_embed: "pass" },
		lastSeenAt: now,
	});
	const comfy = machine({ instanceId: "clore-3090", features: { ...machine().features, comfy_install: "pass", text_embed: "pass" } });
	const all = [withText, before, missing, cloreVision, gpu, comfy];
	const jobs = [
		{ id: "cards", userId: "someone", tool: "source_embed_cards", args: { texts: [{ id: "c1", text: "a red car" }] }, createdAt: now },
		{ id: "seg", userId: "someone", tool: "source_index_segments", args: {}, createdAt: now },
	];
	const takes = (m: MachineView) =>
		assignForInstance({
			instanceId: m.instanceId,
			machine: m,
			machines: all,
			occupancy: [],
			interactiveJobs: jobs,
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		}).comfyJobs.map((j) => j.tool);
	// A box on an older image may still report the retired text model (text_embed): it changes nothing.
	for (const m of [withText, cloreVision, before, missing, gpu, comfy]) {
		assert.ok(!takes(m).includes("source_embed_cards"), `${m.instanceId} gets no card work`);
	}
	// The CLIP rule is unchanged beside it: the files decide.
	assert.ok(takes(before).includes("source_index_segments"));
	assert.ok(!takes(gpu).includes("source_index_segments"));
});

test("a Gemma-ready vision box does not win language ahead of the 9B image", () => {
	const now = Date.now();
	const vision = machine({
		instanceId: "vision-3060",
		imageTag: "browser-editor-vision",
		features: { llm_gemma270m: "pass", llm_qwen9b: "fail" },
	});
	const qwen = machine({
		instanceId: "qwen-9b",
		imageTag: "browser-editor",
		features: { llm_qwen9b: "pass", llm_gemma270m: "fail" },
	});
	const light = machine({
		instanceId: "light",
		provider: "salad",
		imageTag: "browser-editor-light",
		features: { llm_gemma270m: "pass" },
	});
	assert.equal(readyBrowserEditor([vision, qwen], now)?.instanceId, "qwen-9b");
	assert.equal(readyBrowserEditor([vision], now), null);
	assert.equal(readyBrowserEditor([vision, light], now)?.instanceId, "light");
	const ideas = {
		id: "ideas",
		userId: "ideas",
		tool: "clip_generate_ideas",
		args: {},
		createdAt: now,
	};
	const onLight = assignForInstance({
		instanceId: "light",
		machine: light,
		machines: [vision, light],
		occupancy: [],
		interactiveJobs: [ideas],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onLight.users.length, 0);
});

test("a user's own GPU machine takes only its owner's image and video jobs", () => {
	const now = Date.now();
	const gpu = machine({
		instanceId: "gpu-aws-owner",
		provider: "own_gpu",
		dedicatedUserId: "owner",
		imageTag: "own-gpu",
		lastSeenAt: now,
	});
	const other = machine({
		instanceId: "gpu-aws-other",
		provider: "own_gpu",
		dedicatedUserId: "other",
		imageTag: "own-gpu",
		lastSeenAt: now,
	});
	const clore = machine({
		instanceId: "3090",
		features: { comfy_image_edit: "pass", comfy_install: "pass" },
	});
	const compose = {
		id: "compose-1",
		userId: "owner",
		tool: "editor_compose_image",
		args: { prompt: "a street" },
		createdAt: now,
	};
	const onGpu = assignForInstance({
		instanceId: gpu.instanceId,
		machine: gpu,
		machines: [gpu, other, clore],
		occupancy: [],
		interactiveJobs: [compose],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onGpu.comfyJobs[0]?.jobId, "compose-1");
	const onOther = assignForInstance({
		instanceId: other.instanceId,
		machine: other,
		machines: [gpu, other, clore],
		occupancy: [],
		interactiveJobs: [compose],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onOther.comfyJobs.length, 0);
	const onClore = assignForInstance({
		instanceId: clore.instanceId,
		machine: clore,
		machines: [gpu, other, clore],
		occupancy: [],
		interactiveJobs: [compose],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.comfyJobs.length, 0);
});

test("a user's own GPU machine takes its owner's scene and leaves the room to Clore", () => {
	const now = Date.now();
	const gpu = machine({
		instanceId: "gpu-aws-owner",
		provider: "own_gpu",
		dedicatedUserId: "owner",
		imageTag: "own-gpu",
		lastSeenAt: now,
	});
	const clore = machine({
		instanceId: "3090",
		features: { comfy_set_cuboid: "pass", comfy_install: "pass", comfy_i2v: "pass" },
	});
	const room = {
		id: "room-1",
		userId: "owner",
		tool: "set_generate_room",
		args: { room: { photos: [{ url: "https://cdn.example/a.jpg", face: "PosZ" }] } },
		createdAt: now,
	};
	const scene = {
		id: "scene-1",
		userId: "owner",
		tool: "editor_animate_scene",
		args: {
			image: "https://cdn.example/living-a.jpg",
			endImage: "https://cdn.example/living-b.jpg",
		},
		createdAt: now,
	};
	const onGpu = assignForInstance({
		instanceId: gpu.instanceId,
		machine: gpu,
		machines: [gpu, clore],
		occupancy: [],
		interactiveJobs: [room, scene],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		onGpu.comfyJobs.map((job) => job.jobId),
		["scene-1"],
	);
	const onClore = assignForInstance({
		instanceId: clore.instanceId,
		machine: clore,
		machines: [gpu, clore],
		occupancy: [],
		interactiveJobs: [room],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.comfyJobs[0]?.jobId, "room-1");
	const cloreAlone = assignForInstance({
		instanceId: clore.instanceId,
		machine: clore,
		machines: [clore],
		occupancy: [],
		interactiveJobs: [room],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(cloreAlone.comfyJobs[0]?.jobId, "room-1");
});

test("a user's own GPU machine takes its owner's upscale and holds it off Clore", () => {
	const now = Date.now();
	const gpu = machine({
		instanceId: "gpu-aws-owner",
		provider: "own_gpu",
		dedicatedUserId: "owner",
		imageTag: "own-gpu",
		lastSeenAt: now,
	});
	const clore = machine({
		instanceId: "3090",
		features: { comfy_upscale: "pass", comfy_install: "pass" },
	});
	const upscale = {
		id: "up-1",
		userId: "owner",
		tool: "editor_upscale_video",
		args: { video: "https://cdn.example/clip.mp4", scale: 2 },
		createdAt: now,
	};
	const onGpu = assignForInstance({
		instanceId: gpu.instanceId,
		machine: gpu,
		machines: [gpu, clore],
		occupancy: [],
		interactiveJobs: [upscale],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onGpu.comfyJobs[0]?.jobId, "up-1");
	const onClore = assignForInstance({
		instanceId: clore.instanceId,
		machine: clore,
		machines: [gpu, clore],
		occupancy: [],
		interactiveJobs: [upscale],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.comfyJobs.length, 0);
	const cloreAlone = assignForInstance({
		instanceId: clore.instanceId,
		machine: clore,
		machines: [clore],
		occupancy: [],
		interactiveJobs: [upscale],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(cloreAlone.comfyJobs[0]?.jobId, "up-1");
});

test("a user's own GPU machine takes its owner's face compare, and Clore takes it when no own machine is up", () => {
	const now = Date.now();
	const gpu = machine({
		instanceId: "gpu-aws-owner",
		provider: "own_gpu",
		dedicatedUserId: "owner",
		imageTag: "own-gpu",
		lastSeenAt: now,
	});
	const clore = machine({
		instanceId: "3090",
		features: { comfy_talking_scene: "pass", comfy_install: "pass" },
	});
	const compare = {
		id: "cmp-1",
		userId: "owner",
		tool: "editor_compare_media",
		args: { images: ["https://cdn.example/a.jpg"] },
		createdAt: now,
	};
	const onGpu = assignForInstance({
		instanceId: gpu.instanceId,
		machine: gpu,
		machines: [gpu, clore],
		occupancy: [],
		interactiveJobs: [compare],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		onGpu.comfyJobs.map((job) => job.tool),
		["editor_compare_media"],
	);
	const onClore = assignForInstance({
		instanceId: clore.instanceId,
		machine: clore,
		machines: [gpu, clore],
		occupancy: [],
		interactiveJobs: [compare],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		onClore.comfyJobs.map((job) => job.tool),
		[],
	);
	const cloreAlone = assignForInstance({
		instanceId: clore.instanceId,
		machine: clore,
		machines: [clore],
		occupancy: [],
		interactiveJobs: [compare],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		cloreAlone.comfyJobs.map((job) => job.tool).sort(),
		["editor_compare_media"],
	);
});

test("history row is not occupancy", () => {
	const now = 1_000_000;
	const row: OccupancyRow = {
		userId: "a",
		instanceId: "m1",
		occupying: false,
		assignedAt: now - 1000,
		lastServedAt: now - 1000,
		jobsServedThisTurn: 3,
	};
	assert.equal(isLiveOccupancy(row, now), false);
});

test("yield is returned even when the machine is full", () => {
	const now = Date.now();
	const occupancy: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: machine({ contexts: 1 }),
		machines: [machine()],
		occupancy,
		interactiveJobs: [job("a"), job("b")],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.yield, true, "full + waiter → yield");
	assert.ok(
		result.users.some((u) => u.userId === "a" && u.yield) ||
			result.occupancyUpdates.some((u) => u.op === "yield"),
		"hosted user is told to yield",
	);
	assert.equal(
		result.users.filter((u) => u.userId === "b").length,
		0,
		"no new user while full",
	);
});

test("idle machine 2 transcribes only when no unassigned user is waiting", () => {
	assert.equal(
		shouldGrantBackground({
			thisInstanceOccupyingInteractive: false,
			unassignedInteractiveWaiting: false,
			gpuMode: "idle",
		}),
		true,
	);
	assert.equal(
		shouldGrantBackground({
			thisInstanceOccupyingInteractive: false,
			unassignedInteractiveWaiting: true,
			gpuMode: "idle",
		}),
		false,
		"user waiting + other machine busy → no background grant",
	);
	assert.equal(
		shouldGrantBackground({
			thisInstanceOccupyingInteractive: true,
			unassignedInteractiveWaiting: false,
			gpuMode: "chrome",
		}),
		false,
	);
});

test("one user's many jobs count as one contending user", () => {
	const now = Date.now();
	const ids = contendingUsers({
		interactiveUserIds: ["bulk", "bulk", "other"],
		occupancy: [
			{
				userId: "held",
				instanceId: "m1",
				occupying: true,
				assignedAt: now,
				lastServedAt: null,
				jobsServedThisTurn: 1,
			},
		],
		now,
	});
	assert.deepEqual([...new Set(ids)].sort(), ["bulk", "other"]);
});

test("an idle box is not busy — scheduler still lands jobs", () => {
	const now = Date.now();
	assert.equal(
		isMachineBusy(machine({ gpuMode: "idle", contexts: 0 }), [], now),
		false,
	);
});

test("Comfy holds the GPU with contexts=0", () => {
	const now = Date.now();
	assert.equal(
		isMachineBusy(machine({ gpuMode: "comfy", contexts: 0 }), [], now),
		true,
	);
	assert.equal(
		isMachineBusy(machine({ gpuMode: "llm", contexts: 0 }), [], now),
		true,
		"pinned / in-flight Qwen holds the GPU like comfy",
	);
	assert.equal(
		isMachineBusy(machine({ gpuMode: "idle", contexts: 0 }), [], now),
		false,
	);
	assert.equal(
		isMachineBusy(
			machine({ gpuMode: "idle", contexts: 0, livestreamMode: "playlist" }),
			[],
			now,
		),
		false,
		"playlist copy ingest is CPU — not busy for generate",
	);
	assert.equal(
		isMachineBusy(
			machine({ gpuMode: "idle", contexts: 0, livestreamMode: "live" }),
			[],
			now,
		),
		true,
		"live compositor holds the GPU like comfy",
	);
});

test("never start Comfy while Chrome jobs are in-flight", () => {
	assert.equal(
		canStartComfy({ gpuMode: "chrome", chromeActiveJobs: 1, chromeContexts: 1 })
			.ok,
		false,
	);
	assert.equal(
		canStartComfy({ gpuMode: "idle", chromeActiveJobs: 0, chromeContexts: 0 })
			.ok,
		true,
	);
});

test("never start Chrome until Python is /free'd and stopped", () => {
	assert.equal(
		canStartChrome({ gpuMode: "comfy", comfyBusy: false, comfyAlive: true }).ok,
		false,
	);
	assert.equal(
		canStartChrome({ gpuMode: "idle", comfyBusy: false, comfyAlive: false }).ok,
		true,
	);
});

test("Comfy jobs count as user occupancy", () => {
	const now = Date.now();
	const m = machine({
		features: {
			...machine().features,
			comfy_txt2img: "pass",
			comfy_install: "pass",
		},
		gpuMode: "idle",
	});
	const result = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [
			{
				id: "j1",
				userId: "u",
				tool: "editor_generate_image",
				args: {},
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(
		result.comfyJobs.length >= 1 ||
			result.occupancyUpdates.some((u) => u.op === "occupy"),
	);
	assert.equal(result.backgroundUsers.length, 0);
});

test("quantum yields only when waiters exceed free slots", () => {
	assert.equal(
		shouldYieldQuantum({
			jobsServedThisTurn: 1,
			assignedAt: 0,
			now: 10_000,
			quantumJobs: 1,
			quantumSec: 0,
			waitingExceedsFreeSlots: false,
		}),
		false,
	);
	assert.equal(
		shouldYieldQuantum({
			jobsServedThisTurn: 1,
			assignedAt: 0,
			now: 10_000,
			quantumJobs: 1,
			quantumSec: 0,
			waitingExceedsFreeSlots: true,
		}),
		true,
	);
});

test("pending is the only assigner; dispatch must not grab a box", () => {
	const trigger = read("lib/mcp/salad-trigger.ts");
	assert.match(trigger, /liveOccupancyForUser/);
	assert.match(trigger, /gpuMode === "comfy"/);
	assert.doesNotMatch(
		trigger,
		/pickMachine\(/,
		"ensureCloudWorker must not pick a new machine",
	);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /ensureSaladWorker|ensureCloudWorker/);
});

test("Chrome XOR Comfy teardown lives in the controller", () => {
	const gpu = read("workers/ai-image-video/src/gpu-mode-state.mjs");
	assert.match(gpu, /pool.shutdown/);
	assert.match(gpu, /stopComfy/);
	assert.match(gpu, /startComfy/);
	assert.match(gpu, /startLlm/);
	assert.match(gpu, /stopLlm/);
	assert.match(gpu, /livestreamMode=live/);
	assert.doesNotMatch(gpu, /stopStream/);
	const comfy = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(comfy, /\/free/);
	assert.match(comfy, /127\.0\.0\.1/);
});

test("live compositor assigns no generate/Comfy jobs", () => {
	const now = Date.now();
	const m = machine({ livestreamMode: "live", gpuMode: "chrome", contexts: 1 });
	const result = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [job("u")],
		backgroundJobs: [job("bg")],
		now,
		quantumJobs: 3,
		quantumSec: 120,
	});
	assert.deepEqual(result.users, []);
	assert.deepEqual(result.comfyJobs, []);
	assert.deepEqual(result.backgroundUsers, []);
});

test("nextMode prefers chrome interactive over comfy over background", () => {
	assert.equal(
		nextModeAfterJobs({
			gpuMode: "idle",
			wantChrome: true,
			wantComfy: true,
			wantBackground: true,
			chromeActiveJobs: 0,
			comfyBusy: false,
		}),
		"chrome",
	);
});

test("dedicated box ignores other users unless __instanceId pins an admin test", () => {
	const now = Date.now();
	const features = {
		webgpu_adapter: "pass" as const,
		txt2img: "pass" as const,
		render_export: "pass" as const,
		comfy_install: "pass" as const,
		comfy_txt2img: "pass" as const,
	};
	const ded = machine({ instanceId: "d1", dedicatedUserId: "owner", features });
	const shared = machine({ instanceId: "s1", features });
	const ownerJob = job("owner", "editor_generate_image");
	const otherJob = job("other", "editor_generate_image");
	const onDedicated = assignForInstance({
		instanceId: "d1",
		machine: ded,
		machines: [ded, shared],
		occupancy: [],
		interactiveJobs: [ownerJob, otherJob],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 0,
	});
	assert.equal(
		onDedicated.comfyJobs.some((u) => u.userId === "owner"),
		true,
	);
	assert.equal(
		onDedicated.comfyJobs.some((u) => u.userId === "other"),
		false,
	);

	const onShared = assignForInstance({
		instanceId: "s1",
		machine: shared,
		machines: [ded, shared],
		occupancy: [],
		interactiveJobs: [ownerJob, otherJob],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 0,
	});
	assert.equal(
		onShared.comfyJobs.some((u) => u.userId === "owner"),
		false,
	);
	assert.equal(
		onShared.comfyJobs.some((u) => u.userId === "other"),
		true,
	);

	const pinned: PendingJob = {
		...otherJob,
		args: { __instanceId: "d1" },
	};
	const admin = assignForInstance({
		instanceId: "d1",
		machine: ded,
		machines: [ded, shared],
		occupancy: [],
		interactiveJobs: [pinned],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 0,
	});
	assert.equal(
		admin.comfyJobs.some((u) => u.userId === "other"),
		true,
	);
});

test("busy dedicated box queues the owner; down dedicated box spills to shared", () => {
	const now = Date.now();
	const features = {
		webgpu_adapter: "pass" as const,
		txt2img: "pass" as const,
		render_export: "pass" as const,
		comfy_install: "pass" as const,
		comfy_txt2img: "pass" as const,
	};
	const ownerJob = job("owner", "editor_generate_image");
	const otherJob = job("other", "editor_generate_image");
	const busyDed = machine({ instanceId: "d1", dedicatedUserId: "owner", features });
	const shared = machine({ instanceId: "s1", features });
	const occupancy: OccupancyRow[] = [
		{
			userId: "owner",
			instanceId: "d1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
		},
	];
	const queuedOnShared = assignForInstance({
		instanceId: "s1",
		machine: shared,
		machines: [busyDed, shared],
		occupancy,
		interactiveJobs: [ownerJob, otherJob],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 0,
	});
	assert.equal(
		queuedOnShared.comfyJobs.some((u) => u.userId === "owner"),
		false,
	);
	assert.equal(
		queuedOnShared.comfyJobs.some((u) => u.userId === "other"),
		true,
	);

	const down = machine({
		instanceId: "d1",
		dedicatedUserId: "owner",
		status: "unhealthy",
	});
	const spilled = assignForInstance({
		instanceId: "s1",
		machine: shared,
		machines: [down, shared],
		occupancy: [],
		interactiveJobs: [ownerJob],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 0,
	});
	assert.equal(
		spilled.comfyJobs.some((u) => u.userId === "owner"),
		true,
	);
});

test("pickMachineForUser stays on an up dedicated box and spills only when it is down", () => {
	const now = Date.now();
	const ded = machine({ instanceId: "d1", dedicatedUserId: "owner" });
	const shared = machine({ instanceId: "s1" });
	assert.equal(
		pickMachineForUser({
			userId: "owner",
			feature: null,
			machines: [ded, shared],
			occupancy: [],
			now,
		})?.instanceId,
		"d1",
	);
	assert.equal(
		pickMachineForUser({
			userId: "other",
			feature: null,
			machines: [ded, shared],
			occupancy: [],
			now,
		})?.instanceId,
		"s1",
	);
	const warming = machine({
		instanceId: "d1",
		dedicatedUserId: "owner",
		status: "warming",
	});
	assert.equal(
		pickMachineForUser({
			userId: "owner",
			feature: null,
			machines: [warming, shared],
			occupancy: [],
			now,
		})?.instanceId,
		"s1",
	);
	const busyOcc: OccupancyRow[] = [
		{
			userId: "owner",
			instanceId: "d1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
		},
	];
	assert.equal(
		pickMachineForUser({
			userId: "owner",
			feature: null,
			machines: [ded, shared],
			occupancy: busyOcc,
			now,
		})?.instanceId,
		"d1",
		"already occupying their box stays there",
	);
});

test("contendingUsers skips owners whose dedicated box is up, not owners whose box is down", () => {
	const now = Date.now();
	assert.deepEqual(
		contendingUsers({
			interactiveUserIds: ["owner", "other"],
			occupancy: [],
			now,
			machines: [machine({ dedicatedUserId: "owner" })],
		}),
		["other"],
	);
	assert.deepEqual(
		contendingUsers({
			interactiveUserIds: ["owner", "other"],
			occupancy: [],
			now,
			machines: [machine({ dedicatedUserId: "owner", status: "unhealthy" })],
		}).sort(),
		["other", "owner"],
	);
});

test("QC sidecar does not occupy Chrome", () => {
	const now = Date.now();
	const m = machine({
		instanceId: "vision-1",
		imageTag: "browser-editor-vision",
		gpuMode: "idle",
		features: { ...machine().features, llm_qwen38_vision: "pass" },
	});
	const qc = assignForInstance({
		instanceId: "vision-1",
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [
			{
				id: "q1",
				userId: "u",
				tool: "queue_qc_render",
				args: { videoUrl: "https://example.com/clip.mp4" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(qc.users.length, 0);
	assert.equal(qc.comfyJobs.length, 1);
	assert.equal(qc.comfyJobs[0].tool, "queue_qc_render");
});

test("vision language mode still takes understand and layout QC, not the 27B", () => {
	const now = Date.now();
	const bootPrefetch = {
		running: false,
		current: null,
		done: ["nsfw-384"],
		failed: ["qwen38-27b"],
		bundles: { "nsfw-384": "ready", "qwen38-27b": "failed" },
	};
	const features = reconcileWeightFeatures(
		{
			...machine().features,
			llm_qwen38_vision: "pass",
			vision_index: "pass",
			llm_qwen38: "pass",
		},
		bootPrefetch,
	);
	const vision = machine({
		instanceId: "vision-1",
		imageTag: "browser-editor-vision-sha-d0fdd00",
		gpuMode: "llm",
		priceUsdPerHour: 1.8,
		features,
	});
	const language = machine({
		instanceId: "lang",
		providerServerId: "106235",
		imageTag: "clore-sha-d09d3de",
		gpuMode: "llm",
		priceUsdPerHour: 4,
		features: { llm_qwen38: "pass" },
	});
	const assigned = assignForInstance({
		instanceId: "vision-1",
		machine: vision,
		machines: [vision, language],
		occupancy: [],
		interactiveJobs: [
			{
				id: "u1",
				userId: "u",
				tool: "media_understand",
				args: { videoUrl: "https://example.com/clip.mp4" },
				createdAt: now,
			},
			{
				id: "q1",
				userId: "u",
				tool: "queue_qc_render",
				args: { videoUrl: "https://example.com/clip.mp4" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		assigned.comfyJobs.map((job) => job.tool).sort(),
		["media_understand", "queue_qc_render"],
	);
	assert.equal(
		pickMachineForUser({
			userId: "u",
			feature: "llm_qwen38",
			machines: [vision, language],
			occupancy: [],
			now,
		})?.instanceId,
		undefined,
		"no box is picked for Qwen 3.8 27B",
	);
	assert.equal(
		pickMachineForUser({
			userId: "u",
			feature: "llm_qwen38_vision",
			machines: [vision, language],
			occupancy: [],
			now,
		})?.instanceId,
		"vision-1",
	);
	const mislabeled = machine({
		instanceId: "vision-1",
		imageTag: "browser-editor-vision-sha-d0fdd00",
		gpuMode: "llm",
		priceUsdPerHour: 1.8,
		features: { llm_qwen38: "pass", llm_qwen38_vision: "pass" },
	});
	assert.equal(
		pickMachineForUser({
			userId: "u",
			feature: "llm_qwen38",
			machines: [mislabeled, language],
			occupancy: [],
			now,
		})?.instanceId,
		undefined,
		"a capability row left over from the 27B picks nothing",
	);
});

test("QC runs only on the 3060 vision image", () => {
	const now = Date.now();
	const qcJob = {
		id: "q1",
		userId: "u",
		tool: "queue_qc_render",
		args: { videoUrl: "https://example.com/clip.mp4" },
		createdAt: now,
	};
	const assign = (box: ReturnType<typeof machine>, fleet: ReturnType<typeof machine>[]) =>
		assignForInstance({
			instanceId: box.instanceId,
			machine: box,
			machines: fleet,
			occupancy: [],
			interactiveJobs: [qcJob],
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		});
	const clore = machine({
		instanceId: "c1",
		imageTag: "clore-sha-bef68ce",
		features: { ...machine().features, llm_qwen38_vision: "pass" },
	});
	const studio = machine({
		instanceId: "gpu-aws-u",
		provider: "own_gpu",
		dedicatedUserId: "u",
		lastSeenAt: now,
		features: { llm_qwen38_vision: "pass" },
	});
	const vision = machine({
		instanceId: "v1",
		provider: "salad",
		imageTag: "browser-editor-vision",
		lastSeenAt: now,
		features: { llm_qwen38_vision: "pass" },
	});
	assert.equal(assign(clore, [clore, vision]).comfyJobs.length, 0);
	assert.equal(assign(studio, [studio, vision]).comfyJobs.length, 0);
	assert.equal(assign(vision, [clore, studio, vision]).comfyJobs[0]?.tool, "queue_qc_render");
	const shared = assignForInstance({
		instanceId: "v1",
		machine: vision,
		machines: [vision, studio],
		occupancy: [],
		interactiveJobs: [{ ...qcJob, id: "q2", userId: "someone-else" }],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(shared.comfyJobs[0]?.userId, "someone-else");
});

test("media_understand runs on the 3060 vision image, and on a Clore box with Qwen3-VL only while no vision box is up", () => {
	const now = Date.now();
	const job = {
		id: "v1",
		userId: "u",
		tool: "media_understand",
		args: { images: ["https://example.com/a.jpg"] },
		createdAt: now,
	};
	const clore = machine({
		instanceId: "c1",
		imageTag: "clore-sha-bef68ce",
		gpuMode: "idle",
		features: {
			...machine().features,
			llm_qwen38: "pass",
			llm_qwen38_vision: "pass",
		},
	});
	// Alone in the fleet, the Clore box with the weights is the fallback.
	const alone = assignForInstance({
		instanceId: "c1",
		machine: clore,
		machines: [clore],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(alone.comfyJobs[0]?.tool, "media_understand");

	const vision = machine({
		instanceId: "vision-1",
		imageTag: "browser-editor-vision",
		gpuMode: "idle",
		features: { llm_qwen38_vision: "pass" },
	});
	// With the vision image up, the Clore box leaves it alone.
	const skipped = assignForInstance({
		instanceId: "c1",
		machine: clore,
		machines: [clore, vision],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(skipped.comfyJobs.length, 0);
	const onVision = assignForInstance({
		instanceId: "vision-1",
		machine: vision,
		machines: [vision, clore],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onVision.comfyJobs[0]?.tool, "media_understand");

	const ownGpu = machine({
		instanceId: "gpu-aws-u",
		provider: "own_gpu",
		gpuMode: "idle",
		dedicatedUserId: "u",
		features: { llm_qwen38_vision: "pass" },
	});
	const blind = assignForInstance({
		instanceId: "gpu-aws-u",
		machine: ownGpu,
		machines: [ownGpu, vision],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(blind.comfyJobs.length, 0);
});

test("comfy_i2v pass without comfy_install does not take a walk", () => {
	const now = Date.now();
	const m = machine({
		features: {
			...machine().features,
			comfy_i2v: "pass",
			comfy_install: "fail",
		},
		gpuMode: "idle",
	});
	const result = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [
			{
				id: "walk1",
				userId: "u",
				tool: "editor_animate_scene",
				args: { motionPrompt: "she walks forward smiling" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(result.comfyJobs, []);
	assert.equal(
		result.occupancyUpdates.some((u) => u.op === "occupy"),
		false,
	);
});

test("pending Comfy walk renews instead of yielding a 10-minute hold", () => {
	const now = Date.now();
	const m = machine({
		features: {
			...machine().features,
			comfy_i2v: "pass",
			comfy_install: "pass",
		},
		gpuMode: "idle",
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
			jobClass: "comfy_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy,
		interactiveJobs: [
			{
				id: "walk1",
				userId: "a",
				tool: "editor_animate_scene",
				args: { motionPrompt: "she walks forward smiling" },
				createdAt: now,
			},
			job("b"),
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs.length, 1);
	assert.equal(result.comfyJobs[0]?.jobId, "walk1");
	assert.equal(
		result.occupancyUpdates.some((u) => u.op === "yield" && u.userId === "a"),
		false,
		"must not start a release hold before Wan begins",
	);
	assert.ok(
		result.occupancyUpdates.some((u) => u.op === "renew" && u.userId === "a"),
	);
});

test("stale comfy_i2v pass after prefetch reconcile does not offer I2V", () => {
	const now = Date.now();
	const features = reconcileWeightFeatures(
		{ comfy_i2v: "pass", nudenet: "pass" },
		{
			running: true,
			current: "qwen38-27b",
			done: ["nsfw-384"],
			failed: [],
		},
	);
	const m = machine({ features, gpuMode: "idle" });
	const result = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [
			{
				id: "walk1",
				userId: "u",
				tool: "editor_animate_scene",
				args: { motionPrompt: "She is walking and smiling" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(result.comfyJobs, []);
	assert.equal(
		result.occupancyUpdates.some((u) => u.op === "occupy"),
		false,
	);
});

test("explicit worker_use release is not immediately re-occupied", () => {
	const now = Date.now();
	const occupancy: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: false,
			assignedAt: now - 200_000,
			lastServedAt: now - 1_000,
			jobsServedThisTurn: 0,
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: machine({ contexts: 0 }),
		machines: [machine()],
		occupancy,
		interactiveJobs: [job("a")],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(
		result.occupancyUpdates.some((u) => u.op === "occupy" && u.userId === "a"),
		false,
		"pending jobs after release wait for the next worker_use",
	);
});

test("a stuck Chrome export does not keep T2V off a Wan box", () => {
	const now = Date.now();
	const wan = machine({
		instanceId: "m-wan",
		features: {
			comfy_t2v: "pass",
			comfy_install: "pass",
		},
	});
	const t2v: PendingJob = {
		id: "t2v-1",
		userId: "u",
		tool: "editor_animate_scene",
		args: { backend: "t2v", motionPrompt: "night sports car" },
		createdAt: now,
	};
	const exportJob: PendingJob = {
		id: "exp-1",
		userId: "u",
		tool: "generate_run",
		args: { pipelineId: "p1" },
		createdAt: now - 1,
	};
	const result = assignForInstance({
		instanceId: "m-wan",
		machine: wan,
		machines: [wan],
		occupancy: [],
		interactiveJobs: [exportJob, t2v],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs.length, 1);
	assert.equal(result.comfyJobs[0]?.jobId, "t2v-1");
	assert.equal(result.users.length, 0);
	assert.ok(
		result.occupancyUpdates.some(
			(u) =>
				u.op === "occupy" &&
				u.userId === "u" &&
				u.jobClass === "comfy_interactive",
		),
	);
	assert.equal(
		result.occupancyUpdates.some(
			(u) => u.op === "occupy" && u.jobClass === "chrome_interactive",
		),
		false,
		"no render_export on this box — do not occupy Chrome here",
	);
});

test("a Comfy lease on box 1 does not block the same user's next job on box 2", () => {
	const now = Date.now();
	const free = machine({
		instanceId: "m2",
		features: { comfy_image_edit: "pass", comfy_install: "pass" },
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "u",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: now,
			jobsServedThisTurn: 1,
			jobClass: "comfy_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m2",
		machine: free,
		machines: [machine({ instanceId: "m1", gpuMode: "comfy" }), free],
		occupancy,
		interactiveJobs: [
			{
				id: "still-2",
				userId: "u",
				tool: "editor_compose_image",
				args: { prompt: "next" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs[0]?.jobId, "still-2");
});

test("Chrome occupancy on box 1 does not block Comfy on box 2", () => {
	const now = Date.now();
	const wan = machine({
		instanceId: "m2",
		features: { comfy_t2v: "pass", comfy_install: "pass" },
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "u",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
			jobClass: "chrome_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m2",
		machine: wan,
		machines: [machine({ instanceId: "m1" }), wan],
		occupancy,
		interactiveJobs: [
			{
				id: "t2v-1",
				userId: "u",
				tool: "editor_animate_scene",
				args: { backend: "t2v", motionPrompt: "walk" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs[0]?.jobId, "t2v-1");
	assert.ok(
		result.occupancyUpdates.some(
			(u) =>
				u.op === "occupy" &&
				u.userId === "u" &&
				u.jobClass === "comfy_interactive",
		),
	);
});

test("one user does not mix Chrome and Comfy on the same box", () => {
	const now = Date.now();
	const m = machine({
		features: {
			...machine().features,
			comfy_t2v: "pass",
			comfy_install: "pass",
		},
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "u",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
			jobClass: "chrome_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy,
		interactiveJobs: [
			job("u"),
			{
				id: "t2v-1",
				userId: "u",
				tool: "editor_animate_scene",
				args: { backend: "t2v", motionPrompt: "walk" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(result.users.some((u) => u.userId === "u"));
	assert.equal(result.comfyJobs.length, 0);
	assert.equal(
		result.occupancyUpdates.some(
			(u) => u.op === "occupy" && u.jobClass === "comfy_interactive",
		),
		false,
	);
});

test("a Chrome release hold does not block that user's Comfy job", () => {
	const now = Date.now();
	const wan = machine({
		features: { comfy_t2v: "pass", comfy_install: "pass" },
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "u",
			instanceId: "m1",
			occupying: false,
			assignedAt: now - 200_000,
			lastServedAt: now - 1_000,
			jobsServedThisTurn: 0,
			jobClass: "chrome_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: wan,
		machines: [wan],
		occupancy,
		interactiveJobs: [
			{
				id: "t2v-1",
				userId: "u",
				tool: "editor_animate_scene",
				args: { backend: "t2v", motionPrompt: "walk" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs[0]?.jobId, "t2v-1");
	assert.ok(
		result.occupancyUpdates.some(
			(u) => u.op === "occupy" && u.jobClass === "comfy_interactive",
		),
	);
});

test("empty occupancy lease yields immediately", () => {
	const now = Date.now();
	const occupancy: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 0,
			jobClass: "chrome_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: machine({ contexts: 1 }),
		machines: [machine()],
		occupancy,
		interactiveJobs: [],
		backgroundJobs: [],
		now,
		quantumJobs: 99,
		quantumSec: 600,
	});
	assert.ok(
		result.occupancyUpdates.some((u) => u.op === "yield" && u.userId === "a"),
	);
	assert.equal(
		result.occupancyUpdates.some((u) => u.op === "renew" && u.userId === "a"),
		false,
	);
});

test("per-user Comfy order follows queue_position", () => {
	const now = Date.now();
	const m = machine({
		features: {
			...machine().features,
			comfy_i2v: "pass",
			comfy_install: "pass",
		},
		gpuMode: "idle",
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 0,
			jobClass: "comfy_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy,
		interactiveJobs: [
			{
				id: "later",
				userId: "a",
				tool: "editor_animate_scene",
				args: { motionPrompt: "later" },
				createdAt: now,
				queuePosition: 5,
			},
			{
				id: "first",
				userId: "a",
				tool: "editor_animate_scene",
				args: { motionPrompt: "first" },
				createdAt: now + 1000,
				queuePosition: 1,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs[0]?.jobId, "first");
});

test("does not assign a job whose prerequisite is still pending", () => {
	const now = Date.now();
	const result = assignForInstance({
		instanceId: "m1",
		machine: machine(),
		machines: [machine()],
		occupancy: [],
		interactiveJobs: [
			{
				id: "up",
				userId: "a",
				tool: "editor_upscale_video",
				args: { mediaId: "m1", video: "https://example.com/v.mp4" },
				createdAt: now,
			},
			{
				id: "run",
				userId: "a",
				tool: "generate_run",
				args: { mediaId: "m1", pipelineId: "p1" },
				createdAt: now + 1,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(
		result.users.some((u) => u.userId === "a"),
		false,
		"generate_run must wait on the upscale",
	);
});

test("enqueue ignores Chrome instanceId on Comfy tools", async () => {
	const { resolveWorkerEnqueuePin } = await import(
		"../lib/fleet/worker-select"
	);
	const now = Date.now();
	const chromeOcc: OccupancyRow[] = [
		{
			userId: "u",
			instanceId: "clore-chrome",
			occupying: true,
			assignedAt: now,
			lastServedAt: now,
			jobsServedThisTurn: 1,
			jobClass: "chrome_interactive",
		},
	];
	const unpinned = resolveWorkerEnqueuePin({
		tool: "editor_animate_scene",
		args: { instanceId: "clore-chrome", script: "Hi" },
		occupancy: chromeOcc,
		userId: "u",
		now,
	});
	assert.equal(unpinned.pin, null);
	assert.equal(unpinned.args.instanceId, undefined);
	assert.equal(unpinned.args.__instanceId, undefined);

	const comfyOcc: OccupancyRow[] = [
		...chromeOcc,
		{
			userId: "u",
			instanceId: "clore-comfy",
			occupying: true,
			assignedAt: now,
			lastServedAt: now,
			jobsServedThisTurn: 1,
			jobClass: "comfy_interactive",
		},
	];
	const pinnedComfy = resolveWorkerEnqueuePin({
		tool: "editor_animate_scene",
		args: { instanceId: "clore-chrome", __instanceId: "clore-chrome" },
		occupancy: comfyOcc,
		userId: "u",
		now,
	});
	assert.equal(pinnedComfy.pin, null);
	assert.equal(pinnedComfy.args.instanceId, undefined);
	assert.equal(pinnedComfy.args.__instanceId, undefined);

	const chromeKeep = resolveWorkerEnqueuePin({
		tool: "editor_begin",
		args: { instanceId: "clore-chrome" },
		occupancy: chromeOcc,
		userId: "u",
		now,
	});
	assert.equal(chromeKeep.pin, "clore-chrome");

	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /resolveWorkerEnqueuePin/);
	assert.match(relay, /comfy_interactive/);
});

test("Clore runs editor_upscale_video and a Salad box does not", () => {
	const now = Date.now();
	const features = {
		comfy_install: "pass" as const,
		comfy_upscale: "pass" as const,
	};
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
		features,
	});
	const salad = machine({
		instanceId: "salad-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features,
	});
	const jobs = [
		{
			id: "up",
			userId: "a",
			tool: "editor_upscale_video",
			args: { video: "https://example.com/v.mp4" },
			createdAt: now,
		},
	];
	const onClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [clore, salad],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.comfyJobs[0]?.jobId, "up");
	const onSalad = assignForInstance({
		instanceId: "salad-1",
		machine: salad,
		machines: [clore, salad],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onSalad.comfyJobs.length, 0);
});

test("transcribe replica claims source_transcribe ahead of Chrome", () => {
	const now = Date.now();
	const features = { stt_whisper: "pass" as const };
	const chrome = machine({
		instanceId: "chrome-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
		features,
	});
	const replica = machine({
		instanceId: "salad-transcribe-1",
		provider: "salad",
		imageTag: "transcribe",
		lastSeenAt: now,
		features,
	});
	const jobs = [
		{
			id: "tr",
			userId: "a",
			tool: "source_transcribe",
			args: { url: "https://example.com/a.mp4", provider: "HighLevel", fileId: "f" },
			createdAt: now,
		},
	];
	const onChrome = assignForInstance({
		instanceId: "chrome-1",
		machine: chrome,
		machines: [chrome, replica],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onChrome.users.length, 0);
	assert.equal(onChrome.transcribeJobs.length, 0);
	const onReplica = assignForInstance({
		instanceId: "salad-transcribe-1",
		machine: replica,
		machines: [chrome, replica],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onReplica.transcribeJobs[0]?.jobId, "tr");
	assert.equal(onReplica.users.length, 0);
});

test("the 3060 browser editor transcribes when no Salad replica is heartbeating", () => {
	const now = Date.now();
	const editor = machine({
		instanceId: "clore-3060",
		provider: "clore",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features: { llm_qwen9b: "pass", stt_whisper: "pass" },
	});
	const vision = machine({
		instanceId: "clore-3060-vision",
		provider: "clore",
		imageTag: "browser-editor-vision",
		lastSeenAt: now,
		features: { llm_qwen38_vision: "pass", stt_whisper: "pass" },
	});
	const comfy = machine({
		instanceId: "clore-3090",
		provider: "clore",
		imageTag: "clore-sha-d09d3de",
		lastSeenAt: now,
		features: { llm_qwen38: "pass" },
	});
	const job = {
		id: "tr",
		userId: "a",
		tool: "source_transcribe",
		args: { url: "https://example.com/a.mp4", provider: "HighLevel", fileId: "f", mediaType: "video" },
		createdAt: now,
	};
	const onEditor = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor, vision, comfy],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onEditor.users[0]?.userId, "a", "a live vision box does not hold the editor back");
	assert.equal(onEditor.transcribeJobs.length, 0);
	const onVision = assignForInstance({
		instanceId: vision.instanceId,
		machine: vision,
		machines: [editor, vision, comfy],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onVision.users.length, 0);
	assert.equal(onVision.transcribeJobs.length, 0, "a vision box never takes a transcript");
	const onComfy = assignForInstance({
		instanceId: comfy.instanceId,
		machine: comfy,
		machines: [editor, vision, comfy],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onComfy.users.length, 0);
	const replica = machine({
		instanceId: "salad-transcribe-1",
		provider: "salad",
		imageTag: "transcribe",
		lastSeenAt: now,
	});
	const held = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor, replica],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(held.users.length, 0, "the transcribe machine goes first");
	const waited = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor, replica],
		occupancy: [],
		interactiveJobs: [{ ...job, createdAt: now - 46_000 }],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(waited.users[0]?.userId, "a", "a transcript left waiting goes to the 3060 too");
	/** The same transcript, 46 s old, while the transcribe machine is quiet for `ms` more. */
	const whileQuiet = (ms: number, over: Partial<MachineView> = {}, asks = editor, args: Record<string, unknown> = {}) =>
		assignForInstance({
			instanceId: asks.instanceId,
			machine: asks,
			machines: [asks, { ...replica, quietUntil: now + ms, ...over }],
			occupancy: [],
			interactiveJobs: [{ ...job, args: { ...job.args, ...args }, createdAt: now - 46_000 }],
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		}).users.length;
	assert.equal(whileQuiet(14_000), 0, "a machine that is quiet is free: it asks for the transcript in a moment");
	assert.equal(whileQuiet(0), 1, "its time is over and it did not take it");
	// The site calls a quiet machine only for a job it may take: one that may not is not waited for.
	for (const [why, over] of [
		["it is kept for somebody else", { dedicatedUserId: "b" }],
		["it is switched off", { enabled: false }],
		["it is not given transcripts, which it got stuck on", { heldLanes: ["transcribe"] }],
	] as Array<[string, Partial<MachineView>]>) {
		assert.equal(whileQuiet(200_000, over), 1, why);
	}
	assert.equal(whileQuiet(200_000, {}, editor, { __instanceId: editor.instanceId }), 1, "the job names the editor");
	const pod: MachineView = { ...editor, instanceId: "runpod-a", provider: "runpod", dedicatedUserId: "a" };
	assert.equal(whileQuiet(200_000, {}, pod, { __instanceId: pod.instanceId }), 1, "it is held for the person's own machine");
	assert.equal(whileQuiet(200_000, {}, pod), 1, "their own does not wait: nobody calls the site's machine for a person whose plan does not cover the job");
	assert.equal(whileQuiet(200_000, { dedicatedUserId: "a" }), 0, "one that is kept for this person is called for it");
	const alone = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(alone.users[0]?.userId, "a");
	assert.equal(alone.transcribeJobs.length, 0);
	const onReplica = assignForInstance({
		instanceId: replica.instanceId,
		machine: replica,
		machines: [editor, vision, replica],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onReplica.transcribeJobs[0]?.jobId, "tr");
	const second = {
		...job,
		id: "a",
	};
	const withBoth = (m: typeof vision) =>
		assignForInstance({
			instanceId: m.instanceId,
			machine: m,
			machines: [editor, vision, replica],
			occupancy: [],
			interactiveJobs: [job, second],
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		});
	assert.equal(withBoth(vision).transcribeJobs.length, 0, "the vision box takes no half of the queue");
	assert.equal(withBoth(replica).transcribeJobs.length, 1, "the replica takes them one at a time, whichever is next");
});

test("an editor does not transcribe until Whisper is on disk", () => {
	const now = Date.now();
	const editor = machine({
		instanceId: "clore-3060",
		provider: "clore",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features: { llm_qwen9b: "pass" },
	});
	const job = {
		id: "tr",
		userId: "a",
		tool: "source_transcribe",
		args: { url: "https://example.com/a.mp4" },
		createdAt: now,
	};
	const waiting = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(waiting.users.length, 0);
	assert.equal(waiting.transcribeJobs.length, 0);
});

test("Chrome runs source_transcribe when no transcribe replica is ready", () => {
	const now = Date.now();
	const chrome = machine({
		instanceId: "chrome-1",
		lastSeenAt: now,
		features: { stt_whisper: "pass" },
	});
	const stale = machine({
		instanceId: "salad-transcribe-1",
		provider: "salad",
		imageTag: "transcribe",
		lastSeenAt: now - 120_000,
		features: { stt_whisper: "pass" },
	});
	const result = assignForInstance({
		instanceId: "chrome-1",
		machine: chrome,
		machines: [chrome, stale],
		occupancy: [],
		interactiveJobs: [
			{
				id: "tr",
				userId: "a",
				tool: "source_transcribe",
				args: { url: "https://example.com/a.mp4" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.users.length, 0);
	assert.equal(result.transcribeJobs.length, 0);
});

test("transcribe replica takes a background project transcription", () => {
	const now = Date.now();
	const replica = machine({
		instanceId: "salad-transcribe-1",
		provider: "salad",
		imageTag: "transcribe",
		lastSeenAt: now,
		features: { stt_whisper: "pass" },
	});
	const result = assignForInstance({
		instanceId: "salad-transcribe-1",
		machine: replica,
		machines: [replica],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [
			{
				id: "bg",
				userId: "a",
				tool: "project_transcribe",
				args: { __background: true, projectId: "p", itemId: "m", url: "https://example.com/a.mp4" },
				createdAt: now,
			},
		],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.transcribeJobs[0]?.jobId, "bg");
	assert.equal(result.backgroundUsers.length, 0);
	assert.ok(
		result.occupancyUpdates.some(
			(u) =>
				u.op === "occupy" &&
				u.userId === "a" &&
				u.jobClass === "chrome_background",
		),
	);
});

test("a new Salad box resumes a transcription whose machine stopped heartbeating", () => {
	const now = Date.now();
	const features = { stt_whisper: "pass" as const };
	const gone = machine({
		instanceId: "salad-transcribe-old",
		provider: "salad",
		imageTag: "transcribe",
		lastSeenAt: now - 4 * 60_000,
		features,
	});
	const fresh = machine({
		instanceId: "salad-transcribe-new",
		provider: "salad",
		imageTag: "transcribe",
		lastSeenAt: now,
		features,
	});
	const orphan = {
		id: "mid",
		userId: "a",
		tool: "project_transcribe",
		args: { __background: true, __workerOnly: true, __adoptFrom: "salad-transcribe-old", url: "https://example.com/a.mp4" },
		createdAt: now - 10 * 60_000,
		status: "running",
	};
	const adopted = assignForInstance({
		instanceId: "salad-transcribe-new",
		machine: fresh,
		machines: [gone, fresh],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [],
		orphanTranscribeJobs: [orphan],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(adopted.transcribeJobs[0]?.jobId, "mid");
	assert.equal(adopted.transcribeJobs[0]?.args.__adoptFrom, "salad-transcribe-old");
	const backFromRestart = assignForInstance({
		instanceId: "salad-transcribe-old",
		machine: machine({
			instanceId: "salad-transcribe-old",
			provider: "salad",
			imageTag: "transcribe",
			lastSeenAt: now,
			features,
		}),
		machines: [fresh, machine({
			instanceId: "salad-transcribe-old",
			provider: "salad",
			imageTag: "transcribe",
			lastSeenAt: now,
			features,
		})],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [],
		orphanTranscribeJobs: [{ ...orphan, args: { ...orphan.args, __adoptFrom: "salad-transcribe-old" } }],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(backFromRestart.transcribeJobs[0]?.jobId, "mid", "a replica back from a restart takes its own transcript back");
});

test("a disabled Salad box still takes a transcript and Clore does not", () => {
	const now = Date.now();
	const salad = machine({
		instanceId: "salad-transcribe-new",
		provider: "salad",
		imageTag: "transcribe",
		status: "ready",
		enabled: false,
		gpuMode: "idle",
		lastSeenAt: now,
		features: {},
	});
	const clore = machine({
		instanceId: "clore-1",
		lastSeenAt: now,
		features: { stt_whisper: "pass" },
	});
	const job = {
		id: "bg",
		userId: "a",
		tool: "project_transcribe",
		args: { __background: true, __workerOnly: true, url: "https://example.com/a.mp4" },
		createdAt: now,
	};
	const onSalad = assignForInstance({
		instanceId: "salad-transcribe-new",
		machine: salad,
		machines: [salad, clore],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [job],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onSalad.transcribeJobs[0]?.jobId, "bg");
	const onClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [salad, clore],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [job],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.transcribeJobs.length, 0);
	assert.equal(onClore.backgroundUsers.length, 0);
	assert.equal(onClore.users.length, 0);
});

test("browser editor takes export and clip ideas; Clore does not while it is ready", () => {
	const now = Date.now();
	const features = { llm_qwen9b: "pass" as const, render_export: "pass" as const };
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
		features,
	});
	const editor = machine({
		instanceId: "salad-browser-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features,
	});
	const jobs = [
		{
			id: "ex",
			userId: "a",
			tool: "editor_export_video",
			args: {},
			createdAt: now,
		},
		{
			id: "ideas",
			userId: "a",
			tool: "clip_generate_ideas",
			args: {},
			createdAt: now,
		},
	];
	const onEditor = assignForInstance({
		instanceId: "salad-browser-1",
		machine: editor,
		machines: [clore, editor],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(onEditor.users.some((u) => u.userId === "a"));
	const onClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [clore, editor],
		occupancy: [],
		interactiveJobs: jobs,
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.users.length, 0);
	assert.equal(onClore.comfyJobs.length, 0);
});

test("Clore does not run export", () => {
	const now = Date.now();
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
		features: { render_export: "pass" },
	});
	const stale = machine({
		instanceId: "salad-browser-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now - 120_000,
		features: { llm_qwen9b: "pass", render_export: "pass" },
	});
	const result = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [clore, stale],
		occupancy: [],
		interactiveJobs: [
			{
				id: "ex",
				userId: "a",
				tool: "generate_run",
				args: { pipelineId: "p" },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.users.length, 0);
});

test("the light editor takes export when the 9B image is down", () => {
	const now = Date.now();
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
		features: { render_export: "pass" },
	});
	const light = machine({
		instanceId: "salad-browser-light",
		provider: "salad",
		imageTag: "browser-editor-light",
		lastSeenAt: now,
		features: { llm_gemma270m: "pass" },
	});
	const job = {
		id: "ex",
		userId: "a",
		tool: "editor_export_video",
		args: {},
		createdAt: now,
	};
	const onLight = assignForInstance({
		instanceId: "salad-browser-light",
		machine: light,
		machines: [clore, light],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onLight.users[0]?.userId, "a");
	const onClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [clore, light],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.users.length, 0);
});

test("the full editor is preferred over the light image", () => {
	const now = Date.now();
	const full = machine({
		instanceId: "salad-browser-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features: { llm_qwen9b: "pass" },
	});
	const light = machine({
		instanceId: "salad-browser-light",
		provider: "salad",
		imageTag: "browser-editor-light",
		lastSeenAt: now,
		features: { llm_gemma270m: "pass" },
	});
	const job = {
		id: "ex",
		userId: "a",
		tool: "editor_export_video",
		args: {},
		createdAt: now,
	};
	const onLight = assignForInstance({
		instanceId: "salad-browser-light",
		machine: light,
		machines: [full, light],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onLight.users.length, 0);
	const onFull = assignForInstance({
		instanceId: "salad-browser-1",
		machine: full,
		machines: [full, light],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onFull.users[0]?.userId, "a");
	/** Whether the person's own free Space is given the export while this other editor is up. */
	const onOwnSpace = (other: MachineView, args: Record<string, unknown> = {}) => {
		const space: MachineView = { ...light, instanceId: "hfspace-a", provider: "hf_space", dedicatedUserId: "a" };
		return assignForInstance({ instanceId: space.instanceId, machine: space, machines: [other, space], occupancy: [], interactiveJobs: [{ ...job, args }], backgroundJobs: [], now, quantumJobs: 1, quantumSec: 0 }).users.length === 1;
	};
	const held = { __instanceId: "hfspace-a" };
	assert.deepEqual([onOwnSpace(full), onOwnSpace(full, held)], [false, true], "it leaves its owner's work to a full editor of ours, but not what is held for it");
	const theirs: MachineView = { ...full, instanceId: "runpod-b", provider: "runpod", dedicatedUserId: "b" };
	assert.deepEqual([onOwnSpace(theirs), onOwnSpace(theirs, held)], [true, true], "another person's own machine never does this one's work");
});

test("editor images place SVG markup and canvas tools; chrome image gen stays on the full editor", () => {
	const now = Date.now();
	const full = machine({
		instanceId: "salad-browser-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features: { llm_qwen9b: "pass" },
	});
	const light = machine({
		instanceId: "salad-browser-light",
		provider: "salad",
		imageTag: "browser-editor-light",
		lastSeenAt: now,
		features: { llm_gemma270m: "pass" },
	});
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
	});
	const place = {
		id: "svg",
		userId: "a",
		tool: "editor_add_svg",
		args: { svg: "<svg></svg>" },
		createdAt: now,
	};
	const tour = {
		id: "tour",
		userId: "a",
		tool: "set_build_tour",
		args: {},
		createdAt: now,
	};
	const chromeGen = {
		id: "img",
		userId: "a",
		tool: "editor_generate_image",
		args: { provider: "chrome", prompt: "a red circle" },
		createdAt: now,
	};
	const onFull = assignForInstance({
		instanceId: "salad-browser-1",
		machine: full,
		machines: [full, light, clore],
		occupancy: [],
		interactiveJobs: [place, tour],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onFull.users.length > 0, true);
	const onLight = assignForInstance({
		instanceId: "salad-browser-light",
		machine: light,
		machines: [light, clore],
		occupancy: [],
		interactiveJobs: [place],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onLight.users[0]?.userId, "a");
	const genOnFull = assignForInstance({
		instanceId: "salad-browser-1",
		machine: full,
		machines: [full, light, clore],
		occupancy: [],
		interactiveJobs: [chromeGen],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(genOnFull.users[0]?.userId, "a");
	const genOnLight = assignForInstance({
		instanceId: "salad-browser-light",
		machine: light,
		machines: [full, light, clore],
		occupancy: [],
		interactiveJobs: [chromeGen],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(genOnLight.users.length, 0);
	const genOnClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [full, light, clore],
		occupancy: [],
		interactiveJobs: [chromeGen],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(genOnClore.comfyJobs.length, 0);
	assert.equal(genOnClore.users.length, 0);
	const portrait = {
		id: "port",
		userId: "a",
		tool: "editor_generate_portrait",
		args: { script: "hello" },
		createdAt: now,
	};
	const clone = {
		id: "clone",
		userId: "a",
		tool: "ai_create_cloned_voice",
		args: {},
		createdAt: now,
	};
	const onLightPortrait = assignForInstance({
		instanceId: "salad-browser-light",
		machine: light,
		machines: [light],
		occupancy: [],
		interactiveJobs: [portrait, clone],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onLightPortrait.users.length, 0);
	const compare = {
		id: "cmp",
		userId: "a",
		tool: "editor_compare_media",
		args: {},
		createdAt: now,
	};
	const onEditorCompare = assignForInstance({
		instanceId: "salad-browser-1",
		machine: full,
		machines: [full, clore],
		occupancy: [],
		interactiveJobs: [compare],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onEditorCompare.comfyJobs.length, 0);
	const onCloreCompare = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [full, clore],
		occupancy: [],
		interactiveJobs: [compare],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onCloreCompare.comfyJobs[0]?.tool, "editor_compare_media");
});

test("template_author joins either editor image and never Clore", () => {
	const now = Date.now();
	const full = machine({
		instanceId: "salad-browser-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features: { llm_qwen9b: "pass" },
	});
	const light = machine({
		instanceId: "salad-browser-light",
		provider: "salad",
		imageTag: "browser-editor-light",
		lastSeenAt: now,
		features: { llm_gemma270m: "pass" },
	});
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
	});
	const job = {
		id: "author",
		userId: "a",
		tool: "template_author",
		args: { pipelineId: "pipe" },
		createdAt: now,
	};
	const onFull = assignForInstance({
		instanceId: "salad-browser-1",
		machine: full,
		machines: [full, light, clore],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onFull.users[0]?.userId, "a");
	const onLightWhenFullUp = assignForInstance({
		instanceId: "salad-browser-light",
		machine: light,
		machines: [full, light, clore],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onLightWhenFullUp.users.length, 0);
	const onLight = assignForInstance({
		instanceId: "salad-browser-light",
		machine: light,
		machines: [light, clore],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onLight.users[0]?.userId, "a");
	const onClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [full, light, clore],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.users.length, 0);
	assert.equal(onClore.comfyJobs.length, 0);
});

test("a voice clone does not open Chrome on Clore", () => {
	const now = Date.now();
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
		gpuMode: "chrome",
	});
	const editor = machine({
		instanceId: "salad-browser-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features: { llm_qwen9b: "pass" },
	});
	const job = {
		id: "vc",
		userId: "a",
		tool: "ai_create_cloned_voice",
		args: {},
		createdAt: now,
	};
	const onClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [clore, editor],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.users.length, 0);
	const onEditor = assignForInstance({
		instanceId: "salad-browser-1",
		machine: editor,
		machines: [clore, editor],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onEditor.users[0]?.userId, "a");
});

test("media_understand waits for the 3060 vision image", () => {
	const now = Date.now();
	const clore = machine({
		instanceId: "clore-1",
		imageTag: "clore-sha-bef68ce",
		lastSeenAt: now,
		features: { llm_qwen38_vision: "pass" },
	});
	const salad = machine({
		instanceId: "salad-1",
		provider: "salad",
		imageTag: "browser-editor",
		lastSeenAt: now,
		features: { llm_qwen38_vision: "pass" },
	});
	const vision = machine({
		instanceId: "vision-1",
		provider: "salad",
		imageTag: "browser-editor-vision",
		lastSeenAt: now,
		features: { llm_qwen38_vision: "pass" },
	});
	const job = {
		id: "v1",
		userId: "a",
		tool: "media_understand",
		args: { videoUrl: "https://example.com/a.mp4" },
		createdAt: now,
	};
	const onSalad = assignForInstance({
		instanceId: "salad-1",
		machine: salad,
		machines: [clore, salad, vision],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onSalad.comfyJobs.length, 0);
	const onClore = assignForInstance({
		instanceId: "clore-1",
		machine: clore,
		machines: [clore, salad, vision],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onClore.comfyJobs.length, 0);
	const onVision = assignForInstance({
		instanceId: "vision-1",
		machine: vision,
		machines: [clore, salad, vision],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onVision.comfyJobs[0]?.tool, "media_understand");
});

test("a second pending video is offered to a free 3090", () => {
	const now = Date.now();
	const features = { comfy_t2v: "pass" as const, comfy_install: "pass" as const };
	const busy = machine({
		instanceId: "gpu-a",
		gpuModel: "RTX 3090",
		gpuMode: "comfy",
		features,
	});
	const free = machine({
		instanceId: "gpu-b",
		gpuModel: "RTX 3090",
		gpuMode: "idle",
		features,
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "u",
			instanceId: "gpu-a",
			occupying: true,
			assignedAt: now,
			lastServedAt: now,
			jobsServedThisTurn: 1,
			jobClass: "comfy_interactive",
		},
	];
	const next: PendingJob = {
		id: "video-2",
		userId: "u",
		tool: "editor_animate_scene",
		args: { backend: "t2v", motionPrompt: "second clip" },
		createdAt: now,
	};
	const result = assignForInstance({
		instanceId: "gpu-b",
		machine: free,
		machines: [busy, free],
		occupancy,
		interactiveJobs: [next],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs[0]?.jobId, "video-2");
	assert.ok(
		result.occupancyUpdates.some(
			(u) =>
				u.op === "occupy" &&
				u.userId === "u" &&
				u.jobClass === "comfy_interactive" &&
				u.instanceId === "gpu-b",
		),
	);
});

test("two 3090s cannot both claim the same video", async () => {
	const { workerJobWriteGate } = await import("../lib/fleet/job-claim");
	assert.deepEqual(
		workerJobWriteGate({
			nextStatus: "running",
			rowStatus: "pending",
			heldBy: null,
			caller: "gpu-a",
		}),
		{ action: "write", statuses: ["pending"] },
	);
	assert.deepEqual(
		workerJobWriteGate({
			nextStatus: "running",
			rowStatus: "running",
			heldBy: "gpu-a",
			caller: "gpu-b",
		}),
		{ action: "skip" },
	);
	assert.equal(
		workerJobWriteGate({
			nextStatus: "running",
			rowStatus: "running",
			heldBy: "gpu-a",
			caller: "gpu-a",
		}).action,
		"write",
	);
	// The box that lost it does not fail it there. A video it finished all the same is taken.
	const late = (nextStatus: string, over = {}) => workerJobWriteGate({ nextStatus, rowStatus: "running", heldBy: "gpu-a", caller: "gpu-b", ...over }).action;
	assert.equal(late("error"), "skip");
	assert.equal(late("done"), "write");
	assert.equal(late("error", { caller: "gpu-a" }), "write");
	assert.equal(late("error", { heldBy: null }), "write");

	const pending = read("app/api/worker/pending/route.ts");
	assert.match(
		pending,
		/!shouldStampComfyJob\(\(j\.tool as string\) \?\? "", args\)/,
		"a live worker session must not hide a second Comfy video",
	);
	const jobs = read("app/api/worker/jobs/route.ts");
	assert.match(jobs, /workerJobWriteGate/);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /if \(outcome\?\.skipped\) continue/);
	assert.match(controller, /another box already has it/);
});

test("director questions go to Qwen 3.5 9B, whatever else is up", () => {
	const now = Date.now();
	const old27b = machine({
		instanceId: "clore-old-27b",
		providerServerId: "106235",
		imageTag: "clore-sha",
		gpuMode: "llm",
		features: { llm_qwen38: "pass" },
		lastSeenAt: now,
	});
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		gpuMode: "idle",
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const ask = { id: "ask-1", userId: "ada", tool: "director_ask", args: { prompt: "clip this" }, createdAt: now };
	const machines = [old27b, editor];
	assert.ok(assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: machines,
		occupancy: [],
		interactiveJobs: [ask],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	}).comfyJobs.some((job) => job.tool === "director_ask"));
	assert.equal(assignForInstance({
		instanceId: old27b.instanceId,
		machine: old27b,
		machines: machines,
		occupancy: [],
		interactiveJobs: [ask],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	}).comfyJobs.length, 0);
	// A schema-bound question (a storyboard shot) goes the same way.
	const shot = { ...ask, id: "shot-1", args: { prompt: "slide 1", schema: { type: "object" } } };
	assert.ok(assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: machines,
		occupancy: [],
		interactiveJobs: [shot],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	}).comfyJobs.some((job) => job.jobId === "shot-1"));
	const elsewhere = { ...ask, id: "ask-2", args: { prompt: "p", __instanceId: "another-editor" } };
	assert.equal(assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: machines,
		occupancy: [],
		interactiveJobs: [elsewhere],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	}).comfyJobs.length, 0, "a pin holds");
	const down = { ...editor, lastSeenAt: now - 10 * 60_000 };
	assert.equal(directorAskTarget([old27b, down], now), "none");
});

test("a question is pinned to a free 9B editor, and waits unpinned when it is busy", () => {
	const now = Date.now();
	const old27b = machine({
		instanceId: "clore-old-27b",
		providerServerId: "106235",
		imageTag: "clore-sha",
		gpuMode: "llm",
		features: { llm_qwen38: "pass" },
		lastSeenAt: now,
	});
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		gpuMode: "idle",
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const machines = [old27b, editor];
	assert.equal(chooseDirectorQuestionBox(machines, [], now, []), editor.instanceId);
	assert.equal(chooseDirectorQuestionBox(machines, [], now, [{ instanceId: null }]), editor.instanceId);
	assert.equal(chooseDirectorQuestionBox(machines, [], now, [{ instanceId: editor.instanceId }]), null);
	const seat = (jobClass: "chrome_interactive" | "llm_interactive"): OccupancyRow => ({
		userId: "ada",
		instanceId: editor.instanceId,
		occupying: true,
		assignedAt: now,
		lastServedAt: now,
		jobsServedThisTurn: 1,
		jobClass,
	});
	assert.equal(chooseDirectorQuestionBox(machines, [seat("chrome_interactive")], now, []), null);
	assert.equal(chooseDirectorQuestionBox(machines, [seat("llm_interactive")], now, []), null);
});

test("a text lease yields after one question when another user is waiting", () => {
	const now = Date.now();
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		gpuMode: "idle",
		maxContexts: 1,
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const onEditor = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor],
		occupancy: [
			{
				userId: "ada",
				instanceId: editor.instanceId,
				occupying: true,
				assignedAt: now - 1000,
				lastServedAt: now - 1000,
				jobsServedThisTurn: 1,
				jobClass: "llm_interactive",
			},
		],
		interactiveJobs: [
			{ id: "a", userId: "ada", tool: "director_ask", args: { prompt: "a" }, createdAt: now },
			{ id: "b", userId: "bea", tool: "director_ask", args: { prompt: "b" }, createdAt: now },
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(onEditor.comfyJobs.filter((job) => job.userId === "ada").length, 0);
	assert.ok(onEditor.comfyJobs.some((job) => job.userId === "bea"));
	assert.ok(onEditor.occupancyUpdates.some((update) => update.op === "yield" && update.userId === "ada"));
});

test("a follow-up director question is assigned after the previous one finishes", () => {
	const now = Date.now();
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		gpuMode: "idle",
		maxContexts: 1,
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const result = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor],
		occupancy: [
			{
				userId: "ada",
				instanceId: editor.instanceId,
				occupying: false,
				assignedAt: now - 20_000,
				lastServedAt: now - 40_000,
				jobsServedThisTurn: 0,
				jobClass: "llm_interactive",
			},
		],
		interactiveJobs: [
			{
				id: "slides",
				userId: "ada",
				tool: "director_ask",
				args: { prompt: "Create a slideshow style video", thinking: true },
				createdAt: now,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(result.comfyJobs.some((job) => job.jobId === "slides"));
});

test("a text batch puts the chat question first and stays short", async () => {
	const { shortTextBatch, TEXT_JOBS_PER_PASS } = await import("../lib/fleet/scheduler");
	const batch = shortTextBatch([
		{ jobId: "c1", userId: "ada", tool: "clip_generate_ideas" },
		{ jobId: "c2", userId: "ada", tool: "clip_generate_ideas" },
		{ jobId: "c3", userId: "bea", tool: "clip_generate_ideas" },
		{ jobId: "q", userId: "cal", tool: "director_ask" },
		{ jobId: "v", userId: "dee", tool: "media_understand" },
	]);
	assert.equal(TEXT_JOBS_PER_PASS, 2);
	assert.deepEqual(
		batch.map((job) => job.jobId),
		["q", "c1", "v"],
	);
});

test("a director question goes ahead of a waiting clip-idea job", () => {
	const now = Date.now();
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "salad",
		imageTag: "browser-editor",
		gpuMode: "idle",
		maxContexts: 1,
		features: { llm_qwen9b: "pass" },
		lastSeenAt: now,
	});
	const result = assignForInstance({
		instanceId: editor.instanceId,
		machine: editor,
		machines: [editor],
		occupancy: [
			{
				userId: "ada",
				instanceId: editor.instanceId,
				occupying: false,
				assignedAt: now - 20_000,
				lastServedAt: now - 30_000,
				jobsServedThisTurn: 0,
				jobClass: "llm_interactive",
			},
			{
				userId: "bea",
				instanceId: editor.instanceId,
				occupying: false,
				assignedAt: now - 3_600_000,
				lastServedAt: now - 3_600_000,
				jobsServedThisTurn: 0,
				jobClass: "llm_interactive",
			},
		],
		interactiveJobs: [
			{
				id: "slides",
				userId: "ada",
				tool: "director_ask",
				args: { prompt: "Create a slideshow style video" },
				createdAt: now,
			},
			{
				id: "clips",
				userId: "bea",
				tool: "clip_generate_ideas",
				args: {},
				createdAt: now - 60_000,
			},
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(result.comfyJobs.some((job) => job.jobId === "slides"));
	assert.equal(result.comfyJobs.filter((job) => job.jobId === "clips").length, 0);
});

test("pipeline-agent background QC and Comfy stills go to the boxes, not a Chrome seat", () => {
	const now = Date.now();
	const vision = machine({
		instanceId: "clore-vision",
		imageTag: "browser-editor-vision",
		maxContexts: 3,
		vramGb: 12,
		features: { llm_qwen38_vision: "pass", llm_qwen9b: "fail" },
	});
	const gpu = machine({
		instanceId: "clore-3090",
		imageTag: "clore-sha-478973a",
		features: { comfy_install: "pass", comfy_txt2img: "pass" },
	});
	const qc: PendingJob = {
		id: "qc-1",
		userId: "owner",
		tool: "queue_qc_render",
		args: { queueItemId: "q1", __background: true, __workerOnly: true },
		createdAt: now,
	};
	const still: PendingJob = {
		id: "img-1",
		userId: "owner",
		tool: "editor_generate_image",
		args: { provider: "comfy", prompt: "cta", __background: true, __workerOnly: true },
		createdAt: now,
	};
	const base = {
		machines: [vision, gpu],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [qc, still],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	};
	const onVision = assignForInstance({ ...base, instanceId: vision.instanceId, machine: vision });
	assert.deepEqual(onVision.comfyJobs.map((j) => j.jobId), ["qc-1"]);
	assert.equal(onVision.backgroundUsers.length, 0);
	const onGpu = assignForInstance({ ...base, instanceId: gpu.instanceId, machine: gpu });
	assert.deepEqual(onGpu.comfyJobs.map((j) => j.jobId), ["img-1"]);
	assert.equal(onGpu.backgroundUsers.length, 0);
});

test("a background Comfy still waits behind the same user's foreground still", () => {
	const now = Date.now();
	const gpu = machine({
		instanceId: "clore-3090",
		imageTag: "clore-sha-478973a",
		features: { comfy_install: "pass", comfy_txt2img: "pass" },
	});
	const bg: PendingJob = {
		id: "bg-1",
		userId: "owner",
		tool: "editor_generate_image",
		args: { provider: "comfy", __background: true },
		createdAt: now - 60_000,
	};
	const fg: PendingJob = {
		id: "fg-1",
		userId: "owner",
		tool: "editor_generate_image",
		args: { provider: "comfy" },
		createdAt: now,
	};
	const result = assignForInstance({
		instanceId: gpu.instanceId,
		machine: gpu,
		machines: [gpu],
		occupancy: [],
		interactiveJobs: [fg],
		backgroundJobs: [bg],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.comfyJobs[0]?.jobId, "fg-1");
});

test("a Clore 3090 with Qwen3-VL takes understand and layout QC only while no vision box is up", () => {
	const now = Date.now();
	const comfy = machine({
		instanceId: "clore-3090",
		provider: "clore",
		imageTag: "clore-sha-478973a",
		features: { comfy_install: "pass", llm_qwen38_vision: "pass", nudenet: "pass" },
		lastSeenAt: now,
	});
	const blind = machine({
		instanceId: "clore-3090-blind",
		provider: "clore",
		imageTag: "clore-sha-478973a",
		features: { comfy_install: "pass", llm_qwen38: "pass" },
		lastSeenAt: now,
	});
	const vision = machine({
		instanceId: "vision-3060",
		imageTag: "browser-editor-vision",
		vramGb: 12,
		features: { llm_qwen38_vision: "pass", vision_index: "pass" },
		lastSeenAt: now,
	});
	const jobs = [
		{ id: "see", userId: "someone", tool: "media_understand", args: {}, createdAt: now },
		{ id: "qc", userId: "someone", tool: "queue_qc_render", args: {}, createdAt: now },
		{ id: "idx", userId: "someone", tool: "source_index_vision", args: {}, createdAt: now },
	];
	const run = (m: MachineView, machines: MachineView[]) =>
		assignForInstance({
			instanceId: m.instanceId,
			machine: m,
			machines,
			occupancy: [],
			interactiveJobs: jobs,
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		});
	// Every vision box is offline: the Comfy box checks.
	assert.deepEqual(
		run(comfy, [comfy, blind]).comfyJobs.map((j) => j.tool).sort(),
		["media_understand", "queue_qc_render"],
	);
	// Without the weights it does not.
	assert.equal(run(blind, [comfy, blind]).comfyJobs.length, 0);
	// A vision box that is up keeps the checks.
	assert.equal(run(comfy, [comfy, blind, vision]).comfyJobs.length, 0);
	assert.deepEqual(
		run(vision, [comfy, blind, vision]).comfyJobs.map((j) => j.tool).sort(),
		["media_understand", "queue_qc_render", "source_index_vision"],
	);
	// A vision box that went quiet does not.
	const stale = { ...vision, lastSeenAt: now - 10 * 60_000 };
	assert.deepEqual(
		run(comfy, [comfy, blind, stale]).comfyJobs.map((j) => j.tool).sort(),
		["media_understand", "queue_qc_render"],
	);
});

test("a user indexing in the 9B editor's Chrome still gets a language seat there for their question", () => {
	const now = Date.now();
	const editor = machine({
		instanceId: "qwen-9b",
		provider: "clore",
		imageTag: "browser-editor-sha-d0fdd00",
		maxContexts: 3,
		gpuMode: "chrome",
		contexts: 1,
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass" },
	});
	const occupancy: OccupancyRow[] = [
		{
			userId: "ada",
			instanceId: "qwen-9b",
			occupying: true,
			assignedAt: now - 60_000,
			lastServedAt: now - 60_000,
			jobsServedThisTurn: 1,
			jobClass: "chrome_interactive",
		},
	];
	const ask = {
		id: "ask-1",
		userId: "ada",
		tool: "director_ask",
		args: { prompt: "what is in this video?" },
		createdAt: now,
	};
	const out = assignForInstance({
		instanceId: "qwen-9b",
		machine: editor,
		machines: [editor],
		occupancy,
		interactiveJobs: [ask],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(
		out.comfyJobs.some((job) => job.tool === "director_ask" && job.userId === "ada"),
		"the question runs beside the index instead of waiting for the Chrome seat to expire",
	);
	assert.ok(
		out.occupancyUpdates.some(
			(u) => u.op === "occupy" && u.userId === "ada" && u.jobClass === "llm_interactive",
		),
	);
	// The Chrome seat stays: the index page is still open.
	assert.ok(
		out.occupancyUpdates.some(
			(u) => u.op === "renew" && u.userId === "ada" && u.jobClass === "chrome_interactive",
		),
	);

	// A live language seat is still one per user per box.
	const seated = assignForInstance({
		instanceId: "qwen-9b",
		machine: editor,
		machines: [editor],
		occupancy: [
			...occupancy,
			{
				userId: "ada",
				instanceId: "qwen-9b",
				occupying: true,
				assignedAt: now - 1_000,
				lastServedAt: now - 1_000,
				jobsServedThisTurn: 1,
				jobClass: "llm_interactive",
			},
		],
		interactiveJobs: [ask],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(
		seated.occupancyUpdates.filter(
			(u) => u.op === "occupy" && u.userId === "ada" && u.jobClass === "llm_interactive",
		).length,
		0,
	);
});
