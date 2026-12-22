/**
 * Animate image on ComfyUI's own nodes (the desktop ComfyUI plan,
 * stage 3): the numbers and the prompt are the box's. The Python originals in
 * the node pack are loaded by name (ast, no ComfyUI) and run against the port
 * in lib/desktop/comfy/wan-builtin.ts, so a change on one side fails here.
 * The picture parity (a desktop clip against a box clip from the same inputs)
 * is the real-machine half of the gate.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { featureById } from "../lib/desktop/comfy/features";
import {
	BODY_LOCK_SUFFIX,
	WAN_BUILTIN_SAMPLER,
	WAN_BUILTIN_SCHEDULER,
	WAN_SHIFT,
	DEFAULT_WALK_PROMPT,
	planWanI2v,
	planWanT2v,
	savedFrames,
	WAN_BOUNDARY_T2V,
	WAN_BUILTIN_I2V_MODELS,
	WAN_BUILTIN_T2V_MODELS,
	wanBuiltinT2vGraph,
	wanSceneSize,
	wanT2vPrompt,
	WAN_NEG,
	wanBuiltinI2vGraph,
	wanI2vPrompt,
	wanNumFrames,
	wanQualityCfg,
	wanQualitySteps,
	wanSize,
	wanStepSplit,
} from "../lib/desktop/comfy/wan-builtin";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(p, "utf8");
const NODES = "workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py";

const DURATIONS = [1, 1.3, 2, 2.5, 3, 4.9, 5, 6, 12];
const FPS = [8, 12, 16, 24, 30];
const QUALITIES = ["", "draft", "fast", "motion", "standard", "full", "final", "best", "max", "FINAL "];
const STEPS = [4, 12, 20, 30, 7, 50];
const SIZES: [number, number][] = [[1024, 1024], [1920, 1080], [1080, 1920], [832, 480], [500, 300], [3000, 17], [17, 17], [1344, 768], [801, 1201]];
const PROMPTS = ["", "  ", "hold", "Still", "a dog runs.", "walks left, ", "same body size kept", "the body proportions stay", "wave hello ,. "];

/** The box's functions and constants, run in Python over the same inputs. */
function python(): Record<string, unknown> {
	const script = String.raw`
import ast, json, sys
src = open(sys.argv[1]).read()
tree = ast.parse(src)
want_f = {"_wan_num_frames", "_wan_quality_steps", "_wan_quality_cfg", "_wan_step_split", "_with_body_lock"}
want_v = {"DEFAULT_WALK_PROMPT", "BODY_LOCK_SUFFIX", "WAN_NEG", "WAN_BOUNDARY_I2V"}
keep = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in want_f) or (isinstance(n, ast.Assign) and any(getattr(t, "id", None) in want_v for t in n.targets))]
ns = {}
exec(compile(ast.Module(body=keep, type_ignores=[]), "nodes", "exec"), ns)
cases = json.loads(sys.argv[2])
class Img:
	def __init__(self, w, h): self.shape = (1, h, w, 3)
def size(w, h):
	# _wan_size is defined after other code; take its body alone.
	fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_wan_size")
	scope = {}
	exec(compile(ast.Module(body=[fn], type_ignores=[]), "nodes", "exec"), scope)
	return list(scope["_wan_size"](Img(w, h)))
def prompt(p):
	text = (p or "").strip() or ns["DEFAULT_WALK_PROMPT"]
	if text.lower() in ("slow camera push in", "still", "hold", "no motion"):
		text = ns["DEFAULT_WALK_PROMPT"]
	return ns["_with_body_lock"](text)
print(json.dumps({
	"consts": {k: ns[k] for k in ("DEFAULT_WALK_PROMPT", "BODY_LOCK_SUFFIX", "WAN_NEG", "WAN_BOUNDARY_I2V")},
	"frames": [[ns["_wan_num_frames"](d, f) for f in cases["fps"]] for d in cases["durations"]],
	"steps": [ns["_wan_quality_steps"](q) for q in cases["qualities"]],
	"cfg": [ns["_wan_quality_cfg"](q) for q in cases["qualities"]],
	"split": [list(ns["_wan_step_split"](s)) for s in cases["steps"]],
	"sizes": [size(w, h) for w, h in cases["sizes"]],
	"prompts": [prompt(p) for p in cases["prompts"]],
}))
`;
	const cases = { durations: DURATIONS, fps: FPS, qualities: QUALITIES, steps: STEPS, sizes: SIZES, prompts: PROMPTS };
	const run = spawnSync("python3", ["-I", "-c", script, NODES, JSON.stringify(cases)], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	return JSON.parse(run.stdout);
}

test("the port gives the box's numbers and prompt for every input", () => {
	const py = python() as {
		consts: Record<string, string | number>;
		frames: number[][];
		steps: number[];
		cfg: number[];
		split: [number, number][];
		sizes: [number, number][];
		prompts: string[];
	};
	assert.deepEqual(py.consts, { DEFAULT_WALK_PROMPT, BODY_LOCK_SUFFIX, WAN_NEG, WAN_BOUNDARY_I2V: 0.9 });
	assert.deepEqual(DURATIONS.map((d) => FPS.map((f) => wanNumFrames(d, f))), py.frames);
	assert.deepEqual(QUALITIES.map(wanQualitySteps), py.steps);
	assert.deepEqual(QUALITIES.map(wanQualityCfg), py.cfg);
	assert.deepEqual(STEPS.map((s) => { const r = wanStepSplit(s); return [r.steps, r.mid]; }), py.split);
	assert.deepEqual(SIZES.map(([w, h]) => { const r = wanSize(w, h); return [r.width, r.height]; }), py.sizes);
	assert.deepEqual(PROMPTS.map(wanI2vPrompt), py.prompts);
});

test("the graph: two experts at shift 8, the handover at the split, frames saved", () => {
	const plan = planWanI2v({ prompt: "a dog runs", durationSec: 3, quality: "final", seed: 42, imageWidth: 1920, imageHeight: 1080 });
	assert.deepEqual(
		{ w: plan.width, h: plan.height, frames: plan.frames, steps: plan.steps, mid: plan.mid, cfg: plan.cfg, seed: plan.seed },
		{ w: 832, h: 464, frames: 45, steps: 30, mid: wanStepSplit(30).mid, cfg: 3.5, seed: 42 },
	);
	const g = wanBuiltinI2vGraph(plan, "ae-i2v.png");
	assert.equal(g["1"].inputs.unet_name, WAN_BUILTIN_I2V_MODELS.high);
	assert.equal(g["2"].inputs.unet_name, WAN_BUILTIN_I2V_MODELS.low);
	assert.deepEqual([g["3"].inputs.shift, g["4"].inputs.shift], [8, 8]);
	assert.equal(g["5"].inputs.type, "wan");
	assert.equal(g["6"].inputs.text, "a dog runs, same body size and build, same weight, same body proportions");
	assert.equal(g["7"].inputs.text, WAN_NEG);
	assert.deepEqual(g["9"].inputs.start_image, ["10", 0]);
	assert.equal(g["10"].inputs.image, "ae-i2v.png");
	const [high, low] = [g["11"].inputs, g["12"].inputs];
	assert.deepEqual([high.model, high.latent_image, high.start_at_step, high.end_at_step, high.add_noise, high.return_with_leftover_noise], [["3", 0], ["9", 2], 0, plan.mid, "enable", "enable"]);
	assert.deepEqual([low.model, low.latent_image, low.start_at_step, low.add_noise, low.return_with_leftover_noise], [["4", 0], ["11", 0], plan.mid, "disable", "disable"]);
	assert.deepEqual([high.noise_seed, high.steps, high.cfg], [42, 30, 3.5]);
	assert.deepEqual(g["14"], { class_type: "SaveImage", inputs: { images: ["13", 0], filename_prefix: "action_editor_i2v" } });
	// Every link points at a node in the graph.
	for (const node of Object.values(g)) {
		for (const v of Object.values(node.inputs)) if (Array.isArray(v) && typeof v[0] === "string") assert.ok(g[v[0]], `${node.class_type} links ${v[0]}`);
	}
	// An explicit size wins; a random seed is never 0.
	assert.deepEqual(wanSize(480, 832), { width: 480, height: 832 });
	assert.ok(planWanI2v({ imageWidth: 10, imageHeight: 10 }, () => 0).seed >= 1);
});

test("frames come back in order, from the SaveImage node", () => {
	const history = { outputs: { "14": { images: [{ filename: "a_00010_.png" }, { filename: "a_00002_.png", subfolder: "", type: "output" }, { filename: "a_00001_.png" }] }, "9": { images: [{ filename: "x.png" }] } } };
	assert.deepEqual(savedFrames(history).map((f) => f.filename), ["a_00001_.png", "a_00002_.png", "a_00010_.png"]);
	assert.deepEqual(savedFrames({}), []);
});

test("Animate image is a built feature on built-in nodes, with ComfyUI's own file names", () => {
	const feature = featureById("animate-image");
	assert.ok(feature?.built);
	assert.deepEqual(feature.nodes, ["CLIPLoader", "CLIPTextEncode", "KSamplerAdvanced", "LoadImage", "ModelSamplingSD3", "SaveImage", "UNETLoader", "VAEDecode", "VAELoader", "WanFirstLastFrameToVideo", "WanImageToVideo"]);
	// An end frame (a caller's endImage, a stand-up or shot-change still) travels through ComfyUI's own first-last node.
	const ends = wanBuiltinI2vGraph(planWanI2v({ imageWidth: 832, imageHeight: 480, seed: 1 }), "start.png", "x", "end.png") as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
	assert.equal(ends["9"].class_type, "WanFirstLastFrameToVideo");
	assert.deepEqual(ends["9"].inputs.end_image, ["15", 0]);
	assert.deepEqual(ends["15"], { class_type: "LoadImage", inputs: { image: "end.png" } });
	assert.deepEqual(feature.files.map((f) => `${f.folder}/${f.name}`).sort(), [
		"diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
		"diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
		"text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
		"vae/wan_2.1_vae.safetensors",
	]);
	for (const f of feature.files) assert.match(f.url, /^https:\/\/huggingface\.co\/Comfy-Org\/Wan_2\.2_ComfyUI_Repackaged\/resolve\//);
	assert.match(readFileSync("desktop/src/comfy.ts", "utf8"), /if \(kind === "i2v"\) return submitI2v\(form, res, settings\.origin\);/);
});

// --- Text to video (stage 7) -----------------------------------------------

const SCENE_SIZES: { width?: number; height?: number; ratio?: string; orientation?: string }[] = [
	{},
	{ width: 1920, height: 1080 },
	{ width: 1080, height: 1920 },
	{ width: 500, height: 500 },
	{ width: 100, height: 60 },
	{ width: 10, height: 900 },
	{ ratio: "9:16" },
	{ ratio: "1 / 1" },
	{ ratio: "vertical" },
	{ ratio: "4:3" },
	{ orientation: "portrait" },
	{ orientation: "Square" },
	{ orientation: "landscape" },
	{ ratio: "16:9", orientation: "portrait" },
];

test("Text to video: the box's T2V boundary, scene size and prompt", () => {
	const script = String.raw`
import ast, json, sys
tree = ast.parse(open(sys.argv[1]).read())
names = {"_wan_step_split", "_resolve_scene_size", "_clamp_scene_wh", "_norm_scene_ratio", "_norm_scene_orientation", "_snap16"}
consts = {"WAN_BOUNDARY_I2V", "WAN_BOUNDARY_T2V", "SCENE_PRESETS", "SCENE_MAX_LONG", "SCENE_MAX_SHORT"}
keep = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in names) or (isinstance(n, ast.Assign) and any(getattr(t, "id", None) in consts for t in n.targets))]
ns = {}
exec(compile(ast.Module(body=keep, type_ignores=[]), "nodes", "exec"), ns)
cases = json.loads(sys.argv[2])
print(json.dumps({
	"boundary": ns["WAN_BOUNDARY_T2V"],
	"split": [list(ns["_wan_step_split"](s, shift=8.0, boundary=ns["WAN_BOUNDARY_T2V"])) for s in cases["steps"]],
	"sizes": [list(ns["_resolve_scene_size"](width=c.get("width", 0), height=c.get("height", 0), ratio=c.get("ratio", ""), orientation=c.get("orientation", ""), image=None, default_t2v=True)) for c in cases["sizes"]],
}))
`;
	const run = spawnSync("python3", ["-I", "-c", script, NODES, JSON.stringify({ steps: STEPS, sizes: SCENE_SIZES })], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	const py = JSON.parse(run.stdout) as { boundary: number; split: [number, number][]; sizes: [number, number][] };
	assert.equal(py.boundary, WAN_BOUNDARY_T2V);
	assert.deepEqual(STEPS.map((n) => { const r = wanStepSplit(n, 8, WAN_BOUNDARY_T2V); return [r.steps, r.mid]; }), py.split);
	assert.deepEqual(SCENE_SIZES.map((c) => { const r = wanSceneSize(c); return [r.width, r.height]; }), py.sizes);
	// _run_wan_t2v takes the prompt as written: no body lock, the walk only when empty.
	assert.equal(wanT2vPrompt("  a fox in snow  "), "a fox in snow");
	assert.equal(wanT2vPrompt(""), DEFAULT_WALK_PROMPT);
	assert.match(read(NODES), /prompt = \(motion_prompt or ""\)\.strip\(\) or DEFAULT_WALK_PROMPT/);
});

test("Text to video graph: T2V experts on an empty latent, the I2V loaders and hand-over", () => {
	const plan = planWanT2v({ prompt: "a fox in snow", durationSec: 5, quality: "final", seed: 7, ratio: "9:16" });
	assert.deepEqual(
		{ w: plan.width, h: plan.height, frames: plan.frames, steps: plan.steps, mid: plan.mid, cfg: plan.cfg },
		{ w: 480, h: 832, frames: wanNumFrames(5, 16), steps: 30, mid: wanStepSplit(30, 8, WAN_BOUNDARY_T2V).mid, cfg: 3.5 },
	);
	const g = wanBuiltinT2vGraph(plan, "t");
	assert.deepEqual([g["1"].inputs.unet_name, g["2"].inputs.unet_name], [WAN_BUILTIN_T2V_MODELS.high, WAN_BUILTIN_T2V_MODELS.low]);
	assert.deepEqual(g["9"], { class_type: "EmptyHunyuanLatentVideo", inputs: { width: 480, height: 832, length: plan.frames, batch_size: 1 } });
	assert.deepEqual([g["11"].inputs.positive, g["11"].inputs.negative, g["11"].inputs.latent_image], [["6", 0], ["7", 0], ["9", 0]]);
	assert.deepEqual([g["12"].inputs.latent_image, g["12"].inputs.start_at_step], [["11", 0], plan.mid]);
	assert.equal(g["7"].inputs.text, WAN_NEG);
	assert.ok(!Object.values(g).some((n) => n.class_type === "LoadImage" || n.class_type === "WanImageToVideo"));
	for (const node of Object.values(g)) {
		for (const v of Object.values(node.inputs)) if (Array.isArray(v) && typeof v[0] === "string") assert.ok(g[v[0]], `${node.class_type} links ${v[0]}`);
	}
	const feature = featureById("text-to-video");
	assert.ok(feature?.built);
	assert.deepEqual(feature.jobKinds, ["t2v"]);
	assert.deepEqual(feature.nodes, ["CLIPLoader", "CLIPTextEncode", "EmptyHunyuanLatentVideo", "KSamplerAdvanced", "ModelSamplingSD3", "SaveImage", "UNETLoader", "VAEDecode", "VAELoader"]);
	assert.deepEqual(feature.files.map((f) => f.name).sort(), Object.values(WAN_BUILTIN_T2V_MODELS).sort());
	assert.match(read("desktop/src/comfy.ts"), /if \(kind === "t2v"\) return submitT2v\(form, res, settings\.origin\);/);
	// The submit route once refused t2v: it was missing from the kinds it knows.
	assert.match(read("desktop/src/comfy.ts"), /const known = [^\n]*kind === "t2v"/);
	// The editor sends a silent backend t2v scene here, and nothing with a script or a clip.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /if \(tool === "editor_animate_scene" && localTextToVideo\(args\)\) return "t2v";/);
	assert.match(ops, /function localTextToVideo[\s\S]{0,400}str\(args\.script\)\.trim\(\)[\s\S]{0,200}args\.continueFrom/);
});

test("the built-in graphs sample as the box does: dpm++_sde is DPM-Solver++(2M) SDE on the same sigmas", () => {
	assert.equal(WAN_BUILTIN_SAMPLER, "dpmpp_2m_sde");
	assert.equal(WAN_BUILTIN_SCHEDULER, "simple");
	// The box's default scheduler is still dpm++_sde (nodes.py _wan_scheduler).
	assert.match(readFileSync("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py", "utf8"), /os\.environ\.get\("WORKER_WAN_SCHEDULER"\) or "dpm\+\+_sde"/);
	for (const graph of [
		wanBuiltinI2vGraph(planWanI2v({ prompt: "walk", durationSec: 3, quality: "", seed: 7, imageWidth: 832, imageHeight: 480 }), "in.png", "out"),
		wanBuiltinT2vGraph(planWanT2v({ prompt: "a street", durationSec: 3, quality: "", seed: 7, width: null, height: null, ratio: "", orientation: "" }), "out"),
	]) {
		const samplers = Object.values(graph).filter((node) => (node as { class_type: string }).class_type === "KSamplerAdvanced") as { inputs: Record<string, unknown> }[];
		assert.equal(samplers.length, 2);
		for (const node of samplers) {
			assert.equal(node.inputs.sampler_name, "dpmpp_2m_sde");
			assert.equal(node.inputs.scheduler, "simple");
		}
	}
	// The wrapper's FlowDPMSolverMultistepScheduler sigmas (fm_solvers.py at a7439db) against
	// ComfyUI's simple schedule over ModelSamplingSD3's table, both at shift 8.
	// Compared before the shift: the wrapper's linspace between its shifted ends (fm_solvers.py
	// set_timesteps, then shifted once more), and ComfyUI's simple picks from a table of 1000
	// timesteps, so they part by at most one table step (1/1000) plus the wrapper's top end.
	const shifted = (x: number) => (WAN_SHIFT * x) / (1 + (WAN_SHIFT - 1) * x);
	const top = shifted(0.999);
	for (const steps of [6, 20, 30, 40]) {
		for (let i = 0; i < steps; i++) {
			const wrapper = top * (1 - i / steps);
			const comfy = (1000 - Math.floor((i * 1000) / steps)) / 1000;
			assert.ok(Math.abs(wrapper - comfy) <= 0.0012, `${steps} steps, step ${i}: ${wrapper} vs ${comfy}`);
		}
	}
});

test("Fast previews: a draft takes lightx2v's Apache-2.0 4-step pair on both experts at CFG 1; other tiers never do", async () => {
	const wan = await import("../lib/desktop/comfy/wan-builtin");
	const base = { imageWidth: 832, imageHeight: 480, seed: 1 };
	const draft = wan.planWanI2v({ ...base, quality: "draft", draftLora: true });
	assert.equal(draft.lora, true);
	assert.equal(draft.steps, wan.WAN_DRAFT_LORA_STEPS);
	assert.equal(draft.cfg, 1);
	assert.ok(draft.mid > 0 && draft.mid < draft.steps);
	// Without the pair a draft is the ordinary 12 steps; standard and final ignore it.
	assert.equal(wan.planWanI2v({ ...base, quality: "draft" }).steps, 12);
	assert.equal(wan.planWanI2v({ ...base, quality: "final", draftLora: true }).lora, undefined);
	assert.equal(wan.planWanI2v({ ...base, quality: "standard", draftLora: true }).steps, 20);
	const g = wan.wanBuiltinI2vGraph(draft, "a.png") as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
	assert.deepEqual(g["16"].inputs, { model: ["1", 0], lora_name: wan.WAN_DRAFT_LORAS.high, strength_model: 1 });
	assert.deepEqual(g["17"].inputs, { model: ["2", 0], lora_name: wan.WAN_DRAFT_LORAS.low, strength_model: 1 });
	assert.deepEqual(g["3"].inputs.model, ["16", 0]);
	assert.deepEqual(g["4"].inputs.model, ["17", 0]);
	assert.equal(g["11"].inputs.steps, 4);
	const plain = wan.wanBuiltinI2vGraph(wan.planWanI2v({ ...base, quality: "draft" }), "a.png") as Record<string, { class_type: string }>;
	assert.ok(!Object.values(plain).some((n) => n.class_type === "LoraLoaderModelOnly"));
	// The row's files are the boxes' own stack-plan rows (pinned revision and sha256).
	const { featureById } = await import("../lib/desktop/comfy/features");
	const row = featureById("fast-previews");
	assert.deepEqual(row?.jobKinds, [wan.WAN_DRAFT_KIND]);
	assert.deepEqual(row?.nodes, ["LoraLoaderModelOnly"]);
	assert.deepEqual(
		row?.files.map((f) => `${f.folder}/${f.name}`),
		[wan.WAN_DRAFT_LORAS.high, wan.WAN_DRAFT_LORAS.low, wan.WAN_DRAFT_LORAS_T2V.high, wan.WAN_DRAFT_LORAS_T2V.low].map((n) => `loras/${n}`),
	);
	// Text to video's draft: its own pair from the same release, the same 4 steps at CFG 1.
	const t2v = wan.planWanT2v({ prompt: "a beach", quality: "draft", draftLora: true, seed: 1 });
	assert.deepEqual([t2v.lora, t2v.steps, t2v.cfg], [true, 4, 1]);
	assert.equal(wan.planWanT2v({ prompt: "a beach", quality: "final", draftLora: true, seed: 1 }).lora, undefined);
	const tg = wan.wanBuiltinT2vGraph(t2v) as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
	assert.deepEqual(tg["16"].inputs.lora_name, wan.WAN_DRAFT_LORAS_T2V.high);
	assert.deepEqual(tg["17"].inputs.lora_name, wan.WAN_DRAFT_LORAS_T2V.low);
	assert.deepEqual([tg["3"].inputs.model, tg["4"].inputs.model], [["16", 0], ["17", 0]]);
	assert.ok(row?.files.every((f) => f.url.includes("lightx2v/Wan2.2-Distill-Loras/resolve/57adea585d1d") && f.sha256));
});
