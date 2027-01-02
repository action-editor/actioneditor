/**
 * A tab left open must not write its older copy over a newer save.
 *
 * Issue 5: an editor tab autosaved its whole copy over work an agent had saved
 * through the MCP since the tab loaded. The route already refused a save naming
 * an older `updated_at`, but the editor never sent one. Now every edit save
 * does; a refused save reads the row, and only a different edit is treated as
 * someone else's work. The MCP's save without a templateId goes back onto the
 * template the session holds instead of adding a row and a pipeline group each
 * time (D8).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { Project } from "@actioneditor/core";
import { assignSavedTemplate } from "../lib/bulk-generate/assign-saved-template";
import {
	adoptVersionIfEditUnchanged,
	decideOnNewerRow,
	decideRefusedSave,
	editFingerprint,
	isTemplateChangedResponse,
	MCP_TEMPLATE_CHANGED_MESSAGE,
	mcpTemplateChangedMessage,
	noteTemplateSynced,
	recordSavedRow,
	resetSyncedTemplates,
	resolveMcpSaveTarget,
	saveFailureReason,
	savedStateFields,
	syncedTemplate,
	TemplateConflictError,
	versionIfOnlyRowFieldsChanged,
} from "../lib/template/sync";
import {
	currentVersionFromRefusal,
	TEMPLATE_CHANGED,
	TemplateChangedError,
	templateChangedDetails,
} from "../lib/template/version";
import { autoSaveManager } from "../packages/actioneditor-editor/services/auto-save";
import {
	bindProjectToTemplate,
	boundTemplateFor,
	resetProjectTemplateBindings,
} from "../packages/actioneditor-editor/services/project-template-binding";
import { readSource } from "./helpers/read-source";

const read = (path: string) => readFileSync(path, "utf8");
const HOST = "app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx";

const T1 = "2026-11-19T10:00:00.000Z";
const T2 = "2026-11-19T10:05:00.000Z";
const editA = { timeline: { tracks: [{ clips: [{ asset: { type: "text", text: "A" } }] }] }, output: { format: "mp4" } };
const editB = { timeline: { tracks: [{ clips: [{ asset: { type: "text", text: "B" } }] }] }, output: { format: "mp4" } };

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
	const warn = console.warn;
	console.warn = () => {};
	try {
		return await fn();
	} finally {
		console.warn = warn;
	}
}

test("an edit's fingerprint ignores key order and undefined fields, and tells edits apart", () => {
	const reordered = { output: { format: "mp4" }, timeline: editA.timeline, extra: undefined };
	assert.equal(editFingerprint(editA), editFingerprint(reordered));
	assert.notEqual(editFingerprint(editA), editFingerprint(editB));
	assert.ok(editFingerprint(editA).length > 0);
});

test("the version is recorded after every PATCH, with the edit the row now holds", () => {
	resetSyncedTemplates();
	// Load.
	noteTemplateSynced("tpl", T1, editA);
	assert.deepEqual(syncedTemplate("tpl"), { updatedAt: T1, fingerprint: editFingerprint(editA) });
	// The edit save: the route's answer is the next version, and its edit is what the page holds.
	assert.equal(recordSavedRow("tpl", { updated_at: T2, edit: editB }, editA), T2);
	assert.deepEqual(syncedTemplate("tpl"), { updatedAt: T2, fingerprint: editFingerprint(editB) });
	// An answer without the edit falls back to what was sent.
	assert.equal(recordSavedRow("tpl", { updated_at: T1 }, editA), T1);
	assert.equal(syncedTemplate("tpl")?.fingerprint, editFingerprint(editA));
	// An answer without a version keeps the version held, beside the edit just written,
	// so the next save is refused once and then finds its own edit in the row.
	assert.equal(recordSavedRow("tpl", null, editB), null);
	assert.deepEqual(syncedTemplate("tpl"), { updatedAt: T1, fingerprint: editFingerprint(editB) });

	// The page's projects PATCH: the version moves, the edit does not.
	noteTemplateSynced("tpl", T1, editA);
	assert.equal(adoptVersionIfEditUnchanged("tpl", { updated_at: T2, edit: editA }), T2);
	assert.equal(syncedTemplate("tpl")?.updatedAt, T2);
	// ...unless a save from elsewhere landed just before it: that version is not taken.
	noteTemplateSynced("tpl", T1, editA);
	assert.equal(adoptVersionIfEditUnchanged("tpl", { updated_at: T2, edit: editB }), null);
	assert.equal(syncedTemplate("tpl")?.updatedAt, T1, "the next save is still checked against the old version");
	resetSyncedTemplates();
	assert.equal(adoptVersionIfEditUnchanged("tpl", { updated_at: T2, edit: editA }), null, "nothing held, nothing adopted");
});

test("a 409 is a conflict only when it says TEMPLATE_CHANGED, not for a read-only built-in", () => {
	assert.equal(isTemplateChangedResponse(409, { error: TEMPLATE_CHANGED }), true);
	assert.equal(
		isTemplateChangedResponse(409, { error: "Built-in template is read-only; clone it first" }),
		false,
	);
	assert.equal(isTemplateChangedResponse(400, { error: TEMPLATE_CHANGED }), false);
	assert.equal(isTemplateChangedResponse(409, null), false);
});

test("the 409 decision: same edit retries, someone else's edit asks, nothing of ours to lose loads it", () => {
	const held = editFingerprint(editA);
	const other = editFingerprint(editB);
	const mine = editFingerprint({ ...editA, mine: true });
	const decide = (o: Partial<Parameters<typeof decideRefusedSave>[0]>) =>
		decideRefusedSave({
			serverFingerprint: other,
			syncedFingerprint: held,
			outgoingFingerprint: mine,
			hasUnsavedChanges: true,
			alreadyRetried: false,
			...o,
		});
	assert.equal(decide({ serverFingerprint: held }), "retry", "a rename or a change of projects moved the version");
	assert.equal(decide({ serverFingerprint: mine }), "retry", "the row already holds what is being written");
	assert.equal(decide({}), "conflict", "both sides changed the edit: the person chooses");
	assert.equal(decide({ hasUnsavedChanges: null }), "conflict", "not knowing counts as having changes");
	assert.equal(decide({ outgoingFingerprint: held }), "load-newer", "this tab would write what it loaded");
	assert.equal(
		decide({ outgoingFingerprint: mine, hasUnsavedChanges: false }),
		"load-newer",
		"nothing changed since the last save",
	);
	assert.equal(decide({ serverFingerprint: "" }), "conflict", "an unreadable row is not taken as safe");
	assert.equal(
		decide({ serverFingerprint: held, alreadyRetried: true }),
		"conflict",
		"refused again after a retry (or after Keep mine): a further save landed",
	);
});

test("a tab coming back into view adopts, loads or asks", () => {
	const synced = { updatedAt: T1, fingerprint: editFingerprint(editA) };
	const at = (o: Partial<Parameters<typeof decideOnNewerRow>[0]>) =>
		decideOnNewerRow({
			serverUpdatedAt: T2,
			serverFingerprint: editFingerprint(editB),
			synced,
			hasUnsavedChanges: false,
			...o,
		});
	assert.equal(at({ serverUpdatedAt: "2026-11-19T10:00:00+00:00" }), "current", "one instant, two spellings");
	assert.equal(at({ serverFingerprint: editFingerprint(editA) }), "adopt-version");
	assert.equal(at({}), "load-newer");
	assert.equal(at({ hasUnsavedChanges: true }), "conflict");
	assert.equal(at({ synced: null }), "current", "nothing held, nothing to compare");
	assert.equal(at({ synced: { updatedAt: T1, fingerprint: "" } }), "current");
});

test("the MCP save target: explicit id wins, asNew posts, unbound posts, bound saves onto that id", () => {
	assert.deepEqual(resolveMcpSaveTarget({ explicitId: " tpl-x ", asNew: true, boundTemplateId: "tpl-b" }), {
		templateId: "tpl-x",
		inferred: false,
	});
	assert.deepEqual(resolveMcpSaveTarget({ asNew: true, boundTemplateId: "tpl-b" }), {
		templateId: undefined,
		inferred: false,
	});
	assert.deepEqual(resolveMcpSaveTarget({ boundTemplateId: null }), { templateId: undefined, inferred: false });
	assert.deepEqual(resolveMcpSaveTarget({ boundTemplateId: "tpl-b" }), { templateId: "tpl-b", inferred: true });
	assert.deepEqual(
		resolveMcpSaveTarget({ boundTemplateId: "local_abc123" }),
		{ templateId: undefined, inferred: false },
		"a template kept only in this browser has no row to write",
	);
});

test("two saves without a templateId from one session give one template and one group", () => {
	resetProjectTemplateBindings();
	const projectId = "editor-begin-project";
	// First save of a fresh editor_begin project: nothing bound, so a new row.
	const first = resolveMcpSaveTarget({ boundTemplateId: boundTemplateFor(projectId) });
	assert.equal(first.templateId, undefined);
	const created = "tpl-created";
	bindProjectToTemplate(projectId, created); // saveProjectAsTemplate binds the row it made
	const one = assignSavedTemplate(null, { templateId: created, name: "Pitch", ratioId: "9:16" });
	assert.equal(one.action, "new-group");
	// Second save: onto that row, and the pipeline already has it.
	const second = resolveMcpSaveTarget({ boundTemplateId: boundTemplateFor(projectId) });
	assert.deepEqual(second, { templateId: created, inferred: true });
	const two = assignSavedTemplate(one.bulk, { templateId: created, name: "Pitch", ratioId: "9:16" });
	assert.equal(two.action, "unchanged");
	const holding = (two.bulk.groups ?? []).filter((g) =>
		Object.values(g.templatesByRatio ?? {}).some((v) => v === created),
	);
	assert.equal(holding.length, 1, "one group, where every save used to add Pitch 2, Pitch 3");
	resetProjectTemplateBindings();
});

test("a refused save says which save won and when, and that nothing was overwritten", async () => {
	const details = templateChangedDetails({
		name: "Launch ad",
		currentUpdatedAt: T2,
		expectedUpdatedAt: T1,
	});
	assert.equal(details.current_updated_at, T2);
	assert.equal(details.expected_updated_at, T1);
	assert.match(details.message, /“Launch ad”/);
	assert.ok(details.message.includes(T2) && details.message.includes(T1));
	assert.match(details.message, /nothing was overwritten/);
	assert.equal(currentVersionFromRefusal({ error: TEMPLATE_CHANGED, ...details }), T2);
	assert.equal(currentVersionFromRefusal({ error: TEMPLATE_CHANGED, current_updated_at: "soon" }), null);
	assert.equal(currentVersionFromRefusal(null), null);

	const err = new TemplateChangedError("tpl", T2);
	assert.equal(err.currentUpdatedAt, T2);
	assert.ok(err.message.includes(T2));
	assert.equal(new TemplateChangedError("tpl").currentUpdatedAt, null, "older callers still construct it");

	const agent = mcpTemplateChangedMessage(T2);
	assert.ok(agent.includes(T2));
	assert.match(agent, /editor_open \{ templateId \}/);
	assert.match(agent, /asNew: true/);
	assert.match(agent, /force: true/);
	assert.equal(mcpTemplateChangedMessage(null), MCP_TEMPLATE_CHANGED_MESSAGE);

	const { templatePatchErrorBody } = await import("../lib/editor/template-routes");
	assert.deepEqual(templatePatchErrorBody({ error: "Not found" }), { error: "Not found" });
	assert.deepEqual(templatePatchErrorBody({ error: TEMPLATE_CHANGED, details }), {
		error: TEMPLATE_CHANGED,
		...details,
	});

	// The check stays in the write itself: read, then update only where the
	// version is still the one read, so two saves cannot both pass. (A save of an
	// edit that names no version writes only over the row its edit history was
	// merged with too, and merges again when another save got there first.)
	const routes = read("lib/editor/template-routes.ts");
	assert.match(routes, /let rowVersion: string = existing\.updated_at \?\? "";/);
	assert.match(routes, /if \(conditioned\(\)\) update = update\.eq\("updated_at", rowVersion\);/);
	assert.equal(
		(routes.match(/error: TEMPLATE_CHANGED,\n\t+details: templateChangedDetails\(/g) ?? []).length,
		3,
		"every refusal (before the write, at it, and a save that keeps losing the race) names the save that won",
	);
	for (const surface of ["editor", "ghl"]) {
		const route = read(`app/api/${surface}/shotstack-templates/[id]/route.ts`);
		assert.match(route, /if \(!res\.ok\) return Response\.json\(templatePatchErrorBody\(res\), \{ status: res\.status \}\);/);
	}
});

test("after a refused overwrite the MCP saves again only when the row's edit is the one it holds", async () => {
	resetSyncedTemplates();
	noteTemplateSynced("tpl", T1, editA);
	const answer = (body: unknown, status = 200) =>
		(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
	const base = { templatesApiBase: "/api/editor/shotstack-templates", templateId: "tpl" };
	const reordered = { output: { format: "mp4" }, timeline: editA.timeline };
	assert.equal(
		await versionIfOnlyRowFieldsChanged({ ...base, fetchImpl: answer({ updated_at: T2, edit: reordered }) }),
		T2,
		"renamed elsewhere: save onto the new version",
	);
	assert.equal(
		await versionIfOnlyRowFieldsChanged({ ...base, fetchImpl: answer({ updated_at: T2, edit: editB }) }),
		null,
		"edited elsewhere: refuse",
	);
	assert.equal(await versionIfOnlyRowFieldsChanged({ ...base, fetchImpl: answer({}, 404) }), null);
	resetSyncedTemplates();
	let called = false;
	const spy = (async () => {
		called = true;
		return new Response("{}");
	}) as unknown as typeof fetch;
	assert.equal(await versionIfOnlyRowFieldsChanged({ ...base, fetchImpl: spy }), null);
	assert.equal(called, false, "nothing held: no fetch, no retry");
});

test("a failed save says why", () => {
	assert.match(saveFailureReason(new Error("Save failed: 401 Unauthorized")), /signed out/);
	assert.match(saveFailureReason(new Error("Save failed: 403 Forbidden")), /cannot change this template/);
	assert.match(saveFailureReason(new Error("Save failed: 404 Not found")), /no longer exists/);
	assert.match(saveFailureReason(new TypeError("Failed to fetch")), /no connection/);
	assert.match(
		saveFailureReason(new Error("Refused to save: the open project belongs to template a, not b")),
		/switching templates/,
	);
	const conflict = new TemplateConflictError("Launch ad");
	assert.equal(saveFailureReason(conflict), conflict.message);
	assert.match(conflict.message, /banner/);
	assert.equal(saveFailureReason(new Error("Save failed: 500 boom")), "Save failed: 500 boom");
	assert.equal(saveFailureReason(new Error("boom")), "Save failed: boom");
});

test("editor_state says where the project is saved and whether edits exist only in the session", () => {
	assert.deepEqual(savedStateFields({ templateId: null, savedVersion: null, unsavedEdits: false }), {
		unsavedEdits: false,
	});
	const bound = savedStateFields({ templateId: "tpl", savedVersion: T1, unsavedEdits: true });
	assert.equal(bound.templateId, "tpl");
	assert.equal(bound.savedVersion, T1);
	assert.match(bound.unsavedNote ?? "", /editor_save_template/);
	const fresh = savedStateFields({ templateId: null, savedVersion: null, unsavedEdits: true });
	assert.equal(fresh.templateId, undefined);
	assert.match(fresh.unsavedNote ?? "", /never been saved/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /\.\.\.savedStateFields\(\{/, "editor_state returns these fields");
	assert.match(ops, /sessionHasEdits\(\) \|\| autoSaveManager\.hasUnsavedProjectChanges\(\) === true/);
});

// ── Autosave over the editor's own store ─────────────────────────────────────
// Before any test below starts autosave with a stand-in project: these read the
// project as the store attaches its reader when it loads, the store's copy with
// its title, graphics and mask engines' clips, as every tick does. The open was
// marked with the store's bare copy, which never matched that, so every open
// read as unsaved and the first tick wrote the untouched template back.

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

const OPEN_CONTEXT = { templatesApiBase: "/api/editor/shotstack-templates", templatesApiQuery: "" } as never;
const GRAPHICS = "tpl-graphics";
const PLAIN = "tpl-plain";
const VIDEO_URL = "https://media.test/a.mp4";
const IMAGE_URL = "https://media.test/a.png";
const BAR_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" fill="#e33"/></svg>';

/** A template as ShotStack authors it: a title, an SVG, a video and an image. */
const authoredGraphics = () => ({
	timeline: {
		tracks: [
			{
				clips: [
					{
						asset: { type: "text", text: "Opening title", width: 800, font: { family: "Inter", size: 56, color: "#ffffff" } },
						start: 0,
						length: 6,
					},
				],
			},
			{
				clips: [
					{
						asset: { type: "svg", src: BAR_SVG },
						start: 0,
						length: 6,
						position: "left",
						offset: { x: 0.05, y: 0.1 },
						width: 324,
						height: 162,
					},
				],
			},
			{ clips: [{ asset: { type: "video", src: VIDEO_URL }, start: 0, length: 6 }] },
			{ clips: [{ asset: { type: "image", src: IMAGE_URL }, start: 0, length: 6 }] },
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
});

/** The templates API and the media files, in memory. */
const rows = new Map<string, { id: string; name: string; edit: unknown; updated_at: string }>([
	[GRAPHICS, { id: GRAPHICS, name: "Graphics", edit: authoredGraphics(), updated_at: T1 }],
	[PLAIN, { id: PLAIN, name: "Plain", edit: editA, updated_at: T1 }],
]);
let rowWrites = 0;
/** Holds the image's download while set, and says when it was asked for. */
let imageHeld: Promise<void> | null = null;
let imageAsked = false;
async function templatesAndMedia(input: unknown, init?: { method?: string; body?: unknown }): Promise<Response> {
	const url = String(input);
	const id = /\/shotstack-templates\/([^/?]+)/.exec(url)?.[1];
	const row = id ? rows.get(id) : undefined;
	if (row) {
		if (init?.method === "PATCH") {
			rowWrites += 1;
			row.edit = JSON.parse(String(init.body)).edit;
			row.updated_at = T2;
		}
		return new Response(JSON.stringify(row));
	}
	if (url === IMAGE_URL) {
		imageAsked = true;
		if (imageHeld) await imageHeld;
	}
	if (url === IMAGE_URL || url === VIDEO_URL) return new Response(new Uint8Array([1, 2, 3]));
	return new Response("not here", { status: 404 });
}

async function editorStore() {
	const [{ loadTemplateIntoStore }, { useProjectStore }, { useEngineStore }, { saveProjectAsTemplate }] =
		await Promise.all([
			import("../lib/ai-director/load-template-into-store"),
			import("../packages/actioneditor-editor/stores/project-store"),
			import("../packages/actioneditor-editor/stores/engine-store"),
			import("../lib/editor/automation"),
		]);
	const open = (templateId: string, more: { hydrateMedia?: boolean; onProjectLoaded?: () => void } = {}) =>
		loadTemplateIntoStore({ templateId, context: OPEN_CONTEXT, hydrateMedia: false, ...more });
	const masks = () => useEngineStore.getState().maskEngine?.getAllMasks() ?? [];
	const clipOf = (type: string) => {
		const track = useProjectStore.getState().project.timeline.tracks.find((t) => t.type === type);
		assert.ok(track?.clips[0], `a ${type} clip`);
		return track.clips[0];
	};
	return { useProjectStore, useEngineStore, saveProjectAsTemplate, open, masks, clipOf };
}

/** Autosave on, saving through a counter, with the templates API answering. */
async function withEditorAutosave(run: (saves: () => number) => Promise<void>): Promise<void> {
	const realFetch = globalThis.fetch;
	globalThis.fetch = templatesAndMedia as typeof fetch;
	const logged = { log: console.log, info: console.info, warn: console.warn, error: console.error };
	console.log = console.info = console.warn = console.error = () => {};
	let saves = 0;
	autoSaveManager.setProjectSaver(async () => {
		saves += 1;
	});
	autoSaveManager.configure({ enabled: true, interval: 3_600_000 });
	try {
		await run(() => saves);
	} finally {
		autoSaveManager.configure({ enabled: false });
		autoSaveManager.stop();
		autoSaveManager.setProjectSaver(null);
		Object.assign(console, logged);
		globalThis.fetch = realFetch;
	}
}

/** Lets what a load starts and does not wait for (the masks, a video's file) land. */
async function settled(until: () => boolean = () => true): Promise<void> {
	for (let i = 0; i < 200; i++) {
		await new Promise((r) => setTimeout(r, 5));
		if (until()) return;
	}
	assert.fail("what the load started did not land");
}

/** An agent's save of a template with a shape and a mask added, as the row then holds it. */
async function saveGraphicsWithShapeAndMask(): Promise<void> {
	const s = await editorStore();
	await s.open(GRAPHICS);
	const graphicsTrack = s.useProjectStore.getState().project.timeline.tracks.find((t) => t.type === "graphics");
	assert.ok(graphicsTrack, "the SVG's track");
	const shape = s.useProjectStore.getState().createShapeClip(graphicsTrack.id, 0.5, "rectangle" as never, 4, {
		fill: { type: "solid", color: "#22cc88", opacity: 1 },
	} as never);
	assert.ok(shape, "a shape");
	const maskEngine = await s.useEngineStore.getState().getMaskEngine();
	maskEngine.loadMasks([
		{
			id: "mask-1",
			clipId: s.clipOf("video").id,
			type: "drawn",
			path: { points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.15 }, { x: 0.85, y: 0.9 }], closed: true },
			feathering: 7,
			inverted: false,
			expansion: 0,
			opacity: 1,
			keyframes: [],
			revision: 1,
		},
	] as never);
	await s.saveProjectAsTemplate(OPEN_CONTEXT, "Graphics", { templateId: GRAPHICS, markSaved: true });
	// The agent's own mark (a page with no editor on screen): its save counts as saved.
	assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false, "an agent's save counts as saved");
}

