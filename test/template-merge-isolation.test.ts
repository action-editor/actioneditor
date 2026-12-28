/**
 * One template's merge entries stay in that template.
 *
 * A save takes its merge list from the shared metadata store. Two faults let a
 * caption entry travel: the export wrote into the store's own array, and an
 * in-place template switch left the store describing the previous template.
 * Saved entries are matched to clips by position, so a stray one could hand
 * another video's words to a caption clip added there later.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { adoptTemplateMetadata } from "../lib/ai-director/load-template-into-store";
import { captionMetaPosition } from "../lib/caption/srt";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";
import { useShotstackMetadataStore as Metadata } from "../packages/actioneditor-editor/stores/shotstack-metadata-store";

const log = console.log;
console.log = () => {}; // The converter logs every clip.

const output = { fps: 30, format: "mp4", size: { width: 1080, height: 1920 } };
const image = (src: string, length = 5) => ({ start: 0, length, asset: { type: "image", src } });
const words = JSON.stringify({
	words: [
		{ text: "polish", start: 0, end: 0.4 },
		{ text: "helps", start: 0.4, end: 0.8 },
	],
	srtHash: "1sfp4",
	srtUrl: "https://x.test/a.txt",
});

const captioned = (): any => ({
	output,
	merge: [
		{ find: "__OPENREEL_EXT__", replace: '{"v":1}' },
		{ find: "__CFS_CAPTION_0_0", replace: words },
	],
	timeline: {
		background: "#000000",
		tracks: [
			{ clips: [{ start: 0, length: 2, asset: { type: "rich-caption", src: "https://x.test/a.txt" } }] },
			{ clips: [image("https://x.test/a.png")] },
		],
	},
});
const plain = (): any => ({
	output,
	merge: [{ find: "__OPENREEL_EXT__", replace: '{"v":1}' }],
	timeline: { background: "#000000", tracks: [{ clips: [image("https://x.test/b.png")] }] },
});

const load = (edit: unknown): any => shotstackToOpenReel(edit as never, { projectName: "t", projectId: "t" });
const REQUIRED = ["__OPENREEL_EXT__", "EDIT_HISTORY"];
/** What `loadTemplateIntoStore` does to the metadata store. */
const open = (edit: unknown) => adoptTemplateMetadata(Metadata as never, load(edit)._shotstack, REQUIRED);
/** What the host's save does: the export is handed the store's own merge array. */
const save = (edit: unknown): any => {
	const project = load(edit);
	return openReelToShotstack({
		...project,
		_shotstack: { ...project._shotstack, merge: Metadata.getState().getMetadata().merge },
	});
};
const keys = (list: Array<{ find: string }> | undefined) => (list ?? []).map((m) => m.find);
const captionKeys = (list: Array<{ find: string }> | undefined) => keys(list).filter((k) => captionMetaPosition(k));

// An export leaves the store alone, new entries and existing ones.
{
	open(captioned());
	const before = structuredClone(Metadata.getState().getMetadata().merge);
	const array = Metadata.getState().getMetadata().merge;
	const edit = save(captioned());
	assert.deepEqual(Metadata.getState().getMetadata().merge, before, "saving writes nothing into the store");
	assert.equal(Metadata.getState().getMetadata().merge, array, "the store still holds its own array");
	assert.ok(captionKeys(edit.merge).length > 0, "the caption template keeps its words");
	assert.notEqual(edit.merge, array, "the export has its own array");
}

// The path that reached production: a clean page load, then a caption template
// saved through the same store, then a clean one.
{
	open(plain());
	save(captioned());
	const leaked = save(plain());
	assert.deepEqual(captionKeys(leaked.merge), [], "no caption entry reaches the next template, even with no switch reset");
	assert.ok(!keys(leaked.merge).some((k) => k.startsWith("CAPTION_SRT")), "nor its subtitle fallback");
}

