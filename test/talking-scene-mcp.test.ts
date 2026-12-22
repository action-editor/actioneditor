/**
 * editor_animate_scene + mesh return fields are declared, relayed, and Comfy-only.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	isComfyTool,
	jobClassFor,
	requiredMachineFeature,
} from "../lib/fleet/features";
import {
	deviceCanHandle,
	toolDemand,
} from "../lib/mcp/device-capability-routing";
import { avatarTools } from "../lib/mcp/tools/avatars";
import { editorTools } from "../lib/mcp/tools/editor";
import { enrichToolResult } from "../lib/mcp/workflow";
import { applyWorkflowInputs } from "../workers/ai-image-video/src/comfy-runtime.mjs";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const mesh = editorTools.find((t) => t.name === "editor_generate_mesh");
const scene = editorTools.find((t) => t.name === "editor_animate_scene");

test("pipeline_generate_ai_content queues Wan from the server", () => {
	const tool = avatarTools.find((t) => t.name === "pipeline_generate_ai_content");
	assert.equal(tool?.runtime, "server");
	assert.equal(typeof tool?.handler, "function");
	assert.match(tool?.description ?? "", /Clore/);
	assert.equal(isComfyTool("pipeline_generate_ai_content"), false);
	assert.equal(isComfyTool("editor_animate_scene"), true);
});

test("editor_animate_scene is a long-running browser tool with a relay handler", () => {
	assert.ok(scene);
	assert.equal(scene?.runtime, "browser");
	assert.equal((scene as { longRunning?: boolean }).longRunning, true);
	assert.ok(
		(scene?.inputSchema.properties as { image?: unknown })?.image,
		"image is declared (required for I2V; omitted for T2V)",
	);
	assert.ok(!scene?.inputSchema.required?.includes("image"));
	assert.deepEqual(
		(scene?.inputSchema.properties as { bed?: { enum?: string[] } })?.bed?.enum,
		["auto", "birds", "water", "waves", "rain", "street", "room", "none"],
	);
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(relay, /editor_animate_scene: editorAnimateScene/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /export async function editorAnimateScene/);
	assert.match(ops, /claimed by the ComfyUI controller/);
});

test("mesh result advertises visemeMorphs, rigged, animations", () => {
	const props = (
		mesh?.outputSchema as {
			anyOf?: Array<{ properties?: Record<string, unknown> }>;
		}
	)?.anyOf?.[0]?.properties;
	assert.ok(props?.visemeMorphs);
	assert.ok(props?.faceMorphs);
	assert.ok(props?.rigged);
	assert.ok(props?.animations);
	assert.match(String(mesh?.description), /aa\/ih\/ou\/ee\/oh/);
	assert.match(String(mesh?.description), /jawOpen/);
	assert.match(String(mesh?.description), /Mixamo/);
	assert.match(String(mesh?.description), /TRELLIS/);
	assert.doesNotMatch(String(mesh?.description), /Hunyuan3D Mini, then/);
});

test("scene and mesh are always Comfy, never a local GPU", () => {
	assert.equal(isComfyTool("editor_animate_scene"), true);
	assert.equal(isComfyTool("editor_generate_mesh"), true);
	assert.equal(isComfyTool("editor_generate_product_mesh"), true);
	assert.equal(requiredMachineFeature("editor_animate_scene", []), "comfy_i2v");
	assert.equal(
		requiredMachineFeature("editor_generate_mesh", []),
		"comfy_trellis",
	);
	assert.equal(
		requiredMachineFeature("editor_generate_product_mesh", []),
		"comfy_trellis",
	);
	assert.equal(
		jobClassFor("editor_animate_scene", {}, []),
		"comfy_interactive",
	);
	assert.equal(
		deviceCanHandle("gpu", { webgpu: true }, "editor_animate_scene"),
		false,
	);
	assert.equal(toolDemand("editor_animate_scene"), "gpu");
});

test("talking input names include job identity so Comfy cannot reuse scene.mp4", async () => {
	const { talkingInputNames } = await import(
		"../workers/ai-image-video/src/comfy-jobs.mjs"
	);
	const a = talkingInputNames("job-aaa");
	const b = talkingInputNames("job-bbb");
	assert.equal(a.video, "scene-job-aaa.mp4");
	assert.equal(a.audio, "speech-job-aaa.wav");
	assert.notEqual(a.video, b.video);
	assert.notEqual(a.audio, b.audio);
	const src = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(src, /talkingInputNames\(job\.jobId/);
	assert.match(src, /freeComfy/);
	assert.match(src, /args\.videoUrl/);
	assert.match(src, /videoUrl returned no bytes/);
	assert.doesNotMatch(src, /writeComfyInput\("scene\.mp4"/);
	assert.doesNotMatch(src, /writeComfyInput\("speech\.wav"/);
});

test("stillHoldMp4 scales and even-pads so yuv420p accepts odd or huge stills", async (t) => {
	const src = read("workers/ai-image-video/src/ffmpeg-media.mjs");
	assert.match(src, /force_original_aspect_ratio=decrease/);
	assert.match(src, /trunc\(iw\/2\)\*2/);
	assert.match(src, /trunc\(ih\/2\)\*2/);
	assert.match(src, /stream_loop/);
	const { stillHoldMp4 } = await import("../workers/ai-image-video/src/ffmpeg-media.mjs");
	const { spawnSync } = await import("node:child_process");
	// The workers encode H.264 on the GPU (h264_nvenc); without a working one
	// here only the filter above is checked.
	const nvenc = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=s=256x256:d=0.1", "-frames:v", "1", "-c:v", "h264_nvenc", "-f", "null", "-"]);
	if (nvenc.status !== 0) {
		t.skip("no working h264_nvenc on this machine");
		return;
	}
	const { mkdtemp, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = await mkdtemp(join(tmpdir(), "odd-still-"));
	const odd = join(dir, "odd.png");
	try {
		const made = spawnSync(
			"ffmpeg",
			[
				"-y",
				"-f",
				"lavfi",
				"-i",
				"color=c=red:s=641x479",
				"-frames:v",
				"1",
				odd,
			],
			{ encoding: "utf8" },
		);
		assert.equal(
			made.status,
			0,
			made.error ? String(made.error) : made.stderr?.slice(-200),
		);
		const bytes = await stillHoldMp4(await readFile(odd), 1, 16);
		assert.ok(bytes.byteLength > 1000);
		const mp4 = join(dir, "hold.mp4");
		const { writeFile } = await import("node:fs/promises");
		await writeFile(mp4, bytes);
		const probe = spawnSync(
			"ffprobe",
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-show_entries",
				"stream=width,height",
				"-of",
				"csv=p=0",
				mp4,
			],
			{ encoding: "utf8" },
		);
		const [w, h] = String(probe.stdout).trim().split(",").map(Number);
		assert.equal(w % 2, 0);
		assert.equal(h % 2, 0);
		assert.ok(w <= 1920 && h <= 1920);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

test("Comfy prompt errors expose exception_message, not [object Object]", async () => {
	const { formatComfyStatus } = await import(
		"../workers/ai-image-video/src/comfy-runtime.mjs"
	);
	assert.equal(
		formatComfyStatus([
			["execution_error", { exception_message: "Face not detected" }],
			["execution_error", { exception_message: "no face" }],
			["execution_error", { exception_message: "face models not on the box yet" }],
		]),
		"Face not detected; no face; face models not on the box yet",
	);
	assert.doesNotMatch(
		formatComfyStatus([["execution_error", { exception_message: "no face" }]]),
		/\[object Object\]/,
	);
});

test("MuseTalk is gone: no sidecar, no compositor, no node, no workflow, no bundle (2026-12-03, HDTF)", () => {
	for (const gone of [
		"workers/ai-image-video/src/musetalk-job.mjs",
		"workers/ai-image-video/scripts/musetalk-run.py",
		"workers/ai-image-video/scripts/install-musetalk.sh",
		"workers/ai-image-video/scripts/overlay-talking-track.py",
		"workers/ai-image-video/comfy/workflows/talking_scene.json",
	]) {
		assert.ok(!existsSync(join(ROOT, gone)), gone);
	}
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.doesNotMatch(jobs, /runMuseTalkSidecar|musetalkRunScript|compositeTalkingOntoWide|name: "talking_scene"/);
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.doesNotMatch(nodes, /TalkingHeadRun|_run_musetalk_sidecar/);
	assert.doesNotMatch(read("workers/ai-image-video/src/comfy-runtime.mjs"), /talking_scene: \{/);
	assert.doesNotMatch(read("workers/ai-image-video/scripts/install-comfy.sh"), /install-musetalk/);
	assert.match(read("workers/ai-image-video/scripts/install-comfy.sh"), /install-face-venv\.sh/);
	// face-box.py keeps its own small venv, with the old MuseTalk venv as a fallback on older images.
	assert.match(read("workers/ai-image-video/src/face-box.mjs"), /\["\/opt\/face-venv\/bin\/python", "\/opt\/musetalk-venv\/bin\/python"\]/);
	const restricted = read("third-party/restricted-models.json");
	assert.match(restricted, /"\^TMElyralab\/MuseTalk\/"/);
});

test("i2v locked graph maps durationSec onto ImageToVideo", () => {
	const graph = JSON.parse(read("workers/ai-image-video/comfy/workflows/i2v.json"));
	applyWorkflowInputs("i2v", graph, {
		motionPrompt: "walk past shops",
		durationSec: 4,
		fps: 16,
		quality: "fast",
	});
	assert.equal(graph["2"].inputs.motion_prompt, "walk past shops");
	assert.equal(graph["2"].inputs.duration_sec, 4);
	assert.equal(graph["2"].inputs.quality, "fast");
	assert.equal(graph["2"].class_type, "ImageToVideo");
	applyWorkflowInputs("i2v", graph, {
		backend: "t2v",
		framing: "close",
		fps: 24,
	});
	assert.equal(graph["2"].inputs.backend, "t2v");
	assert.equal(graph["2"].inputs.framing, "close");
	assert.equal(graph["2"].inputs.fps, 24);
	assert.equal(graph["1"], undefined);
	assert.equal(graph["2"].inputs.image, undefined);
	applyWorkflowInputs("i2v", graph, {
		ratio: "9:16",
		orientation: "portrait",
		width: 480,
		height: 832,
	});
	assert.equal(graph["2"].inputs.ratio, "9:16");
	assert.equal(graph["2"].inputs.orientation, "portrait");
	assert.equal(graph["2"].inputs.width, 480);
	assert.equal(graph["2"].inputs.height, 832);
	applyWorkflowInputs("i2v", graph, { endImage: "end.png" });
	assert.equal(graph["4"].class_type, "LoadImage");
	assert.equal(graph["4"].inputs.image, "end.png");
	assert.deepEqual(graph["2"].inputs.end_image, ["4", 0]);
	assert.equal(graph["3"].class_type, "OpenReelSaveVideo");
	assert.equal(graph["3"].inputs.images[0], "2");
	assert.equal(graph["3"].inputs.fps, 24);
});

test("t2v locked graph drops LoadImage when there is no still", () => {
	const graph = JSON.parse(read("workers/ai-image-video/comfy/workflows/i2v.json"));
	applyWorkflowInputs("i2v", graph, {
		backend: "t2v",
		motionPrompt: "Times Square New York City mid day.",
		durationSec: 5,
		fps: 16,
	});
	assert.equal(graph["1"], undefined);
	assert.equal(graph["2"].inputs.image, undefined);
	assert.equal(graph["2"].inputs.backend, "t2v");
	assert.equal(
		graph["2"].inputs.motion_prompt,
		"Times Square New York City mid day.",
	);

	const t2vWithStill = JSON.parse(
		read("workers/ai-image-video/comfy/workflows/i2v.json"),
	);
	applyWorkflowInputs("i2v", t2vWithStill, {
		backend: "t2v",
		image: "input.png",
		motionPrompt: "a city street",
	});
	assert.equal(t2vWithStill["1"], undefined);
	assert.equal(t2vWithStill["2"].inputs.image, undefined);

	const i2v = JSON.parse(read("workers/ai-image-video/comfy/workflows/i2v.json"));
	applyWorkflowInputs("i2v", i2v, { image: "input.png", backend: "auto" });
	assert.equal(i2v["1"].class_type, "LoadImage");
	assert.equal(i2v["1"].inputs.image, "input.png");
	assert.deepEqual(i2v["2"].inputs.image, ["1", 0]);
	assert.match(
		read("workers/ai-image-video/src/comfy-runtime.mjs"),
		/detachT2vLoadImage/,
	);
});

test("ImageToVideo runs Wan 1.3B I2V instead of repeating the still", () => {
	const nodes = read(
		"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
	);
	assert.match(nodes, /WanVideoImageToVideoEncode/);
	assert.match(nodes, /WanVideoSampler/);
	assert.match(nodes, /_ensure_wan_weights/);
	assert.match(nodes, /WAN_I2V14_FILES/);
	assert.match(nodes, /WAN_T2V14_FILES/);
	assert.match(nodes, /wan2.2_i2v_high_noise_14B_fp8_scaled/);
	assert.match(nodes, /wan2.2_t2v_high_noise_14B_fp8_scaled/);
	assert.doesNotMatch(nodes, /wan2.1_fun_inp_1.3B_bf16/);
	assert.match(nodes, /WanVideoEmptyEmbeds/);
	assert.match(nodes, /_sample_i2v14/);
	assert.match(nodes, /_sample_t2v14/);
	assert.match(nodes, /_run_wan_t2v/);
	assert.match(nodes, /\["i2v", "high", "14"\]/);
	assert.match(nodes, /\["t2v", "high", "14"\]/);
	assert.doesNotMatch(nodes, /_layout_start_left/);
	assert.match(nodes, /_layout_end_frame/);
	// Wan 2.2 A14B has no image cross-attention: no CLIP vision pass.
	assert.doesNotMatch(nodes, /_clip_embeds\(maps/);
	assert.match(nodes, /end_image/);
	assert.doesNotMatch(nodes, /HunyuanVideo15ImageToVideo|_run_hv15_i2v/);
	assert.match(nodes, /_resolve_scene_size/);
	assert.match(nodes, /_cover_resize/);
	assert.match(nodes, /SCENE_PRESETS/);
	assert.match(
		nodes,
		/class ImageToVideo:[\s\S]*?"required": \{\s*"motion_prompt"/,
	);
	assert.match(
		nodes,
		/class ImageToVideo:[\s\S]*?"optional": \{\s*"image": \("IMAGE",\)/,
	);
	assert.match(nodes, /if \(not t2v\) and image is not None/);
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(jobs, /stillFromContinueFrom/);
	assert.match(jobs, /WAN_MOTION_MAX_SEC/);
	assert.match(jobs, /placeSpeechInClip/);
	assert.match(jobs, /trimLeadingSilence/);
	assert.match(jobs, /STYLIZED_TALKING_SUFFIX/);
	assert.match(jobs, /speechStartSec/);
	assert.match(jobs, /mixWavs/);
	assert.match(jobs, /startSec/);
	assert.match(jobs, /castHasSpeech/);
	assert.match(jobs, /wanQualityForSpeech/);
	assert.match(
		jobs,
		/renderQuality = wanQualityForSpeech\(hasSpeech, args\.quality\)/,
	);
	// The tier and seed the job actually ran with are echoed back so the take
	// can be reproduced.
	// The speaking plate is drawn at the tier's quality and the caller's seed first.
	assert.ok(jobs.includes("inputs: { ...args, motionPrompt, durationSec, fps, quality: renderQuality, seed, ...(extra ?? {}) },"));
	assert.ok(jobs.includes("let take = await drawAt(renderSeed);"));
	assert.match(jobs, /generationParams: \{/);
	// A box that quietly lost faster-whisper still renders, so the timing source
	// has to ride along in the result instead of only in worker stderr.
	assert.match(jobs, /visemeSource: speech\.visemeSource/);
	assert.match(jobs, /\["energy", "whisper", "kokoro"\]\.find/);

	// controller.mjs rebuilds the scene result field by field before it is
	// written to mcp_jobs.result, so anything runSceneJob returns and the
	// controller does not name never reaches the database. persist-generated
	// only sees what lands there, which is how seed and generationParams got
	// written by the worker, reported as working, and stored nowhere.
	// A still drawn for every hop (endAnchor) lost on build, motion and time, and
	// under klein came back bare-legged (job 934ff30c): the argument is not read.
	assert.match(jobs, /ANCHOR_STRONG_SAMPLER = \{ steps: 20, cfg: 4 \}/);
	assert.doesNotMatch(jobs, /args\.endAnchor/);
	assert.doesNotMatch(jobs, /buildChainAnchorStill\(/);
	// klein is distilled: the strong sampler's extra steps are honored up to
	// a cap, and its CFG is never read (CFG 4 burns a distilled model).
	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /export const KLEIN_MAX_STEPS = 8;/);
	assert.match(runtime, /graph\["14"\]\.inputs\.steps = Math\.min\(KLEIN_MAX_STEPS/);

	// The builder moved to scene-result.mjs (one for the box's controller and the desktop's job host).
	const controller = read("workers/ai-image-video/src/scene-result.mjs");
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /const result = await sceneResult\(produced, \{/);
	for (const field of ["seed", "generationParams"]) {
		assert.match(
			controller,
			new RegExp(`produced\\.${field}`),
			`runSceneJob returns ${field}; controller.mjs must forward it or it is dropped`,
		);
	}
	assert.match(jobs, /if \(hasSpeech\) \{/);
	assert.match(nodes, /_wan_quality_steps/);
	assert.match(nodes, /quality": \("STRING"/);
	const lastAt = jobs.indexOf('extractJpegFrame(videoBytes, { from: "end" })');
	const muxAt = jobs.indexOf("muxVideoAudio(videoBytes, audio)");
	assert.ok(lastAt > 0 && muxAt > lastAt, "last frame must be taken before mux");
	const ffmpeg = read("workers/ai-image-video/src/ffmpeg-media.mjs");
	assert.match(ffmpeg, /-update/);
	const muxFn = ffmpeg.slice(
		ffmpeg.indexOf("export async function muxVideoAudio"),
		ffmpeg.indexOf("export function shouldSkipWan"),
	);
	assert.doesNotMatch(muxFn, /stream_loop/);
	assert.doesNotMatch(nodes, /LTXVImgToVideo/);
	assert.doesNotMatch(nodes, /_run_ltx_i2v/);
	assert.doesNotMatch(nodes, /_load_ltx_clip/);
	assert.match(nodes, /OpenReelSaveVideo/);
	assert.doesNotMatch(nodes, /TalkingHeadRun/);
	assert.doesNotMatch(nodes, /LatentSync/);
	assert.doesNotMatch(nodes, /"SaveVideo": SaveVideo/);
	assert.doesNotMatch(nodes, /Repeat the still/);
	const stackPlan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(stackPlan, /Wan-AI\/Wan2\.2-I2V-A14B/);
	assert.match(stackPlan, /models_t5_umt5-xxl-enc-bf16\.pth/);
	const probe = read("workers/ai-image-video/src/capability-probe.mjs");
	assert.match(probe, /WanVideoModelLoader/);
	assert.match(probe, /bundleReady\("wan-i2v-14b"\)/);
	assert.doesNotMatch(probe, /runLockedWorkflow\(\{ name: "i2v" \}\)/);
});

test("script without cast becomes a one-person speaker; walk is the default motion", async () => {
	const {
		normalizeCast,
		defaultMotionPrompt,
		castHasSpeech,
		wanQualityForSpeech,
		DEFAULT_WALK_PROMPT,
		SPEAKING_IDLE_PROMPT,
		motionPromptForSpeech,
		TALKING_PLATE_SUFFIX,
		STYLIZED_TALKING_SUFFIX,
	} = await import("../workers/ai-image-video/src/comfy-jobs.mjs");
	assert.equal(castHasSpeech([]), false);
	assert.equal(castHasSpeech([{ name: "a", lines: [] }]), false);
	assert.equal(castHasSpeech([{ name: "a", lines: ["Hi"] }]), true);
	assert.equal(wanQualityForSpeech(false), "fast");
	assert.equal(wanQualityForSpeech(true), "full");
	assert.equal(wanQualityForSpeech(true, "fast"), "fast");
	assert.equal(wanQualityForSpeech(false, "full"), "full");
	// draft/standard/final are the current names; fast/full still pass through.
	assert.equal(wanQualityForSpeech(true, "draft"), "draft");
	assert.equal(wanQualityForSpeech(false, "standard"), "standard");
	assert.equal(wanQualityForSpeech(false, "final"), "final");
	assert.equal(wanQualityForSpeech(true, "FINAL"), "final");
	assert.equal(wanQualityForSpeech(true, "nonsense"), "full");
	assert.match(SPEAKING_IDLE_PROMPT, /head and shoulders/);
	assert.match(SPEAKING_IDLE_PROMPT, /mouth closed/);
	const cast = normalizeCast({
		script: "Hello, shops.",
		voiceId: "af_heart",
	});
	assert.equal(cast.length, 1);
	assert.equal(cast[0].name, "character");
	assert.deepEqual(cast[0].lines, ["Hello, shops."]);
	assert.equal(cast[0].voiceId, "af_heart");
	const cloned = normalizeCast({
		script: "Hi.",
		voiceId: "clone:abc",
		referenceAudioUrl: "https://example.com/ref.wav",
	});
	assert.equal(cloned[0].referenceAudioUrl, "https://example.com/ref.wav");
	assert.equal(defaultMotionPrompt({}), DEFAULT_WALK_PROMPT);
	assert.equal(defaultMotionPrompt({ closeUp: true }), "");
	assert.equal(defaultMotionPrompt({ motionPrompt: "wave" }), "wave");

	// A caller-supplied motion_prompt replaces DEFAULT_WALK_PROMPT rather than
	// extending it, and the pipeline always supplies one — so the body-volume
	// clause living only in that default meant it was never applied to a real
	// render, and a heavy character slimmed toward the model's prior mid-take.
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(nodes, /def _with_body_lock/);
	assert.match(nodes, /BODY_LOCK_SUFFIX = /);
	const bodyLockAt = [
		...nodes.matchAll(/prompt = _with_body_lock\(|prompt = _with_body_lock\b/g),
	].length;
	assert.equal(
		bodyLockAt,
		3,
		"i2v, s2v and the Wan 5B with a start picture are image-conditioned and need the clause",
	);
	// The 5B also makes text-only video: the clause only when it has a start picture.
	const wan5b = nodes.slice(nodes.indexOf("def _run_wan_ti2v_5b("), nodes.indexOf("Wan22ImageToVideoLatent\"], **latent_args"));
	assert.match(wan5b, /if image is not None:\n\t\tprompt = _with_body_lock\(prompt\)/);
	// t2v invents the body, so there is nothing to hold on to and the clause
	// would just bias every generated physique the same way.
	const t2v = nodes.slice(
		nodes.indexOf("def _run_wan_t2v("),
		nodes.indexOf("def _want_5b("),
	);
	assert.ok(t2v.length > 0);
	assert.doesNotMatch(t2v, /_with_body_lock/);
	// The lesson from af2d402c: body terms in the negative pull toward average.
	const neg = nodes.slice(nodes.indexOf("WAN_NEG"), nodes.indexOf("WAN_NEG") + 900);
	assert.doesNotMatch(neg, /body proportions|body size|weight/);
	const talking = motionPromptForSpeech(
		"Man talking energetically to the camera, natural hand gestures",
		true,
	);
	assert.match(talking, /mouth closed/);
	assert.doesNotMatch(talking, /\btalking\b/);
	assert.match(talking, /hand gestures/);
	assert.doesNotMatch(talking, /hands rest/);
	const idleTalk = motionPromptForSpeech("Use the character as is.", true);
	assert.match(idleTalk, /mouth closed/);
	assert.match(idleTalk, /arms relaxed/);
	// Negated face words read as a request to Wan: b8f38450 raised her hands
	// to her mouth in 3 of 3 takes while the prompt said not to.
	assert.doesNotMatch(idleTalk, /away from the face|touch the mouth|finger/i);
	const stylizedTalk = motionPromptForSpeech(
		"Man talking energetically to the camera, natural hand gestures",
		true,
		"stylized",
	);
	assert.match(stylizedTalk, /\btalking\b/);
	assert.doesNotMatch(stylizedTalk, /mouth closed/);
	assert.match(stylizedTalk, /hand gestures/);
	const idleStylized = motionPromptForSpeech("Use the character as is.", true, "stylized");
	assert.match(idleStylized, /speaking/);
	assert.doesNotMatch(idleStylized, /mouth closed/);
	assert.equal(motionPromptForSpeech("wave", false), "wave");
	assert.match(TALKING_PLATE_SUFFIX, /mouth closed/);
	assert.match(STYLIZED_TALKING_SUFFIX, /speaking/);
	assert.doesNotMatch(STYLIZED_TALKING_SUFFIX, /mouth closed/);
	const hinted = normalizeCast({
		cast: [
			{
				name: "bob",
				lines: ["Hi"],
				hint: "right",
				referenceImage: "https://cdn.example/bob.jpg",
			},
		],
	});
	assert.equal(hinted[0].hint, "right");
	assert.equal(hinted[0].referenceImage, "https://cdn.example/bob.jpg");
});

test("speaker face pick prefers the AuraFace match, then left/right hint", async () => {
	const {
		chooseSpeakerSide,
		overlayTalkingFilter,
		speakerCropFilter,
		speakerCropRect,
		bustCropRect,
		shiftCropForMouth,
		shiftCropForSubject,
		subjectTopFromRgb,
		headOnPlainBackdrop,
		placeHeadCrop,
		headCropRect,
		headCropInFrame,
		fillFaceTrack,
		faceTrackHits,
		faceTrackUsableCount,
		frameUsable,
		skipReason,
		parseCropdetect,
		TALKING_PLATE_MIN_SIDE,
		talkingNeedsOverlay,
		classifyTalkingStyle,
	} = await import("../workers/ai-image-video/src/speaker-face.mjs");
	assert.equal(
		chooseSpeakerSide({ leftFace: 0.9, rightFace: 0.2, hint: "right" }),
		"left",
	);
	assert.equal(
		chooseSpeakerSide({ leftFace: 0.4, rightFace: 0.41, hint: "right" }),
		"right",
	);
	assert.equal(chooseSpeakerSide({ hint: "left" }), "left");
	assert.match(speakerCropFilter("right", 0.45), /iw-trunc/);
	assert.match(speakerCropFilter("left", 0.45), /:0:0/);
	assert.deepEqual(speakerCropRect(832, 480, "left", 0.45), {
		x: 0,
		y: 0,
		w: 416,
		h: 208,
	});
	assert.deepEqual(speakerCropRect(832, 480, "right", 0.45), {
		x: 416,
		y: 0,
		w: 416,
		h: 208,
	});
	assert.equal(bustCropRect(832, 480, 0.62).x, 144);
	assert.equal(bustCropRect(832, 480, 0.62).y, 0);
	const closeH = bustCropRect(1024, 1024, 0.42).h;
	assert.equal(shiftCropForMouth(0, closeH, 1024, 80), 0, "mouth inside the crop stays at the top");
	assert.equal(
		shiftCropForMouth(0, closeH, 1024, closeH + 400),
		0,
		"a mouth far below the crop must not pull the window off the head",
	);
	const clipped = shiftCropForMouth(0, closeH, 1024, closeH - 4);
	assert.ok(clipped > 0 && clipped < closeH, "a snout on the bottom edge shifts the crop down");
	assert.equal(bustCropRect(1024, 1024, 0.42, 80).y, 0);
	assert.equal(bustCropRect(1024, 1024, 0.42, closeH - 4).y, clipped);
	assert.equal(shiftCropForSubject(0, closeH, 1024, 128), 112);
	assert.equal(
		bustCropRect(1024, 1024, 0.42, undefined, 128).y,
		112,
		"a subject under an empty top margin drops the close crop onto the head",
	);
	assert.equal(
		bustCropRect(1920, 1080, 0.42).y,
		0,
		"a full-bleed plate with no subject top stays on the head",
	);
	const plate = Buffer.alloc(96 * 160 * 3);
	for (let y = 40; y < 160; y++) {
		for (let x = 16; x < 80; x++) {
			const i = (y * 96 + x) * 3;
			plate[i] = 210;
			plate[i + 1] = 90;
			plate[i + 2] = 40;
		}
	}
	assert.equal(subjectTopFromRgb(plate, 96, 160), 40);
	const filled = Buffer.alloc(64 * 64 * 3, 30);
	assert.equal(subjectTopFromRgb(filled, 64, 64), null);
	const varied = Buffer.alloc(64 * 64 * 3);
	varied[0] = 255;
	varied[63 * 3] = 0;
	varied[63 * 3 + 1] = 255;
	assert.equal(subjectTopFromRgb(varied, 64, 64), null);
	assert.equal(headOnPlainBackdrop(varied, 64, 64), null, "a full-bleed plate is not a cutout head");
	const dog = Buffer.alloc(160 * 160 * 3);
	for (let y = 36; y < 80; y++) {
		for (let x = 100; x < 150; x++) {
			const i = (y * 160 + x) * 3;
			dog[i] = 220;
			dog[i + 1] = 140;
			dog[i + 2] = 80;
		}
	}
	for (let y = 88; y < 140; y++) {
		for (let x = 20; x < 150; x++) {
			const i = (y * 160 + x) * 3;
			dog[i] = 220;
			dog[i + 1] = 140;
			dog[i + 2] = 80;
		}
	}
	const dogHead = headOnPlainBackdrop(dog, 160, 160);
	assert.ok(dogHead && dogHead.x >= 90, "the head box stays on the snout, not the body");
	const dogCrop = placeHeadCrop(160, 160, 64, dogHead);
	const centered = bustCropRect(160, 160, 0.42);
	assert.ok(dogCrop.x > centered.x, "a side-facing snout pulls the close crop off center");
	assert.ok(dogCrop.y > 0, "empty backdrop above the head is dropped");
	assert.ok(dogCrop.x + dogCrop.w >= 140, "the crop still reaches the snout");
	assert.equal(TALKING_PLATE_MIN_SIDE, 512);
	const land = headCropRect(832, 480);
	assert.equal(land.y, 0);
	assert.ok(land.h <= 144, "landscape fallback is a small top patch, not half the frame");
	assert.ok(land.w <= 200, "landscape fallback is not a wide bust");
	const port = headCropRect(480, 832);
	assert.ok(port.h <= 192, "portrait fallback is the top of the head, not a bust");
	assert.ok(port.x > 0, "portrait head box is centered");
	const boxed = headCropInFrame(832, 480, { x: 281, y: 0, w: 270, h: 480 });
	assert.ok(boxed.w < 200 && boxed.x > 280, "letterboxed 16:9 uses the content column");
	assert.deepEqual(
		parseCropdetect("crop=270:480:281:0\ncrop=272:480:280:0"),
		{ w: 272, h: 480, x: 280, y: 0 },
	);
	assert.equal(
		talkingNeedsOverlay({ width: 832, height: 480 }, { width: 512, height: 512 }),
		true,
	);
	assert.equal(
		talkingNeedsOverlay({ width: 832, height: 480 }, { width: 832, height: 480 }),
		false,
	);
	assert.doesNotMatch(read("workers/ai-image-video/src/ffmpeg-media.mjs"), /compositeTalkingOntoWide/);
	assert.equal(
		classifyTalkingStyle({ laplacianVar: 240, laplacianMedian: 8, detScore: 0.8 }),
		"photo",
	);
	assert.equal(
		classifyTalkingStyle({
			laplacianVar: 630,
			laplacianMedian: 8,
			texturedFraction: 0.46,
			detScore: 0.58,
		}),
		"stylized",
	);
	assert.equal(
		classifyTalkingStyle({
			laplacianVar: 191,
			laplacianMedian: 5,
			texturedFraction: 0.32,
			detScore: 0.8,
		}),
		"stylized",
	);
	assert.equal(classifyTalkingStyle({ laplacianVar: 240, detScore: 0.8 }), "stylized");
	assert.equal(classifyTalkingStyle({ laplacianVar: 10, detScore: 0.9 }), "stylized");
	assert.equal(classifyTalkingStyle({ laplacianVar: 240, detScore: 0.1 }), "stylized");
	assert.equal(classifyTalkingStyle({}), "stylized");
	assert.equal(
		classifyTalkingStyle({
			laplacianVar: 270,
			laplacianMedian: 5,
			texturedFraction: 0.34,
			detScore: 0.82,
		}),
		"stylized",
	);
	assert.match(read("workers/ai-image-video/scripts/face-box.py"), /def _kps/);
	assert.match(read("workers/ai-image-video/scripts/face-box.py"), /box\["kps"\]/);
	const walked = fillFaceTrack([
		{ x: 100, y: 10, w: 40, h: 40 },
		null,
		{ x: 160, y: 12, w: 42, h: 40 },
	]);
	assert.equal(walked.length, 3);
	const first = walked[0];
	const held = walked[1];
	const last = walked[2];
	assert.ok(first && held && last);
	assert.ok(held.x >= 100);
	assert.ok(last.x > first.x, "overlay dest follows the walk");
	assert.ok(faceTrackHits([{ w: 20, h: 20 }, null]) > 0.4);
	assert.equal(faceTrackHits([null, null]), 0);
	assert.match(read("lib/ai-content/run.ts"), /framing: "auto"/);
	assert.match(
		read("lib/ai-content/run.ts"),
		/opts\.reuseMotion === true && hop\.wan_plate_url/,
	);
	assert.match(
		read("lib/ai-content/run.ts"),
		/opts\.reuseMotion === true && prev\?\.wan_plate_url/,
	);
	const over = overlayTalkingFilter({ x: 416, y: 0, w: 416, h: 208 });
	assert.match(over, /force_original_aspect_ratio=decrease/);
	assert.match(over, /overlay=416:0/);
	assert.match(over, /\(H-h\)\*0\.70/);
	assert.doesNotMatch(over, /\[1:v\]scale=416:208\[spk\]/);
	const withKps = fillFaceTrack([
		{
			x: 100,
			y: 10,
			w: 40,
			h: 40,
			kps: [
				[110, 18],
				[130, 18],
				[120, 28],
				[114, 36],
				[126, 36],
			],
		},
		null,
	]);
	assert.equal(withKps[0]?.kps?.length, 5);
	assert.equal(withKps[1]?.kps?.length, 5);
	assert.equal(skipReason(null, 400, 400), "miss");
	assert.equal(skipReason({ x: 10, y: 10, w: 80, h: 80, hit: false }, 400, 400), "miss");
	assert.equal(skipReason({ x: 20, y: 20, w: 20, h: 20, hit: true }, 200, 200), "tiny");
	assert.equal(frameUsable({ x: 40, y: 30, w: 64, h: 64, hit: true }, 400, 400), true);
	assert.equal(
		skipReason(
			{
				x: 40,
				y: 30,
				w: 80,
				h: 80,
				hit: true,
				kps: [
					[50, 50],
					[58, 50],
					[80, 60],
					[55, 75],
					[70, 75],
				],
			},
			400,
			400,
		),
		"yaw",
	);
	assert.equal(skipReason({ x: 0, y: 30, w: 80, h: 80, hit: true }, 200, 200), "edge");
	assert.notEqual(skipReason({ x: 40, y: 0, w: 80, h: 80, hit: true }, 200, 200), "edge");
	assert.equal(
		skipReason(
			{
				x: 40,
				y: 30,
				w: 80,
				h: 80,
				hit: true,
				kps: [
					[55, 45],
					[105, 45],
					[80, 70],
					[65, 55],
					[95, 55],
				],
			},
			400,
			400,
		),
		"lookdown",
	);
	assert.equal(
		skipReason(
			{ x: 130, y: 30, w: 80, h: 80, hit: true },
			400,
			400,
			{ x: 40, y: 30, w: 80, h: 80, hit: true },
		),
		"jump",
	);
	assert.ok(
		faceTrackUsableCount(
			[
				{ x: 40, y: 30, w: 64, h: 64, hit: true },
				null,
				{ x: 40, y: 30, w: 64, h: 64, hit: true },
			],
			400,
			400,
		) >= 1,
	);
	assert.equal(faceTrackUsableCount([null, { hit: false, w: 80, h: 80, x: 10, y: 10 }], 400, 400), 0);
});

test("scene MCP advertises script, voiceId, and mode", () => {
	const props = (scene?.inputSchema as { properties?: Record<string, unknown> })
		?.properties;
	assert.ok(props?.script);
	assert.ok(props?.voiceId);
	assert.ok(props?.videoUrl);
	assert.ok(props?.wanPlateUrl);
	assert.ok(props?.talkingStyle);
	assert.ok(props?.speechStartSec);
	assert.match(String((props?.speechStartSec as { description?: string })?.description), /quiet before/);
	assert.match(String(scene?.description), /Wan 2\.2 S2V moves the still and lip-syncs it in one pass/);
	const backend = props?.backend as { enum?: string[] } | undefined;
	assert.deepEqual(backend?.enum, ["auto", "wan", "t2v", "s2v"]);
	assert.deepEqual((props?.ratio as { enum?: string[] })?.enum, [
		"16:9",
		"9:16",
		"1:1",
	]);
	assert.deepEqual((props?.orientation as { enum?: string[] })?.enum, [
		"portrait",
		"landscape",
		"square",
	]);
	assert.ok(props?.width);
	assert.ok(props?.height);
	assert.match(String(scene?.description), /script/);
	assert.match(String(scene?.description), /14B/);
	assert.match(String(scene?.description), /16–21 min/);
	assert.match(String(scene?.description), /832×480/);
	assert.match(String(scene?.description), /81 frames/);
	assert.match(String(scene?.description), /continueFrom/);
	assert.match(String(scene?.description), /Chatterbox/);
	assert.ok(props?.continueFrom);
	const out = (
		scene?.outputSchema as {
			anyOf?: Array<{ properties?: Record<string, unknown> }>;
		}
	)?.anyOf?.[0]?.properties;
	assert.ok(out?.mode);
	assert.ok(out?.wanPlateUrl);
	assert.ok(!out?.voiceFaceWarning, "S2V has no face-gender read");
	assert.ok(out?.talkingStyle);
	assert.ok(out?.mouthClosed);
	assert.ok(out?.closedStillUrl);
});

test("open-mouth start still is closed before Wan; shut still is left alone", async () => {
	const {
		ensureClosedTalkingStill,
		closedMouthEditPrompt,
		CLOSED_MOUTH_STYLIZED_PROMPT,
		CLOSED_MOUTH_PHOTO_PROMPT,
		CLOSED_MOUTH_RETRY_PROMPT,
	} = await import("../workers/ai-image-video/src/comfy-jobs.mjs");
	assert.equal(closedMouthEditPrompt("stylized"), CLOSED_MOUTH_STYLIZED_PROMPT);
	assert.equal(closedMouthEditPrompt("photo"), CLOSED_MOUTH_PHOTO_PROMPT);
	assert.equal(closedMouthEditPrompt("stylized", { retry: true }), CLOSED_MOUTH_RETRY_PROMPT);
	assert.match(CLOSED_MOUTH_STYLIZED_PROMPT, /Pixar/);
	assert.match(CLOSED_MOUTH_PHOTO_PROMPT, /Photoreal/);

	const closedPng = Buffer.from("closed-png");
	const openPng = Buffer.from("open-png");
	let edits = 0;
	const shut = await ensureClosedTalkingStill({
		imageBytes: openPng,
		imageRef: "https://cdn.example/shut.jpg",
		talkingStyle: "auto",
		detectMouth: async () => ({ ok: true, open: false, style: "stylized", score: 0.02 }),
		runLockedWorkflow: async () => {
			edits += 1;
			throw new Error("should not edit a closed mouth");
		},
	});
	assert.equal(shut.closed, false);
	assert.equal(shut.talkingStyle, "stylized");
	assert.equal(edits, 0);

	const opened = await ensureClosedTalkingStill({
		imageBytes: openPng,
		imageRef: "https://cdn.example/grin.jpg",
		talkingStyle: "auto",
		jobId: "job-close-1",
		detectMouth: async (bytes) => {
			if (Buffer.isBuffer(bytes) && bytes.equals(closedPng)) {
				return { ok: true, open: false, style: "stylized", score: 0.03 };
			}
			return { ok: true, open: true, style: "stylized", score: 0.72 };
		},
		runLockedWorkflow: async (job) => {
			edits += 1;
			assert.equal(job.name, "flux2_klein_edit");
			assert.equal(job.inputs?.image1, "https://cdn.example/grin.jpg");
			assert.match(String(job.inputs?.prompt), /Pixar|Force the lips/);
			return { bytes: closedPng };
		},
		writeComfyInput: async (name, bytes) => {
			assert.match(name, /closed-start-job-close-1/);
			assert.ok(Buffer.from(bytes).equals(closedPng));
			return name;
		},
	});
	assert.equal(opened.closed, true);
	assert.match(String(opened.image), /closed-start-job-close-1/);
	assert.equal(opened.talkingStyle, "stylized");
	assert.ok(
		opened.closedStillBytes != null &&
			Buffer.from(opened.closedStillBytes).equals(closedPng),
	);
	assert.equal(edits, 1);
	// The first edit read closed, so the retry never ran, and the result says so.
	assert.equal(opened.edits, 1);
	assert.equal(opened.sourceScore, 0.72);
	assert.equal(opened.score, 0.03);
	assert.equal(shut.edits, 0);

	// An edit that still reads open is followed by the retry: two edits.
	const stubborn = await ensureClosedTalkingStill({
		imageBytes: openPng,
		imageRef: "https://cdn.example/grin.jpg",
		talkingStyle: "photo",
		jobId: "job-stubborn",
		detectMouth: async () => ({ ok: true, open: true, style: "photo", score: 0.4 }),
		runLockedWorkflow: async () => ({ bytes: closedPng }),
		writeComfyInput: async () => "closed-start-job-stubborn.png",
	});
	assert.equal(stubborn.edits, 2);
	const jobs = readFileSync(join(import.meta.dirname, "../workers/ai-image-video/src/comfy-jobs.mjs"), "utf8");
	assert.ok(jobs.includes("...(mouthEdits > 0 ? { mouthEdits } : {}),"));
	const controller = readFileSync(join(import.meta.dirname, "../workers/ai-image-video/src/scene-result.mjs"), "utf8");
	assert.ok(controller.includes("{ mouthEdits: produced.mouthEdits }"));

	const photo = await ensureClosedTalkingStill({
		imageBytes: openPng,
		imageRef: "https://cdn.example/face.jpg",
		talkingStyle: "photo",
		jobId: "job-photo",
		detectMouth: async (bytes) => {
			if (Buffer.isBuffer(bytes) && bytes.equals(closedPng)) {
				return { ok: true, open: false, style: "photo", score: 0.02 };
			}
			return { ok: true, open: true, style: "photo", score: 0.4 };
		},
		runLockedWorkflow: async (job) => {
			assert.match(String(job.inputs?.prompt), /Photoreal/);
			return { bytes: closedPng };
		},
		writeComfyInput: async () => "closed-start-job-photo.png",
	});
	assert.equal(photo.closed, true);
	assert.equal(photo.talkingStyle, "photo");
});

test("continueFrom extracts the last frame as the next I2V still", async () => {
	const { stillFromContinueFrom } = await import(
		"../workers/ai-image-video/src/comfy-jobs.mjs"
	);
	const { spawnSync } = await import("node:child_process");
	const { mkdtemp, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = await mkdtemp(join(tmpdir(), "continue-"));
	const mp4 = join(dir, "clip.mp4");
	try {
		const made = spawnSync(
			"ffmpeg",
			[
				"-y",
				"-f",
				"lavfi",
				"-i",
				"color=c=blue:s=320x240:d=0.5:r=16",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				mp4,
			],
			{ encoding: "utf8" },
		);
		assert.equal(
			made.status,
			0,
			made.error ? String(made.error) : made.stderr?.slice(-200),
		);
		const bytes = await readFile(mp4);
		const written: Array<{ name: string; jpeg: Uint8Array }> = [];
		const next = await stillFromContinueFrom(
			{
				continueFrom: "https://example.test/prev.mp4",
				image: "https://example.test/still.jpg",
			},
			async () => bytes,
			async (name: string, jpeg: Uint8Array) => {
				written.push({ name, jpeg });
				return name;
			},
		);
		assert.match(String(next.image), /^continue-\d+\.jpg$/);
		assert.equal(written.length, 1);
		assert.ok(written[0].jpeg.byteLength > 200);
		await assert.rejects(
			() =>
				stillFromContinueFrom(
					{
						continueFrom: "https://example.test/prev.mp4",
						image: "https://example.test/prev.mp4",
					},
					async () => {
						throw new Error("fetch failed");
					},
					async () => {},
				),
			/continueFrom last frame failed/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

test("scene size presets stay under the 832×480 cap", async () => {
	const { resolveSceneSize, SCENE_PRESETS } = await import(
		"../workers/ai-image-video/src/scene-size.mjs"
	);
	assert.deepEqual(SCENE_PRESETS["16:9"], {
		width: 832,
		height: 480,
		ratio: "16:9",
		orientation: "landscape",
	});
	assert.equal(resolveSceneSize({ ratio: "9:16" }).width, 480);
	assert.equal(resolveSceneSize({ ratio: "9:16" }).height, 832);
	assert.equal(resolveSceneSize({ orientation: "square" }).width, 480);
	assert.equal(resolveSceneSize({ orientation: "vertical" }).height, 832);
	const clamped = resolveSceneSize({ width: 1280, height: 720 });
	assert.ok(clamped.width <= 832 && clamped.height <= 480);
	assert.equal(clamped.width % 16, 0);
	assert.equal(clamped.height % 16, 0);
	const nodes = read(
		"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
	);
	assert.match(nodes, /"16:9": \(832, 480\)/);
	assert.match(nodes, /"9:16": \(480, 832\)/);
	assert.match(nodes, /"1:1": \(480, 480\)/);
});

test("mesh nextStep is editor_add_presenter with the glbUrl", () => {
	const out = enrichToolResult("editor_generate_mesh", {
		ok: true,
		glbUrl: "https://example.com/a.glb",
		visemeMorphs: ["aa", "ih", "ou", "ee", "oh"],
		faceMorphs: ["aa", "ih", "ou", "ee", "oh", "jawOpen", "blinkLeft"],
		rigged: true,
		animations: ["idle"],
	});
	const next = out.nextStep as { tool?: string; args?: Record<string, string> };
	assert.equal(next.tool, "editor_add_presenter");
	assert.equal(next.args?.avatarCustomGlbUrl, "https://example.com/a.glb");
});

test("Chrome job PATCH and worker done stamp duration_ms", () => {
	const chrome = read("app/api/mcp/jobs/route.ts");
	assert.match(chrome, /finished_at/);
	assert.match(chrome, /duration_ms/);
	const worker = read("workers/ai-image-video/src/controller.mjs");
	assert.match(worker, /duration_ms: Math.max\(0, Date.now\(\) - startedAt\)/);
	const vision = read("lib/mcp/tools/media-understand.ts");
	assert.match(vision, /Vision is optional for a talking reel/);
	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /uploadComfyImage\(src, `input-\$\{stamp\}\.png`, canvas\)/);
	assert.match(runtime, /resolveSceneSize/);
	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.match(preview, /decodeBlob \? 25_000 : 45_000/);
	const addMedia = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(addMedia, /hydrateProjectMediaBlobs\(\{ requireVideoBlobs: true \}\)/);
});

test("pending route stamps clone reference audio onto comfy jobs", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /stampCloneAudioUrls/);
	const run = read("lib/ai-content/run.ts");
	assert.match(run, /resolveTalkingVoice/);
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(jobs, /voiceId: cast\[0\]\?\.voiceId/);
});

test("install-comfy streams weights and isolates the MIA venv", () => {
	const sh = read("workers/ai-image-video/scripts/install-comfy.sh");
	assert.match(sh, /ffmpeg/);
	assert.match(sh, /ComfyUI-WanVideoWrapper/);
	assert.doesNotMatch(sh, /ComfyUI-MuseTalk/);
	assert.doesNotMatch(sh, /install-latentsync/);
	assert.doesNotMatch(sh, /install-musetalk/);
	assert.match(sh, /install-face-venv/);
	assert.doesNotMatch(sh, /Hunyuan/i);
	assert.doesNotMatch(sh, /install-mia|Make-It-Animatable|UniRig|libigl/);
	assert.match(sh, /ensure-python311/);
	assert.match(sh, /aria2/);
	assert.match(sh, /INSTALL_COMFY_RIG/);
	assert.match(sh, /kokoro-onnx/);
	assert.match(sh, /install-kokoro-sidecar/);
	assert.match(sh, /libgomp1/);
	assert.match(sh, /libsndfile1/);
	assert.match(sh, /diffusers/);
	assert.doesNotMatch(sh, /huggingface\.co.*safetensors/);
	const fv = read("workers/ai-image-video/scripts/install-face-venv.sh");
	assert.match(fv, /ensure-python311/);
	assert.match(fv, /"onnxruntime==1\.20\.1"/);
	// InsightFace, face_alignment and the mmpose stack are not installed.
	assert.doesNotMatch(fv, /insightface|face-alignment|mmpose|torch/);
});

test("reuseMotion uses the Wan plate and refuses an already-overlaid take", async () => {
	const { reuseMotionVideoUrl, hopWasTalkingOverlay, parseTalkingStyle } =
		await import("../lib/avatar/talking-style");
	assert.equal(parseTalkingStyle("photo"), "photo");
	assert.equal(parseTalkingStyle("nope"), "auto");
	const plate = "https://cdn.example/plate.mp4";
	const talking = "https://cdn.example/talking.mp4";
	assert.equal(
		reuseMotionVideoUrl(
			{ wan_plate_url: plate, output_url: talking, talking_style: "stylized" },
			{ reuseMotion: true },
		),
		plate,
	);
	assert.equal(
		reuseMotionVideoUrl(
			{ wan_plate_url: plate, output_url: talking, talking_style: "photo" },
			{ videoUrl: talking },
		),
		plate,
	);
	assert.throws(
		() =>
			reuseMotionVideoUrl(
				{ output_url: talking, talking_style: "stylized", script: "Hi" },
				{ reuseMotion: true },
			),
		/stored Wan plate/,
	);
	assert.throws(
		() =>
			reuseMotionVideoUrl(
				{ output_url: talking, script: "Welcome to Healthy Indoor Garden" },
				{ reuseMotion: true },
			),
		/stored Wan plate/,
	);
	assert.equal(hopWasTalkingOverlay({ talking_style: "photo" }), true);
	assert.equal(
		reuseMotionVideoUrl(
			{ output_url: "https://cdn.example/walk.mp4" },
			{ reuseMotion: true },
		),
		"https://cdn.example/walk.mp4",
	);
	const persist = read("lib/mcp/persist-generated.ts");
	assert.match(persist, /wan_plate_url/);
	assert.match(persist, /voiceFaceWarning/);
	const run = read("lib/ai-content/run.ts");
	assert.match(run, /reuseMotionVideoUrl/);
	assert.match(run, /speakerAvatarTalkingStyle/);
	assert.match(read("workers/ai-image-video/src/scene-result.mjs"), /wan-plate/);
	assert.doesNotMatch(read("workers/ai-image-video/Dockerfile"), /overlay-talking-track|install-musetalk/);
	assert.match(read("workers/ai-image-video/scripts/face-box.py"), /box\["gender"\]/);
});

test("every speaking scene is one S2V pass from a still; what S2V cannot do is refused", async () => {
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(jobs, /\} else if \(hasSpeech\) \{/);
	assert.match(jobs, /name: "talking_s2v"/);
	// No fallback to I2V: a failed S2V pass fails the hop.
	assert.doesNotMatch(jobs, /s2v failed, using i2v path|wantS2v/);
	// The S2V take is final: no wan plate for reuseMotion.
	assert.match(jobs, /const plateUrl = hasSpeech \? null : httpUrl\(args\.wanPlateUrl\)/);
	const { LIP_SYNC_CLIP_RETIRED, SPEAKING_NEEDS_STILL, SPEAKING_NO_END_IMAGE, runSceneJob } = await import(
		"../workers/ai-image-video/src/comfy-jobs.mjs"
	);
	for (const msg of [LIP_SYNC_CLIP_RETIRED, SPEAKING_NEEDS_STILL, SPEAKING_NO_END_IMAGE]) assert.ok(String(msg).length > 20);
	// A clip with a line and no still to redraw from is refused before any work.
	await assert.rejects(
		runSceneJob(
			{ jobId: "j1", args: { videoUrl: "https://example.com/walk.mp4", script: "Hello there.", voiceId: "af_heart" } },
			{ runLockedWorkflow: async () => null, fetchBytes: async () => new Uint8Array(), writeComfyInput: async (n: string) => n, freeComfy: async () => {}, reportProgress: () => {}, synthSpeech: undefined },
		),
		(e: Error) => e.message === LIP_SYNC_CLIP_RETIRED,
	);

	const graph = JSON.parse(read("workers/ai-image-video/comfy/workflows/talking_s2v.json"));
	assert.equal(graph["2"].class_type, "SpeechToVideo");
	assert.equal(graph["3"].class_type, "OpenReelSaveVideo");
	// The studio's talking still is the app's scene job, which runs S2V.
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.match(panel, /job\.kind === "scene" \|\| job\.kind === "i2v" \|\| job\.kind === "talk"\) \{\n\t\tawait runDropdownScene\(job, inputs\);/);

	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(nodes, /"SpeechToVideo": SpeechToVideo/);
	// Native Comfy nodes, not the Kijai wrapper; longer lines chain chunks.
	assert.match(nodes, /"WanSoundImageToVideo": None/);
	assert.match(nodes, /"AudioEncoderLoader": None/);
	assert.match(nodes, /WanSoundImageToVideoExtend/);
	assert.match(nodes, /LatentConcat/);
});

test("the expert switch follows the sigma boundary, not a 50/50 step split", () => {
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.doesNotMatch(nodes, /return n, n \/\/ 2/);
	assert.match(nodes, /WAN_BOUNDARY_I2V = 0\.900/);
	assert.match(nodes, /WAN_BOUNDARY_T2V = 0\.875/);
	// shift 8.0 warps the schedule, so the crossing is not at the midpoint.
	assert.match(nodes, /_wan_step_split\(steps, shift=8\.0, boundary=WAN_BOUNDARY_I2V\)/);
	assert.match(nodes, /_wan_step_split\(steps, shift=8\.0, boundary=WAN_BOUNDARY_T2V\)/);
});

test("the Wan scheduler is env-driven so it can be A/B'd without a rebuild", () => {
	const nodes = read(
		"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
	);
	// All four 14B sampler calls (I2V and T2V, high and low expert) must read the
	// same knob, or an A/B would silently compare a mixed configuration.
	assert.equal(
		(nodes.match(/scheduler=_wan_scheduler\(\)/g) ?? []).length,
		4,
		"every Wan 14B sampler call should read the scheduler knob",
	);
	assert.doesNotMatch(
		nodes.slice(nodes.indexOf("def _sample_i2v14")),
		/scheduler="dpm\+\+_sde"/,
		"no 14B sampler should still hardcode dpm++_sde",
	);
	// The 1.3B path is deliberately left on unipc; it is not part of this A/B.
	assert.match(nodes, /scheduler="unipc"/);
	assert.match(nodes, /_WAN_SCHEDULER_CACHE = name/);

	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /"WORKER_WAN_SCHEDULER"/);
	assert.match(runtime, /export function activeWanScheduler/);
	// Recorded per take, so a result can be attributed to the setting that made it.
	assert.match(
		read("workers/ai-image-video/src/comfy-jobs.mjs"),
		/scheduler: activeWanScheduler\(\)/,
	);
});

/**
 * Wan 2.2 I2V A14B was never trained on last-frame conditioning — Wan 2.1
 * shipped FLF2V as a separate checkpoint — so an end frame is out-of-
 * distribution and the model tends to read it as "return to this" rather than
 * "travel to this". Measured with and without one at a fixed seed: net hip
 * travel fell from 0.69 to 0.31 shoulder widths while the path walked grew from
 * 1.44 to 2.08. The subject moves and comes back.
 *
 * end_latent_strength is the wrapper's multiplier on that last latent, and its
 * own tooltip says lower values allow more motion, so it is the knob to sweep.
 */
