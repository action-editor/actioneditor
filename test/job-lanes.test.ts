/**
 * The lane model (lib/mcp/job-lanes.ts): lanes,
 * runner kinds, the stamp mapping, grace, leases, priority by plan,
 * pins, parity with the database's lane functions, and the lane-liveness soft-pin
 * follow-up (lib/fleet/lane-liveness.ts toolHasLiveRunner).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { schemaFunction } from "./helpers/schema-sql";
import { editorChromeSees, EDITOR_VISION_GRACE_MS } from "../lib/fleet/editor-vision-fallback";
import {
	type LaneMachine,
	laneForTool as livenessLaneForTool,
	liveRunnerKinds,
	type PresenceRow,
	runnerKindForMachine as livenessRunnerKindForMachine,
	scansSeeTool,
	toolHasLiveRunner,
} from "../lib/fleet/lane-liveness";
import {
	BROWSER_EDITOR_NAMED_EDIT_TOOLS,
	COMFY_PENDING_TOOLS,
	VISION_PENDING_TOOLS,
} from "../lib/fleet/pending-scan";
import { tabsTurnIsOver } from "../lib/fleet/quiet";
import { type SoftPinEnv, softPinReleased } from "../lib/fleet/retry-pin";
import { EDITOR_TRANSCRIBE_GRACE_MS } from "../lib/fleet/scheduler";
import { SALAD_TRANSCRIBE_TOOLS } from "../lib/fleet/transcribe-replica";
import type { GpuMode } from "../lib/fleet/types";
import { isRenderLaneTool } from "../lib/mcp/job-queue";
import {
	AI_GENERATION_PRIORITY,
	BACKGROUND_PRIORITY,
	BOX_CHROME_TRANSCRIBE_GRACE_MS,
	BOX_GRACE_MS,
	DEFAULT_PRIORITY,
	graceMsFor,
	isEditorScanTool,
	LANE_LEASE_MS,
	LANE_TOOLS,
	type Lane,
	LANES,
	laneColumnsFor,
	laneForTool,
	laneLeaseMs,
	lanesForRunner,
	PAID_PRIORITY,
	pageClaims,
	pinFor,
	pinLapsed,
	priorityArgFor,
	priorityFor,
	priorityFromArgs,
	RUNNER_KINDS,
	type RunnerKind,
	runnerKindForMachine,
	runnerKindsFor,
	TAB_OFFER_GRACE_MS,
	TEAM_PRIORITY,
	TRANSCRIBE_LEASE_MS,
	TRIAL_PRIORITY,
} from "../lib/mcp/job-lanes";
import { isPendingUnclaimed, type StaleJobRow } from "../lib/mcp/job-staleness";
import { ALL_TOOLS } from "../lib/mcp/registry";
import { tabVisionFallbackArgs } from "../lib/mcp/vision-fallback";
import {
	LIFETIME_ACTION_EDITOR_GRANTS,
	CREATOR_AI_GRANTS,
	CREATOR_AI_PRODUCT_ID,
	CREATOR_SOCIAL_GRANTS,
	CREATOR_SOCIAL_PRODUCT_ID,
	FREE_GRANTS,
	mergeGrants,
	STARTER_GRANTS,
	STARTER_PRODUCT_ID,
	TEAM_GRANTS,
	TEAM_PRODUCT_ID,
} from "../lib/plan/grants";
import { SEGMENT_CLIP_MODEL } from "../lib/source/vision/segments";

type Args = Record<string, unknown>;

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(env)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

// ─── Tools ──────────────────────────────────────────────────────────────────

/** Tools a tab runs that no registry entry or scan list names (cron and poll rows). */
const PAGE_ONLY_TOOLS = ["rss_poll_feed", "website_poll_source", "trend_poll", "editor_captions_from_audio"];

const UNIVERSE: string[] = [
	...new Set([
		...ALL_TOOLS.map((tool) => tool.name),
		...LANES.flatMap((lane) => LANE_TOOLS[lane]),
		...COMFY_PENDING_TOOLS,
		...VISION_PENDING_TOOLS,
		...BROWSER_EDITOR_NAMED_EDIT_TOOLS,
		...SALAD_TRANSCRIBE_TOOLS,
		...PAGE_ONLY_TOOLS,
	]),
].sort();

/** Stamps and tool args that change who may claim. */
const ARG_VARIANTS: Args[] = [
	{},
	{ provider: "chrome" },
	{ provider: "comfy" },
	{ mode: "segment" },
	{ model: SEGMENT_CLIP_MODEL },
	{ __reindexModel: SEGMENT_CLIP_MODEL },
	{ category: "txt2img" },
	{ voiceId: "clone:abc" },
	{ __browserIndex: true },
	{ __browserIndex: true, __tabOnly: true },
	{ __workerOnly: true },
	{ __sidecarJob: true },
	{ __comfyJob: true },
	{ __instanceId: "clore-1" },
	{ __sessionId: "session-1" },
	{ __deviceId: "device-1" },
	{ __editorVision: "clore-80994" },
];

test("lanes: every listed tool is in one lane, and maps back to it", () => {
	const seen = new Map<string, Lane>();
	for (const lane of LANES) {
		for (const tool of LANE_TOOLS[lane]) {
			assert.equal(seen.get(tool), undefined, `${tool} is in ${seen.get(tool)} and ${lane}`);
			seen.set(tool, lane);
			assert.equal(laneForTool(tool, {}), lane, tool);
		}
	}
	assert.deepEqual([...LANE_TOOLS.transcribe], [...SALAD_TRANSCRIBE_TOOLS]);
	assert.deepEqual([...LANE_TOOLS.vision_llm], ["media_understand", "queue_qc_render", "source_index_moments"]);
	assert.deepEqual([...LANE_TOOLS.vision_index], [
		"source_index_vision",
		"source_index_segments",
		"source_search_vision",
		"source_embed_cards",
	]);
	assert.deepEqual([...LANE_TOOLS.blender], ["object_bake_blender", "object_edit_mesh", "set_generate_room"]);
	assert.ok(LANE_TOOLS.comfy.includes("editor_interview"));
	assert.ok(!LANE_TOOLS.comfy.includes("editor_compare_media"));
	assert.ok(!("svg" in LANE_TOOLS), "OmniSVG and its lane are gone");
	assert.deepEqual([...LANE_TOOLS.server], ["look_plan_ideas"]);
});

test("lanes: Chrome pictures are editing, unnamed work is editing, nothing is laneless", () => {
	assert.equal(laneForTool("editor_generate_image", { provider: "chrome" }), "editor");
	assert.equal(laneForTool("editor_animate_image", { provider: "chrome" }), "editor");
	assert.equal(laneForTool("editor_generate_image", { provider: "comfy" }), "comfy");
	assert.equal(laneForTool("editor_generate_image", {}), "comfy");
	assert.equal(laneForTool("editor_add_text", {}), "editor");
	assert.equal(laneForTool("rss_poll_feed", {}), "editor");
	// Whisper over the open project in the editor page; the transcribe machine never scans it.
	assert.equal(laneForTool("editor_captions_from_audio", {}), "editor");
	assert.equal(laneForTool("look_plan_ideas", {}), "server");
	assert.equal(laneForTool(null), null);
	assert.equal(laneForTool(""), null);
	for (const tool of UNIVERSE) assert.notEqual(laneForTool(tool, {}), null, tool);
});

test("lanes: the render lane is exactly the encodes the one-render rule covers", () => {
	for (const tool of UNIVERSE) {
		assert.equal(laneForTool(tool, {}) === "render", isRenderLaneTool(tool), tool);
	}
	// Every encode is on the editor box's scan, so a box can take it.
	for (const tool of LANE_TOOLS.render) assert.ok(isEditorScanTool(tool), tool);
	assert.equal(laneForTool("template_render_image", {}), "editor");
});

