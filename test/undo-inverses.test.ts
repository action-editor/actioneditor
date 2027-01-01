/**
 * Four timeline edits — slip, slide, roll and trim-to-playhead — were applied by the
 * executor but had no case in the inverse generator, so Ctrl+Z popped the entry,
 * changed nothing, and left the edit standing while the user lost a stack position.
 * They were also missing from the ClipAction union, which is why no exhaustiveness
 * check ever caught it.
 *
 * These run the real executor against the real generator. Each case asserts the
 * timeline is byte-identical after undo, and that redo re-applies the edit — a
 * negated-delta inverse would pass the simple cases and fail the clamped and
 * neighbour-reshaping ones, which is why the inverse records geometry instead.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ActionExecutor } from "../packages/actioneditor-core/src/actions/action-executor";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import type { Project } from "../packages/actioneditor-core/src/types/project";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

interface Geo {
	id: string;
	startTime: number;
	inPoint: number;
	outPoint: number;
	duration: number;
}

function clip(geo: Geo) {
	return {
		...geo,
		trackId: "track-1",
		mediaId: "media-1",
		type: "video",
		transform: {},
		effects: [],
	};
}

/** Three adjacent clips, so slide and roll have real neighbours to reshape. */
function makeProject(): Project {
	return {
		id: "project-1",
		name: "Test",
		createdAt: 0,
		modifiedAt: 0,
		settings: {
			resolution: { width: 1920, height: 1080 },
			frameRate: 30,
			aspectRatio: "16:9",
			backgroundColor: "#000000",
			audioSampleRate: 48000,
		},
		timeline: {
			duration: 30,
			tracks: [
				{
					id: "track-1",
					name: "V1",
					type: "video",
					clips: [
						clip({
							id: "a",
							startTime: 0,
							inPoint: 0,
							outPoint: 10,
							duration: 10,
						}),
						clip({
							id: "b",
							startTime: 10,
							inPoint: 5,
							outPoint: 15,
							duration: 10,
						}),
						clip({
							id: "c",
							startTime: 20,
							inPoint: 2,
							outPoint: 12,
							duration: 10,
						}),
					],
				},
			],
			subtitles: [],
			markers: [],
		},
		mediaLibrary: {
			items: [{ id: "media-1", name: "a.mp4", type: "video" }],
			folders: [],
		},
	} as unknown as Project;
}

function geometry(project: Project): Geo[] {
	return project.timeline.tracks[0].clips.map((c) => ({
		id: c.id,
		startTime: c.startTime,
		inPoint: c.inPoint,
		outPoint: c.outPoint,
		duration: c.duration,
	}));
}

const action = (type: string, params: Record<string, unknown>): Action =>
	({ type, id: `${type}-1`, timestamp: Date.now(), params }) as Action;

/** Apply, undo, and assert the timeline is exactly as it started; then redo. */
async function assertRoundTrip(edit: Action, label: string) {
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());

	const before = geometry(project);
	const applied = await executor.execute(edit, project);
	assert.ok(applied.success, `${label}: ${applied.error?.message}`);
	const after = geometry(project);
	assert.notDeepEqual(
		after,
		before,
		`${label}: the edit changed nothing to undo`,
	);

	const undone = await executor.undo(project);
	assert.ok(undone.success, `${label} undo: ${undone.error?.message}`);
	assert.deepEqual(
		geometry(project),
		before,
		`${label}: undo left the timeline changed`,
	);

	const redone = await executor.redo(project);
	assert.ok(redone.success, `${label} redo: ${redone.error?.message}`);
	assert.deepEqual(geometry(project), after, `${label}: redo did not reapply`);
}

