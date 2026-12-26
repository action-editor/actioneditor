/**
 * Real-ESRGAN / Video2X sidecar: MCP tool, Clore bake, and size helpers.
 * Do not raise Wan generate size — this is the 2× pass after unload.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { editorTools } from "../lib/mcp/tools/editor";
import { isComfyTool, jobClassFor, requiredMachineFeature } from "../lib/fleet/features";
import { deviceCanHandle, toolDemand } from "../lib/mcp/device-capability-routing";
import { isEditorSessionTool } from "../lib/mcp/editor-session";
import { enrichToolResult, LANDS_ON_CLIP_ARG } from "../lib/mcp/workflow";
import { publicWorkerStatus } from "../lib/fleet/worker-status";
import {
	clampScale,
	DEFAULT_MODEL,
	outputSize,
	parseProbeInfo,
	resolveScale,
	resolveUpscaleModel,
	resolveUpscaleSource,
	stillHasAlpha,
	stillScaleForTrellis,
	TRELLIS_SKIP_LONG,
} from "../workers/ai-image-video/src/upscale-job.mjs";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const upscale = editorTools.find((t) => t.name === "editor_upscale_video");

test("editor_upscale_video is a long-running worker-only tool", () => {
	assert.ok(upscale);
	assert.equal(upscale?.runtime, "browser");
	assert.equal((upscale as { longRunning?: boolean }).longRunning, true);
	assert.ok(upscale?.inputSchema.required?.includes("video"));
	assert.match(String(upscale?.description), /Real-ESRGAN/);
	assert.match(String(upscale?.description), /not by raising generate size/);
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(relay, /editor_upscale_video: editorUpscaleVideo/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /export async function editorUpscaleVideo/);
	assert.match(ops, /claimed by the ComfyUI controller/);
});

test("upscale is always Comfy and never a local GPU", () => {
	assert.equal(isComfyTool("editor_upscale_video"), true);
	assert.equal(requiredMachineFeature("editor_upscale_video", []), "comfy_upscale");
	assert.equal(jobClassFor("editor_upscale_video", {}, []), "comfy_interactive");
	assert.equal(deviceCanHandle("gpu", { webgpu: true }, "editor_upscale_video"), false);
	assert.equal(toolDemand("editor_upscale_video"), "gpu");
	assert.equal(isEditorSessionTool("editor_upscale_video"), false);
	assert.match(read("lib/mcp/fallback-policy.ts"), /editor_upscale_video/);
});

test("scale helpers: default 2, clamp 4 when the long side would exceed 3840", () => {
	assert.equal(resolveScale(undefined), 2);
	assert.equal(resolveScale(2), 2);
	assert.equal(resolveScale(4), 4);
	assert.equal(resolveScale(3), 2);
	assert.equal(clampScale(832, 480, 2), 2);
	assert.equal(clampScale(832, 480, 4), 4);
	assert.equal(clampScale(1920, 1080, 4), 2);
	assert.deepEqual(outputSize(832, 480, 2), { width: 1664, height: 960 });
	assert.equal(resolveUpscaleModel("x4plus", 4), "realesrgan-x4plus");
	assert.equal(resolveUpscaleModel("x4plus", 2), DEFAULT_MODEL);
	assert.equal(resolveUpscaleModel("animevideov3", 2), DEFAULT_MODEL);
	assert.equal(resolveUpscaleSource({ video: "https://ex.test/a.mp4" }).still, false);
	assert.equal(resolveUpscaleSource({ video: "https://ex.test/a.png" }).still, true);
	assert.throws(() => resolveUpscaleSource({}), /video/);
	assert.throws(() => clampScale(4000, 3000, 2), /too large/);
});

test("ffprobe parse reads width, fps, and audio", () => {
	const info = parseProbeInfo({
		streams: [
			{ codec_type: "video", width: 832, height: 480, r_frame_rate: "16/1" },
			{ codec_type: "audio" },
		],
		format: { duration: "5.0" },
	});
	assert.equal(info.width, 832);
	assert.equal(info.height, 480);
	assert.equal(info.fps, 16);
	assert.equal(info.hasAudio, true);
	assert.equal(info.duration, 5);
});

test("a still with alpha is flattened to rgb24 before Real-ESRGAN", () => {
	// Qwen compose writes rgba plates; the animevideov3 x2 model smears them (2026-11-05).
	assert.equal(parseProbeInfo({ streams: [{ codec_type: "video", width: 4, height: 2, pix_fmt: "rgba" }] }).pixFmt, "rgba");
	for (const f of ["rgba", "bgra", "argb", "ya8", "yuva420p", "gbrap", "pal8"]) assert.equal(stillHasAlpha(f), true, f);
	for (const f of ["rgb24", "bgr24", "yuv420p", "gray", "yuvj444p", ""]) assert.equal(stillHasAlpha(f), false, f);
	const src = read("workers/ai-image-video/src/upscale-job.mjs");
	const still = src.slice(src.indexOf("export async function upscaleStillBytes"), src.indexOf("async function upscalePath"));
	assert.match(still, /if \(stillHasAlpha\(probe\.pixFmt\)\)/);
	assert.match(still, /"-pix_fmt", "rgb24", source/);
	assert.match(still, /await upscalePath\(source, output, model, wanted\)/);
});

test("controller dispatches upscale and frees Comfy first", () => {
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /runUpscaleJob/);
	assert.match(controller, /editor_upscale_video/);
	assert.match(controller, /freeComfy/);
	assert.ok(
		/finally \{[\s\S]{0,400}freeComfy\(\)[\s\S]{0,400}switchToIdle/.test(
			controller,
		),
		"a finished or failed still/compose job unlocks Comfy instead of leaving gpuMode=comfy",
	);
	const jobs = read("workers/ai-image-video/src/upscale-job.mjs");
	assert.match(jobs, /freeComfy/);
	assert.match(jobs, /realesrgan-ncnn-vulkan|upscaleBinPath/);
	assert.doesNotMatch(jobs, /832\s*\*\s*1\.5|1280,\s*720/);
});

test("Clore bake installs the sidecar above COPY src", () => {
	const df = read("workers/ai-image-video/Dockerfile");
	assert.match(df, /install-upscale\.sh/);
	const directives = df.replace(/^\s*#.*$/gm, "");
	assert.ok(
		directives.indexOf("bash scripts/install-upscale.sh") <
			directives.indexOf("COPY src ./src"),
		"upscale bake must sit above COPY src so JS edits do not rebuild the zip",
	);
	const install = read("workers/ai-image-video/scripts/install-upscale.sh");
	assert.match(install, /INCLUDE_COMFY!=1/);
	assert.match(install, /realesrgan-ncnn-vulkan-20220424-ubuntu\.zip/);
	assert.match(install, /realesr-animevideov3-x2/);
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(plan, /realesrgan-ncnn/);
	assert.match(plan, /editor_upscale_video/);
	assert.match(plan, /BUNDLE_FEATURE[\s\S]*realesrgan/);
	assert.match(read("workers/ai-image-video/scripts/fetch-comfy-weights.mjs"), /install-upscale\.sh/);
});

test("upscale waits for no 14B bundle", async () => {
	const { bundlesForComfyJob } = await import(
		"../workers/ai-image-video/src/comfy-bundle-status.mjs"
	);
	assert.deepEqual(bundlesForComfyJob({ tool: "editor_upscale_video" }), []);
});

test("probe and readyz report comfy_upscale from disk", () => {
	const probe = read("workers/ai-image-video/src/capability-probe.mjs");
	assert.match(probe, /comfy_upscale/);
	assert.match(probe, /upscaleBinariesPresent/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /upscaleBinariesPresent/);
	const row = publicWorkerStatus(
		{
			instanceId: "clore-1",
			provider: "clore",
			status: "ready",
			enabled: true,
			gpuMode: "idle",
			gpuModel: "RTX 3090 Ti",
			vramGb: 24,
			imageTag: "clore-sha-test",
			lastSeenAt: 1,
			livestreamMode: "off",
			features: { comfy_upscale: "pass" },
		},
		null,
	);
	const feat = row.features.find((f) => f.id === "comfy_upscale");
	assert.equal(feat?.state, "enabled");
	assert.equal(feat?.bundle, "realesrgan");
});

test("stillScaleForTrellis 4× small stills, 2× when 4× would exceed 4K, skip large", () => {
	assert.equal(stillScaleForTrellis(512, 768), 4);
	assert.equal(stillScaleForTrellis(1024, 1024), 2);
	assert.equal(stillScaleForTrellis(1536, 2048), null);
	assert.equal(stillScaleForTrellis(1920, 1080), null);
	assert.equal(TRELLIS_SKIP_LONG, 1536);
});

test("animate_scene nextStep offers upscale; upscale nextStep places the clip", () => {
	const scene = enrichToolResult("editor_animate_scene", {
		ok: true,
		url: "https://example.com/scene.mp4",
		mode: "i2v",
	});
	const sceneNext = scene.nextStep as {
		alternatives?: Array<{ tool?: string; args?: { video?: string } }>;
		remaining?: string;
	};
	assert.match(String(sceneNext.remaining), /editor_upscale_video/);
	assert.equal(sceneNext.alternatives?.[0]?.tool, "editor_upscale_video");
	assert.equal(sceneNext.alternatives?.[0]?.args?.video, "https://example.com/scene.mp4");
	// Made for a clip of the open edit, it goes there by itself: adding its url would put it there twice.
	const placed = enrichToolResult("editor_animate_scene", { ok: true, url: "https://example.com/scene.mp4", mode: "i2v", nextStep: scene.nextStep }, { [LANDS_ON_CLIP_ARG]: true });
	const placedNext = placed.nextStep as { tool?: string; label?: string };
	assert.equal(placedNext.tool, "editor_state");
	assert.match(String(placedNext.label), /by itself/);
	assert.equal(placed.url, "https://example.com/scene.mp4", "the address is still in the answer");
	const up = enrichToolResult("editor_upscale_video", {
		ok: true,
		url: "https://example.com/up.mp4",
		width: 1664,
		height: 960,
		scale: 2,
	});
	const upNext = up.nextStep as { tool?: string; args?: { src?: string } };
	assert.equal(upNext.tool, "editor_add_media");
	// editor_add_media takes `src`; a hint that said `url` was rejected.
	assert.equal(upNext.args?.src, "https://example.com/up.mp4");
});
