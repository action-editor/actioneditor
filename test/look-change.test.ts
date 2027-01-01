/**
 * Graphics on the timeline follow the project's Look: their colours, font and weight with their motion.
 * They kept the colours of the Look they were placed in (2026-12-26). A colour a person picked stays,
 * one undo takes the whole change back, and what is saved is what is on screen. Run on the real project
 * store and engines, saved and opened as a project on this device.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { GRAPHIC_KIND_DEFS } from "../lib/template/components/graphics-catalog";
import { compileGraphic } from "../lib/template/components/graphics-recipes";
import { LOOKS, type Look, lookStyle } from "../lib/template/components/motion";
import { applyMotionToClip, getClipMotionEntry, getProjectMotionSettings, inPlaceOptions, PATH_KF_PREFIX, setProjectLook } from "../packages/actioneditor-editor/editor/motion/apply-motion";
import { findEditorClip, readKeyframes } from "../packages/actioneditor-editor/editor/motion/editor-clips";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { openDeck, PICTURES, place, reopen, store } from "./helpers/graphics-store";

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

/** The frame these kinds gave each of their own words and plates until 2026-12-27. */
const BOXES = { callout_box: "rounded", quote_card: "rounded", url_bar: "pill", split_vs: "circle", cycle: "circle", flow: "rounded" } as const;
/** Not the grey plate an empty picture slot shows. */
const isWordsOrShape = (id: string) => Boolean(store().getTextClip(id) ?? (store().getShapeClip(id)?.style.fill.color !== "#2a2a2a" && store().getShapeClip(id)));
const frames = () => Object.values(store().project.motion?.clips ?? {}).filter((entry) => entry.frameClipId).length;
const outlined = (ids: string[]) => ids.flatMap((id) => store().getShapeClip(id)?.style.stroke ?? []).filter((stroke) => stroke.width);

test("no graphic puts a box over its own words, and one placed when they did loses it with the next Look", async () => {
	for (const [kind, frame] of Object.entries(BOXES)) {
		const ids = await place(kind, "clean");
		const words = ids.filter(isWordsOrShape);
		const placed = shapes().length;
		assert.ok(words.length > 0 && words.every((id) => !getClipMotionEntry(id)?.frameClipId), `${kind}: no box`);
		assert.ok(words.every((id) => getClipMotionEntry(id)?.paint), `${kind}: known as one made since`);
		assert.ok(outlined(ids).every((stroke) => stroke.even), `${kind}: its outline`);

		// As it was placed then.
		for (const id of words) {
			const entry = getClipMotionEntry(id);
			assert.ok(entry && entry.spec !== "custom");
			await applyMotionToClip(id, { ...entry.spec, frame }, inPlaceOptions(id));
			if (store().getShapeClip(id)?.style.stroke.width) store().updateShapeStyle(id, { stroke: { even: undefined } } as never);
		}
		const { project } = store();
		const clips = Object.fromEntries(Object.entries(project.motion?.clips ?? {}).map(([id, { paint: _paint, ...entry }]) => [id, entry]));
		useProjectStore.setState({ project: { ...project, motion: { ...project.motion, clips } } });
		const boxed = shapes().length;
		assert.equal(boxed, placed + words.length, `${kind}: a box on each`);

		await setProjectLook("punchy");
		assert.equal(shapes().length, placed, `${kind}: the boxes are gone`);
		assert.ok(outlined(ids).every((stroke) => stroke.even), `${kind}: its outline is even`);
		await store().undo();
		assert.equal(shapes().length, boxed, `${kind}: one undo takes that back too`);
		assert.ok(outlined(ids).every((stroke) => !stroke.even), `${kind}: and the outline`);
	}
});

test("a frame a person picked for words stays, through a Look and a save", async () => {
	const [plate, , text] = await place("callout_box", "clean");
	await applyMotionToClip(text, { ...(getClipMotionEntry(text)?.spec as object), frame: "rounded" }, inPlaceOptions(text, ["frame"]));
	assert.equal(frames(), 1);
	await setProjectLook("punchy");
	await reopen();
	await setProjectLook("cinematic");
	assert.equal(frames(), 1);
	assert.ok(getClipMotionEntry(text)?.frameClipId);
	assert.equal(store().getShapeClip(plate)?.style.stroke.even, true, "and the plate's outline is even, saved and opened again");
});

