import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deviceCanHandle } from "../lib/mcp/device-capability-routing";
import { clipJobReadyAfterVision } from "../lib/fleet/vision-wait";
import { isComfyTool } from "../lib/fleet/features";
import { COMFY_STALE_AFTER_MS, jobStaleAfterMs } from "../lib/mcp/job-staleness";
import {
	BROWSER_EDITOR_LLM_TOOLS,
	BROWSER_EDITOR_NAMED_EDIT_TOOLS,
	BROWSER_EDITOR_SESSION_TOOLS,
	COMFY_PENDING_TOOLS,
	VISION_PENDING_TOOLS,
	editorScanKeepsRow,
	editorToolsHeldByComfy,
	mergePendingScanRows,
	PENDING_SCAN_LIMIT,
	pendingScansForImage,
	rowInScans,
	toolInScans,
} from "../lib/fleet/pending-scan";

test("a Comfy image scans ComfyUI work, not the transcription backlog", () => {
	const scans = pendingScansForImage("clore-sha-82e673d");
	assert.deepEqual(scans, [{ kind: "tools", tools: COMFY_PENDING_TOOLS }]);
	const comfyTools: readonly string[] = COMFY_PENDING_TOOLS;
	assert.ok(comfyTools.includes("editor_compose_image"));
	assert.ok(comfyTools.includes("editor_interview"));
	assert.ok(!comfyTools.includes("media_understand"));
	assert.ok(!comfyTools.includes("queue_qc_render"));
	assert.ok(!comfyTools.includes("source_index_vision"));
	assert.equal(
		COMFY_PENDING_TOOLS.filter((tool) => isComfyTool(tool)).length,
		8,
	);
	assert.equal(PENDING_SCAN_LIMIT, 100);
});

test("saving a graphic from a parked edit opens that edit's page again, and stays the tab's without one", () => {
	const save = (args: unknown) => editorScanKeepsRow({ tool: "template_component_save", args });
	assert.equal(save({ clipIds: ["c1"], __sessionId: "s1", __wakeTemplateId: "t1" }), true);
	assert.equal(save({ clipIds: ["c1"] }), false);
	assert.equal(save({ clipIds: ["c1"], __sessionId: " " }), false);
	assert.equal(save(null), false);
	for (const tool of BROWSER_EDITOR_NAMED_EDIT_TOOLS) assert.equal(editorScanKeepsRow({ tool, args: {} }), true, tool);
	// The poll asks for these rows, and keeps them by that rule.
	const route = readFileSync(new URL("../app/api/worker/pending/route.ts", import.meta.url), "utf8");
	assert.match(route, /\.in\("tool", \[\.\.\.BROWSER_EDITOR_NAMED_EDIT_TOOLS, \.\.\.BROWSER_EDITOR_SESSION_TOOLS\]\)/);
	assert.match(route, /named\.filter\(editorScanKeepsRow\)/);
	assert.deepEqual([...BROWSER_EDITOR_SESSION_TOOLS], ["template_component_save"]);
});

test("a browser-editor image scans editing, social copy, auto clip ideas, and late indexes", () => {
	const scans = pendingScansForImage("browser-editor");
	assert.equal(scans.length, 4);
	assert.deepEqual(scans[0], {
		kind: "tools",
		tools: ["source_transcribe", "project_transcribe"],
	});
	assert.deepEqual(scans[1], {
		kind: "tools",
		tools: [
			"generate_social_meta",
			"director_ask",
			"clip_generate_ideas",
		],
	});
	// Every vision tool a box runs: the editor's Chrome is the backup for all
	// eight (lib/fleet/editor-vision-fallback.ts). Card meaning vectors are
	// listed with their lane only: every one is stamped `__tabOnly`, which
	// the pending route shows to no machine, and the scheduler hands none out.
	assert.deepEqual(scans[2], {
		kind: "tools",
		tools: [
			"media_understand",
			"queue_qc_render",
			"source_index_vision",
			"source_index_segments",
			"source_search_vision",
			"source_index_moments",
			"source_index_speakers",
			"source_embed_cards",
			"editor_compare_media",
		],
	});
	assert.equal(scans[3]?.kind, "editor");
	const editorTools = scans.flatMap((scan) => (scan.kind === "tools" ? scan.tools : []));
	assert.ok(editorTools.includes("generate_social_meta"));
	assert.ok(editorTools.includes("clip_generate_ideas"));
	assert.ok(!editorTools.includes("account_clip_ideas"));
	assert.ok(!editorTools.includes("look_plan_ideas"));
	assert.ok(editorTools.includes("project_transcribe"));
	const editorLlm: readonly string[] = BROWSER_EDITOR_LLM_TOOLS;
	assert.ok(editorLlm.includes("generate_social_meta"));
	assert.ok(editorLlm.includes("clip_generate_ideas"));
	assert.ok(!editorLlm.includes("editor_compose_image"));
	assert.ok(!editorLlm.includes("project_transcribe"));
	assert.ok(
		scans.some(
			(scan) => scan.kind === "tools" && scan.tools.includes("project_transcribe"),
		),
	);
	const held = editorToolsHeldByComfy();
	assert.ok(held.includes("editor_compose_image"));
	assert.ok(held.includes("editor_animate_scene"));
	assert.ok(held.includes("editor_interview"));
	assert.ok(!held.includes("editor_export_video"));
	assert.ok(!held.includes("editor_generate_image"));
});

