import { createRequire } from "node:module";
/**
 * Browser AI manager, Phase 1a: the pieces are wired where the plan says.
 *
 * Source-level, because what these check is presence: the boot component is
 * mounted where the relay is, the status chip sits where the user looks, the
 * presence heartbeat carries the ledger, and the speech bridge exposes the
 * preload/unload hooks the family adapters call.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parseCapabilities } from "../lib/mcp/device-capability-routing";
import { familiesForTool, toolModelBytes } from "../lib/browser-ai/model-sizes";
import { GB } from "../lib/browser-ai/types";

const require = createRequire(import.meta.url);

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("the boot component is mounted next to the relay and in the GHL settings shell", () => {
	const layout = read("src/routes/workspace/route.tsx");
	// No experience id: telemetry rows carry none (they never needed one).
	assert.match(layout, /<BrowserAiBoot \/>/);
	const ext = read("app/(embeds)/ext/settings/tour-provider.tsx");
	assert.match(ext, /<BrowserAiBoot \/>/);
});

test("the status chip is in the automation bar and the Director header; the full panel is in Settings → AI Models", () => {
	assert.match(read("app/(workspace)/workspace/automation-status-bar.tsx"), /<BrowserAiStatus variant="chip"/);
	assert.match(read("packages/actioneditor-editor/tour/TourHub.tsx"), /<BrowserAiStatus variant="chip" \/>/);
	const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(panel, /<BrowserAiStatus variant="full" \/>/);
	// The existing tests' anchors survive.
	assert.match(panel, /export const AiModelsSettings/);
	assert.match(panel, /TASK_CATEGORIES\.map/);
});

test("the chip's card escapes the clipping bars through a body portal", () => {
	// The automation bar and the Director panel both clip their contents, so a
	// card positioned inside the chip was cut off and the click looked dead.
	const status = read("packages/actioneditor-editor/components/browser-ai/BrowserAiStatus.tsx");
	assert.match(status, /createPortal\(/);
	assert.match(status, /className="openreel-editor fixed z-\(--layer-[a-z-]+\)/);
	assert.doesNotMatch(status, /absolute bottom-full right-0/);
	assert.match(read("app/(workspace)/workspace/automation-status-bar.tsx"), /overflow-hidden/);
	assert.match(read("packages/actioneditor-editor/tour/TourHub.tsx"), /overflow-hidden flex flex-col max-h-\[75vh\]/);
});

test("presence carries the ledger and the server parses it fail-open", () => {
	const route = read("app/api/presence/route.ts");
	for (const key of ["loadedBytes", "budgetBytes", "llmBytes", "ramEstimateBytes"]) {
		assert.ok(route.includes(`"${key}"`), `presence route must accept ${key}`);
	}
	assert.match(route, /raw\.pressure === "ok" \|\| raw\.pressure === "elevated" \|\| raw\.pressure === "critical"/);

	const caps = parseCapabilities({
		pressure: "critical",
		loadedBytes: 5 * GB,
		budgetBytes: 6 * GB,
		gpuClass: "unified",
		isolated: false,
		ready: ["llm:qwen3.5-4b", "whisper:"],
		llmBytes: 3 * GB,
	});
	assert.equal(caps?.pressure, "critical");
	assert.equal(caps?.loadedBytes, 5 * GB);
	assert.equal(caps?.budgetBytes, 6 * GB);
	assert.equal(caps?.gpuClass, "unified");
	assert.equal(caps?.isolated, false);
	assert.deepEqual(caps?.ready, ["llm:qwen3.5-4b", "whisper:"]);
	assert.equal(caps?.llmBytes, 3 * GB);
	// Junk is dropped, not thrown, and a snapshot of only junk is "unknown".
	assert.equal(parseCapabilities({ pressure: "bogus", loadedBytes: -1, ready: [1, 2] }), null);
	// Old clients that report nothing new still parse as before.
	assert.deepEqual(parseCapabilities({ webgpu: true }), { webgpu: true });
});

test("tool → family mapping and the server-side model bytes", () => {
	assert.deepEqual(familiesForTool("source_transcribe"), ["whisper"]);
	assert.deepEqual(familiesForTool("clip_generate_ideas"), ["llm"]);
	assert.deepEqual(familiesForTool("editor_set_text"), []);
	assert.equal(toolModelBytes("editor_set_text"), 0);
	assert.ok(toolModelBytes("source_transcribe") >= 600 * 1024 * 1024);
	assert.equal(toolModelBytes("clip_generate_ideas"), 3 * GB, "no reported LLM: assume 3 GB");
	assert.equal(toolModelBytes("clip_generate_ideas", { llmBytes: 1 * GB }), 1 * GB);
});

test("crash reports have somewhere to land", () => {
	// One Reporting-Endpoints header for both builds, set by proxy.ts with the
	// content policy's own endpoint beside it (lib/site/security-headers.ts).
	const headers = read("lib/site/security-headers.ts");
	assert.match(headers, /Reporting-Endpoints/);
	assert.match(headers, /browser-ai="\/api\/browser-ai\/crash-report"/);
	const route = read("app/api/browser-ai/crash-report/route.ts");
	assert.match(route, /r\.type !== "crash"/);
	assert.match(route, /event_type: "crash-report"/);
});

test("the speech bridge can preload, unload and report what it holds", () => {
	const bridge = read("public/cfs-web/cfs-web-ai.js");
	assert.match(bridge, /global\.__CFS_preloadAi = function \(kind\)/);
	assert.match(bridge, /global\.__CFS_unloadAi = function \(kind\)/);
	assert.match(bridge, /global\.__CFS_aiLoaded = function \(\)/);
	// A first call waits for the worker source instead of loading a second
	// Kokoro on the main thread.
	assert.match(bridge, /if \(!workerDead && workerFetchPromise\)/);
	assert.match(bridge, /if \(typeof Worker !== "undefined"\) getWorker\(\);/);
	const worker = read("public/cfs-web/cfs-web-ai-worker.js");
	assert.match(worker, /type === "preload"/);
	assert.match(worker, /type === "unload"/);
	// STT preloads where STT runs (main thread when WebGPU exists), so the
	// counted model is the one that answers.
	assert.match(bridge, /call\.kind === "preload" && call\.target === "stt"/);
});

test("the gpu probe is the only adapter request left in the presence path", () => {
	const realtime = read("app/(workspace)/workspace/media/components/use-page-presence.ts");
	assert.ok(!realtime.includes("isWebGpuAvailable"), "presence must use the shared probe");
	assert.ok(!realtime.includes("getDeviceProfile"), "presence must use the shared probe");
});

// ── Phase 1b: one LLM entry point, and the warmers ───────────────────────────

test("the shared LLM session is the only caller of the engine's load", () => {
	// Every surface and library goes through acquireLlm/withLlm, so the lease
	// decides what is loaded and when it may be swapped. The deprecated
	// `ensureModelForTask` stays on the engine as a delegate for old code.
	const { execSync } = require("node:child_process") as typeof import("node:child_process");
	const out = execSync(
		"grep -rln --include='*.ts' --include='*.tsx' '\\.ensureModelForTask(' lib app packages || true",
		{ cwd: ROOT, encoding: "utf8" },
	)
		.split("\n")
		.filter(Boolean)
		.filter((f) => !f.includes("node_modules"));
	assert.deepEqual(out, [], `callers left: ${out.join(", ")}`);
	assert.match(read("lib/llm/engine.ts"), /@deprecated[\s\S]{0,400}ensureModelForTask/);
});

test("a changed model is switched through the session, not a global dispose", () => {
	for (const f of [
		"packages/actioneditor-editor/components/browser-ai/BrowserAiModelPicker.tsx",
		"app/(workspace)/workspace/media/components/clip-ideas-panel.tsx",
	]) {
		const src = read(f);
		assert.match(src, /switchLlmModel\(\)/, `${f} should defer the unload to the last lease`);
		assert.doesNotMatch(src, /getInstance\(\)\.dispose\(\)/, `${f} must not dispose a model mid-generation`);
	}
});

test("the five model pickers are one component over the one preference", () => {
	const picker = read("packages/actioneditor-editor/components/browser-ai/BrowserAiModelPicker.tsx");
	assert.match(picker, /resolveLlmChoice\(/, "the picker reads the one preference");
	assert.match(picker, /withChoice\(browserAi, scope/, "the picker writes the one preference");
	assert.match(picker, /setDirectorModelChoice\(/, "the Director's localStorage key stays mirrored");
	assert.match(picker, /snapshot\?\.entries\.find\(\(e\) => e\.family === "llm"\)/, "the Loaded badge comes from the ledger");
	for (const f of [
		"packages/actioneditor-editor/editor/AiModelsPanel.tsx",
		"packages/actioneditor-editor/editor/ContentWritingModelPicker.tsx",
		"packages/actioneditor-editor/editor/ai-director/DirectorModelMenu.tsx",
		"packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx",
		"app/(workspace)/workspace/media/components/clip-ideas-panel.tsx",
	]) {
		const src = read(f);
		assert.match(src, /BrowserAiModelPicker/, `${f} should render the shared picker`);
		// No private copy of the backend toggle or the model select is left.
		assert.doesNotMatch(src, /getModelsForBackend\([a-zA-Z]+\)\.map|backendModels\.map|CLIP_BACKEND_OPTIONS|BACKEND_OPTIONS\.map/, `${f} keeps no picker of its own`);
	}
	// Settings keeps its contract: a card per task category, plus the primary and the Director.
	const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(panel, /scope="primary" variant="full"/);
	assert.match(panel, /scope="director" variant="full"/);
	assert.match(panel, /TASK_CATEGORIES\.map\(\(cat\) => \(\s*<BrowserAiModelPicker key=\{cat\.id\} scope=\{cat\.id\} variant="full" \/>/);
});

test("the long clip and social runs hold one lease for the whole run", () => {
	for (const [f, reason] of [
		["lib/clip/segment-detection-llm.ts", "clip detection"],
		["lib/clip/quality-pipeline.ts", "quality pipeline"],
		["lib/clip/boundary-refiner.ts", "boundary refinement"],
		["lib/video-template/deck-planner.ts", "deck planner"],
		["lib/social/meta-llm.ts", "social meta"],
	] as const) {
		const src = read(f);
		assert.match(src, new RegExp(`reason: "${reason}"`), `${f} names its lease`);
		assert.match(src, /lease\??\.release\(\)/, `${f} releases in a finally`);
	}
	// A custom GGUF rides on the variant so the ledger and the picker agree.
	assert.match(read("lib/browser-ai/families/llm.ts"), /customGgufUrl/);
});

test("the boot runs the warmers and the manager keeps what the crash guard found", () => {
	assert.match(read("packages/actioneditor-editor/components/browser-ai/BrowserAiBoot.tsx"), /startLlmWarmers\(\{ host \}\)/);
	assert.match(read("lib/browser-ai/model-manager.ts"), /export function getBootAssessment/);
	const warm = read("lib/browser-ai/preload.ts");
	assert.match(warm, /isLlmCached/, "a preload must check the cache first");
	assert.match(warm, /priority: "idle"/, "warmers never outrank a real request");
});
