/**
 * Door two of motion graphics: the MCP tools (lib/mcp/tools/motion-graphics.ts),
 * the graphic family of template_component_list / insert, their relay
 * handlers, the skill doc, and the Director allow-lists.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { SCHEMA_SQL, schemaColumn, schemaColumns, schemaIndex } from "./helpers/schema-sql";


const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NEW_TOOLS = {
	editor_set_motion: "browser",
	editor_set_look: "browser",
	editor_graphics_contact_sheet: "browser",
	template_component_save: "browser",
	template_component_put: "server",
	template_component_share: "server",
} as const;

const LONG_RUNNING = ["editor_graphics_contact_sheet"];

/** Auto graphics is off for now and the Director's graphics card is gone: these are not MCP tools and have no relay handler. */
const REMOVED_TOOLS = ["editor_graphics_plan", "editor_apply_graphics", "graphic_priors"];

/** A chainable, awaitable Supabase stub that answers every query with `rows`. */
function fakeSupabase(rows: unknown[] = []) {
	const query = (): Promise<{ data: unknown; error: null }> => {
		const chain = Promise.resolve({ data: rows, error: null }) as Promise<{ data: unknown; error: null }> &
			Record<string, unknown>;
		for (const m of ["select", "eq", "neq", "order", "insert", "update", "delete", "limit", "in"]) chain[m] = query;
		chain.maybeSingle = async () => ({ data: null, error: null });
		chain.single = async () => ({ data: rows[0] ?? null, error: null });
		return chain;
	};
	return { from: query } as never;
}

test("the motion graphics tools are registered with the right runtimes and object-rooted output schemas", async () => {
	const { ALL_TOOLS, getTool, BROWSER_TOOL_NAMES } = await import("../lib/mcp/registry");
	const { motionGraphicsTools } = await import("../lib/mcp/tools/motion-graphics");
	assert.equal(motionGraphicsTools.length, Object.keys(NEW_TOOLS).length);
	for (const [name, runtime] of Object.entries(NEW_TOOLS)) {
		const tool = getTool(name);
		assert.ok(tool, `${name} is in the registry`);
		assert.equal(tool.runtime, runtime, `${name} runtime`);
		assert.equal(tool.inputSchema.type, "object");
		assert.ok(tool.outputSchema, `${name} declares an outputSchema`);
		assert.equal(tool.outputSchema.type, "object", `${name} outputSchema root is an object`);
		assert.notEqual(tool.inputSchema.additionalProperties, false, `${name} input stays permissive`);
		assert.ok(tool.description.length <= 240, `${name} description is tight (${tool.description.length})`);
		assert.equal(BROWSER_TOOL_NAMES.has(name), runtime === "browser");
		if (runtime === "server") assert.equal(typeof tool.handler, "function");
		else assert.equal(tool.handler, undefined);
	}
	assert.equal(new Set(ALL_TOOLS.map((t) => t.name)).size, ALL_TOOLS.length, "no duplicate names");
});

test("long-running graphics tools are marked and labelled for the status bar", async () => {
	const { getTool } = await import("../lib/mcp/registry");
	const { MCP_JOB_TOOL_LABELS } = await import("../lib/mcp/job-labels");
	for (const name of LONG_RUNNING) {
		assert.equal(getTool(name)?.longRunning, true, `${name} is long-running`);
		assert.ok(MCP_JOB_TOOL_LABELS[name], `${name} has a job label`);
	}
	for (const name of ["editor_set_motion", "editor_set_look", "template_component_save"]) {
		assert.notEqual(getTool(name)?.longRunning, true, `${name} answers inline`);
	}
});