test("a vision image scans vision jobs, not transcription or Chrome editing", () => {
	const scans = pendingScansForImage("browser-editor-vision");
	assert.equal(scans.length, 1);
	assert.deepEqual(scans[0], { kind: "tools", tools: VISION_PENDING_TOOLS });
	assert.equal(scans.some((scan) => scan.kind === "editor"), false);
	const vision: readonly string[] = VISION_PENDING_TOOLS;
	assert.ok(vision.includes("media_understand"));
	assert.ok(vision.includes("queue_qc_render"));
	assert.ok(vision.includes("source_index_vision"));
	assert.ok(vision.includes("source_index_segments"));
	assert.ok(vision.includes("source_search_vision"));
	assert.ok(!vision.includes("clip_generate_ideas"));
	assert.ok(!vision.includes("generate_social_meta"));
});

test("the light editor scans editing work, and the clip ideas and social copy a HighLevel workflow's key answers", () => {
	const scans = pendingScansForImage("browser-editor-light");
	assert.deepEqual(scans, [{ kind: "tools", tools: ["generate_social_meta", "clip_generate_ideas"] }, { kind: "editor" }]);
});

test("a Salad transcription image scans only transcription jobs", () => {
	const scans = pendingScansForImage("transcribe");
	assert.deepEqual(scans, [
		{
			kind: "tools",
			tools: ["source_transcribe", "project_transcribe"],
		},
	]);
});

test("a user's own GPU machine scans scenes and leaves mesh and Blender to Clore", () => {
	const scans = pendingScansForImage("own-gpu");
	assert.equal(scans.length, 1);
	const tools = scans.flatMap((scan) => (scan.kind === "tools" ? scan.tools : []));
	assert.ok(tools.includes("editor_animate_scene"));
	assert.ok(!tools.includes("set_generate_room"));
	assert.ok(!tools.includes("object_bake_blender"));
	assert.ok(!tools.includes("object_edit_mesh"));
	assert.ok(!tools.includes("editor_generate_mesh"));
	assert.ok(!tools.includes("editor_generate_product_mesh"));
	assert.ok(tools.includes("editor_upscale_video"));
	assert.ok(!tools.includes("source_transcribe"), "no transcription");
	assert.ok(!tools.includes("clip_generate_ideas"), "no language");
	assert.ok(!tools.includes("media_understand"));
	assert.ok(!tools.includes("source_index_vision"));
});

test("an unclassified box keeps the mixed window", () => {
	assert.deepEqual(pendingScansForImage(null), [{ kind: "all" }]);
	assert.deepEqual(pendingScansForImage(""), [{ kind: "all" }]);
});

test("merged scans keep a positioned row ahead of an older unpositioned one", () => {
	const merged = mergePendingScanRows([
		{ id: "old", queue_position: null, created_at: "2026-10-04T00:00:00Z", tool: "project_transcribe" },
		{ id: "compose", queue_position: 0, created_at: "2026-10-05T08:00:00Z", tool: "editor_compose_image" },
		{ id: "compose", queue_position: 0, created_at: "2026-10-05T08:00:00Z", tool: "editor_compose_image" },
		{ id: "mid", queue_position: null, created_at: "2026-10-04T12:00:00Z", tool: "editor_export_video" },
	]);
	assert.deepEqual(
		merged.map((row) => row.id),
		["compose", "old", "mid"],
	);
});

test("a street interview is offered to a 3090", () => {
	const clore = pendingScansForImage("clore-sha-82e673d").flatMap((scan) =>
		scan.kind === "tools" ? scan.tools : [],
	);
	assert.ok(clore.includes("editor_interview"));
	assert.ok((COMFY_PENDING_TOOLS as readonly string[]).includes("editor_interview"));
	assert.ok(editorToolsHeldByComfy().includes("editor_interview"));
	assert.equal(isComfyTool("editor_interview"), true);
	assert.equal(jobStaleAfterMs("editor_interview"), COMFY_STALE_AFTER_MS);
	assert.equal(deviceCanHandle("gpu", { webgpu: true }, "editor_interview"), false);
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	assert.match(relay, /opts\.tool === "editor_interview"/);
	assert.match(relay, /comfy-interview/);
	assert.doesNotMatch(relay, /lightning-interview/);
	assert.match(relay, /liveInterviewComfyBox/);
});

test("a clip job waits for its scene timeline and runs once that job finishes", () => {
	const args = { __visionWait: "vision-1" };
	assert.equal(clipJobReadyAfterVision(args, "pending"), false);
	assert.equal(clipJobReadyAfterVision(args, "running"), false);
	assert.equal(clipJobReadyAfterVision(args, "done"), true);
	assert.equal(clipJobReadyAfterVision(args, "error"), true);
	assert.equal(clipJobReadyAfterVision(args, null), true);
	assert.equal(clipJobReadyAfterVision({}, "running"), true);
});

test("one waiting row against a machine's scans: what its own look would bring", () => {
	const editor = pendingScansForImage("browser-editor");
	const comfy = pendingScansForImage("clore-sha-82e673d");
	const brings = (scans: typeof editor) => ["editor_state", "template_render_video", "source_transcribe", "media_understand", "editor_interview", "editor_compose_image", "pipeline_get"].filter((tool) => rowInScans(scans, { tool, args: {} }));
	assert.deepEqual(brings(editor), ["editor_state", "template_render_video", "source_transcribe", "media_understand"]);
	assert.deepEqual(brings(comfy), ["editor_interview", "editor_compose_image"]);
	assert.equal(brings(pendingScansForImage(null)).length, 7, "an unclassified box sees all");
	// Saving a graphic is a machine's with its edit named, though the tool is in the scan either way.
	const save = { tool: "template_component_save", args: { __sessionId: "s1" } };
	assert.deepEqual([rowInScans(editor, save), rowInScans(editor, { ...save, args: {} }), toolInScans(editor, save.tool)], [true, false, true]);
	assert.equal(rowInScans(editor, {}), false);
});
