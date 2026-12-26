/**
 * Pictures and scenes made by a job (packages/actioneditor-editor/services/ai-recipe-jobs.ts): which
 * recipes wait on one, and that every way a project is read, rendered or saved looks for finished
 * ones first. What landing does is proven in a browser: test/browser/ai-recipe-jobs.spec.ts.
 */
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LANDS_ON_CLIP_ARG } from "../lib/mcp/workflow";
import type { AiRecipes } from "../packages/actioneditor-editor/editor/ai-scene-ext";
import { recipesWaitingOnAJob } from "../packages/actioneditor-editor/services/ai-recipe-jobs";
import { callRoute, type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "ai-recipe-jobs-test-secret";

const EDITOR = "packages/actioneditor-editor";
const read = (p: string) => readFileSync(`${EDITOR}/${p}`, "utf8");
/** The text of one function, up to the next one at the same level. */
const body = (source: string, start: string) => {
	const from = source.indexOf(start);
	assert.ok(from >= 0, `${start} not found`);
	const end = source.indexOf("\n}\n", from);
	return source.slice(from, end);
};

test("a picture or scene waits on the job it names, and a scene's part on the one before it", () => {
	const recipes = {
		aiImages: {
			waits: { mode: "t2i", prompt: "a", status: "pending", jobId: "j1" },
			// Made in this tab or on the person's own GPU machine: the code making it lands it.
			here: { mode: "t2i", prompt: "b", status: "pending" },
			ready: { mode: "t2i", prompt: "c", status: "done" },
			failed: { mode: "t2i", prompt: "d", status: "error", jobId: "j0" },
		},
		aiScenes: {
			made: {
				sourceGenerationId: "g1",
				segments: [
					{ clipId: "h1", status: "done" },
					{ clipId: "h2", status: "pending", jobId: "j2" },
					{ clipId: "h3", status: "pending" },
				],
			},
			// The part before it is done: the server starts this one, and the generation names its job.
			due: {
				mode: "i2v",
				sourceGenerationId: "g2",
				segments: [
					{ clipId: "d1", status: "done" },
					{ clipId: "d2", status: "pending" },
					{ clipId: "d3", status: "pending" },
				],
			},
			// Behind a part that failed nothing starts, and one drawn in this tab has no job.
			stopped: { mode: "i2v", sourceGenerationId: "g3", segments: [{ clipId: "s1", status: "error" }, { clipId: "s2", status: "pending" }] },
			drawn: { mode: "local", sourceGenerationId: "g4", segments: [{ clipId: "l1", status: "done" }, { clipId: "l2", status: "pending" }] },
			local: { segments: [{ clipId: "h4", status: "pending", jobId: "j4" }] },
		},
	} as unknown as Pick<AiRecipes, "aiImages" | "aiScenes">;
	assert.deepEqual(recipesWaitingOnAJob(recipes), [
		{ clipId: "waits", jobId: "j1", sceneId: null },
		{ clipId: "h2", jobId: "j2", sceneId: "made" },
		{ clipId: "d2", jobId: null, sceneId: "due" },
	]);
	assert.deepEqual(recipesWaitingOnAJob({ aiImages: {}, aiScenes: {} }), []);
});

test("a project is brought up to date before it is opened, read, rendered or saved", () => {
	const relay = read("services/mcp-relay-client.ts");
	assert.match(relay, /if \(jobSessionId\(job\.args\) && job\.tool !== "editor_begin" && job\.tool !== "editor_open"\) \{\n\t\t\tawait \(await import\("\.\/ai-recipe-jobs"\)\)\.landFinishedAiRecipes\(\);/);
	assert.match(body(read("services/editor-session-load.ts"), "export async function loadSessionTemplate("), /noteSessionMatchesTemplate\(\);\n\tawait landRecipesOfOpenedProject\(\);/);
	assert.match(body(read("services/mcp-editor-ops/lifecycle.ts"), "export async function editorOpen("), /landRecipesOfOpenedProject\(\)/);
	// A render or a Generate run of a template loads it from its save.
	for (const [file, start] of [
		["services/mcp-relay-handlers.ts", "async function loadTemplateForRender("],
		["editor/generate/use-generate-run.ts", "hydrateProjectMediaBlobs({ onProgress: onPhase });"],
	] as const) {
		assert.match(body(read(file), start), /landFinishedAiRecipes\(\)/, file);
	}
});

test("whatever starts a picture or a scene follows it from there on", () => {
	assert.match(body(read("services/ai-scene-generate.ts"), "export async function generateAiSceneHop("), /finally \{[\s\S]*watchAiRecipes\(\)/);
	assert.match(body(read("services/mcp-editor-ops/ai-recipes.ts"), "export async function editorAiImage("), /status: "pending", jobId: json\.jobId \}\);\n\t+\(await import\("\.\.\/ai-recipe-jobs"\)\)\.watchAiRecipes\(\);/);
	assert.match(read("editor/inspector/AiImageInspectorSection.tsx"), /status: "pending", jobId: json\.jobId \}\);\n[^\n]*\n\t+watchAiRecipes\(\);/);
	// The editor on screen follows what an opened project was waiting for.
	assert.match(read("editor/EditorInterface.tsx"), /<AiRecipeWatcher \/>/);
	assert.match(read("editor/AiRecipeWatcher.tsx"), /if \(projectId && waits\) watchAiRecipes\(\);/);
});

test("the job of a picture made for a clip carries that it lands there, and any other does not", async () => {
	const { POST } = await import("../app/api/ai-content/generate-image/route");
	for (const landsOnClip of [true, undefined]) {
		const tables: Record<string, DbRow[]> = {
			users: [{ id: "user-ana", has_upgraded: true }],
			user_entitlements: [{ user_id: "user-ana", features: ["comfy", "cloud_compute"], permanent_features: [], max_storage_bytes: 1, storage_pool_owner_id: null }],
			mcp_jobs: [],
		};
		restDatabase(tables);
		const answer = callRoute(POST, "/api/ai-content/generate-image", { userId: "user-ana", method: "POST", body: { prompt: "a red door", landsOnClip } });
		for (let i = 0; i < 2000 && tables.mcp_jobs.length === 0; i++) await new Promise((done) => setTimeout(done, 5));
		const [job] = tables.mcp_jobs;
		assert.equal((job.args as DbRow)[LANDS_ON_CLIP_ARG], landsOnClip);
		// Its end, so that the route answers.
		Object.assign(job, { status: "error", error: "prompt is required" });
		assert.match(JSON.stringify((await answer).json), /prompt is required/);
	}
});