test("lanes: the same lane as the liveness lists wherever those name one", () => {
	for (const tool of UNIVERSE) {
		for (const args of [{}, { provider: "chrome" }]) {
			const theirs = livenessLaneForTool(tool, args);
			if (theirs == null || tool === "editor_captions_from_audio") continue;
			assert.equal(laneForTool(tool, args), theirs, `${tool} ${JSON.stringify(args)}`);
		}
	}
	assert.equal(livenessLaneForTool("editor_captions_from_audio", {}), "transcribe");
});

// ─── Runner kinds per lane ──────────────────────────────────────────────────

test("runner kinds: who may claim a plain job of each lane", () => {
	const cases: Array<[string, Args, RunnerKind[]]> = [
		["source_transcribe", {}, ["salad_transcribe", "box_chrome", "tab"]],
		["media_understand", {}, ["salad_vision", "box_chrome"]],
		// A mode the tab handlers do not answer stays on the replicas.
		["media_understand", { mode: "segment" }, ["salad_vision"]],
		["queue_qc_render", {}, ["salad_vision", "box_chrome"]],
		["source_index_moments", {}, ["salad_vision", "box_chrome"]],
		["source_index_vision", {}, ["salad_vision", "box_chrome"]],
		// Sentence windows and their search are CLIP on a box and in Chrome
		// alike; the liveness check leaves out a box without the CLIP files.
		["source_search_vision", { model: SEGMENT_CLIP_MODEL }, ["salad_vision", "box_chrome"]],
		["source_index_segments", { __reindexModel: SEGMENT_CLIP_MODEL }, ["salad_vision", "box_chrome"]],
		["source_search_vision", {}, ["salad_vision", "box_chrome"]],
		["source_index_segments", {}, ["salad_vision", "box_chrome"]],
		["source_index_speakers", {}, ["salad_vision", "box_chrome"]],
		["editor_compare_media", {}, ["clore_comfy", "own_gpu", "box_chrome"]],
		["editor_compose_image", {}, ["clore_comfy", "own_gpu"]],
		["editor_interview", {}, ["clore_comfy", "own_gpu"]],
		["editor_generate_mesh", {}, ["clore_comfy"]],
		["editor_generate_product_mesh", {}, ["clore_comfy"]],
		["editor_generate_image", {}, ["clore_comfy", "own_gpu", "tab"]],
		["editor_generate_image", { provider: "comfy" }, ["clore_comfy", "own_gpu"]],
		["editor_generate_image", { provider: "chrome" }, ["box_chrome", "tab"]],
		// The Comfy box holds editor_animate_image off the editor scan, so only the tab draws it.
		["editor_animate_image", { provider: "chrome" }, ["tab"]],
		["object_bake_blender", {}, ["clore_comfy", "box_chrome_light"]],
		["set_generate_room", {}, ["clore_comfy", "box_chrome_light"]],
		["director_ask", {}, ["box_chrome"]],
		["generate_social_meta", {}, ["box_chrome", "tab"]],
		["generate_run", {}, ["box_chrome", "box_chrome_light", "tab"]],
		["generate_run", { voiceId: "clone:abc" }, ["box_chrome", "tab"]],
		["editor_add_text", {}, ["box_chrome", "box_chrome_light", "tab"]],
		["editor_captions_from_audio", {}, ["box_chrome", "box_chrome_light", "tab"]],
		["ai_preview_voice", {}, ["box_chrome", "tab"]],
		["ai_load_model", { category: "txt2img" }, ["box_chrome", "tab"]],
		["rss_poll_feed", {}, ["tab"]],
		["look_plan_ideas", {}, []],
	];
	for (const [tool, args, kinds] of cases) {
		assert.deepEqual(runnerKindsFor(tool, args), kinds, `${tool} ${JSON.stringify(args)}`);
	}
	assert.deepEqual(runnerKindsFor(null, {}), []);
	// Always in RUNNER_KINDS order.
	for (const tool of UNIVERSE) {
		for (const args of ARG_VARIANTS) {
			const kinds = runnerKindsFor(tool, args);
			assert.deepEqual(kinds, RUNNER_KINDS.filter((kind) => kinds.includes(kind)));
		}
	}
});

// ─── The §3.2 stamp rows ────────────────────────────────────────────────────

test("stamp __workerOnly: every kind but the tab", () => {
	const plain = runnerKindsFor("source_transcribe", {});
	assert.deepEqual(
		runnerKindsFor("source_transcribe", { __workerOnly: true }),
		plain.filter((kind) => kind !== "tab"),
	);
	assert.deepEqual(runnerKindsFor("editor_add_text", { __workerOnly: true }), ["box_chrome", "box_chrome_light"]);
	assert.deepEqual(runnerKindsFor("rss_poll_feed", { __workerOnly: true }), []);
});

test("stamp __tabOnly: the tab and nothing else", () => {
	assert.deepEqual(runnerKindsFor("source_index_vision", { __browserIndex: true, __tabOnly: true }), ["tab"]);
	assert.deepEqual(
		runnerKindsFor("source_search_vision", { model: SEGMENT_CLIP_MODEL, __browserIndex: true, __tabOnly: true }),
		["tab"],
	);
	assert.deepEqual(runnerKindsFor("media_understand", { __browserIndex: true, __tabOnly: true }), ["tab"]);
	// Who is talking runs in the tab too (browser-speakers), so tab-only is the tab.
	assert.deepEqual(runnerKindsFor("source_index_speakers", { __tabOnly: true }), ["tab"]);
	assert.deepEqual(runnerKindsFor("source_index_speakers", { __browserIndex: true }), ["salad_vision", "box_chrome", "tab"]);
	assert.deepEqual(runnerKindsFor("source_index_speakers", {}), ["salad_vision", "box_chrome"]);
});

test("stamp __browserIndex / __tabFallback: the tab is added and every box waits 45 s", () => {
	assert.deepEqual(runnerKindsFor("source_index_vision", {}), ["salad_vision", "box_chrome"]);
	assert.deepEqual(runnerKindsFor("source_index_vision", { __browserIndex: true }), [
		"salad_vision",
		"box_chrome",
		"tab",
	]);
	assert.deepEqual(runnerKindsFor("queue_qc_render", { __browserIndex: true }), [
		"salad_vision",
		"box_chrome",
		"tab",
	]);
	assert.deepEqual(runnerKindsFor("editor_compare_media", { __browserIndex: true }), [
		"clore_comfy",
		"own_gpu",
		"box_chrome",
		"tab",
	]);
	for (const kind of ["salad_vision", "box_chrome"] as const) {
		assert.equal(graceMsFor(kind, "vision_index", { __browserIndex: true }), TAB_OFFER_GRACE_MS, kind);
	}
	assert.equal(graceMsFor("tab", "vision_index", { __browserIndex: true }), 0);
	// The fallback's retry carries __tabFallback beside __browserIndex and drops the box-only marks.
	const retry = tabVisionFallbackArgs({
		mode: "describe",
		__workerOnly: true,
		__sidecarJob: true,
		__editorVision: "clore-80994",
	});
	assert.equal(retry.__tabFallback, true);
	assert.deepEqual(runnerKindsFor("media_understand", retry), ["salad_vision", "box_chrome", "tab"]);
	assert.equal(graceMsFor("salad_vision", "vision_llm", retry), TAB_OFFER_GRACE_MS);
	// The marker alone offers nothing: isRunnableHere reads __browserIndex.
	assert.deepEqual(runnerKindsFor("source_index_vision", { __tabFallback: true }), runnerKindsFor("source_index_vision", {}));
});

