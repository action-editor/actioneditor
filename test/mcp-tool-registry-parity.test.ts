/**
 * Every browser-runtime MCP tool must have a handler in the browser relay, and
 * every relay handler must correspond to a declared tool.
 *
 * A tool declared without a handler is advertised in tools/list and fails at
 * call time with "This browser session can't run …". A handler without a tool is
 * dead code. Both had already happened: `editor_add_voiceover` shipped missing
 * from the hand-maintained `editorToolNames` list.
 *
 * The relay handler module pulls in browser-only code, so the handler keys are
 * read out of the source rather than imported.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { editorTools, editorToolNames } from "../lib/mcp/tools/editor";
import { renderToolReference } from "../scripts/generate-tool-reference";
import { ALL_TOOLS } from "../lib/mcp/registry";
import { PREFETCH_BUNDLES } from "../lib/fleet/worker-status";
import { FLEET_TEST_KINDS } from "../lib/fleet/ops-types";
import { nextStepAfterListExportSources } from "../lib/mcp/workflow";

const ROOT = process.cwd();

/**
 * Handlers the Generate section registers at runtime with
 * `registerMcpRelayHandler`, because they need the pipeline's generate config
 * (ratio templates, the merge table) that the always-available module can't
 * reach.
 */
const RUNTIME_HANDLER_SOURCES = [
	"packages/actioneditor-editor/editor/BulkGenerateSection.tsx",
];

