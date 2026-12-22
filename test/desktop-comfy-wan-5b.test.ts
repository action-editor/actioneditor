/**
 * Wan 2.2 TI2V 5B for Macs too small for the 14B (D13): lib/desktop/comfy/wan-5b.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildChecklist, type ComfyFacts } from "../lib/desktop/comfy/checklist";
import { OUR_PACK_NODES } from "../lib/desktop/comfy/features";
import {
	planWan5b,
	WAN_5B_FILES,
	WAN_5B_KIND,
	wan5bFrames,
	wan5bGraph,
	wan5bNodes,
	wanModelFor,
} from "../lib/desktop/comfy/wan-5b";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

test("the 14B whenever the computer holds it; the 5B on a small Mac unless the person sends those jobs elsewhere", () => {
	assert.equal(wanModelFor("nvidia-linux", 8), "14b");
	assert.equal(wanModelFor("amd", 8), "14b");
	assert.equal(wanModelFor("apple", null), "14b", "unknown memory keeps the featured model");
	assert.equal(wanModelFor("apple", 64), "14b");
	assert.equal(wanModelFor("apple", 128, "cloud"), "14b", "the choice only applies where the 14B cannot run");
	assert.equal(wanModelFor("apple", 32), "5b");
	assert.equal(wanModelFor("apple", 16), "5b");
	assert.equal(wanModelFor("apple", 32, "cloud"), "cloud");
	assert.equal(wanModelFor("apple", 8), "cloud");
});

test("the 5B's files are pinned and Apache-2.0 sources", () => {
	assert.deepEqual(
		WAN_5B_FILES.map((f) => f.url.split("/").slice(3, 5).join("/")),
		["QuantStack/Wan2.2-TI2V-5B-GGUF", "city96/umt5-xxl-encoder-gguf", "Comfy-Org/Wan_2.2_ComfyUI_Repackaged"],
	);
	for (const f of WAN_5B_FILES) {
		assert.match(f.url, /\/resolve\/[0-9a-f]{40}\//);
		assert.match(f.sha256 ?? "", /^[0-9a-f]{64}$/);
	}
	const total = WAN_5B_FILES.reduce((sum, f) => sum + f.minBytes, 0);
	assert.ok(total < 14e9 && total > 12e9, `about 13 GB, got ${total}`);
});

test("plan and graph: 24 fps, 4n+1 frames up to 121, sides by 32, ComfyUI's TI2V template sampling", () => {
	assert.equal(wan5bFrames(5), 121);
	assert.equal(wan5bFrames(3), 73);
	assert.equal(wan5bFrames(60), 121);
	const i2v = planWan5b({ prompt: "she waves", imageWidth: 1920, imageHeight: 1080, quality: "standard", seed: 7 });
	assert.deepEqual([i2v.width % 32, i2v.height % 32, i2v.fps, i2v.cfg, i2v.steps], [0, 0, 24, 5, 20]);
	assert.ok(Math.max(i2v.width, i2v.height) <= 832);
	const g = wan5bGraph(i2v, "a.png") as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
	assert.equal(g["9"].class_type, "Wan22ImageToVideoLatent");
	assert.deepEqual(g["9"].inputs.start_image, ["10", 0]);
	assert.deepEqual(g["5"], { class_type: "CLIPLoaderGGUF", inputs: { clip_name: "umt5-xxl-encoder-Q8_0.gguf", type: "wan" } });
	assert.deepEqual([g["11"].inputs.sampler_name, g["11"].inputs.scheduler, g["11"].inputs.cfg], ["uni_pc", "simple", 5]);
	const t2v = wan5bGraph(planWan5b({ prompt: "a beach", ratio: "9:16", seed: 1 }), null) as typeof g;
	assert.equal(t2v["10"], undefined);
	assert.equal(t2v["9"].inputs.start_image, undefined);
	assert.deepEqual([t2v["9"].inputs.width, t2v["9"].inputs.height], [480, 832]);
	for (const node of ["UnetLoaderGGUF", "CLIPLoaderGGUF"]) assert.ok(wan5bNodes().includes(node) && OUR_PACK_NODES.includes(node), node);
});

const mac = (ramGb: number, ready = false) =>
	({
		version: "0.47.1",
		os: "posix",
		argv: [],
		folder: null,
		ramGb,
		devices: [{ type: "mps", name: "mps", vramGb: ramGb }],
		nodes: new Set(ready ? wan5bNodes() : []),
		models: ready ? Object.fromEntries(WAN_5B_FILES.map((f) => [f.folder, [f.name]])) : {},
	}) as unknown as ComfyFacts;

test("a 32 GB Mac: Animate image and Text to video on the 5B, the 14B's work elsewhere, or all of it elsewhere by choice", () => {
	const list = buildChecklist(mac(32, true));
	assert.deepEqual([list.wanModel, list.memoryGb], ["5b", 32]);
	const row = (id: string) => list.rows.find((r) => r.id === id);
	assert.deepEqual([row("animate-image")?.status, row("animate-image")?.model], ["ready", "wan-5b"]);
	assert.deepEqual([row("text-to-video")?.status, row("text-to-video")?.model], ["ready", "wan-5b"]);
	for (const id of ["fast-previews", "talking-video", "talking-scene"]) assert.deepEqual([row(id)?.status, row(id)?.reason], ["not-here", "small-mac"], id);
	assert.ok(list.readyKinds.includes("i2v") && list.readyKinds.includes("t2v") && list.readyKinds.includes(WAN_5B_KIND));

	const elsewhere = buildChecklist(mac(32, true), new Set(), {}, { smallMac: "cloud" });
	assert.equal(elsewhere.wanModel, "cloud");
	assert.deepEqual([elsewhere.rows.find((r) => r.id === "animate-image")?.status, elsewhere.rows.find((r) => r.id === "animate-image")?.reason], ["not-here", "small-mac"]);
	assert.ok(!elsewhere.readyKinds.includes("i2v") && !elsewhere.readyKinds.includes(WAN_5B_KIND));

	const big = buildChecklist(mac(96, true));
	assert.equal(big.wanModel, "14b");
	assert.equal(big.rows.find((r) => r.id === "animate-image")?.model, undefined);
});

test("the app: the choice is saved, the 5B's graphs run, the account route and the interview leave a 5B Mac alone", () => {
	const comfy = read("desktop/src/comfy.ts");
	assert.match(comfy, /"desktop:local-ai-small-mac"/);
	assert.match(comfy, /buildChecklist\(facts, ownFiles\(\), helperFacts\(\), \{ smallMac: settings\.smallMac \}\)/);
	assert.match(comfy, /const on5b = wanModelNow === "5b" \|\| wantsWan5bForm\(form\.get\("model"\)\);/);
	assert.match(comfy, /if \(on5b\) \{\n\t\tconst small = planWan5b\(/);
	assert.match(comfy, /if \(wanModelNow === "5b" \|\| wantsWan5bForm\(form\.get\("model"\)\)\) \{\n\t\tconst small = planWan5b\(/);
	assert.match(comfy, /!kinds\.includes\(WAN_5B_KIND\) && INTERVIEW_NEEDS_KINDS/);
	assert.match(read("desktop/src/comfy-fleet.ts"), /if \(kinds\.includes\(WAN_5B_KIND\)\) kinds = kinds\.filter\(\(kind\) => kind !== "i2v" && kind !== WAN_5B_KIND\)/);
	assert.match(read("desktop/src/comfy-jobs-host.ts"), /if \(name === "i2v" && wan5bNow\(\)\)/);
	assert.match(read("desktop/src/preload.ts"), /setSmallMac: \(choice: "5b" \| "cloud"\) => ipcRenderer\.invoke\("desktop:local-ai-small-mac", choice\)/);
	const panel = read("packages/actioneditor-editor/editor/settings/LocalAiPanel.tsx");
	assert.match(panel, /setSmallMac\("cloud"\)/);
	assert.match(panel, /setSmallMac\("5b"\)/);
	const en = JSON.parse(read("lib/i18n/messages/en/gpuMachine.json")).localAi;
	assert.match(en.smallMac.elsewhere, /your own GPU machine/);
	assert.match(en.reason["small-mac"], /\{gb\}/);
});

test("an Animate image with an end frame: the editor sends it, Local AI's 14B draws it, a 5B Mac passes it on", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /if \(end\) values\.endImage = imageFile\(\(await resolveInitImage\(store, end\)\)\.blob, "animate-end"\)/);
	// A 5B chosen by the call drops the end frame instead (2026-12-07), so that rule is for the 14B.
	assert.match(ops, /if \(tool === "editor_animate_image" && str\(args\.endImage\)\.trim\(\) && !wantsWan5bModel\(args\)\) \{\n\t\tconst \{ WAN_5B_KIND \}/);
	// Local AI is asked through the row's order ("Where work runs", lib/compute/work-routes.ts).
	assert.match(ops, /routedMachine\(generationKindForTool\(tool, args\), \(\) => localMachineForTool\(tool, args\), pref,/);
	const comfy = read("desktop/src/comfy.ts");
	assert.match(comfy, /graph: wanBuiltinI2vGraph\(plan, uploaded, `action_editor_i2v_\$\{id\}`, end\)/);
	assert.match(comfy, /if \(endBytes && wanModelNow === "5b"\) return json\(res, 400/);
	assert.match(read("lib/desktop/comfy/job-api.ts"), /\{ name: "endImage", type: "image", label: "End frame" \}/);
	// The boxes' Text to video draft looks for the pair the bundle now ships.
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(nodes, /\["t2v", "high_noise", "lightx2v"\]/);
	assert.doesNotMatch(nodes, /"lightning"\]/);
});