test("a split takes a time on the timeline, not one inside the clip", async () => {
	// Clip b sits at 10..20 with its source at 5..15. Auto Cut Silence and the beat
	// split passed the time measured from the clip's own start, which is refused
	// (3 is before the clip) or cuts at the wrong second (16 cuts 6 s in).
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());

	const relative = await executor.execute(
		action("clip/split", { clipId: "b", time: 3 }),
		project,
	);
	assert.equal(relative.success, false, "3 s is not inside a clip at 10..20");

	const split = await executor.execute(
		action("clip/split", { clipId: "b", time: 13 }),
		project,
	);
	assert.ok(split.success, split.error?.message);
	const pieces = geometry(project).filter((c) => c.startTime >= 10 && c.startTime < 20);
	assert.equal(pieces.length, 2);
	assert.deepEqual(
		pieces.map((c) => [c.startTime, c.duration, c.inPoint]),
		[
			[10, 3, 5],
			[13, 7, 8],
		],
	);
});

test("replacing track contents (a ripple over a time range) undoes exactly", async () => {
	// The ripple planner hands the executor the finished clip lists; the inverse
	// has to put back clips that were removed and un-cut the ones that were cut.
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	const beforeClips = structuredClone(project.timeline.tracks[0].clips);
	const [a, b, c] = project.timeline.tracks[0].clips;

	const edit = action("clip/setTrackContents", {
		tracks: [
			{
				trackId: "track-1",
				// 8..22 removed: a loses its end, b goes, c loses its start and moves.
				clips: [
					{ ...a, duration: 8, outPoint: 8 },
					{ ...c, startTime: 8, duration: 8, inPoint: 4 },
				],
				transitions: [],
			},
		],
	});
	const applied = await executor.execute(edit, project);
	assert.ok(applied.success, applied.error?.message);
	assert.deepEqual(
		geometry(project).map((g) => [g.id, g.startTime, g.duration]),
		[
			["a", 0, 8],
			["c", 8, 8],
		],
	);
	assert.ok(b, "fixture has a middle clip");
	const after = geometry(project);

	const undone = await executor.undo(project);
	assert.ok(undone.success, undone.error?.message);
	assert.deepEqual(project.timeline.tracks[0].clips, beforeClips);

	const redone = await executor.redo(project);
	assert.ok(redone.success, redone.error?.message);
	assert.deepEqual(geometry(project), after);
});

test("slipping a clip's source window is undoable", async () => {
	await assertRoundTrip(action("clip/slip", { clipId: "b", delta: 2 }), "slip");
});

test("a slip that clamps at zero still undoes exactly", async () => {
	// inPoint 5 with delta -8 clamps to 0, so the reverse delta would overshoot to 8
	// and silently move the window somewhere the user never put it.
	await assertRoundTrip(
		action("clip/slip", { clipId: "b", delta: -8 }),
		"clamped slip",
	);
});

test("sliding a clip between its neighbours is undoable in both directions", async () => {
	await assertRoundTrip(
		action("clip/slide", {
			clipId: "b",
			delta: 2,
			prevClipId: "a",
			nextClipId: "c",
		}),
		"slide right",
	);
	// The sign decides which neighbour is reshaped, so a negated replay would touch
	// the wrong clip. Both directions have to round-trip.
	await assertRoundTrip(
		action("clip/slide", {
			clipId: "b",
			delta: -2,
			prevClipId: "a",
			nextClipId: "c",
		}),
		"slide left",
	);
});

test("rolling an edit point between two clips is undoable", async () => {
	await assertRoundTrip(
		action("clip/roll", { leftClipId: "a", rightClipId: "b", delta: 3 }),
		"roll",
	);
	await assertRoundTrip(
		action("clip/roll", { leftClipId: "a", rightClipId: "b", delta: -3 }),
		"roll back",
	);
});

test("trimming to the playhead is undoable from either edge", async () => {
	await assertRoundTrip(
		action("clip/trimToPlayhead", {
			clipId: "b",
			playheadTime: 14,
			trimStart: true,
		}),
		"trim start",
	);
	await assertRoundTrip(
		action("clip/trimToPlayhead", {
			clipId: "b",
			playheadTime: 14,
			trimStart: false,
		}),
		"trim end",
	);
});

