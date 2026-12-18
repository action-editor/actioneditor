import assert from "node:assert/strict";

/**
 * Audio ducking used to be a panel that only bumped `project.modifiedAt`: the
 * sliders moved, "Ducking Applied" appeared, and nothing about the audio
 * changed in preview or in the export. It now bakes a volume envelope onto the
 * ducked clip, which both render paths schedule.
 *
 * These cover the two pure halves — finding the speech and shaping the
 * envelope — plus the scheduler that turns an envelope into Web Audio ramps.
 */

import {
	buildDuckingAutomation,
	detectSpeechRegions,
	scheduleClipVolumeAutomation,
	type DuckingSettings,
} from "../packages/actioneditor-core/src/audio";

const SETTINGS: DuckingSettings = {
	threshold: -30,
	reduction: 0.6,
	attack: 0.1,
	release: 0.3,
	holdTime: 0.2,
};

/**
 * A mono buffer where the listed second-ranges hold a full-scale tone and the
 * rest is silence. 1kHz keeps the tests fast and still gives the 20ms RMS
 * window 20 samples to work with.
 */
function toneAt(ranges: [number, number][], duration: number): Float32Array[] {
	const sampleRate = 1000;
	const data = new Float32Array(Math.round(duration * sampleRate));
	for (const [start, end] of ranges) {
		for (
			let i = Math.round(start * sampleRate);
			i < Math.round(end * sampleRate);
			i++
		) {
			data[i] = Math.sin((i / sampleRate) * 2 * Math.PI * 100);
		}
	}
	return [data];
}

const detect = (channels: Float32Array[], timelineOffset = 0) =>
	detectSpeechRegions(channels, {
		sampleRate: 1000,
		timelineOffset,
		threshold: SETTINGS.threshold,
		holdTime: SETTINGS.holdTime,
	});

// ── Speech detection ─────────────────────────────────────────────────────────

{
	const regions = detect(toneAt([[1, 2]], 4));
	assert.equal(regions.length, 1, "one loud stretch found");
	assert.ok(Math.abs(regions[0].start - 1) < 0.05, "region start");
	assert.ok(Math.abs(regions[0].end - 2) < 0.05, "region end");
}

{
	// Regions are reported in timeline seconds, not clip-relative ones, because
	// the trigger clip may start anywhere.
	const regions = detect(toneAt([[1, 2]], 4), 10);
	assert.ok(Math.abs(regions[0].start - 11) < 0.05, "offset by clip start");
}

{
	// 100ms between two words, hold time 200ms: one region, not two.
	const regions = detect(
		toneAt(
			[
				[1, 1.5],
				[1.6, 2],
			],
			4,
		),
	);
	assert.equal(regions.length, 1, "short gap bridged by hold time");
	assert.ok(Math.abs(regions[0].end - 2) < 0.05, "bridged region runs to the end");
}

{
	const regions = detect(
		toneAt(
			[
				[0.5, 1],
				[2, 2.5],
			],
			4,
		),
	);
	assert.equal(regions.length, 2, "a gap longer than hold time splits regions");
}

assert.deepEqual(detect(toneAt([], 4)), [], "silence yields no regions");

{
	// Quiet-but-present audio must not trigger: a -60dB bed under a -30dB
	// threshold is the common false positive.
	const quiet = toneAt([[1, 2]], 4);
	for (let i = 0; i < quiet[0].length; i++) quiet[0][i] *= 0.001;
	assert.deepEqual(detect(quiet), [], "audio below threshold is not speech");
}

// ── Envelope shaping ─────────────────────────────────────────────────────────

const baseOpts = { clipStartTime: 0, clipDuration: 10, settings: SETTINGS };

{
	const points = buildDuckingAutomation([{ start: 4, end: 6 }], baseOpts);
	assert.deepEqual(
		points,
		[
			{ time: 0, value: 1 },
			{ time: 3.9, value: 1 },
			{ time: 4, value: 0.4 },
			{ time: 6, value: 0.4 },
			{ time: 6.3, value: 1 },
			{ time: 10, value: 1 },
		],
		"attack leads the region, release trails it, ends held to clip end",
	);
}

{
	// Values are multipliers, so a clip whose fader is at 0.5 ducks to 0.2
	// rather than jumping up to the reduction level.
	const points = buildDuckingAutomation([{ start: 4, end: 6 }], {
		...baseOpts,
		settings: { ...SETTINGS, reduction: 1 },
	});
	assert.ok(
		points.some((p) => p.value === 0),
		"full reduction reaches silence",
	);
	assert.equal(points[0].value, 1, "unducked stretches stay at unity");
}

