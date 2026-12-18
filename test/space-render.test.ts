/**
 * Exports rendered on a person's own Hugging Face Space, straight from their
 * browser with no account:
 * lib/node-link/browser-spaces.ts, packages/actioneditor-editor/services/
 * space-render.ts and project-put-local.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { spaceOrigin } from "../lib/node-link/browser-spaces";
import { identityFromNodeKey, parseTrustedKeys } from "../lib/node-link/env-keys";
import { generateIdentity } from "../lib/node-link/identity";
import { encodeNodeKey, formatTrustedKey } from "../lib/node-link/env-keys";
import { parsePutLocalArgs, PROJECT_PUT_LOCAL_DESCRIPTOR } from "../packages/actioneditor-editor/services/project-put-local";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
const SHA = "a".repeat(64);
const input = `http://127.0.0.1:43210/input/${SHA}?k=tok_en-1`;

test("Space address: from its hf.space origin or its huggingface.co page, nothing else", () => {
	assert.equal(spaceOrigin("https://jo-action-editor.hf.space/"), "https://jo-action-editor.hf.space");
	assert.equal(spaceOrigin("jo-action-editor.hf.space"), "https://jo-action-editor.hf.space");
	assert.equal(spaceOrigin("https://huggingface.co/spaces/Jo/action_editor.v2"), "https://jo-action-editor-v2.hf.space");
	assert.equal(spaceOrigin("http://127.0.0.1:7860"), "http://127.0.0.1:7860");
	assert.equal(spaceOrigin("http://jo.hf.space"), null);
	assert.equal(spaceOrigin("https://evil.example.com"), null);
	assert.equal(spaceOrigin("https://huggingface.co/models/x/y"), null);
});

test("setup values: the Space's key round-trips and its trusted line names this browser", async () => {
	const space = await generateIdentity({ extractable: true });
	const browser = await generateIdentity({ extractable: false });
	const key = await encodeNodeKey(space);
	assert.match(key, /^nk1\./);
	assert.equal((await identityFromNodeKey(key)).nodeId, space.nodeId);
	const { keys, bad } = await parseTrustedKeys(formatTrustedKey(browser.pubkey, "browser"));
	assert.deepEqual(bad, []);
	assert.equal(keys[0]?.nodeId, browser.nodeId);
});

test("project_put_local: reads files only from the Space's own input address", () => {
	const ok = parsePutLocalArgs({
		templateId: "local_abc",
		name: "Ad",
		edit: { timeline: {} },
		media: [{ blobId: "m1", src: input, type: "video", name: "clip.mp4" }],
	});
	assert.equal(ok.media[0]?.src, input);
	const bad = (media: unknown[], templateId = "local_abc") => () => parsePutLocalArgs({ templateId, edit: {}, media });
	assert.throws(bad([{ blobId: "m1", src: "https://evil.example.com/x", type: "video" }]), /input address/);
	assert.throws(bad([{ blobId: "m1", src: `http://10.0.0.5:80/input/${SHA}?k=x`, type: "video" }]), /input address/);
	assert.throws(bad([{ blobId: "m1", src: `${input}&x=1`, type: "video" }]), /input address/);
	assert.throws(bad([{ blobId: "../x", src: input, type: "video" }]), /blobId/);
	assert.throws(bad([{ blobId: "m1", src: input, type: "script" }]), /type/);
	assert.throws(bad([], "tpl_123"), /local template/);
	assert.equal(PROJECT_PUT_LOCAL_DESCRIPTOR.core, false);
});

test("project_put_local is in both bridge catalogs and runs in the page", () => {
	const s = read("lib/agent-bridge/run-tool.ts");
	assert.equal(s.match(/await projectPutLocalDescriptor\(\)/g)?.length, 2);
	assert.match(s, /if \(tool === "project_put_local"\) \{\s*const \{ projectPutLocal \}/);
});

test("export: the person's order picks the place; a guest's Space renders; a project not saved yet is saved first, by the person", () => {
	const tb = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	// The order (lib/node-link/router.ts), with a signed-in page's Spaces left out: its project is on the account.
	assert.match(tb, /return workPlan\("export", \{ deviceCan, cloud \}\)\.filter\(\(step\) => step\.place !== "space" \|\| !cloud\);/);
	assert.match(tb, /const plan = request\.kind === "video" \? exportPlan\(!noVideoEncoderHere\(ceiling\) && !beyondDevice\) : \[\];/);
	assert.match(tb, /if \(request\.kind === "video" && plan\[0\]\) beyondDevice = plan\[0\]\.place !== "device";/);
	assert.match(tb, /if \(err instanceof SpaceRenderNotSaved\) throw new Error\(t\("exportRun\.space\.saveFirst"\)\)/);
	// The Spaces come before the guest's "needs an account" refusal; one that fails hands on to the next place.
	const run = tb.slice(tb.indexOf("const runBackendExport = useCallback("));
	assert.ok(run.indexOf("for (const [i, step] of spaceSteps.entries())") < run.indexOf('t("exportRun.tooLarge"'));
	assert.match(run, /if \(nextPlace === "device"\) return RUN_HERE_NEXT;\s*if \(nextPlace !== "cloud"\) throw lastSpaceError;/);
	assert.match(tb, /if \(answer === RUN_HERE_NEXT\) hereNext = true;/);
	assert.match(tb, /if \(request\.kind === "video" && \(!beyondDevice \|\| hereNext\)\) \{/);
	// The still branch is named, so a video rendered elsewhere never falls into it.
	assert.match(tb, /\} else if \(request\.kind === "image"\) \{\s*setExportState/);
	const sr = read("packages/actioneditor-editor/services/space-render.ts");
	// Saved first, so the Space renders what reopening would show; sharpening stays this browser's choice.
	// A first save reloads the editor at the project's new address, so it is never made mid-export.
	assert.ok(sr.indexOf("if (!openProjectIsLocal()) throw new SpaceRenderNotSaved();") < sr.indexOf("await hostSave({ attach: false })"));
	assert.ok(sr.indexOf("await hostSave({ attach: false })") < sr.indexOf("readLocalTemplate(templateId)"));
	assert.match(sr, /prepareSources: false/);
	assert.doesNotMatch(sr, /fetch\(["'`]\/api/);
});