test("autosave, real store: an opened template reads as saved before autosave starts, and a tick writes nothing", async () => {
	await withEditorAutosave(async (saves) => {
		const s = await editorStore();
		assert.ok(autoSaveManager.projectHash(), "the store attached autosave's reader as it loaded");
		await s.open(PLAIN);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		await autoSaveManager.runTick();
		assert.equal(saves(), 0, "opening a template writes nothing back");
	});
});

test("autosave, real store: a template with titles, an SVG, a shape and a mask opens as saved, and its media arriving changes nothing", async () => {
	await withEditorAutosave(async (saves) => {
		await saveGraphicsWithShapeAndMask();
		const s = await editorStore();
		// Another template first, so the masks below reach their engine after the open is marked.
		await s.open(PLAIN);
		await settled(() => s.masks().length === 0);
		const writes = rowWrites;
		let atMark: { masks: number; unsaved: boolean | null } | null = null;
		await s.open(GRAPHICS, {
			hydrateMedia: true,
			onProjectLoaded: () => {
				atMark = { masks: s.masks().length, unsaved: autoSaveManager.hasUnsavedProjectChanges() };
			},
		});
		assert.deepEqual(atMark, { masks: 0, unsaved: false }, "marked at the load, before its masks were in");
		// The video's file downloads after the open returns.
		await settled(() => s.useProjectStore.getState().project.mediaLibrary.items.every((m) => m.blob));
		const title = s.useEngineStore.getState().getTitleEngine();
		const graphics = s.useEngineStore.getState().getGraphicsEngine();
		assert.ok(title && graphics);
		assert.deepEqual(
			{
				titles: title.getAllTextClips().length,
				svgs: graphics.getAllSVGClips().length,
				shapes: graphics.getAllShapeClips().length,
				masks: s.masks().length,
			},
			{ titles: 1, svgs: 1, shapes: 1, masks: 1 },
			"the template really carries them",
		);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false, "masks, image and video arrived: still saved");
		await autoSaveManager.runTick();
		assert.equal(saves(), 0);
		assert.equal(rowWrites, writes, "nothing went to the row");
		// The editor's own video hydration also learns the file's size (editor-host.tsx).
		const project = s.useProjectStore.getState().project;
		const sized = {
			...project,
			mediaLibrary: {
				...project.mediaLibrary,
				items: project.mediaLibrary.items.map((m) =>
					m.type === "video" ? { ...m, metadata: { ...m.metadata, width: 512, height: 768 } } : m,
				),
			},
		};
		autoSaveManager.carryProjectSaved(() => s.useProjectStore.setState({ project: sized }));
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		await autoSaveManager.runTick();
		assert.equal(saves(), 0);
	});
});

