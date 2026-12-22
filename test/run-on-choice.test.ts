/**
 * "Run on" beside Transcribe, Generate Image and Generate Video is the same
 * setting as Settings → AI Models and Settings → My GPU, never a copy. A
 * choice that is not open yet stays in the list with what opens it: a free
 * account for a guest, a plan for cloud processing, the person's own GPU
 * machine on AWS.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	cloudFromCapabilities,
	deviceLabel,
	gpuOptions,
	orderWithFirst,
	routeGoesToCloudFirst,
	routeOptions,
	shownGpu,
	shownRoute,
	shownWorkRunner,
	transcribeOptions,
	type WorkRunOnContext,
	workRunOptions,
} from "../lib/browser-ai/run-on";
import { readSource } from "./helpers/read-source";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("this browser, or this machine inside the desktop app and the AWS editor", () => {
	assert.equal(deviceLabel(false), "This browser");
	assert.equal(deviceLabel(true), "This machine");
	assert.equal(routeOptions({ guest: false, cloud: true, onMachine: true })[1].label, "This machine");
});

test("the cloud choice: open on a plan with cloud processing, sign-up for a guest, upgrade without it", () => {
	const cloudOf = (guest: boolean, cloud: boolean) =>
		routeOptions({ guest, cloud, onMachine: false }).find((o) => o.value === "box-first");
	assert.equal(cloudOf(false, true)?.unlock, undefined);
	assert.equal(cloudOf(true, false)?.unlock, "signup");
	assert.equal(cloudOf(false, false)?.unlock, "upgrade");
	// The other two never lock.
	assert.ok(routeOptions({ guest: true, cloud: false, onMachine: false }).filter((o) => o.unlock).length === 1);
});

test("what is shown follows the stored route, and a locked cloud shows this device", () => {
	assert.equal(shownRoute("box-first", { guest: false, cloud: true }), "box-first");
	assert.equal(shownRoute(undefined, { guest: false, cloud: true }), "auto");
	assert.equal(shownRoute("box-first", { guest: false, cloud: false }), "browser-first");
	assert.equal(shownRoute("auto", { guest: true, cloud: false }), "browser-first");
});

test("only a stored Cloud on a plan that has it skips this device", () => {
	assert.equal(routeGoesToCloudFirst("box-first", { guest: false, cloud: true }), true);
	assert.equal(routeGoesToCloudFirst("auto", { guest: false, cloud: true }), false);
	assert.equal(routeGoesToCloudFirst("browser-first", { guest: false, cloud: true }), false);
	assert.equal(routeGoesToCloudFirst("box-first", { guest: false, cloud: false }), false);
	assert.equal(routeGoesToCloudFirst("box-first", { guest: true, cloud: false }), false);
});

test("cloud processing from the editor's capabilities", () => {
	assert.equal(cloudFromCapabilities(true, { features: null, enforced: false }), false);
	assert.equal(cloudFromCapabilities(false, { features: null, enforced: true }), true);
	assert.equal(cloudFromCapabilities(false, { features: [], enforced: false }), true);
	assert.equal(cloudFromCapabilities(false, { features: [], enforced: true }), false);
	assert.equal(cloudFromCapabilities(false, { features: ["cloud_compute"], enforced: true }), true);
});

test("images and video: the machine is offered as a way in until one is connected", () => {
	const machineOf = (connected: boolean) =>
		gpuOptions({ guest: false, machineConnected: connected }).find((o) => o.value === "machine");
	assert.equal(machineOf(false)?.unlock, "connect-machine");
	assert.equal(machineOf(true)?.unlock, undefined);
	assert.equal(gpuOptions({ guest: true, machineConnected: true }).find((o) => o.value === "cloud")?.unlock, "signup");
	assert.equal(shownGpu({ machineConnected: true, machineRunsJobs: true }), "machine");
	assert.equal(shownGpu({ machineConnected: true, machineRunsJobs: false }), "cloud");
	assert.equal(shownGpu({ machineConnected: false, machineRunsJobs: true }), "cloud");
});

test("the pickers write the settings themselves, not a copy", () => {
	const ui = read("packages/actioneditor-editor/components/RunOnChoice.tsx");
	assert.match(ui, /setBrowserAiRoutes/, "routes go through the account's route save");
	assert.match(ui, /setMachineRunJobs/, "the GPU choice flips My GPU's switch");
	assert.match(ui, /subscribeMachineConfig/, "and follows it when Settings changes it");
	const machine = read("packages/actioneditor-editor/services/gpu-machine.ts");
	assert.match(machine, /dispatchEvent\(new Event\(MACHINE_CHANGE_EVENT\)\)/, "every save tells the page");
	const settings = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	// The old "Images and video" switch became the generation rows of "Where work runs" (lib/compute/work-routes.ts).
	assert.match(settings, /<GenerationRoutes pref=\{pref\} setRoutes=\{setRoutes\} \/>/, "Settings → AI Models has the generation rows");
});

test("the places that offer it", () => {
	const transcribe = read("components/transcribe-button.tsx");
	assert.match(transcribe, /<TranscribeRunOn /);
	assert.match(transcribe, /routeGoesToCloudFirst\(transcribeRouteNow\(\), cloudContextNow\(\)\)/);
	const image = read("packages/actioneditor-editor/editor/GenerateImagePanel.tsx");
	assert.match(image, /<WorkRunOn\s+kind=\{mode === "refs" \? "imageEdit" : "imageGen"\}/);
	assert.match(image, /const onOwnMachine = route\.runner !== "site";/, "the Sign up mark only when the site runs it");
	const interview = read("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx");
	assert.match(interview, /<WorkRunOn kind="interview" machineKind="interview"/);
	assert.match(interview, /if \(!onSite && \(await tabTakes\(body\)\)\)/, "Hugging Face or this computer run it from the tab, before the site's sign-up gate");
	const video = read("packages/actioneditor-editor/editor/GenerateVideoPanel.tsx");
	assert.match(video, /<GpuMachinePitch task="image-to-video" \/>/);
	assert.match(video, /<WorkRunOn kind="video" machineKind="i2v"/);
	assert.match(video, /videoRoute\.runner === "huggingface" \? \(\s*<GpuMachinePanel key="huggingface" compact studio/);
	assert.doesNotMatch(video, /tab\.id !== "machine" \|\| hasMachine/, "the My GPU tab shows without a machine, as the way in");
});

test("This machine means the machine: a refusal says why, with a one-run way to the browser", async () => {
	const fb = await import("../lib/desktop/machine-fallback");
	fb.setMachineFallback(undefined);
	assert.equal(fb.machineFallbackSetting(), "stop", "stop is the default");
	assert.equal(fb.browserFallbackAllowed(), false);
	assert.throws(() => fb.machineCouldNot("captions", "no model."), /Captions could not run on this machine: no model\. Nothing was run/);
	assert.equal(await fb.withBrowserAllowed(async () => fb.browserFallbackAllowed()), true);
	assert.equal(fb.browserFallbackAllowed(), false, "only for that run");
	fb.setMachineFallback("browser");
	assert.doesNotThrow(() => fb.machineCouldNot("language", "no file"));
	assert.equal(fb.machineFallbackNotice("language", "no file"), "The language model ran in this browser, not on this machine: no file.");
	fb.setMachineFallback("stop");

	const settings = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(settings, /onMachine && \(/, "the setting shows only in the desktop app and the AWS editor");
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /When this machine can't run it/);
	assert.match(read("packages/actioneditor-editor/stores/settings-store.ts"), /setMachineFallback\(value\)/, "kept in step with the setting");
	assert.match(read("packages/actioneditor-editor/editor/inspector/CaptionGeneratePanel.tsx"), /withBrowserAllowed\(run\)/);
	assert.match(read("components/transcribe-button.tsx"), /withBrowserAllowed\(handleTranscribe\)/);
	assert.match(read("packages/actioneditor-editor/components/browser-ai/BrowserAiBoot.tsx"), /n\.kind === "machine-fallback"/, "an allowed fallback is still told");
});

const ctx = (over: Partial<WorkRunOnContext> = {}): WorkRunOnContext => ({
	guest: true,
	cloud: false,
	desktopUp: false,
	inDesktopApp: false,
	machineConnected: false,
	hfUp: false,
	...over,
});

test("a generation row's Run on: this computer, My GPU, Hugging Face and the cloud, with what opens each", () => {
	const labels = (o: ReturnType<typeof workRunOptions>) => o.map((x) => `${x.value}${x.unlock ? `:${x.unlock}` : ""}`);
	// In a browser, "This computer" is left out: only the desktop app has Local AI.
	assert.deepEqual(labels(workRunOptions("imageGen", ctx())), ["gpu:connect-machine", "huggingface:connect-machine", "site:signup"]);
	assert.deepEqual(labels(workRunOptions("imageGen", ctx({ inDesktopApp: true, hfUp: true }))), ["desktop:local-ai", "gpu:connect-machine", "huggingface", "site:signup"]);
	// A street interview has no My GPU (work-routes.ts ROW_RUNNERS).
	assert.deepEqual(labels(workRunOptions("interview", ctx({ guest: false, cloud: true, hfUp: true }))), ["huggingface", "site"]);
});

test("Run on shows where the job goes: a guest with Hugging Face connected runs there, not on the site", () => {
	assert.equal(shownWorkRunner("imageGen", null, ctx({ hfUp: true })), "huggingface");
	assert.equal(shownWorkRunner("imageGen", null, ctx()), "site");
	assert.equal(shownWorkRunner("interview", null, ctx({ hfUp: true })), "huggingface");
	// The person put the site first: it shows, even with Hugging Face up.
	assert.equal(shownWorkRunner("video", { videoRun: "site,huggingface" }, ctx({ hfUp: true })), "site");
});

test("a pick puts that runner first and keeps the person's others behind it", () => {
	assert.deepEqual(orderWithFirst("imageGen", ["desktop", "gpu", "huggingface", "site"], "huggingface"), ["huggingface", "desktop", "gpu", "site"]);
	assert.deepEqual(orderWithFirst("video", ["huggingface", "site"], "site"), ["site", "huggingface"]);
	// A runner the person had left out comes back only as the one picked.
	assert.deepEqual(orderWithFirst("imageGen", ["site"], "huggingface"), ["huggingface", "site"]);
	// Not a runner of this row: the order is kept.
	assert.deepEqual(orderWithFirst("interview", ["huggingface", "site"], "gpu"), ["huggingface", "site"]);
});

test("the Hugging Face video form offers no end frame: the studio takes none yet", () => {
	const panel = read("packages/actioneditor-editor/editor/settings/GpuMachinePanel.tsx");
	assert.match(panel, /fields: kind\.fields\.filter\(\(field\) => field\.name !== "endImage"\)/);
});

test("Storyline, Compose still and the Inspector's AI image have Run on, and send the job there", () => {
	const inspector = read("packages/actioneditor-editor/editor/inspector/AiImageInspectorSection.tsx");
	assert.match(inspector, /<WorkRunOn\s+kind=\{machineKind === "txt2img" \? "imageGen" : "imageEdit"\}/);
	assert.match(inspector, /const picked = await machineForKind\(machineKind, \{ site: onSite \}\);/);
	// A guest is asked to sign up only for the cloud GPU.
	assert.ok(inspector.indexOf("await generateOnMachine(picked)") < inspector.indexOf("requestSignup(\"comfy\""));
	const compose = read("packages/actioneditor-editor/editor/ComposeStillSection.tsx");
	assert.match(compose, /<WorkRunOn kind="imageEdit" machineKind="image_edit" task="image edits"/);
	assert.match(compose, /makeMachineStill\(\s*picked,\s*"image_edit"/);
	// Kept where the person's files go (an account's storage, a guest's browser), so a scene can start from it.
	assert.match(compose, /setResultUrl\(await keepFile\(still,/);
	const storyline = read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx");
	assert.match(storyline, /<WorkRunOn kind="talking" machineKind="talking_scene"/);
	assert.match(storyline, /<WorkRunOn kind="video" machineKind="i2v"/);
	assert.match(storyline, /own \? \{ \.\.\.hopBody, runIn: "tab" \} : hopBody/);
	// Never the cloud GPU behind the person's back: a scene their runner cannot take fails with why.
	assert.match(storyline, /if \(!\(await ops\.machineTakesTool\(tab\.tool, args\)\)\) \{[\s\S]{0,400}throw new Error\(\s*t\(noStart \? "scene\.tabNeedsStart" : keptHere \? "scene\.tabCannotHere" : "scene\.tabCannot"\)/);
	// The refusal names the cause; the cloud GPU is offered only where it can run (not for a storyline kept here).
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const msgs = JSON.parse(read(`lib/i18n/messages/${lang}/generate.json`));
		assert.ok(msgs.aiContent.scene.tabNeedsStart && msgs.aiContent.scene.tabCannotHere, lang);
		assert.doesNotMatch(msgs.aiContent.scene.tabCannotHere, /cloud|nube|cloud|क्लाउड|クラウド|nuvem|云端/i, lang);
		assert.ok(msgs.video.hints.storylineOwn, lang);
	}
	assert.match(read("packages/actioneditor-editor/editor/GenerateVideoPanel.tsx"), /storylinesKeptHereFor\(pipelineId\)\s*\? t\("hints\.storylineOwn"\)/);
	assert.match(storyline, /op: "finish", segmentId/);
});

test("a Storyline take run on the person's own compute is prepared, not queued, and finished by its page", () => {
	const run = read("lib/ai-content/run.ts");
	assert.match(run, /if \(opts\.inTab\) \{\s*\/\/[^\n]*\n\s*return \{ status: "tab" as const, tool: "editor_animate_scene", args: \{ \.\.\.args, add: false \} \};/);
	assert.equal((run.match(/inTab: opts\.inTab,/g) ?? []).length, 3);
	// Only a running take no queued job owns, and only with an https clip.
	assert.match(run, /if \(segment\.status !== "running" \|\| segment\.job_id\) throw/);
	assert.match(run, /if \(!opts\.failed && !outputUrl\) throw/);
	const route = read("app/api/ai-content/generations/[id]/route.ts");
	assert.match(route, /if \(body\.op === "finish"\) \{/);
	assert.equal((route.match(/inTab: body\.runIn === "tab",/g) ?? []).length, 2);
	// No plan or credit is asked for a scene the person's own compute makes.
	const generate = read("app/api/ai-content/generate/route.ts");
	assert.match(generate, /if \(!inTab\) \{\s*const upgrade = await featureGateForRequest/);
	// A silent scene from its start still is the machine's Animate image, with its last frame for the next scene.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /if \(tool === "editor_animate_scene" && silentSceneClip\(args\)\) return "i2v";/);
	assert.match(ops, /!localTalkingScene\(args\) && !silentSceneClip\(args\)\) return false;/);
	assert.match(ops, /const lastFrameUrl = await uploadLastFrame\(context, video\)/);
});

test("Transcribe: this device, each linked machine by name, then the cloud", () => {
	const signedIn = { guest: false, cloud: true, onMachine: false };
	const machines = [
		{ nodeId: "desk1", name: "Studio Mac" },
		{ nodeId: "hf1", name: "My Hugging Face Space" },
	];
	const values = (opts?: Parameters<typeof transcribeOptions>[2]) => transcribeOptions(signedIn, machines, opts).map((o) => o.value);
	assert.deepEqual(values(), ["auto", "browser-first", "machine:desk1", "machine:hf1", "box-first"]);
	assert.equal(transcribeOptions(signedIn, machines)[2].label, "Studio Mac");
	assert.deepEqual(values({ cloudOff: true }), ["browser-first", "machine:desk1", "machine:hf1"], "a file only this computer has");
	assert.deepEqual(values({ deviceOff: true }), ["machine:desk1", "machine:hf1", "box-first"], "a phone");
	const none = transcribeOptions({ guest: true, cloud: false, onMachine: false }, []);
	assert.equal(none.find((o) => o.value === "connect-own")?.unlock, "connect-machine", "with none linked, the way to link one");
});

test("every Transcribe button offers the same places", () => {
	const dialog = read("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.match(dialog, /<PreviewTranscribeControl\s+key=/, "keyed by file: a run saves to the file it started on");
	for (const p of ["packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"]) {
		const src = read(p);
		assert.match(src, /phone && !ownMachine/, p);
		assert.match(src, /<TranscribeRunOn deviceOff/, p);
	}
	const button = read("components/transcribe-button.tsx");
	const own = button.slice(button.indexOf("const runOnOwnMachine"), button.indexOf("const handleTranscribe"));
	assert.doesNotMatch(own, /onError\?\.|beginLocalTranscribeHandoff|releaseAfterFailure/, "a failure on a chosen machine goes nowhere else");
});
