/**
 * Stage 7: the job host runs the boxes' street interview (the desktop ComfyUI plan, in git history).
 * Box seams (encoder, ffprobe, speech, result), the app's Kokoro without eSpeak,
 * the ffprobe stand-in, no RIFE (D20), and the D19 routing gate.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { desktopRunsInterview, INTERVIEW_KIND, INTERVIEW_NEEDS_KINDS, INTERVIEW_ON_DESKTOP, tabRunsInterviewLocally } from "../lib/desktop/comfy/fleet-job";
import { localInfo, publicLocalJob } from "../lib/desktop/comfy/job-api";
import { featureById } from "../lib/desktop/comfy/features";
import { kokoroIds, kokoroPieces, kokoroStyle, kokoroVocab, KOKORO_MAX_TOKENS, wavPcm16 } from "../lib/desktop/kokoro";
import { DESKTOP_LOCAL_KINDS, ownGpuTakesComfy } from "../lib/fleet/own-gpu";
import { h264Args } from "../workers/ai-image-video/src/h264-encode.mjs";
import { interviewResult } from "../workers/ai-image-video/src/interview-job.mjs";
import { readSource } from "./helpers/read-source";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const require = createRequire(import.meta.url);
const lite = require("../lib/desktop/node/ffprobe-lite.cjs") as {
	answer: (q: unknown, info: unknown) => string;
	parseArgs: (argv: string[]) => unknown;
	parseFfmpegInfo: (stderr: string) => { format: { duration: string }; streams: Record<string, unknown>[] } | null;
};

test("h264Args: NVENC on a box, the desktop's encoder when EC_H264_ARGS names one", () => {
	const before = process.env.EC_H264_ARGS;
	try {
		delete process.env.EC_H264_ARGS;
		assert.deepEqual(h264Args({ crf: 20 }).slice(0, 2), ["-c:v", "h264_nvenc"]);
		process.env.EC_H264_ARGS = JSON.stringify(["-c:v", "libopenh264", "-b:v", "16M"]);
		assert.deepEqual(h264Args(), ["-c:v", "libopenh264", "-b:v", "16M"]);
		process.env.EC_H264_ARGS = "not json";
		assert.equal(h264Args()[1], "h264_nvenc", "a bad override is ignored");
	} finally {
		if (before === undefined) delete process.env.EC_H264_ARGS;
		else process.env.EC_H264_ARGS = before;
	}
});

test("interviewResult: the box's result, uploads through the given hands", async () => {
	const parts: string[] = [];
	const result = await interviewResult(
		{
			bytes: new Uint8Array([1, 2, 3]),
			width: 1080,
			height: 1920,
			durationSec: 12.5,
			fps: 32,
			captions: "1\n00:00:00,000 --> 00:00:01,000\nHi\n",
			stills: [{ part: "left", bytes: new Uint8Array([9]) }, { part: "plate", bytes: new Uint8Array([9]), url: "https://s/plate.png" }],
			lines: [{ index: 0, clips: [] }],
			cuts: [1.2],
			voices: [{ line: 0 }],
		},
		{
			tool: "editor_interview",
			uploadMain: async () => "https://s/interview.mp4",
			uploadPart: async (part: string) => {
				parts.push(part);
				return `https://s/${part}`;
			},
		},
	);
	assert.deepEqual(parts, ["interview-left", "captions"], "a still published during the run is not uploaded again");
	assert.deepEqual(result, {
		ok: true,
		provider: "comfy",
		url: "https://s/interview.mp4",
		width: 1080,
		height: 1920,
		tool: "editor_interview",
		durationSec: 12.5,
		fps: 32,
		captionsUrl: "https://s/captions",
		stills: { left: "https://s/interview-left", plate: "https://s/plate.png" },
		lines: [{ index: 0, clips: [] }],
		cuts: [1.2],
		voices: [{ line: 0 }],
	});
	assert.equal(await interviewResult({ bytes: new Uint8Array([1]) }, { tool: "t", uploadMain: async () => null, uploadPart: null }), null);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /await interviewResult\(interview, \{/, "the box builds its result with the same function");
	assert.match(read("workers/ai-image-video/src/interview-job.mjs"), /typeof deps\?\.synthSpeech === "function" \? deps\.synthSpeech : synthSpeech/);
});

test("Kokoro without eSpeak: the tokenizer's ids, pieces, style row and WAV", () => {
	const vocab = kokoroVocab({ model: { vocab: { $: 0, h: 1, ə: 2, l: 3, ˈ: 4, O: 5, " ": 6, ".": 7 } } });
	assert.deepEqual(kokoroIds(vocab, "həlˈO."), [0, 1, 2, 3, 4, 5, 7, 0]);
	assert.deepEqual(kokoroIds(vocab, "h?$ə"), [0, 1, 2, 0], "characters outside the vocabulary are dropped, as the tokenizer does");
	assert.throws(() => kokoroVocab({}), /no vocabulary/);
	const count = (s: string) => s.length + 2;
	assert.deepEqual(kokoroPieces("a b. c d.", count), ["a b. c d."], "short sentences stay together");
	const long = Array.from({ length: 300 }, () => "ab").join(" ");
	const pieces = kokoroPieces(`${long}. x.`, count);
	assert.ok(pieces.length > 1 && pieces.every((p) => count(p) <= KOKORO_MAX_TOKENS), "every piece fits the model");
	const voice = new Float32Array(510 * 256).map((_, i) => Math.floor(i / 256));
	assert.equal(kokoroStyle(voice, 10)[0], 8, "the row for the line's length, pads left out");
	assert.equal(kokoroStyle(voice, 2000)[0], 509, "the last row for a longer line");
	assert.equal(kokoroStyle(voice, 10).length, 256);
	const wav = wavPcm16(new Float32Array([0, 1, -1, 2]));
	const view = new DataView(wav.buffer);
	assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), "RIFF");
	assert.equal(view.getUint32(24, true), 24000);
	assert.deepEqual([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true), view.getInt16(50, true)], [0, 32767, -32768, 32767]);
	const host = read("desktop/src/kokoro-host.ts");
	assert.match(host, /createPhonemizer/, "phonemes from lib/speech-g2p, the editor's");
	const imports = host.match(/^import .*$/gm)?.join("\n") ?? "";
	assert.doesNotMatch(imports, /espeak|kokoro-js|kokoro_onnx/i, "no eSpeak (GPL) in the app");
	assert.match(host, /if \(refAudioPath\) throw/, "a cloned voice stays on the boxes");
});

const MP4 = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'v.mp4':
  Metadata:
    major_brand     : isom
  Duration: 00:00:02.50, start: 0.000000, bitrate: 1210 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, progressive), 832x480 [SAR 1:1 DAR 26:15], 1150 kb/s, 16 fps, 16 tbr, 16384 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 24000 Hz, mono, fltp, 69 kb/s (default)
At least one output file must be specified`;
const PNG = `Input #0, png_pipe, from 'p.png':
  Duration: N/A, bitrate: N/A
  Stream #0:0: Video: png, rgb24(pc, gbr/unknown/unknown), 1024x640, 25 fps, 25 tbr, 25 tbn
At least one output file must be specified`;

test("ffprobe stand-in: the box's questions, answered from ffmpeg -i as ffprobe answers them", () => {
	const ask = (args: string[], stderr: string) => lite.answer(lite.parseArgs([...args, "f"]), lite.parseFfmpegInfo(stderr));
	assert.equal(ask(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"], MP4), "2.500000\n");
	assert.equal(ask(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"], PNG), "N/A\n");
	assert.equal(ask(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0"], MP4), "832,480\n");
	assert.equal(ask(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x"], PNG), "1024x640\n");
	assert.equal(ask(["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0"], MP4), "audio\n");
	assert.equal(ask(["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0"], PNG), "");
	const json = JSON.parse(ask(["-v", "error", "-print_format", "json", "-show_streams", "-show_format"], MP4));
	assert.equal(json.format.duration, "2.500000");
	assert.deepEqual(
		json.streams.map((s: Record<string, unknown>) => [s.codec_type, s.width, s.height, s.r_frame_rate, s.pix_fmt]),
		[
			["video", 832, 480, "16/1", "yuv420p"],
			["audio", undefined, undefined, undefined, undefined],
		],
	);
	assert.equal(lite.parseFfmpegInfo("f: No such file or directory"), null);
	assert.ok(lite.parseArgs(["-count_frames", "f"]) instanceof Error, "an unknown question is refused, not guessed");
	// Every box probe on the desktop's path goes through the one helper.
	for (const file of ["interview-job", "comfy-runtime", "ffmpeg-media", "ffmpeg-stills", "frame-extend", "reference-choose", "upscale-job"]) {
		const src = read(`workers/ai-image-video/src/${file}.mjs`);
		assert.doesNotMatch(src, /spawn\(\s*"ffprobe"/, `${file} spawns ffprobe directly`);
		assert.match(src, /spawnFfprobe\(/, file);
	}
	assert.match(read("desktop/src/comfy-jobs-host.ts"), /process\.env\.EC_FFPROBE_SCRIPT = probe/);
	assert.match(read("scripts/desktop/build-main.mjs"), /ffprobe-lite\.cjs/);
});

test("no RIFE on the desktop (D20): the Interview row fetches only the ambient beds", () => {
	const host = read("desktop/src/comfy-jobs-host.ts");
	assert.doesNotMatch(host, /rife[-_]|Frame-Interpolation|RIFE_PYTHON|rife49|managedComfy/);
	assert.ok(!fs.existsSync(path.join(ROOT, "lib/desktop/comfy/rife.ts")));
	assert.match(host, /export function interviewToolsInstalled\(\): boolean \{\n\treturn bedsInstalled\(\);/);
});

test("the host maps the boxes' locked i2v and talking_s2v onto ComfyUI's own Wan nodes", () => {
	const host = read("desktop/src/comfy-jobs-host.ts");
	assert.match(host, /opts\.name === "i2v" \|\| opts\.name === "talking_s2v"/);
	// An end-frame take is drawn, as on a box (the stand-up restore, a shot change).
	assert.doesNotMatch(host, /endImage\) return Promise\.resolve\(null\)/);
	assert.match(host, /wanBuiltinI2vGraph\(plan, image, `action_editor_host_i2v_\$\{id\}`, end\)/);
	assert.match(host, /wanBuiltinI2vGraph\(plan, image/);
	assert.match(host, /wanS2vGraph\(plan, image, audio/);
	assert.match(host, /saveNode: "90"/);
	assert.match(host, /synthSpeech: hostSynthSpeech\(/);
	assert.doesNotMatch(host.slice(host.indexOf("export async function runHostedInterview")), /spawnJobs|stillCache/, "one computer: no lines across boxes");
	// Every workflow the interview path names is one the host has.
	for (const file of ["comfy-jobs", "interview-job", "interview", "frame-extend"]) {
		for (const m of read(`workers/ai-image-video/src/${file}.mjs`).matchAll(/(?:name|workflow): "([a-z0-9_]+)"/g)) {
			if (m[1] === "trellis_product") continue; // product meshes, not on the interview path
			assert.ok(["i2v", "talking_s2v", "txt2img"].includes(m[1]), `${file}: ${m[1]}`);
		}
	}
});

test("D19: no desktop interview until one passed on a box; then whole interviews with Kokoro voices only", () => {
	assert.equal(INTERVIEW_ON_DESKTOP, false, "turn on only with the passing box job named in the plan");
	assert.equal(featureById("interview")?.built, false, "the Interview row is not offered yet");
	assert.ok((DESKTOP_LOCAL_KINDS as readonly string[]).includes(INTERVIEW_KIND));
	const ready = { host: true, interview: true };
	const args = { leftVoice: "af_heart", rightVoice: "ef_dora", beats: [] };
	assert.equal(desktopRunsInterview("editor_interview", args, ready), false, "off by default");
	const on = { ...ready, enabled: true };
	assert.equal(desktopRunsInterview("editor_interview", args, on), true);
	assert.equal(desktopRunsInterview("editor_interview", {}, on), true, "default voices are Kokoro");
	for (const bad of [
		{ ...args, __line: { index: 0 } },
		{ ...args, __plate: { n: 1 } },
		{ ...args, __cloudGpu: true },
		{ ...args, rightEngine: "chatterbox" },
		{ ...args, leftVoice: "clone:abc" },
	]) {
		assert.equal(desktopRunsInterview("editor_interview", bad, on), false, JSON.stringify(bad));
	}
	assert.equal(desktopRunsInterview("editor_interview", args, { ...on, interview: false }), false);
	assert.equal(desktopRunsInterview("editor_interview", args, { ...on, host: false }), false);
	assert.equal(desktopRunsInterview("editor_generate_image", args, on), false);
	const desk = {
		instanceId: "gpu-desktop-owner-1-pc",
		dedicatedUserId: "owner-1",
		features: { local_txt2img: "pass", local_image_edit: "pass", local_still_host: "pass", local_interview: "pass" },
	};
	assert.equal(ownGpuTakesComfy(desk as never, { userId: "owner-1", tool: "editor_interview", args }), false, "routing honours D19");
	const fleet = read("desktop/src/comfy-fleet.ts");
	assert.match(fleet, /INTERVIEW_ON_DESKTOP && hostReady\(\) && interviewToolsInstalled\(\)/);
	assert.match(fleet, /if \(tool === "editor_interview"\) \{/);
});

test("ComfyUI's step progress inside a line: the box's band mapping, on the box and the desktop", async () => {
	const { wrapLockedWorkflow } = await import("../workers/ai-image-video/src/comfy-progress.mjs");
	const sent: Record<string, unknown>[] = [];
	const run = wrapLockedWorkflow(async (opts: { onProgress: (snap: Record<string, unknown>) => void }) => {
		opts.onProgress({ fraction: 0.5, value: 4, max: 8 });
		return { bytes: new Uint8Array([1]) };
	}, (blob: Record<string, unknown>) => sent.push(blob));
	await run({ name: "i2v", inputs: {} });
	assert.deepEqual(
		{ progress: sent[0].progress, phase: sent[0].phase, source: sent[0].source, value: sent[0].value, max: sent[0].max },
		{ progress: 42, phase: "i2v", source: "comfy", value: 4, max: 8 },
		"i2v's band is 12–72: half way is 42",
	);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /import \{ wrapLockedWorkflow \} from "\.\/comfy-progress\.mjs";/);
	const host = read("desktop/src/comfy-jobs-host.ts");
	assert.match(host, /runLockedWorkflow: wrapLockedWorkflow\(boxWorkflows\(origin, dir\), io\.onProgress\)/);
	assert.match(host, /runBuiltInWan\(opts\.name, opts\.inputs \?\? \{\}, origin, dir, opts\.onProgress\)/, "the built-in Wan graphs report too");
	assert.match(read("desktop/src/comfy-wan-run.ts"), /opts\.onProgress\?\.\(snap\)/);
});

test("the editor tab sends a whole Kokoro interview to Local AI on its own computer, still behind D19", () => {
	const args = { leftVoice: "af_heart", rightVoice: "am_adam", leftImageUrl: "https://cdn.example.com/a.png", beats: [] };
	assert.equal(tabRunsInterviewLocally(args), false, "D19 keeps it off");
	assert.equal(tabRunsInterviewLocally(args, true), true);
	assert.equal(tabRunsInterviewLocally({ ...args, leftImageUrl: "local://abc" }, true), false, "a photo only the browser holds stays with the cloud");
	assert.equal(tabRunsInterviewLocally({ ...args, backgroundImage: "blob:x" }, true), false);
	assert.equal(tabRunsInterviewLocally({ ...args, rightEngine: "chatterbox" }, true), false);
	assert.deepEqual([...INTERVIEW_NEEDS_KINDS], ["txt2img", "image_edit", "i2v", "talking_s2v"]);
	// The job API offers the kind, and a finished interview answers with its result.
	assert.deepEqual(
		localInfo(["interview"], false).kinds.map((kind) => kind.kind),
		["interview"],
	);
	const job = publicLocalJob({ id: "a".repeat(16), kind: "interview", status: "done", error: null, files: [{ path: "/x/v.mp4", name: "v.mp4", type: "video/mp4" }], progress: null, createdAt: 0, result: { url: "/api/v1/jobs/aaaaaaaaaaaaaaaa/files/0", durationSec: 40 } });
	assert.equal(job.result?.durationSec, 40);
	assert.equal(job.file, "/api/v1/jobs/aaaaaaaaaaaaaaaa/files/0");
	// Ready only with its four kinds, the job host and the beds; the fleet heartbeat reads the same list.
	const comfy = read("desktop/src/comfy.ts");
	assert.match(comfy, /INTERVIEW_ON_DESKTOP && jobHostReady\(\) && interviewToolsInstalled\(\) && !kinds\.includes\(WAN_5B_KIND\) && INTERVIEW_NEEDS_KINDS\.every/);
	assert.match(comfy, /if \(kind === INTERVIEW_KIND\) return submitInterview\(form, res, settings\.origin\);/);
	assert.match(comfy, /if \(!tabRunsInterviewLocally\(args\)\) return json\(res, 400/);
	// The tab: the tool's kind, this computer's Local AI (still behind D19) or the person's Hugging Face in
	// the interview row's order (2026-12-09). Its relay handler is only for a job handed to the person's own
	// cloud machine's page (lib/fleet/own-machine-studio.ts): the page refuses every other interview, so a
	// cloud interview is never claimed by a tab.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /editor_interview: "interview",/);
	assert.match(ops, /if \(tool === "editor_interview"\) \{\n\t\t\/\/ Local AI's interview, only once D19 is met\.\n\t\tconst \{ tabRunsInterviewLocally \} = await import\("@\/lib\/desktop\/comfy\/fleet-job"\);\n\t\tif \(!tabRunsInterviewLocally\(args\)\) return null;/);
	assert.match(ops, /return hfStudioTakesInterview\(args\);/);
	assert.match(ops, /values\.args = JSON\.stringify\(args\);/);
	assert.match(read("lib/ai-director/run-mcp-tool.ts"), /if \(!serverOnly && tool === "editor_interview"\) \{/);
	assert.match(read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"), /\beditor_interview: editorInterview,/);
	assert.match(
		read("packages/actioneditor-editor/services/mcp-relay-client.ts"),
		/if \(job\.args\?\.__ownMachineStudio === true && job\.args\?\.__runOn === "hf" && isSaladWorker\(\)\) return true;\n\t\/\/ No other interview is a page's[^\n]*\n\tif \(job\.tool === "editor_interview"\) return false;/,
	);
});

test("account Animate image and product 3D on a desktop: the box's scene job in the job host, TripoSR for meshes", async () => {
	const { desktopRunsScene, desktopRunsProductMesh, desktopProductMeshResult } = await import("../lib/desktop/comfy/fleet-job");
	const ready = { host: true, i2v: true, klein: true };
	const plain = { image: "https://cdn.example.com/a.png", motionPrompt: "she waves" };
	assert.equal(desktopRunsScene("editor_animate_image", plain, ready), true);
	assert.equal(desktopRunsScene("editor_animate_image", { ...plain, endImage: "https://cdn.example.com/b.png", continueFrom: "https://cdn.example.com/c.mp4" }, ready), true);
	for (const bad of [
		{ ...plain, image: "local://x" },
		{ ...plain, endImage: "blob:x" },
		{ ...plain, provider: "chrome" },
		{ ...plain, __cloudGpu: true },
		{ ...plain, videoUrl: "https://cdn.example.com/v.mp4" },
		{ ...plain, script: "hello" },
		{ ...plain, cast: [{ who: "a" }] },
	]) {
		assert.equal(desktopRunsScene("editor_animate_image", bad, ready), false, JSON.stringify(bad));
	}
	for (const missing of ["host", "i2v", "klein"]) {
		assert.equal(desktopRunsScene("editor_animate_image", plain, { ...ready, [missing]: false }), false, missing);
	}
	assert.equal(desktopRunsScene("editor_animate_scene", plain, ready), false);
	assert.equal(desktopRunsProductMesh("editor_generate_product_mesh", { imageUrl: "https://cdn.example.com/p.png" }, { mesh: true }), true);
	assert.equal(desktopRunsProductMesh("editor_generate_product_mesh", { image: "https://cdn.example.com/p.png", clearGlass: true }, { mesh: true }), false);
	assert.equal(desktopRunsProductMesh("editor_generate_product_mesh", { image: "https://cdn.example.com/p.png" }, { mesh: false }), false);
	assert.deepEqual(desktopProductMeshResult("https://x/p.glb"), { ok: true, url: "https://x/p.glb", glbUrl: "https://x/p.glb", glassStandIn: false, tool: "editor_generate_product_mesh", model: "triposr", ranOn: "desktop" });
	// Routing reads the same rules from the heartbeat's features.
	const desk = (features: Record<string, string>) => ({ instanceId: "gpu-desktop-owner-1-pc", provider: "own_gpu", dedicatedUserId: "owner-1", features });
	const all = { local_still_host: "pass", local_i2v: "pass", local_image_edit: "pass", local_product_mesh: "pass" };
	assert.equal(ownGpuTakesComfy(desk(all) as never, { userId: "owner-1", tool: "editor_animate_image", args: plain }), true);
	assert.equal(ownGpuTakesComfy(desk({ ...all, local_image_edit: "fail" }) as never, { userId: "owner-1", tool: "editor_animate_image", args: plain }), false);
	assert.equal(ownGpuTakesComfy(desk(all) as never, { userId: "owner-1", tool: "editor_generate_product_mesh", args: { image: plain.image } }), true);
	assert.equal(ownGpuTakesComfy(desk(all) as never, { userId: "other", tool: "editor_generate_product_mesh", args: { image: plain.image } }), false);
	// The desktop runs the box's own runSceneJob and builds the result with the box's builder.
	const host = read("desktop/src/comfy-jobs-host.ts");
	assert.match(host, /const produced = await runSceneJob\(job, \{/);
	assert.match(host, /const result = await sceneResult\(produced, \{ tool: job\.tool, uploadMain: io\.uploadMain, uploadPart: io\.uploadPart \}\);/);
	const fleet = read("desktop/src/comfy-fleet.ts");
	assert.match(fleet, /runBoxJob\(link, job, "animate image", runHostedScene\)/);
	assert.match(fleet, /status: "done", result: desktopProductMeshResult\(url\)/);
});

test("sceneResult: the clip first, its parts after; a part that fails is left out, a clip that fails fails the job", async () => {
	const { sceneResult } = await import("../workers/ai-image-video/src/scene-result.mjs");
	const calls: string[] = [];
	const produced = { bytes: new Uint8Array([1]), contentType: "video/mp4", durationSec: 5, mode: "i2v", lastFrameBytes: new Uint8Array([2]), anchorStillBytes: new Uint8Array([3]), wanPlateBytes: new Uint8Array([4]), seed: 9, generationRecipe: { seed: 9 } };
	const result = await sceneResult(produced, {
		tool: "editor_animate_image",
		uploadMain: async () => {
			calls.push("main");
			return "https://x/clip.mp4";
		},
		uploadPart: async (part: string) => {
			calls.push(part);
			if (part === "wan-plate") throw new Error("refused");
			return `https://x/${part}`;
		},
	});
	assert.deepEqual(calls, ["main", "last-frame", "anchor-still", "wan-plate"]);
	assert.equal(result.url, "https://x/clip.mp4");
	assert.equal(result.lastFrameUrl, "https://x/last-frame");
	assert.equal(result.anchorStillUrl, "https://x/anchor-still");
	assert.equal(result.wanPlateUrl, undefined);
	assert.equal(result.generationRecipe.endImage, "https://x/anchor-still", "the anchor is the recipe's end frame");
	assert.equal(result.seed, 9);
	await assert.rejects(sceneResult(produced, { tool: "editor_animate_image", uploadMain: async () => null, uploadPart: null }), /upload was refused/);
	await assert.rejects(sceneResult({ bytes: new Uint8Array() }, { tool: "editor_animate_image", uploadMain: async () => "u", uploadPart: null }), /produced no file/);
});