test("autosave, real store: after an open, a store edit and a title engine edit each read as unsaved and the next tick saves them", async () => {
	await withEditorAutosave(async (saves) => {
		const s = await editorStore();
		await s.open(GRAPHICS);
		await settled(() => s.masks().length === 1);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);

		s.useProjectStore.getState().setClipVolume(s.clipOf("video").id, 0.5);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "a store edit");
		await autoSaveManager.runTick();
		assert.equal(saves(), 1);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);

		// A title's words live in the title engine only; the store's project does not change.
		const title = s.useEngineStore.getState().getTitleEngine();
		const [clip] = title?.getAllTextClips() ?? [];
		assert.ok(title && clip);
		const before = s.useProjectStore.getState().project;
		title.updateText(clip.id, "Retyped in the engine");
		assert.equal(s.useProjectStore.getState().project, before);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "a title engine edit");
		await autoSaveManager.runTick();
		assert.equal(saves(), 2);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
	});
});

test("autosave, real store: an edit made just after the load, or while its media arrives, is not taken into what was loaded", async () => {
	await withEditorAutosave(async (saves) => {
		const s = await editorStore();
		await s.open(PLAIN);
		await settled(() => s.masks().length === 0);
		// In the same step as the load: before its masks or any media.
		await s.open(GRAPHICS, {
			hydrateMedia: true,
			onProjectLoaded: () => s.useProjectStore.getState().setClipVolume(s.clipOf("video").id, 0.25),
		});
		await settled(() => s.masks().length === 1);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "the masks landing did not carry the edit in");
		await autoSaveManager.runTick();
		assert.equal(saves(), 1, "the next tick saves it");

		// While the image is still downloading.
		await s.open(PLAIN);
		await settled(() => s.masks().length === 0);
		let release = () => {};
		imageHeld = new Promise<void>((resolve) => {
			release = resolve;
		});
		imageAsked = false;
		const opening = s.open(GRAPHICS, { hydrateMedia: true });
		try {
			await settled(() => imageAsked);
			const title = s.useEngineStore.getState().getTitleEngine();
			const [clip] = title?.getAllTextClips() ?? [];
			assert.ok(title && clip);
			title.updateText(clip.id, "Typed while the image loads");
		} finally {
			release();
			imageHeld = null;
		}
		await opening;
		await settled(() => s.masks().length === 1);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		await autoSaveManager.runTick();
		assert.equal(saves(), 2);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
	});
});

