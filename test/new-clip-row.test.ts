/**
 * The row a new clip goes on when a tool is given a `trackId` it cannot use, on the real tools, project
 * store and engines. A model in the browser wrote "text_track_1" for a row it was not shown, and "Add a text
 * that says …" ended in "Failed to create text clip"; shown the timeline, it can name the footage row, where
 * a title is neither drawn nor exported (2026-12-30).
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { resolveTrackForScene } from "../packages/actioneditor-editor/services/ai-scene-actions";
import * as tools from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { placeMediaClip } from "../packages/actioneditor-editor/services/mcp-editor-ops/media";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { store } from "./helpers/graphics-store";

const rows = () => store().project.timeline.tracks;
const row = (id: string) => rows().find((t) => t.id === id);

beforeEach(() => store().createNewProject("Rows", { width: 1080, height: 1920, frameRate: 30 }));

type Added = { ok: boolean; trackId: string; trackNote?: string };
const SVG = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
const LOTTIE = { v: "5", fr: 30, ip: 0, op: 90, w: 10, h: 10, layers: [] };
const scene = async () => ((await tools.editorAddScene3d({})) as { sceneId: string }).sceneId;

/** The tools that put something new on a row and need no file, with the kind of row it is drawn from. */
const ADDS: Array<{ name: string; type: string; add: (trackId?: string) => Promise<unknown> }> = [
	{ name: "a title", type: "text", add: (trackId) => tools.editorAddText({ text: "Welcome", trackId }) },
	{ name: "a drawing", type: "graphics", add: (trackId) => tools.editorAddSvg({ svg: SVG, trackId }) },
	{ name: "a shape", type: "graphics", add: (trackId) => tools.editorAddShape({ shape: "rectangle", trackId }) },
	{ name: "a Lottie", type: "graphics", add: (trackId) => tools.editorAddLottie({ json: LOTTIE, trackId }) },
	{ name: "captions", type: "captions", add: (trackId) => tools.editorAddCaptions({ text: "Come and see us", trackId }) },
	{ name: "a 3D scene", type: "scene3d", add: (trackId) => tools.editorAddScene3d({ trackId }) },
	{ name: "a 3D object", type: "object3d", add: async (trackId) => tools.editorAddObject3d({ primitive: "box", sceneId: await scene(), trackId }) },
];

for (const { name, type, add } of ADDS) {
	test(`${name}: a row that is not there, or of another kind, is not used, and the answer says where it went`, async () => {
		const plain = (await add()) as Added;
		assert.equal(row(plain.trackId)?.type, type);
		assert.equal(plain.trackNote, undefined, "no row was named");
		const again = (await add(plain.trackId)) as Added;
		assert.equal(again.trackId, plain.trackId, "a row of its own kind is used as named");
		assert.equal(again.trackNote, undefined);

		await store().addTrack("video");
		const footage = rows().find((t) => t.type === "video");
		assert.ok(footage);
		for (const [named, why] of [["text_track_1", "no row in the open project has that id"], [footage.id, `${footage.name} holds .+ only`]]) {
			const moved = (await add(named)) as Added;
			const used = row(moved.trackId);
			assert.equal(used?.type, type, named);
			assert.match(moved.trackNote ?? "", new RegExp(`^trackId ${named} was not used: ${why}\\. The clip is on the ${type} row "${used?.name}" \\(${used?.id}\\)\\.$`));
		}
	});
}

test("a call that fails leaves no row behind, and newTrack always makes one", async () => {
	const had = rows().length;
	await assert.rejects(tools.editorAddText({ text: "Welcome", animation: "no-such-animation", trackId: "text_track_1" }), /animation must be one of/);
	await assert.rejects(tools.editorAddCaptions({ trackId: "captions_1" }), /Provide words/);
	assert.equal(rows().length, had);
	const first = (await tools.editorAddCaptions({ text: "One" })) as Added;
	const second = (await tools.editorAddCaptions({ text: "Two", start: 5, newTrack: true, trackId: first.trackId })) as Added;
	assert.notEqual(second.trackId, first.trackId);
});

test("a scene or picture made by AI passes over a row that is not there or never holds files", async () => {
	await store().addTrack("text");
	const title = rows().find((t) => t.type === "text")?.id ?? "";
	for (const named of ["video_track_1", title]) {
		const used = await resolveTrackForScene(named, "video", { start: 0, duration: 5 });
		assert.equal(row(used)?.type, "video", named);
	}
	const own = await resolveTrackForScene(undefined, "video");
	assert.equal(await resolveTrackForScene(own, "video", { start: 0, duration: 5 }), own);
});

test("a file for a row that is not there never lands on footage", async () => {
	const film = { id: "film", name: "film.mp4", type: "video", metadata: { width: 1080, height: 1920, duration: 60 }, blob: null, fileHandle: null };
	useProjectStore.setState({ project: { ...store().project, mediaLibrary: { ...store().project.mediaLibrary, items: [film] as never } } });
	const add = (start: number, duration: number, trackId?: string) => placeMediaClip(useProjectStore, { trackId }, { kind: "video", mediaId: "film", start, duration, trimStart: 0 }) as Promise<Added>;
	const first = await add(0, 6);
	const over = await add(2, 3, "video_track_1");
	assert.notEqual(over.trackId, first.trackId);
	assert.match(over.trackNote ?? "", /^trackId video_track_1 was not used: no row in the open project has that id\. The video is on a new video row /);
	const behind = await add(6, 3, "video_track_1");
	assert.ok([first.trackId, over.trackId].includes(behind.trackId), "a row that is free there is used");
});
