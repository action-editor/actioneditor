/**
 * A clip made on this computer's Local AI is drawn in the shape that was asked for.
 *
 * Until 2026-12-27 every one followed its picture, whatever ratio or size the call named: the desktop
 * app's catalogue listed no shape for a clip, the editor sends only what a catalogue lists, and the
 * app never read one. Text to video was not in the catalogue at all, so the editor refused it. The
 * model a call chose and the shape picked in the Hugging Face form were dropped in the same way.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { localInfo } from "../lib/desktop/comfy/job-api";
import { planWan5b } from "../lib/desktop/comfy/wan-5b";
import { planWanI2v, planWanT2v } from "../lib/desktop/comfy/wan-builtin";
import { planWanS2v } from "../lib/desktop/comfy/wan-s2v-builtin";
import { type GpuMachineValues, runMachineJob } from "../packages/actioneditor-editor/services/gpu-machine";
import { runStudioJob } from "../packages/actioneditor-editor/services/hf-studio-runner";

const ROOT = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const NODES = join(ROOT, "workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
const CLIPS = ["i2v", "t2v", "talking_s2v", "talking_scene"];
const file = (name: string, type: string) => new File(["x"], name, { type });

/** What a call may name, and the picture it starts from. */
const ASKS = [
	{},
	{ ratio: "9:16" },
	{ ratio: "16:9" },
	{ ratio: "1:1" },
	{ ratio: "widescreen" },
	{ ratio: "4:5" },
	{ orientation: "portrait" },
	{ orientation: "landscape" },
	{ orientation: "Square" },
	{ ratio: "16:9", orientation: "portrait" },
	{ width: 480, height: 608 },
	{ width: 1080, height: 1920 },
	{ width: 1080, height: 1920, ratio: "16:9" },
	{ width: 832, height: 480 },
	{ width: 0, height: 480 },
];
const STILLS = [
	{ width: 1024, height: 1024 },
	{ width: 1344, height: 768 },
	{ width: 1080, height: 1920 },
	{ width: 640, height: 480 },
];

