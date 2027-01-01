/**
 * A template's Lottie, sticker and 3D clips come back on every open of it, on
 * their rows and with the 3D object's model file, and a save straight after an
 * open writes them back unchanged (lib/editor/engine-clips-reopen.ts).
 *
 * Until 2026-11-21 the editor's own open (editor-host.tsx) put none of
 * the four back, and its next save wrote the template without them. The other
 * opens put the clips back on rows the edit had not kept (a row holding only
 * these clips is no ShotStack track), where they were neither drawn nor listed,
 * and no open had the object's model file. Each open below goes through its real
 * function; the stores are the real modules over an IndexedDB held in memory.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { installMemoryIndexedDb, quietly } from "./helpers/memory-indexeddb";


installMemoryIndexedDb();

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
/** The core engines, through require as the store loads them: node's ESM loader cannot take the bundle. */
const coreModule = await import("@actioneditor/core");
const core = () => coreModule;

// biome-ignore lint/suspicious/noExplicitAny: saved edits and store snapshots are read deep in the checks.
type Json = Record<string, any>;

const ID = "local_e4c1000000000001";
const OLDER_ID = "local_e4c1000000000002";
const BLANK_ID = "local_e4c1000000000009";
const VIDEO_BLOB = "vid-blob-0001";
const MODEL = "model-item-0001";
const MODEL_BYTES = "glTF-test-model";
const ROW = { graphics: "track-g-1", scene: "track-s-1", video: "track-v-1", object: "track-o-1" } as const;
const SAVED_ORDER = [ROW.graphics, ROW.scene, ROW.video, ROW.object];
const ROW_TYPE: Record<string, string> = { lottie: "graphics", sticker: "graphics", scene: "scene3d", object: "object3d" };

const at = (x: number, y: number) => ({
	position: { x, y },
	scale: { x: 1, y: 1 },
	rotation: 0,
	anchor: { x: 0.5, y: 0.5 },
	opacity: 1,
});

const LOTTIE = {
	id: "lottie-0001",
	type: "lottie",
	trackId: ROW.graphics,
	startTime: 0.5,
	duration: 2,
	transform: at(0.3, 0.4),
	keyframes: [],
	loop: true,
	playbackRate: 1,
	animationJson: { v: "5.7.4", fr: 30, ip: 0, op: 60, w: 200, h: 200, nm: "dot", ddd: 0, assets: [], layers: [] },
};
const STICKER = {
	id: "emoji-0001",
	trackId: ROW.graphics,
	startTime: 1,
	duration: 3,
	type: "emoji",
	imageUrl: "data:image/png;base64,iVBORw0KGgo=",
	category: "emojis",
	name: "😀",
	transform: at(0.7, 0.2),
	keyframes: [],
};
const SCENE = {
	id: "scene-0001",
	trackId: ROW.scene,
	startTime: 0,
	duration: 4,
	name: "3D Scene 1",
	viewport: at(0.5, 0.6),
	camera: { position: { x: 0, y: 1.6, z: 4 }, pointOfInterest: { x: 0, y: 1.2, z: 0 }, fov: 45, near: 0.1, far: 1000 },
	background: "transparent",
	lights: { ambient: 0.6, directional: { color: "#ffffff", intensity: 1.2, position: { x: 3, y: 6, z: 4 } } },
	keyframes: [],
};
const OBJECT = {
	id: "obj-0001",
	trackId: ROW.object,
	sceneId: SCENE.id,
	startTime: 0,
	duration: 4,
	name: "car",
	source: { kind: "glb", mediaId: MODEL },
	transform: {
		position: { x: 0.2, y: 0, z: 0 },
		anchor: { x: 0, y: 0, z: 0 },
		scale: { x: 1, y: 1, z: 1 },
		rotation: { x: 0, y: 0.5, z: 0 },
		opacity: 1,
	},
	keyframes: [],
};

