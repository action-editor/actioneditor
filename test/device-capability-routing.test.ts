/**
 * Capability routing decides, before a job is dispatched, whether the user's own
 * device can do it — so a weak machine stops paying for a doomed local attempt that
 * only the retry path rescues.
 *
 * Two failure modes matter more than the happy path, and most of these tests exist for
 * them. Routing too eagerly moves free work onto GPUs we pay for, so anything unknown
 * has to count as capable. Routing too timidly leaves the original problem in place, so
 * the worker's own presence row must not be mistaken for a capable user device.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	type DeviceCapabilities,
	capabilityRouteReason,
	deviceCanHandle,
	mobileCannotRun,
	parseCapabilities,
	shouldRouteForCapability,
	busyTabHoldsJob,
	toolDemand,
} from "../lib/mcp/device-capability-routing";
import { schemaColumn, schemaTableStatements } from "./helpers/schema-sql";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const WEAK_LAPTOP: DeviceCapabilities = {
	tier: "low",
	cpuCores: 2,
	memoryGb: 2,
	webgpu: false,
	isMobile: false,
};
const GOOD_DESKTOP: DeviceCapabilities = {
	tier: "high",
	cpuCores: 16,
	memoryGb: 32,
	webgpu: true,
	isMobile: false,
};
const PHONE: DeviceCapabilities = {
	tier: "mid",
	cpuCores: 8,
	memoryGb: 6,
	webgpu: true,
	isMobile: true,
};
const WORKER: DeviceCapabilities = { headless: true, tier: "high", webgpu: true };

test("tools are classified by what they demand, not by how long they take", () => {
	assert.equal(toolDemand("editor_generate_image"), "gpu");
	assert.equal(toolDemand("editor_animate_image"), "gpu");
	assert.equal(toolDemand("editor_generate_portrait"), "gpu");
	assert.equal(toolDemand("editor_generate_mesh"), "gpu");
	assert.equal(toolDemand("editor_generate_product_mesh"), "gpu");
	assert.equal(toolDemand("editor_animate_scene"), "gpu");
	assert.equal(toolDemand("editor_upscale_video"), "gpu");

	assert.equal(toolDemand("template_render_video"), "render");
	assert.equal(toolDemand("generate_run"), "render");
	assert.equal(toolDemand("generate_videos_from_clips"), "render");
	assert.equal(toolDemand("generate_videos_from_csv"), "render");
	assert.equal(toolDemand("queue_render_frames"), "render");
	// The unified export surface: a GIF and an audio mix are not .mp4 files, but
	// they composite/decode every frame the same way a video render does.
	assert.equal(toolDemand("editor_export_video"), "render");
	assert.equal(toolDemand("editor_export_audio"), "render");
	assert.equal(toolDemand("editor_render_gif"), "render");
	assert.equal(toolDemand("template_render_gif"), "render");
	assert.equal(toolDemand("template_render_audio"), "render");
	assert.equal(toolDemand("editor_prepare_export_sources"), "render");

	// A still is one frame; it stays light so a QC pass is not routed to a box.
	assert.equal(toolDemand("editor_render_preview"), "light");
	assert.equal(toolDemand("editor_list_export_sources"), "light");

	// The case that motivated the whole design: a weak machine transcribes fine —
	// slower, on WASM — so transcription must stay local and free. It is its own
	// demand only so a phone (which cannot hold the weights) can give it up.
	assert.equal(toolDemand("source_transcribe"), "model");
	assert.equal(toolDemand("project_transcribe"), "model");
	assert.equal(toolDemand("clip_generate_ideas"), "model");
	assert.equal(toolDemand("generate_social_meta"), "model");
	assert.equal(toolDemand("editor_add_text"), "light");
	assert.equal(toolDemand("editor_state"), "light");
});

test("a Busy tab may hold interactive work, never a render job", () => {
	for (const tool of [
		"generate_run",
		"generate_videos_from_clips",
		"generate_videos_from_csv",
		"template_render_video",
		"queue_render_frames",
	]) {
		assert.equal(busyTabHoldsJob(tool), false, tool);
	}
	for (const tool of [
		"editor_add_text",
		"editor_state",
		"source_transcribe",
		"clip_generate_ideas",
		"editor_generate_image",
	]) {
		assert.equal(busyTabHoldsJob(tool), true, tool);
	}
});

test("the Busy-tab drain skips render jobs instead of heartbeating them", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /busyTabHoldsJob/);
	assert.match(
		client,
		/getMcpAvailability\(\) === "busy" &&\s*\n?\s*!busyTabHoldsJob\(job\.tool\)/,
	);
	assert.match(
		client,
		/const held = pending\.filter\(\(job\) => busyTabHoldsJob\(job\.tool\)\)/,
	);
});

test("a weak device keeps light work and gives up only what it cannot do", () => {
	assert.equal(deviceCanHandle("light", WEAK_LAPTOP), true);
	assert.equal(deviceCanHandle("gpu", WEAK_LAPTOP), false);
	assert.equal(deviceCanHandle("render", WEAK_LAPTOP), false);

	assert.equal(deviceCanHandle("gpu", GOOD_DESKTOP), true);
	assert.equal(deviceCanHandle("render", GOOD_DESKTOP), true);
});

test("a phone is not asked to render or load a model, even with WebGPU", () => {
	// It reports an adapter and enough cores, so only the mobile flag stops it.
	// Phones throttle and background, which arrives as a stalled job, not a slow one,
	// and Whisper / Qwen / SD-Turbo weights alone get the iOS webview killed.
	assert.equal(deviceCanHandle("gpu", PHONE), false);
	assert.equal(deviceCanHandle("render", PHONE), false);
	assert.equal(deviceCanHandle("model", PHONE), false);
	assert.equal(deviceCanHandle("light", PHONE), true);
});

test("a weak desktop keeps model work; a phone-only user is routed to a worker", () => {
	assert.equal(deviceCanHandle("model", WEAK_LAPTOP), true);
	for (const tool of [
		"source_transcribe",
		"project_transcribe",
		"clip_generate_ideas",
		"generate_social_meta",
		"editor_generate_image",
	]) {
		assert.equal(shouldRouteForCapability(tool, [PHONE]), true, tool);
		assert.equal(shouldRouteForCapability(tool, [PHONE, WORKER]), true, tool);
		// A desktop alongside the phone keeps it local.
		assert.equal(shouldRouteForCapability(tool, [PHONE, GOOD_DESKTOP]), false, tool);
	}
	assert.equal(shouldRouteForCapability("source_transcribe", [WEAK_LAPTOP]), false);
	// Unknown is still capable: a session that never reported keeps its work.
	assert.equal(shouldRouteForCapability("source_transcribe", [null]), false);
	assert.equal(shouldRouteForCapability("editor_state", [PHONE]), false);

	assert.match(capabilityRouteReason("source_transcribe", [PHONE]), /phone/);
	assert.match(capabilityRouteReason("editor_generate_image", [PHONE]), /phone/);
});

test("mobileCannotRun names the model and GPU tools a phone tab must leave alone", () => {
	assert.equal(mobileCannotRun("source_transcribe"), true);
	assert.equal(mobileCannotRun("clip_generate_ideas"), true);
	assert.equal(mobileCannotRun("editor_generate_image"), true);
	assert.equal(mobileCannotRun("editor_add_text"), false);
	assert.equal(mobileCannotRun("template_render_video"), false);
});

test("unknown capability counts as capable, so nothing silently moves to our GPUs", () => {
	for (const caps of [null, undefined, {} as DeviceCapabilities]) {
		assert.equal(deviceCanHandle("gpu", caps), true);
		assert.equal(deviceCanHandle("render", caps), true);
	}
	// Sessions that predate the column report nothing at all.
	assert.equal(shouldRouteForCapability("editor_generate_image", [null]), false);

	// Absent WebGPU is not the same as a probe that came back false.
	assert.equal(deviceCanHandle("gpu", { tier: "low" }), true);
	assert.equal(deviceCanHandle("gpu", { webgpu: false }), false);
});

test("one capable device is enough to keep a job local", () => {
	// Desktop plus phone open: the user should not lose free local execution
	// because the weaker device happens to be listed too.
	assert.equal(
		shouldRouteForCapability("template_render_video", [PHONE, GOOD_DESKTOP]),
		false,
	);
	assert.equal(
		shouldRouteForCapability("template_render_video", [PHONE, WEAK_LAPTOP]),
		true,
	);
});

test("the worker's own presence does not switch the routing off", () => {
	// The regression this guards: the worker registers presence like any tab, so
	// counting it as a capable device disables capability routing exactly when the
	// worker is awake and ready to take the work.
	assert.equal(
		shouldRouteForCapability("editor_generate_image", [WEAK_LAPTOP, WORKER]),
		true,
	);
	// And with only the worker online there is no user device to judge — that is the
	// pre-existing no-session path, which owns its own error message.
	assert.equal(shouldRouteForCapability("editor_generate_image", [WORKER]), false);
	assert.equal(shouldRouteForCapability("editor_generate_image", []), false);
});

test("light tools are never routed, however weak the device", () => {
	for (const tool of ["source_transcribe", "clip_generate_ideas", "editor_state"]) {
		assert.equal(shouldRouteForCapability(tool, [WEAK_LAPTOP]), false, tool);
	}
});

test("the route is explained, so a cloud run is never an unexplained charge", () => {
	const gpu = capabilityRouteReason("editor_generate_image", [WEAK_LAPTOP]);
	assert.match(gpu, /editor_generate_image/);
	assert.match(gpu, /WebGPU/i);
	// What the device reported, so the line can be acted on rather than merely
	// recording that a decision happened.
	assert.match(gpu, /low tier/);
	assert.match(gpu, /2 cores/);

	const render = capabilityRouteReason("generate_run", [WEAK_LAPTOP]);
	assert.match(render, /generate_run/);
	assert.match(render, /render-heavy/i);
	assert.match(render, /2GB/);

	// The worker is the destination, so it is not listed as evidence.
	const withWorker = capabilityRouteReason("generate_run", [WEAK_LAPTOP, WORKER]);
	assert.ok(!/high tier/.test(withWorker), "the worker is not described as a candidate");

	// A device that reported nothing still reads sensibly.
	assert.match(capabilityRouteReason("generate_run", [null]), /unknown device/);
});

test("a client-written snapshot is parsed defensively, not trusted", () => {
	assert.deepEqual(parseCapabilities({ tier: "low", cpuCores: 2, webgpu: false }), {
		tier: "low",
		cpuCores: 2,
		webgpu: false,
	});

	// Garbage degrades to "unknown" rather than throwing inside dispatch.
	for (const bad of [null, undefined, "low", 7, [], { tier: "turbo" }, {}]) {
		assert.equal(parseCapabilities(bad), null, JSON.stringify(bad) ?? "undefined");
	}
	// Unknown keys are dropped; NaN/Infinity never reach a comparison.
	assert.deepEqual(parseCapabilities({ webgpu: true, nonsense: 1 }), { webgpu: true });
	assert.equal(parseCapabilities({ cpuCores: Number.NaN }), null);
	assert.equal(parseCapabilities({ memoryGb: Number.POSITIVE_INFINITY }), null);
});

test("dispatch consults capability before it waits for a tab, and honours the opt-out", () => {
	const relay = read("lib/mcp/relay.ts");

	// Order is the point: checking after waitForOnlineSession would only ever fire
	// when no tab was open, which the no-session path already handles.
	const capability = relay.indexOf("resolveCapabilityRoute(supabase, opts)");
	// Specifically the no-session fallback branch. requireSessionWake also waits
	// for a tab, and it is defined earlier in the file, so a bare search for the
	// wait would compare against a helper rather than the dispatch order.
	// The wait names the tool, so only a page that could take this job counts
	// (lib/mcp/page-runner.ts).
	const wait = relay.search(
		/\} else if \(\s*!\(await waitForOnlineSession\(supabase, opts\.userId, 6, 1_000, \{/,
	);
	assert.ok(capability > 0 && wait > 0);
	assert.ok(capability < wait, "capability is resolved before the online-session wait");

	// Gated on the same global switch as every other route to the container.
	assert.match(relay, /isContainerFallbackEnabled\(\) &&\s*\n?\s*opts\.args\?\.preferContainer !== false/);

	// A pinned editor session cannot be moved: its project only exists in that
	// realm. `pinned` is either pin — the durable session id or the live device.
	assert.match(relay, /!pinned &&\s*\n?\s*isContainerFallbackEnabled\(\)/);
});

test("the tab reports capability on connect, and a heartbeat cannot erase it", () => {
	const client = read(
		"app/(workspace)/workspace/media/components/use-page-presence.ts",
	);
	// Probed once: isWebGpuAvailable requests a real adapter, so repeating it on a
	// two-minute heartbeat would be a needless GPU request every two minutes.
	assert.match(client, /if \(capabilityProbe\) return capabilityProbe/);
	// One probe for the whole app (lib/browser-ai/device-probe.ts): the adapter,
	// not the `navigator.gpu` property, and a software adapter is a "no".
	assert.match(client, /getDeviceProbe/);
	assert.match(client, /webgpu: !!probe\.webgpu && !probe\.webgpu\.software/);
	// Only sent when known, so an unresolved probe doesn't post `capabilities: null`.
	// The live ledger fields (loaded bytes, pressure) ride along on each post but
	// a disconnect, with the page state (lib/mcp/save-first.ts reads `visible` and
	// `unsaved` there).
	assert.match(
		client,
		/const capabilities = deviceCapabilities && action !== "disconnect" \? \{ capabilities: presenceCapabilities\(\) \} : \{\};/,
	);
	assert.match(
		client,
		/function presenceCapabilities\(\): Record<string, unknown> \{[\s\S]{0,80}return \{\s*\.\.\.deviceCapabilities,\s*\.\.\.liveAiCapabilities\(\),\s*\.\.\.pageCapabilities\(\),/,
	);
	// What the page will claim rides along too (lib/mcp/page-runner.ts), and a
	// change is posted within seconds rather than on the next heartbeat.
	assert.match(
		client,
		/editorOpen: visibleEditorOpen\(\),\s*busy: getMcpAvailability\(\) === "busy",\s*sessionSaved: heldSessionSavedHere\(\),/,
	);
	assert.match(client, /watchPageState\(\);/);
	assert.match(client, /unwatchPageState\(\);/);

	const route = read("app/api/presence/route.ts");
	// Both upserts must omit the key when absent; writing undefined would null the
	// column on every heartbeat and undo the connect-time report.
	const omissions = route.match(/\.\.\.\(capabilities \? \{ capabilities \} : \{\}\)/g);
	assert.equal(omissions?.length, 2, "connect and heartbeat both omit when absent");

	// Client-supplied and reaching a decision that costs money, so it is bounded.
	assert.match(route, /n > 0 && n <= 1024/);
});

test("the worker marks itself as the destination, not a candidate", () => {
	const boot = read("app/(embeds)/worker/worker-boot.tsx");
	assert.match(boot, /headless: true/);
	assert.match(boot, /instanceId/);
});

test("the capabilities column is nullable, and its comment explains the null case", () => {
	// Exactly this: no NOT NULL and no default, so null means unknown.
	assert.equal(schemaColumn("device_sessions", "capabilities"), '"capabilities" "jsonb"');
	assert.match(
		schemaTableStatements("device_sessions"),
		/COMMENT ON COLUMN "public"\."device_sessions"\."capabilities" IS '[^\n]*Null means unknown/,
	);
});
