/**
 * A graphic a person saved ("Save as my graphic") goes back on the timeline with everything it was made
 * of: from the graphics panel, and when an AI app calls template_component_insert. On a signed-in account
 * it never did (2026-12-26): the panel read it from a list that leaves its clips out, and an AI app's
 * call was taken for a scene kind and refused without a reason. Run on the real project store, with the
 * real server tool behind a stand-in for its address.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { getTool } from "../lib/mcp/registry";
import { inferUserKind, type UserKindClipInput } from "../lib/template/components/user-kinds";
import { toRow } from "../lib/template/components/user-kinds-db";
import { insertGraphic } from "../packages/actioneditor-editor/editor/motion/insert-graphic";
import type { InsertGraphicResult } from "../packages/actioneditor-editor/editor/motion/types";
import { defaultMcpRelayHandlers } from "../packages/actioneditor-editor/services/mcp-relay-handlers";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { fakeTables } from "./helpers/fake-tables";

const real = { fetch: globalThis.fetch, project: useProjectStore.getState().project };
const ME = "me";
let asked: string[] = [];

const saved = (id: string, name: string, clips: UserKindClipInput[]) => ({
	...toRow(inferUserKind({ id, name, clips }), ME),
	id: `row-${id}`,
});
const db = fakeTables({
	template_components: [
		// A title for 2 s, and a second line that comes in after half a second.
		saved("intro", "Intro", [
			{ id: "a", kind: "text", text: "Hello", duration: 2, offsetSec: 10, motion: { enter: "pop" } },
			{ id: "b", kind: "text", text: "and welcome", duration: 1.5, offsetSec: 10.5 },
		]),
		{ ...saved("empty", "Empty", [{ id: "a", kind: "text", duration: 1 }]), kind_def: { ...inferUserKind({ id: "empty", name: "Empty", clips: [{ id: "a", kind: "text" }] }), pieces: [] } },
	],
});

/** /api/mcp/invoke as the signed-in account: the tool itself, on the tables above. */
const invoke = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
	if (String(input) !== "/api/mcp/invoke") return Response.json({}, { status: 404 });
	const { tool, args } = JSON.parse(String(init?.body)) as { tool: string; args: Record<string, unknown> };
	asked.push(tool);
	try {
		return Response.json({ result: await getTool(tool)?.handler?.(args, { userId: ME, supabase: db.client } as never) });
	} catch (err) {
		return Response.json({ error: (err as Error).message }, { status: (err as { status?: number }).status ?? 500 });
	}
};

const texts = () =>
	useProjectStore
		.getState()
		.getAllTextClips()
		.map((clip) => ({ id: clip.id, text: clip.text, start: Number(clip.startTime.toFixed(2)), duration: Number(clip.duration.toFixed(2)) }))
		.sort((a, b) => a.start - b.start);
/** The call an AI app makes, through the editor's own handler. */
const insert = (args: Record<string, unknown>) =>
	defaultMcpRelayHandlers.template_component_insert(args, () => {}) as Promise<InsertGraphicResult>;

before(() => {
	globalThis.fetch = invoke as typeof fetch;
	// The player needs a browser's sound; nothing here plays.
	useEngineStore.setState({ initialized: true });
});
beforeEach(() => {
	asked = [];
	const { project } = real;
	useProjectStore.setState({
		project: { ...project, textClips: [], timeline: { ...project.timeline, duration: 0, tracks: [] } } as never,
	});
	for (const clip of useProjectStore.getState().getAllTextClips()) useProjectStore.getState().deleteTextClip(clip.id);
	useProjectStore.getState().actionHistory.clear();
});
after(() => {
	globalThis.fetch = real.fetch;
	useProjectStore.setState({ project: real.project });
	useEngineStore.setState({ initialized: false });
});

test("an AI app's call puts every clip of the saved graphic on the timeline, in one undo step", async () => {
	const made = await insert({ kind: "user_intro", atTime: 5 });
	assert.deepEqual([made.ok, made.error, made.clipCount], [true, undefined, 2]);
	const [title, line] = texts();
	assert.deepEqual([title.text, title.duration, line.text, line.duration], ["Hello", 2, "and welcome", 1.5]);
	assert.equal(Number((line.start - title.start).toFixed(2)), 0.5, "the second line comes in as far behind as it was saved");
	assert.deepEqual([...made.clipIds].sort(), [title.id, line.id].sort());
	assert.deepEqual(asked, ["template_component_get"], "read whole, by its name");
	await useProjectStore.getState().undo();
	assert.deepEqual(texts(), []);
});

