import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The registry is 100+ tools with a static `tools/list`, so an agent cannot
 * discover the editor surface by browsing it — it needs to be led. Three things
 * do that leading: `nextStep` on every tool result, the skill-resource
 * descriptions it reads before choosing, and the server instructions.
 *
 * Before this, only `editor_save_template` returned a nextStep, so a build was a
 * sequence of calls with no hint to verify footage landed or to re-read clip ids
 * after a split.
 */

import {
	enrichToolResult,
	isPublishingStep,
	nextStepAfterApplyPreset,
	nextStepAfterEditorEdit,
	nextStepAfterHandoffLink,
	TEMPLATE_AUTHORING_URI,
} from "../lib/mcp/workflow";
import { MCP_JOB_TOOL_LABELS } from "../lib/mcp/job-labels";
import { ALL_TOOLS, listToolDescriptors } from "../lib/mcp/registry";
import { MCP_DOCS } from "../lib/mcp/markdown-loader";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();

// --- begin asks which pipeline, then points at footage ---

{
	const next = nextStepAfterEditorEdit("editor_begin", { ok: true });
	assert.equal(next?.tool, "pipeline_list");
	assert.match(
		next!.label,
		/pipeline/i,
		"without a pipelineId the first hint has to be which pipeline — otherwise the canvas is invisible in the app",
	);
	assert.match(next!.askUser ?? "", /pipeline_list/);
	assert.equal(next?.workflowDoc, TEMPLATE_AUTHORING_URI);

	const withPipeline = nextStepAfterEditorEdit("editor_begin", {
		ok: true,
		pipelineId: "pipe_1",
	});
	assert.equal(withPipeline?.tool, "editor_add_media");
	assert.match(
		withPipeline!.label,
		/footage/i,
		"once a pipeline is known, the first hint is footage — text on black is the failure this prevents",
	);

	const opened = nextStepAfterEditorEdit("editor_open", {
		ok: true,
		templateId: "tpl-1",
	});
	assert.equal(opened?.tool, "editor_state");
	assert.match(opened!.label, /inspect/i);
}

{
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(
		ops,
		/rememberDestinationPipeline/,
		"editor_begin remembers pipelineId so Save attaches even on a headless worker",
	);
	assert.match(ops, /setMcpRelayPipelineId/);
}

// --- adding media points at verification, not at the next overlay ---

{
	const next = nextStepAfterEditorEdit("editor_add_media", {
		ok: true,
		clipId: "clip-1",
	});
	assert.equal(next?.tool, "editor_state");
	assert.match(String(next?.askUser), /hasFootage/);
	assert.match(next!.label, /videoClipCount/);
}

// --- an image add is verified by the count that images move ---
//
// Images land on an image track, so a finished slideshow reports
// videoClipCount: 0. Pointing an agent at that number is how it concludes its
// own good project is broken and rebuilds it.

{
	const next = nextStepAfterEditorEdit("editor_add_media", {
		ok: true,
		clipId: "clip-1",
		kind: "image",
		imageClipCount: 1,
	});
	assert.match(next!.label, /imageClipCount/);
	assert.doesNotMatch(next!.label, /videoClipCount/);
}

// --- ops that renumber clips send the agent back to editor_state ---

for (const op of ["split", "ripple", "nest", "cutSilence", "splitOnBeats"]) {
	const next = nextStepAfterEditorEdit("editor_edit_clip", { ok: true, op });
	assert.equal(next?.tool, "editor_state", `${op} invalidates clip ids`);
	assert.match(next!.label, /re-read/i);
}

// --- an ordinary mutation points at a preview render ---

{
	const next = nextStepAfterEditorEdit("editor_set_text", {
		ok: true,
		clipId: "clip-7",
	});
	assert.equal(next?.tool, "editor_render_preview");
	assert.match(next!.label, /clip-7/, "the hint names what to look at");
	assert.deepEqual(
		Object.keys(next!.args).sort(),
		["time"],
		"suggested args must be real parameters — an agent may pass them verbatim",
	);
}

// --- a preview points at the save, and the save keeps its publish chain ---

