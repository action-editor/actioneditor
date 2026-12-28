/**
 * An object keeps the 3D model it uses. An AI app that makes one for it is told which model the
 * object uses afterwards, and following what it is told puts the new one in use without losing the
 * other: for a job a GPU box ran, a model or a bake made from the tab on the person's own Hugging
 * Face, and an object a guest keeps in the browser. The database, the Space and the storage are
 * played here.
 *
 * Run: npx tsx test/object-second-model.test.ts
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";

process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.PUBLIC_APP_URL = "https://app.test";
process.env.GHL_SHARED_SECRET = "test-secret";

type Row = Record<string, unknown>;
type Media = { url: string; name?: string; kind?: string };

const ME = "a0000000-0000-4000-8000-00000000000a";
const OBJECT = "b0000000-0000-4000-8000-000000000001";
const PHOTO = "https://cdn.example.com/duck.jpg";
const FIRST = "https://cdn.example.com/first.glb";
const SECOND = "https://cdn.example.com/second.glb";

let objects: Row[] = [];
const real = globalThis.fetch;

/** The object rows, as PostgREST reads and changes them. */
function rest(url: URL, method: string, headers: Headers, body: Row | null): Response {
	const rows = url.pathname.endsWith("/user_objects") ? objects.filter((r) => `eq.${r.id}` === url.searchParams.get("id")) : [];
	if (method === "PATCH") for (const r of rows) Object.assign(r, body);
	if (!headers.get("accept")?.includes("vnd.pgrst.object")) return Response.json(rows);
	return rows[0] ? Response.json(rows[0]) : Response.json({ code: "PGRST116", message: "no row", details: "0 rows" }, { status: 406 });
}

/** The person's Hugging Face studio and storage folder, and our server's own steps for a tab. */
async function played(input: string, init?: RequestInit): Promise<Response> {
	const url = new URL(input, "https://app.test");
	const body = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : {};
	if (url.host === "sb.test") return rest(url, init?.method ?? "GET", new Headers(init?.headers), init?.body ? body : null);
	const { HF_STUDIO_ORIGIN } = await import("../lib/compute/hf-studio");
	const route = url.host === "app.test" ? url.pathname : "";
	if (route === "/api/user/compute-connections") return Response.json({ providers: [{ id: "huggingface", connection: { status: "ok" } }] });
	if (url.pathname.includes("/runtime")) return Response.json({ stage: "RUNNING" });
	if (route === "/api/compute/huggingface/studio") return Response.json({ answerUrl: `${HF_STUDIO_ORIGIN}/answer/1` });
	if (url.pathname === "/answer/1") return new Response(`event: complete\ndata: ${JSON.stringify([{ job: "1", done: true, files: [`${HF_STUDIO_ORIGIN}/gradio_api/file=/tmp/1/new.glb`] }])}\n\n`);
	if (route === "/api/storage/model-upload") {
		if (body.op === "offer") return Response.json({ target: "destination", upload: { upload_url: "https://put.test/model", upload_method: "PUT", upload_headers: {}, output_token: "t" } });
		const { outputFileUrl, outputToken } = await import("../lib/storage/output-destination");
		return Response.json({ url: outputFileUrl(outputToken(ME, "conn-1", "google_drive", { fileId: "new" })) });
	}
	if (route === "/api/objects/generate-mesh" || route === "/api/objects/bake") {
		if (body.op === "tab") return Response.json({ ok: true, objectId: OBJECT, name: "Duck", image: PHOTO, sourceUrl: FIRST, ops: ["recenter"] });
		const { attachObjectMeshFromTab } = await import("../lib/object/generate-mesh");
		const { attachObjectBakeFromTab } = await import("../lib/object/blender");
		const attach = route.endsWith("/bake") ? attachObjectBakeFromTab : attachObjectMeshFromTab;
		return Response.json({ ok: true, ...(await attach({ userId: ME, objectId: body.objectId, glbUrl: body.glbUrl })) });
	}
	if (route) return Response.json({}, { status: 404 });
	return new Response(new Blob(["model"], { type: "model/gltf-binary" }));
}

before(() => {
	installMemoryIndexedDb();
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		input instanceof Request ? played(input.url, { method: input.method, headers: input.headers, body: (await input.text()) || undefined }) : played(String(input), init)) as typeof fetch;
});
after(() => {
	globalThis.fetch = real;
});
beforeEach(() => {
	objects = [{ id: OBJECT, user_id: ME, name: "Duck", photos: [{ url: PHOTO, name: "Duck", kind: "photo" }], videos: [], model_url: null }];
});

const db = () => createClient("https://sb.test", "service-key", { auth: { persistSession: false } });

/** What an AI app reads when a box's job for the object is done. */
async function boxMade(tool: string, glbUrl: string): Promise<Row> {
	const [{ attachGeneratedMeshFromJob }, { enrichToolResult }] = await Promise.all([import("../lib/object/mesh-destination"), import("../lib/mcp/workflow")]);
	const args = { objectId: OBJECT, image: PHOTO };
	return enrichToolResult(tool, await attachGeneratedMeshFromJob({ supabase: db(), userId: ME, args, result: { ok: true, glbUrl } }), args) as Row;
}

/** The call the answer names, with the arguments it gives. */
function toldToSwitch(result: Row): Row {
	const call = /object_update (\{.*?\})\./.exec(String(result.modelNote));
	assert.ok(call, `the answer says how to switch: ${JSON.stringify(result)}`);
	return JSON.parse(call[1]) as Row;
}