// ── A generation run borrows the store ──────────────────────────────────────
// A run loads other templates into the store this editor saves from, and puts
// the person's project back when it ends (lib/editor/generation-queue.ts). It
// put back only the project, the title and graphics clips and the clip history:
// the masks, particles, speed ramps and the other engines stayed as the run left
// them, with the run's undo history, and the next tick saved them into the
// person's template.

/** The core engines, through require as the store loads them: node's ESM loader cannot take the bundle. */
const coreModule = await import("@actioneditor/core");
const core = () => coreModule;
const NOT_EDITS = ["blob", "isPlaceholder", "thumbnailUrl", "filmstripThumbnails", "waveformData"];
/** What autosave reads and hashes, as plain data. */
const autoSaveView = () =>
	JSON.parse(
		JSON.stringify((autoSaveManager as unknown as { getProject: () => unknown }).getProject(), (key, value) =>
			NOT_EDITS.includes(key) ? undefined : value,
		),
	);
const maskOn = (id: string, clipId: string) => ({
	id,
	clipId,
	type: "drawn",
	path: { points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.25 }, { x: 0.6, y: 0.8 }], closed: true },
	feathering: 3,
	inverted: false,
	expansion: 0,
	opacity: 1,
	keyframes: [],
	revision: 1,
});

/**
 * A run as a generate render does it: another template into the store, then
 * edits to it. Returns the masks in their engine as the run returned.
 */
async function generationRun(s: Awaited<ReturnType<typeof editorStore>>): Promise<string[]> {
	const { withGenerationLock } = await import("../lib/editor/generation-queue");
	const { getParticleEngine, getSpeedEngine, createEffectFromPreset } = core();
	let masks: string[] = [];
	s.useProjectStore.getState().setEditorInitialized(true);
	try {
		await withGenerationLock(async () => {
			await s.open(PLAIN);
			const title = s.useEngineStore.getState().getTitleEngine();
			const [runTitle] = title?.getAllTextClips() ?? [];
			assert.ok(title && runTitle, "the run's template is in the store");
			(await s.useEngineStore.getState().getMaskEngine()).loadMasks([maskOn("mask-run", runTitle.id)] as never);
			const fx = createEffectFromPreset("dissolve-soft", "fx-run", runTitle.id, 0, 2);
			assert.ok(fx);
			getParticleEngine().addEffect(fx);
			getSpeedEngine().setClipSpeed(runTitle.id, 2, 2);
			title.updateText(runTitle.id, "The run's words");
			s.useProjectStore.getState().updateClipKeyframes(runTitle.id, [
				{ id: "kf-run", time: 0, property: "opacity", value: 0.5, easing: "linear" },
			] as never);
			await s.useProjectStore.getState().renameProject("The run's template");
			// Paused: nothing the run holds is saved.
			await autoSaveManager.runTick();
		});
		masks = s.masks().map((m) => m.id);
	} finally {
		s.useProjectStore.getState().setEditorInitialized(false);
	}
	await settled(() => !s.useProjectStore.getState().generationInProgress);
	return masks;
}