/** What a shape covers at rest, in pixels of the canvas, and how round its corners are. */
function covers(id: string | undefined) {
	const clip = store().getShapeClip(id ?? "");
	assert.ok(clip);
	const { scale, position } = clip.transform;
	return { w: scale.x * 162, h: scale.y * 162, x: position.x * 1920, corners: clip.style.cornerRadius };
}

test("the plate for a picture still to come has the shape of its frame, in each Look and in another frame", async () => {
	const inItsFrame = (plate: string, what: string) => {
		const [inner, ring] = [covers(plate), covers(getClipMotionEntry(plate)?.frameClipId)];
		for (const side of ["w", "h"] as const) {
			const over = ring[side] - inner[side];
			assert.ok(over > -0.5 && over < 60, `${what}: a plate of ${inner[side]} in a frame of ${ring[side]} (${side})`);
		}
		assert.ok(Math.abs(ring.x - inner.x) < 0.5 && inner.corners === ring.corners && ring.corners, `${what}: its corners, ${inner.corners} in ${ring.corners}`);
		// Coming in and going, too: each side of it in its own measure.
		const keys = readKeyframes(findEditorClip(plate) as never);
		const [wide, high] = ["scale.x", "scale.y"].map((property) => keys.filter((k) => k.property === property).map((k) => k.value));
		for (const [i, x] of wide.entries()) assert.ok(Math.abs(x * inner.h - high[i] * inner.w) < 0.5, `${what}: ${x} wide and ${high[i]} high`);
		return inner;
	};
	for (const kind of ["floating_clip", "circle_bubble", "phone_frame", "laptop_frame", "tracked_clip", "zoom_still"]) {
		const plate = (await place(kind, "clean")).find((id) => getClipMotionEntry(id)?.frameClipId) as string;
		inItsFrame(plate, kind);
		await setProjectLook("punchy");
		inItsFrame(plate, `${kind} in another Look`);
		const frame = kind === "circle_bubble" ? "phone" : "circle";
		await applyMotionToClip(plate, { ...(getClipMotionEntry(plate)?.spec as object), frame }, inPlaceOptions(plate, ["frame"]));
		const { w, h } = inItsFrame(plate, `${kind} with a ${frame} for a frame`);
		assert.ok(Math.abs(w / h - (frame === "circle" ? 1 : 9 / 19.5)) < 0.01, `${kind}: ${w} by ${h} in a ${frame}`);
	}
	// As large as somebody made it.
	const plate = (await place("floating_clip", "clean"))[0];
	store().updateShapeTransform(plate, { scale: { x: 4, y: 2 } });
	await setProjectLook("punchy");
	const { w, h } = inItsFrame(plate, "a plate sized by hand");
	assert.deepEqual([w, h].map(Math.round), [648, 324]);
});

test("a still is zoomed inside its frame, until somebody crops it", async () => {
	const FULL = { x: 0, y: 0, width: 1, height: 1 };
	const [picture] = await place("zoom_still", "clean", { MEDIA: "pic-a", FOCUS: "tl" });
	const crops = () =>
		Object.fromEntries(
			readKeyframes(findEditorClip(picture) as never)
				.filter((k) => k.property.startsWith("crop."))
				.map((k) => [`${k.property} at ${k.time ? "the end" : "the start"}`, Math.round(k.value * 1000) / 1000]),
		);
	const still = (when: string) => {
		assert.deepEqual(findEditorClip(picture)?.transform.crop, FULL, when);
		const { "crop.x at the end": x, "crop.y at the end": y, ...rest } = crops();
		assert.deepEqual(rest, { "crop.x at the start": 0, "crop.y at the start": 0, "crop.width at the start": 1, "crop.width at the end": 0.8, "crop.height at the start": 1, "crop.height at the end": 0.8 }, when);
		assert.ok(x < 0.1 && y < 0.1, `${when}: towards the top left, ${x} ${y}`);
		// The box stays where its frame is.
		const ring = getClipMotionEntry(picture)?.frameClipId as string;
		for (const axis of ["x", "y"] as const) {
			const [middle] = held(ring, axis)[0].slice(1);
			for (const [, at] of [...held(picture, axis), ...held(ring, axis)]) assert.ok(Math.abs(at - middle) < 0.001, `${when}: ${axis} ${at}, not ${middle}`);
		}
	};
	still("as it is placed");
	await setProjectLook("punchy");
	still("in another Look");
	await reopen();
	still("saved and opened again");
	store().updateClipTransform(picture, { opacity: 0.9, crop: { ...FULL } });
	still("changed, but not in its crop");

	const cut = { x: 0.1, y: 0.2, width: 0.5, height: 0.5 };
	store().updateClipTransform(picture, { crop: cut });
	assert.deepEqual([findEditorClip(picture)?.transform.crop, crops()], [cut, {}]);
	await store().undo();
	still("after an undo");
});

