/**
 * Capability gating: Comfy vs Chrome features, mesh is worker-only.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	commissionOutcome,
	extraRequiredMachineFeatures,
	fleetHasComfyFeature,
	isComfyTool,
	isNarratedRender,
	isSidecarTool,
	shouldStampComfyJob,
	jobClassFor,
	machineSatisfiesTool,
	defaultSceneBackend,
	requiredMachineFeature,
	featurePasses,
} from "../lib/fleet/features";
import { tabsTurnIsOver } from "../lib/fleet/quiet";
import { deviceCanHandle, toolDemand } from "../lib/mcp/device-capability-routing";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("image gen is a Comfy job with or without a ready box: no Chrome draws a picture", () => {
	const none = [{ status: "ready" as const, enabled: true, features: {} }];
	// It waits for a box; before SD-Turbo's removal it fell back to Chrome here.
	assert.equal(requiredMachineFeature("editor_generate_image", none), "comfy_txt2img");
	assert.equal(jobClassFor("editor_generate_image", {}, none), "comfy_interactive");
	const ready = [
		{
			status: "ready" as const,
			enabled: true,
			features: { comfy_txt2img: "pass" as const, comfy_install: "pass" as const },
		},
	];
	assert.equal(requiredMachineFeature("editor_generate_image", ready), "comfy_txt2img");
	assert.equal(jobClassFor("editor_generate_image", {}, ready), "comfy_interactive");
	assert.equal(
		jobClassFor("editor_generate_image", { provider: "chrome" }, ready),
		"chrome_interactive",
	);
	assert.equal(
		jobClassFor("editor_generate_image", { provider: "comfy" }, ready),
		"comfy_interactive",
	);
	assert.equal(
		requiredMachineFeature("editor_compose_image", none),
		"comfy_image_edit",
	);
	assert.equal(jobClassFor("editor_compose_image", {}, none), "comfy_interactive");
	assert.equal(
		requiredMachineFeature("editor_compose_image", ready),
		"comfy_image_edit",
	);
	const editReady = [
		{
			status: "ready" as const,
			enabled: true,
			features: { comfy_image_edit: "pass" as const, comfy_install: "pass" as const },
		},
	];
	assert.equal(
		requiredMachineFeature("editor_compose_image", editReady),
		"comfy_image_edit",
	);
	// holdPhysique no longer needs its own model: klein is the only compose.
	assert.equal(
		requiredMachineFeature("editor_compose_image", editReady, { holdPhysique: true }),
		"comfy_image_edit",
	);
	assert.equal(
		machineSatisfiesTool(editReady[0], "editor_compose_image", editReady, { holdPhysique: true }),
		true,
	);
	assert.equal(isSidecarTool("editor_generate_image", {}), false);
	assert.equal(isSidecarTool("queue_qc_render"), true);
	assert.equal(isSidecarTool("media_understand"), true);
	assert.equal(isSidecarTool("set_generate_room"), true);
	assert.equal(isSidecarTool("object_bake_blender"), true);
	assert.equal(isSidecarTool("object_edit_mesh"), true);
	assert.equal(jobClassFor("queue_qc_render", {}, ready), "chrome_background");
	assert.equal(jobClassFor("media_understand", {}, ready), "chrome_background");
	assert.equal(
		requiredMachineFeature("media_understand", [
			{
				status: "ready" as const,
				enabled: true,
				features: { llm_qwen38_vision: "pass" as const },
			},
		]),
		"llm_qwen38_vision",
	);
	// Work no tab runs is a machine's at once; any other job waits 15 s for the person's tab.
	const now = Date.now();
	const turn = (tool: string, args: Record<string, unknown>, seconds: number) => tabsTurnIsOver({ tool, args, created_at: new Date(now - seconds * 1000).toISOString() }, now);
	assert.deepEqual([turn("media_understand", {}, 1), turn("narrate", { __workerOnly: true }, 1), turn("narrate", { __comfyJob: true }, 1)], [true, true, true]);
	assert.deepEqual([turn("narrate", {}, 14), turn("narrate", {}, 16)], [false, true]);
});

test("mesh and scene are always Comfy and never satisfied by a local GPU", () => {
	assert.equal(isComfyTool("editor_generate_mesh"), true);
	assert.equal(isComfyTool("editor_generate_product_mesh"), true);
	assert.equal(
		requiredMachineFeature("editor_generate_mesh", []),
		"comfy_trellis",
	);
	assert.equal(
		requiredMachineFeature("editor_generate_product_mesh", []),
		"comfy_trellis",
	);
	assert.equal(deviceCanHandle("gpu", { webgpu: true }, "editor_generate_mesh"), false);
	assert.equal(deviceCanHandle("gpu", { webgpu: true }, "editor_generate_product_mesh"), false);
	assert.equal(toolDemand("editor_generate_mesh"), "gpu");
	assert.equal(toolDemand("editor_generate_product_mesh"), "gpu");
	assert.equal(isComfyTool("editor_animate_scene"), true);
	assert.equal(isComfyTool("editor_upscale_video"), true);
	assert.equal(
		requiredMachineFeature("editor_upscale_video", []),
		"comfy_upscale",
	);
	assert.equal(
		requiredMachineFeature("editor_animate_scene", []),
		"comfy_i2v",
	);
	assert.equal(
		requiredMachineFeature("editor_animate_scene", [], { backend: "t2v" }),
		"comfy_t2v",
	);
	assert.equal(
		requiredMachineFeature("editor_animate_scene", [], { backend: "hunyuan15" }),
		// HunyuanVideo is removed: an old caller's backend routes to Wan.
		"comfy_i2v",
	);
	assert.equal(
		requiredMachineFeature("editor_animate_scene", [], {
			closeUp: true,
			script: "hello",
		}),
		"comfy_s2v",
	);
	// Every speaking scene is Wan S2V, whatever backend the caller names (MuseTalk removed).
	for (const backend of [undefined, "auto", "AUTO", "s2v", "wan", "t2v"]) {
		assert.equal(requiredMachineFeature("editor_animate_scene", [], { backend, script: "hello" }), "comfy_s2v", String(backend));
	}
	assert.equal(requiredMachineFeature("editor_animate_scene", [], { cast: [{ lines: ["hi"] }] }), "comfy_s2v");
	assert.equal(requiredMachineFeature("editor_animate_scene", [], { backend: "wan", motionPrompt: "walks" }), "comfy_i2v");
	assert.equal(defaultSceneBackend({ script: "hello" }), "s2v");
	assert.equal(defaultSceneBackend({ backend: "auto", motionPrompt: "walks" }), "auto");
	assert.equal(defaultSceneBackend({ backend: "t2v", script: "hello" }), "s2v");
	assert.equal(defaultSceneBackend({ backend: "t2v", prompt: "a street" }), "t2v");
	assert.equal(defaultSceneBackend({ videoUrl: "https://example.com/a.mp4", script: "hello" }), "s2v");
	assert.equal(
		requiredMachineFeature("editor_animate_scene", [], {
			videoUrl: "https://example.com/walk.mp4",
			script: "hello",
			voiceId: "af_heart",
		}),
		// No clip lip-sync: the box redraws from a still with S2V, or refuses.
		"comfy_s2v",
	);
});

test("probe commissions only while warming and never marks ready unhealthy", () => {
	const probe = read("app/api/fleet/probe/route.ts");
	assert.match(probe, /features\?/);
	assert.match(probe, /status === "ready"/);
	assert.match(probe, /status !== "warming"/);
	assert.match(probe, /never patch a ready row to unhealthy/);
	assert.doesNotMatch(probe, /outcome === "unhealthy"/);
});

test("failed Comfy probe does not fail Chrome commission", () => {
	assert.equal(
		commissionOutcome({
			webgpu_adapter: "pass",
			webgpu_f16: "pass",
			comfy_txt2img: "fail",
		}),
		"ready",
	);
	assert.equal(commissionOutcome({ webgpu_adapter: "fail", webgpu_f16: "pass" }), "unhealthy");
	assert.equal(
		commissionOutcome({
			webgpu_adapter: "fail",
			webgpu_f16: "fail",
			comfy_i2v: "pass",
		}),
		"ready",
	);
});

test("compose and provider:comfy stills stamp __comfyJob", () => {
	assert.equal(shouldStampComfyJob("editor_compose_image"), true);
	assert.equal(shouldStampComfyJob("editor_generate_image", { provider: "comfy" }), true);
	assert.equal(shouldStampComfyJob("editor_generate_image", { provider: "chrome" }), false);
	assert.equal(shouldStampComfyJob("editor_generate_image", {}), false);
	assert.equal(shouldStampComfyJob("editor_begin"), false);
});

test("Chrome page skips comfy jobs", () => {
	const relay = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(relay, /__comfyJob/);
	assert.match(relay, /__sidecarJob/);
	assert.match(relay, /editor_animate_scene/);
	assert.match(relay, /editor_compose_image/);
	assert.match(relay, /editor_generate_mesh/);
	assert.match(relay, /editor_generate_product_mesh/);
	assert.match(relay, /queue_qc_render/);
	assert.doesNotMatch(relay, /perchance/);
	assert.match(relay, /__workerGpuMode/);
	assert.match(relay, /generate_social_meta/);
});

test("Comfy weight pass is not runnable without comfy_install", () => {
	assert.equal(
		featurePasses({ features: { comfy_i2v: "pass" } }, "comfy_i2v"),
		false,
	);
	assert.equal(
		featurePasses(
			{ features: { comfy_i2v: "pass", comfy_install: "fail" } },
			"comfy_i2v",
		),
		false,
	);
	assert.equal(
		featurePasses(
			{ features: { comfy_i2v: "pass", comfy_install: "pass" } },
			"comfy_i2v",
		),
		true,
	);
	assert.equal(
		fleetHasComfyFeature(
			[
				{
					status: "ready",
					enabled: true,
					features: { comfy_i2v: "pass", comfy_install: "fail" },
				},
			],
			"comfy_i2v",
		),
		false,
	);
	assert.equal(
		requiredMachineFeature("editor_generate_image", [
			{ status: "ready", enabled: true, features: { comfy_txt2img: "pass" } },
		]),
		// Still the Comfy feature: the job waits for a box whose install passes.
		"comfy_txt2img",
	);
});

test("unknown capability is not treated as pass", () => {
	const m = {
		status: "ready" as const,
		enabled: true,
		features: {},
	};
	assert.equal(
		requiredMachineFeature("ai_create_cloned_voice", [m]),
		"voice_clone",
	);
	assert.equal(featurePasses({ features: {} }, "voice_clone"), false);
	assert.equal(
		featurePasses({ features: { voice_clone: "unknown" } }, "voice_clone"),
		false,
	);
});

test("social meta and clip ideas are Qwen 3.8 text jobs", () => {
	const none = [{ status: "ready" as const, enabled: true, features: {} }];
	assert.equal(jobClassFor("generate_social_meta", {}, none), "llm_interactive");
	assert.equal(jobClassFor("clip_generate_ideas", {}, none), "llm_interactive");
	const ready = [
		{ status: "ready" as const, enabled: true, features: { llm_qwen38: "pass" as const } },
	];
	assert.equal(jobClassFor("generate_social_meta", {}, ready), "llm_interactive");
});

test("fleetHasComfyFeature ignores non-ready boxes", () => {
	assert.equal(
		fleetHasComfyFeature(
			[{ status: "warming", enabled: true, features: { comfy_txt2img: "pass" } }],
			"comfy_txt2img",
		),
		false,
	);
});

test("rebuild wipes capability rows except prefetch_wanted", () => {
	const reset = read("lib/fleet/capability-reset.ts");
	assert.match(reset, /prefetch_wanted/);
	assert.match(reset, /\.neq\("feature", "prefetch_wanted"\)/);
	const rent = read("lib/fleet/rent.ts");
	assert.match(rent, /resetMachineCapabilities/);
	assert.match(rent, /reuseRow/);
});

test("a narrated render needs a box that proved Kokoro; a silent one does not", () => {
	assert.ok(isNarratedRender("generate_run", { narrateSlides: true }));
	assert.ok(isNarratedRender("template_render_video", { narrateSlides: true }));
	assert.equal(isNarratedRender("generate_run", {}), false);
	assert.equal(isNarratedRender("editor_export_video", { narrateSlides: true }), false);
	assert.deepEqual(extraRequiredMachineFeatures("generate_run", { narrateSlides: true }), ["tts_kokoro"]);
	assert.deepEqual(extraRequiredMachineFeatures("generate_run", {}), []);

	const fleet = [{ status: "ready" as const, enabled: true, features: { render_export: "pass" as const } }];
	const silentBox = { features: { render_export: "pass" as const } };
	const voiceBox = { features: { render_export: "pass" as const, tts_kokoro: "pass" as const } };
	assert.equal(machineSatisfiesTool(silentBox, "generate_run", fleet, { narrateSlides: true }), false);
	assert.ok(machineSatisfiesTool(voiceBox, "generate_run", fleet, { narrateSlides: true }));
	assert.ok(machineSatisfiesTool(silentBox, "generate_run", fleet, {}));
});

test("the relay's browser-editor pick skips a box missing the job's extra features", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /const extras = extraRequiredMachineFeatures\(opts\.tool, opts\.args \?\? \{\}\);/);
	assert.match(relay, /readyBrowserEditor\(machines\.filter\(proven\), now\)/);
	assert.match(relay, /isFullEditor\(m\) && proven\(m\)/);
});

test("a box whose tab could not load Whisper or Kokoro is not offered that work again", async () => {
	const { capabilityFailureFromOutcome, heartbeatMayStamp, JOB_FAIL_HOLD_MS, recordCapabilityFromOutcome } =
		await import("../lib/fleet/capability-outcome");
	// The two shapes the 3060 editor produced.
	assert.deepEqual(
		capabilityFailureFromOutcome({ tool: "project_transcribe", error: "Timestamped speech model failed to load" }),
		{ feature: "stt_whisper", reason: "Timestamped speech model failed to load" },
	);
	const stalled =
		"The browser or worker running this job stopped responding at 20% — “Local Browser · Chunk 1 of 1” (no progress for 4m).";
	assert.equal(
		capabilityFailureFromOutcome({
			tool: "project_transcribe",
			error: stalled,
			progress: { message: "Local Browser · Chunk 1 of 1", progress: 20 },
		})?.feature,
		"stt_whisper",
	);
	// A stall on the CPU lane says nothing about the tab.
	assert.equal(
		capabilityFailureFromOutcome({ tool: "project_transcribe", error: stalled, progress: { message: "Cloud · Chunk 2 of 9" } }),
		null,
	);
	assert.equal(capabilityFailureFromOutcome({ tool: "project_transcribe", error: "Media URL returned 404" }), null);
	assert.equal(
		capabilityFailureFromOutcome({
			tool: "generate_run",
			args: { narrateSlides: true },
			error: "TTS engine not loaded. Ensure Kokoro scripts are loaded.",
		})?.feature,
		"tts_kokoro",
	);
	assert.equal(
		capabilityFailureFromOutcome({ tool: "generate_run", args: {}, error: "TTS engine not loaded." }),
		null,
	);
	assert.equal(
		capabilityFailureFromOutcome({ tool: "generate_run", args: { narrateSlides: true }, error: "Export cancelled" }),
		null,
	);
	// The run that started this: the box sat at "Narrating slide 1" until the watchdog killed it.
	const narratedStall =
		"The browser or worker running this job stopped responding at 12% — “Narrating slide 1/4…” (no progress for 4m).";
	assert.equal(
		capabilityFailureFromOutcome({
			tool: "generate_run",
			args: { narrateSlides: true },
			error: narratedStall,
			progress: { message: "Narrating slide 1/4…", progress: 12 },
		})?.feature,
		"tts_kokoro",
	);
	// A stall after the voice was done is the render, not Kokoro.
	assert.equal(
		capabilityFailureFromOutcome({
			tool: "generate_run",
			args: { narrateSlides: true },
			error: "The browser or worker running this job stopped responding at 80% — “Encoding” (no progress for 4m).",
			progress: { message: "Encoding", progress: 80 },
		}),
		null,
	);

	// The heartbeat's file check does not put `pass` back over a job's `fail` for a day.
	const now = Date.parse("2026-10-28T06:00:00Z");
	const jobFail = { status: "fail", detail: { source: "job", at: "2026-10-28T05:00:00Z" } };
	assert.equal(heartbeatMayStamp(undefined, "pass", now), true);
	assert.equal(heartbeatMayStamp({ status: "pass", detail: { source: "heartbeat" } }, "pass", now), false);
	assert.equal(heartbeatMayStamp({ status: "pass", detail: { source: "heartbeat" } }, "fail", now), true);
	assert.equal(heartbeatMayStamp(jobFail, "pass", now), false);
	assert.equal(heartbeatMayStamp(jobFail, "pass", now + JOB_FAIL_HOLD_MS + 1), true);
	assert.equal(heartbeatMayStamp({ status: "fail", detail: { source: "heartbeat" } }, "pass", now), true);
	// A run that failed outranks files on disk until the next run reports.
	for (const source of ["selftest", "probe"]) {
		const ranAndFailed = { status: "fail", detail: { source, at: new Date(now).toISOString() } };
		assert.equal(heartbeatMayStamp(ranAndFailed, "pass", now), false);
		assert.equal(heartbeatMayStamp(ranAndFailed, "unknown", now), false);
		assert.equal(heartbeatMayStamp(ranAndFailed, "pass", now + JOB_FAIL_HOLD_MS + 1), false);
	}
	// A failed download clears once the files land.
	assert.equal(heartbeatMayStamp({ status: "fail", detail: { source: "prefetch" } }, "pass", now), true);

	const writes: Array<Record<string, unknown>> = [];
	const supabase = {
		from: () => ({
			upsert: async (row: Record<string, unknown>) => {
				writes.push(row);
			},
		}),
	};
	assert.equal(
		await recordCapabilityFromOutcome(supabase, {
			instanceId: null,
			jobId: "j1",
			tool: "project_transcribe",
			error: "Timestamped speech model failed to load",
		}),
		null,
	);
	assert.equal(
		await recordCapabilityFromOutcome(
			supabase,
			{ instanceId: "clore-cf29", jobId: "j1", tool: "project_transcribe", error: "Timestamped speech model failed to load" },
			now,
		),
		"stt_whisper",
	);
	assert.equal(writes.length, 1);
	assert.equal(writes[0]?.feature, "stt_whisper");
	assert.equal(writes[0]?.status, "fail");
	assert.deepEqual(
		(writes[0]?.detail as { source: string; jobId: string }).source,
		"job",
	);

	// Wired: the heartbeat reports Kokoro beside Whisper and defers to a job's verdict; every job end stamps.
	const heartbeat = read("lib/fleet/worker-heartbeat.ts");
	assert.match(heartbeat, /if \(tts === "1" \|\| tts === "0"\) wantCaps\.push\("tts_kokoro"\);/);
	assert.match(heartbeat, /heartbeatMayStamp\(caps\.get\("stt_whisper"\), next\)/);
	assert.match(heartbeat, /heartbeatMayStamp\(caps\.get\("tts_kokoro"\), next\)/);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /params\.set\("tts", kokoroWeightsPresent\(\) \? "1" : "0"\);/);
	assert.match(read("workers/ai-image-video/src/browser-editor-ready.mjs"), /export function kokoroWeightsPresent\(/);
	for (const file of ["app/api/worker/jobs/route.ts", "app/api/mcp/jobs/route.ts", "lib/mcp/job-staleness.ts"]) {
		assert.match(read(file), /recordCapabilityFromOutcome\(supabase, \{/, file);
	}
});

test("the capability probe posts what it has when the self-test throws or the Comfy stage dies", () => {
	const probe = readFileSync(join(process.cwd(), "workers/ai-image-video/src/capability-probe.mjs"), "utf8");
	// runGpuSelfTest can throw a TimeoutError; the probe used to end there with nothing posted.
	assert.match(probe, /try \{\s*gpu = await runGpuSelfTest\(/);
	// The Chrome battery flushes before the Comfy stage starts.
	const upscale = probe.indexOf('"comfy_upscale"');
	const flushAfterChrome = probe.indexOf("await flushFeatures(instanceId, probeId);", upscale);
	const comfyStage = probe.indexOf("comfy_install", upscale);
	assert.ok(upscale > 0 && flushAfterChrome > upscale, "flush after the Chrome stage");
	assert.ok(comfyStage < 0 || flushAfterChrome < comfyStage, "flush lands before the Comfy stage");
});

test("a job that finished on a box takes back the fail an earlier job wrote there, and only that kind", async () => {
	const { capabilityProvenByOutcome, clearCapabilityFromSuccess } = await import("../lib/fleet/capability-outcome");
	assert.equal(capabilityProvenByOutcome({ tool: "source_transcribe" }), "stt_whisper");
	assert.equal(capabilityProvenByOutcome({ tool: "generate_run", args: { narrateSlides: true } }), "tts_kokoro");
	assert.equal(capabilityProvenByOutcome({ tool: "generate_run", args: {} }), null);
	assert.equal(capabilityProvenByOutcome({ tool: "clip_generate_ideas" }), null);

	const fake = (current: { status: string; detail: unknown } | null) => {
		const writes: Array<Record<string, unknown>> = [];
		const reads: string[] = [];
		const client = {
			from: () => ({
				select: () => ({
					eq: (_c: string, id: string) => ({
						eq: (_c2: string, feature: string) => ({
							maybeSingle: async () => {
								reads.push(`${id}:${feature}`);
								return { data: current };
							},
						}),
					}),
				}),
				upsert: async (row: Record<string, unknown>) => {
					writes.push(row);
				},
			}),
		};
		return { client, writes, reads };
	};
	const now = Date.parse("2026-12-22T23:00:00Z");
	const jobFail = { status: "fail", detail: { source: "job", at: "2026-12-22T15:26:49Z" } };
	const done = { instanceId: "hfspace-u1", jobId: "j9", tool: "source_transcribe", args: {} };

	const a = fake(jobFail);
	assert.equal(await clearCapabilityFromSuccess(a.client as never, done, now), "stt_whisper");
	assert.deepEqual(a.reads, ["hfspace-u1:stt_whisper"]);
	assert.equal(a.writes.length, 1);
	assert.equal(a.writes[0].status, "pass");
	assert.equal(a.writes[0].feature, "stt_whisper");
	assert.deepEqual(a.writes[0].detail, { source: "job", tool: "source_transcribe", jobId: "j9", at: new Date(now).toISOString() });

	// Already passing, or failed by a self-test or the file check: left alone.
	for (const current of [
		{ status: "pass", detail: { source: "heartbeat" } },
		{ status: "fail", detail: { source: "selftest" } },
		{ status: "fail", detail: { source: "heartbeat" } },
		null,
	]) {
		const b = fake(current);
		assert.equal(await clearCapabilityFromSuccess(b.client as never, done, now), null);
		assert.equal(b.writes.length, 0);
	}
	// No box, or a job that proves nothing about one: no read at all.
	const c = fake(jobFail);
	assert.equal(await clearCapabilityFromSuccess(c.client as never, { ...done, instanceId: null }, now), null);
	assert.equal(await clearCapabilityFromSuccess(c.client as never, { ...done, tool: "clip_generate_ideas" }, now), null);
	assert.equal(c.reads.length, 0);
});