test("a generation run, real store: a saved template with a title, an SVG, a shape, a mask, particles, a speed ramp and keyframes comes back as it was, still saved, and saves the same", async () => {
	await withEditorAutosave(async (saves) => {
		const s = await editorStore();
		const { commitPendingClipHistory } = await import("../packages/actioneditor-editor/stores/project-store");
		const { heldTemplateVersion } = await import("../packages/actioneditor-editor/services/editor-session-realm");
		const { useShotstackMetadataStore } = await import("../packages/actioneditor-editor/stores/shotstack-metadata-store");
		const { getParticleEngine, getSpeedEngine, createEffectFromPreset } = core();
		await s.open(GRAPHICS);
		await settled();
		const video = s.clipOf("video");
		const graphicsTrack = s.useProjectStore.getState().project.timeline.tracks.find((t) => t.type === "graphics");
		assert.ok(graphicsTrack, "the SVG's track");
		assert.ok(
			s.useProjectStore.getState().createShapeClip(graphicsTrack.id, 1, "ellipse" as never, 3, {
				fill: { type: "solid", color: "#3366ff", opacity: 1 },
			} as never),
		);
		(await s.useEngineStore.getState().getMaskEngine()).loadMasks([maskOn("mask-person", video.id)] as never);
		const fx = createEffectFromPreset("dissolve-soft", "fx-person", video.id, 0, 4);
		assert.ok(fx);
		getParticleEngine().addEffect(fx);
		getSpeedEngine().setClipSpeed(video.id, 1, 6);
		getSpeedEngine().addSpeedKeyframe(video.id, 1, 2);
		getSpeedEngine().addSpeedKeyframe(video.id, 3, 0.5);
		s.useProjectStore.getState().updateClipKeyframes(video.id, [
			{ id: "kf-in", time: 0, property: "opacity", value: 0, easing: "linear" },
			{ id: "kf-full", time: 1, property: "opacity", value: 1, easing: "linear" },
		] as never);
		await s.useProjectStore.getState().renameProject("Graphics, edited");
		await s.saveProjectAsTemplate(OPEN_CONTEXT, "Graphics", { templateId: GRAPHICS, markSaved: true });
		const savedBefore = JSON.stringify(rows.get(GRAPHICS)?.edit);
		commitPendingClipHistory();
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false, "saved");

		const view = autoSaveView();
		assert.deepEqual(
			{
				titles: view.textClips.length,
				svgs: view.svgClips.length,
				shapes: view.shapeClips.length >= 1,
				masks: view.masks.map((m: { id: string }) => m.id),
				particles: view.particles.map((p: { id: string }) => p.id),
				ramp: view.speed[0]?.keyframes.length,
				keyframes: view.timeline.tracks.flatMap((t: { clips: { keyframes?: unknown[] }[] }) => t.clips).some(
					(c: { keyframes?: unknown[] }) => (c.keyframes?.length ?? 0) === 2,
				),
			},
			{ titles: 1, svgs: 1, shapes: true, masks: ["mask-person"], particles: ["fx-person"], ramp: 2, keyframes: true },
			"the person's template carries all of them",
		);
		const hash = autoSaveManager.projectHash();
		const before = s.useProjectStore.getState();
		const metadata = useShotstackMetadataStore.getState().metadata;
		const version = heldTemplateVersion(GRAPHICS);
		assert.ok(version, "the page holds the version it saved");
		assert.equal(boundTemplateFor(before.project.id), GRAPHICS);

		const masksAtReturn = await generationRun(s);

		assert.deepEqual(masksAtReturn, ["mask-person"], "the masks are back by the time the run returns");
		assert.equal(saves(), 0, "nothing was saved while the run held the store");
		const after = s.useProjectStore.getState();
		assert.deepEqual(autoSaveView(), view, "what autosave reads is the person's again, masks, particles and speed with it");
		assert.equal(autoSaveManager.projectHash(), hash);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false, "saved stays saved");
		assert.equal(after.project, before.project);
		assert.equal(after.actionHistory, before.actionHistory, "the person's undo history, not the run's");
		assert.equal(after.actionExecutor, before.actionExecutor);
		assert.deepEqual(after.clipUndoStack, before.clipUndoStack);
		assert.deepEqual(after.clipRedoStack, before.clipRedoStack);
		assert.equal(useShotstackMetadataStore.getState().metadata, metadata, "the metadata, __OPENREEL_EXT__ and EDIT_HISTORY in it");
		assert.equal(heldTemplateVersion(GRAPHICS), version, "the version it holds");
		assert.equal(boundTemplateFor(after.project.id), GRAPHICS, "the template it is bound to");
		await autoSaveManager.runTick();
		assert.equal(saves(), 0, "the next tick writes nothing");

		// The run's edits were in their undo windows when it ended: they closed onto
		// its history, and none lands on the person's afterwards.
		await new Promise((r) => setTimeout(r, 650));
		assert.deepEqual(s.useProjectStore.getState().clipUndoStack, before.clipUndoStack);

		// Here a save's extension blob has the mask but not the particles or speed: it
		// reaches those engines through import("@actioneditor/core"), which node cannot
		// load. What autosave reads, compared above, has them.
		await s.saveProjectAsTemplate(OPEN_CONTEXT, "Graphics", { templateId: GRAPHICS });
		assert.equal(JSON.stringify(rows.get(GRAPHICS)?.edit), savedBefore, "a save after the run writes what the save before it wrote");

		// The engines' undo starts from the person's state: removing their emitter
		// undoes back to it, not to the run's.
		getParticleEngine().removeEffect("fx-person");
		commitPendingClipHistory();
		const top = s.useProjectStore.getState().clipUndoStack.at(-1) as { type?: string; beforeSnapshot?: { id: string }[] };
		assert.equal(top?.type, "engine:particles");
		assert.deepEqual(top?.beforeSnapshot?.map((e) => e.id), ["fx-person"]);
	});
});

test("a generation run, real store: an edit not yet saved is still unsaved after the run, and the next tick saves the person's project, intact", async () => {
	await withEditorAutosave(async () => {
		const s = await editorStore();
		const { getParticleEngine, getSpeedEngine, createEffectFromPreset } = core();
		await s.open(GRAPHICS);
		await settled(() => s.masks().length === 1);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		const video = s.clipOf("video");
		const fx = createEffectFromPreset("dissolve-soft", "fx-unsaved", video.id, 1, 2);
		assert.ok(fx);
		getParticleEngine().addEffect(fx);
		getSpeedEngine().setClipSpeed(video.id, 1.5, 6);
		s.useProjectStore.getState().setClipVolume(video.id, 0.4);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		const view = autoSaveView();
		const written: unknown[] = [];
		autoSaveManager.setProjectSaver(async () => {
			written.push(autoSaveView());
		});

		await generationRun(s);

		assert.deepEqual(written, [], "nothing was saved while the run held the store");
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "unsaved stays unsaved");
		assert.deepEqual(autoSaveView(), view);
		await autoSaveManager.runTick();
		assert.deepEqual(written, [view], "the next tick saves the person's project as they left it");
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
	});
});

test("a generation run whose hold throws still runs, ends and lets the next run in", { timeout: 5000 }, async () => {
	const s = await editorStore();
	const { withGenerationLock } = await import("../lib/editor/generation-queue");
	const hold = s.useProjectStore.getState().holdEditorState;
	s.useProjectStore.setState({
		holdEditorState: () => {
			throw new Error("no hold");
		},
	});
	s.useProjectStore.getState().setEditorInitialized(true);
	try {
		await quietly(async () => {
			assert.equal(await withGenerationLock(async () => "first"), "first");
			assert.equal(await withGenerationLock(async () => "second"), "second");
		});
	} finally {
		s.useProjectStore.setState({ holdEditorState: hold });
		s.useProjectStore.getState().setEditorInitialized(false);
	}
});

// ── A Generate run saves the template it renders first ──────────────────────
// A run renders each template as the server holds it, so edits not yet saved
// were missing from every video (packages/actioneditor-editor/editor/generate/save-before-generate.ts).

