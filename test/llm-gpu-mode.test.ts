/**
 * Qwen 3.8 27B is an exclusive gpuMode=llm peer of Chrome / Comfy.
 * Pin keeps llama-server up; demand jobs switch then idle unless pinned.
 */

import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { schemaTable } from "./helpers/schema-sql";
import { deriveFleetActivity } from "../lib/fleet/activity";
import {
	canStartChrome,
	canStartComfy,
	canStartLlm,
	nextModeAfterJobs,
} from "../lib/fleet/gpu-mode";
import { jobClassFor, occupancyClassForTool } from "../lib/fleet/features";
import { FLEET_TEST_KINDS } from "../lib/fleet/ops-types";
import {
	assignForInstance,
	isMachineBusy,
	shouldGrantBackground,
} from "../lib/fleet/scheduler";
import { GPU_MODES, type MachineView, type OccupancyRow, type PendingJob } from "../lib/fleet/types";
import { canUseMachine } from "../lib/fleet/worker-select";
import { socialBrowserModelOk } from "../lib/llm/backends/model-catalog";
import { completeWithSlot, runWithLlmComplete } from "../lib/llm/complete-slot";
import "../lib/llm/complete-slot-node";
import { SUPPORT_OPS_TOOLS } from "../lib/mcp/tools/worker-fleet";
import { switchToLlm } from "../workers/ai-image-video/src/gpu-mode-state.mjs";
import { setLivestreamMode } from "../workers/ai-image-video/src/livestream-state.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		providerServerId: "120877",
		imageFamily: "ai-image-video",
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
		features: { llm_qwen38: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: Date.now(),
		commissionSeconds: 1200,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		livestreamMode: "off",
		...partial,
	};
}

test("GpuMode includes llm, and svg went with OmniSVG", () => {
	assert.deepEqual(GPU_MODES, ["chrome", "comfy", "llm", "idle"]);
	assert.match(
		schemaTable("worker_instances"),
		/CONSTRAINT "worker_instances_gpu_mode_check" CHECK \(\("gpu_mode" = ANY \(ARRAY\['chrome'::"text", 'comfy'::"text", 'llm'::"text", 'idle'::"text"\]\)\)\)/,
	);
});

test("activity label is Qwen 3.8 27B", () => {
	const now = Date.now();
	const act = deriveFleetActivity({
		status: "ready",
		enabled: true,
		gpuMode: "llm",
		contexts: 0,
		lastSeenAt: now,
		now,
	});
	assert.equal(act.kind, "llm");
	assert.equal(act.label, "Qwen 3.8 27B");
});

test("a vision editor in language mode is Qwen3-VL, not the 27B", () => {
	const now = Date.now();
	const act = deriveFleetActivity({
		status: "ready",
		enabled: true,
		gpuMode: "llm",
		contexts: 0,
		lastSeenAt: now,
		now,
		imageTag: "browser-editor-vision-sha-d0fdd00",
	});
	assert.equal(act.kind, "llm");
	assert.equal(act.label, "Qwen3-VL 8B");
	assert.match(act.detail, /Qwen3-VL/);
	assert.doesNotMatch(act.detail, /27B/);
});

test("jobClassFor social and clip ideas are llm_interactive; placing an SVG stays chrome", () => {
	const none = [{ status: "ready" as const, enabled: true, features: {} }];
	assert.equal(jobClassFor("generate_social_meta", {}, none), "llm_interactive");
	assert.equal(jobClassFor("clip_generate_ideas", {}, none), "llm_interactive");
	assert.equal(
		jobClassFor("clip_generate_ideas", { __background: true }, none),
		"llm_interactive",
	);
	assert.equal(
		occupancyClassForTool("clip_generate_ideas", { __background: true }),
		"llm_interactive",
	);
	const ready = [
		{ status: "ready" as const, enabled: true, features: { llm_qwen38: "pass" as const } },
	];
	assert.equal(jobClassFor("generate_social_meta", {}, ready), "llm_interactive");
	assert.equal(jobClassFor("clip_generate_ideas", {}, ready), "llm_interactive");
	assert.equal(jobClassFor("editor_add_svg", {}, ready), "chrome_interactive");
	assert.equal(jobClassFor("editor_begin", {}, ready), "chrome_interactive");
	assert.equal(
		jobClassFor("editor_begin", { preferContainer: true }, ready),
		"chrome_interactive",
	);
	assert.equal(
		jobClassFor("editor_begin", { instanceId: "m1" }, ready),
		"chrome_interactive",
	);
	assert.equal(jobClassFor("template_render_video", {}, ready), "chrome_interactive");
});

