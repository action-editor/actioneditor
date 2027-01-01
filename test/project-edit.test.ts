/**
 * The open project as the edit that is saved (lib/editor/project-edit.ts).
 *
 * The editor's save and the copy of unsaved changes that stays in the browser
 * are built by one function, in one step: a page that closes can wait for
 * nothing. These run it over the editor's own store, with a template opened as
 * the editor opens it, and bring such a copy back into the store.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentFingerprint, syncedTemplate } from "../lib/template/sync";
import { autoSaveManager } from "../packages/actioneditor-editor/services/auto-save";

const T1 = "2027-01-01T10:00:00.000Z";
const T2 = "2027-01-01T10:05:00.000Z";
const TPL = "tpl-project-edit";
const OTHER = "tpl-project-edit-other";
const CONTEXT = { templatesApiBase: "/api/editor/shotstack-templates", templatesApiQuery: "" } as never;
const VIDEO_URL = "https://media.test/a.mp4";
const IMAGE_URL = "https://media.test/a.png";
const BAR_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" fill="#e33"/></svg>';

// The mask engine draws on an OffscreenCanvas; loading and listing masks draws nothing.
(globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas ??= class {
	width: number;
	height: number;
	constructor(width: number, height: number) {
		this.width = width;
		this.height = height;
	}
	getContext() {
		return {};
	}
};

/** A template as ShotStack authors it: a title, an SVG, a video and an image, with a merge field of its own. */
const authored = (title: string) => ({
	timeline: {
		background: "#112233",
		tracks: [
			{
				clips: [
					{
						asset: { type: "text", text: title, width: 800, font: { family: "Inter", size: 56, color: "#ffffff" } },
						start: 0,
						length: 6,
					},
					{
						asset: { type: "text", text: "{{HEADLINE}}", width: 800, font: { family: "Inter", size: 56, color: "#ffffff" } },
						start: 6,
						length: 2,
					},
				],
			},
			{
				clips: [
					{ asset: { type: "svg", src: BAR_SVG }, start: 0, length: 6, position: "left", offset: { x: 0.05, y: 0.1 }, width: 324, height: 162 },
				],
			},
			{ clips: [{ asset: { type: "video", src: VIDEO_URL }, start: 0, length: 6 }] },
			{ clips: [{ asset: { type: "image", src: IMAGE_URL }, start: 0, length: 6 }] },
		],
	},
	merge: [{ find: "HEADLINE", replace: "Spring sale" }],
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
});

const rows = new Map<string, { id: string; name: string; edit: Record<string, unknown>; updated_at: string }>();
let fetches: string[] = [];
globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
	const url = String(input);
	fetches.push(`${init?.method ?? "GET"} ${url}`);
	const row = rows.get(/\/shotstack-templates\/([^/?]+)/.exec(url)?.[1] ?? "");
	if (row) {
		if (init?.method === "PATCH") {
			row.edit = JSON.parse(String(init.body)).edit;
			row.updated_at = T2;
		}
		return new Response(JSON.stringify(row));
	}
	if (url === IMAGE_URL || url === VIDEO_URL) return new Response(new Uint8Array([1, 2, 3]));
	return new Response("not here", { status: 404 });
}) as typeof fetch;
console.log = console.info = console.warn = () => {};