test("stamp __sidecarJob / __comfyJob: same lane, no page claims it", () => {
	for (const tool of UNIVERSE) {
		for (const stamp of [{ __sidecarJob: true }, { __comfyJob: true }]) {
			assert.equal(laneForTool(tool, stamp), laneForTool(tool, {}), tool);
			assert.ok(!runnerKindsFor(tool, stamp).includes("tab"), `${tool} ${JSON.stringify(stamp)}`);
		}
	}
	// The editor box's page still takes a vision sidecar stamped for it (__editorVision).
	assert.deepEqual(runnerKindsFor("media_understand", { __sidecarJob: true }), ["salad_vision", "box_chrome"]);
	// Once a machine's loop was handed it, no Chrome page claims it again.
	assert.deepEqual(runnerKindsFor("media_understand", { __comfyJob: true }), ["salad_vision"]);
	assert.deepEqual(runnerKindsFor("editor_generate_image", { __comfyJob: true }), ["clore_comfy", "own_gpu"]);
	// A stamped language job is the 9B box controller's: the tab, whose page
	// answers language, drops out.
	assert.deepEqual(runnerKindsFor("generate_social_meta", { __comfyJob: true }), ["box_chrome"]);
	assert.deepEqual(runnerKindsFor("director_ask", { __comfyJob: true }), ["box_chrome"]);
	// Editing is all page work.
	assert.deepEqual(runnerKindsFor("editor_add_text", { __comfyJob: true }), []);
	assert.deepEqual(runnerKindsFor("editor_add_text", { __sidecarJob: true }), []);
});

test("v1 alignment: the six decisions the SQL twin now shares", () => {
	// 1. __sidecarJob / __comfyJob on transcription, render and editor work:
	// every page refuses it (mcp-relay-client.ts:969, :984), so the boxes and
	// the tab drop; a transcript keeps its machine.
	for (const stamp of [{ __sidecarJob: true }, { __comfyJob: true }]) {
		for (const tool of ["editor_add_text", "template_render_video", "generate_run", "editor_not_yet_written"]) {
			assert.deepEqual(runnerKindsFor(tool, stamp), [], `${tool} ${JSON.stringify(stamp)}`);
		}
		for (const tool of SALAD_TRANSCRIBE_TOOLS) {
			assert.deepEqual(runnerKindsFor(tool, stamp), ["salad_transcribe"], `${tool} ${JSON.stringify(stamp)}`);
		}
	}
	// 2. __comfyJob on language: the 9B box's controller runs it (scheduler pushComfy, controller.mjs).
	for (const tool of ["generate_social_meta", "clip_generate_ideas", "director_ask"]) {
		assert.ok(runnerKindsFor(tool, { __comfyJob: true }).includes("box_chrome"), tool);
		assert.ok(!runnerKindsFor(tool, { __comfyJob: true }).includes("tab"), tool);
	}
	// 3. The captions: not full-editor-only, and every editor tier bakes Whisper.
	assert.ok(runnerKindsFor("editor_captions_from_audio", {}).includes("box_chrome_light"));
	assert.ok(!runnerKindsFor("editor_captions_from_audio", { voiceId: "clone:x" }).includes("box_chrome_light"));
	// 4. A Chrome animation is off every box scan: the tab alone. A Chrome still is the full editor's too.
	assert.equal(isEditorScanTool("editor_animate_image"), false);
	assert.deepEqual(runnerKindsFor("editor_animate_image", { provider: "chrome" }), ["tab"]);
	assert.deepEqual(runnerKindsFor("editor_generate_image", { provider: "chrome" }), ["box_chrome", "tab"]);
	// 5. A box pin takes the tab off every lane.
	for (const tool of UNIVERSE) {
		for (const args of ARG_VARIANTS) {
			assert.ok(!runnerKindsFor(tool, { ...args, __instanceId: "box-1" }).includes("tab"), `${tool} ${JSON.stringify(args)}`);
		}
	}
	assert.deepEqual(runnerKindsFor("editor_generate_image", { __instanceId: "box-1" }), ["clore_comfy", "own_gpu"]);
	assert.deepEqual(runnerKindsFor("source_transcribe", { __instanceId: "box-1" }), ["salad_transcribe", "box_chrome"]);
	// 6. No Comfy-box vision fallback kind: RUNNER_KINDS has none, and no vision job lists clore_comfy.
	assert.ok(!(RUNNER_KINDS as readonly string[]).includes("clore_vision_fallback"));
	for (const tool of VISION_PENDING_TOOLS) {
		for (const args of ARG_VARIANTS) assert.ok(!runnerKindsFor(tool, args).includes("clore_comfy"), `${tool} ${JSON.stringify(args)}`);
	}
	assert.deepEqual(runnerKindsFor("media_understand", {}), ["salad_vision", "box_chrome"]);
});

test("a stamped language row keeps the 9B box alone", () => {
	// v1 hands a language job to a machine's loop only on a full editor
	// (scheduler.ts textOnThisLlm, then pushComfy); a page refuses either
	// stamp (mcp-relay-client.ts:969, :984).
	assert.equal(pageClaims("box_chrome", "language"), false, "the 9B box's controller answers language");
	assert.equal(pageClaims("tab", "language"), true);
	const stamped: Args[] = [
		{ __comfyJob: true },
		{ __sidecarJob: true },
		{ __comfyJob: true, __workerOnly: true },
		{ __sidecarJob: true, __workerOnly: true },
		{ __comfyJob: true, __instanceId: "clore-80994" },
	];
	assert.deepEqual(LANE_TOOLS.language, [
		"clip_generate_ideas",
		"generate_social_meta",
		"director_ask",
		"translate",
	]);
	for (const tool of LANE_TOOLS.language) {
		for (const stamp of stamped) {
			// translate is the tab's alone, so a stamp leaves nobody.
			assert.deepEqual(runnerKindsFor(tool, stamp), tool === "translate" ? [] : ["box_chrome"], `${tool} ${JSON.stringify(stamp)}`);
		}
		// No own GPU machine answers language.
		for (const args of [{}, { __workerOnly: true }, { __instanceId: "box-1" }]) {
			assert.ok(!runnerKindsFor(tool, args).includes("own_gpu"), `${tool} ${JSON.stringify(args)}`);
		}
	}
	// A stamped row lists no kind whose page alone claims its lane, save the
	// editor box's page on a vision sidecar stamped for it.
	for (const tool of UNIVERSE) {
		for (const stamp of [{ __comfyJob: true }, { __sidecarJob: true }] as Args[]) {
			const lane = laneForTool(tool, stamp);
			if (!lane) continue;
			for (const kind of runnerKindsFor(tool, stamp)) {
				const editorVision =
					stamp.__sidecarJob === true && kind === "box_chrome" && ["vision_llm", "vision_index", "speakers", "compare"].includes(lane);
				assert.ok(!pageClaims(kind, lane) || editorVision, `${tool} ${JSON.stringify(stamp)} ${kind}`);
			}
		}
	}
});

test("a HighLevel workflow's captions, clip ideas and translations are its machine's loop's, light or full, and never a page's", () => {
	const machine = { __workflowMachine: { instance: "wf-hf-c-house", exp: 1, sig: "x" }, __workerOnly: true };
	for (const tool of ["generate_social_meta", "clip_generate_ideas", "translate"]) {
		// As it is queued, as the machine's loop has it, and as a second try keeps it.
		for (const more of [{}, { __comfyJob: true }, { __sidecarJob: true }] as Args[]) {
			assert.deepEqual([...runnerKindsFor(tool, { ...machine, ...more })].sort(), ["box_chrome", "box_chrome_light"], `${tool} ${JSON.stringify(more)}`);
		}
	}
	for (const kind of ["box_chrome", "box_chrome_light"] as const) assert.equal(pageClaims(kind, "language"), false, kind);
	// Any other translation is a tab's, and any other writing no light editor's.
	assert.deepEqual([runnerKindsFor("translate", {}), runnerKindsFor("translate", { __workerOnly: true })], [["tab"], []]);
	assert.ok(!runnerKindsFor("generate_social_meta", {}).includes("box_chrome_light"));
	// The assistant of a chat is no step of a workflow.
	assert.ok(!runnerKindsFor("director_ask", machine).includes("box_chrome_light"));
});