test("the panel places it too, with the words, the length and the entrance it was given", async () => {
	const made = await insertGraphic({ kind: "user_intro", values: { TEXT_1: "Good evening" }, durationSec: 4, motion: { enter: "fade" }, atTime: 0, face: null });
	assert.equal(made.ok, true, made.error);
	const [title, line] = texts();
	assert.deepEqual([title.text, line.text], ["Good evening", "and welcome"]);
	assert.deepEqual([title.duration, line.duration, Number((line.start - title.start).toFixed(2))], [4, 3, 1], "twice as long, each clip at its own share");
	const { getClipMotion } = await import("../packages/actioneditor-editor/editor/motion/apply-motion");
	for (const clip of [title, line]) assert.equal((getClipMotion(clip.id) as { enter?: string } | null)?.enter, "fade");
});

test("what was saved comes back as it was: place, size, font, colours, the part of each file and its volume", async () => {
	const item = (id: string, type: string, width: number, height: number) => ({
		id,
		name: id,
		type,
		originalUrl: `https://files.example/${id}`,
		metadata: { duration: type === "image" ? 0 : 60, width, height, frameRate: 30, codec: "", sampleRate: 0, channels: 0, fileSize: 1 },
	});
	const clip = (id: string, trackId: string, mediaId: string, more: Record<string, unknown>) => ({
		id,
		trackId,
		mediaId,
		startTime: 20,
		duration: 3,
		inPoint: 0,
		outPoint: 3,
		effects: [],
		audioEffects: [],
		volume: 1,
		keyframes: [],
		transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
		...more,
	});
	const track = (id: string, type: string, clips: unknown[]) => ({ id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false });
	const { project } = useProjectStore.getState();
	useProjectStore.setState({
		project: {
			...project,
			settings: { ...project.settings, width: 1000, height: 2000 },
			mediaLibrary: { ...project.mediaLibrary, items: [item("still.png", "image", 800, 400), item("talk.mp4", "video", 1080, 1920), item("ding.wav", "audio", 0, 0)] },
			timeline: {
				...project.timeline,
				tracks: [
					track("words", "text", []),
					// A wide picture at half size, left of the middle and high up; a video in a box of its own, at half volume, from its fifth second.
					track("pictures", "image", [clip("pic", "pictures", "still.png", { transform: { position: { x: -200, y: -600 }, scale: { x: 0.5, y: 0.5 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 } })]),
					track("footage", "video", [
						clip("vid", "footage", "talk.mp4", {
							inPoint: 5,
							outPoint: 8,
							volume: 0.5,
							transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1, fitBox: { x: 0.1, y: 0.5, w: 0.4, h: 0.3 }, fitMode: "cover" },
						}),
					]),
					track("sounds", "audio", [clip("ding", "sounds", "ding.wav", { startTime: 21, duration: 1.5, inPoint: 2, outPoint: 3.5, volume: 0.25 })]),
				],
			},
		} as never,
	});
	const store = useProjectStore.getState();
	const style = { fontFamily: "Anton", fontSize: 96, fontWeight: 400, color: "#ffcc00", strokeColor: "#112233", strokeWidth: 6, textAlign: "left", maxWidth: 600 } as const;
	const title = store.createTextClip("words", 20.5, "Top 3", 2, style);
	assert.ok(title);
	store.updateTextTransform(title.id, { position: { x: 0.15, y: 0.3 } });

	const kept = (await defaultMcpRelayHandlers.template_component_save({ clipIds: [title.id, "pic", "vid", "ding"], name: "Countdown" }, () => {})) as { slug: string };
	const made = await insert({ kind: kept.slug, atTime: 40 });
	assert.deepEqual([made.ok, made.error, made.clipCount], [true, undefined, 4]);

	const state = useProjectStore.getState();
	const back = state.getAllTextClips().find((c) => made.clipIds.includes(c.id));
	assert.ok(back);
	for (const [key, value] of Object.entries(style)) assert.equal(back.style[key as keyof typeof back.style], value, key);
	const near = (value: number) => Number(value.toFixed(3));
	assert.deepEqual([near(back.transform.position.x), near(back.transform.position.y)], [0.15, 0.3]);
	const placed = (mediaId: string) => {
		const found = state.project.timeline.tracks.flatMap((t) => t.clips.map((c) => ({ on: t.type, ...c }))).find((c) => c.mediaId === mediaId && made.clipIds.includes(c.id));
		assert.ok(found, mediaId);
		const box = found.transform.fitBox;
		return { on: found.on, box: box && [box.x, box.y, box.w, box.h].map(near), from: near(found.inPoint), seconds: near(found.duration), volume: found.volume, start: found.startTime };
	};
	const [pic, vid, ding] = [placed("still.png"), placed("talk.mp4"), placed("ding.wav")];
	assert.deepEqual([pic.on, pic.box, pic.seconds], ["image", [0.05, 0.138, 0.5, 0.125], 3], "the picture where it was, whole");
	assert.deepEqual([vid.on, vid.box, vid.from, vid.volume], ["video", [0.1, 0.5, 0.4, 0.3], 5, 0.5]);
	assert.deepEqual([ding.on, ding.from, ding.seconds, ding.volume], ["audio", 2, 1.5, 0.25], "a sound is a sound, not a white box");
	assert.equal(near(ding.start - pic.start), 1);
	assert.equal(state.project.timeline.tracks.some((t) => t.type === "graphics"), false, "nothing drawn that was not there");

	// Another picture in its place, at another resting place, on a canvas twice as large.
	useProjectStore.setState({ project: { ...state.project, settings: { ...state.project.settings, width: 2000, height: 4000 } } });
	const swapped = await insert({ kind: kept.slug, atTime: 60, values: { MEDIA_2: "still.png" }, motion: { rest: "full" } });
	const after = useProjectStore.getState();
	const large = after.getAllTextClips().find((c) => swapped.clipIds.includes(c.id));
	assert.deepEqual([large?.style.fontSize, large?.style.maxWidth], [192, 2000], "twice as large, and as wide as the place it was asked to rest at");
	const second = after.project.timeline.tracks.flatMap((t) => t.clips).filter((c) => swapped.clipIds.includes(c.id) && c.mediaId === "still.png");
	assert.deepEqual(second.map((c) => [near(c.inPoint), c.transform.fitBox?.w]), [[0, 1], [0, 1]]);
});