test("gpuMode=llm is busy and is not a background grant", () => {
	const now = Date.now();
	assert.equal(isMachineBusy(machine({ gpuMode: "llm", contexts: 0 }), [], now), true);
	assert.equal(
		shouldGrantBackground({
			thisInstanceOccupyingInteractive: false,
			unassignedInteractiveWaiting: false,
			gpuMode: "llm",
		}),
		false,
	);
});

test("canUseMachine rejects llm unless the work is llm_interactive", () => {
	const now = Date.now();
	const llm = machine({ gpuMode: "llm" });
	assert.equal(canUseMachine({ machine: llm, occupancy: [], now, userId: "me" }), false);
	assert.equal(
		canUseMachine({
			machine: llm,
			occupancy: [],
			now,
			userId: "me",
			jobClass: "chrome_interactive",
		}),
		false,
	);
	assert.equal(
		canUseMachine({
			machine: llm,
			occupancy: [],
			now,
			userId: "me",
			jobClass: "llm_interactive",
		}),
		true,
	);
});

test("a pinned llm box does not take social copy or Chrome renders", () => {
	const now = Date.now();
	const m = machine({ gpuMode: "llm" });
	const social: PendingJob = {
		id: "j1",
		userId: "u1",
		tool: "generate_social_meta",
		args: {},
		createdAt: now,
	};
	const render: PendingJob = {
		id: "j2",
		userId: "u2",
		tool: "template_render_video",
		args: {},
		createdAt: now,
	};
	const assigned = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy: [] as OccupancyRow[],
		interactiveJobs: [social, render],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 120,
	});
	assert.equal(assigned.users.length, 0);
	assert.equal(assigned.comfyJobs.length, 0);
});

test("gpuMode=llm still drains occupying editor relay tools", () => {
	const now = Date.now();
	const m = machine({ gpuMode: "llm", contexts: 1 });
	const state: PendingJob = {
		id: "st1",
		userId: "u1",
		tool: "editor_state",
		args: {},
		createdAt: now,
	};
	const occupancy: OccupancyRow[] = [
		{
			userId: "u1",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
		},
	];
	const assigned = assignForInstance({
		instanceId: "m1",
		machine: m,
		machines: [m],
		occupancy,
		interactiveJobs: [state],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 120,
	});
	assert.equal(assigned.users.length, 1);
	assert.equal(assigned.users[0]?.userId, "u1");
	assert.equal(assigned.users[0]?.jobClass, "chrome_interactive");
});

test("pin keeps llm after jobs; demand idles", () => {
	assert.equal(
		nextModeAfterJobs({
			gpuMode: "llm",
			wantChrome: false,
			wantComfy: false,
			wantLlm: false,
			wantBackground: false,
			chromeActiveJobs: 0,
			comfyBusy: false,
			llmBusy: false,
			llmPinned: true,
		}),
		"llm",
	);
	assert.equal(
		nextModeAfterJobs({
			gpuMode: "llm",
			wantChrome: false,
			wantComfy: false,
			wantBackground: false,
			chromeActiveJobs: 0,
			comfyBusy: false,
			llmBusy: false,
			llmPinned: false,
		}),
		"idle",
	);
});