// Switching replaces the metadata, including what a save prefers over the project.
{
	const first = captioned();
	first.timeline.background = "#ff0000";
	first.timeline.soundtrack = { src: "https://x.test/FIRST.mp3", volume: 1 };
	open(first);
	assert.equal(Metadata.getState().getMetadata().soundtrack?.src, "https://x.test/FIRST.mp3");

	open(plain());
	const meta = Metadata.getState().getMetadata();
	assert.equal(meta.soundtrack, undefined, "the first template's soundtrack is gone");
	assert.equal(meta.background, "#000000", "the background is this template's");
	assert.deepEqual(captionKeys(meta.merge), []);
}

// A save updates these in place and does nothing when they are missing, so
// without them a switched template would lose its extensions.
{
	const bare = plain();
	bare.merge = [];
	open(bare);
	assert.deepEqual(keys(Metadata.getState().getMetadata().merge).sort(), [...REQUIRED].sort());
	Metadata.getState().updateMergeValue("__OPENREEL_EXT__", '{"v":2}');
	assert.equal(
		Metadata.getState().getMetadata().merge?.find((m) => m.find === "__OPENREEL_EXT__")?.replace,
		'{"v":2}',
		"the entry is there to be updated",
	);

	open(plain());
	assert.equal(
		Metadata.getState().getMetadata().merge?.find((m) => m.find === "__OPENREEL_EXT__")?.replace,
		'{"v":1}',
		"a value the template already has is kept",
	);

	adoptTemplateMetadata(Metadata as never, undefined, REQUIRED);
	assert.deepEqual(keys(Metadata.getState().getMetadata().merge).sort(), [...REQUIRED].sort(), "no side-band data at all still works");
}

// Templates already holding a stray entry lose it on their next save, and only then.
{
	const stray = plain();
	stray.merge.push({ find: "__CFS_CAPTION_3_0", replace: words });
	open(stray);
	assert.deepEqual(captionKeys(save(stray).merge), [], "no track 3: dropped");

	const wrongType = plain();
	wrongType.merge.push({ find: "__CFS_CAPTION_0_0", replace: words });
	open(wrongType);
	assert.deepEqual(captionKeys(save(wrongType).merge), [], "an image at that position: dropped");

	const real = captioned();
	open(real);
	const saved = save(real);
	assert.ok(captionKeys(saved.merge).length > 0, "a real caption clip keeps its words");
	for (const key of captionKeys(saved.merge)) {
		const at = captionMetaPosition(key)!;
		assert.match(
			String(saved.timeline.tracks[at.trackIndex]?.clips?.[at.clipIndex]?.asset?.type),
			/caption/,
			`${key} names a caption clip`,
		);
	}
	assert.ok(
		saved.merge.find((m: { find: string; replace: string }) => captionMetaPosition(m.find))?.replace.includes("polish"),
		"the words survive the round trip",
	);

	// And a reload reads them back.
	assert.ok(JSON.stringify(load(saved)).includes("polish"), "reopening the saved template finds its words");
}

// Other plumbing is not caption data and stays.
{
	assert.equal(captionMetaPosition("__CFS_CAPTION_3_0")?.trackIndex, 3);
	assert.equal(captionMetaPosition("__CFS_CAPTION_3_12")?.clipIndex, 12);
	for (const other of ["__OPENREEL_EXT__", "__CFS_NARRATION_3_0", "CAPTION_SRT_0", "__CFS_CAPTION_x_0", 7, null]) {
		assert.equal(captionMetaPosition(other), null);
	}
	// Narration metadata is written at its clip's place in each save (caption
	// tracks go first, so places move); one naming no narration clip goes, as a
	// stray caption entry does. test/shotstack-import-keeps.test.ts follows a
	// real one to its new place.
	const narrated = plain();
	narrated.merge.push({ find: "__CFS_NARRATION_9_0", replace: "{}" });
	open(narrated);
	assert.ok(!keys(save(narrated).merge).includes("__CFS_NARRATION_9_0"), "a stray narration entry is dropped");
}