test("a shape, a drawing or a 3D clip is refused with the reason: nothing could draw it again", async () => {
	const { project } = useProjectStore.getState();
	useProjectStore.setState({
		project: { ...project, timeline: { ...project.timeline, tracks: [{ id: "lane", type: "scene3d", name: "3D", clips: [{ id: "room", trackId: "lane", mediaId: "m", startTime: 0, duration: 2 }], transitions: [], locked: false, hidden: false, muted: false, solo: false }] } } as never,
	});
	await assert.rejects(defaultMcpRelayHandlers.template_component_save({ clipIds: ["room"], name: "Room" }, () => {}) as Promise<unknown>, /video, picture, sound and text clips.*room/);
});

test("a graphic that cannot be placed says why, and leaves the timeline alone", async () => {
	for (const [kind, reason] of [
		["user_gone", /No saved graphic "user_gone"/],
		["user_empty", /"Empty" holds no clip that can be placed\. Save it again/],
		["no_such_scene", /Unknown kind "no_such_scene"/],
	] as const) {
		const made = await insert({ kind });
		assert.deepEqual([made.ok, made.clipCount, made.kind], [false, 0, kind]);
		assert.match(String(made.error), reason);
	}
	globalThis.fetch = (async () => {
		throw new Error("offline");
	}) as typeof fetch;
	assert.match(String((await insert({ kind: "user_intro" })).error), /offline/, "a read that failed is not called a missing graphic");
	globalThis.fetch = invoke as typeof fetch;
	assert.deepEqual(texts(), []);
});