async function editor() {
	const [loader, store, engines, metadata, builder, automation] = await Promise.all([
		import("../lib/ai-director/load-template-into-store"),
		import("../packages/actioneditor-editor/stores/project-store"),
		import("../packages/actioneditor-editor/stores/engine-store"),
		import("../packages/actioneditor-editor/stores/shotstack-metadata-store"),
		import("../lib/editor/project-edit"),
		import("../lib/editor/automation"),
	]);
	await builder.loadProjectEdit();
	rows.set(TPL, { id: TPL, name: "Spring", edit: authored("Opening title"), updated_at: T1 });
	rows.set(OTHER, { id: OTHER, name: "Other", edit: authored("Another one"), updated_at: T1 });
	const open = (templateId = TPL) =>
		loader.loadTemplateIntoStore({ templateId, context: CONTEXT, hydrateMedia: false });
	const s = () => store.useProjectStore.getState();
	const title = () => {
		const clip = engines.useEngineStore.getState().getTitleEngine()?.getAllTextClips().find((c) => c.startTime === 0);
		assert.ok(clip, "the title");
		return clip;
	};
	return { ...loader, ...builder, ...automation, ...metadata, useProjectStore: store.useProjectStore, open, s, title };
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const clipsOf = (edit: unknown) =>
	(edit as { timeline: { tracks: Array<{ clips: Array<{ asset: Record<string, unknown>; start: number }> }> } }).timeline.tracks.flatMap(
		(track) => track.clips,
	);

test("an edit built for the copy or the editor's save is the one an agent's save writes", async () => {
	const ed = await editor();
	await ed.open();
	ed.s().updateTextContent(ed.title().id, "Summer title");
	// What ShotStack has no field for, which goes into the edit's own merge field.
	assert.ok(ed.s().applyTextAnimationPreset(ed.title().id, "typewriter" as never, 0.6, 0.4));
	const graphicsTrack = ed.s().project.timeline.tracks.find((t) => t.type === "graphics");
	assert.ok(graphicsTrack);
	ed.s().createShapeClip(graphicsTrack.id, 0.5, "rectangle" as never, 4, {
		fill: { type: "solid", color: "#22cc88", opacity: 1 },
	} as never);

	const { edit, mergeValues, extensions, leavesFilesOut } = ed.buildProjectEdit("row");
	assert.equal(leavesFilesOut, false);
	assert.ok(extensions, "the live engines were read");
	const built = plain(edit);
	assert.deepEqual(
		clipsOf(built)
			.map((clip) => clip.asset.type)
			.sort(),
		["image", "shape", "svg", "text", "text", "video"],
	);
	assert.equal(clipsOf(built).find((clip) => clip.asset.type === "text")?.asset.text, "Summer title");
	const merge = (built as { merge?: Array<{ find: string; replace: string }> }).merge ?? [];
	assert.equal(clipsOf(built).find((clip) => clip.start === 6)?.asset.text, "{{ HEADLINE }}", "a merge field's clip keeps its token");
	assert.equal(merge.find((m) => m.find === "HEADLINE")?.replace, "Spring sale");
	for (const [key, value] of Object.entries(mergeValues)) {
		assert.equal(merge.filter((m) => m.find.includes(key)).length, 1, `${key} once`);
		assert.equal(merge.find((m) => m.find.includes(key))?.replace, value);
	}

	await ed.saveProjectAsTemplate(CONTEXT, "Spring", { templateId: TPL });
	const row = rows.get(TPL);
	assert.ok(row);
	assert.equal(contentFingerprint(built), contentFingerprint(row.edit));
});

test("building it changes nothing in the editor, and the saved template reads back the same", async () => {
	const ed = await editor();
	await ed.open();
	assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false, "just opened");
	ed.s().updateTextContent(ed.title().id, "Changed");
	assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
	const before = {
		project: ed.s().project,
		undo: ed.s().clipUndoStack,
		metadata: ed.useShotstackMetadataStore.getState().getMetadata(),
		hash: autoSaveManager.projectHash(),
	};
	// The newest step sits in a short wait before it reaches the undo stack: it is in this edit.
	const first = plain(ed.buildProjectEdit("row").edit);
	const second = plain(ed.buildProjectEdit("device").edit);
	assert.equal(contentFingerprint(first), contentFingerprint(second), "with no file of this browser, both are one edit");
	assert.equal(ed.s().project, before.project);
	assert.deepEqual(ed.useShotstackMetadataStore.getState().getMetadata(), before.metadata, "the save notes its blobs, not the builder");
	assert.equal(autoSaveManager.projectHash(), before.hash);
	assert.ok(JSON.stringify(first).includes("EDIT_HISTORY"));

	// Opened again from what was written, and built with nothing touched: no change to offer.
	rows.set(TPL, { id: TPL, name: "Spring", edit: first as Record<string, unknown>, updated_at: T2 });
	await ed.open();
	assert.equal(ed.title().text, "Changed");
	assert.equal(contentFingerprint(plain(ed.buildProjectEdit("row").edit)), contentFingerprint(first));
});

