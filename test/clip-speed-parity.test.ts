/**
 * Speed, and the fact that picture and sound now read the same value.
 *
 * Speed was stored in two places that didn't agree. `SpeedEngine` held the base
 * rate, ramp keyframes and freeze frames, and the video renderers read it. The
 * clip held a scalar `speed`/`reversed`, and the audio renderers read that. Two
 * consequences, both reported as "the audio is out of sync":
 *
 *  - The Speed Ramping panel wrote only the engine, so a clip retimed there played
 *    its picture at the new rate and its sound at the old one.
 *  - Nothing ever scheduled a varying rate on the audio, so a ramp accelerated the
 *    picture while the sound ran straight through, and a freeze frame held the
 *    image while the sound carried on underneath it.
 *
 * The rate schedule is asserted against a fake AudioParam and a stub speed
 * mapping: what matters is that the scheduled rate is the slope of the mapping the
 * video reads, which is checkable without Web Audio.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	hasVariableSpeed,
	scheduleClipPlaybackRate,
	type SpeedMapping,
} from "../packages/actioneditor-core/src/audio/playback-rate-schedule";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();

/** An AudioParam that records what was scheduled on it. */
function makeParam() {
	const events: Array<{ value: number; time: number }> = [];
	let immediate = 1;
	return {
		param: {
			get value() {
				return immediate;
			},
			set value(v: number) {
				immediate = v;
			},
			setValueAtTime(value: number, time: number) {
				events.push({ value, time });
			},
		} as unknown as AudioParam,
		events,
		get immediate() {
			return immediate;
		},
	};
}

/** A mapping that plays at a constant `rate`. */
function constantMapping(rate: number): SpeedMapping {
	return { getSourceTimeAtPlaybackTime: (_id, t) => t * rate };
}

/** A mapping that plays at 1x for `holdAt` seconds, then holds one frame forever. */
function freezeMapping(holdAt: number): SpeedMapping {
	return {
		getSourceTimeAtPlaybackTime: (_id, t) => (t < holdAt ? t : holdAt),
	};
}

// ── constant speed takes the cheap path ─────────────────────────────────────

{
	const { param, events, immediate } = makeParam();
	const written = scheduleClipPlaybackRate(param, constantMapping(1), "c", {
		contextStartTime: 0,
		offsetInClip: 0,
		duration: 5,
		baseRate: 1,
	});
	assert.equal(written, 1, "a constant clip should take one assignment");
	assert.equal(events.length, 0, "and should schedule no timed events");
	void immediate;
}

{
	// 2x throughout: still constant, so still one assignment — not 100 events.
	const { param, events } = makeParam();
	scheduleClipPlaybackRate(param, constantMapping(2), "c", {
		contextStartTime: 0,
		offsetInClip: 0,
		duration: 5,
		baseRate: 2,
	});
	assert.equal(events.length, 0);
}

{
	// A reversed clip's rate is negative, which plays the buffer backwards.
	const { param } = makeParam();
	scheduleClipPlaybackRate(param, constantMapping(1), "c", {
		contextStartTime: 0,
		offsetInClip: 0,
		duration: 5,
		baseRate: -1,
	});
	assert.equal((param as unknown as { value: number }).value, -1);
}

// ── a ramp is detected and sampled ──────────────────────────────────────────

{
	// Source time accelerating as t² means the rate rises linearly from 0.
	const ramp: SpeedMapping = {
		getSourceTimeAtPlaybackTime: (_id, t) => t * t,
	};

	assert.equal(
		hasVariableSpeed(ramp, "c", 4, 1),
		true,
		"a ramp must be recognised as variable, or it gets one flat rate",
	);

	const { param, events } = makeParam();
	scheduleClipPlaybackRate(param, ramp, "c", {
		contextStartTime: 10,
		offsetInClip: 0,
		duration: 2,
		baseRate: 1,
	});

	assert.ok(events.length > 10, "a ramp should be sampled, not assigned once");
	assert.equal(events[0].time, 10, "events start at the clip's context time");
	assert.ok(
		events[events.length - 1].time < 12,
		"and stay inside the clip's duration",
	);
	// d(t²)/dt = 2t, so the rate must be increasing.
	assert.ok(
		events[events.length - 1].value > events[0].value,
		"an accelerating ramp should schedule an increasing rate",
	);
}

// ── a freeze frame stops the audio ──────────────────────────────────────────

{
	const { param, events } = makeParam();
	scheduleClipPlaybackRate(param, freezeMapping(1), "c", {
		contextStartTime: 0,
		offsetInClip: 0,
		duration: 3,
		baseRate: 1,
	});

	const before = events.filter((e) => e.time < 0.9);
	const after = events.filter((e) => e.time > 1.2);
	assert.ok(
		before.every((e) => Math.abs(e.value - 1) < 0.05),
		"audio should run at 1x up to the freeze",
	);
	assert.ok(
		after.length > 0 && after.every((e) => e.value === 0),
		"and stop while the picture is held, rather than running on underneath it",
	);
}

// ── the offset is honoured after a seek ─────────────────────────────────────

