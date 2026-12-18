import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("in-app production ShotStack refuses with cloud_render_agentcash", () => {
	const src = read("integrations/shotstack/queue.ts");
	assert.match(src, /cloud_render_agentcash/);
	assert.match(src, /env !== "stage"/);
	assert.match(src, /\$0\.10\/min/);
	assert.doesNotMatch(src, /use_own_key && env === "v1"/);
});

test("render form is staging-only and does not offer Production or BYOK", () => {
	const src = read("app/(workspace)/workspace/media/components/render-form.tsx");
	assert.match(src, /name="env" value="stage"/);
	assert.doesNotMatch(src, /value="v1"/);
	assert.doesNotMatch(src, /use_own_key/);
	assert.match(src, /\$0\.10\/min/);
});
