/**
 * "Where work runs" for generation: the rows, their
 * order and model, how they are stored as account routes, and how the server's own-machine check
 * follows them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mergeAccountRoutes, parseAccountRoutes, withAccountRoutes } from "../lib/browser-ai/account-route-fields";
import { normalizeBrowserAiPreference } from "../lib/browser-ai/browser-ai-preference";
import {
	decideRunner,
	generationKindForMachineKind,
	generationKindForTool,
	ownMachinesBeforeSite,
	parseRunOrder,
	pickRunner,
	runOrderFor,
	stampOwnMachines,
	whenDownFor,
	withRowModel,
} from "../lib/compute/work-routes";
import { _resetWhenDownAsksForTests, answerWhenDownAsk, askWhenDown, registerWhenDownAsker, whenDownAskFor } from "../lib/compute/runners-down-ask";
import { ownGpuTakesComfy, ownMachinesDown, runnersWaitMessage } from "../lib/fleet/own-gpu";
import { deviceOrderFor, moveDeviceRunner, threeWayForOrder, withVoiceRow } from "../lib/compute/device-rows";
import {
	_resetNextJobPicksForTests,
	nextJobPick,
	runnerForRunOn,
	runOnValueForRunner,
	setNextJobPick,
	subscribeNextJobPicks,
	takeNextJobPick,
} from "../lib/compute/next-job-pick";
import { readSource } from "./helpers/read-source";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("rows: which tool and which machine job belongs to which row", () => {
	assert.equal(generationKindForTool("editor_generate_image", {}), "imageGen");
	assert.equal(generationKindForTool("editor_compose_image", {}), "imageEdit");
	assert.equal(generationKindForTool("editor_animate_image", {}), "video");
	assert.equal(generationKindForTool("editor_animate_image", { provider: "chrome" }), null, "a camera move in the tab is not generation");
	assert.equal(generationKindForTool("editor_animate_scene", { motionPrompt: "waves" }), "video");
	assert.equal(generationKindForTool("editor_animate_scene", { script: "Hi there" }), "talking", "a talking scene has its own row");
	assert.equal(generationKindForTool("editor_animate_scene", { script: "Hi", cast: [{}] }), null, "a cast is not one of the rows");
	assert.equal(generationKindForTool("editor_interview", {}), "interview");
	assert.equal(generationKindForMachineKind("txt2img"), "imageGen");
	assert.equal(generationKindForMachineKind("image_edit_2511"), "imageEdit");
	assert.equal(generationKindForMachineKind("i2v"), "video");
	assert.equal(generationKindForMachineKind("talking_scene"), "talking");
	assert.equal(generationKindForMachineKind("interview"), "interview");
	assert.equal(generationKindForMachineKind("upscale"), null);
});

test("talking scenes and interviews: never on My GPU, which has neither kind", () => {
	assert.deepEqual(runOrderFor("talking", null), ["desktop", "huggingface", "site"], "not set: this computer, the person's Hugging Face, then the site");
	assert.deepEqual(runOrderFor("interview", { interviewRun: "huggingface,site" }), ["huggingface", "site"]);
	assert.deepEqual(runOrderFor("talking", { talkingRun: "gpu,huggingface" }), ["huggingface"], "a stored My GPU is skipped");
	assert.deepEqual(runOrderFor("talking", { talkingRun: "gpu" }), ["site"]);
	assert.deepEqual(runOrderFor("video", { videoRun: "gpu,site" }), ["gpu", "site"], "the other rows keep My GPU");
});

test("order: stored lists are checked; a row not set keeps today's order and My GPU's old switch", () => {
	assert.deepEqual(parseRunOrder("gpu, site"), ["gpu", "site"]);
	assert.equal(parseRunOrder("gpu,gpu"), null, "no repeats");
	assert.equal(parseRunOrder("gpu,mars"), null, "no unknown runners");
	assert.equal(parseRunOrder(""), null);
	assert.deepEqual(runOrderFor("imageGen", {}), ["desktop", "gpu", "huggingface", "site"]);
	assert.deepEqual(runOrderFor("imageGen", {}, { gpuRunsJobs: false }), ["desktop", "huggingface", "site"]);
	assert.deepEqual(runOrderFor("video", { videoRun: "site,gpu" }, { gpuRunsJobs: false }), ["site", "gpu"], "a set row replaces the switch");
});

test("pick: the first runner that is up, Hugging Face included; the site is the floor", () => {
	assert.equal(pickRunner(["desktop", "gpu", "site"], { desktop: false, gpu: true }), "gpu");
	assert.equal(pickRunner(["site", "gpu"], { gpu: true }), "site");
	assert.equal(pickRunner(["huggingface", "gpu"], { huggingface: true, gpu: true }), "huggingface");
	assert.equal(pickRunner(["huggingface", "gpu"], { huggingface: false, gpu: true }), "gpu", "not connected: the next one");
	assert.equal(pickRunner(["gpu"], { gpu: false }), "site");
	assert.deepEqual(ownMachinesBeforeSite(["gpu", "site", "desktop"]), ["gpu"]);
	assert.deepEqual(ownMachinesBeforeSite(["site", "gpu"]), []);
});

test("model: the row's model fills a call that names none, never one that does", () => {
	const pref = { imageEditModel: "qwen-edit-2511", videoModel: "wan-5b" };
	assert.equal(withRowModel("editor_compose_image", { prompt: "x" }, pref).editModel, "qwen-edit-2511");
	assert.equal(withRowModel("editor_compose_image", { editModel: "klein" }, pref).editModel, "klein");
	assert.equal(withRowModel("editor_animate_image", { image: "a" }, pref).videoModel, "wan-5b");
	assert.equal(withRowModel("editor_animate_image", { image: "a", endImage: "b" }, pref).videoModel, undefined, "the 5B takes no end frame");
	assert.equal(withRowModel("editor_generate_image", { prompt: "x" }, pref).editModel, undefined);
	assert.equal(withRowModel("editor_compose_image", { prompt: "x" }, { imageEditModel: "mars" }).editModel, undefined);
});

test("server stamp: which of the person's machines may take a job, only for a row they set", () => {
	assert.deepEqual(stampOwnMachines("editor_generate_image", {}, {}), {}, "a row not set: as before");
	assert.equal(stampOwnMachines("editor_generate_image", {}, { imageGenRun: "site,gpu" }).__cloudGpu, true);
	assert.deepEqual(stampOwnMachines("editor_compose_image", {}, { imageEditRun: "gpu,site" }).__ownMachines, ["gpu"]);
	assert.deepEqual(stampOwnMachines("editor_compose_image", {}, { imageEditRun: "desktop,gpu,site" }), {});
	assert.deepEqual(stampOwnMachines("editor_compose_image", { __runOn: "tab" }, { imageEditRun: "site" }), { __runOn: "tab" }, "Run later's pick wins");

	const user = "u1";
	const aws = { instanceId: "gpu-aws-1", provider: "own_gpu", dedicatedUserId: user } as never;
	const desktop = { instanceId: "gpu-desktop-1", provider: "own_gpu", dedicatedUserId: user, features: { local_image_edit: "pass" } } as never;
	const job = (args: Record<string, unknown>) => ({ userId: user, tool: "editor_compose_image", args });
	assert.equal(ownGpuTakesComfy(aws, job({})), true);
	assert.equal(ownGpuTakesComfy(aws, job({ __ownMachines: ["desktop"] })), false, "the row left My GPU behind the site");
	assert.equal(ownGpuTakesComfy(aws, job({ __ownMachines: ["gpu"] })), true);
	assert.equal(ownGpuTakesComfy(desktop, job({ __ownMachines: ["gpu"] })), false);
	assert.equal(ownGpuTakesComfy(aws, job({ __cloudGpu: true })), false);
});

test("stored as account routes: checked, kept through normalizing, copied to every device", () => {
	assert.deepEqual(parseAccountRoutes({ imageGenRun: "gpu,site", videoRun: "gpu,gpu", imageEditModel: "qwen-edit-2511", videoModel: "wan-99b" }), {
		imageGenRun: "gpu,site",
		imageEditModel: "qwen-edit-2511",
	});
	const device = { isMobile: false, ramBudgetBytes: null };
	const pref = normalizeBrowserAiPreference({ imageEditRun: "site", videoModel: "wan-5b", videoRun: "nope" }, device);
	assert.equal(pref?.imageEditRun, "site");
	assert.equal(pref?.videoModel, "wan-5b");
	assert.equal(pref?.videoRun, undefined);
	assert.equal(mergeAccountRoutes({ incoming: { imageGenRun: "desktop" }, own: { imageGenRun: "gpu,site" }, account: null }).imageGenRun, "gpu,site");
	assert.deepEqual(withAccountRoutes({ videoRun: "site" }, { videoRun: "gpu,site" }), { videoRun: "gpu,site" });
});

test("wired in: the relay stamps, the editor routes by row, Settings shows the rows", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /stampOwnMachines\(opts\.tool, withRowModel\(opts\.tool, opts\.args \?\? \{\}, pref\), pref\)/);
	assert.match(read("packages/actioneditor-editor/services/gpu-machine.ts"), /const gen = generationKindForMachineKind\(kind\);[\s\S]{0,300}return routedMachine\(\s*gen,/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /const args = withRowModel\(tool, rawArgs, await workRoutePreference\(\)\)/);
	assert.match(ops, /routedMachine\(generationKindForTool\(tool, args\)[\s\S]{0,160}pick: runnerForRunOn\(args\[RUN_ON_ARG\]\)/);
	assert.match(read("packages/actioneditor-editor/editor/AiModelsPanel.tsx"), /<GenerationRoutes /);
});

test("D4: the first of the person's runners that is up; when all set up are down, the row's choice", () => {
	const order = ["gpu", "huggingface", "site"] as const;
	assert.deepEqual(decideRunner(order, { gpu: "down", huggingface: "up" }, null), { go: "huggingface" });
	assert.deepEqual(decideRunner(order, {}, null), { go: "site" }, "nothing of theirs set up: the site, as before");
	assert.deepEqual(decideRunner(order, { gpu: "down" }, null), { ask: ["gpu"] });
	assert.deepEqual(decideRunner(order, { gpu: "down", huggingface: "down" }, "wait"), { wait: ["gpu", "huggingface"] });
	assert.deepEqual(decideRunner(order, { gpu: "down" }, "site"), { go: "site" });
	assert.deepEqual(decideRunner(["gpu"], { gpu: "down" }, "site"), { wait: ["gpu"] }, "no site in the row: it waits");
	assert.deepEqual(decideRunner(["site", "gpu"], { gpu: "down" }, null), { go: "site" }, "the site first: nothing to ask");
	assert.deepEqual(decideRunner(["gpu"], {}, null), { go: "site" }, "a row with nothing set up still runs somewhere");
});

test("D4: the choice is an account route; a row without the site waits", () => {
	assert.equal(whenDownFor("video", {}), null);
	assert.equal(whenDownFor("video", { videoWhenDown: "site" }), "site");
	assert.equal(whenDownFor("video", { videoWhenDown: "ask" }), null);
	assert.equal(whenDownFor("video", { videoWhenDown: "later" }), null);
	assert.equal(whenDownFor("video", { videoRun: "gpu,huggingface", videoWhenDown: "site" }), "wait");
	assert.deepEqual(parseAccountRoutes({ imageGenWhenDown: "wait", videoWhenDown: "ask", talkingWhenDown: "nope" }), {
		imageGenWhenDown: "wait",
		videoWhenDown: "ask",
	});
	const pref = normalizeBrowserAiPreference({ imageEditWhenDown: "site" }, { isMobile: false, ramBudgetBytes: null });
	assert.equal(pref?.imageEditWhenDown, "site");
	assert.deepEqual(withAccountRoutes({ videoWhenDown: "site" }, { videoWhenDown: "wait" }), { videoWhenDown: "wait" });
});

test("D4: the question is asked once per row, shared by everything waiting, and needs someone to answer", async () => {
	_resetWhenDownAsksForTests();
	assert.equal(await askWhenDown("video", ["gpu"]), null, "no dialog mounted: nobody to ask");
	const g = globalThis as { window?: unknown };
	const before = g.window;
	g.window = { location: { pathname: "/workspace/x" } };
	try {
		const asker = registerWhenDownAsker();
		const a = askWhenDown("video", ["gpu"]);
		const b = askWhenDown("video", ["gpu", "huggingface"]);
		const c = askWhenDown("imageGen", ["huggingface"]);
		const shown = whenDownAskFor(asker.id);
		assert.equal(shown?.kind, "video");
		assert.equal(whenDownAskFor(asker.id + 1), null, "only the first dialog draws it");
		answerWhenDownAsk(shown?.id ?? -1, "wait");
		assert.deepEqual(await Promise.all([a, b]), ["wait", "wait"]);
		assert.equal(whenDownAskFor(asker.id)?.kind, "imageGen", "the next row's question");
		asker.unregister();
		assert.equal(await c, null, "the dialog went away: no answer");
	} finally {
		g.window = before;
		_resetWhenDownAsksForTests();
	}
});

test("D4 on the server: the person's own machines set up for the job but none on", () => {
	const now = Date.now();
	const base = { provider: "own_gpu" as const, dedicatedUserId: "u1", enabled: true, status: "ready" as const, lastSeenAt: now };
	const aws = { ...base, instanceId: "gpu-aws-u1-a" };
	const job = { userId: "u1", tool: "editor_compose_image", args: {} };
	assert.equal(ownMachinesDown([aws], job, now), null, "it is up");
	assert.deepEqual(ownMachinesDown([{ ...aws, lastSeenAt: now - 3_600_000 }], job, now), ["gpu"]);
	assert.equal(ownMachinesDown([{ ...aws, lastSeenAt: 0, enabled: false }], job, now), null, "switched off for jobs: not set up");
	assert.equal(ownMachinesDown([], job, now), null);
	assert.match(runnersWaitMessage(["gpu"]), /your GPU machine is not on now\. Nothing was run on this site/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /whenDownFor\(genKind, pref\) === "wait"/);
	assert.match(relay, /throw new McpToolError\(runnersWaitMessage\(down\), 503\)/);
});

test("3D: a product model from a photo is its own row: this computer, the person's Hugging Face or the site", () => {
	assert.equal(generationKindForTool("editor_generate_product_mesh", {}), "mesh");
	assert.equal(generationKindForTool("editor_generate_mesh", {}), null);
	assert.equal(generationKindForMachineKind("product_mesh"), "mesh");
	assert.deepEqual(runOrderFor("mesh", null), ["desktop", "huggingface", "site"]);
	// My GPU is not a 3D runner: a stored order keeps only the row's own.
	assert.deepEqual(runOrderFor("mesh", { meshRun: "gpu,huggingface,site" }), ["huggingface", "site"]);
	assert.deepEqual(runOrderFor("mesh", { meshRun: "gpu" }), ["site"]);
	// The site first: the desktop app leaves it for the site's boxes.
	const stamped = stampOwnMachines("editor_generate_product_mesh", { image: "https://x.test/p.png" }, { meshRun: "site,desktop" });
	assert.equal(stamped.__cloudGpu, true);
	assert.deepEqual(stampOwnMachines("editor_generate_product_mesh", { image: "x" }, { meshRun: "desktop,site" }).__ownMachines, ["desktop"]);
	const desktop = { provider: "own_gpu" as const, dedicatedUserId: "u1", instanceId: "gpu-desktop-u1-mac", features: { local_product_mesh: "pass" as const } };
	assert.equal(ownGpuTakesComfy(desktop, { userId: "u1", tool: "editor_generate_product_mesh", args: { image: "https://x.test/p.png" } }), true);
	assert.equal(ownGpuTakesComfy(desktop, { userId: "u1", tool: "editor_generate_product_mesh", args: stamped }), false);
	assert.equal(whenDownFor("mesh", { meshRun: "desktop" }), "wait");
	const panel = read("packages/actioneditor-editor/editor/settings/GenerationRoutes.tsx");
	assert.match(panel, /\{ kind: "mesh" \}/);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /"Product 3D"/);
});

test("this device or the cloud: the older rows in list form, stored as they always were", () => {
	assert.equal(deviceOrderFor("auto"), null);
	assert.equal(deviceOrderFor(undefined), null);
	assert.deepEqual(deviceOrderFor("browser-first"), ["here", "site"]);
	assert.deepEqual(deviceOrderFor("box-first"), ["site", "here"]);
	assert.equal(threeWayForOrder(null), "auto");
	assert.equal(threeWayForOrder(["here", "site"]), "browser-first");
	assert.equal(threeWayForOrder(["site", "here"]), "box-first");
	assert.deepEqual(moveDeviceRunner(["here", "site"], "site", -1), ["site", "here"]);
	assert.deepEqual(moveDeviceRunner(["here", "site"], "here", -1), ["here", "site"]);
	// Voice: the cloud first sends a voiceover to a cloud editor; a call that says where keeps that.
	assert.equal(withVoiceRow("editor_add_voiceover", {}, "box-first").preferContainer, true);
	assert.equal(withVoiceRow("editor_add_voiceover", {}, "browser-first").preferContainer, undefined);
	assert.equal(withVoiceRow("editor_add_voiceover", { preferContainer: false }, "box-first").preferContainer, false);
	assert.equal(withVoiceRow("editor_add_voiceover", { __runOn: "tab" }, "box-first").preferContainer, undefined);
	assert.equal(withVoiceRow("template_render_video", {}, "box-first").preferContainer, undefined);
	assert.deepEqual(parseAccountRoutes({ voiceInBrowser: "box-first", meshRun: "desktop,site", meshWhenDown: "wait" }), {
		voiceInBrowser: "box-first",
		meshRun: "desktop,site",
		meshWhenDown: "wait",
	});
	assert.equal(normalizeBrowserAiPreference({}, { isMobile: false, ramBudgetBytes: null })?.voiceInBrowser, "auto");
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /VOICE_TOOLS\.has\(opts\.tool\) && !\(await lacksCloudCompute\(opts\.userId, opts\.args\)\)/);
	assert.match(relay, /withVoiceRow\(opts\.tool, opts\.args \?\? \{\}, await browserAiPreferenceField\(supabase, opts\.userId, "voiceInBrowser"\)\)/);
	const settings = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(settings, /<DeviceRoutes /);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /"voiceInBrowser": \{\s*"label": "Voice"/);
});

test("Run on for just the next job: used once, by the next job of that row, never stored", () => {
	_resetNextJobPicksForTests();
	let told = 0;
	const stop = subscribeNextJobPicks(() => told++);
	setNextJobPick("imageEdit", "site");
	assert.equal(nextJobPick("imageEdit"), "site");
	assert.equal(nextJobPick("video"), null);
	assert.equal(takeNextJobPick("imageEdit"), "site");
	assert.equal(takeNextJobPick("imageEdit"), null);
	assert.equal(told, 2);
	stop();
	assert.equal(runOnValueForRunner("huggingface"), "hf");
	assert.equal(runOnValueForRunner("site"), "cloud");
	assert.equal(runnerForRunOn("hf"), "huggingface");
	assert.equal(runnerForRunOn("cloud"), "site");
	assert.equal(runnerForRunOn("machine"), "machine");
	assert.equal(runnerForRunOn("tab"), null);
	assert.equal(runnerForRunOn(undefined), null);
	// The tool path carries the pick on the call, so its two looks agree; the buttons use it up.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /const next = takeNextJobPick\(gen\);\s*if \(next\) \{\s*rawArgs\[RUN_ON_ARG\] = runOnValueForRunner\(next\);/);
	assert.match(ops, /if \(pick === "site"\) return false;/);
	assert.match(ops, /onlyHere: runnerForRunOn\(args\[RUN_ON_ARG\]\) !== null/);
	const machine = read("packages/actioneditor-editor/services/gpu-machine.ts");
	assert.match(machine, /const pick = gen \? \(opts\.peek \? nextJobPick\(gen\) : takeNextJobPick\(gen\)\) : null;\s*if \(!pick && opts\.site\) return null;/);
	assert.match(machine, /\|\| opts\.onlyHere\) throw e;/);
	const menu = read("packages/actioneditor-editor/components/RunOnChoice.tsx");
	assert.match(menu, /<optgroup label=\{t\("nextJobOnly"\)\}>/);
	assert.match(menu, /setNextJobPick\(kind, picked\);/);
	assert.match(read("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx"), /if \(onSite\) takeNextJobPick\("interview"\);/);
	assert.match(read("packages/actioneditor-editor/editor/ComposeStillSection.tsx"), /await machineForKind\("image_edit", \{ site: onSite \}\)/);
	_resetNextJobPicksForTests();
});