{
	// Starting 1s into a clip that freezes at 1s: every sample should be held.
	const { param, events } = makeParam();
	scheduleClipPlaybackRate(param, freezeMapping(1), "c", {
		contextStartTime: 0,
		offsetInClip: 1.5,
		duration: 1,
		baseRate: 1,
	});
	assert.ok(events.length > 0);
	assert.ok(
		events.every((e) => e.value === 0),
		"resuming inside a freeze should stay frozen, not restart at 1x",
	);
}

// ── zero-length and absurd rates ────────────────────────────────────────────

{
	const { param, events } = makeParam();
	const written = scheduleClipPlaybackRate(param, constantMapping(1), "c", {
		contextStartTime: 0,
		offsetInClip: 0,
		duration: 0,
		baseRate: 1,
	});
	assert.equal(written, 1);
	assert.equal(events.length, 0, "a zero-length clip schedules nothing");
}

{
	const { param } = makeParam();
	scheduleClipPlaybackRate(param, constantMapping(1000), "c", {
		contextStartTime: 0,
		offsetInClip: 0,
		duration: 1,
		baseRate: 1000,
	});
	assert.ok(
		(param as unknown as { value: number }).value <= 20,
		"an absurd rate is clamped rather than passed to the node",
	);
}

// ── wiring: both render paths, and both writers ─────────────────────────────

const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

{
	const engine = read("packages/actioneditor-core/src/audio/audio-engine.ts");
	assert.ok(
		engine.includes("scheduleClipPlaybackRate("),
		"the export path must schedule the rate curve",
	);
	assert.ok(
		!/source\.playbackRate\.value\s*=/.test(engine),
		"and must not also assign a flat rate, which would override the curve",
	);
	assert.ok(
		engine.includes("readClipSpeed(clip)"),
		"the export must read speed through the shared reader, not clip.speed alone",
	);
	assert.ok(
		engine.includes("hasVariableSpeed("),
		"the segmented decode path can't vary rate, so it must opt out for ramps",
	);
}

{
	const graph = read("packages/actioneditor-core/src/audio/realtime-audio-graph.ts");
	assert.ok(
		graph.includes("scheduleClipPlaybackRate("),
		"the preview must schedule the same rate curve as the export",
	);
	assert.ok(
		!/source\.playbackRate\.value\s*=\s*schedule\.speed/.test(graph),
		"the old flat assignment must be gone",
	);
}

{
	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	const speedReads = preview.match(/readClipSpeed\(/g) ?? [];
	assert.ok(
		speedReads.length >= 3,
		`all three audio schedulers must read speed through readClipSpeed (found ${speedReads.length})`,
	);
	assert.ok(
		!/speed:\s*\w+\.speed\s*\?\?\s*1/.test(preview),
		"no scheduler should read clip.speed directly any more",
	);
	assert.ok(
		/volumeAutomation: clipData\?\.automation\?\.volume/.test(preview),
		"the native-playback scheduler must carry volume automation too",
	);
}

{
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		store.includes("setClipSpeed: ("),
		"there must be one store action that writes both speed stores",
	);
	// The retime has to change the clip's timeline length, or a 2x clip keeps its
	// original slot and freezes on its last frame for the second half.
	assert.ok(
		/span > 0 \? span \/ speed : c\.duration/.test(store),
		"the retime must resize the clip from its source span",
	);
	assert.ok(
		store.includes('clipType === "speed"'),
		"undo must be able to restore engine-only speed data",
	);
	// The old bug: the timeline restore put back only `transform`, so every other
	// property edit was captured for undo and then not undone.
	assert.ok(
		/restored = \{ \.\.\.newClips\[clipIndex\], \.\.\.besideTheRow\(clipId, snap as Partial<Clip>, current\), id: clipId \}/.test(
			store,
		),
		"the timeline restore must put back the whole clip, not just its transform",
	);
}

for (const panel of [
	"packages/actioneditor-editor/editor/inspector/SpeedSection.tsx",
	"packages/actioneditor-editor/editor/inspector/SpeedRampSection.tsx",
]) {
	const src = read(panel);
	assert.ok(
		src.includes("s.setClipSpeed"),
		`${panel} must retime through the store action`,
	);
	// Both panels used to rewrite `timeline.tracks` themselves, which is what
	// bypassed history. Nudging `modifiedAt` is still fine and is how every
	// engine-backed panel marks the project dirty for autosave.
	assert.ok(
		!/setState\(\{?\s*\n?\s*project: \{\s*\n?\s*\.\.\.project,\s*\n?\s*timeline/.test(
			src,
		),
		`${panel} must not rewrite the timeline directly — that bypassed undo`,
	);
	assert.ok(
		!/speedEngine\.setClipSpeed|speedEngine\.setReverse/.test(src),
		`${panel} must not write the engine's speed behind the store's back`,
	);
}

{
	const engine = read("packages/actioneditor-core/src/video/speed-engine.ts");
	assert.ok(
		engine.includes("setEditListener("),
		"the SpeedEngine needs an edit hook for the undo stack",
	);
	assert.ok(
		engine.includes("replaceSpeedData("),
		"and a restore point for it",
	);
	assert.ok(
		/pitchCorrection: entry\.pitchCorrection \?\? true/.test(engine),
		"loading must default pitch correction to true, matching everywhere else",
	);
}

console.log("clip-speed-parity: ok");
