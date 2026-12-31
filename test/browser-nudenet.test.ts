/**
 * The nudity check: Marqo/nsfw-image-detection-384 (ICIJ's ONNX) runs in the user's tab for the checks a tab
 * still does (render QC and the media compare), the preference holds a level
 * for the device (Off / Standard / Strict), and the cloud gate takes the
 * account's level as Standard or Strict, never looser. A tab draws no
 * pictures since SD-Turbo left (2026-11-21), so it gates none: pictures are
 * made and gated on a box. These are source-level anchors; the policy itself
 * is covered by test/nudenet-policy.test.ts.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { defaultBrowserAiPreference, normalizeBrowserAiPreference } from "../lib/browser-ai/browser-ai-preference";
import { familiesForTool } from "../lib/browser-ai/model-sizes";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const device = { isMobile: false, ramBudgetBytes: 8 * 1024 ** 3 };

test("the preference holds a local level that may be off and a cloud level that may not", () => {
	const pref = defaultBrowserAiPreference(device);
	assert.equal(pref.nudenetLocal, "default");
	assert.equal(pref.nudenetCloud, "default");
	const stored = normalizeBrowserAiPreference({ nudenetLocal: "off", nudenetCloud: "off" }, device);
	assert.ok(stored);
	assert.equal(stored.nudenetLocal, "off");
	assert.equal(stored.nudenetCloud, "default", "the cloud never runs looser than its default");
	const strict = normalizeBrowserAiPreference({ nudenetLocal: "strict", nudenetCloud: "strict" }, device);
	assert.ok(strict);
	assert.equal(strict.nudenetLocal, "strict");
	assert.equal(strict.nudenetCloud, "strict");
});

test("a tab draws no picture and gates none; its nudity check serves render QC and the compare", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	// The in-tab generator went with SD-Turbo, and the gate for its stills with it.
	assert.match(ops, /export async function editorGenerateImage\([\s\S]{0,200}\{\s*throw new Error\(IMAGE_GENERATION_NOT_IN_TAB\);\s*\}/);
	assert.match(ops, /export const IMAGE_GENERATION_NOT_IN_TAB =\s*'Pictures are no longer drawn in the browser tab\./);
	assert.doesNotMatch(ops, /gateChromeStill|ChromeGate|gateImageOnDevice|browser-nudenet/);
	assert.equal(existsSync(join(process.cwd(), "packages/actioneditor-editor/editor/local-image-gen.ts")), false);
	assert.deepEqual(familiesForTool("editor_generate_image"), [], "nothing loads in a tab for a picture");
	// What the tab still checks: the stills of a render, and the two sides of a compare.
	for (const file of ["browser-qc.ts", "browser-compare.ts"]) {
		const src = read(`packages/actioneditor-editor/services/${file}`);
		assert.match(src, /const \{ detectNudenetInTab \} = await import\("\.\/browser-nudenet\/client"\)/, file);
		assert.match(src, /await detectNudenetInTab\(bitmap, \{ level \}\)/, file);
	}
	assert.ok(familiesForTool("queue_qc_render").includes("nudenet"));
	assert.ok(familiesForTool("editor_compare_media").includes("nudenet"));
	const client = read("packages/actioneditor-editor/services/browser-nudenet/client.ts");
	assert.match(client, /export async function detectNudenetInTab\(/);
	assert.match(client, /acquire\("nudenet", \{/);
	assert.match(client, /NUDENET_MIRROR_PATH = `models\/\$\{NSFW_MODEL\.repo\}\/resolve\/\$\{NSFW_MODEL\.revision\}\/\$\{NSFW_MODEL\.hfPath\}`/);
	const worker = read("packages/actioneditor-editor/services/browser-nudenet/nudenet.worker.ts");
	assert.match(worker, /executionProviders: \["wasm"\]/);
	assert.match(worker, /mapNsfwScore\(score, \{ strict \}\)/);
	assert.match(worker, /for \(const offset of nsfwCropOffsets\(width, height\)\)/);
	assert.match(worker, /if \(blob\.size < 20_000_000\)\s*throw/);
	const families = read("lib/browser-ai/families/index.ts");
	assert.match(families, /registerFamily\(nudenetFamily\)/);
});

test("the cloud gate takes the account's level: the relay stamps strict, every box gate reads it", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /async function stampNudenetStrict\(/);
	assert.match(relay, /browserAiPreferenceField\(supabase, opts\.userId, "nudenetCloud"\)/);
	assert.match(relay, /normalizeNudenetLevel\([\s\S]{0,120}\{ allowOff: false \}\)/);
	assert.match(relay, /__nudenetStrict: true/);
	// Once, for the Comfy still and the compose job, before a HighLevel workflow's job is queued: that one too.
	assert.equal((relay.match(/opts = await stampNudenetStrict\(supabase, opts\)/g) ?? []).length, 1);
	assert.match(relay, /if \(opts\.tool === "editor_generate_image" \|\| opts\.tool === "editor_compose_image"\) \{[\s\S]{0,260}opts = await stampNudenetStrict\(supabase, opts\);[\s\S]{0,460}if \(opts\.args\?\.\[WORKFLOW_MACHINE_ARG\] !== undefined\) \{/);
	for (const file of ["still-job.mjs", "gate-still.mjs", "rest.mjs", "context-pool.mjs", "nudenet.mjs"]) {
		assert.match(read(`workers/ai-image-video/src/${file}`), /strict/, file);
	}
	assert.match(read("workers/ai-image-video/src/still-job.mjs"), /strict: job\.args\?\.__nudenetStrict === true/);
	assert.match(read("workers/ai-image-video/src/gate-still.mjs"), /detectNudenetJpeg\(bytes, undefined, \{ strict: opts\.strict === true \}\)/);
	assert.match(read("app/api/editor/gate-image/route.ts"), /strict: body\.strict === true/);
});

test("Settings → AI Models: the cloud row cannot turn the check off, and no row is shown for pictures made here (none are)", () => {
	const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /"title": "Nudity check"/);
	assert.match(panel, /NUDENET_CLOUD_LEVELS\.map/);
	assert.doesNotMatch(panel, /nudenetLocal|Images made on this device/);
	assert.match(panel, /nudenetCloud: e\.target\.value as BrowserAiPreference\["nudenetCloud"\]/);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /"Standard \(cloud default\)"/);
	assert.match(read("docs/mcp/where-jobs-run.md"), /__nudenetStrict/);
	assert.match(read("docs/mcp/local-ai-inventory.md"), /Nudity check/);
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/browser-nudenet\.test\.ts/);
});