test("end_latent_strength is env-driven for the motion A/B", () => {
	const nodes = read(
		"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
	);
	assert.match(nodes, /def _wan_end_latent_strength\(\)/);
	assert.match(nodes, /"end_latent_strength": _wan_end_latent_strength\(\)/);
	// The start side is deliberately left alone: it is already below 1.0, and
	// moving both at once would confound the sweep.
	assert.match(nodes, /"start_latent_strength": 0\.85/);
	// Out-of-range or unparseable must fall back rather than feed junk to the VAE.
	assert.match(nodes, /not 0\.0 <= parsed <= 2\.0/);

	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /"WORKER_WAN_END_LATENT_STRENGTH"/);
	assert.match(runtime, /export function activeWanEndLatentStrength/);

	// Recorded only when an end frame was supplied, since otherwise the value
	// never reaches the encode and would imply an arm that did not run.
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(jobs, /args\.endImage\s*\n?\s*\?\s*\{ endLatentStrength: activeWanEndLatentStrength\(\) \}/);
});

/**
 * The 4-step distill LoRA belongs to `draft` and nowhere else: it flattens
 * expression and degrades lip sync, and it pins CFG at 1.0, which is exactly
 * what `final` raises in order to make WAN_NEG apply at all.
 */
test("the draft LoRA is confined to the draft tier and degrades gracefully", () => {
	const nodes = read(
		"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
	);
	assert.match(nodes, /def _draft_loras\(maps, kind, quality\)/);
	// Gate on the tier first: a standard or final render must never reach the
	// file lookup, let alone load one.
	assert.match(nodes, /if not _is_draft\(quality\) or not _draft_lora_enabled\(\)/);
	assert.match(nodes, /_WAN_DRAFT_LORA_STEPS = 4/);

	// Wan 2.2 is dual-expert, so both halves must be found or neither is used.
	assert.match(nodes, /if not high_name or not low_name:\n\t\treturn None, None/);

	// A box that has not pulled the bundle renders draft at full steps rather
	// than failing, the same way sageattention falls back to sdpa.
	assert.match(nodes, /select = maps\.get\("WanVideoLoraSelect"\)/);
	assert.doesNotMatch(nodes, /"WanVideoLoraSelect": None/);
	assert.match(nodes, /steps = _WAN_DRAFT_LORA_STEPS if lora_high else _wan_quality_steps\(quality\)/);
	// The distill is trained at CFG 1.0; pairing it with a raised CFG would
	// both slow the preview and fight the LoRA.
	assert.match(nodes, /cfg = 1\.0 if lora_high else _wan_quality_cfg\(quality\)/);

	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(plan, /"wan-draft-lora": "comfy_i2v_draft"/);
	// Optional and skipped on boot: it is useless before the experts land.
	assert.match(plan, /"wan-draft-lora",/);
	const features = read("lib/fleet/features.ts");
	assert.match(features, /"comfy_i2v_draft"/);
});