const VIDEO_EDIT = {
	timeline: {
		tracks: [
			{
				clips: [
					{
						id: "clip-v-1",
						asset: { type: "video", src: `local://${VIDEO_BLOB}` },
						start: 0,
						length: 6,
						openreelTrack: { id: ROW.video, name: "Video 1" },
					},
				],
			},
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 }, fps: 25 },
};
const META = { duration: 6, width: 1080, height: 1920, frameRate: 25, codec: "h264", sampleRate: 48000, channels: 2, fileSize: 11 };
const MODEL_META = { duration: 0, width: 0, height: 0, frameRate: 0, codec: "glb", sampleRate: 0, channels: 0, fileSize: MODEL_BYTES.length };

async function asGuest<T>(run: () => Promise<T>): Promise<T> {
	const session = await import("../lib/editor/session");
	session.setEditorSessionMode("guest");
	try {
		return await run();
	} finally {
		session.setEditorSessionMode("account");
	}
}

const ext = (edit: Json | null | undefined): Json => {
	const entry = (edit?.merge ?? []).find((m: Json) => m?.find === "__OPENREEL_EXT__");
	return entry?.replace ? JSON.parse(entry.replace) : {};
};
/** What a save writes of the four kinds: their buckets and their rows. */
const fourKinds = (edit: Json | null | undefined) => {
	const e = ext(edit);
	return {
		lottieClips: e.lottieClips,
		stickerClips: e.stickerClips,
		sceneClips: e.sceneClips,
		object3dClips: e.object3dClips,
		engineTracks: e.engineTracks,
	};
};

/** Open something else first, so an open below starts from a store and engines that do not hold the four. */
async function openBlank(): Promise<void> {
	const { shotstackToOpenReel } = await import("../lib/template/converter");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { graphicsEngine, sceneEngine } = core();
	useProjectStore.getState().loadProject(shotstackToOpenReel({ timeline: { tracks: [] } } as never, { projectId: BLANK_ID }) as never);
	assert.equal(graphicsEngine.getAllLottieClips().length + sceneEngine.getAllObjectClips().length, 0);
}

/** The store and the engines hold the four, on rows of their kind, and the object its model file. */
async function assertStoreHoldsFour(where: string, opts: { modelBlob: boolean; modelSrc: string; rowNames?: boolean }) {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { graphicsEngine, sceneEngine } = core();
	const project = useProjectStore.getState().project as unknown as Json;
	const tracks = project.timeline.tracks as Json[];
	assert.deepEqual(
		tracks.map((t) => t.id),
		SAVED_ORDER,
		`${where}: every row is back, in the order saved`,
	);
	assert.deepEqual(
		tracks.map((t) => t.type),
		["graphics", "scene3d", "video", "object3d"],
		`${where}: each row of its kind`,
	);
	if (opts.rowNames !== false) {
		assert.deepEqual(
			tracks.map((t) => t.name),
			["Graphics 1", "3D Scene 1", "Video 1", "3D Object 1"],
			`${where}: with its name`,
		);
	}
	const strip = (clip: Json) => {
		const { modelSrc: _m, ...rest } = clip;
		return rest;
	};
	assert.deepEqual(graphicsEngine.getAllLottieClips(), [LOTTIE], `${where}: the Lottie, at its time and place`);
	assert.deepEqual(graphicsEngine.getAllStickerClips(), [STICKER], `${where}: the sticker`);
	assert.deepEqual(sceneEngine.getAllSceneClips(), [SCENE], `${where}: the 3D scene`);
	assert.deepEqual(sceneEngine.getAllObjectClips().map((c) => strip(c as never)), [OBJECT], `${where}: the 3D object`);
	const clips: Array<[string, Json]> = [
		["lottie", graphicsEngine.getAllLottieClips()[0] as never],
		["sticker", graphicsEngine.getAllStickerClips()[0] as never],
		["scene", sceneEngine.getAllSceneClips()[0] as never],
		["object", sceneEngine.getAllObjectClips()[0] as never],
	];
	for (const [kind, clip] of clips) {
		const row = tracks.find((t) => t.id === clip.trackId);
		assert.equal(row?.type, ROW_TYPE[kind], `${where}: the ${kind} sits on a ${ROW_TYPE[kind]} row the project has, so it is drawn and listed`);
	}
	const model = (project.mediaLibrary.items as Json[]).find((i) => i.id === MODEL);
	assert.ok(model, `${where}: the object's model file is in the library, under the id the object names`);
	assert.equal(model.type, "model");
	assert.equal(model.originalUrl, opts.modelSrc, `${where}: at the address saved`);
	if (opts.modelBlob) {
		assert.equal(model.name, "car.glb", `${where}: with its name`);
		assert.equal(await model.blob?.text(), MODEL_BYTES, `${where}: and its bytes from this browser`);
		const plan = await useProjectStore.getState().sweepOrphanMediaBlobs(true);
		assert.ok(!plan.orphanIds.includes(MODEL), `${where}: the sweep keeps the model's blob`);
	}
}

