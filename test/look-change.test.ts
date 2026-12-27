/**
 * Graphics on the timeline follow the project's Look: their colours, font and weight with their motion.
 * They kept the colours of the Look they were placed in (2026-12-26). A colour a person picked stays,
 * one undo takes the whole change back, and what is saved is what is on screen. Run on the real project
 * store and engines, saved and opened as a project on this device.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { loadTemplateIntoStore } from "../lib/ai-director/load-template-into-store";
import { saveProjectAsTemplate } from "../lib/editor/automation";
import { GUEST_EDITOR_CONTEXT, setEditorSessionMode } from "../lib/editor/session";
import { compiledToEdit } from "../lib/template/components/build-edit";
import { GRAPHIC_KIND_DEFS } from "../lib/template/components/graphics-catalog";
import { compileGraphic } from "../lib/template/components/graphics-recipes";
import { LOOKS, type Look, lookStyle } from "../lib/template/components/motion";
import { getClipMotionEntry, getProjectMotionSettings, setProjectLook } from "../packages/actioneditor-editor/editor/motion/apply-motion";
import { insertGraphic } from "../packages/actioneditor-editor/editor/motion/insert-graphic";
import { writeLocalTemplate } from "../packages/actioneditor-editor/services/local-projects";
import { bindProjectToTemplate } from "../packages/actioneditor-editor/services/project-template-binding";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";

const real = { fetch: globalThis.fetch, log: console.log, canvas: globalThis.OffscreenCanvas, parser: globalThis.DOMParser };
const store = () => useProjectStore.getState();
const SAVED = "local_10c4000000000001";

before(() => {
	installMemoryIndexedDb();
	setEditorSessionMode("guest");
	// No sound file and no network: a graphic is placed without its sounds.
	globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
	console.log = () => {};
	// The mask engine makes one as it starts; nothing here draws.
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
async function place(kind: string, look: Look): Promise<string[]> {
	store().createNewProject("Graphics", { width: 1920, height: 1080, frameRate: 30 });
	await setProjectLook(look);
	const made = await insertGraphic({ kind, atTime: 1, face: null });
	assert.equal(made.ok, true, `${kind}: ${made.error}`);
	return made.clipIds;
}

/** What a part is painted with, whatever kind of clip it is. */
function painted(id: string) {
	const shape = store().getShapeClip(id)?.style;
	const text = store().getTextClip(id)?.style;
	return {
		fill: shape && [shape.fill.color, shape.fill.opacity],
		stroke: shape?.stroke.width ? shape.stroke.color : undefined,
		drawing: store().getSVGClip(id)?.svgContent,
		text: text && [text.color, text.fontFamily, String(text.fontWeight)],
	};
}
const look = (ids: string[]) => ids.map(painted);
const shapes = () => useEngineStore.getState().getGraphicsEngine()?.getAllShapeClips() ?? [];

/** Save the project on this device, leave it and open it again. */
async function reopen() {
	bindProjectToTemplate(store().project.id, SAVED);
	await saveProjectAsTemplate(GUEST_EDITOR_CONTEXT, "Graphics", { templateId: SAVED });
	store().createNewProject("Another one");
	await loadTemplateIntoStore({ templateId: SAVED, context: GUEST_EDITOR_CONTEXT, hydrateMedia: false });
}

/** Particles need a picture under them, and take no colour from the Look. */
const KINDS = GRAPHIC_KIND_DEFS.filter((kind) => kind.group !== "particle").map((kind) => kind.slug);

/** How each graphic looks when it is placed in each Look. */
const placedIn = new Map<string, ReturnType<typeof look>>();
before(async () => {
	for (const kind of KINDS) for (const l of LOOKS) placedIn.set(`${kind} in ${l}`, look(await place(kind, l)));
});
const follows = (ids: string[], kind: string, l: Look, when = "") =>
	assert.deepEqual(look(ids), placedIn.get(`${kind} in ${l}`), `${kind} in ${l}${when}`);