test("stamp __editorVision: no pin and no kind change; a replica may still take the job", () => {
	const stamped = { mode: "describe", __editorVision: "clore-80994", __editorVisionAt: NOW };
	assert.deepEqual(runnerKindsFor("media_understand", stamped), runnerKindsFor("media_understand", { mode: "describe" }));
	const columns = laneColumnsFor("media_understand", stamped, { createdAt: NOW });
	assert.equal(columns.pinInstanceId, null);
	assert.equal(columns.pinKind, null);
	assert.equal(columns.pinUntilMs, null);
});

test("stamp __instanceId: a pin, soft only for a box sidecar, and never a tab", () => {
	const created = NOW - 2 * MIN;
	const env: SoftPinEnv = {};
	assert.deepEqual(pinFor("media_understand", { __instanceId: " salad-vision-1 " }, created, env), {
		instanceId: "salad-vision-1",
		kind: "soft",
		untilMs: created + 5 * MIN,
	});
	assert.deepEqual(pinFor("media_understand", { __instanceId: "salad-vision-1", __pinHard: true }, created, env), {
		instanceId: "salad-vision-1",
		kind: "hard",
		untilMs: null,
	});
	// A requeue restarts the window.
	assert.equal(
		pinFor("source_index_vision", { __instanceId: "a", __requeuedAt: NOW - MIN }, created, env)?.untilMs,
		NOW - MIN + 5 * MIN,
	);
	// Comfy, language and transcription pins hold (T3's sidecar-only rule).
	for (const tool of ["editor_compose_image", "director_ask", "source_transcribe", "editor_add_text"]) {
		assert.equal(pinFor(tool, { __instanceId: "a" }, created, env)?.kind, "hard", tool);
	}
	// Hard by intent: a realm, a street interview's children, a model warm-up.
	for (const extra of [{ __sessionId: "s" }, { __deviceId: "d" }, { __parentJobId: "p" }, { __plate: 1 }, { __aiLoadRouted: true }]) {
		assert.equal(pinFor("media_understand", { __instanceId: "a", ...extra }, created, env)?.kind, "hard");
	}
	assert.equal(pinFor("media_understand", { __instanceId: "a" }, created, { JOB_SOFT_PIN_MS: "0" })?.kind, "hard");
	// The scheduler and isRunnableHere read __instanceId only.
	assert.equal(pinFor("media_understand", { instanceId: "a" }, created, env), null);
	assert.equal(pinFor("media_understand", {}, created, env), null);
	// Tabs refuse a box pin; the box kinds stay (the pin filters the instance, not the kind).
	assert.deepEqual(runnerKindsFor("source_index_vision", { __browserIndex: true, __instanceId: "a" }), [
		"salad_vision",
		"box_chrome",
	]);
	assert.ok(!runnerKindsFor("editor_add_text", { __instanceId: "a" }).includes("tab"));
	const columns = laneColumnsFor("media_understand", { __instanceId: "salad-vision-1" }, { createdAt: created, env });
	assert.equal(columns.pinInstanceId, "salad-vision-1");
	assert.equal(columns.pinKind, "soft");
	assert.equal(columns.pinUntilMs, created + 5 * MIN);
});

test("stamp __deviceId / __sessionId: no kind changes; the realm is a claim-time rule", () => {
	// As the lanes migration's runner_kinds column has it: machines skip an
	// interactive realm-pinned job when they claim (the claim RPC's p_page
	// check, app/api/worker/pending/route.ts isPinnedToRealm), and a background
	// one keeps today's path, so the column cannot drop the machine kinds.
	for (const pin of [{ __sessionId: "session-1" }, { __deviceId: "device-1" }]) {
		for (const tool of UNIVERSE) {
			assert.deepEqual(runnerKindsFor(tool, pin), runnerKindsFor(tool, {}), `${tool} ${JSON.stringify(pin)}`);
		}
		assert.deepEqual(runnerKindsFor("source_transcribe", pin), ["salad_transcribe", "box_chrome", "tab"]);
		assert.deepEqual(runnerKindsFor("generate_social_meta", pin), ["box_chrome", "tab"]);
		assert.deepEqual(runnerKindsFor("editor_compose_image", pin), ["clore_comfy", "own_gpu"]);
		assert.deepEqual(runnerKindsFor("some_new_tool", pin), ["tab"]);
	}
});

test("unknown tools: the editor lane, the tab alone (lane rules v2, decision 1)", () => {
	for (const tool of ["some_new_tool", "worker_test", "link_stats", "rss_poll_feed", "provider_browse"]) {
		assert.equal(laneForTool(tool, {}), "editor", tool);
		assert.deepEqual(runnerKindsFor(tool, {}), ["tab"], tool);
		assert.deepEqual(runnerKindsFor(tool, { __background: true }), ["tab"], tool);
		assert.deepEqual(runnerKindsFor(tool, { __tabOnly: true }), ["tab"], tool);
		for (const stamp of [{ __workerOnly: true }, { __comfyJob: true }, { __sidecarJob: true }, { __instanceId: "box-1" }]) {
			assert.deepEqual(runnerKindsFor(tool, stamp), [], `${tool} ${JSON.stringify(stamp)}`);
		}
		assert.ok(!isEditorScanTool(tool), `${tool}: no box scan lists it`);
	}
	// Translate is named: language work, for the tab alone, as the SQL arm has it.
	assert.equal(laneForTool("translate", {}), "language");
	assert.deepEqual(runnerKindsFor("translate", {}), ["tab"]);
	assert.deepEqual(runnerKindsFor("translate", { __instanceId: "box-1" }), []);
	// An unnamed editor_* tool is still the editor scan's.
	assert.deepEqual(runnerKindsFor("editor_not_yet_written", {}), ["box_chrome", "box_chrome_light", "tab"]);
	// No tool, no lane; the server tools stay server.
	assert.equal(laneForTool("", {}), null);
	assert.deepEqual(runnerKindsFor("", {}), []);
	assert.equal(laneForTool("look_plan_ideas", {}), "server");
	assert.deepEqual(runnerKindsFor("look_plan_ideas", {}), []);
});

test("stamp __background / __platform / __trial / __priority: the priority column", () => {
	assert.equal(laneColumnsFor("source_index_vision", { __background: true }).priority, BACKGROUND_PRIORITY);
	// The crons' -1 runs after other background work.
	assert.equal(laneColumnsFor("source_index_vision", { __platform: true, __priority: -1 }).priority, BACKGROUND_PRIORITY - 1);
	assert.equal(laneColumnsFor("media_understand", { __trial: true }).priority, TRIAL_PRIORITY);
	assert.equal(laneColumnsFor("editor_add_text", {}).priority, DEFAULT_PRIORITY);
	assert.equal(laneColumnsFor("editor_add_text", { __priority: TEAM_PRIORITY }).priority, TEAM_PRIORITY);
	assert.equal(laneColumnsFor("editor_add_text", { __priority: 50 }).priority, 50);
});

