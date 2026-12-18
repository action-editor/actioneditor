/**
 * Direct connect: the Action Editor page calls a person's own GPU machine.
 * Only the editor's sites get CORS, only on keyed paths, and /api/v1/info
 * describes the jobs the editor offers there.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EDITOR_JOB_KINDS, editorCatalog, editorCors, editorOrigins, isEditorPath } from "../workers/gpu-panel/panel-host.mjs";

test("CORS for any https page (a self-hosted editor too), only on the keyed paths, never with credentials", () => {
	const ok = editorCors("https://www.actioneditor.com", "/api/v1/jobs", {});
	assert.equal(ok?.["Access-Control-Allow-Origin"], "https://www.actioneditor.com");
	assert.match(ok?.["Access-Control-Allow-Headers"] || "", /Authorization/);
	assert.equal(ok?.Vary, "Origin");
	assert.equal(editorCors("https://54.1.2.3", "/api/v1/jobs", {})?.["Access-Control-Allow-Origin"], "https://54.1.2.3");
	assert.equal(editorCors("http://evil.example", "/api/v1/jobs", {}), null);
	assert.equal(editorCors("null", "/api/v1/jobs", {}), null);
	assert.equal((ok as Record<string, string> | null)?.["Access-Control-Allow-Credentials"], undefined);
	assert.equal(editorCors("https://www.actioneditor.com", "/api/login", {}), null);
	assert.equal(editorCors("https://www.actioneditor.com", "/api/private/reset", {}), null);
	assert.equal(editorCors("https://www.actioneditor.com", "/", {}), null);
	assert.equal(editorCors(undefined, "/api/v1/jobs", {}), null);
	assert.ok(isEditorPath("/api/jobs/abc123/file"));
	assert.ok(isEditorPath("/api/jobs/abc123/source/image-1"));
	assert.ok(isEditorPath("/mcp"));
	assert.ok(!isEditorPath("/api/jobs/abc123/redo"));
});

test("EC_EDITOR_ORIGINS adds sites, and only well-formed ones", () => {
	const set = editorOrigins({ EC_EDITOR_ORIGINS: "http://localhost:3000/, javascript:alert(1), https://staging.actioneditor.com" });
	assert.ok(set.has("http://localhost:3000"));
	assert.ok(set.has("https://staging.actioneditor.com"));
	assert.ok(![...set].some((item) => item.startsWith("javascript")));
	assert.ok(editorCors("http://localhost:3000", "/api/v1/info", { EC_EDITOR_ORIGINS: "http://localhost:3000" }));
});

test("the catalog lists the editor's jobs with typed fields and voices", () => {
	const jobs = {
		txt2img: { label: "Text to Image", fields: ["prompt", "aspectRatio", "width", "height", "count", "removeBackground", "reference"] },
		i2v: { label: "Image to Video", fields: ["image", "images", "motionPrompt", "durationSec", "aspectRatio", "width", "height", "backgroundMode"] },
		narrate: { label: "Narration", fields: ["text", "voice", "refAudio"] },
		talk: { label: "Talking still", fields: ["text"] },
	};
	const catalog = editorCatalog(jobs, [["af_heart", "Heart", "American English"]]);
	assert.deepEqual(catalog.kinds.map((item) => item.kind), ["txt2img", "narrate", "i2v"]);
	const still = catalog.kinds[0];
	assert.deepEqual(still.fields.map((field) => field.name), ["prompt", "aspectRatio", "count", "removeBackground"]);
	assert.deepEqual(still.fields[1].options?.[0], { ratio: "9:16", width: 768, height: 1344 });
	const video = catalog.kinds[2];
	assert.equal(video.output, "video");
	assert.deepEqual(video.fields.find((field) => field.name === "aspectRatio")?.options?.[0], { ratio: "16:9", width: 832, height: 480 });
	assert.deepEqual(video.fields.find((field) => field.name === "durationSec"), { name: "durationSec", type: "number", label: "Seconds", min: 1, max: 5 });
	assert.deepEqual(catalog.voices, [{ id: "af_heart", name: "Heart", language: "American English" }]);
	assert.ok(EDITOR_JOB_KINDS.includes("product_mesh"));
});

test("the panel sets CORS first, answers preflight, and serves info and one job behind the key", () => {
	const src = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	const cors = src.indexOf("editorCors(req.headers.origin, path)");
	const keyCheck = src.indexOf('path.startsWith("/api/v1/") && !openFile && !mcpKey(req, url)');
	const info = src.indexOf('path === "/api/v1/info"');
	assert.ok(cors > 0 && keyCheck > cors && info > keyCheck, "info sits behind the key check");
	assert.match(src, /req\.method === "OPTIONS"[\s\S]{0,80}cors \? 204 : 403/);
	assert.match(src, /\^\\\/api\\\/v1\\\/jobs\\\/\(\[a-f0-9\]\+\)\$/);
});