test("undoing a left-edge trim restores the clip's length, not just its points", async () => {
	// clip/trim derived duration twice from the pre-trim clip, so the second write
	// used a stale inPoint: undo put both points back and left the clip the wrong
	// length. Round-tripping the geometry is what catches it.
	await assertRoundTrip(
		action("clip/trim", { inPoint: 8, clipId: "b" }),
		"trim in",
	);
	await assertRoundTrip(
		action("clip/trim", { outPoint: 12, clipId: "b" }),
		"trim out",
	);
});

test("an undone slip leaves nothing to undo a second time", async () => {
	const project = makeProject();
	const history = new ActionHistory();
	const executor = new ActionExecutor(history);

	await executor.execute(
		action("clip/slip", { clipId: "b", delta: 2 }),
		project,
	);
	assert.equal(history.getUndoStackSize(), 1);
	await executor.undo(project);
	assert.equal(
		history.getUndoStackSize(),
		0,
		"the entry is consumed, and now it actually reverted something",
	);
});

test("redoing a track add puts the track back under its original id", async () => {
	// A fresh `track-${Date.now()}` on every replay is what left the shape redo
	// stranded: the clip history names the track it was added to, so the redone
	// track matched nothing, the old empty one stayed on the timeline, and the
	// walk forward reported "Nothing to redo" with a full clip redo stack.
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	const graphicsIds = () =>
		project.timeline.tracks.filter((t) => t.type === "graphics").map((t) => t.id);

	const added = await executor.execute(
		action("track/add", { trackType: "graphics" }),
		project,
	);
	assert.ok(added.success, added.error?.message);
	const [originalId] = graphicsIds();
	assert.ok(originalId, "the track was added");

	assert.ok((await executor.undo(project)).success);
	assert.deepEqual(graphicsIds(), [], "undo removed the track");

	assert.ok((await executor.redo(project)).success);
	assert.deepEqual(
		graphicsIds(),
		[originalId],
		"redo restores the same track rather than minting a second one",
	);

	// And again, because the drift only showed up after a few passes.
	assert.ok((await executor.undo(project)).success);
	assert.ok((await executor.redo(project)).success);
	assert.deepEqual(graphicsIds(), [originalId], "the id survives repeated walks");
});

test("a shape redo does not consume the action stack a second time", () => {
	// The track's own entry is older than the shape's, so a redo walk replays it
	// as its own step first. Redoing the action stack again from inside the clip
	// branch then hit an empty stack and surfaced its "Nothing to redo" — with
	// canRedo still true and the shape still waiting, which is what made redo
	// look broken after every editor_add_shape.
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const redoBody = store.slice(
		store.indexOf("    redo: async () => {"),
		store.indexOf("    canUndo: () => {"),
	);
	assert.match(
		redoBody,
		/const trackIsBack = \(\) =>/,
		"the clip branch checks whether the track is already back",
	);
	assert.match(
		redoBody,
		/pending\?\.type === "track\/add"/,
		"and only redoes the action stack when a matching track add is what's next on it",
	);
});

// ─── the restore path, which needs a browser to run ──────────────────────────

test("engine-held clips are restored whole, not field by field", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const body = store.slice(
		store.indexOf("function restoreClipFromSnapshot"),
		store.indexOf('if (clipType === "timeline")'),
	);
	// Text has its own engine; the graphics kinds share one call, which routes on
	// the snapshot's own type so a restore can cross between their maps.
	for (const call of ["replaceTextClip", "replaceGraphicClip"]) {
		assert.match(body, new RegExp(call), `${call} must drive the restore`);
	}
	assert.ok(
		!/updateTextClip\(/.test(body),
		"a merging update cannot clear a field the edit introduced, so undo left it behind",
	);
});

test("replace keeps identity and drops fields the snapshot does not have", () => {
	const engine = read("packages/actioneditor-core/src/text/title-engine.ts");
	const body = engine.slice(
		engine.indexOf("replaceTextClip("),
		engine.indexOf("updateText("),
	);
	assert.match(
		body,
		/\{ \.\.\.snapshot, id, trackId: existing\.trackId \}/,
		"a stale snapshot must not be able to move a clip to another track",
	);
	assert.ok(
		!/\?\?/.test(body),
		"?? would preserve whatever the edit added, which is the bug being fixed",
	);
});