test("stamps __parentJobId / __batchId / __visionWait / __requeuedAt: their columns", () => {
	const parent = "8f14e45f-ceea-467f-a0e6-0a1b2c3d4e5f";
	const vision = "c9f0f895-fb98-4b91-99f5-1a2b3c4d5e6f";
	const columns = laneColumnsFor("clip_generate_ideas", {
		__parentJobId: parent,
		__batchId: "vision:1234",
		__visionWait: vision,
		__requeuedAt: NOW,
	});
	assert.equal(columns.parentJobId, parent);
	assert.equal(columns.batchId, "vision:1234");
	assert.equal(columns.waitOnJobId, vision);
	assert.equal(columns.requeuedAtMs, NOW);
	// Not a job id: no reference, rather than a failed uuid cast.
	const odd = laneColumnsFor("clip_generate_ideas", { __parentJobId: "line-2", __visionWait: "vision-1", __batchId: "" });
	assert.equal(odd.parentJobId, null);
	assert.equal(odd.waitOnJobId, null);
	assert.equal(odd.batchId, null);
	assert.equal(odd.requeuedAtMs, null);
});

test("stamps __adoptFrom / resume / __retried / __retryJobId: no column", () => {
	const base = { mode: "describe", __instanceId: "salad-vision-1" };
	const plain = laneColumnsFor("media_understand", base, { createdAt: NOW });
	const extra = laneColumnsFor(
		"media_understand",
		{ ...base, __adoptFrom: "salad-vision-2", resume: { stills: 24 }, __retried: true, __retryJobId: "x" },
		{ createdAt: NOW },
	);
	assert.deepEqual(extra, plain);
});

// ─── Machines ───────────────────────────────────────────────────────────────

type Fixture = LaneMachine & { gpuMode?: GpuMode; llmOnly?: boolean };

function box(over: Partial<Fixture> & { instanceId: string }): Fixture {
	return {
		provider: "salad",
		status: "ready",
		enabled: true,
		lastSeenAt: NOW - 30 * SEC,
		imageTag: null,
		features: {},
		...over,
	};
}

const visionReplica = (over: Partial<Fixture> = {}) =>
	box({
		instanceId: "salad-vision-1",
		imageFamily: "vision",
		imageTag: "vision-sha-4744332",
		features: { vision_index: "pass", llm_qwen38_vision: "pass", speakers: "pass" },
		...over,
	});

const fullEditor = (over: Partial<Fixture> = {}) =>
	box({
		instanceId: "clore-80994",
		provider: "clore",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-917984f",
		llmTier: "qwen9b",
		gpuMode: "chrome",
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass", stt_whisper: "pass" },
		...over,
	});

const lightEditor = (over: Partial<Fixture> = {}) =>
	box({
		instanceId: "clore-53032",
		provider: "clore",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-917984f",
		llmTier: "gemma270m",
		features: { llm_gemma270m: "pass" },
		...over,
	});

const comfyBox = (over: Partial<Fixture> = {}) =>
	box({
		instanceId: "clore-106231",
		provider: "clore",
		imageFamily: "ai-image-video",
		imageTag: "ai-image-video-sha-4afcdc0",
		features: { comfy_install: "pass" },
		...over,
	});

const transcribeReplica = (over: Partial<Fixture> = {}) =>
	box({ instanceId: "salad-transcribe-1", imageFamily: "transcribe", imageTag: "transcribe-sha-34cd6019", ...over });

const ownGpu = (over: Partial<Fixture> = {}) =>
	box({
		instanceId: "gpu-aws-user-1-i-1",
		provider: "own_gpu",
		imageTag: "own-gpu",
		dedicatedUserId: "user-1",
		...over,
	});

/** The image tags test/pending-scan.test.ts reads, plus the family-column rows the fleet has now. */
const MACHINE_FIXTURES: Array<[string, Fixture, RunnerKind | null]> = [
	["clore-sha-82e673d on Clore", box({ instanceId: "c1", provider: "clore", imageTag: "clore-sha-82e673d" }), "clore_comfy"],
	["clore-sha-82e673d on Salad", box({ instanceId: "s1", imageTag: "clore-sha-82e673d" }), null],
	["browser-editor", box({ instanceId: "c2", provider: "clore", imageTag: "browser-editor" }), "box_chrome"],
	["browser-editor-vision", box({ instanceId: "s2", imageTag: "browser-editor-vision" }), "salad_vision"],
	["browser-editor-light", box({ instanceId: "c3", provider: "clore", imageTag: "browser-editor-light" }), "box_chrome_light"],
	["transcribe", box({ instanceId: "s3", imageTag: "transcribe" }), "salad_transcribe"],
	["own-gpu", ownGpu(), "own_gpu"],
	["no tag", box({ instanceId: "m1", provider: "manual", imageTag: null }), null],
	["empty tag", box({ instanceId: "m2", provider: "manual", imageTag: "" }), null],
	["salad-env placeholder", box({ instanceId: "salad-env", imageTag: "transcribe" }), null],
	["vision family", visionReplica(), "salad_vision"],
	["9B editor family", fullEditor(), "box_chrome"],
	["Gemma editor family", lightEditor(), "box_chrome_light"],
	["Comfy family on Clore", comfyBox(), "clore_comfy"],
	["transcribe family", transcribeReplica(), "salad_transcribe"],
];

test("runnerKindForMachine: each family and tag fixture, as the liveness model reads it", () => {
	for (const [name, machine, kind] of MACHINE_FIXTURES) {
		assert.equal(runnerKindForMachine(machine), kind, name);
		assert.equal(livenessRunnerKindForMachine(machine), kind, `${name} (lane-liveness)`);
	}
});

test("lanesForRunner: a kind's lanes, and the tab's", () => {
	assert.deepEqual(lanesForRunner("tab"), [
		"transcribe",
		"vision_llm",
		"vision_index",
		"speakers",
		"compare",
		"comfy",
		"language",
		"render",
		"editor",
	]);
	assert.deepEqual(lanesForRunner("salad_transcribe"), ["transcribe"]);
	assert.deepEqual(lanesForRunner("salad_vision"), ["vision_llm", "vision_index", "speakers"]);
	assert.deepEqual(lanesForRunner("clore_comfy"), ["compare", "comfy", "blender"]);
	assert.deepEqual(lanesForRunner("box_chrome_light"), ["blender", "render", "editor"]);
	for (const kind of RUNNER_KINDS) {
		const lanes = lanesForRunner(kind);
		assert.deepEqual(lanes, LANES.filter((lane) => lanes.includes(lane)), kind);
		assert.ok(!lanes.includes("server"), kind);
	}
});

