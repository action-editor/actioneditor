/**
 * Keyboard movement between timeline clips
 * (packages/actioneditor-editor/editor/timeline/clip-nav.ts), the keys a
 * keyboard-focused clip keeps from the shortcut service, and what undo, redo
 * and an assistant's edits say aloud (timeline/undo-label.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { captionMovedTo } from "../packages/actioneditor-editor/editor/timeline/caption-move";
import {
	clipAtTime,
	focusedClipOwnsKey,
	isClipNavKey,
	type NavTrack,
	navTarget,
	nudged,
	ownsKey,
	trackToMoveTo,
	trimmedEdge,
	parseTimeField,
	timeFieldText,
	replacementClipId,
	spokenTime,
} from "../packages/actioneditor-editor/editor/timeline/clip-nav";
import {
	historyStepName,
	nextHistoryStep,
	stepsSince,
	summaryText,
} from "../packages/actioneditor-editor/editor/timeline/undo-label";
import type { HistoryTimelineEntry } from "../packages/actioneditor-editor/stores/history-order";
import {
	cuesToSrt,
	isCaptionFileName,
	parseCaptionFile,
} from "../packages/actioneditor-editor/editor/timeline/caption-file";

const clip = (id: string, startTime: number, duration: number) => ({ id, startTime, duration });

// V1: a 0–4, b 5–9, c 10–12.  V2: none.  V3: d 1–3, e 6–8.  A1: f 0–12.
const tracks: NavTrack[] = [
	{ id: "v1", clips: [clip("b", 5, 4), clip("a", 0, 4), clip("c", 10, 2)] },
	{ id: "v2", clips: [] },
	{ id: "v3", clips: [clip("d", 1, 2), clip("e", 6, 2)] },
	{ id: "a1", clips: [clip("f", 0, 12)] },
];

test("Left and Right walk a track in time order, whatever order the clips are stored in", () => {
	assert.equal(navTarget(tracks, "a", "ArrowRight"), "b");
	assert.equal(navTarget(tracks, "b", "ArrowRight"), "c");
	assert.equal(navTarget(tracks, "b", "ArrowLeft"), "a");
});

test("the ends of a track stop the focus where it is", () => {
	assert.equal(navTarget(tracks, "a", "ArrowLeft"), null);
	assert.equal(navTarget(tracks, "c", "ArrowRight"), null);
	assert.equal(navTarget(tracks, "a", "ArrowUp"), null);
	assert.equal(navTarget(tracks, "f", "ArrowDown"), null);
});

test("Home and End go to the track's first and last clip", () => {
	assert.equal(navTarget(tracks, "b", "Home"), "a");
	assert.equal(navTarget(tracks, "b", "End"), "c");
	assert.equal(navTarget(tracks, "a", "Home"), null);
});

test("Up and Down skip an empty track and land on the clip nearest in time", () => {
	assert.equal(navTarget(tracks, "a", "ArrowDown"), "d");
	assert.equal(navTarget(tracks, "b", "ArrowDown"), "e");
	// c starts at 10: e (ends at 8) is 2 away, d (ends at 3) is 7 away.
	assert.equal(navTarget(tracks, "c", "ArrowDown"), "e");
	assert.equal(navTarget(tracks, "e", "ArrowUp"), "b");
	assert.equal(navTarget(tracks, "e", "ArrowDown"), "f");
});

test("a clip that is not on the timeline goes nowhere", () => {
	assert.equal(navTarget(tracks, "gone", "ArrowRight"), null);
});

test("when the focused clip goes away, the nearest on its track takes over, then the nearest anywhere", () => {
	assert.equal(replacementClipId(tracks, "v1", 5.5), "b");
	assert.equal(replacementClipId(tracks, "v1", 9.6), "c");
	// The track is empty now: the nearest clip on any track.
	assert.equal(replacementClipId(tracks, "v2", 7), "b");
	assert.equal(replacementClipId(tracks, null, 2), "a");
	assert.equal(replacementClipId([{ id: "v1", clips: [] }], "v1", 0), null);
});

test("after a reload gives every track a new id, the clip on the same row takes over", () => {
	const woken: NavTrack[] = [
		{ id: "v1-new", clips: [clip("a2", 0, 4), clip("b2", 5, 4)] },
		{ id: "v3-new", clips: [clip("d2", 1, 2), clip("e2", 6, 2)] },
	];
	// e was on the second row that has clips, at 6.
	assert.equal(replacementClipId(woken, "v3", 6, 1), "e2");
	// Without the row, the nearest anywhere: b2 (5–9) holds 6, and comes first.
	assert.equal(replacementClipId(woken, "v3", 6), "b2");
	// A track that is still there but empty does not hand over to whatever row slid into its place.
	assert.equal(replacementClipId(tracks, "v2", 7, 3), "b");
});

test("before any clip is focused, Tab lands on the clip under the playhead, topmost track first", () => {
	assert.equal(clipAtTime(tracks, 7), "b");
	// 4.5 is in the gap between a and b on v1; f on a1 is under it.
	assert.equal(clipAtTime(tracks, 4.5), "f");
	// Past the end of everything: the nearest clip.
	assert.equal(clipAtTime(tracks, 30), "c");
	assert.equal(clipAtTime([], 3), null);
	// A clip's end is not inside it: at 4 exactly, a (0–4) is over and f still plays.
	assert.equal(clipAtTime(tracks, 4), "f");
});

test("times are read as minutes and seconds, with tenths only off the second", () => {
	assert.equal(spokenTime(0), "0:00");
	assert.equal(spokenTime(12), "0:12");
	assert.equal(spokenTime(62), "1:02");
	assert.equal(spokenTime(3.5), "0:03.5");
	assert.equal(spokenTime(3723), "1:02:03");
	assert.equal(spokenTime(59.96), "1:00");
});

test("only the six movement keys are clip navigation", () => {
	assert.equal(isClipNavKey("ArrowLeft"), true);
	assert.equal(isClipNavKey("End"), true);
	assert.equal(isClipNavKey("Enter"), false);
	assert.equal(isClipNavKey("a"), false);
});

test("the shortcut service leaves a clip its keys only without a modifier, and only on a clip", () => {
	// No DOM in Node: a target that is not an Element never owns a key.
	const key = (k: string, extra: object = {}) => ({
		key: k,
		target: null,
		altKey: false,
		ctrlKey: false,
		metaKey: false,
		shiftKey: false,
		...extra,
	});
	assert.equal(focusedClipOwnsKey(key("ArrowLeft")), false);
	assert.equal(focusedClipOwnsKey(key("Delete")), false);
});

const key = (k: string, mods: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) => ({
	key: k,
	altKey: false,
	ctrlKey: false,
	metaKey: false,
	shiftKey: false,
	...mods,
});

test("a clip keeps its movement, move and select keys, and leaves Shift+arrows to the playhead", () => {
	for (const k of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Enter"]) {
		assert.equal(ownsKey("clip", key(k)), true, k);
	}
	assert.equal(ownsKey("clip", key("ArrowRight", { shiftKey: true })), false);
	assert.equal(ownsKey("clip", key("Enter", { shiftKey: true })), true);
	// Focus without selecting.
	assert.equal(ownsKey("clip", key("ArrowRight", { ctrlKey: true })), true);
	assert.equal(ownsKey("clip", key("ArrowDown", { metaKey: true })), true);
	// Moving the clip.
	assert.equal(ownsKey("clip", key("ArrowLeft", { altKey: true })), true);
	assert.equal(ownsKey("clip", key("ArrowLeft", { altKey: true, shiftKey: true })), true);
	assert.equal(ownsKey("clip", key("ArrowUp", { altKey: true })), true);
	assert.equal(ownsKey("clip", key("ArrowUp", { altKey: true, shiftKey: true })), false);
	assert.equal(ownsKey("clip", key("Home", { altKey: true })), false);
	assert.equal(ownsKey("clip", key("ArrowLeft", { altKey: true, metaKey: true })), false);
	// Everything else stays a shortcut: Delete, split, undo, Space.
	for (const k of ["Delete", "Backspace", "s", " ", "Escape", "z"]) assert.equal(ownsKey("clip", key(k)), false, k);
});

test("a trim handle keeps Left and Right, with or without Shift, and Escape", () => {
	assert.equal(ownsKey("handle", key("ArrowLeft")), true);
	assert.equal(ownsKey("handle", key("ArrowRight", { shiftKey: true })), true);
	assert.equal(ownsKey("handle", key("Escape")), true);
	assert.equal(ownsKey("handle", key("ArrowUp")), false);
	assert.equal(ownsKey("handle", key("ArrowLeft", { altKey: true })), false);
	assert.equal(ownsKey("handle", key("Enter")), false);
	assert.equal(ownsKey("handle", key("Delete")), false);
});

test("a nudge is a frame, or a second with Shift, and stops at zero", () => {
	assert.ok(Math.abs(nudged(5, "ArrowRight", false) - (5 + 1 / 30)) < 1e-6);
	assert.equal(nudged(5, "ArrowLeft", true), 4);
	assert.equal(nudged(0.5, "ArrowLeft", true), 0);
	assert.equal(nudged(0, "ArrowLeft", false), 0);
	// Thirty frames forward is one second, without drift.
	let t = 2;
	for (let i = 0; i < 30; i++) t = nudged(t, "ArrowRight", false);
	assert.ok(Math.abs(t - 3) < 1e-4, String(t));
});

test("a trimmed edge stays a tenth of a second inside the clip", () => {
	// Clip 5–9.
	assert.equal(trimmedEdge("left", 5, 4, "ArrowRight", true), 6);
	assert.equal(trimmedEdge("left", 5, 4, "ArrowLeft", true), 4);
	assert.equal(trimmedEdge("right", 5, 4, "ArrowLeft", true), 8);
	assert.equal(trimmedEdge("right", 5, 4, "ArrowRight", true), 10);
	// Clip 5–5.5: neither edge passes the other.
	assert.equal(trimmedEdge("left", 5, 0.5, "ArrowRight", true), 5.4);
	assert.equal(trimmedEdge("right", 5, 0.5, "ArrowLeft", true), 5.1);
	assert.equal(trimmedEdge("left", 0.2, 3, "ArrowLeft", true), 0);
});

test("Alt+Up and Alt+Down go to the nearest track of the same type that is not locked", () => {
	const list = [
		{ id: "v1", type: "video" },
		{ id: "t1", type: "text" },
		{ id: "v2", type: "video", locked: true },
		{ id: "v3", type: "video" },
		{ id: "a1", type: "audio" },
	];
	assert.equal(trackToMoveTo(list, "v1", 1)?.id, "v3");
	assert.equal(trackToMoveTo(list, "v3", -1)?.id, "v1");
	assert.equal(trackToMoveTo(list, "v1", -1), null);
	assert.equal(trackToMoveTo(list, "a1", -1), null);
	assert.equal(trackToMoveTo(list, "gone", 1), null);
});

test("the playhead's slider keeps Left, Right, Home and End", () => {
	assert.equal(ownsKey("playhead", key("ArrowLeft")), true);
	assert.equal(ownsKey("playhead", key("ArrowRight", { shiftKey: true })), true);
	assert.equal(ownsKey("playhead", key("Home")), true);
	assert.equal(ownsKey("playhead", key("End")), true);
	for (const k of ["ArrowUp", "Enter", "Delete", " ", "Escape"]) assert.equal(ownsKey("playhead", key(k)), false, k);
	assert.equal(ownsKey("playhead", key("ArrowLeft", { altKey: true })), false);
	assert.equal(ownsKey("playhead", key("ArrowLeft", { metaKey: true })), false);
});

test("a marker keeps its movement keys, Enter, F2 and Delete, and leaves Up, Down and Space", () => {
	for (const k of ["ArrowLeft", "ArrowRight", "Home", "End", "Enter", "F2", "Delete", "Backspace"]) {
		assert.equal(ownsKey("marker", key(k)), true, k);
	}
	for (const k of ["ArrowUp", "ArrowDown", " ", "Escape", "s"]) assert.equal(ownsKey("marker", key(k)), false, k);
	assert.equal(ownsKey("marker", key("ArrowLeft", { shiftKey: true })), false);
	assert.equal(ownsKey("marker", key("Delete", { metaKey: true })), false);
});

test("a keyframe keeps the arrows, Alt+Left and Alt+Right, Enter and Delete", () => {
	for (const k of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Enter", "Delete", "Backspace"]) {
		assert.equal(ownsKey("keyframe", key(k)), true, k);
	}
	assert.equal(ownsKey("keyframe", key("ArrowLeft", { altKey: true })), true);
	assert.equal(ownsKey("keyframe", key("ArrowRight", { altKey: true, shiftKey: true })), true);
	assert.equal(ownsKey("keyframe", key("ArrowUp", { altKey: true })), false);
	assert.equal(ownsKey("keyframe", key("ArrowLeft", { shiftKey: true })), false);
	for (const k of [" ", "Escape", "s", "z"]) assert.equal(ownsKey("keyframe", key(k)), false, k);
});

test("a time field shows hundredths only when the time has them", () => {
	assert.equal(timeFieldText(0), "0:00");
	assert.equal(timeFieldText(5), "0:05");
	assert.equal(timeFieldText(62.5), "1:02.5");
	assert.equal(timeFieldText(5 + 1 / 30), "0:05.03");
	assert.equal(timeFieldText(3723), "1:02:03");
	assert.equal(timeFieldText(-1), "0:00");
});

test("a typed time is read as seconds, minutes:seconds or hours:minutes:seconds", () => {
	assert.equal(parseTimeField("65"), 65);
	assert.equal(parseTimeField(" 1:05 "), 65);
	assert.equal(parseTimeField("1:05.5"), 65.5);
	assert.equal(parseTimeField("1:05,5"), 65.5);
	assert.equal(parseTimeField("0:13.5"), 13.5);
	assert.equal(parseTimeField("1:02:03"), 3723);
	assert.equal(parseTimeField(".5"), 0.5);
	assert.equal(parseTimeField("90"), 90, "seconds alone may pass a minute");
	for (const bad of ["", "soon", "-1", "1:75", "1:2:3:4", "1:", ":5", "1:0x", "1e3", "1:60"]) {
		assert.equal(parseTimeField(bad), null, bad);
	}
	// What the field shows reads back as the same time.
	for (const t of [0, 5, 62.5, 3723, 13.5]) assert.equal(parseTimeField(timeFieldText(t)), t);
});

test("a focused caption takes Delete; a clip leaves it to the shortcut", () => {
	const key = (k: string, mods: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) => ({
		key: k,
		altKey: false,
		ctrlKey: false,
		metaKey: false,
		shiftKey: false,
		...mods,
	});
	assert.equal(ownsKey("caption", key("Delete")), true);
	assert.equal(ownsKey("caption", key("Backspace")), true);
	assert.equal(ownsKey("caption", key("Delete", { shiftKey: true })), false);
	assert.equal(ownsKey("clip", key("Delete")), false);
	// Otherwise a caption has a clip's keys.
	for (const k of ["ArrowLeft", "ArrowDown", "Home", "Enter"]) assert.equal(ownsKey("caption", key(k)), ownsKey("clip", key(k)), k);
	assert.equal(ownsKey("caption", key("ArrowRight", { altKey: true })), true);
	assert.equal(ownsKey("caption", key(" ")), false);
});

test("a caption moved to a time takes its end and word timings with it, and never starts before zero", () => {
	const caption = { id: "c", startTime: 4, endTime: 6, words: [{ text: "a", startTime: 4, endTime: 4.5 }, { text: "b", startTime: 4.5, endTime: 6 }] };
	assert.deepEqual(captionMovedTo(caption, 10), {
		startTime: 10,
		endTime: 12,
		words: [{ text: "a", startTime: 10, endTime: 10.5 }, { text: "b", startTime: 10.5, endTime: 12 }],
	});
	assert.deepEqual(captionMovedTo({ startTime: 1, endTime: 3 }, -5), { startTime: 0, endTime: 2 });
});

const step = (index: number, over: Partial<HistoryTimelineEntry> = {}): HistoryTimelineEntry => ({
	index,
	timestamp: 1000 + index,
	description: "Move clip",
	source: "action",
	kind: "clip/move",
	applied: true,
	isCurrent: false,
	...over,
});

test("undo names the newest applied step, redo the oldest undone one", () => {
	const entries = [
		step(0, { kind: "clip/add", description: "Add clip" }),
		step(1, { isCurrent: true }),
		step(2, { applied: false, kind: "clip/trim", description: "Trim clip" }),
		step(3, { applied: false, kind: "clip/split", description: "Split clip" }),
	];
	assert.equal(nextHistoryStep(entries, "undo")?.index, 1);
	assert.equal(nextHistoryStep(entries, "redo")?.index, 2);
	assert.equal(nextHistoryStep([], "undo"), null);
	assert.equal(nextHistoryStep([step(0, { isCurrent: true })], "redo"), null);
});

test("a step is named by its action, its group's label, or the History panel's text", () => {
	assert.equal(historyStepName(step(0)), "Move clip");
	assert.equal(historyStepName(step(0, { kind: "clip/setTrackContents", description: "Ripple delete range" })), "Ripple delete");
	assert.equal(historyStepName(step(0, { groupId: "g", groupLabel: "Cut silence" })), "Cut silence");
	assert.equal(historyStepName(step(0, { kind: "effect/add", description: "Add blur effect" })), "Add blur effect");
	assert.equal(historyStepName(step(0, { source: "clip", kind: "text", description: "Create text clip" })), "Create text clip");
});

test("an assistant's edits are one summary, a group counted once", () => {
	const entries = [
		step(0, { timestamp: 500 }),
		step(1, { timestamp: 1000, kind: "clip/add", groupId: "g1", groupLabel: "Add 3 clips" }),
		step(2, { timestamp: 1001, kind: "clip/add", groupId: "g1", groupLabel: "Add 3 clips" }),
		step(3, { timestamp: 1002 }),
		step(4, { timestamp: 1003, applied: false }),
	];
	assert.deepEqual(stepsSince(entries, 1000).map((e) => e.index), [1, 3]);
	assert.equal(summaryText([], "en"), null);
	assert.equal(summaryText(["Move clip"], "en"), "An assistant made 1 change to the timeline: Move clip");
	assert.equal(
		summaryText(["Add clip", "Move clip", "Move clip", "Trim clip", "Split clip", "Add caption"], "en"),
		"An assistant made 6 changes to the timeline: Add clip, Move clip, Trim clip, and 2 more",
	);
});

test("a step is named after what was made, not after the new row it needed", () => {
	const title = { groupId: "g1", kind: "text", source: "clip", description: "Create text clip" } as const;
	const row = { groupId: "g1", kind: "track/add", description: "Add text track" } as const;
	assert.deepEqual(stepsSince([step(0, row), step(1, { ...title, isCurrent: true })], 0).map(historyStepName), ["Create text clip"]);
	assert.equal(nextHistoryStep([step(0, row), step(1, { ...title, isCurrent: true })], "undo")?.index, 1);
	assert.equal(nextHistoryStep([step(0, { ...row, applied: false }), step(1, { ...title, applied: false })], "redo")?.index, 1);
	// A new row and nothing else.
	assert.deepEqual(stepsSince([step(0, { ...row, isCurrent: true })], 0).map(historyStepName), ["Add track"]);
});

test("a caption file, SRT or WebVTT, is read into cues and written as SRT later by the drop's time", () => {
	assert.ok(isCaptionFileName("talk.SRT"));
	assert.ok(isCaptionFileName("talk.vtt"));
	assert.ok(!isCaptionFileName("talk.txt"));

	const srt = "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello there\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nTwo\r\nlines\r\n";
	assert.deepEqual(parseCaptionFile(srt), [
		{ start: 1, end: 2.5, text: "Hello there" },
		{ start: 3, end: 4, text: "Two\nlines" },
	]);

	const vtt = [
		"\uFEFFWEBVTT",
		"",
		"NOTE made by hand",
		"",
		"intro",
		"00:01.000 --> 00:02.000 align:start",
		"<v Sam>Hi <i>you</i></v>",
		"",
		"01:00:00.5 --> 01:00:01.000",
		"Late",
		"",
		"00:05.000 --> 00:04.000",
		"Backwards, skipped",
	].join("\n");
	assert.deepEqual(parseCaptionFile(vtt), [
		{ start: 1, end: 2, text: "Hi you" },
		{ start: 3600.5, end: 3601, text: "Late" },
	]);

	assert.equal(
		cuesToSrt(parseCaptionFile(srt), 10),
		"1\n00:00:11,000 --> 00:00:12,500\nHello there\n\n2\n00:00:13,000 --> 00:00:14,000\nTwo\nlines",
	);
	assert.deepEqual(parseCaptionFile("not captions"), []);
});