// ── The save ────────────────────────────────────────────────────────────────

test("a save lists the rows of the four kinds and writes the model file's address on the object", async () => {
	const { engineRowsForSave, withModelSources, restoreEngineRows, modelItemsFromExtension } = await import(
		"../lib/editor/engine-clips-reopen"
	);
	const tracks = [
		{ id: "g", type: "graphics", name: "Graphics 1", hidden: true },
		{ id: "v", type: "video", name: "Video 1" },
		{ id: "o", type: "object3d", name: "3D Object 1" },
	];
	const saved = engineRowsForSave(tracks, { lottieClips: [{ id: "l", trackId: "g" }], object3dClips: [{ id: "x", trackId: "o" }] });
	assert.deepEqual(saved, {
		order: ["g", "v", "o"],
		rows: [
			{ id: "g", name: "Graphics 1", hidden: true, type: "graphics" },
			{ id: "o", name: "3D Object 1", type: "object3d" },
		],
	});
	assert.equal(engineRowsForSave(tracks, {}), undefined, "nothing to list with none of the four");
	// A clip whose row the project in hand lacks keeps the row it was saved with.
	assert.deepEqual(engineRowsForSave([], { sceneClips: [{ id: "s", trackId: "o" }] }, saved)?.rows, [saved?.rows[1]]);

	const object: { id: string; trackId: string; source: Json; modelSrc?: string } = {
		id: "x",
		trackId: "o",
		source: { kind: "glb", mediaId: "m" },
	};
	const items = [{ id: "m", originalUrl: "local://m" }];
	assert.equal(withModelSources([object], items)[0].modelSrc, "local://m");
	assert.equal(withModelSources([object], [{ id: "m", originalUrl: "blob:x" }])[0].modelSrc, undefined, "a tab's blob: URL is no address");
	const withUrl = { ...object, source: { kind: "glb", url: "https://x.test/a.glb" } };
	assert.equal(withModelSources([withUrl], items)[0], withUrl, "an object with its own URL needs none");
	const kept = { ...object, modelSrc: "https://x.test/kept.glb" };
	assert.equal(withModelSources([kept], [])[0].modelSrc, "https://x.test/kept.glb", "an item not in the library keeps the address opened with");

	// The open side, alone: the items, and the rows in saved order or where adding one puts it.
	assert.deepEqual(
		modelItemsFromExtension({ object3dClips: [kept, { ...object, id: "y" }] }, "tpl_account").map((i) => [i.id, i.originalUrl, i.name]),
		[["m", "https://x.test/kept.glb", "kept.glb"]],
		"one item per id; an account template has no device to look in",
	);
	assert.deepEqual(
		modelItemsFromExtension({ object3dClips: [object] }, "local_abc").map((i) => i.originalUrl),
		["local://m"],
		"a project on this device saved before the address: the blob the import kept under the item's id",
	);
	const project = {
		timeline: { tracks: [{ id: "v", type: "video" }] as Array<{ id: string; type?: string; [k: string]: unknown }> },
		lottieClips: [{ trackId: "g" }],
		object3dClips: [{ trackId: "o" }],
	};
	assert.equal(restoreEngineRows(project, { engineTracks: saved }), 2);
	assert.deepEqual(
		project.timeline.tracks.map((t) => [t.id, t.type, t.name, t.hidden]),
		[
			["g", "graphics", "Graphics 1", true],
			["v", "video", undefined, undefined],
			["o", "object3d", "3D Object 1", false],
		],
	);
	assert.equal(restoreEngineRows(project, { engineTracks: saved }), 0, "a row the project has is not added twice");
	const older = {
		timeline: { tracks: [{ id: "v", type: "video" }] as Array<{ id: string; type?: string; [k: string]: unknown }> },
		sceneClips: [{ trackId: "s" }],
		object3dClips: [{ trackId: "o" }],
		lottieClips: [{ trackId: "g" }],
	};
	restoreEngineRows(older, null);
	assert.deepEqual(
		older.timeline.tracks.map((t) => [t.id, t.name]),
		[
			["g", "Graphics 1"],
			["s", "3D Scene 1"],
			["v", undefined],
			["o", "3D Object 1"],
		],
		"a save before the list: graphics and scene rows on top, the object row at the bottom, named as new ones",
	);
});

