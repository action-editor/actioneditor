/**
 * Talking video and Talking scene on ComfyUI's own S2V nodes
 * (the desktop ComfyUI plan, D14). The box's Python (nodes.py
 * `_run_wan_s2v`) is loaded by name and run against the port in
 * lib/desktop/comfy/wan-s2v-builtin.ts, so a change on one side fails here.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { featureById } from "../lib/desktop/comfy/features";
import { DEFAULT_WALK_PROMPT, WAN_NEG, wanQualitySteps } from "../lib/desktop/comfy/wan-builtin";
import {
	planWanS2v,
	S2V_CFG,
	S2V_CHUNK_AUDIO_FRAMES,
	S2V_CHUNK_FRAMES,
	S2V_MAX_CHUNKS,
	s2vChunks,
	s2vDecodedFrames,
	s2vNumFrames,
	s2vPrompt,
	WAN_S2V_FILES,
	WAN_S2V_MODELS,
	wanS2vGraph,
	wanS2vNodes,
	wavSeconds,
} from "../lib/desktop/comfy/wan-s2v-builtin";
import { readSource } from "./helpers/read-source";

const NODES = "workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py";
const DURATIONS = [0.1, 1, 1.3, 2, 3.3, 4.8, 4.9, 5, 6, 12];
const FPS = [8, 16, 24];
const LONG = [0, 0.1, 3, 4.8, 5, 5.1, 8, 10, 11, 12, 12.3, 17.3, 20, 60];
const PROMPTS = ["", "  ", "Still", "talks to camera.", "nods, ", "same body size kept"];

function python(): { consts: Record<string, string | number>; frames: number[][]; chunks: number[][]; prompts: string[] } {
	const script = String.raw`
import ast, json, sys
tree = ast.parse(open(sys.argv[1]).read())
want_f = {"_s2v_num_frames", "_s2v_chunks", "_with_body_lock"}
want_v = {"S2V_UNET", "S2V_AUDIO_ENCODER", "S2V_CLIP", "S2V_VAE", "S2V_CHUNK_FRAMES", "S2V_CHUNK_AUDIO_FRAMES", "S2V_MAX_CHUNKS", "S2V_CFG", "DEFAULT_WALK_PROMPT", "BODY_LOCK_SUFFIX", "WAN_NEG"}
keep = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in want_f) or (isinstance(n, ast.Assign) and any(getattr(t, "id", None) in want_v for t in n.targets))]
ns = {}
exec(compile(ast.Module(body=keep, type_ignores=[]), "nodes", "exec"), ns)
cases = json.loads(sys.argv[2])
print(json.dumps({
	"consts": {k: ns[k] for k in sorted(want_v)},
	"frames": [[ns["_s2v_num_frames"](d, f) for f in cases["fps"]] for d in cases["durations"]],
	"chunks": [ns["_s2v_chunks"](d, 16) for d in cases["long"]],
	# _run_wan_s2v: _with_body_lock((motion_prompt or "").strip() or DEFAULT_WALK_PROMPT)
	"prompts": [ns["_with_body_lock"]((p or "").strip() or ns["DEFAULT_WALK_PROMPT"]) for p in cases["prompts"]],
}))
`;
	const run = spawnSync("python3", ["-I", "-c", script, NODES, JSON.stringify({ durations: DURATIONS, fps: FPS, prompts: PROMPTS, long: LONG })], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	return JSON.parse(run.stdout);
}

test("the port gives the box's files, chunk, guidance and prompt", () => {
	const py = python();
	assert.deepEqual(
		{
			S2V_UNET: py.consts.S2V_UNET,
			S2V_AUDIO_ENCODER: py.consts.S2V_AUDIO_ENCODER,
			S2V_CLIP: py.consts.S2V_CLIP,
			S2V_VAE: py.consts.S2V_VAE,
			S2V_CHUNK_FRAMES: py.consts.S2V_CHUNK_FRAMES,
			S2V_CHUNK_AUDIO_FRAMES: py.consts.S2V_CHUNK_AUDIO_FRAMES,
			S2V_MAX_CHUNKS: py.consts.S2V_MAX_CHUNKS,
			S2V_CFG: py.consts.S2V_CFG,
			DEFAULT_WALK_PROMPT: py.consts.DEFAULT_WALK_PROMPT,
			WAN_NEG: py.consts.WAN_NEG,
		},
		{
			S2V_UNET: WAN_S2V_MODELS.unet,
			S2V_AUDIO_ENCODER: WAN_S2V_MODELS.audioEncoder,
			S2V_CLIP: WAN_S2V_MODELS.textEncoder,
			S2V_VAE: WAN_S2V_MODELS.vae,
			S2V_CHUNK_FRAMES,
			S2V_CHUNK_AUDIO_FRAMES,
			S2V_MAX_CHUNKS,
			S2V_CFG,
			DEFAULT_WALK_PROMPT,
			WAN_NEG,
		},
	);
	assert.deepEqual(DURATIONS.map((d) => FPS.map((f) => s2vNumFrames(d, f))), py.frames);
	assert.deepEqual(PROMPTS.map(s2vPrompt), py.prompts);
	// The box chains the same chunks as the desktop since 2026-12-03.
	assert.deepEqual(LONG.map(s2vChunks), py.chunks);
});

test("a longer line goes on in chunks of 77, the last cut to the speech", () => {
	assert.deepEqual(s2vChunks(3), [45]);
	assert.deepEqual(s2vChunks(4.8), [77]);
	assert.deepEqual(s2vChunks(5), [77]);
	assert.deepEqual(s2vChunks(8), [77, 45]);
	assert.deepEqual(s2vChunks(10), [77, 77]);
	assert.deepEqual(s2vChunks(11), [77, 77, 13]);
	assert.equal(s2vChunks(60).length, S2V_MAX_CHUNKS);
	for (const chunk of s2vChunks(17.3)) assert.equal((chunk - 1) % 4, 0);
	assert.equal(s2vDecodedFrames([77]), 77);
	assert.equal(s2vDecodedFrames([77, 45]), 77 + 48);
	// The clip runs past the last word; an asked length longer than the speech wins.
	const plan = planWanS2v({ audioSec: 7.7, imageWidth: 1080, imageHeight: 1920, seed: 9, quality: "final" });
	assert.deepEqual(
		{ w: plan.width, h: plan.height, chunks: plan.chunks, steps: plan.steps, cfg: plan.cfg, fps: plan.fps, seed: plan.seed },
		{ w: 464, h: 832, chunks: [77, 45], steps: wanQualitySteps("final"), cfg: 6, fps: 16, seed: 9 },
	);
	assert.deepEqual(planWanS2v({ audioSec: 2, durationSec: 4, imageWidth: 832, imageHeight: 480, seed: 1 }).chunks, [61]);
	assert.ok(planWanS2v({ audioSec: 1, imageWidth: 10, imageHeight: 10 }, () => 0).seed >= 1);
});

test("the graph: native S2V, extended per chunk, joined on time, decoded once", () => {
	const plan = planWanS2v({ prompt: "talks to camera", audioSec: 12, imageWidth: 832, imageHeight: 480, seed: 5 });
	assert.deepEqual(plan.chunks, [77, 77, 37]);
	const g = wanS2vGraph(plan, "still.png", "speech.wav");
	assert.equal(g["1"].inputs.unet_name, WAN_S2V_MODELS.unet);
	assert.equal(g["2"].inputs.type, "wan");
	assert.equal(g["6"].inputs.audio_encoder_name, WAN_S2V_MODELS.audioEncoder);
	assert.equal(g["7"].inputs.audio, "speech.wav");
	assert.equal(g["9"].inputs.image, "still.png");
	assert.equal(g["4"].inputs.text, "talks to camera, same body size and build, same weight, same body proportions");
	assert.deepEqual([g["10"].inputs.length, g["10"].inputs.ref_image, g["10"].inputs.audio_encoder_output], [77, ["9", 0], ["8", 0]]);
	const ks = g["11"].inputs;
	assert.deepEqual([ks.sampler_name, ks.scheduler, ks.cfg, ks.seed, ks.denoise], ["uni_pc", "simple", 6, 5, 1]);
	// Chunk 2 carries on from chunk 1's latent; chunk 3 from the two joined.
	assert.deepEqual([g["20"].class_type, g["20"].inputs.video_latent, g["20"].inputs.length], ["WanSoundImageToVideoExtend", ["11", 0], 77]);
	assert.deepEqual(g["22"].inputs, { samples1: ["11", 0], samples2: ["21", 0], dim: "t" });
	assert.deepEqual([g["23"].inputs.video_latent, g["23"].inputs.length], [["22", 0], 37]);
	assert.deepEqual(g["89"].inputs.samples, ["25", 0]);
	assert.equal(g["90"].class_type, "SaveImage");
	for (const node of Object.values(g)) {
		for (const v of Object.values(node.inputs)) if (Array.isArray(v) && typeof v[0] === "string") assert.ok(g[v[0]], `${node.class_type} links ${v[0]}`);
	}
	// One chunk: no extend nodes at all.
	const short = wanS2vGraph(planWanS2v({ audioSec: 2, imageWidth: 832, imageHeight: 480, seed: 1 }), "a.png", "a.wav");
	assert.ok(!Object.values(short).some((n) => n.class_type === "WanSoundImageToVideoExtend"));
	assert.deepEqual(short["89"].inputs.samples, ["11", 0]);
});

test("the speech's length comes from the WAV the app writes", () => {
	const wav = (seconds: number, extra = 0) => {
		const data = Math.round(seconds * 16000) * 2;
		const buf = new Uint8Array(44 + extra + data);
		const v = new DataView(buf.buffer);
		const put = (at: number, s: string) => [...s].forEach((c, i) => { buf[at + i] = c.charCodeAt(0); });
		put(0, "RIFF");
		v.setUint32(4, buf.length - 8, true);
		put(8, "WAVE");
		put(12, "fmt ");
		v.setUint32(16, 16, true);
		v.setUint16(20, 1, true);
		v.setUint16(22, 1, true);
		v.setUint32(24, 16000, true);
		v.setUint32(28, 32000, true);
		v.setUint16(32, 2, true);
		v.setUint16(34, 16, true);
		let at = 36;
		if (extra) {
			put(at, "LIST");
			v.setUint32(at + 4, extra - 8, true);
			at += extra;
		}
		put(at, "data");
		v.setUint32(at + 4, data, true);
		return buf;
	};
	assert.equal(wavSeconds(wav(2.5)), 2.5);
	assert.equal(wavSeconds(wav(1, 26)), 1);
	assert.equal(wavSeconds(new Uint8Array(10)), null);
	assert.equal(wavSeconds(new TextEncoder().encode("ID3".padEnd(64, "x"))), null);
});

test("Talking video and Talking scene are built, pinned, and routed", () => {
	const nodes = ["AudioEncoderEncode", "AudioEncoderLoader", "CLIPLoader", "CLIPTextEncode", "KSampler", "LatentConcat", "LoadAudio", "LoadImage", "SaveImage", "UNETLoader", "VAEDecode", "VAELoader", "WanSoundImageToVideo", "WanSoundImageToVideoExtend"];
	assert.deepEqual(wanS2vNodes(), nodes);
	for (const id of ["talking-video", "talking-scene"] as const) {
		const feature = featureById(id);
		assert.ok(feature?.built, id);
		assert.deepEqual(feature.nodes, nodes);
		assert.equal(feature.files.length, 4);
	}
	for (const file of WAN_S2V_FILES) {
		assert.match(file.sha256 ?? "", /^[0-9a-f]{64}$/, file.name);
		assert.match(file.url, /^https:\/\/huggingface\.co\/Comfy-Org\/Wan-2\.2\/resolve\/[0-9a-f]{40}\/split_files\//);
		assert.ok(file.url.endsWith(`/${file.folder}/${file.name}`), file.name);
	}
	const comfy = readFileSync("desktop/src/comfy.ts", "utf8");
	assert.match(comfy, /if \(talking\) return submitTalking\(kind, form, res, settings\.origin\);/);
	// The clip carries the speech: the shared join (comfy-wan-run.ts) is given it.
	assert.match(comfy, /saveNode: "90",[\s\S]{0,120}audio: wav,/);
	assert.match(readFileSync("desktop/src/comfy-wan-run.ts", "utf8"), /framesToMp4\(.*opts\.audio\)/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /editor_animate_scene: "talking_scene"/);
	assert.match(readFileSync("packages/actioneditor-editor/services/mcp-relay-handlers.ts", "utf8"), /onOwnMachine\("editor_animate_scene"/);
});
