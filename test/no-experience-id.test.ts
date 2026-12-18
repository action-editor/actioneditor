/**
 * Experience ids came from Whop. No caller supplies one any more and no tool
 * takes one: no schema declares the argument, no handler reads it, nothing
 * between the caller and the tool fills it in, no job row or box payload
 * carries one, and the browser keeps no "experience" marker of its own
 * (2026-11-30): whether someone is signed in is the guest check.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
	appPathFromRoutePath,
	asRoutePath,
	isAppPagePath,
	routePathFromAppPath,
} from "@/lib/experience/app";
import { matchesRoute } from "@/packages/actioneditor-editor/tour/createTour";
import { ALL_TOOLS, listToolDescriptors } from "@/lib/mcp/registry";

const listed = listToolDescriptors({ includeLivestream: true, catalog: "full" });
assert.ok(listed.length > 100, "the full catalogue is listed");
// The registry's own schemas, browser runtime included, not just what tools/list shows.
assert.ok(ALL_TOOLS.length >= listed.length);
for (const t of ALL_TOOLS) {
	const schema = t.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
	assert.ok(!("experienceId" in (schema.properties ?? {})), `${t.name} still declares experienceId`);
	assert.ok(!(schema.required ?? []).includes("experienceId"), `${t.name} still requires experienceId`);
	assert.doesNotMatch(t.description ?? "", /experienceId/, `${t.name} describes experienceId`);
}

// Nothing fills or hides an id on the way to a tool.
const appExperience = readFileSync("lib/experience/app.ts", "utf8");
assert.doesNotMatch(appExperience, /fillExperienceId|withoutExperienceId|withExperienceIdForOldPages|appExperienceId|exp_/, "no id, fill, hide or stamp helper is left");
for (const file of [
	"app/api/mcp/route.ts",
	"app/api/mcp/invoke/route.ts",
	"lib/mcp/invoke-core.ts",
	"app/api/ai-director/tools/route.ts",
	"lib/mcp/registry.ts",
	"lib/ai-director/browser-tools-build.ts",
	"lib/ai-director/tool-catalog.ts",
	"lib/fleet/agent-exec.ts",
	"lib/mcp/types.ts",
]) {
	const src = readFileSync(file, "utf8");
	assert.doesNotMatch(src, /experienceId/, `${file} still handles an experience id`);
}
assert.doesNotMatch(readFileSync("lib/mcp/validate-args.ts", "utf8"), /experience_id/, "no alias maps to an argument no tool has");
// tools/list shows no id anywhere, nested or not, in either catalogue.
for (const catalog of ["full", "guided"] as const) {
	const json = JSON.stringify(listToolDescriptors({ includeLivestream: true, catalog }));
	assert.doesNotMatch(json, /experienceId/, `tools/list (${catalog}) shows experienceId`);
}

// The relay writes job rows in one place, enqueueJob, after the route has
// validated the call; the MCP route (nested and macro steps included),
// /api/mcp/invoke and every tool that queues tab or box work reach it through
// dispatchBrowserJob.
const relay = readFileSync("lib/mcp/relay.ts", "utf8");
assert.equal(relay.match(/\.from\("mcp_jobs"\)\s*\.insert\(/g)?.length, 1, "the relay writes job rows in one place");
const enqueue = relay.slice(relay.indexOf("async function enqueueJob("), relay.indexOf("async function awaitHandoff("));
assert.match(enqueue, /\.from\("mcp_jobs"\)\s*\.insert\(\{[^}]*\bargs,/, "the row enqueueJob writes carries the args as validated");
// /api/mcp/invoke's work is lib/mcp/invoke-core.ts.
for (const file of ["app/api/mcp/route.ts", "lib/mcp/invoke-core.ts"]) {
	const src = readFileSync(file, "utf8");
	assert.match(src, /\bdispatch(BrowserJob|WithinClientWindow)\(/, `${file} queues browser work through the relay`);
	assert.doesNotMatch(src, /\.from\("mcp_jobs"\)\s*\.insert/, `${file} writes a job row of its own`);
}
// No job writer stamps an id onto a row.
for (const file of ["lib/fleet/ops.ts", "lib/pipeline/agent/dispatch.ts", "lib/pipeline/agent/continue-footage.ts", "lib/mcp/relay.ts"]) {
	assert.doesNotMatch(readFileSync(file, "utf8"), /experienceId|ExperienceId/, `${file} stamps an experience id`);
}

// Page addresses carry no id: /app/… is the address, /workspace/… the route.
assert.equal(appPathFromRoutePath("/experiences/exp_old/media"), "/app");
assert.equal(appPathFromRoutePath("/experiences/exp_old"), "/app");
assert.equal(appPathFromRoutePath("/experiences/exp_old/media/"), "/app");
assert.equal(appPathFromRoutePath("/experiences/exp_old/media/editor/abc"), "/app/media/editor/abc");
assert.equal(appPathFromRoutePath("/experiences/exp_old/uploads"), "/app/uploads");
assert.equal(appPathFromRoutePath("/workspace/media"), "/app");
assert.equal(appPathFromRoutePath("/workspace/uploads"), "/app/uploads");
assert.equal(appPathFromRoutePath("/workspaces"), null);
assert.equal(appPathFromRoutePath("/app/uploads"), null);
assert.equal(appPathFromRoutePath("/guest"), null);
assert.equal(routePathFromAppPath("/app"), "/workspace/media");
assert.equal(routePathFromAppPath("/app/"), "/workspace/media");
assert.equal(routePathFromAppPath("/app/media"), "/workspace/media");
assert.equal(routePathFromAppPath("/app/media/editor/abc"), "/workspace/media/editor/abc");
assert.equal(routePathFromAppPath("/apples/activate"), null, "/apples is not /app");
assert.equal(routePathFromAppPath("/api/mcp"), null);
// Round trip: an old address redirects to a form that maps back to the same route.
for (const rest of ["/media/editor/abc", "/uploads", "/social", "/media/billing"]) {
	const app = appPathFromRoutePath(`/experiences/exp_old${rest}`);
	assert.equal(routePathFromAppPath(app as string), `/workspace${rest}`);
}
assert.ok(isAppPagePath("/app/media/editor/abc"));
assert.ok(isAppPagePath("/app"));
assert.ok(isAppPagePath("/workspace/media"));
assert.ok(isAppPagePath("/experiences/exp_old/media"), "an old address is an app page");
assert.ok(!isAppPagePath("/guest"));
assert.ok(!isAppPagePath("/ext/media/editor/abc"));
assert.ok(!isAppPagePath("/apples/activate"));
assert.equal(asRoutePath("/guest"), "/guest");
// The route has no dynamic id segment.
assert.ok(!existsSync("app/(workspace)/experiences"), "the [experienceId] route is back");
assert.ok(!existsSync("src/routes/experiences"), "the [experienceId] route is back");
assert.ok(existsSync("src/routes/workspace/media/index.tsx"));
// Tours are written against the route's shape and still match the /app address.
assert.ok(matchesRoute(["/workspace/media/editor/*"], "/app/media/editor/abc"));
assert.ok(matchesRoute(["/workspace/uploads"], "/app/uploads"));
assert.ok(!matchesRoute(["/workspace/uploads"], "/app/media/editor/abc"));
assert.ok(matchesRoute(["/ext/media/editor/*"], "/ext/media/editor/abc"));

// In-tab tool handlers and the API auth gate never stop for a missing id.
const handlers = readFileSync("packages/actioneditor-editor/services/mcp-relay-handlers.ts", "utf8");
// A call names no experience: the handlers build their context from the app's.
assert.ok(!/args\.experienceId/.test(handlers), "a handler reads args.experienceId");
assert.ok(!/experienceIdOf/.test(handlers), "a handler asks a call for its experience");
assert.match(handlers, /function buildImageRenderContext\(\): MediaEditorContext \{[\s\S]{0,200}return buildFullEditorContext\(\);\s*\}/);
assert.ok(!/throw new Error\("experienceId is required/.test(handlers), "a handler still stops for a missing id");
assert.match(handlers, /if \(!getEditorHost\(\)\.storage\.account\) return GUEST_EDITOR_CONTEXT;/, "a guest's tool call uses the guest editor's context");
// The tab fills none in either, and the page's save, park and session load read none.
const relayClient = readFileSync("packages/actioneditor-editor/services/mcp-relay-client.ts", "utf8");
assert.doesNotMatch(relayClient, /experienceId/, "the relay fills or passes an experience id");
for (const file of [
	"packages/actioneditor-editor/services/save-for-render.ts",
	"packages/actioneditor-editor/services/editor-session-load.ts",
	"packages/actioneditor-editor/services/editor-session-idle.ts",
	"packages/actioneditor-editor/editor/merge-row-actions.ts",
]) {
	const src = readFileSync(file, "utf8");
	assert.doesNotMatch(src, /args\.experienceId|opts\.experienceId|experienceId: string/, `${file} takes an experience id`);
	assert.doesNotMatch(src, /pipeline-configs\?experienceId/, `${file} sends an experience id`);
}
// The browser keeps no experience marker: not in the editor context, the
// stores, the window globals, the worker and /live tokens or the box payloads.
for (const file of [
	"app/(workspace)/workspace/media/media-editor-context.ts",
	"packages/actioneditor-editor/stores/ui-store.ts",
	"packages/actioneditor-editor/stores/merge-data-store.ts",
	"app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx",
	"src/routes/workspace/media/editor/$templateId.tsx",
	"src/routes/ext/media/editor/$templateId.tsx",
	"app/(embeds)/worker/authorize/route.ts",
	"app/(embeds)/live/live-compositor.tsx",
	"lib/mcp/worker-auth.ts",
	"lib/fleet/authorize.ts",
	"lib/fleet/types.ts",
	"lib/fleet/scheduler.ts",
	"app/api/worker/pending/route.ts",
	"packages/actioneditor-editor/editor/generate/controls.tsx",
	"packages/actioneditor-editor/editor/EditorInterface.tsx",
	"packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx",
]) {
	assert.doesNotMatch(readFileSync(file, "utf8"), /experienceId/i, `${file} still carries an experience id`);
}
assert.ok(!existsSync("packages/actioneditor-editor/editor/resolve-editor-experience-id.ts"), "the id resolver is back");

// The old per-install API auth gate (lib/whop-experience-api-auth.ts) is gone.
assert.ok(!existsSync("lib/whop-experience-api-auth.ts"), "the per-install API auth gate is back");

console.log("no-experience-id: ok");