test("the four kinds survive save → open → save on every open path", async () => {
	const { GUEST_EDITOR_CONTEXT } = await import("../lib/editor/session");
	const local = await import("../packages/actioneditor-editor/services/local-projects");
	const media = await import("../packages/actioneditor-editor/services/media-storage");
	const { shotstackToOpenReel } = await import("../lib/template/converter");
	const { reconstructTemplateGraphics } = await import("../lib/editor/reconstruct-template-graphics");
	const { loadTemplateIntoStore } = await import("../lib/ai-director/load-template-into-store");
	const { saveProjectAsTemplate } = await import("../lib/editor/automation");
	const { buildExtensionsFromEngines, readExtensionsFromProject } = await import("../lib/editor/ext-sync");
	const { collectLiveEngines } = await import("../lib/editor/live-engines");
	const { nameLocalMedia } = await import("../packages/actioneditor-editor/services/local-media-names");
	const { restoreKeptLibrary } = await import("../packages/actioneditor-editor/services/guest-library-keep");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { bindProjectToTemplate } = await import("../packages/actioneditor-editor/services/project-template-binding");

	await asGuest(() =>
		quietly(async () => {
			// ── A person's session: a video, a Lottie and a sticker on a graphics row,
			// a 3D scene and an object from a model file, each on its own row. ──
			await media.saveMediaBlob(ID, VIDEO_BLOB, new Blob(["video-bytes"], { type: "video/mp4" }), META);
			// The model's import keeps its File under the item's id (stores/project-store.ts).
			await media.saveMediaBlob(ID, MODEL, new File([MODEL_BYTES], "car.glb"), MODEL_META);
			const session = shotstackToOpenReel(VIDEO_EDIT as never, { projectId: ID, projectName: "Four kinds" }) as unknown as Json;
			const row = (id: string, type: string, name: string) => ({
				id,
				type,
				name,
				clips: [],
				transitions: [],
				locked: false,
				hidden: false,
				muted: false,
				solo: false,
			});
			session.timeline.tracks = [
				row(ROW.graphics, "graphics", "Graphics 1"),
				row(ROW.scene, "scene3d", "3D Scene 1"),
				...session.timeline.tracks,
				row(ROW.object, "object3d", "3D Object 1"),
			];
			session.mediaLibrary.items = [
				...(await local.attachLocalMediaBlobs(session.mediaLibrary.items)).map((item: Json) => ({
					...item,
					name: "harbor walk.mp4",
				})),
				{
					id: MODEL,
					name: "car.glb",
					type: "model",
					fileHandle: null,
					blob: new File([MODEL_BYTES], "car.glb"),
					metadata: MODEL_META,
					thumbnailUrl: null,
					waveformData: null,
				},
			];
			Object.assign(session, { lottieClips: [LOTTIE], stickerClips: [STICKER], sceneClips: [SCENE], object3dClips: [OBJECT] });
			useProjectStore.getState().loadProject(session as never);
			bindProjectToTemplate(ID, ID);

			// ── The first save. ──
			assert.equal(await saveProjectAsTemplate(GUEST_EDITOR_CONTEXT, "Four kinds", { templateId: ID }), ID);
			const first = await local.readLocalTemplate(ID);
			const saved = fourKinds(first?.edit);
			assert.deepEqual(saved.lottieClips, [LOTTIE], "the row holds the Lottie");
			assert.deepEqual(saved.stickerClips, [STICKER], "the sticker");
			assert.deepEqual(saved.sceneClips, [SCENE], "the scene");
			assert.deepEqual(saved.object3dClips, [{ ...OBJECT, modelSrc: `local://${MODEL}` }], "the object, with its model file's address");
			assert.deepEqual(
				(first?.edit as Json).timeline.tracks.map((t: Json) => t.clips[0].openreelTrack.id),
				[ROW.video],
				"the edit's tracks are the ShotStack clips' rows only, so the other rows ride the blob",
			);
			assert.deepEqual(saved.engineTracks, {
				order: SAVED_ORDER,
				rows: [
					{ id: ROW.graphics, name: "Graphics 1", type: "graphics" },
					{ id: ROW.scene, name: "3D Scene 1", type: "scene3d" },
					{ id: ROW.object, name: "3D Object 1", type: "object3d" },
				],
			});
			assert.deepEqual(
				first?.media,
				[
					{ blobId: VIDEO_BLOB, name: "harbor walk.mp4", type: "video" },
					{ blobId: MODEL, name: "car.glb", type: "model" },
				],
				"the names list has the model like any other file",
			);
			assert.ok(local.blobIdsNamedIn(first?.edit).includes(MODEL), "the edit names the model's blob, so no sweep frees it");

			/**
			 * A save straight after an open, as an agent's or a park save writes it: the
			 * four unchanged. Under node this save cannot reach the scene engine (its
			 * import("@actioneditor/core") fails here), so it reads the project's copy;
			 * hostBuildUnchanged below reads the engines themselves.
			 */
			const saveAgainUnchanged = async (where: string, id: string, expected: Json) => {
				assert.equal(await saveProjectAsTemplate(GUEST_EDITOR_CONTEXT, "Four kinds", { templateId: id }), id);
				const again = await local.readLocalTemplate(id);
				assert.deepEqual(fourKinds(again?.edit), expected, `${where}: the save after the open writes the four back unchanged`);
				assert.deepEqual(
					(again?.edit as Json).timeline.tracks,
					(first?.edit as Json).timeline.tracks,
					`${where}: and the edit's tracks`,
				);
				assert.ok(
					again?.media?.some((e) => e.blobId === MODEL && e.type === "model" && e.name === "car.glb"),
					`${where}: and the model in the names list`,
				);
			};
			/**
			 * The editor host's save builds the blob from the live engines over the
			 * project (editor-host.tsx handleSave). The engines are the ones
			 * the store loaded; an engine the open left empty clears its bucket here,
			 * as it did in the editor.
			 */
			const hostBuildUnchanged = async (where: string, expected: Json) => {
				const project = useProjectStore.getState().project;
				const built = buildExtensionsFromEngines({
					...(await collectLiveEngines()),
					graphicsEngine: core().graphicsEngine as never,
					sceneEngine: core().sceneEngine as never,
					project: project as never,
					existing: readExtensionsFromProject(project as never),
				}) as Json;
				assert.deepEqual(
					{
						lottieClips: built.lottieClips,
						stickerClips: built.stickerClips,
						sceneClips: built.sceneClips,
						object3dClips: built.object3dClips,
						engineTracks: built.engineTracks,
					},
					expected,
					`${where}: the editor's save builds the four unchanged`,
				);
			};

			// ── 1. The Director's loader: an agent's editor_open in the tab or on a box
			// page, an idle wake, the editor's tab switch and its "load newer". ──
			await openBlank();
			await loadTemplateIntoStore({ templateId: ID, context: GUEST_EDITOR_CONTEXT, hydrateMedia: false });
			await assertStoreHoldsFour("loadTemplateIntoStore", { modelBlob: true, modelSrc: `local://${MODEL}` });
			await hostBuildUnchanged("loadTemplateIntoStore", saved);
			await saveAgainUnchanged("loadTemplateIntoStore", ID, saved);

			// ── 2. The editor host's first open, step by step as initializeEditor runs
			// them (the source check below holds it to these calls). ──
			await openBlank();
			const loadEdit = (await local.readLocalTemplate(ID))?.edit;
			const orProject = shotstackToOpenReel(loadEdit as never, { projectName: "Four kinds", projectId: ID }) as unknown as Json;
			orProject.mediaLibrary.items = await local.attachLocalMediaBlobs(orProject.mediaLibrary.items);
			orProject.mediaLibrary.items = await nameLocalMedia(orProject.mediaLibrary.items, ID);
			orProject.mediaLibrary.items = await restoreKeptLibrary(orProject.mediaLibrary.items, ID);
			const fetched: string[] = [];
			await reconstructTemplateGraphics(orProject as never, {
				fetchSvgText: async (url) => {
					fetched.push(url);
					return null;
				},
			});
			useProjectStore.getState().loadProject(orProject as never);
			bindProjectToTemplate(ID, ID);
			await assertStoreHoldsFour("the editor's open", { modelBlob: true, modelSrc: `local://${MODEL}` });
			await hostBuildUnchanged("the editor's open", saved);
			await saveAgainUnchanged("the editor's open", ID, saved);
			assert.deepEqual(fetched, [], "nothing fetched: the template has no remote SVG");

			// ── 3. A render's open (regenerate-clip-video), the guest live player and the
			// script view's import: the converter, then reconstructTemplateGraphics. ──
			await openBlank();
			const rendered = shotstackToOpenReel(loadEdit as never, { projectId: ID }) as unknown as Json;
			await reconstructTemplateGraphics(rendered as never);
			useProjectStore.getState().loadProject(rendered as never);
			bindProjectToTemplate(ID, ID);
			await assertStoreHoldsFour("reconstructTemplateGraphics", { modelBlob: false, modelSrc: `local://${MODEL}` });
			await hostBuildUnchanged("reconstructTemplateGraphics", saved);

			// ── 4. A project saved before this change: no row list, no model address,
			// the model left out of the names list. ──
			const olderEdit = structuredClone(loadEdit) as Json;
			const olderExt = ext(olderEdit);
			delete olderExt.engineTracks;
			for (const clip of olderExt.object3dClips) delete clip.modelSrc;
			olderEdit.merge.find((m: Json) => m.find === "__OPENREEL_EXT__").replace = JSON.stringify(olderExt);
			await local.writeLocalTemplate({
				id: OLDER_ID,
				name: "Four kinds, older",
				edit: olderEdit,
				media: first?.media?.filter((e) => e.type !== "model"),
			});
			assert.ok(!local.blobIdsNamedIn(olderEdit).includes(MODEL), "an older edit does not name the model's blob");
			await openBlank();
			await loadTemplateIntoStore({ templateId: OLDER_ID, context: GUEST_EDITOR_CONTEXT, hydrateMedia: false });
			await assertStoreHoldsFour("an older project", { modelBlob: true, modelSrc: `local://${MODEL}` });
			await saveAgainUnchanged("an older project", OLDER_ID, saved);
		}),
	);
});