test("template_component_list { family: 'graphic' } returns the catalog with motionKnobs", async () => {
	const { templateComponentTools } = await import("../lib/mcp/tools/template-components");
	const { GRAPHIC_KIND_DEFS, GRAPHIC_MOTION_KNOBS } = await import("../lib/template/components/graphics-catalog");
	const list = templateComponentTools.find((t) => t.name === "template_component_list");
	assert.ok(list?.handler);
	const ctx = { userId: "u1", supabase: fakeSupabase([]) };
	const family = (list.inputSchema.properties?.family as { enum?: string[] })?.enum;
	assert.deepEqual(family, ["scene", "graphic"]);

	const on = (await list.handler({ family: "graphic" }, ctx)) as {
		kinds: Array<{ slug: string; group?: string; defaultMotion?: unknown; defaultSeconds?: number; minGapSec?: number }>;
		motionKnobs: Record<string, readonly string[]>;
		note?: string;
	};
	assert.equal(on.kinds.length, GRAPHIC_KIND_DEFS.length);
	assert.equal(on.note, undefined);
	assert.deepEqual(on.motionKnobs, GRAPHIC_MOTION_KNOBS);
	const floating = on.kinds.find((k) => k.slug === "floating_clip");
	assert.ok(floating);
	assert.equal(floating.group, "media");
	assert.deepEqual(floating.defaultMotion, GRAPHIC_KIND_DEFS.find((k) => k.slug === "floating_clip")?.defaultMotion);
	assert.equal(typeof floating.defaultSeconds, "number");
	assert.equal(typeof floating.minGapSec, "number");
	const swap = on.kinds.find((k) => k.slug === "media_swap") as { options?: unknown[] };
	assert.ok(Array.isArray(swap.options) && swap.options.length === 1, "kind options ride along");
	assert.ok(!("motionDefaults" in floating), "graphic kinds are compacted, not scene kinds");

	// Without family the scene catalog comes back as before; the user_graphic
	// anchor kind and graphic rows never leak into it.
	const scene = (await list.handler({}, ctx)) as { kinds: Array<{ slug: string }>; motionKnobs?: unknown };
	assert.ok(scene.kinds.some((k) => k.slug === "title_bullets"));
	assert.ok(!scene.kinds.some((k) => k.slug === "user_graphic"));
	assert.ok(!scene.kinds.some((k) => k.slug === "floating_clip"));
	assert.equal(scene.motionKnobs, undefined);
});

test("template_component_put validates the kind", async () => {
	const { getTool } = await import("../lib/mcp/registry");
	const put = getTool("template_component_put");
	assert.ok(put?.handler);
	const ctx = { userId: "u1", supabase: fakeSupabase([]) };
	await assert.rejects(put.handler({ kind: { slug: "floating_clip" } }, ctx), /user_/);
});

test("template_component_insert takes graphic kinds (motion knobs + durationSec) and routes them to insertGraphic", async () => {
	const { isGraphicKind } = await import("../lib/template/components/graphics-catalog");
	const { getKind } = await import("../lib/template/components/catalog");
	assert.equal(isGraphicKind("floating_clip"), true);
	assert.equal(isGraphicKind("keyword_pop"), true);
	assert.equal(isGraphicKind("title_bullets"), false);
	assert.equal(isGraphicKind("user_abc"), false);
	assert.ok(getKind("floating_clip"), "the shared catalog resolves graphic kinds too");

	const { getTool } = await import("../lib/mcp/registry");
	const insert = getTool("template_component_insert");
	assert.ok(insert);
	const props = insert.inputSchema.properties as Record<string, unknown>;
	assert.ok(props.durationSec, "durationSec is accepted");
	assert.ok(props.motion, "motion is accepted");
	const out = insert.outputSchema as { anyOf: Array<{ properties?: Record<string, unknown> }> };
	assert.ok(out.anyOf[0].properties?.clipIds, "the result carries clipIds");

	const relay = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	const handler = relay.slice(relay.indexOf("const templateComponentInsert"), relay.indexOf("const editorSetMotion:"));
	assert.ok(handler.indexOf("isGraphicKind(kind)") < handler.indexOf("insertTemplateComponent("), "graphic kinds are routed first");
	assert.match(handler, /editor\/motion\/insert-graphic/);
	assert.match(handler, /durationSec/);
	assert.match(handler, /getEditorHost\(\)\.libraries\.account/, "a guest is refused scene kinds, not graphic kinds");
});