// The wiring these depend on, which needs a browser to run.
{
	const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

	const loader = read("lib/ai-director/load-template-into-store.ts");
	const adopt = loader.indexOf("adoptTemplateMetadata(useShotstackMetadataStore");
	const loadProject = loader.indexOf("useProjectStore.getState().loadProject(");
	assert.ok(adopt > 0 && loadProject > adopt, "the loader replaces the metadata, then the project");
	assert.ok(!loader.slice(adopt, loadProject).includes("await"), "with no await between them");

	// JSON put over the open template (Script view) often holds neither entry.
	const script = read("packages/actioneditor-editor/editor/ScriptViewDialog.tsx");
	assert.match(
		script,
		/adoptTemplateMetadata\(useShotstackMetadataStore as never, orProject\._shotstack, \[\s*OPENREEL_EXT_MERGE_KEY,\s*EDIT_HISTORY_MERGE_KEY,/,
	);

	const queue = read("lib/editor/generation-queue.ts");
	assert.match(queue, /takeEditorSnapshot\(ps, es, ms\)/, "a generation run snapshots the metadata");
	assert.match(queue, /restoreEditorSnapshot\(snapshot, ps, es, ms\)/, "and puts it back");
	assert.match(queue, /ms\?\.getState\(\)\.setMetadata\(snap\.metadata\)/);

	// The page load: metadata, project and history move as one, and only when the
	// store is free. A run or MCP session keeps the metadata of the project it holds.
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.ok(!/setMetadata\(orProject\._shotstack/.test(host), "no early metadata write before the ownership check");
	assert.ok(!/\.addMergeEntry\(\{ find: (OPENREEL_EXT|EDIT_HISTORY)_MERGE_KEY/.test(host), "no bootstrap into a store this load may not own");
	assert.equal((host.match(/restoreEditHistory\(/g) ?? []).length, 1, "history is hydrated in one place");
	assert.equal((host.match(/\.loadProject\(/g) ?? []).length, 1, "one project load, in the helper");

	const start = host.indexOf("const applyLoadedTemplate = async () => {");
	assert.ok(start > 0, "the helper exists");
	const end = host.indexOf("// Belt-and-suspenders:", start);
	const helper = host.slice(start, end);
	const adoptAt = helper.indexOf("adoptTemplateMetadata(");
	const loadAt = helper.indexOf(".loadProject(");
	assert.ok(adoptAt > 0 && loadAt > adoptAt, "metadata, then the project");
	assert.ok(!helper.slice(adoptAt, loadAt).includes("await"), "with no await between them");
	const restoreAt = helper.indexOf("restoreEditHistory(");
	assert.ok(restoreAt > loadAt, "history after the project: loading clears the stacks");
	assert.ok(!helper.slice(loadAt, restoreAt).includes("await"), "in the same step: nothing saves the emptied stack first");

	const branchesAt = host.indexOf("if (store.generationInProgress) {", end);
	const announceAt = host.indexOf("// Announce that the editor has done its one-time load", branchesAt);
	const branches = host.slice(branchesAt, announceAt);
	const deferred = branches.slice(0, branches.indexOf("} else if (mcpOwnsStore()) {"));
	assert.ok(deferred.includes("if (mcpOwnsStore()) {") && deferred.indexOf("return;") < deferred.indexOf("applyLoadedTemplate()"), "a deferred load still yields to an MCP session");
	assert.ok(deferred.includes("void applyLoadedTemplate()"), "a deferred load brings its metadata when it runs");
	const skipped = branches.slice(branches.indexOf("} else if (mcpOwnsStore()) {"), branches.lastIndexOf("} else {"));
	assert.ok(!skipped.includes("applyLoadedTemplate"), "a skipped load touches nothing");
	assert.ok(branches.slice(branches.lastIndexOf("} else {")).includes("await applyLoadedTemplate()"), "a free store loads now");
}

console.log = log;
console.log("template-merge-isolation.test.ts: all assertions passed");