test("undoing a track add removes that track, not the newest one", async () => {
	const project = makeProject();
	const history = new ActionHistory();
	const executor = new ActionExecutor(history);
	const idsOf = (type: string) => project.timeline.tracks.filter((t) => t.type === type).map((t) => t.id);
	const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

	// Two adds in one group: both have to go, which is what a graphic insert with
	// a text track and a sound track does.
	history.beginGroup("Insert");
	await executor.execute(action("track/add", { trackType: "text" }), project);
	await tick();
	await executor.execute(action("track/add", { trackType: "audio" }), project);
	history.endGroup();
	const [textId] = idsOf("text");
	const audioIds = idsOf("audio");
	const audioId = audioIds[audioIds.length - 1];
	assert.ok((await executor.undo(project)).success);
	assert.deepEqual(idsOf("text"), [], "the group's text track went");
	assert.ok(!idsOf("audio").includes(audioId), "and its audio track");

	// The ids survive a redo, so a second undo still finds them.
	assert.ok((await executor.redo(project)).success);
	assert.deepEqual(idsOf("text"), [textId]);
	assert.ok(idsOf("audio").includes(audioId));
	assert.ok((await executor.undo(project)).success);
	assert.deepEqual(idsOf("text"), []);
});

test("redoing clip adds puts each clip back under its own id, and edits recorded after them come back too", async () => {
	// A redo minted a fresh id, so everything recorded against the clip after
	// the add (its length, its fades) looked for a clip that was no longer
	// there, and the redone clip kept the add's default length. And the add's
	// undo was clip/remove of LAST_ADDED, so undoing a group of adds removed the
	// newest clip once per add.
	const project = makeProject();
	const history = new ActionHistory();
	const executor = new ActionExecutor(history);
	const added = () => project.timeline.tracks[0].clips.filter((c) => !["a", "b", "c"].includes(c.id));
	const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

	history.beginGroup("Add 2 clips");
	for (const startTime of [30, 40]) {
		const before = project.timeline.tracks[0].clips.length;
		const add = action("clip/add", { trackId: "track-1", mediaId: "media-1", startTime, duration: 5 });
		const result = await executor.execute(add, project);
		assert.ok(result.success, result.error?.message);
		const fresh = project.timeline.tracks[0].clips[before] as unknown as Geo;
		// What editor_add_media does next: set the length outright, then record it.
		const projectBefore = structuredClone(project);
		fresh.duration = 3;
		fresh.inPoint = 1;
		fresh.outPoint = 4;
		executor.recordApplied(
			action("clip/restoreGeometry", {
				clips: [{ id: fresh.id, startTime, duration: 3, inPoint: 1, outPoint: 4 }],
			}),
			projectBefore,
		);
		await tick();
	}
	history.endGroup();
	const after = added().map((c) => ({ id: c.id, startTime: c.startTime, duration: c.duration, inPoint: c.inPoint, outPoint: c.outPoint }));
	assert.equal(after.length, 2);
	assert.deepEqual(after.map((c) => c.duration), [3, 3]);

	assert.ok((await executor.undo(project)).success);
	assert.deepEqual(added(), [], "one undo takes both adds back, and nothing else");
	assert.deepEqual(geometry(project).map((g) => g.id), ["a", "b", "c"]);

	assert.ok((await executor.redo(project)).success);
	assert.deepEqual(
		added().map((c) => ({ id: c.id, startTime: c.startTime, duration: c.duration, inPoint: c.inPoint, outPoint: c.outPoint })),
		after,
		"the same clips, under the same ids, at the length set after the add",
	);

	// And again, because a second walk is where a drifting id shows.
	assert.ok((await executor.undo(project)).success);
	assert.deepEqual(added(), []);
	assert.ok((await executor.redo(project)).success);
	assert.deepEqual(added().map((c) => c.id), after.map((c) => c.id));
});

