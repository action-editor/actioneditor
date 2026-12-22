/**
 * Sessions, presence, storage, uploads and the editor's own plumbing take no
 * experience id: the app has one (lib/experience/app.ts). These read the source,
 * because the routes need Supabase and Whop to run.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/** The ways a route reads an id from its request. */
const REQUEST_READS = [
	/searchParams\.get\("experienceId"\)/,
	/body\.experienceId/,
	/form(?:Data)?\.get\("experienceId"\)/,
	/claims\.experienceId/,
];

const ROUTES = [
	"app/api/presence/route.ts",
	"app/api/browser-ai/telemetry/route.ts",
	"app/api/browser-ai/crash-report/route.ts",
	"app/api/editor/shotstack/resolve-upload-target/route.ts",
	"app/api/editor/shotstack/presigned-upload/route.ts",
	"app/api/editor/shotstack/confirm-upload/route.ts",
	"app/api/editor/shotstack/browser-render/route.ts",
	"app/api/editor/shotstack-templates/route.ts",
	"app/api/editor/shotstack-templates/[id]/route.ts",
	"app/api/editor/shotstack-templates/[id]/clone/route.ts",
	"app/api/editor/shotstack-templates/[id]/thumbnail/route.ts",
	"app/api/editor/shotstack-templates/upload-image/route.ts",
	"app/api/editor/shotstack-templates/upload-video/route.ts",
	"app/api/editor/image-to-template/route.ts",
	"app/api/templates/migrate-asset-url/route.ts",
	"app/api/editor/gate-image/route.ts",
	"app/api/editor/sessions/route.ts",
	"app/api/editor/export/offload/route.ts",
	"app/api/source-transcribe/offload/route.ts",
	"app/api/clip-ideas/offload/route.ts",
	"app/api/mcp/jobs/route.ts",
	"app/api/recorder/token/route.ts",
	"app/api/recorder/complete/route.ts",
	"app/api/user/experience-members/route.ts",
];

test("the session, upload and template routes read no experience id from the request", () => {
	for (const route of ROUTES) {
		const src = read(route);
		for (const pattern of REQUEST_READS) {
			assert.ok(!pattern.test(src), `${route} reads an experience id (${pattern})`);
		}
	}
	// A missing id is no longer a 400 on the template and upload routes.
	for (const route of ROUTES) {
		assert.ok(!read(route).includes("experienceId query parameter is required"), `${route} still requires one`);
	}
});