{
	const preview = nextStepAfterEditorEdit("editor_render_preview", { ok: true });
	assert.equal(preview?.tool, "editor_save_template");

	const saved = enrichToolResult("editor_save_template", {
		ok: true,
		templateId: "tpl-1",
		name: "Test",
	});
	assert.equal(
		(saved.nextStep as { tool: string }).tool,
		"pipeline_list",
		"an unfiled save asks which pipeline — not back into the editor",
	);
	assert.equal((saved.nextStep as { workflow: string }).workflow, "template-publish");
}

// --- a save, an export and an unqueued render end the chain ---
//
// The server instructions tell a client to follow nextStep.tool. After every
// save, and after template_render_video with addToReviewQueue false, that tool
// was generate_run or a queueing render, with a question about which social
// accounts to post to: an agent asked only to export would queue or publish.

{
	const publishing = (step: unknown) => isPublishingStep(step as { tool?: string });

	const filed = enrichToolResult("editor_save_template", {
		ok: true,
		templateId: "tpl-1",
		name: "Test",
		pipelineId: "pipe-1",
	}).nextStep as { tool?: string; askUser?: string; alternatives?: Array<{ tool: string }> };
	assert.equal(filed.tool, undefined, "a filed save names no next tool");
	assert.ok(filed.alternatives?.some((a) => a.tool === "generate_run"), "generating stays on offer");
	assert.ok(!/social/i.test(filed.askUser ?? ""));

	const unqueued = enrichToolResult("template_render_video", {
		ok: true,
		templateId: "tpl-1",
		videoUrl: "https://files.example/out.mp4",
	}).nextStep as { tool?: string; askUser?: string; alternatives?: Array<{ tool: string; args: Record<string, unknown> }> };
	assert.equal(unqueued.tool, undefined, "an unqueued render ends at its file");
	assert.match(unqueued.askUser ?? "", /files\.example\/out\.mp4/);
	assert.equal(unqueued.alternatives?.[0]?.args.addToReviewQueue, true);

	const queued = enrichToolResult("template_render_video", {
		ok: true,
		templateId: "tpl-1",
		queueItemId: "q-1",
	}).nextStep as { tool?: string; remaining?: string };
	assert.equal(queued.tool, "queue_qc_render", "a queued render was asked to publish, so its chain goes on");
	assert.ok(!/queue_auto_schedule →|→ queue_auto_schedule$/.test(queued.remaining ?? ""), "and stops short of scheduling");

	for (const tool of ["editor_export_video", "editor_export_audio", "editor_render_gif"]) {
		const step = enrichToolResult(tool, { ok: true, videoUrl: "https://files.example/out.mp4" }).nextStep as {
			tool?: string;
		};
		assert.ok(step, `${tool} still carries a next step object`);
		assert.equal(step.tool, undefined, `${tool} ends the chain`);
	}

	for (const [tool, result] of [
		["editor_save_template", { ok: true, templateId: "tpl-1", pipelineId: "pipe-1" }],
		["editor_save_template", { ok: true, templateId: "tpl-1" }],
		["template_render_video", { ok: true, templateId: "tpl-1" }],
		["editor_export_video", { ok: true, videoUrl: "https://files.example/out.mp4" }],
	] as const) {
		assert.ok(!publishing(enrichToolResult(tool, result).nextStep), `${tool} never names a publishing tool`);
	}

	// A tab or box page that loaded before this rule writes the old step itself,
	// and a handler's own step is otherwise kept as it is.
	const stale = enrichToolResult("editor_save_template", {
		ok: true,
		templateId: "tpl-1",
		pipelineId: "pipe-1",
		nextStep: {
			workflow: "template-publish",
			step: 3,
			tool: "generate_run",
			args: { pipelineId: "pipe-1", mode: "all" },
			askUser: "Which connected social accounts should this post to? Call social_accounts_list.",
		},
	}).nextStep as { tool?: string; askUser?: string; alternatives?: Array<{ tool: string; args: unknown }> };
	assert.equal(stale.tool, undefined, "an old page's publishing step is not followed");
	assert.equal(stale.askUser, undefined);
	assert.deepEqual(stale.alternatives?.[0], {
		tool: "generate_run",
		label: "Only if the user asked for it",
		args: { pipelineId: "pipe-1", mode: "all" },
	});
	const staleExport = enrichToolResult("editor_export_video", {
		ok: true,
		nextStep: { workflow: "export", step: 3, tool: "editor_save_template", args: {}, askUser: "Exported file: https://x/y.mp4" },
	}).nextStep as { tool?: string; askUser?: string };
	assert.equal(staleExport.tool, undefined);
	assert.match(staleExport.askUser ?? "", /Exported file/);
	const queuedStale = enrichToolResult("template_render_video", {
		ok: true,
		queueItemId: "q-1",
		nextStep: { workflow: "template-publish", step: 5, tool: "queue_qc_render", args: { queueItemId: "q-1" } },
	}).nextStep as { tool?: string };
	assert.equal(queuedStale.tool, "queue_qc_render", "a queued render keeps its step");

	// An old page asked the canvas question first, then where to post. The scrub
	// drops only the posting question.
	const staleCanvas = enrichToolResult("editor_save_template", {
		ok: true,
		templateId: "tpl-1",
		pipelineId: "pipe-1",
		nextStep: {
			workflow: "template-publish",
			step: 3,
			tool: "generate_run",
			args: { pipelineId: "pipe-1", mode: "all" },
			askUser:
				"Is 1080×1920 the size you wanted? Then: Which connected social accounts should this post to? Call social_accounts_list.",
		},
	}).nextStep as { tool?: string; askUser?: string };
	assert.equal(staleCanvas.tool, undefined);
	assert.equal(staleCanvas.askUser, "Is 1080×1920 the size you wanted?");

	// Minting an upload link for a pipeline is not a request for videos either.
	const upload = nextStepAfterHandoffLink("account_upload_link", {
		url: "https://app.example/upload/authorize?token=t",
		pipelineId: "pipe-1",
	});
	assert.equal(upload.tool, "folder_browse");
	assert.ok(!isPublishingStep(upload));
	assert.deepEqual(upload.alternatives?.find((a) => a.tool === "generate_run")?.args, { pipelineId: "pipe-1" });
	assert.ok(!/generate_run|queue_/.test(upload.remaining ?? ""), upload.remaining);
	const uploadNoPipeline = nextStepAfterHandoffLink("account_upload_link", { url: "https://app.example/u" });
	assert.ok(!/generate_run/.test(uploadNoPipeline.remaining ?? ""), uploadNoPipeline.remaining);

	// A new pipeline's chain stops at the save as well.
	const fresh = nextStepAfterApplyPreset("pipe-1", null);
	assert.equal(fresh.tool, "editor_begin");
	assert.ok(!/→ generate_run/.test(fresh.remaining ?? ""), fresh.remaining);
}