test("lanesForRunner: what the machine reports rules lanes in and out", () => {
	assert.deepEqual(lanesForRunner("salad_vision", visionReplica()), ["vision_llm", "vision_index", "speakers"]);
	assert.deepEqual(lanesForRunner("salad_vision", visionReplica({ features: { vision_index: "pass" } })), ["vision_index"]);
	assert.deepEqual(lanesForRunner("salad_vision", visionReplica({ enabled: false })), [], "cordoned");
	assert.deepEqual(lanesForRunner("salad_vision", visionReplica({ status: "draining" })), []);
	assert.deepEqual(lanesForRunner("salad_vision", visionReplica({ status: "warming" })), []);
	assert.deepEqual(lanesForRunner("salad_vision", visionReplica({ status: "degraded" })), [
		"vision_llm",
		"vision_index",
		"speakers",
	]);
	assert.deepEqual(lanesForRunner("salad_vision", fullEditor()), [], "another kind of machine");
	assert.deepEqual(lanesForRunner("salad_transcribe", box({ instanceId: "salad-env", imageTag: "transcribe" })), []);

	const all: Lane[] = ["transcribe", "vision_llm", "vision_index", "speakers", "compare", "language", "render", "editor"];
	assert.deepEqual(lanesForRunner("box_chrome", fullEditor()), all);
	assert.deepEqual(lanesForRunner("box_chrome", fullEditor({ gpuMode: "comfy" })), ["transcribe", "language", "render", "editor"]);
	assert.deepEqual(
		lanesForRunner("box_chrome", fullEditor({ features: { llm_qwen9b: "pass", webgpu_adapter: "pass" } })),
		["vision_llm", "vision_index", "speakers", "compare", "language", "render", "editor"],
	);
	assert.deepEqual(
		lanesForRunner("box_chrome", fullEditor({ llmTier: "qwen4b", features: { llm_qwen4b: "pass", webgpu_adapter: "pass" } })),
		["vision_llm", "vision_index", "speakers", "compare", "render", "editor"],
		"the 4B editor answers no language job",
	);
	assert.deepEqual(lanesForRunner("box_chrome", fullEditor({ llmOnly: true })), ["language"]);
	// The vision lanes follow editorChromeSees exactly.
	for (const variant of [
		fullEditor(),
		fullEditor({ gpuMode: "llm" }),
		fullEditor({ gpuMode: "comfy" }),
		fullEditor({ gpuMode: "idle" }),
		fullEditor({ features: { llm_qwen9b: "pass", webgpu_adapter: "fail" } }),
		fullEditor({ features: { webgpu_adapter: "pass" } }),
	]) {
		const sees = lanesForRunner("box_chrome", variant).includes("vision_llm");
		assert.equal(sees, editorChromeSees({ ...variant, gpuMode: variant.gpuMode ?? "idle" }), JSON.stringify(variant));
	}

	assert.deepEqual(lanesForRunner("box_chrome_light", lightEditor()), ["render", "editor"]);
	assert.deepEqual(lanesForRunner("box_chrome_light", lightEditor({ features: {} })), [], "no model loaded yet");
	assert.deepEqual(lanesForRunner("clore_comfy", comfyBox()), ["compare", "comfy", "blender"]);

	assert.deepEqual(lanesForRunner("own_gpu", ownGpu()), ["compare", "comfy"]);
});

/** Machines that report everything they can, for the scan checks. */
const RICH_FLEET: Fixture[] = [
	visionReplica(),
	fullEditor(),
	lightEditor(),
	comfyBox(),
	transcribeReplica(),
	ownGpu(),
];

test("consistency: a runner kind a job lists has that job's lane, and every lane is reachable", () => {
	const reached = new Set<string>();
	for (const tool of UNIVERSE) {
		for (const args of ARG_VARIANTS) {
			const lane = laneForTool(tool, args);
			assert.ok(lane);
			for (const kind of runnerKindsFor(tool, args)) {
				assert.ok(lanesForRunner(kind).includes(lane), `${kind} is offered ${tool} (${lane}) ${JSON.stringify(args)}`);
				reached.add(`${kind}:${lane}`);
			}
		}
	}
	for (const kind of RUNNER_KINDS) {
		for (const lane of lanesForRunner(kind)) assert.ok(reached.has(`${kind}:${lane}`), `${kind} never sees ${lane}`);
	}
});

test("consistency: a machine kind claims only what that machine's pending scans return", () => {
	for (const machine of RICH_FLEET) {
		const kind = runnerKindForMachine(machine);
		assert.ok(kind, machine.instanceId);
		const lanes = lanesForRunner(kind, machine);
		assert.ok(lanes.length > 0, machine.instanceId);
		for (const tool of UNIVERSE) {
			for (const args of ARG_VARIANTS) {
				const lane = laneForTool(tool, args);
				if (!lane || !lanes.includes(lane) || !runnerKindsFor(tool, args).includes(kind)) continue;
				assert.ok(scansSeeTool(machine, tool), `${machine.instanceId} (${kind}) claims ${tool} its scans never return`);
			}
		}
	}
});

test("consistency: the editor boxes keep everything their scans offer", () => {
	for (const tool of UNIVERSE) {
		// A picture with no provider is Comfy work the editor scan happens to return.
		if (tool === "editor_generate_image") continue;
		if (scansSeeTool(fullEditor(), tool)) {
			assert.ok(runnerKindsFor(tool, {}).includes("box_chrome"), `box_chrome loses ${tool}`);
		}
		// Clip ideas and social copy: the light tier's scan returns them only so the scheduler can hand it
		// the ones a HighLevel workflow's key answers through a one-job pass (scheduler.ts
		// keyedPageLanguageJob). The lane model leaves them out: no other language job runs there.
		const keyedOnly = ["clip_generate_ideas", "generate_social_meta"];
		if (scansSeeTool(lightEditor(), tool) && ![...keyedOnly, "editor_generate_portrait", "ai_create_cloned_voice", "ai_preview_voice"].includes(tool)) {
			assert.ok(runnerKindsFor(tool, {}).includes("box_chrome_light"), `box_chrome_light loses ${tool}`);
		}
	}
	assert.ok(runnerKindsFor("editor_generate_image", { provider: "chrome" }).includes("box_chrome"));
});

// ─── Grace and leases ───────────────────────────────────────────────────────

test("grace: the constants are the pending route's and the scheduler's", () => {
	const now = Date.now();
	// The rule the pending route gives jobs out by.
	const over = (args: Args, ms: number) => tabsTurnIsOver({ tool: "narrate", args, created_at: new Date(now - ms).toISOString() }, now);
	assert.deepEqual([over({}, BOX_GRACE_MS), over({}, BOX_GRACE_MS + 1)], [false, true]);
	assert.deepEqual([over({ __browserIndex: true }, TAB_OFFER_GRACE_MS), over({ __browserIndex: true }, TAB_OFFER_GRACE_MS + 1)], [false, true]);
	assert.equal(BOX_CHROME_TRANSCRIBE_GRACE_MS, EDITOR_TRANSCRIBE_GRACE_MS);
	assert.equal(BOX_GRACE_MS, 15 * SEC);
	assert.equal(TAB_OFFER_GRACE_MS, 45 * SEC);
	assert.equal(EDITOR_VISION_GRACE_MS, 45 * SEC);
});

test("grace: 45 s for an editor's Chrome on transcription and vision, 45 s for a tab offer, 15 s otherwise", () => {
	const cases: Array<[RunnerKind, Lane, Args | undefined, number]> = [
		["tab", "editor", {}, 0],
		["tab", "transcribe", {}, 0],
		["box_chrome", "transcribe", {}, 45 * SEC],
		["box_chrome", "transcribe", { __workerOnly: true }, 45 * SEC],
		["box_chrome", "transcribe", undefined, 45 * SEC],
		["salad_transcribe", "transcribe", {}, 15 * SEC],
		["salad_transcribe", "transcribe", { __workerOnly: true }, 0],
		["box_chrome", "vision_llm", { __sidecarJob: true }, EDITOR_VISION_GRACE_MS],
		["box_chrome", "compare", {}, EDITOR_VISION_GRACE_MS],
		["salad_vision", "vision_llm", { __sidecarJob: true }, 0],
		["salad_vision", "vision_index", {}, 0],
		["salad_vision", "vision_index", { __browserIndex: true }, 45 * SEC],
		["clore_comfy", "comfy", { __comfyJob: true }, 0],
		["clore_comfy", "comfy", {}, 15 * SEC],
		["clore_comfy", "blender", undefined, 0],
		["box_chrome", "editor", {}, 15 * SEC],
		["box_chrome_light", "render", {}, 15 * SEC],
		["box_chrome", "language", { __comfyJob: true }, 0],
	];
	for (const [kind, lane, args, ms] of cases) {
		assert.equal(graceMsFor(kind, lane, args), ms, `${kind} ${lane} ${JSON.stringify(args)}`);
	}
});

