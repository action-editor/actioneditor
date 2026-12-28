/**
 * The real project store and engines, for tests that place graphics, open composed decks and save them as
 * projects on this device. There is no network, so a graphic is placed without its sounds, and nothing is drawn.
 */
import assert from "node:assert/strict";
import { after, before } from "node:test";
import { loadTemplateIntoStore } from "../../lib/ai-director/load-template-into-store";
import { saveProjectAsTemplate } from "../../lib/editor/automation";
import { GUEST_EDITOR_CONTEXT, setEditorSessionMode } from "../../lib/editor/session";
import { compiledToEdit } from "../../lib/template/components/build-edit";
import type { Look } from "../../lib/template/components/motion";
import type { CompiledScene, ComponentRatio } from "../../lib/template/components/types";
import { setProjectLook } from "../../packages/actioneditor-editor/editor/motion/apply-motion";
import { insertGraphic } from "../../packages/actioneditor-editor/editor/motion/insert-graphic";
import { writeLocalTemplate } from "../../packages/actioneditor-editor/services/local-projects";
import { bindProjectToTemplate } from "../../packages/actioneditor-editor/services/project-template-binding";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { installMemoryIndexedDb } from "./memory-indexeddb";

/** Pictures of the media library, for the slots that take one. */
export const PICTURES = ["pic-a", "pic-b", "pic-c"];
const real = { fetch: globalThis.fetch, log: console.log, canvas: globalThis.OffscreenCanvas, parser: globalThis.DOMParser };
export const store = () => useProjectStore.getState();
const SAVED = "local_10c4000000000001";

before(() => {
	installMemoryIndexedDb();
	setEditorSessionMode("guest");
	globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
	console.log = () => {};
	// The mask engine makes one as it starts.
	globalThis.OffscreenCanvas = class {
		getContext = () => ({});
	} as never;
	// Of a drawing only its size is read.
	globalThis.DOMParser = class {
		parseFromString = (svg: string) => ({
			querySelector: () => ({ getAttribute: (name: string) => svg.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? null }),
		});
	} as never;
	useEngineStore.setState({ initialized: true });
});
after(() => {
	setEditorSessionMode("account");
	globalThis.fetch = real.fetch;
	console.log = real.log;
	globalThis.OffscreenCanvas = real.canvas;
	globalThis.DOMParser = real.parser;
	useEngineStore.setState({ initialized: false });
});

/** An empty project in this Look with one graphic on it; answers its parts. */
export async function place(kind: string, look: Look, values?: Record<string, string | string[]>, [width, height] = [1920, 1080]): Promise<string[]> {
	store().createNewProject("Graphics", { width, height, frameRate: 30 });
	const { project } = store();
	const items = PICTURES.map((id) => ({ id, name: `${id}.png`, type: "image", metadata: { width: 800, height: 600, duration: 5 }, blob: null, fileHandle: null }));
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: items as never } } });
	await setProjectLook(look);
	const made = await insertGraphic({ kind, values, atTime: 1, face: null });
	assert.equal(made.ok, true, `${kind}: ${made.error}`);
	return made.clipIds;
}

/** Save the project on this device, leave it and open it again. */
export async function reopen() {
	bindProjectToTemplate(store().project.id, SAVED);
	await saveProjectAsTemplate(GUEST_EDITOR_CONTEXT, "Graphics", { templateId: SAVED });
	store().createNewProject("Another one");
	await loadTemplateIntoStore({ templateId: SAVED, context: GUEST_EDITOR_CONTEXT, hydrateMedia: false });
}

/** The deck these scenes make, as an AI app or the Director composes one, opened from this device; answers its graphics' parts, back to front. */
export async function openDeck(scenes: CompiledScene[], ratio: ComponentRatio = "16:9", edit = compiledToEdit(scenes, ratio)): Promise<string[]> {
	await writeLocalTemplate({ id: SAVED, name: "Deck", edit: edit as never } as never);
	// The keying is for a page.
	globalThis.window ??= globalThis as never;
	try {
		await loadTemplateIntoStore({ templateId: SAVED, context: GUEST_EDITOR_CONTEXT, hydrateMedia: false });
	} finally {
		delete (globalThis as { window?: unknown }).window;
	}
	return Object.keys(store().project.motion?.clips ?? {});
}