test("a graphic takes the colours, font and weight of each Look, as if it had been placed in it", async () => {
	for (const kind of KINDS) {
		const ids = await place(kind, "clean");
		for (const l of [...LOOKS].reverse()) {
			await setProjectLook(l);
			follows(ids, kind, l);
		}
	}
});

test("so does one placed before its colours were kept with it", async () => {
	for (const kind of KINDS) {
		const ids = await place(kind, "corporate");
		const { project } = store();
		const clips = Object.fromEntries(Object.entries(project.motion?.clips ?? {}).map(([id, { paint: _paint, ...entry }]) => [id, entry]));
		useProjectStore.setState({ project: { ...project, motion: { ...project.motion, clips } } });
		for (const l of ["playful", "cinematic"] as const) {
			await setProjectLook(l);
			const want = structuredClone(placedIn.get(`${kind} in ${l}`)) ?? [];
			// An older callout's label has the weight its text has, and goes with it.
			if (kind === "callout_box") for (const { text } of want) if (text) text[2] = String(lookStyle(l).fontWeight);
			assert.deepEqual(look(ids), want, `${kind} in ${l}`);
		}
	}
});

test("a colour or weight a person picked stays, also one that is another Look's", async () => {
	const [plate, bar, name] = await place("lower_third", "clean");
	store().updateShapeStyle(bar, { fill: { color: "#00cc66" } } as never);
	store().updateTextStyle(name, { color: "#ffd60a" });
	for (const l of ["punchy", "corporate"] as const) {
		await setProjectLook(l);
		assert.equal(painted(bar).fill?.[0], "#00cc66", l);
		assert.equal(painted(name).text?.[0], "#ffd60a", l);
		assert.equal(painted(plate).fill?.[0], lookStyle(l).plateColor, `${l}: the plate nobody touched`);
	}
	// Black is the plate of punchy: picked in corporate, it is this person's all the same.
	store().updateShapeStyle(plate, { fill: { color: "#000000" } } as never);
	for (const l of ["punchy", "playful"] as const) {
		await setProjectLook(l);
		assert.equal(painted(plate).fill?.[0], "#000000", l);
	}
});

test("a part whose keyframes were changed by hand keeps them and takes the colours", async () => {
	const { markClipMotionCustom } = await import("../packages/actioneditor-editor/editor/motion/apply-motion");
	const ids = await place("lower_third", "clean");
	markClipMotionCustom(ids[0]);
	const keyframes = store().getShapeClip(ids[0])?.keyframes;
	await setProjectLook("playful");
	follows(ids, "lower_third", "playful");
	assert.deepEqual(store().getShapeClip(ids[0])?.keyframes, keyframes);
	assert.equal(getClipMotionEntry(ids[0])?.spec, "custom");
});

test("one undo takes back the Look, the colours and the frames, and the next Look draws each frame once", async () => {
	for (const kind of KINDS) {
		const ids = await place(kind, "clean");
		const count = shapes().length;
		const entries = structuredClone(store().project.motion?.clips);
		await setProjectLook("punchy");
		assert.equal(shapes().length, count, kind);

		await store().undo();
		follows(ids, kind, "clean", " after the undo");
		assert.equal(getProjectMotionSettings().look, "clean", kind);
		assert.deepEqual(store().project.motion?.clips, entries, kind);
		assert.equal(shapes().length, count, kind);

		await store().redo();
		follows(ids, kind, "punchy", " after the redo");
		assert.equal(getProjectMotionSettings().look, "punchy", kind);
		await store().undo();
		await setProjectLook("corporate");
		follows(ids, kind, "corporate", " after an undo");
		assert.equal(shapes().length, count, `${kind}: its frames`);
	}
});

test("what is saved is what is on screen: after a Look, after its undo, and on the next Look", async () => {
	for (const kind of KINDS) {
		const ids = await place(kind, "clean");
		await reopen();
		follows(ids, kind, "clean", ", opened again");
		await setProjectLook("cinematic");
		await reopen();
		follows(ids, kind, "cinematic", ", saved and opened again");
		await setProjectLook("punchy");
		follows(ids, kind, "punchy", " in a project opened again");
		await store().undo();
		await reopen();
		follows(ids, kind, "cinematic", ", undone, saved and opened again");
		assert.equal(getProjectMotionSettings().look, "cinematic", kind);
		// The steps are saved too: an undo in the project opened again goes on from there.
		const count = shapes().length;
		await store().undo();
		follows(ids, kind, "clean", ", undone in a project opened again");
		assert.equal(getProjectMotionSettings().look, "clean", kind);
		await setProjectLook("playful");
		follows(ids, kind, "playful", " after that");
		assert.equal(shapes().length, count, `${kind}: its frames`);
	}
});