test("nothing writes or reads experience_id on the session, presence and storage tables", () => {
	for (const file of [
		"app/api/presence/route.ts",
		"app/api/browser-ai/telemetry/route.ts",
		"app/api/browser-ai/crash-report/route.ts",
		"lib/storage/object-ledger.ts",
		"lib/upload/link-ledger.ts",
		"lib/upload/presigned.ts",
		"lib/mcp/editor-session.ts",
	]) {
		assert.ok(!/experience_id/.test(read(file)), `${file} still touches experience_id`);
	}
	// The box's pending list reads no session column and asks for no user's experience.
	const pending = read("app/api/worker/pending/route.ts");
	assert.ok(!/experience_id/.test(pending), "the pending route reads editor_sessions.experience_id");
	assert.ok(!/getActiveExperienceForUser/.test(pending));
	assert.ok(!/mintAuthorizeUrl\(\{[^}]*experienceId/.test(pending), "a /worker token carries no experience");
	const relay = read("lib/mcp/relay.ts");
	// Nobody asks for a user's experience any more (it was the newest device_sessions row).
	assert.ok(!/getActiveExperienceForUser/.test(relay));
	assert.ok(!/\.select\("experience_id/.test(relay), "the relay reads no experience_id column");
});

test("the editor's MCP tools ask for no experience id", () => {
	assert.ok(!/experienceId/.test(readSource("lib/mcp/tools/editor.ts")));
});

test("box pages are opened without an experience, and old addresses are ignored", () => {
	assert.ok(!/experienceId/.test(read("lib/mcp/salad-trigger.ts")));
	assert.ok(!/experienceId/.test(read("lib/fleet/claim-v2.ts")));
	assert.ok(!/experienceId/.test(read("lib/fleet/ops.ts")));
	const page = read("src/routes/worker/index.tsx");
	assert.ok(!/search\.experienceId/.test(page), "/worker reads no experience from its address");
	// Nor hands one to its parts: the page's saves, parks and loads take none.
	assert.ok(!/experienceId/.test(page), "/worker passes an experience id");
	assert.ok(!/experienceId/.test(read("app/(embeds)/worker/worker-boot.tsx")), "the box page's boot takes an experience id");
	assert.ok(!/pipeline-configs\?experienceId/.test(read("app/(embeds)/worker/worker-planner-mount.tsx")));
	assert.ok(!/experienceId/.test(read("app/(workspace)/workspace/media/editor-session/editor-session-boot.tsx").replace(/\[experienceId\]/g, "")));
	// The /live compositor loads its template with no id, and its token carries none.
	const live = read("app/(embeds)/live/live-compositor.tsx");
	assert.ok(!/experienceId/.test(live));
	assert.match(live, /if \(props\.templateId\) \{/);
	assert.ok(!/experienceId/.test(read("app/(embeds)/worker/authorize/route.ts")));
	assert.ok(!/experienceId/.test(read("lib/livestream/worker.ts")));
});

test("the tab sends no experience id to these routes and keeps none of its own", () => {
	assert.ok(!existsSync(join(process.cwd(), "lib/presence-experience.ts")), "the tab-global presence id is gone");
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(!/relayExperienceId/.test(client));
	assert.match(client, /export function startMcpRelay\(userId: string\): void \{/);
	// Nor fills one into a job: no handler reads it.
	assert.ok(!/experienceId/.test(client), "the relay fills or passes an experience id");
	const mount = read("app/(workspace)/workspace/mcp-relay-mount.tsx");
	assert.ok(!/experienceId/.test(mount.replace(/@\/app\/\(workspace\)\/workspace/g, "")));
	for (const file of [
		"src/routes/workspace/media/editor/$templateId.tsx",
		"src/routes/ext/media/editor/$templateId.tsx",
		"packages/actioneditor-editor/editor/generate/controls.tsx",
		"packages/actioneditor-editor/tour/TourHub.tsx",
		"packages/actioneditor-editor/editor/inspector/presenter-context.ts",
		"packages/actioneditor-editor/services/rename-merge-field.ts",
		"packages/actioneditor-editor/editor/image-to-template-run.ts",
	]) {
		const src = read(file);
		assert.ok(!/shotstack-templates[^`"]*\?experienceId=/.test(src), `${file} puts an id on a template URL`);
		assert.ok(!src.includes("const query = `experienceId=${"), `${file} builds a templates query with an id`);
	}
	assert.ok(!read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx").includes("migrate-asset-url?experienceId"));
	// Upload bodies drop the id the context still carries for other code.
	assert.ok(!read("lib/editor/export-bridge.ts").includes("...context.browserRenderFields"));
	assert.ok(!read("lib/editor/service-bridge.ts").includes("...context.browserRenderFields"));
	assert.ok(!/experienceId: opts\.experienceId/.test(read("packages/actioneditor-editor/services/editor-tabs.ts")));
	assert.ok(!/experienceId: context\.browserRenderFields/.test(readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts")));
	assert.ok(!/experienceId/.test(read("app/api/editor/gate-image/route.ts").replace(/\/\/.*$/gm, "")));
});

test("an in-tab tool call never asks for an experience id", () => {
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	// The Director turns a "required" error into a question for the user.
	assert.ok(!/experienceId and \w+ (?:is|are) required/.test(handlers), "a check names the id as missing");
	assert.ok(!/experienceIdOf|args\.experienceId/.test(handlers), "a handler asks a call for its experience");
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(!ops.includes("Pass experienceId"));
	assert.ok(!/str\(args\.experienceId\)/.test(ops));
});

test("the Director's tool schemas show no experience id", async () => {
	const { buildDirectorBrowserTools } = await import("../lib/ai-director/browser-tools-build");
	const { directorToolSchemaText } = await import("../lib/ai-director/tool-catalog");
	const tools = buildDirectorBrowserTools().tools;
	assert.ok(tools.length > 0);
	const shown = tools.filter((t) => JSON.stringify(t.inputSchema).includes("experienceId")).map((t) => t.name);
	assert.deepEqual(shown, [], "the guest tab's tool list shows an experience id");
	// No schema has the field any more, so nothing hides it on the way to the Director.
	for (const name of ["template_author", "generate_social_meta", "set_build_tour", "queue_render_frames"]) {
		const text = directorToolSchemaText(name);
		assert.ok(text, `${name} is in the catalog`);
		assert.ok(!text.includes("experienceId"), `${name}'s fields name the id`);
	}
	assert.match(read("app/api/ai-director/tools/route.ts"), /inputSchema: getTool\(name\)\?\.inputSchema \?\? null/);
});
