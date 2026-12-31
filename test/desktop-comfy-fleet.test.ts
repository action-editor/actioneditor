/**
 * The desktop app as the account's own GPU machine (the desktop ComfyUI plan,
 * stage 5): a `gpu-desktop-…` own_gpu row takes only the plain stills whose
 * Local AI feature its heartbeat reports ready (lib/fleet/own-gpu.ts,
 * lib/desktop/comfy/fleet-job.ts), and the app reports results in the box's shape.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { desktopFleetForm, desktopRunsArgs, desktopStillResult, INTERVIEW_KIND, STILL_HOST_KIND, STILL_VISION_KIND, TALKING_KIND } from "../lib/desktop/comfy/fleet-job";
import {
	DESKTOP_LOCAL_KINDS,
	DESKTOP_TOOL_FEATURE,
	desktopGpuInstanceId,
	isDesktopGpuInstanceId,
	isOwnGpuInstanceId,
	OWN_GPU_PROVIDER,
	ownGpuTakesComfy,
	ownGpuTakesCompare,
	ownMachineTakes,
} from "../lib/fleet/own-gpu";
import { STILL_FRAMES } from "../workers/gpu-panel/panel-host.mjs";

const read = (p: string) => readFileSync(p, "utf8");
const now = Date.now();
const desk = (features: Record<string, "pass" | "fail">) => ({
	instanceId: desktopGpuInstanceId("owner-1", "desktop-ab12cd"),
	provider: OWN_GPU_PROVIDER,
	dedicatedUserId: "owner-1",
	enabled: true,
	status: "ready" as const,
	lastSeenAt: now,
	features,
});
const frames = STILL_FRAMES as readonly (readonly (string | number)[])[];

test("a desktop row has its own prefix and is an own GPU machine", () => {
	const id = desktopGpuInstanceId("user-1", "Desktop AB12cd");
	assert.equal(id, "gpu-desktop-user-1-desktop-ab12cd");
	assert.ok(isDesktopGpuInstanceId(id));
	assert.ok(isOwnGpuInstanceId(id));
	assert.ok(!isDesktopGpuInstanceId("gpu-aws-user-1-i-0abc"));
	assert.deepEqual(
		[...Object.values(DESKTOP_TOOL_FEATURE), `local_${STILL_HOST_KIND}`, `local_${STILL_VISION_KIND}`, `local_${INTERVIEW_KIND}`, `local_${TALKING_KIND}`].sort(),
		DESKTOP_LOCAL_KINDS.map((kind) => `local_${kind}`).sort(),
		"every tool's feature, and the job host's, is one the heartbeat stamps",
	);
});

test("it takes only its owner's stills whose feature is ready there", () => {
	const both = desk({ local_txt2img: "pass", local_image_edit: "pass" });
	const generateOnly = desk({ local_txt2img: "pass", local_image_edit: "fail" });
	const gen = { userId: "owner-1", tool: "editor_generate_image", args: { prompt: "a cat" } };
	const edit = { userId: "owner-1", tool: "editor_compose_image", args: { prompt: "make it night", images: ["https://x/a.png"] } };
	assert.equal(ownGpuTakesComfy(both, gen), true);
	assert.equal(ownGpuTakesComfy(both, edit), true);
	assert.equal(ownGpuTakesComfy(generateOnly, edit), false, "Edit not ready there: the cloud runs it");
	assert.equal(ownGpuTakesComfy(both, { ...gen, userId: "someone-else" }), false);
	assert.equal(ownGpuTakesComfy(both, { userId: "owner-1", tool: "editor_animate_image", args: {} }), false, "no video on the desktop yet");
	assert.equal(ownGpuTakesComfy(desk({}), gen), false, "no heartbeat features: nothing");
	assert.equal(ownGpuTakesCompare(both, { userId: "owner-1", tool: "editor_compare_media" }), false);
	// Other boxes leave it to the desktop only while it is up and takes it.
	assert.equal(ownMachineTakes([both], gen, "clore-1", now), true);
	assert.equal(ownMachineTakes([{ ...both, lastSeenAt: now - 10 * 60_000 }], gen, "clore-1", now), false);
	assert.equal(ownMachineTakes([generateOnly], edit, "clore-1", now), false);
});

test("what the box adds around the model stays in the cloud", () => {
	assert.equal(desktopRunsArgs("editor_generate_image", { prompt: "x" }), true);
	assert.equal(desktopRunsArgs("editor_generate_image", { prompt: "x", images: ["https://x/a.png"] }), false);
	assert.equal(desktopRunsArgs("editor_compose_image", { prompt: "x", images: [] }), false);
	assert.equal(desktopRunsArgs("editor_compose_image", { prompt: "x", images: ["https://a", "https://b", "https://c", "https://d"] }), false);
	for (const extra of [{ extendFrame: { plan: "sides" } }, { backgroundImage: "https://x" }, { keepScene: true }, { removeBackground: true }, { requiredText: "SALE" }, { __cloudGpu: true }]) {
		assert.equal(desktopRunsArgs("editor_compose_image", { prompt: "x", images: ["https://x/a.png"], ...extra }), false, JSON.stringify(extra));
	}
	assert.equal(desktopRunsArgs("editor_animate_image", { prompt: "x" }), false);
});

test("a fleet job becomes the Local AI form the editor's buttons send", () => {
	const gen = desktopFleetForm("editor_generate_image", { prompt: " a red cube ", count: 3, seed: 42, aspectRatio: "16:9" }, frames);
	assert.deepEqual(gen, { kind: "txt2img", fields: { prompt: "a red cube", count: "3", seed: "42", width: "1344", height: "768" }, imageUrls: [] });
	const edit = desktopFleetForm("editor_compose_image", { scenePrompt: "beach", editPrompt: "put them on a beach", images: ["https://x/a.png", "https://x/b.png"] }, frames);
	assert.deepEqual(edit, { kind: "image_edit", fields: { prompt: "put them on a beach" }, imageUrls: ["https://x/a.png", "https://x/b.png"] });
	assert.deepEqual(desktopFleetForm("editor_generate_image", { count: 1 }, frames), { error: "The job needs a prompt." });
	assert.ok("error" in desktopFleetForm("editor_compose_image", { prompt: "x", keepScene: true, images: ["https://a"] }, frames));
});

test("the result has the box's shape, with no nudity verdict made up", () => {
	const result = desktopStillResult("editor_generate_image", ["https://cdn/1.png", null], { prompt: "p", seed: 7, width: 1024, height: 1024 });
	assert.equal(result.ok, true);
	assert.equal(result.url, "https://cdn/1.png");
	assert.equal(result.mode, "txt2img");
	assert.equal(result.kept.length, 2);
	assert.equal(result.seed, 7);
	assert.equal(desktopStillResult("editor_compose_image", [null], {}).ok, false);
	assert.equal(desktopStillResult("editor_compose_image", ["u"], {}).mode, "compose");
});

test("the link route, the heartbeat and the app keep to the plan", () => {
	const route = read("app/api/worker/desktop-gpu-link/route.ts");
	assert.match(route, /getSessionUserForRequest\(req\)/, "linked by the signed-in page, no API key");
	assert.match(route, /desktopGpuInstanceId\(auth\.internalUserId, name\)/);
	assert.match(route, /\.eq\("dedicated_user_id", auth\.internalUserId\)/, "Busy turns off only the account's own row");
	assert.match(read("src/routes/api/worker/desktop-gpu-link/index.ts"), /\["POST", ?"DELETE"\]/);
	const beat = read("lib/fleet/worker-heartbeat.ts");
	assert.match(beat, /isDesktopGpuInstanceId\(instanceId\) \? p\.get\("localKinds"\) : null/, "only a desktop row reports local kinds");
	const app = read("desktop/src/comfy-fleet.ts");
	assert.match(app, /safeStorage\.encryptString\(token\)/, "the worker token is kept encrypted");
	assert.match(app, /if \(!kinds\.length && !quiet\.silent\) return;/, "nothing ready: no poll, so the row lapses");
	assert.match(app, /localKinds: kinds\.join\(","\)/);
	assert.match(read("desktop/src/comfy.ts"), /const done = queue\.then\(\(\) => runJob\(job, runs, origin\)\);/, "fleet jobs share the editor's queue");
});

// --- Stage 7: the job host runs the box's own still job ------------------------

test("still variants go to a desktop only with the job host, and those that read the still only with its vision model", () => {
	const plain = desk({ local_txt2img: "pass", local_image_edit: "pass" });
	const hosted = desk({ local_txt2img: "pass", local_image_edit: "pass", local_still_host: "pass" });
	const seeing = desk({ local_txt2img: "pass", local_image_edit: "pass", local_still_host: "pass", local_still_vision: "pass" });
	const visionOnly = desk({ local_txt2img: "pass", local_image_edit: "pass", local_still_vision: "pass" });
	const img = ["https://x/a.png", "https://x/b.png", "https://x/c.png", "https://x/d.png"];
	// The face and matte models only.
	const faceOnly: [string, Record<string, unknown>][] = [
		["editor_generate_image", { prompt: "p", removeBackground: true }],
		["editor_generate_image", { prompt: "p", referenceImage: "https://x/face.png" }],
		["editor_compose_image", { prompt: "p", images: img.slice(0, 1), holdPhysique: true }],
	];
	// The box reads these with Qwen3-VL (frame-extend.mjs, reference-choose.mjs).
	const reading: [string, Record<string, unknown>][] = [
		["editor_compose_image", { prompt: "p", images: img.slice(0, 2), keepScene: true }],
		["editor_compose_image", { prompt: "p", images: img.slice(0, 1), backgroundImage: "https://x/bg.png" }],
		["editor_compose_image", { prompt: "p", images: img, keepScene: true }],
		["editor_compose_image", { prompt: "p", images: img.slice(0, 1), extendFrame: { plan: "sides" } }],
	];
	// Words to check for and write in: the box writes missing ones with drawtext, which no desktop FFmpeg has.
	const writing: [string, Record<string, unknown>][] = [
		["editor_compose_image", { prompt: "p", images: img.slice(0, 1), requiredText: "SALE" }],
		["editor_generate_image", { prompt: 'a shop window with a sign that says "SALE"' }],
		["editor_compose_image", { prompt: "p", scenePrompt: "a banner, title says Grand Opening", images: img.slice(0, 1) }],
	];
	for (const [tool, args] of writing) {
		assert.equal(ownGpuTakesComfy(seeing, { userId: "owner-1", tool, args }), false, `${JSON.stringify(args)} stays in the cloud`);
	}
	for (const [tool, args] of faceOnly) {
		assert.equal(ownGpuTakesComfy(plain, { userId: "owner-1", tool, args }), false, `${JSON.stringify(args)} without the host`);
		assert.equal(ownGpuTakesComfy(hosted, { userId: "owner-1", tool, args }), true, `${JSON.stringify(args)} with the host`);
	}
	for (const [tool, args] of reading) {
		assert.equal(ownGpuTakesComfy(plain, { userId: "owner-1", tool, args }), false, `${JSON.stringify(args)} without the host`);
		assert.equal(ownGpuTakesComfy(hosted, { userId: "owner-1", tool, args }), false, `${JSON.stringify(args)} without vision`);
		assert.equal(ownGpuTakesComfy(visionOnly, { userId: "owner-1", tool, args }), false, `${JSON.stringify(args)}: vision is no host`);
		assert.equal(ownGpuTakesComfy(seeing, { userId: "owner-1", tool, args }), true, `${JSON.stringify(args)} with vision`);
	}
	for (const args of [
		{ prompt: "p", images: img.slice(0, 1), keepScene: true, __cloudGpu: true },
		{ prompt: "p", images: ["file:///etc/passwd"], keepScene: true },
	]) {
		assert.equal(ownGpuTakesComfy(seeing, { userId: "owner-1", tool: "editor_compose_image", args }), false, JSON.stringify(args));
	}
	// A plain still stays on Local AI's own route, host or not; the plain route never takes a variant.
	assert.equal(desktopRunsArgs("editor_generate_image", { prompt: "p" }), true);
	assert.equal(desktopRunsArgs("editor_generate_image", { prompt: "p", removeBackground: true }), false);
	assert.equal(desktopRunsArgs("editor_generate_image", { prompt: 'a mug that reads "HELLO"' }), false, "quoted words: the box checks for them");
	assert.ok("error" in desktopFleetForm("editor_generate_image", { prompt: "p", removeBackground: true }, frames));
	assert.equal(desktopRunsArgs("editor_upscale_video", { video: "https://x/v.mp4", keepScene: true }, { host: true, vision: true }), false);
});

test("the box's vision calls reach the desktop's llama-server, with its key, after it loads the model", async () => {
	const http = await import("node:http");
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const seen: { auth?: string; body?: { messages?: { content?: unknown }[] } } = {};
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", () => {
			seen.auth = req.headers.authorization;
			seen.body = JSON.parse(raw);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: "dog" }, finish_reason: "stop" }] }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	const dir = mkdtempSync(join(tmpdir(), "vision-"));
	const env = { model: process.env.LLM_VISION_MODEL_PATH, mmproj: process.env.LLM_VISION_MMPROJ_PATH };
	const { completeLlm, setExternalLlm, llmVisionReady } = await import("../workers/ai-image-video/src/llm-runtime.mjs");
	const starts: boolean[] = [];
	try {
		process.env.LLM_VISION_MODEL_PATH = join(dir, "m.gguf");
		process.env.LLM_VISION_MMPROJ_PATH = join(dir, "p.gguf");
		writeFileSync(process.env.LLM_VISION_MODEL_PATH, "x");
		writeFileSync(process.env.LLM_VISION_MMPROJ_PATH, "x");
		assert.ok(llmVisionReady());
		setExternalLlm({
			async start({ withMmproj }: { withMmproj: boolean }) {
				starts.push(withMmproj);
				return { origin: `http://127.0.0.1:${port}`, apiKey: "k1" };
			},
		});
		const out = await completeLlm({ prompt: "What is it?", images: [{ mime: "image/jpeg", b64: "AAAA" }], maxTokens: 4, temperature: 0 });
		assert.equal(out.text, "dog");
		assert.deepEqual(starts, [true], "the owner loads the vision model; nothing is spawned here");
		assert.equal(seen.auth, "Bearer k1");
		assert.ok(Array.isArray(seen.body?.messages?.at(-1)?.content), "the picture goes with the prompt");
	} finally {
		setExternalLlm(null);
		server.close();
		if (env.model === undefined) delete process.env.LLM_VISION_MODEL_PATH;
		else process.env.LLM_VISION_MODEL_PATH = env.model;
		if (env.mmproj === undefined) delete process.env.LLM_VISION_MMPROJ_PATH;
		else process.env.LLM_VISION_MMPROJ_PATH = env.mmproj;
	}
	// "Picture checks" puts the files where the box code looks under the host's root.
	const { VISION_MODEL_FILES } = await import("../lib/desktop/comfy/features");
	const { llmVisionModelPath, llmVisionMmprojPath } = await import("../workers/ai-image-video/src/llm-runtime.mjs");
	const root = process.env.EC_OPT_ROOT;
	try {
		process.env.EC_OPT_ROOT = "/data/box-opt";
		assert.deepEqual(
			VISION_MODEL_FILES.map((f) => join("/data/box-opt", f.folder, f.name)).sort(),
			[llmVisionModelPath(), llmVisionMmprojPath()].sort(),
		);
	} finally {
		if (root === undefined) delete process.env.EC_OPT_ROOT;
		else process.env.EC_OPT_ROOT = root;
	}
	// The host keeps the card for one of ComfyUI or the vision model, and starts it as a box does.
	const host = read("desktop/src/comfy-jobs-host.ts");
	assert.match(host, /setExternalLlm\(visionServer\)/);
	assert.match(host, /\$\{comfyOrigin\}\/free/);
	assert.match(host, /stopVision\(\);\n\t+return runLockedWorkflow/);
	const boxArgs = read("workers/ai-image-video/src/llm-runtime.mjs");
	for (const flag of ["--jinja", "--cache-type-k", "--cache-type-v"]) assert.ok(boxArgs.includes(`"${flag}"`) && host.includes(`"${flag}"`), flag);
});

test("the job host gives the box's still job this computer's paths, venv, workflows and ONNX runtime", async () => {
	const host = read("desktop/src/comfy-jobs-host.ts");
	// The face venv's pins are install-face-venv.sh's.
	const pins = [...read("workers/ai-image-video/scripts/install-face-venv.sh").matchAll(/"([a-z0-9-]+==[0-9.]+)"/g)].map((m) => m[1]);
	const hostPins = [...(host.match(/FACE_VENV_PINS = \[([^\]]+)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(hostPins, pins);
	// Every workflow the still path names is one the app bundles.
	const named = new Set<string>(["txt2img", "flux2_klein_edit"]);
	for (const f of ["still-job", "frame-extend", "reference-choose", "gate-still"]) {
		for (const m of read(`workers/ai-image-video/src/${f}.mjs`).matchAll(/(?:workflow|name): "([a-z0-9_]+)"/g)) named.add(m[1]);
	}
	const { composeWorkflowName } = await import("../workers/ai-image-video/src/comfy-bundle-status.mjs");
	named.add(composeWorkflowName());
	for (const name of named) assert.match(host, new RegExp(`\\b${name}\\b`), `the host bundles ${name}`);
	// The box helpers find this computer's files: /opt under EC_OPT_ROOT, scripts in EC_SCRIPTS_DIR.
	const { optPath, optScriptEnv } = await import("../workers/ai-image-video/src/opt-path.mjs");
	const before = { root: process.env.EC_OPT_ROOT, scripts: process.env.EC_SCRIPTS_DIR };
	try {
		delete process.env.EC_OPT_ROOT;
		assert.equal(optPath("/opt/vision-index/yunet.onnx"), "/opt/vision-index/yunet.onnx");
		process.env.EC_OPT_ROOT = "/data/box-opt";
		assert.equal(optPath("/opt/vision-index/yunet.onnx"), "/data/box-opt/vision-index/yunet.onnx");
		assert.equal(optPath("/app/scripts/x.py"), "/app/scripts/x.py");
		assert.equal(optScriptEnv().SUBJECT_SEGMENTER, "/data/box-opt/vision-index/selfie_multiclass_256x256.tflite");
		const { yunetPath } = await import("../workers/ai-image-video/src/similarity.mjs");
		assert.equal(yunetPath(), "/data/box-opt/vision-index/yunet.onnx");
		process.env.EC_SCRIPTS_DIR = "workers/ai-image-video/scripts";
		const { subjectMatteScript } = await import("../workers/ai-image-video/src/subject-matte.mjs");
		const { faceBoxScript, mouthStateScript } = await import("../workers/ai-image-video/src/face-box.mjs");
		for (const s of [subjectMatteScript(), faceBoxScript(), mouthStateScript()]) assert.match(String(s), /^workers\/ai-image-video\/scripts\//);
	} finally {
		if (before.root === undefined) delete process.env.EC_OPT_ROOT;
		else process.env.EC_OPT_ROOT = before.root;
		if (before.scripts === undefined) delete process.env.EC_SCRIPTS_DIR;
		else process.env.EC_SCRIPTS_DIR = before.scripts;
	}
	for (const name of Object.keys({ "face-box.py": 1, "mouth-state.py": 1, "subject-matte.py": 1 })) assert.ok(host.includes(`"${name}"`), name);
	// No native ONNX runtime in the app: the build points the box's import at onnxruntime-web.
	const build = read("scripts/desktop/build-main.mjs");
	assert.match(build, /"onnxruntime-node": path\.join\(ROOT, "desktop\/src\/ort-node-shim\.ts"\)/);
	assert.match(build, /ort-wasm-simd-threaded\.wasm", "ort-wasm-simd-threaded\.mjs"/);
	assert.match(read("desktop/electron-builder.yml"), /asarUnpack:\n {2}- dist\/ort\/\*\*/);
	// Hosted jobs wait in Local AI's own queue.
	assert.match(read("desktop/src/comfy-fleet.ts"), /await inLocalQueue\(\(origin\) =>\n\t+runHostedStill\(/);
});