test("a deck composed on the server follows the Look, and opening it leaves nothing to undo", async () => {
	const scene = compileGraphic({ kind: "lower_third", values: { NAME: "Maria Lopez", ROLE: "Barista" } }, "16:9", { look: "clean" });
	const quote = compileGraphic({ kind: "quote_card", values: { QUOTE: "Open every day", ATTRIBUTION: "Maria" } }, "16:9", { look: "clean" });
	await writeLocalTemplate({ id: SAVED, name: "Deck", edit: compiledToEdit([scene, quote], "16:9") as never } as never);
	// The keying is for a page.
	globalThis.window ??= globalThis as never;
	try {
		await loadTemplateIntoStore({ templateId: SAVED, context: GUEST_EDITOR_CONTEXT, hydrateMedia: false });
	} finally {
		delete (globalThis as { window?: unknown }).window;
	}
	const entries = store().project.motion?.clips ?? {};
	assert.ok(Object.values(entries).some((entry) => entry.frameClipId), "the quote has a frame of its own");
	assert.equal(store().canUndo(), false);
	const plates = Object.keys(entries).filter((id) => store().getShapeClip(id)?.style.fill.color === lookStyle("clean").plateColor);
	assert.equal(plates.length, 2);
	await setProjectLook("playful");
	for (const id of plates) assert.equal(painted(id).fill?.[0], lookStyle("playful").plateColor);
});

test("a graphic turned into another kind, and back, is saved as what it is", async () => {
	const [plate] = await place("lower_third", "clean");
	const graphics = () => [...shapes(), ...(useEngineStore.getState().getGraphicsEngine()?.getAllSVGClips() ?? [])].length;
	const count = graphics();
	const drawing = (colour: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="${colour}"/></svg>`;
	const red = drawing("#f00");
	const blue = drawing("#00f");
	const is = async (what: { shape: boolean; svg?: string }, when: string) => {
		await reopen();
		assert.deepEqual({ shape: Boolean(store().getShapeClip(plate)), svg: store().getSVGClip(plate)?.svgContent }, { svg: undefined, ...what }, when);
		assert.equal(graphics(), count, `${when}: nothing beside it`);
	};
	store().convertGraphicClip(plate, "svg", { svgContent: red });
	await is({ shape: false, svg: red }, "a shape made a drawing");
	store().convertGraphicClip(plate, "svg", { svgContent: blue });
	await is({ shape: false, svg: blue }, "given another drawing");
	store().convertGraphicClip(plate, "shape", { shapeType: "circle" });
	await is({ shape: true }, "made a shape again");
	await store().undo();
	await is({ shape: false, svg: blue }, "that undone");
	await store().undo();
	await store().undo();
	await is({ shape: true }, "all undone");
});

test("a drawing that comes from a link keeps the link until its colours change", async () => {
	const [arrow] = await place("arrow_pointer", "clean");
	await reopen();
	const record = () => (store().project as unknown as { _shotstack: { svgClipData: Record<string, { svgSrc: string; originalAsset: { src: string } }> } })._shotstack.svgClipData[arrow];
	const link = "https://files.example/arrow.svg";
	Object.assign(record(), { svgSrc: link, originalAsset: { type: "svg", src: link } });
	store().updateShapeTransform(arrow, { opacity: 0.5 });
	await store().undo();
	assert.deepEqual([record().svgSrc, record().originalAsset.src], [link, link]);
	await setProjectLook("punchy");
	const drawing = store().getSVGClip(arrow)?.svgContent;
	assert.deepEqual([record().svgSrc, record().originalAsset.src], [drawing, drawing]);
});
