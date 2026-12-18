/**
 * The /admin model-files step (src/routes/api/setup/models.ts) copies
 * scripts/tanstack/browser-model-files.json into the `models` bucket. Its keys have to be the
 * paths the browser asks that bucket for, or the copy lands where nothing reads it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NSFW_MODEL } from "../lib/vision/nudenet-policy";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
const list = JSON.parse(read("scripts/tanstack/browser-model-files.json")) as {
	files: Array<{ path: string; source: string; size: number; sha256: string }>;
};
const paths = new Set(list.files.map((f) => f.path));

test("every required talking-portrait file is in the pack folder the browser reads", () => {
	assert.match(read("packages/actioneditor-editor/services/browser-ai/model-bases.ts"), /\$\{MIRROR_BUCKET\}\/_packs\/\$\{pack\}/);
	const manifest = JSON.parse(read("public/models/browser-talking-portrait/manifest.json")) as {
		files: Record<string, { required?: boolean }>;
	};
	for (const [name, spec] of Object.entries(manifest.files)) {
		if (!spec.required) continue;
		const prefix = `_packs/browser-talking-portrait/${name.replace(/\*$/, "")}`;
		const hit = name.endsWith("*") ? [...paths].some((p) => p.startsWith(prefix)) : paths.has(prefix);
		assert.ok(hit, `${name} is not in the list`);
	}
});

test("the nudity model sits where the browser asks for it", () => {
	assert.match(read("packages/actioneditor-editor/services/browser-nudenet/client.ts"), /`models\/\$\{NSFW_MODEL\.repo\}\/resolve\//);
	const key = `${NSFW_MODEL.repo}/resolve/${NSFW_MODEL.revision}/${NSFW_MODEL.hfPath}`;
	const entry = list.files.find((f) => f.path === key);
	assert.ok(entry, "the nudity model is not in the list");
	assert.equal(entry.sha256, NSFW_MODEL.sha256);
});

test("every file is pinned, hashed and small enough for one Worker call", () => {
	for (const f of list.files) {
		assert.match(f.source, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//, f.path);
		assert.match(f.sha256, /^[0-9a-f]{64}$/, f.path);
		assert.ok(f.size > 0 && f.size <= 64 * 1024 * 1024, `${f.path} is ${f.size} bytes`);
	}
	assert.match(read("src/routes/api/setup/models.ts"), /const BUCKET = "models";/);
});