test("a file that is only in this browser: its copy names it, the account's template leaves it out", async () => {
	const ed = await editor();
	await ed.open();
	const { project } = ed.s();
	const image = project.mediaLibrary.items.find((item) => item.type === "image");
	assert.ok(image);
	ed.useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: {
				...project.mediaLibrary,
				items: project.mediaLibrary.items.map((item) =>
					item.id === image.id ? { ...item, blob: new Blob(["bytes"]), originalUrl: "blob:https://site.test/1" } : item,
				),
			},
		},
	});
	const srcOfImage = (edit: unknown) => clipsOf(edit).find((clip) => clip.asset.type === "image")?.asset.src;

	const device = ed.buildProjectEdit("device");
	assert.equal(srcOfImage(device.edit), `local://${image.id}`);
	assert.equal(device.leavesFilesOut, false);
	assert.equal(ed.hasFilesOnlyHere(), true);

	const row = ed.buildProjectEdit("row");
	assert.equal(row.leavesFilesOut, true);
	assert.ok(!JSON.stringify(row.edit).includes("local://"), "another computer cannot open it");
	assert.ok(!JSON.stringify(row.edit).includes("blob:https"), "nor an address that dies with the page");

	// Named already, as in changes that were brought back: still not in the account's template.
	const named = ed.s().project;
	ed.useProjectStore.setState({
		project: {
			...named,
			mediaLibrary: {
				...named.mediaLibrary,
				items: named.mediaLibrary.items.map((item) =>
					item.id === image.id ? { ...item, originalUrl: `local://${image.id}` } : item,
				),
			},
		},
	});
	assert.equal(ed.buildProjectEdit("row").leavesFilesOut, true);
	assert.ok(!JSON.stringify(ed.buildProjectEdit("row").edit).includes("local://"));
	assert.equal(srcOfImage(ed.buildProjectEdit("device").edit), `local://${image.id}`);
});

test("only the open template's own project is copied or saved for it", async () => {
	const ed = await editor();
	await ed.open();
	assert.equal(ed.holdsOwnProject(TPL), true);
	assert.equal(ed.holdsOwnProject(OTHER), false, "another template's page does not write this one");
	await ed.open(OTHER);
	assert.equal(ed.holdsOwnProject(TPL), false, "between two templates, while the page still has the first one's id");
	ed.useProjectStore.setState({ generationInProgress: true } as never);
	try {
		assert.equal(ed.holdsOwnProject(OTHER), false, "a Generate run has its own project in the store");
	} finally {
		ed.useProjectStore.setState({ generationInProgress: false } as never);
	}
	assert.equal(ed.holdsOwnProject(OTHER), true);
});

test("a table row on the canvas is in no edit, and building one leaves it there", async () => {
	const ed = await editor();
	const { loadRowIntoEditor } = await import("../packages/actioneditor-editor/editor/generate/row-preview");
	const { useEngineStore } = await import("../packages/actioneditor-editor/stores/engine-store");
	const inEngines = () => {
		const { getTitleEngine, getGraphicsEngine } = useEngineStore.getState();
		return plain([getTitleEngine()?.exportTextClips(), getGraphicsEngine()?.getAllShapeClips(), getGraphicsEngine()?.getAllSVGClips()]);
	};
	const textsOf = (edit: unknown) => clipsOf(edit).flatMap(({ asset }) => (asset.type === "text" ? [asset.text] : []));
	await ed.open();
	const own = contentFingerprint(plain(ed.buildProjectEdit("row").edit));
	await loadRowIntoEditor({ HEADLINE: "From the row" });
	const withTheRow = inEngines();
	assert.ok(JSON.stringify(withTheRow).includes("From the row"));
	assert.deepEqual([ed.rowShown(), ed.holdsOwnProject(TPL)], [true, true]);
	assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false, "looking at a row changes nothing");
	assert.equal(contentFingerprint(plain(ed.buildProjectEdit("row").edit)), own);
	assert.deepEqual(inEngines(), withTheRow, "the canvas still draws the row");

	// What is changed under it is in the edit, and the editor does not move.
	ed.s().updateTextContent(ed.title().id, "Changed under the row");
	assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
	const before = { project: ed.s().project, engines: inEngines(), hash: autoSaveManager.projectHash() };
	const edit = plain(ed.buildProjectEdit("device").edit);
	assert.deepEqual(textsOf(edit), ["Changed under the row", "{{ HEADLINE }}"]);
	assert.ok(!JSON.stringify(edit).includes("From the row"));
	assert.equal(ed.s().project, before.project, "the store was not written: the canvas plays from it");
	assert.deepEqual(inEngines(), before.engines);
	assert.equal(autoSaveManager.projectHash(), before.hash);

	// A Generate run puts the project back as it was, so it takes nothing off and shows no other row.
	ed.useProjectStore.setState({ generationInProgress: true } as never);
	try {
		assert.deepEqual([ed.rowShown(), ed.takeRowOff()], [false, false]);
		await assert.rejects(loadRowIntoEditor({ HEADLINE: "Another" }), /A Generate run is using the editor/);
	} finally {
		ed.useProjectStore.setState({ generationInProgress: false } as never);
	}
	assert.equal(ed.rowShown(), true);

	// Off the canvas, the project is what the edit had.
	assert.equal(ed.takeRowOff(), true);
	assert.deepEqual([ed.rowShown(), ed.takeRowOff()], [false, false]);
	assert.ok(!JSON.stringify(inEngines()).includes("From the row"));
	assert.equal(contentFingerprint(plain(ed.buildProjectEdit("device").edit)), contentFingerprint(edit));
	assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "the change under it is still to be saved");
});