test("an account template's four kinds and model address come back through the loader", async () => {
	const { loadTemplateIntoStore } = await import("../lib/ai-director/load-template-into-store");
	const { buildExtensionsFromEngines, readExtensionsFromProject } = await import("../lib/editor/ext-sync");
	const { collectLiveEngines } = await import("../lib/editor/live-engines");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const TPL = "tpl-four-kinds";
	const MODEL_URL = "https://media.test/models/car.glb";
	const accountEdit = structuredClone(VIDEO_EDIT) as Json;
	accountEdit.timeline.tracks[0].clips[0].asset.src = "https://media.test/harbor.mp4";
	const saved = {
		lottieClips: [LOTTIE],
		stickerClips: [STICKER],
		sceneClips: [SCENE],
		object3dClips: [{ ...OBJECT, modelSrc: MODEL_URL }],
		engineTracks: {
			order: SAVED_ORDER,
			rows: [
				{ id: ROW.graphics, name: "Graphics 1", type: "graphics" },
				{ id: ROW.scene, name: "3D Scene 1", type: "scene3d" },
				{ id: ROW.object, name: "3D Object 1", type: "object3d" },
			],
		},
	};
	accountEdit.merge = [{ find: "__OPENREEL_EXT__", replace: JSON.stringify({ v: 1, ...saved }) }];
	const realFetch = globalThis.fetch;
	const asked: string[] = [];
	globalThis.fetch = (async (input: unknown) => {
		const url = String(input);
		asked.push(url);
		if (url.startsWith(`/api/test/templates/${TPL}`)) {
			return new Response(JSON.stringify({ id: TPL, name: "Four kinds", edit: accountEdit, updated_at: "2026-11-21T00:00:00Z" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response("", { status: 404 });
	}) as typeof fetch;
	try {
		await quietly(async () => {
			await openBlank();
			await loadTemplateIntoStore({
				templateId: TPL,
				context: { templatesApiBase: "/api/test/templates", templatesApiQuery: "" } as never,
				hydrateMedia: false,
			});
			await assertStoreHoldsFour("an account template", { modelBlob: false, modelSrc: MODEL_URL });
			const project = useProjectStore.getState().project;
			const built = buildExtensionsFromEngines({
				...(await collectLiveEngines()),
				graphicsEngine: core().graphicsEngine as never,
				sceneEngine: core().sceneEngine as never,
				project: project as never,
				existing: readExtensionsFromProject(project as never),
			}) as Json;
			assert.deepEqual(
				{
					lottieClips: built.lottieClips,
					stickerClips: built.stickerClips,
					sceneClips: built.sceneClips,
					object3dClips: built.object3dClips,
					engineTracks: built.engineTracks,
				},
				saved,
				"the save after the open writes the four and the model address back unchanged",
			);
		});
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.deepEqual(asked, [`/api/test/templates/${TPL}`], "the template row only: the model is not fetched by an open without media");
});

test("a save with no engine to read keeps the four from the save before", async () => {
	const { buildExtensionsFromEngines } = await import("../lib/editor/ext-sync");
	const existing = { v: 1, lottieClips: [LOTTIE], stickerClips: [STICKER], sceneClips: [SCENE], object3dClips: [OBJECT] };
	const rebuilt = buildExtensionsFromEngines({ existing: existing as never, project: {} }) as Json;
	assert.deepEqual(
		[rebuilt.lottieClips, rebuilt.stickerClips, rebuilt.sceneClips, rebuilt.object3dClips],
		[[LOTTIE], [STICKER], [SCENE], [OBJECT]],
	);
	// An engine that reports none is a clear, as for every other bucket.
	const cleared = buildExtensionsFromEngines({
		existing: existing as never,
		project: {},
		graphicsEngine: { getAllShapeClips: () => [], getAllSVGClips: () => [], getAllStickerClips: () => [], getAllLottieClips: () => [] } as never,
		sceneEngine: { getAllSceneClips: () => [], getAllObjectClips: () => [] } as never,
	}) as Json;
	assert.deepEqual([cleared.lottieClips, cleared.stickerClips, cleared.sceneClips, cleared.object3dClips], [undefined, undefined, undefined, undefined]);
});

test("a guest's model file is kept like any other item: in the names list, by the keep rule, used by its object", async () => {
	const { localMediaEntries } = await import("../packages/actioneditor-editor/services/local-projects");
	const { libraryOnlyItems, libraryEntriesFor } = await import("../packages/actioneditor-editor/services/guest-library-keep");
	const model = { id: "m1", name: "car.glb", type: "model", blob: new Blob([MODEL_BYTES]), originalUrl: "local://m1" };
	assert.deepEqual(localMediaEntries([model]), [{ blobId: "m1", name: "car.glb", type: "model" }]);
	assert.deepEqual(libraryOnlyItems([model], []), [model], "a model no object draws is library-only, kept on This computer");
	assert.deepEqual(libraryOnlyItems([model], [], ["m1"]), [], "a model an object draws is in use, as a clip's media is");
	assert.deepEqual(libraryEntriesFor([model], [], new Set(["m1"])), [{ blobId: "m1", name: "car.glb", type: "model" }]);
	assert.deepEqual(libraryEntriesFor([model], [], new Set(["m1"]), ["m1"]), []);
	const keep = src("packages/actioneditor-editor/services/guest-library-keep.ts");
	assert.match(keep, /const alsoUsed = modelIdsInUse\(\);/, "the keep run counts the objects' models as used");
	assert.match(keep, /libraryEntriesFor\(project\.mediaLibrary\.items, project\.timeline\.tracks, kept, modelIdsInUse\(\)\)/);
});

test("every open of a saved template goes through reconstructTemplateGraphics", () => {
	const host = src("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	const open = host.slice(host.indexOf("const initializeEditor = useCallback("), host.indexOf("projectStore.loadProject(opened"));
	const steps = [
		"shotstackToOpenReel(loadEdit as ShotstackEdit,",
		"await attachLocalMediaBlobs(orProject.mediaLibrary.items)",
		"await nameLocalMedia(orProject.mediaLibrary.items, templateId)",
		"await restoreKeptLibrary(orProject.mediaLibrary.items, templateId)",
		"await templateFontsReady;",
		"await reconstructTemplateGraphics(orProject as never, {",
	];
	let last = -1;
	for (const step of steps) {
		const i = open.indexOf(step);
		assert.ok(i > last, `the editor's open runs ${step} in this order, before loadProject`);
		last = i;
	}
	assert.doesNotMatch(host, /parseExtensions\(|engineClipsFromSideband\(|deserializeColorGradingMap\(/, "and keeps no copy of its own");
	const save = host.slice(host.indexOf("const saveProject = useCallback("));
	assert.ok(
		save.indexOf("await keepLocalFiles();") > 0 && save.indexOf("await keepLocalFiles();") < save.indexOf("buildProjectEdit("),
		"the save keeps the files that are only in this browser before it names them",
	);
	const builder = src("lib/editor/project-edit.ts");
	assert.ok(
		builder.indexOf("project.mediaLibrary.items.map(where === \"device\" ? namedByBlob : withoutLocalSrc)") > 0 &&
			builder.indexOf("project.mediaLibrary.items.map(where === \"device\" ? namedByBlob : withoutLocalSrc)") <
				builder.indexOf("extensions = buildExtensionsFromEngines({"),
		"blob-only files have their local:// src before the blob names the model's",
	);
	assert.match(builder, /mediaLibrary: \{ \.\.\.project\.mediaLibrary, items \},\s*\} as unknown as ProjectLike,/);

	const script = src("packages/actioneditor-editor/editor/ScriptViewDialog.tsx");
	assert.ok(
		script.indexOf("await reconstructTemplateGraphics(orProject as never);") > 0 &&
			script.indexOf("await reconstructTemplateGraphics(orProject as never);") < script.indexOf("loadProject(orProject as any)"),
		"the script view's import reconstructs before it loads",
	);
	assert.match(src("lib/ai-director/load-template-into-store.ts"), /await reconstructTemplateGraphics\(project as never\);/);
	assert.match(src("lib/clip/regenerate-video.ts"), /await reconstructTemplateGraphics\(project as any\);/);
	// Both players (the guest's and OBS's) open a playlist item through one function.
	assert.match(src("packages/actioneditor-editor/services/player-template.ts"), /await reconstructTemplateGraphics\(project as never\);/);
	assert.match(src("components/guest-editor/guest-live-player.tsx"), /buildPlayerTemplate\(/);
	assert.match(src("lib/editor/reconstruct-template-graphics.ts"), /restoreEngineRows\(orProject, ext\);/);
});