/**
 * Ampere has no fp8 tensor cores, so fp8 here buys VRAM and no speed. Comparing
 * e4m3fn against e5m2 only means anything over *unquantized* weights, because
 * the wrapper quantizes at load — pointing e5m2 at a file already stored as
 * e4m3fn would be a second lossy pass, not a different encoding.
 */
test("the quantization knob only applies to unquantized weights", () => {
	const nodes = read(
		"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
	);
	assert.match(nodes, /def _wan_quant_override\(\)/);
	assert.match(nodes, /WORKER_WAN_QUANT ignored for .*already fp8 on disk/);
	// _fast modes need compute capability >= 8.9, so they must not be offerable
	// on a 3090 where every box in the fleet currently sits.
	assert.doesNotMatch(nodes, /"fp8_e4m3fn_fast"/);

	// Once the fp16 pair is on disk for the A/B it matches the bare needles too,
	// so the default has to name fp8_scaled or an ordinary render would silently
	// start loading 28GB experts.
	assert.match(nodes, /_pick_file_strict\("diffusion_models", \[\*needles_high, "fp8_scaled"\]\)/);
	// The strict picker exists because _pick_file falls back to any-of, which
	// would return fp16 weights for an fp8 request.
	assert.match(nodes, /def _pick_file_strict\(kind, needles\)/);
	// Both halves or neither: a mixed pair is a meaningless measurement.
	assert.match(nodes, /incomplete on disk, using default weights/);

	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /"WORKER_WAN_QUANT"/);
	assert.match(runtime, /"WORKER_WAN_WEIGHTS"/);
	assert.match(runtime, /export function activeWanQuant/);

	// The fp16 bundle is measurement-only, so it must not be prefetchable or
	// carry a capability row.
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(plan, /"wan-i2v-14b-fp16",/);
	assert.doesNotMatch(plan, /"wan-i2v-14b-fp16": "comfy_/);
});

test("the start-still mouth check has its own script after MuseTalk's overlay went", async () => {
	const { mouthStateScript } = await import("../workers/ai-image-video/src/face-box.mjs");
	assert.match(String(mouthStateScript()), /scripts\/mouth-state\.py$/);
	const box = read("workers/ai-image-video/src/face-box.mjs");
	assert.match(box, /export async function detectStillMouth[\s\S]{0,120}const script = mouthStateScript\(\);/);
	assert.doesNotMatch(box, /overlayTalkingTrackScript/);
	const script = read("workers/ai-image-video/scripts/mouth-state.py");
	assert.match(script, /def mouth_state\(image_path, talking_style=None\):/);
	assert.match(script, /choices=\("mouth-state",\)/);
	const { isAllowedWorkerRuntimePath } = await import("../workers/ai-image-video/src/runtime-pack.mjs");
	for (const s of ["scripts/mouth-state.py", "scripts/subject-matte.py"]) assert.equal(isAllowedWorkerRuntimePath(s), true, s);
});