test("leases: three minutes for a transcript, two for everything else", () => {
	assert.equal(TRANSCRIBE_LEASE_MS, 3 * MIN);
	assert.equal(LANE_LEASE_MS, 2 * MIN);
	for (const lane of LANES) assert.equal(laneLeaseMs(lane), lane === "transcribe" ? 3 * MIN : 2 * MIN, lane);
});

// ─── Priority (§8.2) ────────────────────────────────────────────────────────

test("priority: Team 80, a plan with AI generation (Action Editor) 50, other paid 30, trial 30, background 20", () => {
	assert.equal(priorityFor({}, TEAM_GRANTS), TEAM_PRIORITY);
	assert.equal(priorityFor({}, CREATOR_AI_GRANTS), AI_GENERATION_PRIORITY);
	// Action Editor includes AI generation since the $20 plan, and so do the plans sold before it.
	assert.equal(priorityFor({}, STARTER_GRANTS), AI_GENERATION_PRIORITY);
	assert.equal(priorityFor({}, CREATOR_SOCIAL_GRANTS), AI_GENERATION_PRIORITY);
	// A lifetime license is cloud processing without it.
	assert.equal(priorityFor({}, LIFETIME_ACTION_EDITOR_GRANTS), PAID_PRIORITY);
	assert.equal(priorityFor({ __trial: true }, FREE_GRANTS), TRIAL_PRIORITY);
	assert.equal(priorityFor({}, FREE_GRANTS), DEFAULT_PRIORITY);
	assert.equal(priorityFor({}), DEFAULT_PRIORITY);
	// Background work is 20 whatever the plan.
	for (const plan of [TEAM_GRANTS, CREATOR_AI_GRANTS, STARTER_GRANTS, FREE_GRANTS, undefined]) {
		assert.equal(priorityFor({ __background: true }, plan), BACKGROUND_PRIORITY);
		assert.equal(priorityFor({ __platform: true, __workerOnly: true }, plan), BACKGROUND_PRIORITY);
	}
	assert.deepEqual([TEAM_PRIORITY, AI_GENERATION_PRIORITY, PAID_PRIORITY, TRIAL_PRIORITY, BACKGROUND_PRIORITY], [80, 50, 30, 30, 20]);
});

test("priority: several products take the highest; legacy ids count as their grants", () => {
	assert.equal(priorityFor({}, mergeGrants([STARTER_GRANTS, CREATOR_AI_GRANTS])), AI_GENERATION_PRIORITY);
	assert.equal(priorityFor({}, mergeGrants([CREATOR_AI_GRANTS, TEAM_GRANTS])), TEAM_PRIORITY);
	assert.equal(priorityFor({}, [STARTER_PRODUCT_ID, CREATOR_AI_PRODUCT_ID]), AI_GENERATION_PRIORITY);
	assert.equal(priorityFor({}, [CREATOR_SOCIAL_PRODUCT_ID, TEAM_PRODUCT_ID]), TEAM_PRIORITY);
	// The retired Monetize With Ads product grants nothing.
	assert.equal(priorityFor({}, ["prod_EUDcsEq4LvfC4", STARTER_PRODUCT_ID]), AI_GENERATION_PRIORITY);
	// The $1,000 Team Lifetime grants Action Editor per seat, not Team.
	assert.equal(priorityFor({}, ["prod_jEDYZSFVJBTEF"]), AI_GENERATION_PRIORITY);
	assert.equal(priorityFor({}, ["prod_fSBL3XgI2Ha3w"]), AI_GENERATION_PRIORITY);
	assert.equal(priorityFor({}, ["prod_Ch8DPRlvH6ZXu"]), AI_GENERATION_PRIORITY);
	assert.equal(priorityFor({}, ["prod_EUDcsEq4LvfC4"]), DEFAULT_PRIORITY);
	assert.equal(priorityFor({}, ["prod_unknown"]), DEFAULT_PRIORITY);
	assert.equal(priorityFor({}, []), DEFAULT_PRIORITY);
	assert.equal(priorityFor({ __background: true }, [TEAM_PRODUCT_ID]), BACKGROUND_PRIORITY);
});

test("priority: the __priority stamp reads back as the class it was stamped with", () => {
	const plans = [TEAM_GRANTS, CREATOR_AI_GRANTS, STARTER_GRANTS, FREE_GRANTS, [TEAM_PRODUCT_ID], null];
	const argSets: Args[] = [{}, { __trial: true }, { __background: true }, { __platform: true }, { __priority: -1, __background: true }];
	for (const plan of plans) {
		for (const args of argSets) {
			const stamped = { ...args, __priority: priorityArgFor(args, plan) };
			assert.equal(priorityFromArgs(stamped), priorityFor(args, plan), `${JSON.stringify(args)} ${JSON.stringify(plan)}`);
			assert.ok(Number.isInteger(stamped.__priority));
		}
	}
	// A small stamp bumps the base (background can only go down), a big one is the class, capped at 80.
	assert.equal(priorityFromArgs({ __background: true, __priority: -1 }), BACKGROUND_PRIORITY - 1);
	assert.equal(priorityFromArgs({ __background: true, __priority: 0 }), BACKGROUND_PRIORITY);
	assert.equal(priorityFromArgs({ __priority: 0 }), DEFAULT_PRIORITY);
	assert.equal(priorityFromArgs({ __priority: 1000 }), TEAM_PRIORITY);
	assert.equal(priorityFromArgs({ __priority: 49.6 }), 50);
	assert.equal(priorityFromArgs({ __priority: "80" }), DEFAULT_PRIORITY);
	assert.equal(priorityFromArgs(null), DEFAULT_PRIORITY);
	// A legacy bump survives a plan: the stamp to write keeps a background row at 19.
	assert.equal(priorityFor({ __background: true, __priority: -1 }, TEAM_GRANTS), BACKGROUND_PRIORITY - 1);
	assert.equal(priorityArgFor({ __background: true, __priority: -1 }, TEAM_GRANTS), -1);
	assert.equal(priorityArgFor({}, TEAM_GRANTS), TEAM_PRIORITY);
});

test("priority: the unified table for small and large stamps (lane rules v2, decision 2)", () => {
	// [stamp, plain, background or platform]
	const table: Array<[unknown, number, number]> = [
		[-1, 29, 19],
		[0, 30, 20],
		[19, 49, 20],
		[20, 20, 20],
		[50, 50, 20],
		[80, 80, 20],
		[100, 80, 20],
		["x", 30, 20],
		[null, 30, 20],
		[true, 30, 20],
		[Number.NaN, 30, 20],
		[Number.POSITIVE_INFINITY, 30, 20],
		// Half away from zero, as Postgres rounds a numeric.
		[-1.5, 28, 18],
		[-0.4, 30, 20],
		[2.5, 33, 20],
		[19.5, 20, 20],
		[-100, 0, 0],
		[1e6, 80, 20],
	];
	for (const [stamp, plain, background] of table) {
		assert.equal(priorityFromArgs({ __priority: stamp }), plain, `plain ${String(stamp)}`);
		assert.equal(priorityFromArgs({ __background: true, __priority: stamp }), background, `background ${String(stamp)}`);
		assert.equal(priorityFromArgs({ __platform: true, __priority: stamp }), background, `platform ${String(stamp)}`);
		assert.equal(laneColumnsFor("editor_add_text", { __priority: stamp }).priority, plain);
	}
	// Background never rises above 20, whatever is stamped; nothing leaves 0-80.
	for (let stamp = -200; stamp <= 200; stamp += 0.5) {
		const p = priorityFromArgs({ __background: true, __priority: stamp });
		assert.ok(p <= BACKGROUND_PRIORITY && p >= 0, `background ${stamp}: ${p}`);
		const q = priorityFromArgs({ __priority: stamp });
		assert.ok(q <= TEAM_PRIORITY && q >= 0, `plain ${stamp}: ${q}`);
	}
	// The plan classes read back as themselves.
	for (const cls of [TEAM_PRIORITY, AI_GENERATION_PRIORITY, PAID_PRIORITY, TRIAL_PRIORITY]) {
		assert.equal(priorityFromArgs({ __priority: cls }), cls);
	}
});

