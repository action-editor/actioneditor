/**
 * Agent uploads with no saved template (an MCP export, a narration, a sound)
 * send a label such as "editor-export" as template_id. The presign step checks
 * template access only for real template ids; a label names a folder under the
 * caller's own path. Without this every MCP export failed with "Template not found".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isUploadLabel } from "@/lib/upload/presigned";

test("agent upload labels skip the template check", () => {
	for (const id of ["editor-export", "editor-voiceover", "editor-sound", "editor-photo", "export-source", "pptx-import", "voice-preview", "editor-machine", "editor-preview"]) {
		assert.equal(isUploadLabel(id), true, id);
	}
});

test("template ids and anything path-like are checked", () => {
	for (const id of ["8ec1216e-8387-4708-b537-38b06dca31d4", "../other-user", "a/b", "Editor-Export", "", "x".repeat(41)]) {
		assert.equal(isUploadLabel(id), false, id);
	}
});

test("reframed clip footage is uploaded under a label, never an empty id (the server refuses one)", async () => {
	const { readFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const src = readFileSync(join(process.cwd(), "lib/bulk-generate/reframe-clip.ts"), "utf8");
	const label = src.match(/export const REFRAME_FOOTAGE_LABEL = "([^"]+)";/)?.[1] ?? "";
	assert.equal(isUploadLabel(label), true, label);
	assert.match(src, /templateId: REFRAME_FOOTAGE_LABEL,/);
	assert.doesNotMatch(src, /templateId: "",/);
});