test("the edit for a row's own template has that row as it is shown", async () => {
	const ed = await editor();
	const { loadRowIntoEditor } = await import("../packages/actioneditor-editor/editor/generate/row-preview");
	await ed.open();
	const headlineIn = (forRow?: string) => {
		const { merge } = plain(ed.buildProjectEdit("row", forRow).edit) as unknown as { merge: Array<{ find: string; replace: string }> };
		return merge.find((m) => m.find === "HEADLINE")?.replace;
	};
	const own = headlineIn();
	await loadRowIntoEditor({ HEADLINE: "From the row" }, { rowId: "row-1" });
	assert.deepEqual([ed.isShownRow("row-1"), ed.isShownRow("row-2")], [true, false]);
	assert.deepEqual([headlineIn("row-1"), headlineIn("row-2"), headlineIn()], ["From the row", own, own]);
	assert.equal(ed.takeRowOff(), true);
	assert.deepEqual([ed.isShownRow("row-1"), headlineIn("row-1")], [false, own]);
});

test("changes brought back are in the editor, with their undo steps, as changes still to be saved", async () => {
	const ed = await editor();
	await ed.open();
	ed.s().updateTextContent(ed.title().id, "Typed before the reload");
	const edit = plain(ed.buildProjectEdit("device").edit) as unknown as Record<string, unknown>;
	const steps = ed.s().clipUndoStack.length;
	assert.ok(steps > 0);

	// The page is opened again: the template as it was last saved.
	await ed.open();
	assert.equal(ed.title().text, "Opening title");
	const synced = syncedTemplate(TPL);
	assert.equal(synced?.updatedAt, T1);
	fetches = [];
	await ed.loadTemplateIntoStore({ templateId: TPL, context: CONTEXT, hydrateMedia: false, restore: { edit, name: "Spring" } });
	assert.equal(ed.title().text, "Typed before the reload");
	assert.equal(ed.s().clipUndoStack.length, steps);
	assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "the next save writes them");
	assert.deepEqual(syncedTemplate(TPL), synced, "what the page knows of the saved template stands");
	assert.deepEqual(
		fetches.filter((f) => f.includes("shotstack-templates")),
		[],
		"nothing is asked of the account",
	);
	assert.equal(ed.holdsOwnProject(TPL), true);

	// Undone, the title is the one from before.
	await ed.s().undo();
	assert.equal(ed.title().text, "Opening title");

	// A Generate run has the store: the changes wait, and the run's project stays.
	ed.useProjectStore.setState({ generationInProgress: true } as never);
	const during = ed.s().project;
	try {
		await assert.rejects(
			ed.loadTemplateIntoStore({ templateId: TPL, context: CONTEXT, hydrateMedia: false, restore: { edit, name: "Spring" } }),
		);
		assert.equal(ed.s().project, during);
	} finally {
		ed.useProjectStore.setState({ generationInProgress: false } as never);
	}
});