// An idempotencyKey replay hands back a stored row for up to a day, and a row
// stored by an older build still names the publishing step.
void (async () => {
	const { findReusableJob } = await import("../lib/mcp/idempotency");
	const row = {
		id: "job-1",
		status: "done",
		result: {
			ok: true,
			templateId: "tpl-1",
			videoUrl: "https://files.example/out.mp4",
			nextStep: {
				workflow: "template-publish",
				step: 3,
				tool: "template_render_video",
				args: { templateId: "tpl-1", pipelineId: "<pipeline-id>", addToReviewQueue: true },
			},
		},
	};
	const query: Record<string, unknown> = {};
	for (const m of ["select", "eq", "gte", "order", "limit"]) query[m] = () => query;
	query.maybeSingle = async () => ({ data: row, error: null });
	const supabase = { from: () => query } as never;
	const reused = await findReusableJob(supabase, "u-1", "template_render_video", "key-1");
	const step = reused?.nextStep as { tool?: string; alternatives?: Array<{ tool: string }> };
	assert.equal(step.tool, undefined, "a replayed unqueued render ends at its file");
	assert.equal(step.alternatives?.[0]?.tool, "template_render_video");
	const carried = reused?.result as { nextStep?: { tool?: string } } | undefined;
	assert.ok(carried?.nextStep, "the replayed result still has its step");
	assert.equal(carried?.nextStep?.tool, undefined, "and it ends at the file too");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

// --- read-only editor tools get no hint, and a handler's own hint wins ---

{
	for (const tool of ["editor_state", "editor_get_clip", "editor_history"]) {
		const out = enrichToolResult(tool, { ok: true, clips: [] });
		assert.equal(out.nextStep, undefined, `${tool} only reports state`);
	}

	const preset = enrichToolResult("editor_add_text", {
		ok: true,
		nextStep: { tool: "something_specific" },
	});
	assert.deepEqual(
		preset.nextStep,
		{ tool: "something_specific" },
		"enrichment never overwrites a hint the handler set deliberately",
	);

	assert.equal(
		enrichToolResult("editor_add_text", "not an object" as unknown),
		"not an object",
		"a non-object result passes through untouched",
	);
}

// --- every editor mutation tool actually produces a hint ---

{
	const readOnly = new Set([
		"editor_state",
		"editor_get_clip",
		"editor_history",
		// Reports what an export size would cost; the hint is conditional on
		// there being something to upscale, so a clean project ends the chain.
		"editor_list_export_sources",
	]);
	const missing = ALL_TOOLS.filter((t) => t.name.startsWith("editor_"))
		.filter((t) => !readOnly.has(t.name))
		// templateId stands in for the ids handlers really return; the save chain
		// keys off it.
		.filter((t) => !enrichToolResult(t.name, { ok: true, templateId: "tpl-1" }).nextStep)
		.map((t) => t.name);
	assert.deepEqual(missing, [], "no editor mutation is left without a next step");
}

// --- the enrichment sits on the one funnel every browser result passes ---

{
	const relay = readFileSync(join(ROOT, "lib/mcp/relay.ts"), "utf8");
	const persist = readFileSync(join(ROOT, "lib/mcp/persist-generated.ts"), "utf8");
	assert.ok(
		relay.includes("finalizeGenerateImageResult({") &&
			relay.includes("result: outcome.result ?? { ok: true }"),
		"awaited browser results are enriched centrally, not per handler",
	);
	assert.ok(
		relay.includes("finalizeGenerateImageResult({") &&
			relay.includes("result: row.result ?? { ok: true }"),
		"and so is the already-finished worker result",
	);
	assert.ok(
		persist.includes("enrichToolResult(opts.tool, raw, opts.args)"),
		"finalizeGenerateImageResult always attaches nextStep after persist",
	);
}

// --- the status bar names the new tools instead of humanizing them ---

{
	const queue = readFileSync(
		join(ROOT, "app/(workspace)/workspace/job-queue-panel.tsx"),
		"utf8",
	);
	assert.match(
		queue,
		/labels\.tool\(job\.tool\)/,
		"the queue reads labels by tool id, not from a local map",
	);
	assert.match(
		readFileSync(join(ROOT, "lib/i18n/use-work-labels.ts"), "utf8"),
		/jobToolLabel\(id\)/,
		"and falls back to MCP_JOB_TOOL_LABELS",
	);
	// Long-running tools are the ones the bar actually shows, so those must read
	// as an action rather than falling back to "Editor set effects".
	const longRunningEditor = ALL_TOOLS.filter(
		(t) => t.name.startsWith("editor_") && t.longRunning,
	).map((t) => t.name);
	assert.ok(longRunningEditor.length > 0, "there are long-running editor tools");
	const unlabelled = longRunningEditor.filter((n) => !MCP_JOB_TOOL_LABELS[n]);
	assert.deepEqual(unlabelled, [], "every long-running editor tool has a label");
}

// --- the resources an agent reads before choosing describe the whole surface ---

{
	const authoring = MCP_DOCS.find((d) => d.slug === "template-authoring");
	assert.ok(authoring);
	for (const capability of ["effects", "masks", "speed", "motion tracking", "editor_history"]) {
		assert.match(
			authoring!.description,
			new RegExp(capability, "i"),
			`the description an agent sees mentions ${capability}`,
		);
	}

	const route = readFileSync(join(ROOT, "app/api/mcp/route.ts"), "utf8");
	assert.ok(
		route.includes("action-editor://skills/template-authoring"),
		"the server instructions point at the authoring skill before any editor_* call",
	);
	assert.ok(
		route.includes("capabilities_find"),
		"and at capabilities_find for 'does this exist' questions (the catalog page is generated, not read)",
	);
	assert.ok(
		route.includes("action-editor://skills/ai-content"),
		"and at the talking-scene skill before generate",
	);
	assert.ok(
		route.includes("Before editor_begin, pipeline_list"),
		"the server instructions tell agents to ask which pipeline before authoring",
	);

	const authoringMd = readFileSync(
		join(ROOT, "docs/mcp/template-authoring.md"),
		"utf8",
	);
	assert.match(
		authoringMd,
		/Ask which pipeline first/,
		"the authoring skill asks which pipeline before editor_begin",
	);
	assert.match(
		authoringMd,
		/Which delete do you want/,
		"the authoring skill explains delete vs rippleDelete, not just lists both ops",
	);
	assert.match(
		authoringMd,
		/same track/,
		"and says ripple only closes the gap on that track",
	);

	// Track order is stated the way it behaves: index 0 is the front.
	const desc = (name: string) => ALL_TOOLS.find((t) => t.name === name)?.description ?? "";
	assert.match(desc("editor_add_track"), /index 0 is the front/i);
	assert.doesNotMatch(desc("editor_add_track"), /back-to-front by index/i);
	assert.doesNotMatch(desc("editor_edit_track"), /beneath it/i);
	assert.match(desc("editor_state"), /index 0 is the front/i);

	const editClip = ALL_TOOLS.find((t) => t.name === "editor_edit_clip");
	assert.ok(editClip);
	assert.match(
		editClip!.description,
		/leave a hole/i,
		"editor_edit_clip must say delete leaves a hole",
	);
	assert.match(
		editClip!.description,
		/that track only/i,
		"and that rippleDelete is same-track only",
	);
	// Taking a stretch of time out of a finished timeline used to be one move per
	// later clip on every other track; the op that does it across tracks has to be
	// where an agent looks for the other two deletes.
	const editClipOps = (
		editClip!.inputSchema.properties as Record<string, { enum?: string[] }>
	).op.enum;
	assert.ok(
		editClipOps?.includes("rippleDeleteRange"),
		"editor_edit_clip offers rippleDeleteRange",
	);
	assert.match(
		editClip!.description,
		/rippleDeleteRange \(remove start\.\.end from every track/,
		"and says it is the one that moves every track",
	);
	for (const prop of ["start", "end", "trackIds"]) {
		assert.ok(
			prop in (editClip!.inputSchema.properties as Record<string, unknown>),
			`rippleDeleteRange takes ${prop}`,
		);
	}
	assert.match(
		authoringMd,
		/rippleDeleteRange/,
		"the authoring skill names the all-tracks delete next to the other two",
	);
}

// --- the payload the model has to read stays measured ---
// 560k caught 550KB after editor_add_object3d / editor_add_scene3d walk+speech
// schemas grew; 640k held until the nine motion-graphics tools (646k with
// their enums pointed at the skill doc rather than repeated per tool). The
// 2026-11-02 diet (outputSchema no longer advertised, prose defaults → schema
// keys, essays → skills) measured 388KB; the guard sits 60KB above that.
// Headroom is for the next jump, not a blank cheque: lower it after a diet,
// never raise it to make room.
{
	const bytes = JSON.stringify({ tools: listToolDescriptors() }).length;
	assert.ok(
		bytes < 450_000,
		`tools/list is ${(bytes / 1024).toFixed(0)}KB for ${ALL_TOOLS.length} tools; ` +
			"it is sent whole on every connection, so a jump here is worth a look before it ships",
	);
}

// Claude / Cursor reject tools/list entries whose outputSchema has no object
// root (`anyOf` alone). That surfaces as "Couldn't reload tools from the server".
{
	for (const tool of listToolDescriptors()) {
		const schema = tool.outputSchema as { type?: unknown } | undefined;
		if (!schema) continue;
		assert.equal(
			schema.type,
			"object",
			`${tool.name} outputSchema must set type: "object" (not anyOf-only)`,
		);
	}
}

{
	const route = readFileSync(join(ROOT, "app/api/mcp/route.ts"), "utf8");
	assert.match(
		route,
		/Content-Type": "text\/event-stream"/,
		"GET must answer reconnect probes with SSE, not 405 — Claude.ai treats 405 as a dead connector",
	);
	assert.match(
		route,
		/: connected\\n\\n/,
		"the SSE body must be a completed comment so Vercel does not hold the invocation open",
	);
	assert.equal(
		route.includes("Method Not Allowed. Use POST for MCP."),
		false,
		"do not 405 GET — ChatGPT also probes GET after a long idle",
	);
	assert.equal(
		route.includes("event: endpoint"),
		false,
		"must not emit the legacy HTTP+SSE endpoint event on GET",
	);
}

console.log("tool-discovery tests passed");