test("the job host never fetches a restricted model or the pose pair", async () => {
	const { FACE_MODEL_FILES } = await import("../workers/ai-image-video/src/face-models.mjs");
	const { restrictedReason } = await import("../scripts/licenses/restricted-models.mjs");
	assert.ok(restrictedReason("danielgatis/rembg/resolve/main/u2net.onnx"), "the checker knows U²-Net");
	for (const f of FACE_MODEL_FILES as readonly { id: string; repo?: string; url?: string; hfPath?: string }[]) {
		for (const where of [`${f.repo ?? ""}/${f.hfPath ?? ""}`, String(f.url ?? "").replace(/^https?:\/\/[^/]+\//, "")]) {
			assert.equal(restrictedReason(where), null, `${f.id} (${where}) is restricted`);
		}
	}
	const host = read("desktop/src/comfy-jobs-host.ts");
	assert.doesNotMatch(host, /pose-models|pose-skeleton|rtmpose|yolox|humanart|u2net/i);
	assert.ok(!readFileSync("workers/ai-image-video/src/still-job.mjs", "utf8").includes("pose-models"));
});

test("an account talking scene goes to a desktop with the job host, S2V and klein, in a Kokoro voice", async () => {
	const { desktopRunsTalkingScene, sceneSpeaks } = await import("../lib/desktop/comfy/fleet-job");
	assert.ok((DESKTOP_LOCAL_KINDS as readonly string[]).includes(TALKING_KIND), "the heartbeat reports local_talking_s2v");
	const ready = desk({ local_still_host: "pass", [`local_${TALKING_KIND}`]: "pass", local_image_edit: "pass" });
	const line = { image: "https://x/still.png", script: "Hello, and welcome back.", voiceId: "af_heart" };
	const scene = (args: Record<string, unknown>, tool = "editor_animate_scene") => ({ userId: "owner-1", tool, args });
	assert.equal(sceneSpeaks(line), true);
	assert.equal(sceneSpeaks({ cast: [{ lines: ["", " "] }] }), false);
	assert.equal(ownGpuTakesComfy(ready, scene(line)), true);
	assert.equal(ownGpuTakesComfy(ready, scene(line, "editor_animate_image")), true, "an Animate image with a line is a talking scene");
	assert.equal(ownGpuTakesComfy(ready, scene({ image: line.image, cast: [{ name: "Ann", lines: ["Hi."], voiceId: "bf_emma" }] })), true);
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, voiceId: undefined })), true, "no voice: the box's af_heart");
	// What the desktop would do differently, or cannot do, stays in the cloud.
	assert.equal(ownGpuTakesComfy(desk({ local_still_host: "pass", local_image_edit: "pass" }), scene(line)), false, "S2V not ready");
	assert.equal(ownGpuTakesComfy(desk({ [`local_${TALKING_KIND}`]: "pass", local_image_edit: "pass" }), scene(line)), false, "no job host");
	assert.equal(ownGpuTakesComfy(desk({ local_still_host: "pass", [`local_${TALKING_KIND}`]: "pass" }), scene(line)), false, "no klein to close the mouth");
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, voiceId: "clone:abc" })), false, "a cloned voice needs Chatterbox");
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, voiceId: "3f2b8c1e-0d4a-4b6f-9a1c-2e7d5f8b9c0a" })), false);
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, referenceAudioUrl: "https://x/me.wav" })), false);
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, image: "blob:local" })), false, "a still only the browser holds");
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, endImage: "https://x/end.png" })), false);
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, __cloudGpu: true })), false);
	assert.equal(ownGpuTakesComfy(ready, scene({ ...line, speechUrl: "local.wav" })), false);
	assert.equal(desktopRunsTalkingScene("editor_generate_image", line, { host: true, s2v: true, klein: true }), false);
	// The app's loop takes every tool it runs, not only the stills.
	const fleet = read("desktop/src/comfy-fleet.ts");
	assert.match(fleet, /takesTool\(job\.tool\)/);
	assert.match(fleet, /BOX_JOB_TOOLS[^\n]*"editor_animate_scene"/);
	assert.match(fleet, /runBoxJob\(link, job, "talking scene", runHostedScene\)/);
	// The job host speaks the lines with the app's Kokoro.
	const host = read("desktop/src/comfy-jobs-host.ts");
	const scenePart = host.slice(host.indexOf("export async function runHostedScene"), host.indexOf("export async function runHostedInterview"));
	assert.match(scenePart, /synthSpeech: hostSynthSpeech\(/);
});
