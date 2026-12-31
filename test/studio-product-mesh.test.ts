/**
 * A product's 3D model from a photo on the person's own Hugging Face: the object panel's button and
 * the editor's AI run it from the tab, and a call through our server is held for a tab of theirs
 * when "Where work runs" → Product 3D says Hugging Face.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { schemaFunction } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("the row and the studio take a product model on Hugging Face", async () => {
	const { ROW_RUNNERS } = await import("../lib/compute/work-routes");
	const { hfStudioRunsKind } = await import("../lib/compute/hf-studio");
	const { runOnPicksFor } = await import("../lib/mcp/run-on-arg");
	assert.deepEqual(ROW_RUNNERS.mesh, ["desktop", "huggingface", "site"]);
	assert.equal(hfStudioRunsKind("product_mesh"), true);
	assert.ok(runOnPicksFor("editor_generate_product_mesh", { image: "https://x.test/p.png" }).includes("hf"));
	// Our studio route sends the Space's own kind name.
	assert.match(read("app/api/compute/huggingface/studio/route.ts"), /"object_bake", "product_mesh", "voice"\]\)/);
	assert.match(read("workers/zerogpu-studio/app.py"), /if kind == "product_mesh":/);
});

test("where a model asked for through our server runs", async () => {
	const { pickMeshRunner } = await import("../lib/object/mesh-route");
	const up = { boxes: true, desktop: false, hfConnected: true };
	const none = { boxes: false, desktop: false, hfConnected: true };
	// A call's own pick: Hugging Face is the tab; any other is the relay's.
	assert.equal(pickMeshRunner({ runOn: "hf", rowSet: false, order: [], ...up }), "tab");
	assert.equal(pickMeshRunner({ runOn: "cloud", rowSet: true, order: ["huggingface"], ...none }), "box");
	assert.equal(pickMeshRunner({ runOn: "desktop", rowSet: true, order: ["huggingface"], ...none }), "box");
	// A row never set: a box or the desktop app when one can take it; else the person's tab when
	// Hugging Face is connected; else the relay, as before.
	assert.equal(pickMeshRunner({ rowSet: false, order: ["desktop", "huggingface", "site"], ...up }), "box");
	assert.equal(pickMeshRunner({ rowSet: false, order: ["desktop", "huggingface", "site"], boxes: false, desktop: true, hfConnected: true }), "box");
	assert.equal(pickMeshRunner({ rowSet: false, order: ["desktop", "huggingface", "site"], ...none }), "tab");
	assert.equal(pickMeshRunner({ rowSet: false, order: ["desktop", "huggingface", "site"], boxes: false, desktop: false, hfConnected: false }), "box");
	// The row's order.
	assert.equal(pickMeshRunner({ rowSet: true, order: ["huggingface", "site"], ...up }), "tab");
	assert.equal(pickMeshRunner({ rowSet: true, order: ["site", "huggingface"], ...up }), "box");
	assert.equal(pickMeshRunner({ rowSet: true, order: ["site", "huggingface"], ...none }), "tab");
	assert.equal(pickMeshRunner({ rowSet: true, order: ["desktop", "huggingface", "site"], boxes: true, desktop: true, hfConnected: true }), "box");
	// A row the person set to Hugging Face is their permission, connected on this account or only in a browser.
	assert.equal(pickMeshRunner({ rowSet: true, order: ["huggingface", "site"], boxes: true, desktop: false, hfConnected: false }), "tab");
	assert.equal(pickMeshRunner({ rowSet: true, order: ["desktop", "huggingface", "site"], ...up }), "tab");
	assert.equal(pickMeshRunner({ rowSet: true, order: ["desktop", "site"], ...none }), "none");
	assert.equal(pickMeshRunner({ rowSet: true, order: ["site"], ...none }), "none");
});

test("the held job is tab-only, carries no box stamps, and the tab has its handler", async () => {
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	const { heldMeshArgs, MESH_TAB_STAMPS, STUDIO_PRODUCT_MESH_TOOL } = await import("../lib/object/mesh-route");
	const held = heldMeshArgs({ image: "https://x.test/p.png", objectId: "o1", __cloudGpu: true, __ownMachines: ["desktop"], __workerOnly: true, preferContainer: true });
	assert.deepEqual(held, { image: "https://x.test/p.png", objectId: "o1", ...MESH_TAB_STAMPS });
	assert.deepEqual(runnerKindsFor(STUDIO_PRODUCT_MESH_TOOL, held), ["tab"]);
	// No lane names it: the SQL twin's default arm (tab only) is the same.
	assert.ok(!schemaFunction("mcp_job_runner_kinds_for").includes(STUDIO_PRODUCT_MESH_TOOL));
	assert.match(read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"), /studio_product_mesh: studioProductMesh,/);
	assert.match(read("packages/actioneditor-editor/services/hf-studio-3d-tools.ts"), /tool === "studio_product_mesh"\) return meshOnHuggingFace\(args, \{ \.\.\.opts, held: true, beside: studioJobRunsBeside\(tool, args\) \}\)/);
	// It counts as a model in flight for its object, and a repeat with the same key finds it.
	assert.match(read("lib/object/blender.ts"), /"object_generate_mesh",\n[^\n]*\n\tSTUDIO_PRODUCT_MESH_TOOL,/);
	assert.match(read("lib/mcp/idempotency.ts"), /editor_generate_product_mesh: "studio_product_mesh"/);
	// The photo is still checked before anything is built from it.
	const { trainingInputRefs } = await import("../lib/mcp/training-inputs");
	assert.deepEqual(trainingInputRefs(STUDIO_PRODUCT_MESH_TOOL, { image: "https://x.test/p.png" }), trainingInputRefs("editor_generate_product_mesh", { image: "https://x.test/p.png" }));
});

test("the server: the editor's button never goes back to a tab; an agent's call follows the row", () => {
	const route = read("app/api/objects/generate-mesh/route.ts");
	assert.match(route, /body\.op === "tab"[\s\S]*startObjectMeshInTab\([\s\S]*body\.op === "attach"[\s\S]*attachObjectMeshFromTab\([\s\S]*noTab: true/);
	const start = read("lib/object/generate-mesh.ts");
	// The tab's steps check the folder and the photo before the object row is made.
	assert.match(start, /export async function startObjectMeshInTab[\s\S]*requireModelFolder\(opts\.userId\)[\s\S]*refuseExcludedToolInputs\([\s\S]*ensureMeshDestinationObject\(/);
	assert.match(start, /const runner = opts\.noTab \? "box" : await productMeshRunner\(/);
	assert.match(start, /if \(runner === "tab"\) \{[\s\S]*tool: STUDIO_PRODUCT_MESH_TOOL[\s\S]*\}\n\tawait assertProductMeshReady\(\{ clearGlass, userId: opts\.userId \}\);/);
	assert.match(start, /meshRouted: true/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /opts\.tool === "editor_generate_product_mesh" && opts\.meshRouted !== true/);
	assert.match(read("lib/mcp/tools/avatars.ts"), /idempotencyKey: idempotencyKeyOf\(args\),\n\t+runOn: args\.__runOn,/);
});

test("attach refuses a model that is not a file in the person's own folder", async () => {
	const { attachObjectMeshFromTab } = await import("../lib/object/generate-mesh");
	await assert.rejects(attachObjectMeshFromTab({ userId: "u1", objectId: "o1", glbUrl: "https://example.com/model.glb" }), /folder of your own storage/);
	await assert.rejects(attachObjectMeshFromTab({ userId: "u1", objectId: "", glbUrl: "x" }), /objectId is required/);
});

test("the tab: the Space makes it, the model is saved to the person's folder, then filed", () => {
	const mesh = read("packages/actioneditor-editor/services/hf-studio-mesh.ts");
	assert.match(mesh, /op: "tab"[\s\S]*openStudioSession\([\s\S]*kind: "product_mesh"[\s\S]*saveModelFromTab\([\s\S]*op: "attach"/);
	assert.match(mesh, /params: \{ image: source, clear_glass: clearGlass, budget: STUDIO_MESH_BUDGET \}/);
	// A photo kept in this browser is sent to the Space; its model stays in this browser.
	assert.match(mesh, /source\.startsWith\("local:\/\/"\) \? await loadLibraryMedia\(source\)/);
	assert.match(mesh, /\? await saveLibraryMedia\(/);
	const lib = read("packages/actioneditor-editor/services/local-library.ts");
	assert.match(lib, /tabStep && \(!account \|\| isLocalObjectId\(body\.objectId\) \|\| body\.keepLocal === true\)\) return json\(await objectMesh\(body\)\)/);
});

test("the object panel and the editor's AI look at the Product 3D row first", () => {
	const dialog = read("packages/actioneditor-editor/editor/ObjectEditorDialog.tsx");
	// A look that never asks or waits; the click uses up a Run on pick.
	assert.match(dialog, /kindGoesToHuggingFace\("product_mesh"\)\)/);
	assert.match(dialog, /if \(await kindGoesToHuggingFace\("product_mesh", \{ take: true \}\)\) \{[\s\S]*runProductMeshOnHuggingFace\(/);
	assert.doesNotMatch(dialog, /machineForKind\("product_mesh"/);
	// With Hugging Face taking it, no box has to be ready for the button.
	assert.match(dialog, /!meshOnHf && \(trellisReady === false \|\| \(clearGlass && imageEditReady === false\)\)/);
	const run = read("lib/ai-director/run-mcp-tool.ts");
	assert.match(run, /tool === "object_generate_mesh" \|\|\n\t+tool === "editor_generate_product_mesh"\)\n\t+\) \{\n\t+const \{ runStudio3dToolInTab \}/);
	assert.match(read("lib/ai-director/guest-tools.ts"), /name: "object_generate_mesh"[\s\S]*runProductMeshOnHuggingFace/);
	for (const locale of ["en", "es", "fr", "it", "pt", "hi", "ja", "zh"]) {
		const panel = JSON.parse(read(`lib/i18n/messages/${locale}/editorPanelsB.json`)).objectEditorDialog as Record<string, string>;
		assert.ok(panel.meshOnHfStarting && panel.meshOnHfNote?.includes("{dest}"), locale);
		const jobs = JSON.parse(read(`lib/i18n/messages/${locale}/workProgress.json`)).jobs as Record<string, string>;
		assert.ok(jobs.studio_product_mesh, locale);
	}
});

test("a progress row shows the step without the Space's bucket link, and the panel its stage", async () => {
	const { stepLine } = await import("../packages/actioneditor-editor/services/hf-studio-runner");
	const { studioMeshStage } = await import("../packages/actioneditor-editor/services/hf-studio-mesh");
	const status = "Building the 3D model…\n\nSaved in your bucket: [me/action-editor](https://huggingface.co/buckets/me/action-editor) › 2026-12-22/job";
	assert.equal(stepLine(status), "Building the 3D model…");
	assert.equal(stepLine("Could not save to your bucket me/x: full."), "Could not save to your bucket me/x: full.");
	assert.equal(stepLine(""), "");
	// Each status the Space's product_mesh says has a stage; another job's words have none.
	const app = read("workers/zerogpu-studio/app.py");
	for (const [text, stage] of [
		["Preparing a solid stand-in for the glass…", "glass"],
		["Sharpening the photo…", "sharpening"],
		["Putting the product on a plain backdrop…", "backdrop"],
		["Building the 3D model…", "building"],
		["The model came out flat. Trying once more…", "retry"],
	] as const) {
		assert.ok(app.includes(`say("${text}")`), text);
		assert.equal(studioMeshStage(text), stage);
	}
	assert.equal(studioMeshStage("Upscaling 2×…"), null);
	// The tab's own opening line is not the build stage: the backdrop step comes before the build.
	const meshSrc = read("packages/actioneditor-editor/services/hf-studio-mesh.ts");
	assert.match(meshSrc, /on your Hugging Face…`, "starting"\)/);
	assert.doesNotMatch(meshSrc, /on your Hugging Face…`, "building"\)/);
	// The panel shows the stage in the person's language, in every language.
	const dialog = read("packages/actioneditor-editor/editor/ObjectEditorDialog.tsx");
	assert.match(dialog, /onStage: \(stage\) => setMeshStatus\(t\(MESH_STAGE_KEY\[stage\]\)\)/);
	for (const lang of ["en", "es", "fr", "it", "pt", "hi", "ja", "zh"]) {
		const words = JSON.parse(read(`lib/i18n/messages/${lang}/editorPanelsB.json`)).objectEditorDialog;
		for (const key of ["meshOnHfWaking", "meshOnHfGlass", "meshOnHfSharpening", "meshOnHfBackdrop", "meshOnHfBuilding", "meshOnHfRetry", "meshOnHfSaving"]) {
			assert.ok(typeof words[key] === "string" && words[key], `${lang} ${key}`);
		}
	}
	// TRELLIS always closes cracks: the tick is not offered for Hugging Face.
	assert.match(dialog, /\{meshOnHf \? null : <label/);
});

test("object_generate_mesh takes the picks of the model it makes, and a box pick carries its stamps", async () => {
	const { runOnPicksFor, toolTakesRunOn, withRunOnPick } = await import("../lib/mcp/run-on-arg");
	const args = { imageUrl: "https://x.test/p.png" };
	assert.deepEqual(runOnPicksFor("object_generate_mesh", args), runOnPicksFor("editor_generate_product_mesh", { image: "https://x.test/p.png" }));
	assert.equal(toolTakesRunOn("object_generate_mesh"), true);
	assert.equal(withRunOnPick("object_generate_mesh", args, "hf").__runOn, "hf");
	assert.deepEqual(withRunOnPick("object_generate_mesh", args, "desktop").__ownMachines, ["desktop"]);
	assert.throws(() => withRunOnPick("object_generate_mesh", args, "here"), /can run on/);
	const start = read("lib/object/generate-mesh.ts");
	assert.match(start, /isBoxPick\(opts\.runOn\) \? runOnStamps\("editor_generate_product_mesh", \{ image \}, opts\.runOn\)/);
});

test("the person's own desktop app counts as a place to make a model, without clear glass", () => {
	const start = read("lib/object/generate-mesh.ts");
	assert.match(start, /trellisReady: boxes \|\| desktop,/);
	assert.match(start, /imageEditReady: boxes && fleetHasComfyFeature\(machines, "comfy_image_edit"\)/);
	assert.match(start, /assertProductMeshReady\(\{ clearGlass, userId: opts\.userId \}\)/);
	assert.match(read("app/api/objects/generate-mesh/route.ts"), /productMeshReadiness\(userId\)/);
});