test("one undo takes back every effect, transition and caption a step added, and a redo brings them back under their ids", async () => {
	// Their undo named "the last added", so a step that added four effects lost the newest one and kept three.
	const project = makeProject();
	const history = new ActionHistory();
	const executor = new ActionExecutor(history);
	const [track] = project.timeline.tracks;
	const now = () => ({
		effects: project.timeline.tracks[0].clips.map((c) => c.effects.map((e) => e.id)),
		transitions: (project.timeline.tracks[0].transitions ?? []).map((t) => t.id),
		subtitles: project.timeline.subtitles.map((s) => s.id),
	});
	(track as { transitions: unknown[] }).transitions = [];
	const before = now();

	history.beginGroup("Several at once");
	for (const effectType of ["blur", "saturation"]) assert.ok((await executor.execute(action("effect/add", { clipId: "a", effectType, params: {} }), project)).success);
	// As the store does it: the preview made the effect and its id.
	for (const id of ["fx-1", "fx-2"]) {
		const projectBefore = structuredClone(project);
		const effect = { id, type: "grain", params: {}, enabled: true };
		project.timeline.tracks[0].clips[1].effects.push(effect as never);
		executor.recordApplied(action("effect/add", { clipId: "b", effectType: "grain", effect }), projectBefore, id);
	}
	for (const [clipAId, clipBId] of [["a", "b"], ["b", "c"]]) {
		const made = await executor.execute(action("transition/add", { clipAId, clipBId, transitionType: "crossfade", duration: 1 }), project);
		assert.ok(made.success, made.error?.message);
	}
	for (const startTime of [0, 2]) assert.ok((await executor.execute(action("subtitle/add", { text: "Hello", startTime, endTime: startTime + 1 }), project)).success);
	history.endGroup();
	const after = now();
	assert.deepEqual([after.effects.map((ids) => ids.length), after.transitions.length, after.subtitles.length], [[2, 2, 0], 2, 2]);

	// Twice, because a second walk is where a new id shows.
	for (let walk = 0; walk < 2; walk++) {
		assert.ok((await executor.undo(project)).success);
		assert.deepEqual(now(), before);
		assert.ok((await executor.redo(project)).success);
		assert.deepEqual(now(), after);
	}
});

test("clips added in one tick get distinct ids", async () => {
	// `clip/add`'s inverse is `clip/remove` with LAST_ADDED, so it resolves the
	// clip to delete by id. Ids built from `Date.now()` alone collided whenever
	// something added several clips in a loop, and undo then removed whichever
	// one the lookup happened to find first.
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());

	for (let i = 0; i < 3; i++) {
		const added = await executor.execute(
			action("clip/add", {
				trackId: "track-1",
				mediaId: "media-1",
				startTime: 30 + i * 5,
				duration: 5,
			}),
			project,
		);
		assert.ok(added.success, added.error?.message);
	}

	const ids = project.timeline.tracks[0].clips.map((c) => c.id);
	assert.equal(
		new Set(ids).size,
		ids.length,
		`two clips share an id: ${ids.join(", ")}`,
	);
});

test("every clip action the executor applies is declared in the union", () => {
	const executor = read(
		"packages/actioneditor-core/src/actions/action-executor.ts",
	);
	const types = read("packages/actioneditor-core/src/types/actions.ts");
	const applied = [...executor.matchAll(/case "(clip\/[a-zA-Z]+)":/g)].map(
		(m) => m[1],
	);
	assert.ok(
		applied.length >= 14,
		`expected the full clip switch, saw ${applied.length}`,
	);
	const declared = types.slice(
		types.indexOf("export type ClipAction"),
		types.indexOf("// Effect actions"),
	);
	for (const type of new Set(applied)) {
		assert.match(
			declared,
			new RegExp(`"${type.replace("/", "\\/")}"`),
			`${type} is applied but undeclared — that is how four inverses went missing`,
		);
	}
});