test("another way in, asked of one part by an AI app, brings no box", async () => {
	const ids = await place("callout_box", "playful");
	for (const id of ids) await applyMotionToClip(id, { enter: "pop" }, inPlaceOptions(id, ["enter"]));
	assert.equal(frames(), 0);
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

const undoesTheLook = async () => {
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
};

test("one undo takes back the Look, the colours and the frames, and the next Look draws each frame once", undoesTheLook);

// The Look stayed when its step was taken for older than the insert before it.
test("and so it does when every step falls into the same millisecond", (t) => {
	const now = Date.now();
	t.mock.method(Date, "now", () => now);
	return undoesTheLook();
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
	const callout = compileGraphic({ kind: "callout_box", values: { TEXT: "Open every day", LABEL: "Tip" } }, "16:9", { look: "clean" });
	const picture = compileGraphic({ kind: "floating_clip", values: { MEDIA: "https://files.example/shop.jpg" } }, "16:9", { look: "clean" });
	// The callout as a deck made before 2026-12-27 has it: a box on its plate and on each of its words.
	for (const clip of callout.clips) if (clip.motion) clip.motion.frame = "rounded";
	await openDeck([scene, callout, picture]);
	const entries = store().project.motion?.clips ?? {};
	const framed = Object.entries(entries).filter(([, entry]) => entry.frameClipId);
	assert.deepEqual(framed.map(([id]) => isWordsOrShape(id)), [false], "the picture has its frame, the callout no box");
	assert.deepEqual(outlined(Object.keys(entries)).map((stroke) => [stroke.width, stroke.even]), [[4, true]], "the callout's outline");
	assert.equal(store().canUndo(), false);
	const plates = Object.keys(entries).filter((id) => store().getShapeClip(id)?.style.fill.color === lookStyle("clean").plateColor);
	assert.equal(plates.length, 2);
	await setProjectLook("playful");
	for (const id of plates) assert.equal(painted(id).fill?.[0], lookStyle("playful").plateColor);

	// A frame somebody picks for it now is theirs.
	const text = Object.keys(entries).find((id) => store().getTextClip(id)?.text === "Open every day") as string;
	await applyMotionToClip(text, { ...(getClipMotionEntry(text)?.spec as object), frame: "rounded" }, inPlaceOptions(text, ["frame"]));
	await setProjectLook("punchy");
	assert.ok(getClipMotionEntry(text)?.frameClipId);
});

/** Where the keyframes of a clip hold its middle: [seconds from its start, place on the canvas (0..1)]. */
function held(id: string, axis: "x" | "y") {
	const clip = findEditorClip(id);
	assert.ok(clip);
	const { fitBox } = clip.transform;
	const [size, side] = axis === "x" ? ([1920, "w"] as const) : ([1080, "h"] as const);
	return readKeyframes(clip)
		.filter((k) => k.property === `position.${axis}`)
		.map((k) => [k.time, fitBox && clip.kind === "media" ? fitBox[axis] + fitBox[side] / 2 + k.value / size : k.value]);
}
const near = (got: number[], want: number[], what: string) =>
	got.forEach((n, i) => assert.ok(Math.abs(n - want[i]) < 0.001, `${what}: ${got} is not ${want}`));

/** The side a part flies in from: the left or the top, or the far one. */
const FLIES_FROM = new Map([
	["fly-left", { axis: "x", far: false }],
	["fly-right", { axis: "x", far: true }],
	["fly-top", { axis: "y", far: false }],
]);

/** Every part with a path goes along it from its first point on, and the ring round it too. */
function alongTheirPaths(ids: string[], scene: ReturnType<typeof compileGraphic>, rings: number, when: string) {
	const movers = ids.filter((id) => readKeyframes(findEditorClip(id) as never).some((k) => k.id.startsWith(PATH_KF_PREFIX)));
	const pieces = scene.clips.filter((clip) => clip.pathPoints);
	assert.equal(movers.length, pieces.length, `${when}: the parts that move`);
	const withRing = movers.map((id) => [id, getClipMotionEntry(id)?.frameClipId].filter((part): part is string => Boolean(part)));
	assert.equal(withRing.filter((parts) => parts.length > 1).length, rings, `${when}: their rings`);
	for (const [i, { slotKey, pathPoints = [], motion }] of pieces.entries()) {
		for (const part of withRing[i]) {
			for (const axis of ["x", "y"] as const) {
				const keys = held(part, axis);
				const path = keys.slice(-pathPoints.length);
				const what = `${when}: ${slotKey}${part === movers[i] ? "" : "'s ring"}, ${axis}`;
				for (const [n, point] of pathPoints.entries()) near(path[n], [point.t, point[axis]], what);
				// Before it, a part that flies in still does: from outside the frame.
				const from = FLIES_FROM.get(motion?.enter ?? "");
				if (from?.axis !== axis) continue;
				assert.ok(from.far ? keys[0][1] > 1 : keys[0][1] < 0, `${what} comes in from outside, not from ${keys[0][1]}`);
			}
		}
	}
}

const MOVING: Array<[what: string, kind: string, values: Record<string, string[]>, rings: number]> = [
	["a cycle of words", "cycle", { ITEMS: ["Plan", "Film", "Edit"] }, 0],
	["a cycle of pictures", "cycle", { ITEMS: ["Plan", "Film", "Edit"], MEDIA: PICTURES }, 1],
	["a converge of pictures", "converge", { MEDIA: PICTURES }, 3],
	["a converge with empty slots", "converge", { MEDIA: ["", ""] }, 2],
];

test("the moving part of a cycle or a converge goes along its path, its ring with it", async () => {
	for (const [what, kind, values, rings] of MOVING) {
		const scene = compileGraphic({ kind, values }, "16:9", { captionBand: false });
		const ids = await place(kind, "clean", values);
		assert.equal(ids.some((id) => findEditorClip(id)?.kind === "media"), values.MEDIA?.[0] === PICTURES[0], `${what}: real pictures`);
		alongTheirPaths(ids, scene, rings, what);
		await setProjectLook("playful");
		alongTheirPaths(ids, scene, rings, `${what} in another Look`);
		await store().undo();
		alongTheirPaths(ids, scene, rings, `${what}, undone`);
		await reopen();
		alongTheirPaths(ids, scene, rings, `${what}, opened again`);
	}
});

test("so it does in a deck composed on the server", async () => {
	const urls = PICTURES.map((name) => `https://files.example/${name}.jpg`);
	for (const [what, kind, values, rings] of MOVING.slice(0, 3)) {
		const scene = compileGraphic({ kind, values: values.MEDIA ? { ...values, MEDIA: urls } : values }, "16:9");
		const ids = await openDeck([scene]);
		alongTheirPaths(ids, scene, rings, `${what} in a deck`);
		await setProjectLook("cinematic");
		alongTheirPaths(ids, scene, rings, `${what} in a deck, in another Look`);
	}
});

test("a progress bar fills from the left end of its track to the right one, over a faint track", async () => {
	const ends = (middle: number, scale: number) => [-1, 1].map((side) => middle + (side * scale * 1080 * 0.15) / 1920 / 2);
	const fills = (ids: string[], when: string) => {
		const [track, fill] = ids.flatMap((id) => store().getShapeClip(id) ?? []);
		assert.deepEqual(painted(track.id).fill, ["#ffffff", 0.25], `${when}: the track`);
		const [left, right] = ends(track.transform.position.x, track.transform.scale.x);
		const values = (property: string) => (fill.keyframes ?? []).filter((k) => k.property === property).map((k) => k.value as number);
		const scales = values("scale.x");
		const drawn = values("position.x").map((x, i) => ends(x, scales[i]));
		assert.equal(drawn.length, 3, when);
		near(drawn[0], [left, left], `${when}: empty`);
		near(drawn[1], [left, left], `${when}: empty until the graphic is up`);
		near(drawn[2], [left, right], `${when}: full`);
		return [left, right];
	};
	const scene = compileGraphic({ kind: "progress_bar", values: {} }, "16:9");
	const { x, w } = scene.clips[0].zone;
	const ids = await place("progress_bar", "clean");
	near(fills(ids, "placed"), [x, x + w], "the track in its place");
	await setProjectLook("punchy");
	fills(ids, "in another Look");
	await reopen();
	fills(ids, "opened again");
	fills(await openDeck([scene]), "in a deck composed on the server");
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