{
	const points = buildDuckingAutomation([{ start: 14, end: 16 }], {
		...baseOpts,
		clipStartTime: 10,
	});
	const duckPoint = points.find((p) => p.value === 0.4);
	assert.ok(duckPoint && Math.abs(duckPoint.time - 4) < 1e-6, "clip-relative times");
}

assert.deepEqual(
	buildDuckingAutomation([{ start: 40, end: 60 }], baseOpts),
	[],
	"a region that misses the clip contributes nothing",
);

{
	const overhang = buildDuckingAutomation([{ start: 8, end: 20 }], baseOpts);
	assert.ok(
		overhang[overhang.length - 1].time <= 10,
		"regions are clamped to the clip",
	);
}

{
	// Regions 0.2s apart: the 0.3s release would otherwise land after the next
	// attack and hand back full volume mid-sentence.
	const points = buildDuckingAutomation(
		[
			{ start: 2, end: 3 },
			{ start: 3.2, end: 4 },
		],
		baseOpts,
	);
	assert.ok(
		points.every((p, i) => i === 0 || p.time >= points[i - 1].time),
		"points stay monotonic in time",
	);
	assert.ok(
		points.filter((p) => p.time > 3 && p.time < 3.2).every((p) => p.value < 1),
		"volume never fully recovers between close regions",
	);
}

assert.deepEqual(
	buildDuckingAutomation([], baseOpts),
	[],
	"no speech means no automation",
);

// ── Scheduling onto an AudioParam ────────────────────────────────────────────

interface Event {
	kind: "set" | "ramp";
	value: number;
	time: number;
}

function fakeParam() {
	const events: Event[] = [];
	return {
		events,
		param: {
			cancelScheduledValues: () => {},
			setValueAtTime: (value: number, time: number) =>
				events.push({ kind: "set", value, time }),
			linearRampToValueAtTime: (value: number, time: number) =>
				events.push({ kind: "ramp", value, time }),
		} as unknown as AudioParam,
	};
}

{
	const { param, events } = fakeParam();
	const scheduled = scheduleClipVolumeAutomation(
		param,
		[
			{ time: 0, value: 1 },
			{ time: 1, value: 0.4 },
			{ time: 2, value: 1 },
		],
		1,
		{ contextStartTime: 100, offsetInClip: 0, duration: 2 },
	);

	assert.equal(scheduled, true, "reports that it scheduled");
	assert.equal(events[0].kind, "set", "opens with an absolute value");
	assert.equal(events[0].time, 100, "anchored at the clip's context start");
	assert.ok(
		events.slice(1).every((e) => e.kind === "ramp"),
		"subsequent points are ramps so the curve is continuous",
	);
	assert.ok(
		events.some((e) => Math.abs(e.value - 0.4) < 1e-6),
		"the ducked level is scheduled",
	);
}

{
	const { param, events } = fakeParam();
	assert.equal(
		scheduleClipVolumeAutomation(param, undefined, 1, {
			contextStartTime: 0,
			offsetInClip: 0,
			duration: 2,
		}),
		false,
		"no automation means the caller keeps its static gain",
	);
	assert.equal(events.length, 0, "and nothing is scheduled");
}

{
	// Base volume multiplies the envelope: a fader at 0.5 with a 0.4 duck
	// should reach 0.2, not 0.4.
	const { param, events } = fakeParam();
	scheduleClipVolumeAutomation(
		param,
		[
			{ time: 0, value: 1 },
			{ time: 1, value: 0.4 },
		],
		0.5,
		{ contextStartTime: 0, offsetInClip: 0, duration: 1 },
	);
	assert.ok(
		events.some((e) => Math.abs(e.value - 0.2) < 1e-6),
		"envelope scales by the clip fader",
	);
	assert.ok(
		Math.abs(events[0].value - 0.5) < 1e-6,
		"unity in the envelope is the fader level",
	);
}

{
	// Starting mid-clip after a seek: the first scheduled value is the
	// interpolated level at that point, not the head of the envelope.
	const { param, events } = fakeParam();
	scheduleClipVolumeAutomation(
		param,
		[
			{ time: 0, value: 1 },
			{ time: 2, value: 0 },
		],
		1,
		{ contextStartTime: 50, offsetInClip: 1, duration: 1 },
	);
	assert.equal(events[0].time, 50, "anchored at the resumed context time");
	assert.ok(
		Math.abs(events[0].value - 0.5) < 1e-6,
		"resumes from the interpolated mid-envelope level",
	);
}

console.log("audio-ducking: all assertions passed");