/** The editor on screen as its host shows itself to the page: the template, its save, and whether it may save it. */
function showEditorOnScreen(templateId: string, hostSave: (arg: unknown) => Promise<void>) {
	const g = globalThis as Record<string, unknown>;
	const had = "window" in g;
	const prior = g.window;
	const w = Object.assign(new EventTarget(), {
		location: { pathname: `/experiences/exp/media/editor/${templateId}`, search: "" },
		__mediaEditorCanTagCurrent: true,
		__mediaEditorHostSave: hostSave,
	});
	g.window = w;
	return {
		w,
		close: () => {
			if (had) g.window = prior;
			else delete g.window;
		},
	};
}

/** What `promise` came to, or "still waiting" after `ms`: a wait that never ends fails its test, not the whole run. */
function within<T>(promise: Promise<T>, ms = 5_000): Promise<T | "still waiting"> {
	return Promise.race([
		promise,
		new Promise<"still waiting">((r) => setTimeout(() => r("still waiting"), ms).unref()),
	]);
}

test("Generate, real store: the template on screen is saved before the run reads it, once a render under way has put it back, and only when the run renders it", async () => {
	await withEditorAutosave(async () => {
		const s = await editorStore();
		const { saveBeforeGenerate } = await import("../packages/actioneditor-editor/editor/generate/save-before-generate");
		const { withGenerationLock } = await import("../lib/editor/generation-queue");
		const row = rows.get(GRAPHICS);
		assert.ok(row);
		// A version for the save to move on from.
		row.updated_at = T1;
		await s.open(GRAPHICS);
		await settled();
		const title = s.useEngineStore.getState().getTitleEngine();
		const [words] = title?.getAllTextClips() ?? [];
		assert.ok(title && words, "the template's title");
		title.updateText(words.id, "The person's words");
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);

		const hostSaves: unknown[] = [];
		const flagAtSave: boolean[] = [];
		const page = showEditorOnScreen(GRAPHICS, async (arg) => {
			hostSaves.push(arg);
			// The host refuses a save while a run has the store.
			flagAtSave.push(s.useProjectStore.getState().generationInProgress);
			await s.saveProjectAsTemplate(OPEN_CONTEXT, "Graphics", { templateId: GRAPHICS, markSaved: true });
		});
		s.useProjectStore.getState().setEditorInitialized(true);
		try {
			assert.equal(await saveBeforeGenerate({ templateIds: [PLAIN] }), null);
			assert.equal(hostSaves.length, 0, "a run of another template saves nothing");

			let finish!: () => void;
			const rendering = new Promise<void>((r) => {
				finish = r;
			});
			const render = withGenerationLock(async () => {
				await s.open(PLAIN);
				await rendering;
			});
			await settled(() => boundTemplateFor(s.useProjectStore.getState().project.id) === PLAIN);
			const statuses: string[] = [];
			const saving = saveBeforeGenerate({
				templateIds: [PLAIN, GRAPHICS, ""],
				onStatus: (m) => statuses.push(m),
			});
			// The save reaches the queue after two lazy imports. Let the render go only once it has
			// said it is waiting: a fixed 50 ms is not enough on a busy machine, and a render let go
			// early is one the save never had to wait for.
			for (let i = 0; i < 250 && statuses.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
			await new Promise((r) => setTimeout(r, 50));
			assert.equal(hostSaves.length, 0, "not while the render has the store");
			finish();
			await within(render);
			assert.equal(await within(saving), null);
			assert.deepEqual(hostSaves, [{ attach: false }], "the host's save, not filing it under a pipeline");
			assert.deepEqual(flagAtSave, [false]);
			const saved = JSON.stringify(rows.get(GRAPHICS)?.edit);
			assert.match(saved, /The person's words/, "the person's project was saved, not the render's");
			assert.match(saved, /"svg"/);
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
			assert.deepEqual(statuses, ["Waiting for the render under way, then saving the template…", "Saving the template first…"]);
			assert.equal(s.useProjectStore.getState().generationInProgress, false);

			assert.equal(await saveBeforeGenerate({ templateIds: [GRAPHICS] }), null);
			assert.equal(hostSaves.length, 1, "nothing unsaved, nothing saved");
		} finally {
			s.useProjectStore.getState().setEditorInitialized(false);
			page.close();
		}
	});
});

test("Generate, real store: a save refused because the template moved on, or failed, stops the run and says why; a guest's copy is neither saved nor waited for", { timeout: 10_000 }, async () => {
	await withEditorAutosave(async () => {
		const s = await editorStore();
		const { saveBeforeGenerate } = await import("../packages/actioneditor-editor/editor/generate/save-before-generate");
		const { withGenerationLock } = await import("../lib/editor/generation-queue");
		await s.open(GRAPHICS);
		await settled();
		s.useProjectStore.getState().setClipVolume(s.clipOf("video").id, 0.3);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		const before = JSON.stringify(rows.get(GRAPHICS)?.edit);
		let refusal: Error = Object.assign(new Error("a newer version is saved"), { name: "TemplateConflictError" });
		const page = showEditorOnScreen(GRAPHICS, async () => {
			throw refusal;
		});
		s.useProjectStore.getState().setEditorInitialized(true);
		try {
			const refused = await saveBeforeGenerate({ templateIds: [GRAPHICS] });
			assert.match(refused ?? "", /^Not generated: .*The banner above the editor asks which copy to keep/);
			refusal = new Error("the network is down");
			const failed = await saveBeforeGenerate({ templateIds: [GRAPHICS] });
			assert.match(failed ?? "", /^Not generated: the template could not be saved first \(the network is down\)\. A Generate run renders the template as saved/);
			assert.equal(JSON.stringify(rows.get(GRAPHICS)?.edit), before, "nothing was written");
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "still unsaved");

			page.w.__mediaEditorCanTagCurrent = false;
			let finish: (() => void) | undefined;
			const render = withGenerationLock(
				() =>
					new Promise<void>((r) => {
						finish = r;
					}),
			);
			try {
				await settled(() => finish !== undefined);
				const guest = await within(saveBeforeGenerate({ templateIds: [GRAPHICS] }), 1_000);
				assert.equal(guest, null, "not saved, and nothing waited for");
			} finally {
				finish?.();
				await within(render);
			}
		} finally {
			s.useProjectStore.getState().setEditorInitialized(false);
			page.close();
		}
	});
});