async function onTheAccount(args: Row): Promise<void> {
	const { avatarTools } = await import("../lib/mcp/tools/avatars");
	const tool = avatarTools.find((t) => t.name === "object_update");
	assert.ok(tool?.handler);
	await tool.handler(args, { supabase: db(), userId: ME } as never);
}

const models = (photos: unknown) => (photos as Media[]).filter((p) => p.kind === "model").map((p) => p.url);

test("the first model an object gets is the one it uses, and the answer says so", async () => {
	const made = await boxMade("editor_generate_product_mesh", FIRST);
	assert.equal(made.objectUsesThisModel, true);
	assert.equal(made.objectModelUrl, FIRST);
	assert.equal(made.modelNote, undefined);
	assert.equal(objects[0].model_url, FIRST);
	assert.equal((await boxMade("editor_generate_product_mesh", FIRST)).objectUsesThisModel, true, "a result filed twice says the same");
});

test("a later one is added beside it: the answer says so, and its own instructions switch to it", async () => {
	for (const tool of ["editor_generate_product_mesh", "object_edit_mesh", "object_bake_blender"]) {
		objects[0] = { ...objects[0], photos: [{ url: PHOTO, name: "Duck", kind: "photo" }], model_url: FIRST };
		const made = await boxMade(tool, SECOND);
		assert.equal(objects[0].model_url, FIRST, tool);
		assert.equal(made.objectUsesThisModel, false, tool);
		assert.equal(made.objectModelUrl, FIRST, tool);

		await onTheAccount(toldToSwitch(made));
		assert.equal(objects[0].model_url, SECOND, tool);
		assert.deepEqual(models(objects[0].photos), [FIRST], `${tool}: the other model stays on the object`);
		assert.ok((objects[0].photos as Media[]).some((p) => p.url === PHOTO), "and so do its photos");
	}
	// And back again.
	await onTheAccount({ objectId: OBJECT, modelUrl: FIRST });
	assert.deepEqual([objects[0].model_url, models(objects[0].photos)], [FIRST, [SECOND]]);
});

test("the same for a model or a bake made from the tab on the person's own Hugging Face", async () => {
	const { runProductMeshOnHuggingFace } = await import("../packages/actioneditor-editor/services/hf-studio-mesh");
	const { runObjectBakeOnHuggingFace } = await import("../packages/actioneditor-editor/services/hf-studio-bake");
	const { forgetHfStudioReady } = await import("../packages/actioneditor-editor/services/hf-studio-runner");
	forgetHfStudioReady();
	const make = {
		model: () => runProductMeshOnHuggingFace({ args: { image: PHOTO, objectId: OBJECT }, fetchImpl: played }),
		edit: () => runObjectBakeOnHuggingFace({ mode: "edit", args: { objectId: OBJECT }, fetchImpl: played }),
	};
	assert.equal((await make.model()).objectUsesThisModel, true);
	for (const [what, run] of Object.entries(make)) {
		objects[0] = { ...objects[0], photos: [], model_url: FIRST };
		const made = await run();
		assert.equal(made.objectUsesThisModel, false, what);
		assert.equal(made.objectModelUrl, FIRST, what);
		await onTheAccount(toldToSwitch(made as unknown as Row));
		assert.deepEqual([objects[0].model_url, models(objects[0].photos)], [made.glbUrl, [FIRST]], what);
	}
});

test("a guest's AI app is told the same of an object kept in the browser, and can switch it", async () => {
	const { GUEST_LOCAL_TOOLS } = await import("../lib/ai-director/guest-tools");
	const { loadLibraryMedia, saveLibraryMedia } = await import("../packages/actioneditor-editor/services/local-library");
	const { forgetHfStudioReady } = await import("../packages/actioneditor-editor/services/hf-studio-runner");
	const call = async (name: string, args: Row) => {
		const found = GUEST_LOCAL_TOOLS.find((t) => t.name === name);
		assert.ok(found, `a guest's AI app has ${name}`);
		return (await found.run(args, new AbortController().signal)) as Row;
	};
	forgetHfStudioReady();
	const first = await saveLibraryMedia(new Blob(["first"], { type: "model/gltf-binary" }));
	const objectId = (await call("object_create", { name: "Duck", modelUrl: first })).objectId;
	const { libraryFetch } = await import("../packages/actioneditor-editor/services/local-library");
	const second = await saveLibraryMedia(new Blob(["second"], { type: "model/gltf-binary" }));
	const filed = await libraryFetch("/api/objects/bake", { method: "POST", body: JSON.stringify({ op: "attach", objectId, glbUrl: second }) }, { localOnly: true });
	const made = (await filed.json()) as Row;
	assert.equal(made.objectUsesThisModel, false);
	assert.equal(made.objectModelUrl, first);

	await call("object_update", toldToSwitch(made));
	const { object } = (await call("object_get", { objectId })) as { object: { modelUrl: string; photos: Media[] } };
	assert.deepEqual([object.modelUrl, models(object.photos)], [second, [first]]);
	assert.ok(await loadLibraryMedia(first), "the model used before is still in the browser");
	await assert.rejects(call("object_update", { objectId, modelUrl: "first.glb" }), /https address/);
});

test("no tool that adds a model claims it becomes the one the object uses", async () => {
	const { avatarTools } = await import("../lib/mcp/tools/avatars");
	for (const name of ["object_generate_mesh", "object_bake_blender", "object_edit_mesh"]) {
		assert.doesNotMatch(avatarTools.find((t) => t.name === name)?.description ?? "", /model_url/, name);
	}
});
