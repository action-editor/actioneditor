/**
 * Set rooms and object bakes run from the tab on
 * the person's own Hugging Face, the model saved to their own folder (outputs first, then uploads).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { schemaFunction } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("attach refuses a model that is not a file in the person's own folder", async () => {
	const { attachObjectBakeFromTab } = await import("../lib/object/blender");
	await assert.rejects(
		attachObjectBakeFromTab({ userId: "u1", objectId: "o1", glbUrl: "https://example.com/model.glb" }),
		/folder of your own storage/,
	);
	await assert.rejects(attachObjectBakeFromTab({ userId: "u1", objectId: "", glbUrl: "x" }), /objectId is required/);
});

test("the model is saved outputs folder first, then the My Files upload", () => {
	const save = read("packages/actioneditor-editor/services/model-save.ts");
	assert.match(save, /op: "offer"[\s\S]*target === "destination"[\s\S]*sendDirectUpload[\s\S]*op: "confirm"[\s\S]*uploadToAppStorage/);
	const lib = read("lib/storage/model-upload.ts");
	assert.match(lib, /offer\?\.primary \?\? offer\?\.copy/);
	assert.match(lib, /counted: false/);
	// Both drivers save through it.
	assert.match(read("packages/actioneditor-editor/services/hf-studio-room.ts"), /saveModelFromTab\(glb/);
	assert.match(read("packages/actioneditor-editor/services/hf-studio-bake.ts"), /saveModelFromTab\(/);
});

test("the editor's AI runs the three 3D tools in the tab before the server", () => {
	const run = read("lib/ai-director/run-mcp-tool.ts");
	const at = run.indexOf("runStudio3dToolInTab(tool, args");
	assert.ok(at > 0 && at < run.indexOf("MACHINE_TOOLS.has(tool)) {"));
	const tools = read("packages/actioneditor-editor/services/hf-studio-3d-tools.ts");
	assert.match(tools, /\["set_generate_room", "object_bake_blender", "object_edit_mesh", "object_generate_mesh", "editor_generate_product_mesh"\]/);
	assert.match(tools, /isHfStudioConfig\(/);
});

test("the object panel's button only peeks at a Run on pick, and the click uses it up", () => {
	const dialog = read("packages/actioneditor-editor/editor/ObjectEditorDialog.tsx");
	assert.match(dialog, /machineForKind\("object_bake", \{ peek: true \}\)/);
	assert.match(dialog, /machineForKind\("object_bake"\)\)\?\.config\)\) throw/);
});

test("stage 3c: where an agent's room or bake runs (owner decisions 2026-12-18)", async () => {
	const { pickRoom3dRunner } = await import("../lib/sets/room3d-route");
	// A call's own pick.
	assert.equal(pickRoom3dRunner({ runOn: "hf", rowSet: false, order: [], boxes: true }), "tab");
	assert.equal(pickRoom3dRunner({ runOn: "cloud", rowSet: true, order: ["huggingface"], boxes: false }), "none");
	// A row never set: boxes only where this install runs them, else the person's tab.
	assert.equal(pickRoom3dRunner({ rowSet: false, order: [], boxes: true }), "box");
	assert.equal(pickRoom3dRunner({ rowSet: false, order: [], boxes: false }), "tab");
	// The row's order.
	assert.equal(pickRoom3dRunner({ rowSet: true, order: ["huggingface", "site"], boxes: true }), "tab");
	assert.equal(pickRoom3dRunner({ rowSet: true, order: ["site", "huggingface"], boxes: true }), "box");
	assert.equal(pickRoom3dRunner({ rowSet: true, order: ["site", "huggingface"], boxes: false }), "tab");
	assert.equal(pickRoom3dRunner({ rowSet: true, order: ["site"], boxes: false }), "none");
});

test("stage 3c: held jobs are tab-only on both lane sides, and the tab has their handlers", async () => {
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	const { STUDIO_OBJECT_BAKE_TOOL, STUDIO_SET_ROOM_TOOL, TAB_HF_STAMPS } = await import("../lib/sets/room3d-route");
	for (const tool of [STUDIO_SET_ROOM_TOOL, STUDIO_OBJECT_BAKE_TOOL]) {
		assert.deepEqual(runnerKindsFor(tool, { ...TAB_HF_STAMPS }), ["tab"]);
		// No lane names them: the SQL twin's default arm (tab only) is the same.
		assert.ok(!schemaFunction("mcp_job_runner_kinds_for").includes(tool));
	}
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /studio_set_room: studioSetRoom,/);
	assert.match(handlers, /studio_object_bake: studioObjectBake,/);
	// The editor's own Bake room never goes back to a tab.
	assert.match(read("app/api/sets/[setId]/generate-room/route.ts"), /noTab: true/);
});

test("stage 3c: a set kept in the browser may name local:// files; the server's never does", async () => {
	const { parseSetGraph, withLocalSetMedia } = await import("../lib/sets/parse");
	const rooms = [{ id: "r1", name: "Room", photos: [{ url: "local://lib_abc123", face: "PosZ" }], glbUrl: "local://lib_glb1" }];
	const server = parseSetGraph(rooms, []);
	assert.equal(server.rooms[0]?.photos.length ?? 0, 0);
	const local = withLocalSetMedia(() => parseSetGraph(rooms, []));
	assert.equal(local.rooms[0]?.photos[0]?.url, "local://lib_abc123");
	// Only for that call.
	assert.equal(parseSetGraph(rooms, []).rooms[0]?.photos.length ?? 0, 0);
	const lib = read("packages/actioneditor-editor/services/local-library.ts");
	assert.match(lib, /body\.keepLocal === true/);
	assert.match(read("lib/ai-director/guest-tools.ts"), /name: "set_generate_room"[\s\S]*runRoomOnHuggingFace/);
});

test("a tab on older code leaves a job it has no handler for, once its handlers have loaded", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /if \(defaultHandlersLoaded && !handlers\.has\(job\.tool\) && !opensPipeline\) return false;/);
	// Both ways the default bundle loads go through the one function that sets the flag.
	assert.match(client, /function registerDefaultHandlers\([^\n]*\n\tregisterMcpRelayHandlers\([^\n]*\n\tdefaultHandlersLoaded = true;/);
	assert.equal((client.match(/registerDefaultHandlers\(defaultMcpRelayHandlers\)/g) ?? []).length, 2);
	// A held room or bake keeps its row alive while it waits on the person (unlocking keys).
	assert.match(client, /HELD_STUDIO_HEARTBEAT_TOOLS = new Set\(\["studio_set_room", "studio_object_bake", "studio_product_mesh"\]\)/);
	assert.match(client, /EDITOR_DECODE_HEARTBEAT_TOOLS\.has\(tool\) \|\|\n\t+HELD_STUDIO_HEARTBEAT_TOOLS\.has\(tool\)/);
});

test("a room kept in this browser sends its photos fresh to each Space job, which deletes an upload when it ends", () => {
	const room = read("packages/actioneditor-editor/services/hf-studio-room.ts");
	assert.match(room, /images: \[await toSpace\(photo\)\]/);
	assert.match(room, /pictures\.map\(async \(\{ url, face, name \}\) => \(\{ url: await toSpace\(url\), face, name \}\)\)/);
	// Uploaded only inside toSpace and for the ceiling strip, never once up front.
	assert.equal((room.match(/await uploadToSpace\(/g) ?? []).length, 2);
	assert.match(read("workers/zerogpu-studio/app.py"), /INPUT_DROP = True/);
});

test("baking a room again draws it from the person's own photos, not from the walls the last bake made", async () => {
	// 2026-12-26: every bake edited the walls the one before had made; after a few they were white outlines and dots.
	const { runRoomOnHuggingFace } = await import("../packages/actioneditor-editor/services/hf-studio-room");
	const { forgetHfStudioReady } = await import("../packages/actioneditor-editor/services/hf-studio-runner");
	const { HF_STUDIO_ORIGIN } = await import("../lib/compute/hf-studio");
	const { cuboidBakeSpec, mergeFilledPhotos } = await import("../lib/sets/graph");
	const { parseRoom } = await import("../lib/sets/parse");
	type Room = NonNullable<ReturnType<typeof parseRoom>>;
	const far = "https://photos.test/far.jpg";
	const left = "https://photos.test/left.jpg";
	let room = parseRoom({ id: "r1", name: "Kitchen", photos: [{ url: far, face: "PosZ", name: "far.jpg" }, { url: left, face: "NegX", name: "left.jpg" }] }) as Room;
	let jobs: Array<{ kind: string; params: { images?: string[]; room?: { photos: Array<{ url: string; face: string }> } } }> = [];
	let files = 0;
	let refuse = (_: { prompt?: string; images?: string[] }) => false;
	const answer = async (url: string, init?: RequestInit): Promise<Response> => {
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
		if (url === "/api/user/compute-connections") return Response.json({ providers: [{ id: "huggingface", connection: { status: "ok" } }] });
		if (url.includes("/runtime")) return Response.json({ stage: "RUNNING" });
		if (url === "/api/sets/s1/generate-room") {
			if (body.op === "tab") return Response.json({ ok: true, status: "tab", room: cuboidBakeSpec(room) });
			if (body.op === "attach") room = parseRoom({ ...room, glbUrl: body.glbUrl, photos: mergeFilledPhotos(room.photos, body.photos) }) as Room;
			return Response.json({ ok: true, glbUrl: room.glbUrl, set: { rooms: [room] } });
		}
		if (url === "/api/compute/huggingface/studio") {
			const [kind, params] = body.data;
			if (kind === "edit" && refuse(params)) return Response.json({ error: "No picture this time." }, { status: 500 });
			jobs.push({ kind, params });
			return Response.json({ answerUrl: `${HF_STUDIO_ORIGIN}/answer/${kind}-${++files}` });
		}
		const at = url.match(/\/answer\/(\w+)-(\d+)$/);
		if (at) {
			const file = `${HF_STUDIO_ORIGIN}/gradio_api/file=/tmp/${at[2]}/${at[1] === "room" ? "room.glb" : "wall.png"}`;
			return new Response(`event: complete\ndata: ${JSON.stringify([{ job: at[2], done: true, files: [file] }])}\n\n`);
		}
		// The person's storage: an address to send the file to, then the file's own.
		if (url === "/api/storage/model-upload") {
			return Response.json(body.op === "offer" ? { target: "destination", upload: { url: "https://put.test/model", method: "PUT", output_token: "t" } } : { url: `https://drive.test/room-${files}.glb` });
		}
		if (url === "/api/editor/upload-to-shared-ghl") return Response.json({ url: `https://drive.test/wall-${++files}.png`, mediaId: `m${files}` });
		if (url.startsWith("/api/")) return Response.json({}, { status: 404 });
		return new Response(new Blob([url], { type: url.endsWith(".glb") ? "model/gltf-binary" : "image/png" }));
	};
	const realFetch = globalThis.fetch;
	globalThis.fetch = ((url: string, init?: RequestInit) => answer(String(url), init)) as typeof fetch;
	forgetHfStudioReady();
	try {
		const bake = async () => {
			jobs = [];
			const out = await runRoomOnHuggingFace({ setId: "s1", roomId: "r1", fetchImpl: answer });
			assert.deepEqual(out.unsaved, []);
			return { out, edits: jobs.filter((j) => j.kind === "edit").map((j) => j.params.images ?? []), built: jobs.find((j) => j.kind === "room")?.params.room?.photos ?? [] };
		};
		const first = await bake();
		// Two walls straightened, two filled, floor and ceiling painted: each from one photo, its own where it has one.
		assert.deepEqual(first.edits, [[far], [left], [left], [far], [far], [far]]);
		const shown = room.photos;
		assert.equal(shown.length, 6);
		assert.deepEqual(shown.filter((p) => p.original).map((p) => [p.face, p.original]), [["PosZ", far], ["NegX", left]]);
		assert.ok(shown.every((p) => p.url.startsWith("https://drive.test/")), "the set shows the walls made");

		for (const again of ["second", "third"]) {
			const before = new Set(room.photos.map((p) => p.url));
			const { edits, built } = await bake();
			assert.deepEqual(edits, first.edits, `the ${again} bake is sent the same photos, and no picture an earlier one made`);
			assert.ok(built.length === 6 && built.every((p) => !before.has(p.url)), "and the room is built from the new ones");
			assert.deepEqual(room.photos.map((p) => [p.face, p.original]), shown.map((p) => [p.face, p.original]));
		}

		// A wall whose edit fails keeps the look it had.
		refuse = ({ prompt, images }) => prompt?.startsWith("Show the main wall") === true && images?.[0] === far;
		const had = room.photos.find((p) => p.face === "PosZ");
		const { out, built } = await bake();
		assert.deepEqual(out.skipped, ["PosZ"]);
		assert.equal(built.find((p) => p.face === "PosZ")?.url, had?.url);
		assert.deepEqual(room.photos.find((p) => p.face === "PosZ"), had);
	} finally {
		globalThis.fetch = realFetch;
		forgetHfStudioReady();
	}
});

test("the public tour does not give away the photo a wall was made from", () => {
	assert.match(read("app/api/sets/[setId]/tour/route.ts"), /r\.photos\.map\(\(\{ original: _own, \.\.\.p \}, i\)/);
});

test("each baked room has a Preview room button that opens the 3D viewer inside the room", () => {
	const dialog = read("packages/actioneditor-editor/editor/SetEditorDialog.tsx");
	assert.match(dialog, /React\.lazy\(\(\) => import\("\.\/ObjectGlbPreview"\)/);
	assert.match(dialog, /room\.glbUrl \? \(\s*<button[\s\S]{0,200}aria-expanded=\{previewRoomId === room\.id\}/);
	assert.match(dialog, /<ObjectGlbPreview modelUrl=\{room\.glbUrl\} inside \/>/);
	const viewer = read("packages/actioneditor-editor/editor/ObjectGlbPreview.tsx");
	assert.match(viewer, /onCapture\?: \(blob: Blob\) => void;/);
	assert.match(viewer, /if \(inside\) \{/);
	// Drawn at its box's size (which grows with the text size setting), not a fixed 240 px.
	assert.match(viewer, /new ResizeObserver\(/);
	assert.doesNotMatch(viewer, /setSize\([^)]*, 240\)/);
});

test("a bake keeps the object's model on a guest object as on an account: the baked one is added after it", async () => {
	const { mergeObjectMedia, splitObjectMedia } = await import("../lib/object/models");
	const split = splitObjectMedia([{ url: "local://lib_photo", kind: "photo" }], "local://lib_old");
	const merged = mergeObjectMedia(split.stills, [...split.models, { url: "local://lib_new", name: "Generated mesh", kind: "model" }]);
	assert.equal(merged.modelUrl, "local://lib_old");
	assert.deepEqual(
		merged.photos.map((p) => p.url),
		["local://lib_photo", "local://lib_new"],
	);
	const lib = read("packages/actioneditor-editor/services/local-library.ts");
	assert.match(lib, /const split = splitObjectMedia\(object\.photos, object\.modelUrl\);/);
	assert.doesNotMatch(lib, /modelUrl: glbUrl, updatedAt/);
});

test("stage 4: the person's own Docker Space with Blender comes first wherever their Hugging Face may run the room", async () => {
	const { pickRoom3dRunner } = await import("../lib/sets/room3d-route");
	assert.equal(pickRoom3dRunner({ runOn: "hf", rowSet: false, order: [], boxes: false, ownSpace: true }), "box");
	assert.equal(pickRoom3dRunner({ runOn: "tab", rowSet: false, order: [], boxes: false, ownSpace: true }), "tab");
	assert.equal(pickRoom3dRunner({ rowSet: false, order: [], boxes: false, ownSpace: true }), "box");
	assert.equal(pickRoom3dRunner({ rowSet: true, order: ["huggingface", "site"], boxes: false, ownSpace: true }), "box");
	// "This site" only: their own Space is not this site's box.
	assert.equal(pickRoom3dRunner({ rowSet: true, order: ["site"], boxes: false, ownSpace: true }), "none");
	assert.equal(pickRoom3dRunner({ rowSet: true, order: ["huggingface"], boxes: true, ownSpace: false }), "tab");
});

test("stage 4: a wall fix from an own Space takes only a prompt and up to three https pictures", async () => {
	const { studioEditParams } = await import("../lib/sets/own-space-room");
	assert.deepEqual(studioEditParams({ prompt: " Flatten the wall ", images: ["https://a.example/1.jpg"], budget: 99, save: true, bucket: "x/y" }), {
		prompt: "Flatten the wall",
		images: ["https://a.example/1.jpg"],
		model: "qwen",
		size: "same",
		budget: 3,
	});
	assert.equal(studioEditParams({ prompt: "x", images: [] }), null);
	assert.equal(studioEditParams({ prompt: "x", images: ["http://a.example/1.jpg"] }), null);
	assert.equal(studioEditParams({ prompt: "x", images: ["upload:hf-studio/u/1.png"] }), null);
	assert.equal(studioEditParams({ prompt: "", images: ["https://a.example/1.jpg"] }), null);
	assert.equal(studioEditParams({ prompt: "x", images: ["https://a/1", "https://a/2", "https://a/3", "https://a/4"] }), null);
});

test("stage 4: the box reads a studio answer as the tab does", async () => {
	const { readStudioQueue } = await import("../lib/compute/hf-studio");
	const { readQueueAnswer } = await import("../workers/ai-image-video/src/studio-edit.mjs");
	const file = "https://actioneditor-action-editor-studio.hf.space/gradio_api/file=/tmp/zg/out.png";
	const ok = `data: {"msg":"process_completed","event_id":"e1","success":true,"output":{"data":[{"job":"j1","done":true,"status":"Done","files":["${file}","https://elsewhere.example/x.png"]}]}}`;
	assert.equal(readQueueAnswer(ok, "e1").files[0], readStudioQueue(ok, "e1").files[0]);
	assert.deepEqual(readQueueAnswer(ok, "e1").files, [file]);
	const bad = `data: {"msg":"process_completed","event_id":"e1","success":false,"output":{"error":"out of minutes"}}`;
	assert.throws(() => readQueueAnswer(bad, "e1"), /Hugging Face: out of minutes/);
	assert.throws(() => readStudioQueue(bad, "e1"), /Hugging Face: out of minutes/);
	const box = read("workers/ai-image-video/src/controller.mjs");
	assert.match(box, /const viaStudio = !bundleReady\(composeBundleId\(\)\) && Boolean\(process\.env\.OWN_CLOUD_HOST\);/);
	assert.match(read("workers/browser-editor-space/Dockerfile"), /BLENDER_SHA256=dfbc127a7d28f9c2175b23bf9d6701b2855f31eedfb391f9a6e60adb24572846/);
});

test("stage 4: a Blender-only box is ready for rooms with no Comfy install; a Comfy box still waits for its install", async () => {
	const { featurePasses } = await import("../lib/fleet/features");
	assert.equal(featurePasses({ features: { comfy_set_cuboid: "pass" } }, "comfy_set_cuboid"), true);
	assert.equal(featurePasses({ features: { comfy_set_cuboid: "pass", comfy_install: "fail" } }, "comfy_set_cuboid"), false);
	assert.equal(featurePasses({ features: { comfy_set_cuboid: "pass", comfy_install: "pass" } }, "comfy_set_cuboid"), true);
	assert.equal(featurePasses({ features: { comfy_image_edit: "pass" } }, "comfy_image_edit"), false);
});