test("mutex: cannot start llm while Chrome/Comfy are in-flight", () => {
	assert.equal(
		canStartLlm({
			gpuMode: "chrome",
			chromeActiveJobs: 1,
			chromeContexts: 1,
			comfyBusy: false,
		}).ok,
		false,
	);
	assert.equal(
		canStartLlm({
			gpuMode: "idle",
			chromeActiveJobs: 0,
			chromeContexts: 0,
			comfyBusy: true,
		}).ok,
		false,
	);
	assert.equal(
		canStartComfy({
			gpuMode: "llm",
			chromeActiveJobs: 0,
			chromeContexts: 0,
			llmBusy: true,
		}).ok,
		false,
	);
	assert.equal(
		canStartChrome({
			gpuMode: "llm",
			comfyBusy: false,
			comfyAlive: false,
			llmBusy: true,
		}).ok,
		false,
	);
	assert.equal(
		canStartChrome({
			gpuMode: "llm",
			comfyBusy: false,
			comfyAlive: false,
			llmAlive: true,
			llmPinned: true,
		}).ok,
		true,
	);
});

test("switchToLlm refuses live compositor", async () => {
	setLivestreamMode("live");
	try {
		await assert.rejects(
			() =>
				switchToLlm({
					totalActiveJobs: async () => 0,
					size: () => 0,
					shutdown: async () => {},
				}),
			/livestreamMode=live/,
		);
	} finally {
		setLivestreamMode("off");
	}
});

test("nudenetReady rejects GitHub login HTML leftovers", async () => {
	const tiny = join(tmpdir(), `nudenet-html-${Date.now()}.onnx`);
	writeFileSync(tiny, "<html>Sign in to GitHub</html>");
	const saved = process.env.NUDENET_ONNX;
	process.env.NUDENET_ONNX = tiny;
	try {
		const { nudenetReady } = await import(
			`../workers/ai-image-video/src/nudenet.mjs?t=${Date.now()}`
		);
		assert.equal(nudenetReady(), false);
	} finally {
		if (saved === undefined) delete process.env.NUDENET_ONNX;
		else process.env.NUDENET_ONNX = saved;
		unlinkSync(tiny);
	}
});