// ─── Pins ───────────────────────────────────────────────────────────────────

test("pins: a pin lapses exactly when retry-pin's softPinReleased says it does", () => {
	const tools = ["media_understand", "source_index_vision", "object_bake_blender", "editor_compose_image", "director_ask", "source_transcribe"];
	const argSets: Args[] = [
		{ __instanceId: "box-1" },
		{ __instanceId: "box-1", __pinHard: true },
		{ __instanceId: "box-1", __sessionId: "s" },
		{ __instanceId: "box-1", __parentJobId: "p" },
		{ __instanceId: "box-1", __line: 2 },
		{ __instanceId: "box-1", __aiLoadRouted: true },
		{ __instanceId: "box-1", __requeuedAt: NOW - 2 * MIN },
	];
	const envs: SoftPinEnv[] = [{}, { JOB_SOFT_PIN_MS: "0" }, { JOB_SOFT_PIN_MS: "60000" }, { JOB_SOFT_PIN_MS: "off" }];
	const ages = [0, 30 * SEC, 61 * SEC, 4 * MIN, 6 * MIN, 3 * HOUR];
	for (const tool of tools) {
		for (const args of argSets) {
			for (const env of envs) {
				for (const age of ages) {
					const createdAt = NOW - age;
					assert.equal(
						pinLapsed(pinFor(tool, args, createdAt, env), NOW),
						softPinReleased({ tool, args, createdAt }, NOW, env),
						`${tool} ${JSON.stringify(args)} ${JSON.stringify(env)} age ${age}`,
					);
				}
			}
		}
	}
	assert.equal(pinLapsed(null, NOW), false);
	assert.equal(pinLapsed(pinFor("media_understand", { __instanceId: "a" }, Number.NaN, {}), NOW), false, "an unreadable clock keeps the pin");
});

// ─── Lane liveness: a lapsed sidecar pin counts every capable runner ────────

const DESKTOP = { tier: "high", cpuCores: 16, memoryGb: 32, webgpu: true, isMobile: false };

function tab(over: PresenceRow = {}): PresenceRow {
	return {
		user_id: "user-1",
		device_id: "dev-desktop",
		user_agent: "Mozilla/5.0",
		last_seen_at: iso(NOW - 30 * SEC),
		disconnected_at: null,
		capabilities: DESKTOP,
		topic: null,
		...over,
	};
}

const V2 = { JOB_EXPIRY_V2: "1", JOB_EXPIRE_NO_RUNNER_MS: undefined, JOB_SOFT_PIN_MS: undefined };

test("liveness: a sidecar pinned to a gone box counts the replicas once its soft pin lapses", () => {
	const live = liveRunnerKinds([visionReplica()], [], NOW);
	const args = { __instanceId: "clore-gone", mode: "describe" };
	const old = NOW - 3 * HOUR;
	const query = { userId: "user-1", createdAt: old, env: {} as SoftPinEnv };
	assert.equal(toolHasLiveRunner("media_understand", args, live, query), true);
	// Every pin holds without the clock, as before.
	assert.equal(toolHasLiveRunner("media_understand", args, live, { userId: "user-1" }), false);
	assert.equal(toolHasLiveRunner("media_understand", { ...args, __pinHard: true }, live, query), false);
	assert.equal(toolHasLiveRunner("media_understand", args, live, { ...query, env: { JOB_SOFT_PIN_MS: "0" } }), false);
	assert.equal(toolHasLiveRunner("media_understand", args, live, { ...query, createdAt: NOW - MIN }), false, "fresh pin");
	assert.equal(
		toolHasLiveRunner("media_understand", { ...args, __requeuedAt: NOW - MIN }, live, query),
		false,
		"a requeue restarts the window",
	);
	// The pinned box itself still counts while the pin holds.
	assert.equal(toolHasLiveRunner("media_understand", { __instanceId: "salad-vision-1" }, live, { ...query, createdAt: NOW }), true);
	// A language pin holds: only the editor box's own Chrome has that question.
	const editors = liveRunnerKinds([fullEditor()], [tab()], NOW);
	assert.equal(toolHasLiveRunner("director_ask", { __instanceId: "clore-gone" }, editors, query), false);
	assert.equal(toolHasLiveRunner("director_ask", {}, editors, query), true);
});

test("liveness: no Chrome page counts for a job pinned to another box, lapsed or not", () => {
	const args = { __instanceId: "clore-gone", __browserIndex: true };
	const query = { userId: "user-1", createdAt: NOW - 3 * HOUR, env: {} as SoftPinEnv };
	assert.equal(toolHasLiveRunner("source_index_vision", args, liveRunnerKinds([], [tab()], NOW), query), false, "the tab");
	assert.equal(toolHasLiveRunner("source_index_vision", args, liveRunnerKinds([fullEditor()], [], NOW), query), false, "an editor's page");
	assert.equal(toolHasLiveRunner("source_index_vision", args, liveRunnerKinds([visionReplica()], [], NOW), query), true);
	// Unpinned, the same tab and editor count.
	const offered = { __browserIndex: true };
	assert.equal(toolHasLiveRunner("source_index_vision", offered, liveRunnerKinds([], [tab()], NOW), query), true);
	assert.equal(toolHasLiveRunner("source_index_vision", offered, liveRunnerKinds([fullEditor()], [], NOW), query), true);
});

test("liveness: JOB_EXPIRY_V2 keeps a lapsed-pin sidecar while a replica is up", async () => {
	await withEnv(V2, () => {
		const created = iso(NOW - 3 * HOUR);
		const row: StaleJobRow = {
			id: "pinned-sidecar",
			user_id: "user-1",
			tool: "media_understand",
			args: { __instanceId: "clore-gone", mode: "describe" },
			attempts: 0,
			progress: null,
			status: "pending",
			created_at: created,
			updated_at: created,
			instance_id: null,
			claimed_by: null,
		};
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([visionReplica()], [], NOW)), false);
		assert.equal(isPendingUnclaimed(row, NOW, liveRunnerKinds([], [], NOW)), true);
		const hard = { ...row, args: { ...row.args, __pinHard: true } };
		assert.equal(isPendingUnclaimed(hard, NOW, liveRunnerKinds([visionReplica()], [], NOW)), true);
	});
});

// ─── Parity with the database's lane functions (supabase/schema.sql) ────────

test("parity: every tool, lane and runner kind named here appears in the database's lane functions", () => {
	const laneFor = schemaFunction("mcp_job_lane_for");
	const kindsFor = schemaFunction("mcp_job_runner_kinds_for");
	const names = [...LANES.flatMap((lane) => LANE_TOOLS[lane]), ...LANES, ...RUNNER_KINDS];
	const missing = [...new Set(names)].filter((name) => !laneFor.includes(`'${name}'`) && !kindsFor.includes(`'${name}'`));
	assert.deepEqual(missing, [], `mcp_job_lane_for and mcp_job_runner_kinds_for do not name: ${missing.join(", ")}`);
});

test("parity: mcp_job_runner_kinds_for names exactly RUNNER_KINDS", () => {
	const code = schemaFunction("mcp_job_runner_kinds_for")
		.split("\n")
		.map((line) => line.replace(/--.*$/, ""))
		.join("\n");
	const named = new Set([...code.matchAll(/'(salad_\w+|box_\w+|clore_\w+|own_gpu|tab)'/g)].map((m) => m[1]));
	assert.deepEqual([...named].sort(), [...RUNNER_KINDS].sort());
});