test("Generate, real store: the user's other pages are asked first, without the generation slot, then this page saves; a refusal there stops the run before it", { timeout: 10_000 }, async () => {
	await withEditorAutosave(async () => {
		const s = await editorStore();
		const { saveBeforeGenerate } = await import("../packages/actioneditor-editor/editor/generate/save-before-generate");
		const { withGenerationLock, isGenerationActive } = await import("../lib/editor/generation-queue");
		await s.open(GRAPHICS);
		await settled();
		s.useProjectStore.getState().setClipVolume(s.clipOf("video").id, 0.4);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		const order: string[] = [];
		const page = showEditorOnScreen(GRAPHICS, async () => {
			order.push("this page saved");
			await s.saveProjectAsTemplate(OPEN_CONTEXT, "Graphics", { templateId: GRAPHICS, markSaved: true });
		});
		const asked: Record<string, unknown>[] = [];
		let answer: unknown = { kind: "as-before", outcomes: [] };
		const templates = globalThis.fetch;
		globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
			if (String(input) !== "/api/mcp/save-first") return templates(input as never, init as never);
			asked.push(JSON.parse(String(init?.body)));
			order.push(isGenerationActive() ? "other pages asked, a render under way" : "other pages asked");
			return new Response(JSON.stringify(answer));
		}) as typeof fetch;
		s.useProjectStore.getState().setEditorInitialized(true);
		const run = { pipelineId: "pipe-1", groupId: "g-1" };
		try {
			// A page that could not save: the run goes ahead, and says so once this page has saved.
			answer = {
				kind: "stamped",
				stamp: { current: false, note: "The relay's note." },
				outcomes: [
					{ templateId: PLAIN, outcome: { kind: "not-saved", sessionId: "sess-9", onScreen: false, reason: "that page did not take the save in time", remedy: true } },
				],
			};
			let finish: (() => void) | undefined;
			const render = withGenerationLock(
				() =>
					new Promise<void>((r) => {
						finish = r;
					}),
			);
			await settled(() => finish !== undefined);
			const statuses: string[] = [];
			const saving = saveBeforeGenerate({ templateIds: [GRAPHICS, PLAIN], run, onStatus: (m) => statuses.push(m) });
			// Asked while the render still has the slot; this page's save waits for it.
			await settled(() => asked.length === 1);
			await new Promise((r) => setTimeout(r, 30));
			assert.deepEqual(order, ["other pages asked, a render under way"]);
			finish?.();
			await within(render);
			assert.equal(await within(saving), null);
			assert.deepEqual(order, ["other pages asked, a render under way", "this page saved"]);
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
			assert.deepEqual(statuses, [
				"Waiting for the render under way, then saving the template…",
				"Saving the template first…",
				"Template tpl-plain was not saved first in another of your pages, so the run renders it as last saved: that page did not take the save in time.",
			]);
			const { deviceId, ...body } = asked[0];
			assert.equal(typeof deviceId, "string");
			assert.deepEqual(body, { tool: "generate_run", pipelineId: "pipe-1", groupId: "g-1", templateIds: [GRAPHICS, PLAIN] });

			// Refused in another page because the template moved on: not generated, and nothing saved here.
			s.useProjectStore.getState().setClipVolume(s.clipOf("video").id, 0.6);
			const before = JSON.stringify(rows.get(GRAPHICS)?.edit);
			order.length = 0;
			answer = {
				kind: "refused",
				message: "The agent's wording.",
				outcomes: [
					{ templateId: GRAPHICS, outcome: { kind: "conflict", sessionId: "sess-7", onScreen: false, reason: "the template was saved elsewhere after this session loaded it" } },
				],
			};
			const refused = await saveBeforeGenerate({ templateIds: [GRAPHICS], run });
			assert.match(
				refused ?? "",
				/^Not generated: template tpl-graphics is held by an agent's editor session \(sess-7\) in another of your pages, and saving it there first was refused because the template was saved elsewhere after this session loaded it\. Nothing was overwritten\./,
			);
			assert.deepEqual(order, ["other pages asked"]);
			assert.equal(JSON.stringify(rows.get(GRAPHICS)?.edit), before);
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);

			// Without the run's arguments nothing is asked, and this page saves as before.
			asked.length = 0;
			assert.equal(await saveBeforeGenerate({ templateIds: [GRAPHICS] }), null);
			assert.equal(asked.length, 0);
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		} finally {
			s.useProjectStore.getState().setEditorInitialized(false);
			page.close();
		}
	});
});

test("a Generate run, from the panel or an agent's generate_* call, saves first and does not start when that save is refused or fails", () => {
	const hook = read("packages/actioneditor-editor/editor/generate/use-generate-run.ts");
	const save = hook.indexOf("await saveBeforeGenerate(");
	assert.ok(save > 0, "the run saves first");
	assert.ok(save < hook.indexOf("await runMergeGenerate("), "before it reads its templates");
	assert.match(hook, /if \(notSaved\) throw new Error\(notSaved\);/);
	// With the run's arguments, so the user's other pages holding its templates save first too.
	assert.match(
		hook.slice(save, hook.indexOf("if (notSaved) throw")),
		/\brun: \{ pipelineId, groupId: focused\.id, slots: range\?\.slots, importIds: range\?\.importIds \},/,
	);
	assert.match(read("packages/actioneditor-editor/editor/BulkGenerateSection.tsx"), /await mcpRef\.current\.run\(/);
});

const mkProject = (name: string, items: unknown[] = []) =>
	({
		id: "p-conflict",
		name,
		modifiedAt: 1,
		timeline: { tracks: [], subtitles: [] },
		mediaLibrary: { items },
		settings: {},
	}) as unknown as Project;

async function withAutosave(getProject: () => Project, run: () => Promise<void>): Promise<void> {
	autoSaveManager.configure({ enabled: true, interval: 3_600_000 });
	autoSaveManager.start(getProject);
	try {
		await quietly(run);
	} finally {
		autoSaveManager.configure({ enabled: false });
		autoSaveManager.stop();
		autoSaveManager.setProjectSaver(null);
	}
}

test("autosave: an opened project is not written back, and a failed save keeps the old hash and retries", async () => {
	let project = mkProject("loaded");
	let attempts = 0;
	let fail = true;
	autoSaveManager.setProjectSaver(async () => {
		attempts += 1;
		if (fail) throw new Error("Save failed: 500 Update failed");
	});
	await withAutosave(
		() => project,
		async () => {
			autoSaveManager.markProjectLoaded();
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
			await autoSaveManager.runTick();
			assert.equal(attempts, 0, "opening a template writes nothing back");
			project = mkProject("edited");
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
			await autoSaveManager.runTick();
			assert.equal(attempts, 1);
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true, "a failed save is not recorded as saved");
			await autoSaveManager.runTick();
			assert.equal(attempts, 2, "so the next tick tries again");
			fail = false;
			await autoSaveManager.runTick();
			assert.equal(attempts, 3);
			await autoSaveManager.runTick();
			assert.equal(attempts, 3, "saved: nothing left for the tick");
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		},
	);
});

test("autosave: a save marks only what it wrote, and a file arriving after the open is not an edit", async () => {
	let project = mkProject("v1", [{ id: "m1", blob: null, isPlaceholder: true, metadata: { width: 0 } }]);
	await withAutosave(
		() => project,
		async () => {
			autoSaveManager.markProjectLoaded();
			// The video's file lands: blob and placeholder flag change, nothing else.
			project = mkProject("v1", [
				{ id: "m1", blob: new Blob(["x"]), isPlaceholder: false, metadata: { width: 0 } },
			]);
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
			// The host's own hydration also learns the size: carried over as saved.
			autoSaveManager.carryProjectSaved(() => {
				project = mkProject("v1", [
					{ id: "m1", blob: new Blob(["x"]), isPlaceholder: false, metadata: { width: 1920 } },
				]);
			});
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
			// After an edit, a later file is not carried: the edit is still unsaved.
			project = mkProject("v2", [
				{ id: "m1", blob: new Blob(["x"]), isPlaceholder: false, metadata: { width: 1920 } },
			]);
			autoSaveManager.carryProjectSaved(() => {
				project = mkProject("v2", [
					{ id: "m1", blob: new Blob(["x"]), isPlaceholder: false, metadata: { width: 1080 } },
				]);
			});
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
			// The save took its hash when it read the project; an edit made while it
			// was on the network is not marked saved with it.
			const atSave = autoSaveManager.projectHash();
			project = mkProject("v3");
			autoSaveManager.markProjectSaved(atSave);
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		},
	);
});

test("autosave: a tick whose save opened the newer version does not put its own hash back", async () => {
	let project = mkProject("mine");
	await withAutosave(
		() => project,
		async () => {
			autoSaveManager.markProjectLoaded();
			project = mkProject("mine, edited");
			autoSaveManager.setProjectSaver(async () => {
				// The save was refused; this tab had nothing of its own, so it opened the row's newer version.
				project = mkProject("newer, saved elsewhere");
				autoSaveManager.markProjectLoaded();
				autoSaveManager.markProjectReloaded();
			});
			await autoSaveManager.runTick();
			assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
			let saves = 0;
			autoSaveManager.setProjectSaver(async () => {
				saves += 1;
			});
			await autoSaveManager.runTick();
			assert.equal(saves, 0, "the newer version is not written back as if it were a change");
		},
	);
});