test("Local AI's clips have the size the boxes give the same call and picture", () => {
	const script = String.raw`
import ast, json, sys
tree = ast.parse(open(sys.argv[1]).read())
names = {"_resolve_scene_size", "_clamp_scene_wh", "_norm_scene_ratio", "_norm_scene_orientation", "_snap16", "_wan_size", "_snap5b"}
consts = {"SCENE_PRESETS", "SCENE_MAX_LONG", "SCENE_MAX_SHORT", "TI2V5B_MULTIPLE"}
keep = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in names) or (isinstance(n, ast.Assign) and any(getattr(t, "id", None) in consts for t in n.targets))]
ns = {}
exec(compile(ast.Module(body=keep, type_ignores=[]), "nodes", "exec"), ns)
class Still:
	def __init__(self, s):
		self.shape = (1, s["height"], s["width"], 3)
out = []
for ask in json.loads(sys.argv[2]):
	row = []
	for still in [None, *json.loads(sys.argv[3])]:
		w, h = ns["_resolve_scene_size"](width=ask.get("width", 0), height=ask.get("height", 0), ratio=ask.get("ratio", ""), orientation=ask.get("orientation", ""), image=Still(still) if still else None)
		row.append([w, h, ns["_snap5b"](w), ns["_snap5b"](h)])
	out.append(row)
print(json.dumps(out))
`;
	const run = spawnSync("python3", ["-I", "-c", script, NODES, JSON.stringify(ASKS), JSON.stringify(STILLS)], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	const box = JSON.parse(run.stdout) as number[][][];
	const base = { prompt: "waves", quality: "", seed: 7 };
	ASKS.forEach((ask, a) => {
		const label = JSON.stringify(ask);
		const [w, h, w5, h5] = box[a][0];
		const words = planWanT2v({ ...base, durationSec: 3, ...ask });
		assert.deepEqual([words.width, words.height], [w, h], `${label}, from words`);
		const small = planWan5b({ ...base, durationSec: 3, ...ask });
		assert.deepEqual([small.width, small.height], [w5, h5], `${label}, from words on the 5B`);
		STILLS.forEach((still, s) => {
			const [bw, bh, bw5, bh5] = box[a][s + 1];
			const from = `${label}, from a ${still.width} × ${still.height} picture`;
			const picture = { imageWidth: still.width, imageHeight: still.height };
			const clip = planWanI2v({ ...base, durationSec: 3, ...ask, ...picture });
			assert.deepEqual([clip.width, clip.height], [bw, bh], from);
			const talk = planWanS2v({ ...base, audioSec: 2, ...ask, ...picture });
			assert.deepEqual([talk.width, talk.height], [bw, bh], `${from}, talking`);
			const clip5 = planWan5b({ ...base, durationSec: 3, ...ask, ...picture });
			assert.deepEqual([clip5.width, clip5.height], [bw5, bh5], `${from}, on the 5B`);
		});
	});
});

/** The desktop app's job API: its real catalogue, and what each job's form held. */
function desktopApp(kinds: string[]) {
	const forms: FormData[] = [];
	const fetchImpl = async (url: string, init?: RequestInit) => {
		if (url.endsWith("/api/v1/info")) return Response.json(localInfo(kinds, false));
		if (url.endsWith("/api/v1/jobs")) forms.push(init?.body as FormData);
		if (url.endsWith("/files/0")) return new Response(new Blob(["clip"], { type: "video/mp4" }), { headers: { "content-type": "video/mp4" } });
		return Response.json({ id: "j1", kind: "i2v", status: "done", files: ["/api/v1/jobs/j1/files/0"] });
	};
	return { forms, fetchImpl };
}

test("the shape a call names reaches the desktop app, for every kind of clip it makes", async () => {
	assert.deepEqual(localInfo(CLIPS, false).kinds.map((kind) => kind.kind), CLIPS, "text to video is offered too");
	const app = desktopApp(CLIPS);
	const config = { url: "http://127.0.0.1:4811", key: "k" };
	const inputs: Record<string, GpuMachineValues> = {
		t2v: { motionPrompt: "a fox in snow", durationSec: 3 },
		i2v: { image: file("a.png", "image/png"), motionPrompt: "waves", durationSec: 3 },
		talking_s2v: { image: file("a.png", "image/png"), audio: file("s.wav", "audio/wav") },
		talking_scene: { image: file("a.png", "image/png"), audio: file("s.wav", "audio/wav") },
	};
	const sent = async (kind: string, ask: GpuMachineValues) => {
		await runMachineJob(config, kind, { ...inputs[kind], ...ask }, { fetchImpl: app.fetchImpl, intervalMs: 1 });
		const form = app.forms.at(-1) as FormData;
		return ["width", "height"].map((name) => form.get(name));
	};
	for (const kind of CLIPS) {
		assert.deepEqual(await sent(kind, { ratio: "9:16" }), ["480", "832"], kind);
		assert.deepEqual(await sent(kind, { orientation: "landscape" }), ["832", "480"], kind);
		assert.deepEqual(await sent(kind, { width: 1080, height: 1350 }), ["480", "608"], kind);
		assert.deepEqual(await sent(kind, {}), [null, null], `${kind}: with none named the clip keeps its picture's shape`);
	}
	// What the form carries is a frame the planners draw as it is.
	for (const { width, height } of localInfo(["i2v"], false).kinds[0].fields.find((f) => f.type === "frame")?.options ?? []) {
		const plan = planWanI2v({ prompt: "", durationSec: 3, quality: "", seed: 1, width, height, imageWidth: 1024, imageHeight: 1024 });
		assert.ok(Math.abs(plan.width / plan.height / (width / height) - 1) < 0.05, `${width} × ${height} → ${plan.width} × ${plan.height}`);
	}
});

test("the model a call chose reaches the machine, as its seed does", async () => {
	const app = desktopApp(["i2v", "image_edit"]);
	const config = { url: "http://127.0.0.1:4811", key: "k" };
	const picture = { image: file("a.png", "image/png") };
	await runMachineJob(config, "i2v", { ...picture, model: "wan-5b", seed: 7 }, { fetchImpl: app.fetchImpl, intervalMs: 1 });
	await runMachineJob(config, "image_edit", { ...picture, prompt: "blue", model: "qwen-edit-2511" }, { fetchImpl: app.fetchImpl, intervalMs: 1 });
	await runMachineJob(config, "i2v", { ...picture }, { fetchImpl: app.fetchImpl, intervalMs: 1 });
	assert.deepEqual(app.forms.map((form) => form.get("model")), ["wan-5b", "qwen-edit-2511", null]);
	// Both kinds of machine read it.
	assert.match(read("desktop/src/comfy.ts"), /wantsWan5bForm\(form\.get\("model"\)\)/);
	assert.match(read("workers/gpu-panel/gpu-panel.mjs"), /String\(fields\.model \|\| ""\)\.trim\(\) \? \{ model:/);
});

test("the desktop app reads that shape for every clip it plans, its account jobs too", () => {
	// Electron's main process does not load here, so its calls are read: each plan gets the form's shape.
	const app = read("desktop/src/comfy.ts");
	const plans = [...app.matchAll(/= (planWan(?:I2v|T2v|S2v|5b))\(\{([\s\S]*?)\n\t+\}\);/g)];
	assert.deepEqual(plans.map((m) => m[1]).sort(), ["planWan5b", "planWan5b", "planWanI2v", "planWanS2v", "planWanT2v"]);
	for (const [, name, fields] of plans) assert.match(fields, /\.\.\.askedShape\(form\)/, name);
	const helper = app.slice(app.indexOf("function askedShape("), app.indexOf("async function submitI2v"));
	for (const name of ["width", "height", "ratio", "orientation"]) assert.match(helper, new RegExp(`form\\.get\\("${name}"\\)`));
	const host = read("desktop/src/comfy-jobs-host.ts");
	const hosted = [...host.matchAll(/= (planWan(?:I2v|S2v|5b))\(\{([\s\S]*?)\n\t+\}\);/g)];
	assert.deepEqual(hosted.map((m) => m[1]).sort(), ["planWan5b", "planWanI2v", "planWanS2v"]);
	for (const [, name, fields] of hosted) assert.match(fields, /\.\.\.shape,/, name);
	assert.match(host, /const shape = \{ width: num\(inputs\.width\), height: num\(inputs\.height\), ratio: String\(inputs\.ratio \?\? ""\), orientation: String\(inputs\.orientation \?\? ""\) \};/);
});

test("the shape picked in the Hugging Face form reaches the studio", async () => {
	const started: Record<string, unknown>[] = [];
	const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
		if (init?.method === "PUT") return new Response(null, { status: 200 });
		if (url !== "/api/compute/huggingface/studio") return Response.json({});
		const body = JSON.parse(String(init?.body)) as { op: string; types?: string[]; data?: [string, Record<string, unknown>] };
		if (body.op === "inputs") return Response.json({ inputs: (body.types ?? []).map((_, i) => ({ name: `upload:${i}`, path: `p${i}`, uploadUrl: `https://put.test/${i}` })) });
		if (body.data) started.push(body.data[1]);
		return Response.json({ error: "Enough for the test." }, { status: 503 });
	};
	const real = globalThis.createImageBitmap;
	globalThis.createImageBitmap = (async () => ({ width: 1024, height: 1024, close() {} })) as unknown as typeof createImageBitmap;
	const run = (kind: string, values: GpuMachineValues) => assert.rejects(runStudioJob(kind, values, { fetchImpl, workflow: {} }), /Enough/);
	try {
		await run("txt2img", { prompt: "a mug", aspectRatio: "9:16" });
		await run("txt2img", { prompt: "a mug" });
		await run("i2v", { image: file("a.png", "image/png"), motionPrompt: "waves", aspectRatio: "9:16" });
		await run("i2v", { image: file("a.png", "image/png"), motionPrompt: "waves" });
		await run("talking_scene", { image: file("a.png", "image/png"), audio: file("s.wav", "audio/wav"), aspectRatio: "16:9" });
		// Pixels a caller measured still win over a form's ratio.
		await run("txt2img", { prompt: "a mug", aspectRatio: "9:16", width: 1024, height: 1024 });
	} finally {
		globalThis.createImageBitmap = real;
	}
	assert.deepEqual(started.map((p) => p.size ?? p.shape), ["9:16", "1:1", "Portrait 480p", "Portrait 480p", "landscape", "1:1"]);
	// The third is the 9:16 frame itself, the fourth the square of its picture.
	assert.deepEqual([started[2].width, started[3].width], [undefined, 640]);
});