test("the Comfy image does not prefetch Qwen 27B or Qwen3-VL", () => {
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /queueBootExtras\(\);/);
	assert.match(controller, /function prefetchQwen\(\)/);
	assert.match(controller, /if \(config\.comfyEnabled\) return/);
	assert.match(controller, /WORKER_PREFETCH_QWEN38 === "0"/);
	assert.match(controller, /requestPrefetch\("nsfw-384"\)/);
	assert.doesNotMatch(controller, /requestPrefetch\("qwen38-27b"\)/);
	assert.match(controller, /requestPrefetch\("qwen3vl-8b"\)/);
	assert.match(
		read("workers/ai-image-video/src/gpu-mode-state.mjs"),
		/this image does not run LLM mode/,
	);
	assert.match(controller, /languageModeBlocked\(\)/);
	assert.match(
		read("workers/ai-image-video/src/llm-runtime.mjs"),
		/\/opt\/ec\/no-language-mode/,
	);
	const bootExtras = controller.slice(controller.indexOf("function queueBootExtras"));
	assert.ok(
		bootExtras.indexOf('requestPrefetch("nsfw-384")') <
			bootExtras.indexOf("prefetchQwen()"),
		"the nudity model must be queued before the vision prefetch",
	);
	assert.ok(
		controller.indexOf("prefetchQwen();") <
			controller.indexOf("if (comfyInstallDone) startComfyPrefetch()"),
	);
	assert.doesNotMatch(
		controller,
		/startComfyInstall\(\)\.then\(\(\) => \{\s*startComfyPrefetch\(\);\s*if \(process\.env\.WORKER_PREFETCH_QWEN38 === "1"\)/,
	);
	const prefetch = read("workers/ai-image-video/src/comfy-prefetch.mjs");
	assert.match(prefetch, /drainExtras/);
	assert.ok(
		prefetch.indexOf("await drainExtras()") <
			prefetch.indexOf("for (const bundleId of backgroundOrder())"),
	);
});

test("stack-plan qwen38-27b is closed, optional, and not first-boot background", async () => {
	const plan = (await import(
		`../workers/ai-image-video/src/stack-plan.mjs?t=${Math.random()}`
	)) as typeof import("../workers/ai-image-video/src/stack-plan.mjs");
	assert.equal(plan.BUNDLE_FEATURE["qwen38-27b"], "llm_qwen38");
	assert.equal(plan.BUNDLE_FEATURE["qwen3vl-8b"], "llm_qwen38_vision");
	assert.equal(plan.BUNDLE_FEATURE["nsfw-384"], "nudenet");
	assert.equal(plan.BUNDLE_FEATURE.realesrgan, "comfy_upscale");
	assert.ok(plan.FIRST_BOOT_SKIP_DEFAULT.has("qwen38-27b"));
	assert.ok(plan.FIRST_BOOT_SKIP_DEFAULT.has("qwen3vl-8b"));
	assert.ok(plan.FIRST_BOOT_SKIP_DEFAULT.has("nsfw-384"));
	assert.ok(!plan.FIRST_BOOT_BACKGROUND_ORDER.includes("qwen38-27b"));
	assert.ok(!plan.FIRST_BOOT_BACKGROUND_ORDER.includes("qwen3vl-8b"));
	assert.ok(!plan.FIRST_BOOT_BACKGROUND_ORDER.includes("nsfw-384"));
	assert.ok(!plan.requiredBundles().includes("qwen38-27b"));
	const row = plan.STACK.find((e: { id: string }) => e.id === "qwen38-27b-gguf") as {
		absPath?: string;
		hfPath?: string;
		repo?: string;
		optional?: boolean;
		minBytes?: number;
	};
	assert.equal(row?.repo, "ggml-org/Qwen3.8-27B-GGUF");
	assert.equal(row?.absPath, "/opt/llm/Qwen3.8-27B-Q4_K_M.gguf");
	assert.equal(row?.hfPath, "Qwen3.8-27B-Q4_K_M.gguf");
	assert.equal(row?.optional, true);
	assert.ok((row?.minBytes ?? 0) >= 15_000_000_000);
	const vl = plan.STACK.find((e: { id: string }) => e.id === "qwen3vl-8b-gguf") as {
		absPath?: string;
		hfPath?: string;
		repo?: string;
		bundle?: string;
		optional?: boolean;
		minBytes?: number;
	};
	assert.equal(vl?.repo, "Qwen/Qwen3-VL-8B-Instruct-GGUF");
	assert.equal(vl?.bundle, "qwen3vl-8b");
	assert.equal(vl?.absPath, "/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf");
	assert.equal(vl?.hfPath, "Qwen3VL-8B-Instruct-Q4_K_M.gguf");
	assert.equal(vl?.optional, true);
	assert.ok((vl?.minBytes ?? 0) >= 4_000_000_000);
	const vlProj = plan.STACK.find((e: { id: string }) => e.id === "qwen3vl-8b-mmproj") as {
		absPath?: string;
		hfPath?: string;
		bundle?: string;
	};
	assert.equal(vlProj?.bundle, "qwen3vl-8b");
	assert.equal(vlProj?.absPath, "/opt/llm/mmproj-Qwen3VL-8B-Instruct-F16.gguf");
	assert.equal(vlProj?.hfPath, "mmproj-Qwen3VL-8B-Instruct-F16.gguf");
});

test("prefetch enum and SUPPORT_OPS include worker_llm", () => {
	assert.ok((FLEET_TEST_KINDS as readonly string[]).includes("llm"));
	assert.ok(SUPPORT_OPS_TOOLS.has("worker_llm"));
	const worker = read("lib/mcp/tools/worker.ts");
	assert.match(worker, /qwen38-27b/);
	assert.match(worker, /qwen3vl-8b/);
	const fleet = read("lib/mcp/tools/worker-fleet.ts");
	assert.match(fleet, /name: "worker_llm"/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /\/control\/llm/);
	assert.match(rest, /\/control\/llm\/complete/);
	assert.match(rest, /gpuMode=llm/);
	assert.match(rest, /waitReady: false/);
	assert.match(rest, /starting:/);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /getGpuMode\(\) === "llm"/);
	assert.doesNotMatch(
		controller,
		/getGpuMode\(\) === "llm" \? llmUsers/,
		"gpuMode=llm must still drain occupying Chrome editor-relay users",
	);
	const boot = read("app/(embeds)/worker/worker-boot.tsx");
	assert.match(boot, /setWorkerTaskModel\("svgGraphics"/);
	assert.match(boot, /backendId: "remote"/);
	assert.doesNotMatch(
		boot,
		/setWorkerTaskModel\("svgGraphics", remote\)/,
		"svgGraphics must not wait on __llmReady or inherit WebLLM fallback",
	);
	const engine = read("lib/llm/engine.ts");
	assert.match(engine, /remoteOnly/);
	assert.match(engine, /40% SVG/);
	const svg = read("lib/video-template/svg-generator.ts");
	assert.match(svg, /maxTokens: 3072/);
	assert.match(svg, /No markdown fences/);
	const runtime = read("workers/ai-image-video/src/llm-runtime.mjs");
	assert.match(runtime, /llmLaunchEnv\(\)/);
	assert.match(runtime, /stageNvidiaGlFromDisk/);
	assert.match(runtime, /llama-server-cuda/);
	assert.match(runtime, /LLM_CTX \|\| fallbackCtx/);
	assert.match(runtime, /vision \? 4096 : 16384/);
	assert.doesNotMatch(runtime, /"--spec-type"/);
	assert.doesNotMatch(runtime, /"draft-mtp"/);
	assert.doesNotMatch(runtime, /VK_ICD_FILENAMES:\s*\n?\s*process\.env\.VK_ICD_FILENAMES/);
	assert.match(controller, /AbortSignal\.timeout\(config\.pendingTimeoutMs\)/);
	assert.match(
		controller,
		/const bytes = produced\.bytes \?\? null;\n\t\tconst contentType = produced\.contentType/,
		"scene, mesh, and upscale uploads read the file from the job result",
	);
	assert.match(controller, /heartbeatLoop/);
	assert.match(controller, /switchToLlm\(pool, \{ waitReady: false \}\)/);
	assert.match(
		controller,
		/switchToLlm\(pool, \{ waitReady: false, withMmproj: true \}\)/,
		"vision sidecar must spawn llama with mmproj so completeLlm does not SIGTERM a text-only load",
	);
	const gpuMode = read("workers/ai-image-video/src/gpu-mode-state.mjs");
	assert.match(gpuMode, /withMmproj: opts\.withMmproj === true/);
	assert.match(
		gpuMode,
		/await stopLlm\(\);\n\tconst ok = await startComfy/,
		"Comfy must reap orphan llama even when the child handle is gone",
	);
	assert.doesNotMatch(gpuMode, /omnisvg|switchToSvg/i, "OmniSVG and its GPU mode are gone");
	const cfg = read("workers/ai-image-video/src/config.mjs");
	assert.match(cfg, /pendingTimeoutMs/);
	assert.match(cfg, /heartbeatMs/);
	assert.match(cfg, /GGML_VK_VISIBLE_DEVICES/);
});

test("llamaArgs drops MTP, caps threads, and keeps mmproj off until vision", async () => {
	const savedThreads = process.env.LLM_THREADS;
	const savedCtx = process.env.LLM_CTX;
	delete process.env.LLM_THREADS;
	delete process.env.LLM_CTX;
	try {
		const mod = (await import(
			`../workers/ai-image-video/src/llm-runtime.mjs?t=${Math.random()}`
		)) as typeof import("../workers/ai-image-video/src/llm-runtime.mjs");
		assert.equal(mod.llmThreadCount(8, 2), 6);
		assert.equal(mod.llmThreadCount(4, 2), 2);
		assert.equal(mod.llmThreadCount(2, 2), 1);
		process.env.LLM_THREADS = "3";
		const args = mod.llamaArgs();
		assert.ok(args.includes("-t"));
		assert.equal(args[args.indexOf("-t") + 1], "3");
		assert.ok(args.includes("-c"));
		assert.equal(args[args.indexOf("-c") + 1], "16384");
		assert.ok(!args.includes("--spec-type"));
		assert.ok(!args.includes("draft-mtp"));
		assert.ok(!args.includes("--mmproj"));
		assert.ok(args.includes("-fa"));
		assert.equal(args[args.indexOf("-fa") + 1], "1");
		assert.ok(args.includes("/opt/llm/Qwen3.8-27B-Q4_K_M.gguf"));
		assert.equal(
			mod.describeLlmFetchError(new Error("fetch failed"), { died: true }),
			"llama-server exited during completion (fetch failed)",
		);
		assert.match(
			mod.describeLlmFetchError({
				message: "fetch failed",
				cause: { code: "ECONNRESET" },
			}),
			/ECONNRESET/,
		);
		assert.equal(mod.isLlmLoadingResponse(503, { error: { message: "Loading model" } }), true);
		assert.equal(mod.isLlmLoadingResponse(200, { error: { message: "Loading model" } }), true);
		assert.equal(mod.isLlmLoadingResponse(400, { error: { message: "prompt is required" } }), false);
		assert.equal(mod.llmCudaBinPath(), "/opt/llama/llama-server-cuda");
	} finally {
		if (savedThreads === undefined) delete process.env.LLM_THREADS;
		else process.env.LLM_THREADS = savedThreads;
		if (savedCtx === undefined) delete process.env.LLM_CTX;
		else process.env.LLM_CTX = savedCtx;
	}
});

test("image bakes llama-server binary and never the GGUF", () => {
	const df = read("workers/ai-image-video/Dockerfile");
	assert.match(df, /ARG INCLUDE_LLM/);
	assert.match(df, /ARG INCLUDE_LLM_CUDA/);
	assert.match(df, /install-llm\.sh/);
	assert.doesNotMatch(df, /Qwen3\.8-27B-Q4_K_M\.gguf/);
	assert.doesNotMatch(df, /Qwen3VL-8B-Instruct-Q4_K_M\.gguf/);
	const install = read("workers/ai-image-video/scripts/install-llm.sh");
	assert.match(install, /llama-server/);
	assert.match(install, /INCLUDE_LLM/);
	assert.match(install, /INCLUDE_LLM_CUDA/);
	assert.match(install, /llama-server-cuda/);
	assert.match(install, /ldconfig -n/);
	assert.doesNotMatch(install, /Q4_K_M\.gguf/);
	const wf = read(".github/workflows/build-ai-image-video.yml");
	assert.match(wf, /include_llm=0/);
	assert.match(wf, /INCLUDE_LLM=/);
});

/**
 * llama-server outlives the worker process that spawned it, so ownership has to
 * be decided by the port. Two live boxes wedged on this: one answered vision
 * requests from a text-only orphan ("image input is not supported"), the other
 * hung until the completion timeout, and stopping the LLM cleared neither.
 */
test("a llama-server this process did not spawn is reaped by port", async () => {
	const savedPort = process.env.LLM_PORT;
	const server = createServer(() => {});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	try {
		process.env.LLM_PORT = String(port);
		const mod = (await import(
			`../workers/ai-image-video/src/llm-runtime.mjs?t=${Math.random()}`
		)) as typeof import("../workers/ai-image-video/src/llm-runtime.mjs");

		assert.equal(mod.llmAlive(), false, "no child in this process");
		assert.equal(
			await mod.llmPortListening(),
			true,
			"an untracked listener is still an occupied port",
		);

		server.close();
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(await mod.llmPortListening(), false, "refused means free");
		// Nothing to kill, so the reaper must not shell out to pkill.
		assert.equal(await mod.reapForeignLlm(), false);
	} finally {
		server.close();
		if (savedPort === undefined) delete process.env.LLM_PORT;
		else process.env.LLM_PORT = savedPort;
	}
});

test("both start and stop go through the port reaper", () => {
	const runtime = read("workers/ai-image-video/src/llm-runtime.mjs");
	// startLlm must clear the port before spawning, or the replacement cannot
	// bind and every request lands on the orphan instead.
	assert.match(runtime, /await reapForeignLlm\(\);[\s\S]{0,600}child = spawn\(bin/);
	// stopLlm used to return on a null handle, which is why an operator could
	// stop the LLM and still get served by the orphan.
	assert.match(runtime, /if \(!child\) \{\n\t\tawait reapForeignLlm\(\);/);
	assert.match(runtime, /pkill/);
});

test("language jobs without a studio go to the 9B editor", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /isQwen38TextTool\(opts\.tool\)/);
	assert.match(relay, /enqueueForWorker\(supabase, opts, "browser-editor-9b"\)/);
	const social = read("lib/fleet/qwen38-text-job.ts");
	assert.doesNotMatch(social, /niche:\s*"overall"/);
	// The no-speech plan is the shared clip-ideas run since stage 4b; a page runs it.
	assert.match(read("lib/clip/ideas-run.ts"), /planVisionClipsLLM/);
	assert.match(read("packages/actioneditor-editor/services/clip-ideas-browser-run.ts"), /runSpeechlessClipIdeas\(/);
	// The social-copy prepare and save are shared with the page's job route since stage 4b.
	assert.match(read("lib/social/social-job-data.ts"), /socialCopyHintsFromAgent\(/);
	// Neither tool runs on the server any more: the step file answers director questions only.
	assert.doesNotMatch(social, /prepareSocialMetaJob\(|runClipIdeas|defer: true/);
	assert.doesNotMatch(social, /Vision clip ideas stay on the vision box/);
	const clips = read("lib/clip/segment-detection-llm.ts");
	assert.doesNotMatch(clips, /slice\(0, 800\)/);
	assert.match(clips, /transcriptWithPauseMarkers/);
	assert.match(clips, /MIN_WORDS_BETWEEN_MARKERS/);
	assert.match(clips, /sceneLinesForSpan/);
	assert.match(read("lib/clip/quality-pipeline.ts"), /sceneLinesForSpan/);
	assert.match(read("workers/ai-image-video/src/text-llm-job.mjs"), /deferred: true/);
	assert.match(read("app/api/worker/pending/route.ts"), /dropClipsWaitingOnVision/);
	assert.match(read("app/api/worker/pending/route.ts"), /isQwen38TextTool\(tool\)/);
	assert.match(read("lib/pipeline/agent/dispatch.ts"), /__workerOnly: true/);
	assert.match(read("lib/clip/ideas-run.ts"), /timesInsideSpans/);
	assert.match(read("app/api/clip-ideas/offload/route.ts"), /dispatchBrowserJob/);
	assert.match(read("app/api/social-meta/offload/route.ts"), /generate_social_meta/);
	assert.match(read("lib/social/meta-client.ts"), /socialBrowserModelOk/);
	assert.doesNotMatch(read("lib/fleet/scheduler.ts"), /"llm_qwen38"/);
	assert.match(read("app/api/worker/pending/route.ts"), /textJobUsesEditorPage\(j\.tool\)/);
	assert.match(read("app/api/worker/pending/route.ts"), /searchParams.get\("textLlm"\) === "1"/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /params\.set\("textLlm", "1"\)/);
	assert.doesNotMatch(read("lib/fleet/qwen38-text-job.ts"), /words\.length < 20/);
	assert.match(read("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx"), /visionFrames: sceneFrames/);
	assert.doesNotMatch(read("app/api/clip-ideas/offload/route.ts"), /isContainerFallbackEnabled/);
	const bounds = read("lib/clip/boundary-refiner.ts");
	assert.match(bounds, /completeWithSlot/);
	assert.match(bounds, /if \(!llmSlotActive\(\)\)/);
});

test("browser clip and social modules do not import node:async_hooks", async () => {
	assert.doesNotMatch(read("lib/llm/complete-slot.ts"), /from ["']node:async_hooks["']/);
	assert.match(read("lib/llm/complete-slot-node.ts"), /from "node:async_hooks"/);
	assert.match(read("lib/fleet/qwen38-text-job.ts"), /llm\/complete-slot-node/);
	for (const file of [
		"lib/clip/segment-detection-llm.ts",
		"lib/social/meta-llm.ts",
		"lib/clip/quality-pipeline.ts",
		"lib/clip/boundary-refiner.ts",
		"lib/social/meta-client.ts",
	]) {
		assert.doesNotMatch(read(file), /llm\/complete-slot-node|node:async_hooks/);
	}
	const seen: string[] = [];
	await Promise.all([
		runWithLlmComplete(
			async () => "a",
			1,
			async () => {
				await new Promise((resolve) => setImmediate(resolve));
				seen.push(await completeWithSlot(async () => "fallback", "p"));
			},
		),
		runWithLlmComplete(
			async () => "b",
			1,
			async () => {
				await new Promise((resolve) => setImmediate(resolve));
				seen.push(await completeWithSlot(async () => "fallback", "p"));
			},
		),
	]);
	assert.deepEqual(seen.sort(), ["a", "b"]);
});

test("social copy in the browser needs at least a 4B model", () => {
	assert.equal(socialBrowserModelOk("qwen3-0.6b"), false);
	// A retired id is judged as the model that replaced it.
	assert.equal(socialBrowserModelOk("gemma3-270m-it"), false);
	assert.equal(socialBrowserModelOk("qwen3-1.7b"), false);
	assert.equal(socialBrowserModelOk("phi3.5-mini-instruct"), true);
	assert.equal(socialBrowserModelOk("llama3.2-3b-instruct"), true);
	assert.equal(socialBrowserModelOk("Llama-3.2-3B-Instruct-q4f16_1-MLC"), true);
	assert.equal(socialBrowserModelOk("gemma3-4b-it"), true);
	assert.equal(socialBrowserModelOk("qwen3.5-4b"), true);
	assert.equal(socialBrowserModelOk("Qwen3.5-9B-q4f16_1-MLC"), true);
	assert.equal(socialBrowserModelOk("qwen38-27b"), false);
	assert.equal(socialBrowserModelOk(null), false);
});

test("orphan Chrome on a pool profile is killed; tracked profiles and renderers are left", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join: joinPath } = await import("node:path");
	const { killProfileBrowsers } = await import("../workers/ai-image-video/src/chrome-orphans.mjs");
	const proc = mkdtempSync(joinPath(tmpdir(), "proc-"));
	const write = (pid: number, argv: string[]) => {
		mkdirSync(joinPath(proc, String(pid)));
		writeFileSync(joinPath(proc, String(pid), "cmdline"), `${argv.join("\0")}\0`);
	};
	const chrome = "/ms-playwright/chrome-headless-shell";
	write(10, [chrome, "--headless", "--user-data-dir=/data/chrome-profiles/live"]);
	write(11, [chrome, "--headless", "--user-data-dir=/data/chrome-profiles/orphan"]);
	write(12, [chrome, "--type=gpu-process", "--user-data-dir=/data/chrome-profiles/orphan"]);
	write(13, [chrome, "--headless", "--user-data-dir=/tmp/probe-profile"]);
	write(14, ["bash", "-c", "pkill -f user-data-dir=/data/chrome-profiles/orphan"]);
	const killed: number[] = [];
	const out = killProfileBrowsers("/data/chrome-profiles", new Set(["/data/chrome-profiles/live"]), {
		procRoot: proc,
		kill: (pid: number) => killed.push(pid),
	});
	assert.deepEqual(killed, [11]);
	assert.equal(out[0]?.dir, "/data/chrome-profiles/orphan");
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.match(pool, /this\.reapOrphans\(\);\n\t}\n\n\t\/\*\* Kill browsers on a pool profile/);
	assert.match(pool, /close timed out after 15s/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /getGpuMode\(\) !== "comfy"\n\t\) \{\n\t\tpool\.reapOrphans\?\.\(\);/);
});