test("every new browser tool has a relay handler that reaches the editor contract", async () => {
	const relay = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	const map = relay.slice(relay.indexOf("export const defaultMcpRelayHandlers"));
	for (const [name, runtime] of Object.entries(NEW_TOOLS)) {
		if (runtime !== "browser") continue;
		assert.match(map, new RegExp(`^\\s*${name}:`, "m"), `${name} is in the handler map`);
	}
	for (const contract of [
		"editor/motion/apply-motion",
		"editor/motion/contact-sheet",
		"editor/motion/save-user-kind",
	]) {
		assert.ok(relay.includes(contract), `relay imports ${contract}`);
	}
	assert.match(relay, /applyMotionToClip\(clipId, motion/);
	assert.match(relay, /setProjectLook\(args\.look, \{ recompile: args\.recompile !== false \}\)/);
	for (const name of REMOVED_TOOLS) {
		assert.doesNotMatch(map, new RegExp(`^\\s*${name}:`, "m"), `${name} has no relay handler`);
	}
});

test("the contact sheet picks midpoints and tiles 8 per row", async () => {
	const { suggestionFrames, timelineFrames, tileLayout, CONTACT_SHEET_TILE_WIDTH } = await import(
		"../packages/actioneditor-editor/editor/motion/contact-sheet"
	);
	assert.equal(CONTACT_SHEET_TILE_WIDTH, 320);
	const frames = suggestionFrames([
		{ atSec: 10, durationSec: 4, kind: "floating_clip", values: {}, source: "model" },
		{ atSec: 2, kind: "keyword_pop", values: { TEXT: "Free" }, source: "keyword", beatText: "free shipping" },
	]);
	assert.deepEqual(
		frames.map((f) => f.time),
		[2.9, 12],
		"sorted by time; a missing duration uses the kind's default (keyword_pop 1.8 s)",
	);
	assert.equal(frames[0].label, "free shipping");
	const tl = timelineFrames([
		{ id: "a", startTime: 0, duration: 4, motion: { enter: "pop" } },
		{ id: "b", startTime: 5, duration: 2, motion: null },
		{ id: "c", startTime: 8, duration: 3, motion: "custom", kind: "text" },
	]);
	assert.deepEqual(tl.map((f) => f.clipId), ["a", "c"], "untouched clips are skipped, custom ones are kept");
	assert.deepEqual(tileLayout(0), { cols: 0, rows: 0 });
	assert.deepEqual(tileLayout(3), { cols: 3, rows: 1 });
	assert.deepEqual(tileLayout(8), { cols: 8, rows: 1 });
	assert.deepEqual(tileLayout(9), { cols: 8, rows: 2 });
	assert.deepEqual(tileLayout(17), { cols: 8, rows: 3 });
});

test("the removed Auto graphics tools are not declared; the rest get a next step", async () => {
	const { enrichToolResult } = await import("../lib/mcp/workflow");
	const { ALL_TOOLS } = await import("../lib/mcp/registry");
	for (const tool of REMOVED_TOOLS) {
		assert.ok(!ALL_TOOLS.some((t) => t.name === tool), `${tool} is not declared`);
	}
	for (const tool of ["editor_set_motion", "editor_set_look", "editor_graphics_contact_sheet"]) {
		assert.ok(enrichToolResult(tool, { ok: true }).nextStep, `${tool} gets a next step`);
	}
});

test("the skill doc is registered, the server instructions point at it, and the Director may pick the tools", async () => {
	const { MCP_DOCS, MCP_DOC_SLUGS, readMcpDocMarkdown } = await import("../lib/mcp/markdown-loader");
	assert.ok((MCP_DOC_SLUGS as readonly string[]).includes("motion-graphics"));
	const doc = MCP_DOCS.find((d) => d.slug === "motion-graphics");
	assert.ok(doc);
	assert.equal(doc.resourceUri, "action-editor://skills/motion-graphics");
	assert.ok(existsSync(new URL("../docs/mcp/motion-graphics.md", import.meta.url)));
	const md = readMcpDocMarkdown("motion-graphics");
	assert.match(md, /a kind plus a few enum knobs; geometry lives in the recipe/i);
	assert.match(md, /0\.78/, "the caption band rule");
	for (const name of REMOVED_TOOLS) assert.ok(!md.includes(name), `the skill doc no longer names ${name}`);
	assert.match(md, /editor_graphics_contact_sheet/);
	assert.match(md, /ec\.guest\.graphics/);
	for (const slug of ["floating_clip", "media_swap", "before_after", "converge", "custom_lottie", "keyword_pop"]) {
		assert.ok(md.includes(`\`${slug}\``), `${slug} is in the kind tables`);
	}

	const route = src("app/api/mcp/route.ts");
	assert.ok(
		/action-editor:\/\/skills\/motion-graphics before editor_set_motion or a graphic insert/.test(route),
		"the server instructions point at the motion-graphics skill before those tools",
	);

	const { BROWSER_TOOL_ALLOW_LIST, GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	const { GUEST_UNAVAILABLE_TOOLS } = await import("../lib/ai-director/guest-tools");
	for (const name of ["editor_set_motion", "template_component_insert"]) {
		assert.ok((BROWSER_TOOL_ALLOW_LIST as readonly string[]).includes(name), `${name} in the account allow-list`);
		assert.ok((GUEST_TOOL_ALLOW_LIST as readonly string[]).includes(name), `${name} in the guest allow-list`);
	}
	for (const name of REMOVED_TOOLS) {
		assert.ok(!(BROWSER_TOOL_ALLOW_LIST as readonly string[]).includes(name), `${name} not in the account allow-list`);
		assert.ok(!(GUEST_TOOL_ALLOW_LIST as readonly string[]).includes(name), `${name} not in the guest allow-list`);
	}
	assert.ok(!GUEST_UNAVAILABLE_TOOLS.has("template_component_insert"), "a guest can insert graphic kinds");
	for (const name of ["template_component_put", "template_component_share"]) {
		assert.ok(GUEST_UNAVAILABLE_TOOLS.has(name), `${name} needs an account`);
	}

	const reference = src("docs/mcp/tool-reference.md");
	const overview = src("docs/mcp/overview.md");
	for (const name of Object.keys(NEW_TOOLS)) assert.ok(reference.includes(`\`${name}\``), `${name} in tool-reference`);
	for (const name of LONG_RUNNING) assert.ok(overview.includes(name), `${name} in overview`);
	assert.match(src("docs/mcp/template-components.md"), /skills\/motion-graphics/);
});

test("the schema has the user kind columns and the anchor kind", () => {
	const columns = schemaColumns("template_components");
	for (const col of ["owner_id", "shared_with", "preview_url", "default_motion", "family", "kind_def"]) {
		assert.ok(columns.includes(col), `template_components.${col}`);
	}
	assert.equal(schemaColumn("template_components", "family"), `"family" "text" DEFAULT 'scene'::"text" NOT NULL`);
	// The anchor kind is a reference row of template_component_kinds.
	assert.match(SCHEMA_SQL, /^\t\('user_graphic', 'My graphic', /m);
	assert.match(
		schemaIndex("template_components_user_kind_ratio_uidx"),
		/^CREATE UNIQUE INDEX [^\n]* \("user_id", "kind_slug", "ratio"\) WHERE \(\("user_id" IS NOT NULL\) AND \("family" = 'scene'::"text"\)\);$/,
		"scene variants keep one row per kind × ratio",
	);
});
