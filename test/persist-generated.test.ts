/**
 * Comfy artifacts stage in Supabase fleet/ then copy into the MCP account's
 * My Files (HighLevel). result.url must become that GHL copy, not the staging URL.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	generatedCopiesToFilesafe,
	generatedCopyOf,
	generatedPersistSpec,
	isFilesafeCdnUrl,
} from "../lib/mcp/persist-generated";
import {
	generatedClipHasSpeech,
	silentGeneratedSourceMeta,
	skipTranscriptForGeneratedClip,
} from "../lib/mcp/generated-transcript";
import { editorTools } from "../lib/mcp/tools/editor";
import { workerJobWriteGate } from "../lib/fleet/job-claim";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("generatedPersistSpec covers stills, scenes, upscales, and meshes", () => {
	assert.equal(
		generatedPersistSpec("editor_generate_image")?.mediaType,
		"image",
	);
	assert.equal(
		generatedPersistSpec("editor_compose_image")?.mediaType,
		"image",
	);
	assert.equal(
		generatedPersistSpec("editor_animate_scene")?.mediaType,
		"video",
	);
	assert.equal(
		generatedPersistSpec("editor_animate_image")?.mediaType,
		"video",
	);
	assert.equal(
		generatedPersistSpec("editor_upscale_video")?.mediaType,
		"video",
	);
	assert.equal(generatedPersistSpec("editor_generate_mesh")?.mediaType, null);
	assert.equal(generatedPersistSpec("editor_save_template"), null);
	assert.equal(generatedCopiesToFilesafe("editor_generate_mesh"), false);
	assert.equal(generatedCopiesToFilesafe("editor_generate_product_mesh"), false);
	assert.equal(generatedPersistSpec("editor_generate_product_mesh")?.mediaType, null);
	assert.equal(generatedPersistSpec("set_generate_room")?.mediaType, null);
	assert.equal(generatedCopiesToFilesafe("set_generate_room"), false);
	assert.equal(generatedCopiesToFilesafe("object_bake_blender"), false);
	assert.equal(generatedCopiesToFilesafe("object_edit_mesh"), false);
	assert.equal(generatedPersistSpec("object_bake_blender")?.mediaType, null);
	assert.equal(generatedPersistSpec("object_edit_mesh")?.mediaType, null);
	assert.equal(generatedCopiesToFilesafe("editor_generate_image"), true);
});

test("silent Wan clips skip Whisper; talking hops still transcribe", () => {
	assert.equal(
		skipTranscriptForGeneratedClip("editor_animate_scene", { prompt: "walk" }),
		true,
	);
	assert.equal(
		generatedClipHasSpeech("editor_animate_scene", { prompt: "walk" }),
		false,
	);
	assert.equal(
		skipTranscriptForGeneratedClip("editor_animate_scene", {
			script: "She picks up a brownie.",
		}),
		false,
	);
	assert.equal(
		skipTranscriptForGeneratedClip("editor_animate_scene", {}, {
			mode: "talking_scene",
		}),
		false,
	);
	assert.equal(
		skipTranscriptForGeneratedClip("editor_upscale_video", {}),
		false,
	);
	assert.equal(
		silentGeneratedSourceMeta({ generated: true }),
		true,
	);
	assert.equal(
		silentGeneratedSourceMeta({
			generated: true,
			tool: "editor_animate_scene",
			hasAudio: false,
		}),
		true,
	);
	assert.equal(
		silentGeneratedSourceMeta({
			generated: true,
			tool: "editor_animate_scene",
			hasAudio: true,
		}),
		false,
	);
	assert.equal(
		silentGeneratedSourceMeta({ generated: true, tool: "editor_upscale_video" }),
		false,
	);
	const persist = read("lib/mcp/persist-generated.ts");
	assert.match(persist, /transcript_status: "skipped"/);
	assert.match(persist, /hasAudio/);
	assert.match(persist, /skipTranscriptForGeneratedClip/);
	assert.match(persist, /result: raw/);
});

test("scene and still tools say keepers land in this MCP account's My Files", () => {
	assert.match(
		String(
			editorTools.find((t) => t.name === "editor_animate_scene")?.description,
		),
		/this MCP account's My Files/,
	);
	assert.match(
		String(
			editorTools.find((t) => t.name === "editor_generate_image")?.description,
		),
		/this MCP account's My Files/,
	);
	assert.match(
		String(
			editorTools.find((t) => t.name === "editor_upscale_video")?.description,
		),
		/this MCP account's My Files/,
	);
});

test("finalize byte-copies fleet staging onto filesafe (not a hosted bookmark) and rewrites url", () => {
	assert.equal(
		isFilesafeCdnUrl("https://assets.cdn.filesafe.space/abc/media/clip.mp4"),
		true,
	);
	assert.equal(
		isFilesafeCdnUrl(
			"https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/post-media/fleet/x/y.mp4",
		),
		false,
	);
	// HighLevel answers uploads from this host since 2026-11-10. Refusing it
	// uploaded the file again on every status read and failed the read.
	assert.equal(
		isFilesafeCdnUrl(
			"https://files.leadconnectorhq.com/file/6afbfeeda30b968e3fe37978/1794899693125-generated-1.jpg",
		),
		true,
	);
	assert.equal(isFilesafeCdnUrl("https://services.leadconnectorhq.com/medias/x"), false);
	const persist = read("lib/mcp/persist-generated.ts");
	// A copy that fails on a status read is a warning on the finished result.
	assert.match(
		persist,
		/return await finalizeGeneratedMediaResult\(opts\);\s*\} catch \(e\) \{[\s\S]*?base\.storageWarning = /,
	);
	assert.match(persist, /raw\.persisted = true;[\s\S]{0,120}delete raw\.storageWarning;/);
	assert.match(
		read("lib/mcp/tools/jobs.ts"),
		/\.persisted === true &&[\s\S]{0,260}\.update\(\{ result \}\)/,
	);
	assert.match(persist, /attachGeneratedMeshFromJob/);
	assert.match(persist, /attachGeneratedRoomFromJob/);
	assert.match(persist, /sets\/room-destination/);
	assert.match(persist, /generatedCopiesToFilesafe/);
	assert.match(persist, /uploadForUser/);
	assert.match(persist, /requireGhlCdnUrl/);
	assert.match(persist, /isFilesafeCdnUrl/);
	assert.match(persist, /dropFleetStagingObject/);
	assert.match(persist, /generatedPersistSpec\(opts\.tool\)/);
	assert.match(persist, /start_frame_url: lastFrame/);
	assert.match(persist, /sortOrder \+ 1/);
	assert.match(persist, /prompt: promptText/);
	assert.match(persist, /style: styleText/);
	assert.match(persist, /recordGeneratePrompt/);
	assert.match(
		persist,
		/opts\.tool === "editor_generate_image" \|\|\s*opts\.tool === "editor_compose_image"/,
		"From-images compose must land in the same prompt history as Text",
	);
	assert.match(persist, /shapeFromDimensions/);
	assert.match(persist, /stillsSkipDefaultProject/);
	assert.match(persist, /wantsLibraryRow/);
	assert.match(persist, /raw\.composePoseRisk = opts\.args\.composePoseRisk/);
	assert.match(persist, /raw\.url = first\.url/);
	assert.match(persist, /raw\.storage = first\.storage/);
	assert.doesNotMatch(persist, /importMediaLinkServerSide/);
	assert.doesNotMatch(persist, /hosted:\s*true/);
	assert.doesNotMatch(
		persist,
		/assertStorageQuota/,
		"a finished copy is never refused for quota: the GPU work is done and it counts toward usage instead",
	);
	assert.match(persist, /uploaded\.storage !== "ghl"/, "a Supabase or own-folder copy is kept, not rejected");
	assert.doesNotMatch(
		persist,
		/if \(typeof raw\.url !== "string" && persisted\.kept/,
		"must not leave the Supabase staging URL in place when a GHL copy exists",
	);

	const jobs = read("lib/mcp/tools/jobs.ts");
	assert.match(jobs, /finalizeGenerateImageResult/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /finalizeGenerateImageResult/);
	assert.match(relay, /ensureMeshDestinationObject/);
	const workerJobs = read("app/api/worker/jobs/route.ts");
	assert.match(workerJobs, /finalizeGeneratedMediaResult/);
	assert.match(workerJobs, /generatedPersistSpec\(row\.tool\)/);
	assert.match(workerJobs, /attachGeneratedMeshFromJob/);
	assert.match(workerJobs, /workerJobWriteGate/);
	assert.match(
		workerJobs,
		/\.in\("status", finishedWhilePaused \? \["paused"\] : gate\.statuses\)/,
		"a worker must not overwrite a cancelled job",
	);
	assert.match(workerJobs, /row\?\.status === "error"/);
	assert.deepEqual(
		workerJobWriteGate({
			nextStatus: "done",
			rowStatus: "error",
			heldBy: "gpu-a",
			caller: "gpu-a",
		}),
		{ action: "write", statuses: ["pending", "running"] },
	);
});

test("a keyframe result from a tab older than `units` says the positions went in raw", async () => {
	const { finalizeGeneratedMediaResult } = await import("../lib/mcp/persist-generated");
	// Every browser result passes here (relay finalize, mcp_job_status); a tool
	// with nothing to persist touches no database on the way.
	const finalize = (args: Record<string, unknown>, result: Record<string, unknown>) =>
		finalizeGeneratedMediaResult({
			supabase: {} as never,
			userId: "u",
			tool: "editor_set_keyframes",
			args,
			result,
		});
	const old = await finalize(
		{ clipId: "c", units: "fraction" },
		{ ok: true, clipId: "c", kind: "media", count: 1, total: 1 },
	);
	assert.match(String(old.unitsWarning), /older than `units` and wrote the positions raw/);
	const current = await finalize(
		{ clipId: "c", units: "fraction" },
		{ ok: true, clipId: "c", units: "fraction", positionUnits: "px" },
	);
	assert.equal(current.unitsWarning, undefined, "a tab that read units echoes it");
	const raw = await finalize({ clipId: "c" }, { ok: true, clipId: "c" });
	assert.equal(raw.unitsWarning, undefined, "nothing was asked, so nothing was ignored");
});

test("a picture result is finished as its runner sent it: no restyle field or note is added", async () => {
	const { finalizeGeneratedMediaResult } = await import("../lib/mcp/persist-generated");
	// persisted: true and no jobId, so the finalize touches no database.
	const finalize = (args: Record<string, unknown>, result: Record<string, unknown>) =>
		finalizeGeneratedMediaResult({
			supabase: {} as never,
			userId: "u",
			tool: "editor_generate_image",
			args: { prompt: "a watercolor painting of a street", ...args },
			result: { ok: true, persisted: true, kept: [{ mediaId: "k1", url: "https://x/k1.png" }], ...result },
		});

	// The relay refuses an edit before a box is chosen (next test), so the
	// finaliser has nothing to say about one: a box result passes as sent,
	// whatever a caller that got past the relay put in its args.
	const onBox = await finalize({}, { mode: "txt2img", provider: "comfy" });
	assert.equal(onBox.restyle, undefined);
	assert.equal(onBox.note, undefined);
	const asked = await finalize({ restyle: true, initImage: "m1" }, { mode: "txt2img", provider: "comfy" });
	assert.equal(asked.restyle, undefined);
	assert.equal(asked.note, undefined);
	const noted = await finalize({ restyle: true }, { mode: "txt2img", note: "Drawn on box A." });
	assert.equal(noted.note, "Drawn on box A.", "a box's own note is left as it is");

	const persist = read("lib/mcp/persist-generated.ts");
	assert.doesNotMatch(persist, /restyle/i);
});

test("the relay refuses an edit of a picture before a box is chosen", async () => {
	const { wantsImageEdit, IMAGE_EDIT_IS_COMPOSE } = await import("../lib/mcp/image-provider-rule");
	assert.equal(wantsImageEdit({ prompt: "p", initImage: "m1" }), true);
	assert.equal(wantsImageEdit({ prompt: "p", restyle: true }), true);
	assert.equal(wantsImageEdit({ prompt: "p", mode: "restyle" }), true);
	assert.equal(wantsImageEdit({ prompt: "p", mode: " Restyle " }), true);
	assert.equal(wantsImageEdit({ prompt: "p" }), false);
	assert.equal(wantsImageEdit({ prompt: "p", initImage: "  " }), false, "a blank initImage is no picture");
	assert.equal(wantsImageEdit({ prompt: "p", restyle: false }), false);
	assert.equal(wantsImageEdit({ prompt: "p", mode: "local" }), false);
	assert.equal(wantsImageEdit(null), false);
	assert.equal(wantsImageEdit(undefined), false);
	assert.match(IMAGE_EDIT_IS_COMPOSE, /editor_compose_image/, "the refusal names the tool that does edit");

	const relay = read("lib/mcp/relay.ts");
	const start = relay.indexOf('if (opts.tool === "editor_generate_image") {');
	const block = relay.slice(start, relay.indexOf("const ruled = await applyImageProviderRule(supabase, opts);", start));
	assert.ok(start > 0 && block.length > 0);
	assert.match(block, /if \(wantsImageEdit\(opts\.args\)\) throw new McpToolError\(IMAGE_EDIT_IS_COMPOSE, 400\);/);
	assert.doesNotMatch(relay, /restyleRequested|RESTYLE_NEEDS_INIT_IMAGE|restyleNotRunNote|mcp\/restyle/);

	// The schema an agent reads offers no edit: the removed inputs are gone,
	// and a result's mode is always txt2img.
	const gen = editorTools.find((t) => t.name === "editor_generate_image");
	assert.ok(gen);
	const props = gen.inputSchema.properties as Record<string, unknown>;
	for (const gone of ["initImage", "strength", "steps", "restyle"]) assert.ok(!(gone in props), `${gone} left the input`);
	// browserResult wraps the shape, so the output is read as text.
	const out = JSON.stringify(gen.outputSchema ?? {});
	assert.ok(out.includes('"mode":{"type":"string","enum":["txt2img"]}'), "a result's mode is txt2img only");
	for (const gone of ["steps", "strength", "restyle"]) assert.ok(!out.includes(`"${gone}":`), `${gone} left the output`);
});

test("3D models (.glb) go to a folder of the person's own, never our storage", async () => {
	const persist = read("lib/mcp/persist-generated.ts");
	// The model is copied out of staging into the person's folder, and staging dropped.
	assert.match(persist, /!generatedCopiesToFilesafe\(opts\.tool\)\) \{[\s\S]{0,200}isOwnFolderFileUrl\(k\.url\)[\s\S]{0,400}keepGeneratedModel\(/);
	assert.doesNotMatch(persist, /storage: "fleet"/, "a model never stays on its staging address");
	// With nowhere to keep it, the result names no address and says why.
	assert.match(persist, /if \(!isModelTool\(opts\.tool\)\) throw e;[\s\S]{0,300}dropModelAddresses\(raw\);[\s\S]{0,300}raw\.ok = false;/);
	// A room's model and its filled wall photos are named on the result too.
	assert.match(persist, /if \(isModelTool\(opts\.tool\)\) \{\s*raw\.glbUrl = first\.url;/);
	assert.match(persist, /keepRoomPhotos\(/);

	const models = read("lib/storage/models.ts");
	assert.match(models, /storeInOwnFolder\([\s\S]{0,200}role: "output"[\s\S]{0,200}refusedType: true/);
	// Each way a 3D job starts refuses first when there is no folder.
	assert.match(read("lib/sets/generate-room.ts"), /requireModelFolder\(opts\.userId\)/);
	assert.doesNotMatch(read("lib/sets/generate-room.ts"), /supabaseBucket|POST_MEDIA_BUCKET/, "the server room bake writes no bucket of ours");
	// A product's model, a character's, and a product's run from the person's tab (startObjectMeshInTab).
	assert.equal(read("lib/object/generate-mesh.ts").match(/await requireModelFolder\(opts\.userId\);/g)?.length, 3);
	// Blender: the server's bake and edit, and a bake or edit run from the person's tab (startObjectBakeInTab).
	assert.equal(read("lib/object/blender.ts").match(/await requireModelFolder\(opts\.userId\);/g)?.length, 3);

	process.env.PUBLIC_APP_URL ||= "https://app.example";
	const { isOwnFolderFileUrl, MODEL_FOLDER_NEEDED } = await import("../lib/storage/models");
	const { appOrigin } = await import("../lib/storage/output-destination");
	assert.equal(isOwnFolderFileUrl(`${appOrigin()}/api/storage/output/abc.def`), true);
	assert.equal(isOwnFolderFileUrl("https://elsewhere.example/api/storage/output/abc"), false);
	assert.equal(isOwnFolderFileUrl(`${appOrigin()}/api/storage/account/abc`), false);
	assert.equal(isOwnFolderFileUrl("not a url"), false);
	assert.match(MODEL_FOLDER_NEEDED, /Settings/);
});

test("a file its maker already saved to the person's own folder is the copy: nothing is fetched or saved again", async () => {
	const { persistKeeperUrls } = await import("../lib/mcp/persist-generated");
	const { outputFileUrl, outputToken } = await import("../lib/storage/output-destination");
	const before = { app: process.env.PUBLIC_APP_URL, secret: process.env.GHL_SHARED_SECRET, fetch: globalThis.fetch };
	process.env.PUBLIC_APP_URL = "https://app.test";
	process.env.GHL_SHARED_SECRET = "persist-generated-test-secret";
	const fetched: string[] = [];
	globalThis.fetch = (async (input: unknown) => {
		fetched.push(String(input));
		throw new TypeError("fetch failed");
	}) as typeof fetch;
	try {
		const url = outputFileUrl(outputToken("user-1", "conn-1", "google_drive", { fileId: "f1" }));
		const save = (userId: string) => persistKeeperUrls({ supabase: {} as never, userId, args: {}, keepers: [{ url }], tool: "editor_generate_image" });
		const { kept } = await save("user-1");
		assert.deepEqual(kept.map((k) => [k.url, k.storage]), [[url, "own"]]);
		assert.deepEqual(fetched, []);
		await assert.rejects(save("user-2"), "another person's file is not taken for theirs");
	} finally {
		globalThis.fetch = before.fetch;
		for (const [name, value] of [["PUBLIC_APP_URL", before.app], ["GHL_SHARED_SECRET", before.secret]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("a copy kept in the person's own Outputs folder is a copy, not a refused HighLevel bookmark (2026-12-22 room photos)", () => {
	const drive = "https://www.actioneditor.com/api/storage/output/eyJvIjoxfQ.sig";
	assert.deepEqual(generatedCopyOf({ url: drive, storage: "own" }, 10), { url: drive, storage: "own", mediaId: null, locationId: null, bytes: 10 });
	const supa = "https://api.example.com/storage/v1/object/public/post-media/u/a.png";
	assert.equal(generatedCopyOf({ url: supa, storage: "supabase" }, 1).storage, "supabase");
	const ghl = "https://assets.cdn.filesafe.space/loc/media/a.png";
	assert.deepEqual(generatedCopyOf({ url: ghl, storage: "ghl", ghl: { mediaId: "m1", locationId: "l1" } }, 3), {
		url: ghl,
		storage: "ghl",
		mediaId: "m1",
		locationId: "l1",
		bytes: 3,
	});
	// A HighLevel answer that is only a bookmark of the staging URL is still refused.
	assert.throws(() => generatedCopyOf({ url: supa, storage: "ghl" }, 1));
});