test("autosave: a template opened in place while a tick's save runs keeps its own mark", async () => {
	let project = mkProject("first template");
	await withAutosave(
		() => project,
		async () => {
			autoSaveManager.markProjectLoaded();
			project = mkProject("first template, edited");
			let release = () => {};
			autoSaveManager.setProjectSaver(
				() =>
					new Promise<void>((resolve) => {
						release = resolve;
					}),
			);
			const tick = autoSaveManager.runTick();
			// The save is on the network when the person opens another template.
			await new Promise((r) => setImmediate(r));
			project = mkProject("second template");
			autoSaveManager.markProjectLoaded();
			release();
			await tick;
			assert.equal(
				autoSaveManager.hasUnsavedProjectChanges(),
				false,
				"the finished save does not put the first template's hash back",
			);
		},
	);
});

test("autosave: saves held for the conflict banner stay held through a generation run's resume", async () => {
	let project = mkProject("held");
	let saves = 0;
	autoSaveManager.setProjectSaver(async () => {
		saves += 1;
	});
	await withAutosave(
		() => project,
		async () => {
			autoSaveManager.markProjectLoaded();
			project = mkProject("held, edited");
			autoSaveManager.holdProjectSaves(true);
			await autoSaveManager.runTick();
			assert.equal(saves, 0, "nothing is written while the person chooses");
			autoSaveManager.pause(); // a generation run starts...
			autoSaveManager.resume(); // ...and ends
			await autoSaveManager.runTick();
			assert.equal(saves, 0, "the run's resume does not lift the hold");
			autoSaveManager.holdProjectSaves(false);
			await autoSaveManager.runTick();
			assert.equal(saves, 1, "chosen: the tab's edits save again");
		},
	);
});

test("the editor sends its version, stops at a newer one, and autosave never makes a row", () => {
	const host = read(HOST);
	// Every edit save names the version this tab loaded or last saved.
	assert.match(host, /\.\.\.\(expected \? \{ expected_updated_at: expected \} : \{\}\)/);
	assert.match(host, /opts\?\.expectedVersion \?\?\s*heldTemplateVersion\(targetId\) \?\?\s*syncedTemplate\(targetId\)\?\.updatedAt/);
	assert.match(host, /if \(isTemplateChangedResponse\(saveRes\.status, refusal\)\)/);
	// Conflict mode: autosave paused, and no save goes over the newer copy until the person chooses.
	assert.match(host, /if \(conflictRef\.current && !opts\?\.resolvingConflict\) \{/);
	assert.match(host, /autoSaveManager\.holdProjectSaves\(true\)/);
	assert.match(host, /<TemplateConflictBanner/);
	// A failed autosave reaches the tick, which keeps the old hash.
	assert.match(host, /autoSaveManager\.setProjectSaver\(async \(\) => \(await handleSave\(\{ attach: false, rethrow: true \}\)\) \?\? false\);/);
	// Autosave saves the open template only when this account owns it and it is
	// not built in: the paths that make a copy (the built-in clone, the clone on a
	// 404 for someone else's template) cannot run from a tick. Asked again once the
	// save has its turn: another template may be open by then.
	assert.match(host, /const canAutoSave = savesLocally \|\| \(activeOwned && !activeBuiltin\);/);
	assert.match(
		host,
		/const nowhereToSave = \(\) =>\s*!personAsked &&\s*!opts\?\.targetTemplateId &&\s*!!boundTemplateFor\(openProject\(\)\) &&\s*!\(canAutoSave && belongsToTemplate\(openProject\(\), activeTemplateId\)\);/,
	);
	assert.equal(host.match(/if \(nowhereToSave\(\)\) return;/g)?.length, 2);
	assert.match(host, /\} else if \(activeBuiltin && !opts\?\.targetTemplateId\) \{/);
	assert.match(host, /saveRes\.status === 404 && !activeOwned && !isNew && !opts\?\.targetTemplateId/);
	// The Toolbar's save rejects with the reason, and cannot step past the banner.
	const bridge = host.slice(host.indexOf("w.__mediaEditorHostSave = "), host.indexOf("w.__mediaEditorListTemplates"));
	assert.match(bridge, /rethrow: true/);
	assert.doesNotMatch(bridge, /resolvingConflict|\.\.\.arg/);
	// It names a version of another template alone, a table row's own: which one is open here the tab knows itself.
	assert.match(bridge, /expectedVersion: arg\?\.targetTemplateId && arg\.targetTemplateId !== activeTemplateId \? arg\.expectedVersion : undefined,/);
	// The row's copy as loaded counts as saved: marked in the same step as the
	// load (only comments between), so no edit is counted with it; the keyed copy
	// only where no edit can land meanwhile. The tests above run these marks.
	const markedAtLoad = /\.loadProject\([^\n]*\);\n(?:\s*\/\/[^\n]*\n)*\s*/.source;
	assert.match(
		host,
		new RegExp(
			// (Between the mark and the keying, with no await: the saved undo steps going back.)
			`${markedAtLoad}const generatedNarration = ttsUploadPromises\\.length > 0;\\n\\s*if \\(!generatedNarration\\) autoSaveManager\\.markProjectLoaded\\(\\);\\n(?:(?![^\\n]*\\bawait\\b)[^\\n]*\\n)*\\s*const keyed = await keyPendingMotionGraphics\\(orProject\\);`,
		),
		"narration made by this open is the first tick's to write, with its file's URL",
	);
	assert.match(host, /if \(keyed && !editorOnScreen && !generatedNarration\) autoSaveManager\.markProjectLoaded\(\);/);
	assert.match(
		host,
		/editorOnScreen = true;\n\s*void applyLoadedTemplate\(\)/,
		"the load that waited for a generation run runs under the editor on screen",
	);
	assert.match(host, /autoSaveManager\.carryProjectSaved\(\(\) => useProjectStore\.setState\(\{ project: next \}\)\);/);
	const loader = read("lib/ai-director/load-template-into-store.ts");
	assert.match(
		loader,
		new RegExp(
			// (Changes brought back from a page that closed are not saved yet, so they are not marked.)
			`${markedAtLoad}const marked = !useProjectStore\\.getState\\(\\)\\.generationInProgress;\\n\\s*if \\(marked && !restore\\) autoSaveManager\\.markProjectLoaded\\(\\);`,
		),
	);
	assert.match(loader, /if \(keyedAsLoaded && keyed > 0\) autoSaveManager\.markProjectLoaded\(\);/);
	// What the open does later and is not an edit carries the mark.
	assert.match(readSource("packages/actioneditor-editor/stores/project-store.ts"), /\nautoSaveManager\.attachProject\(getAutoSaveProject, ownMergeFields\);\n/);
	assert.match(
		read("packages/actioneditor-editor/stores/engine-project-state.ts"),
		/autoSaveManager\.carryProjectSaved\(\(\) => \{\n\s*maskEngine\.resize\([^\n]*\n\s*maskEngine\.loadMasks\(/,
	);
	const hydrate = read("lib/media/hydrate-project-blobs.ts");
	assert.match(
		hydrate,
		/const carry: Carry = \(change\) => autoSaveManager\.carryProjectSaved\(change\);\n\s*carry\(\(\) => resolveChunkedSources\(store, onProgress\)\);/,
	);
	assert.match(hydrate, /carry\(\(\) =>\n\s*store\.setState\(/, "a file, with the size read from it");
});
