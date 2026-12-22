import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { extractJpegFrameArgs } from "../workers/ai-image-video/src/ffmpeg-media.mjs";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("FFmpeg argv includes -ss for a mid-clip time", () => {
	const args = extractJpegFrameArgs("/tmp/in.mp4", "/tmp/out.jpg", { ss: 4.5 });
	assert.ok(args.includes("-ss"));
	assert.equal(args[args.indexOf("-ss") + 1], "4.5");
});

test("completeLlm builds image_url parts for layout only", () => {
	const src = read("workers/ai-image-video/src/llm-runtime.mjs");
	assert.match(src, /type: "image_url"/);
	assert.match(src, /data:\$\{mime\};base64/);
	assert.match(src, /--mmproj/);
	assert.match(src, /Qwen3VL-8B-Instruct-Q4_K_M/);
	assert.match(src, /mmproj-Qwen3VL-8B-Instruct-F16/);
	assert.match(src, /llmVisionModelPath/);
	assert.match(src, /"--reasoning",\s*"auto"/);
	assert.match(src, /enable_thinking: opts\.thinking === true/);
	assert.match(src, /describeLlmFetchError/);
	assert.match(src, /wantMmproj === startedWithMmproj/);
	assert.match(src, /isLlmLoadingResponse/);
	assert.match(src, /\$\{llmOrigin\(\)\}\/health/);
	assert.doesNotMatch(
		src.slice(src.indexOf("export async function waitForLlm")),
		/\/v1\/models/,
		"waitForLlm must not treat /v1/models 200 as ready — that races the GGUF load",
	);
	assert.match(
		src,
		/else if \(!\(await waitForLlm\(\)\)\)/,
		"completeLlm must wait when llama is alive but still loading (sidecar waitReady:false)",
	);
	assert.match(
		src,
		/const completeTimeoutMs = 180_000/,
		"Qwen3-VL 8B completions share the 180s budget",
	);
	assert.match(src, /from "node:http"/);
	assert.match(
		src,
		/UND_ERR_HEADERS_TIMEOUT/,
		"completions must not use undici fetch — llama holds headers until generation ends",
	);
});

test("onnxruntime-node is a worker dependency; GGUF is not baked", () => {
	const pkg = JSON.parse(read("workers/ai-image-video/package.json")) as {
		dependencies: Record<string, string>;
	};
	assert.ok(pkg.dependencies["onnxruntime-node"]);
	const df = read("workers/ai-image-video/Dockerfile");
	assert.doesNotMatch(df, /Qwen3\.8-27B-Q4_K_M\.gguf/);
	assert.doesNotMatch(df, /Qwen3VL-8B-Instruct-Q4_K_M\.gguf/);
	assert.doesNotMatch(df, /mmproj-Qwen3VL-8B-Instruct-F16\.gguf/);
});

test("stills are gated before any Storage PUT", () => {
	const still = read("workers/ai-image-video/src/still-job.mjs");
	assert.match(still, /gateGeneratedBatch/);
	assert.ok(
		still.indexOf("gateGeneratedBatch") < still.lastIndexOf("return {"),
		"The still runner gates before it returns keepers",
	);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	const comfyGate = controller.slice(
		controller.indexOf('if (job.tool === "editor_generate_image"'),
	);
	assert.ok(
		comfyGate.indexOf("runStillJob") < comfyGate.indexOf("uploadStillKeepers"),
		"Comfy stills must be gated before they are uploaded",
	);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /\/control\/nudenet/);
	// A tab draws no still (its engine was removed 2026-11-21), so it has none
	// to gate: the tool is refused there and every still comes from the box path above.
	const chrome = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(
		chrome,
		/export async function editorGenerateImage\([^)]*\): Promise<Record<string, unknown>> \{\s*throw new Error\(IMAGE_GENERATION_NOT_IN_TAB\);\s*\}/,
	);
	assert.doesNotMatch(chrome, /gateChromeStill|__nudenetGate|\/api\/editor\/gate-image/);
});

test("media_understand is a vision sidecar next to QC", () => {
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /media_understand/);
	// The six vision tools run through one dispatcher the Salad vision server shares.
	assert.match(controller, /runVisionTool\(job, \{/);
	const dispatch = read("workers/ai-image-video/src/vision-dispatch.mjs");
	assert.match(dispatch, /runVisionUnderstand/);
	const vision = read("workers/ai-image-video/src/vision-job.mjs");
	assert.match(vision, /completeLlm/);
	assert.match(vision, /prefetch qwen3vl-8b first/);
	assert.match(vision, /AbortSignal\.timeout\(60_000\)/);
	assert.match(vision, /VISION_LONG_SIDE = 768/);
	assert.doesNotMatch(
		vision,
		/scaleJpegLongSide\([^,]+,\s*1280\)/,
		"1280px stills overran the 8-minute vision completion budget",
	);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /media_understand/);
	const features = read("lib/fleet/features.ts");
	assert.match(features, /media_understand: "llm_qwen38_vision"/);
	assert.match(features, /source_index_vision: "vision_index"/);
	assert.match(features, /tool === "source_index_vision"/);
	const index = read("lib/mcp/tools/source-vision.ts");
	assert.match(index, /name: "source_index_vision"/);
	assert.match(index, /Not media_understand/);
	const controllerIdx = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controllerIdx, /source_index_vision/);
	assert.match(read("workers/ai-image-video/src/vision-dispatch.mjs"), /runVisionIndex/);
});

test("MCP nextStep wires QC before approve", () => {
	const wf = read("lib/mcp/workflow.ts");
	assert.match(wf, /queue_qc_render/);
	assert.match(wf, /editor_animate_scene/);
	const queue = read("lib/mcp/tools/queue.ts");
	assert.match(queue, /name: "queue_qc_render"/);
	const editor = readSource("lib/mcp/tools/editor.ts");
	assert.match(editor, /name: "editor_compare_media"/);
	assert.match(editor, /enum: \["chrome", "comfy", \.\.\.ACCOUNT_PROVIDER_IDS\]/);
});