function runtimeHandlerNames(): Set<string> {
	const names = new Set<string>();
	for (const file of RUNTIME_HANDLER_SOURCES) {
		const source = readFileSync(join(ROOT, file), "utf8");
		for (const match of source.matchAll(
			/registerMcpRelayHandler\(\s*["']([a-z][a-z0-9_]*)["']/g,
		)) {
			names.add(match[1]);
		}
	}
	return names;
}

function defaultHandlerNames(): Set<string> {
	const source = readFileSync(
		join(ROOT, "packages/actioneditor-editor/services/mcp-relay-handlers.ts"),
		"utf8",
	);

	const start = source.indexOf("export const defaultMcpRelayHandlers");
	assert.notEqual(start, -1, "found the defaultMcpRelayHandlers declaration");
	const open = source.indexOf("{", start);
	const end = source.indexOf("\n};", open);
	assert.notEqual(end, -1, "found the end of the handler map");

	const body = source.slice(open, end);
	const names = new Set<string>();
	// Keys look like `  editor_set_props: editorSetProps,` — skip comment lines
	// so a commented-out entry doesn't read as registered.
	for (const line of body.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
		const match = /^([a-z][a-z0-9_]*)\s*:/.exec(trimmed);
		if (match) names.add(match[1]);
	}
	return names;
}

const defaultHandlers = defaultHandlerNames();
assert.ok(
	defaultHandlers.size > 20,
	`parsed a plausible handler map (${defaultHandlers.size})`,
);

const runtimeHandlers = runtimeHandlerNames();
assert.ok(
	runtimeHandlers.size > 0,
	"found the planner's runtime-registered handlers",
);

const handlers = new Set([...defaultHandlers, ...runtimeHandlers]);

const browserTools = ALL_TOOLS.filter((t) => t.runtime === "browser");
assert.ok(browserTools.length > 0, "the registry has browser tools");

// ── Every browser tool has a handler ─────────────────────────────────────────

{
	const missing = browserTools
		.map((t) => t.name)
		.filter((name) => !handlers.has(name));
	assert.deepEqual(
		missing,
		[],
		`browser tools declared with no relay handler: ${missing.join(", ")}`,
	);
}

// ── Every handler has a declared tool ────────────────────────────────────────

{
	// Handlers that deliberately have no tool. The server
	// inserts these mcp_jobs rows itself. Reachable by the worker drain, absent from tools/list.
	const INTERNAL_ONLY = new Set([
		"project_transcribe",
		"rss_poll_feed",
		"website_poll_source",
		// The tab's half of source_add_from_url (lib/mcp/source-pull-local.ts).
		"source_pull_url",
		"trend_poll",
		// Sentence windows: enqueued by source_index_vision, never a tool of its own.
		"source_index_segments",
		// Scene captions for search: enqueued beside it the same way.
		"source_index_moments",
		// Who is talking: enqueued beside it too, and offered to a tab by lib/mcp/index-route.ts.
		"source_index_speakers",
		// Card meaning vectors: a job the app queues with card texts (lib/text-embed/cards-job.ts), never a tool of its own.
		"source_embed_cards",
		// A render's save of its template's session first: queued by the relay (lib/mcp/save-first-relay.ts).
		"editor_save_for_render",
		// A room bake or object bake on the person's own Hugging Face, held for their tab by
		// set_generate_room and the object bake tools (lib/sets/room3d-route.ts), never tools of their own.
		"studio_set_room",
		"studio_object_bake",
		// A product's 3D model on the person's own Hugging Face, held for their tab the same way (lib/object/mesh-route.ts).
		"studio_product_mesh",
	]);

	const declared = new Set(ALL_TOOLS.map((t) => t.name));
	const orphans = [...handlers].filter(
		(name) => !declared.has(name) && !INTERNAL_ONLY.has(name),
	);
	assert.deepEqual(
		orphans,
		[],
		`relay handlers with no declared tool: ${orphans.join(", ")}`,
	);

	for (const name of INTERNAL_ONLY) {
		assert.ok(
			handlers.has(name),
			`${name} is internal-only but must still have a handler for the worker drain`,
		);
	}
}

// ── The derived name list matches the tool array ─────────────────────────────

{
	assert.deepEqual(
		[...editorToolNames],
		editorTools.map((t) => t.name),
		"editorToolNames is derived from editorTools, so it cannot drift",
	);
}

// ── Browser tools are relayed, not server-handled ────────────────────────────

for (const tool of browserTools) {
	assert.equal(
		typeof (tool as { handler?: unknown }).handler,
		"undefined",
		`${tool.name} is runtime "browser" so it must not carry a server handler`,
	);
}

// ── No duplicate tool names ──────────────────────────────────────────────────

{
	const seen = new Set<string>();
	const duplicates: string[] = [];
	for (const tool of ALL_TOOLS) {
		if (seen.has(tool.name)) duplicates.push(tool.name);
		seen.add(tool.name);
	}
	assert.deepEqual(duplicates, [], `duplicate tool names: ${duplicates.join(", ")}`);
}

// ── Each tool is describable and callable ────────────────────────────────────

for (const tool of ALL_TOOLS) {
	assert.ok(
		tool.description && tool.description.length > 20,
		`${tool.name} has a description worth reading`,
	);
	assert.equal(
		tool.inputSchema?.type,
		"object",
		`${tool.name} has an object input schema`,
	);
}

// ── The new editing tools are wired ──────────────────────────────────────────

for (const name of ["editor_edit_clip", "editor_edit_track"]) {
	const tool = editorTools.find((t) => t.name === name);
	assert.ok(tool, `${name} is declared`);
	assert.ok(handlers.has(name), `${name} has a relay handler`);
	assert.deepEqual(
		tool?.inputSchema?.required,
		["op"],
		`${name} requires only op, so each op validates its own fields`,
	);
	const ops = (tool?.inputSchema?.properties?.op as { enum?: string[] })?.enum;
	assert.ok(ops && ops.length > 5, `${name} enumerates its ops for discovery`);
}

// ── The reference doc's counts match the registry ─────────────────────────────

{
	// docs/mcp/tool-reference.md is what an agent reads to decide a tool exists, and
	// its runtime summary had drifted by 16 tools. Reading the numbers back out of
	// the prose keeps it honest without anyone having to recount by hand.
	const doc = readFileSync(join(ROOT, "docs/mcp/tool-reference.md"), "utf8");
	// The page is generated from the registry; a description edit without a
	// regeneration is the drift this test exists to catch.
	assert.equal(
		doc,
		renderToolReference(),
		"docs/mcp/tool-reference.md is stale: run pnpm gen:tool-reference",
	);
	const stated = (label: string): number => {
		const match = new RegExp(`\\*\\*(\\d+) ${label}`).exec(doc);
		assert.ok(match, `the runtime summary must state a ${label} count`);
		return Number(match![1]);
	};

	const browserCount = browserTools.length;
	const serverCount = ALL_TOOLS.length - browserCount;
	const longRunning = ALL_TOOLS.filter(
		(t) => (t as { longRunning?: boolean }).longRunning,
	).length;

	assert.equal(stated("server tools"), serverCount, "server tool count is stale");
	assert.equal(stated("browser tools"), browserCount, "browser tool count is stale");
	assert.equal(stated("long-running"), longRunning, "long-running count is stale");

	// Every browser editor tool is listed in the Editor table, so a new tool cannot
	// ship undocumented and therefore unused.
	for (const tool of editorTools) {
		assert.ok(
			doc.includes(`\`${tool.name}\``),
			`${tool.name} is missing from docs/mcp/tool-reference.md`,
		);
	}

	// The overview enumerates the long-running tools, and an agent that doesn't know
	// a tool can return { status: 'running' } reads the handle as a failure.
	const overview = readFileSync(join(ROOT, "docs/mcp/overview.md"), "utf8");
	for (const tool of ALL_TOOLS) {
		if (!(tool as { longRunning?: boolean }).longRunning) continue;
		assert.ok(
			overview.includes(tool.name),
			`${tool.name} is long-running but not listed in docs/mcp/overview.md`,
		);
	}

	const publish = readFileSync(join(ROOT, "docs/mcp/publish-workflow.md"), "utf8");
	assert.ok(
		publish.includes('"key": "HEADLINE"'),
		"publish-workflow bindMergeField example must use key, not mergeKey",
	);
	assert.equal(
		publish.includes('"mergeKey": "HEADLINE"'),
		false,
		"publish-workflow must not show mergeKey as a bindMergeField argument",
	);
	assert.ok(
		publish.includes("setTiming"),
		"publish-workflow must document setTiming for open footage slots",
	);

	const setProject = ALL_TOOLS.find((t) => t.name === "editor_set_project");
	const setProjectOps = (
		setProject?.inputSchema?.properties?.op as { enum?: string[] }
	)?.enum;
	assert.ok(
		setProjectOps?.includes("setTiming"),
		"editor_set_project must enumerate setTiming",
	);
	assert.ok(
		setProjectOps?.includes("bindMergeField"),
		"editor_set_project must enumerate bindMergeField",
	);

	assert.ok(
		doc.includes("`worker_llm`"),
		"tool-reference must document worker_llm",
	);
	for (const bundle of [
		"realesrgan",
		"qwen38-27b",
		"qwen3vl-8b",
		"nsfw-384",
		"trellis",
	]) {
		assert.ok(
			doc.includes(bundle),
			`tool-reference must mention prefetch bundle ${bundle}`,
		);
	}
	assert.ok(
		doc.includes("kind") && doc.includes("llm"),
		"tool-reference worker_test must mention kind llm",
	);

	for (const tool of ALL_TOOLS) {
		assert.ok(
			doc.includes(`\`${tool.name}\``),
			`${tool.name} is missing from docs/mcp/tool-reference.md`,
		);
	}
	for (const bundle of PREFETCH_BUNDLES) {
		assert.ok(doc.includes(bundle), `tool-reference must mention prefetch bundle ${bundle}`);
	}
	for (const kind of FLEET_TEST_KINDS) {
		assert.ok(doc.includes(kind), `tool-reference worker_test must mention kind ${kind}`);
	}

	const prefetch = nextStepAfterListExportSources({
		sources: [{}],
		boxReady: false,
		targetWidth: 100,
		targetHeight: 100,
	});
	assert.equal(prefetch?.args.bundle, "realesrgan");
	assert.equal(prefetch?.args.id, undefined);

	const job = ALL_TOOLS.find((t) => t.name === "mcp_job_status");
	assert.match(job?.description ?? "", /6 hours/);
	assert.equal((job?.description ?? "").includes("60 minutes for transcription"), false);

	const loader = readFileSync(join(ROOT, "lib/mcp/markdown-loader.ts"), "utf8");
	assert.match(loader, /queue_qc_render/);
	const workflowSrc = readFileSync(join(ROOT, "lib/mcp/workflow.ts"), "utf8");
	assert.match(workflowSrc, /PUBLISH_AFTER_RUN[\s\S]*queue_qc_render/);
}

console.log("mcp-tool-registry-parity: all assertions passed");
