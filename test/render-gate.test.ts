/**
 * The render gate (lib/render/gate.ts) and the footage-slot fix behind it.
 *
 * The 2026-11-08 QA run: generate_videos_from_clips reported ok with a 40.6 s
 * Lovable clip idea, and queued a 13.07 s file that was black from end to end
 * with a silent audio track. The composed template keyed its footage slide
 * S1_CLIP_SRC and gave it no `src` at all, so ensureFootageSlot skipped it,
 * CLIP_SRC landed nowhere, and the 8 s footage slide plus 5 s CTA rendered as
 * 13 s of black. QC then failed it only for "text cutoff".
 *
 * Also holds the box's mirror (workers/ai-image-video/src/qc-job.mjs) in lockstep.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readClipMergeKey } from "../lib/clip/merge";
import {
	editEndSec,
	ensureFootageSlot,
	fitComposedFootage,
	footageSlotLength,
	pickFootageUrl,
	runMergeGenerate,
} from "../lib/bulk-generate/run-merge";
import { phasePercent, runProgressPercent } from "../lib/bulk-generate/run-progress";
import {
	type FrameLuma,
	lumaStats,
	mergeLevels,
	qcExpectationsFromArgs,
	qcExpectationsFromSocialMeta,
	type RenderExpectations,
	type RenderProbe,
	renderGateMessage,
	renderGateSampleTimes,
	renderGateVerdict,
	sampleLevels,
} from "../lib/render/gate";
import * as box from "../workers/ai-image-video/src/qc-job.mjs";

const frames = (means: number[], max?: number[]): FrameLuma[] =>
	means.map((mean, i) => ({ time: i, mean, max: max?.[i] ?? mean * 3 }));

/** The QA file: 13.07 s, every frame black (a CTA's white text on the last ones), audio RMS 0. */
const QA_PROBE: RenderProbe = {
	durationSec: 13.072834,
	frames: frames([0, 0.4, 0.6, 0.2, 0.1, 6, 7, 6.5], [1, 2, 2, 1, 1, 230, 240, 235]),
	audio: { hasTrack: true, peak: 0, rms: 0 },
};
const QA_EXPECT: RenderExpectations = {
	timelineSec: 13.03,
	clipSpanSec: 285.04 - 244.4,
	expectsFootage: true,
	expectsAudio: true,
};

test("the QA render fails as black, silent and short, and its duration is the file's", () => {
	const v = renderGateVerdict(QA_PROBE, QA_EXPECT);
	assert.equal(v.pass, false);
	assert.deepEqual(
		v.issues.map((i) => i.code),
		["black", "silent", "too_short"],
	);
	assert.equal(v.durationSec, 13.072834);
	assert.equal(v.blackFraction, 1);
	const msg = renderGateMessage(v);
	assert.match(msg, /render came out black for the whole video/);
	assert.match(msg, /render has no sound/);
	assert.match(msg, /render is 13\.1 s, expected 40\.6 s/);
});

test("a good clip render passes", () => {
	const v = renderGateVerdict(
		{ durationSec: 45.6, frames: frames([80, 95, 110, 70, 88, 90, 101, 40]), audio: { hasTrack: true, peak: 0.7, rms: 0.12 } },
		{ ...QA_EXPECT, timelineSec: 45.6 },
	);
	assert.equal(v.pass, true, renderGateMessage(v));
	assert.equal(v.issues.length, 0);
});

test("a measurement the probe could not take never fails a check", () => {
	assert.equal(renderGateVerdict({ durationSec: null, frames: [], audio: null }, QA_EXPECT).pass, true);
	// A track that would not decode is not silence.
	assert.equal(
		renderGateVerdict({ durationSec: 41, frames: [], audio: { hasTrack: true, peak: null, rms: null } }, { ...QA_EXPECT, timelineSec: 41 }).pass,
		true,
	);
});

test("no audio track fails only when sound was due", () => {
	const probe: RenderProbe = { durationSec: 10, frames: frames([90, 90]), audio: { hasTrack: false, peak: null, rms: null } };
	assert.deepEqual(renderGateVerdict(probe, { expectsAudio: true }).issues.map((i) => i.code), ["no_audio"]);
	assert.equal(renderGateVerdict(probe, { expectsAudio: false }).pass, true);
	// A quiet but real track (−50 dBFS) is not silent.
	assert.equal(
		renderGateVerdict({ ...probe, audio: { hasTrack: true, peak: 0.003, rms: 0.001 } }, { expectsAudio: true }).pass,
		true,
	);
});

test("a text deck on black is not a black render; without footage only a blank frame counts", () => {
	// White titles on a black field: dark on average, bright strokes.
	const deck = frames([6, 8, 5, 7, 6, 9, 8, 7], [240, 250, 235, 245, 240, 250, 245, 240]);
	assert.equal(renderGateVerdict({ durationSec: 20, frames: deck, audio: null }, {}).pass, true);
	// The same frames when footage was due are black: nothing of the clip shows.
	assert.equal(renderGateVerdict({ durationSec: 20, frames: deck, audio: null }, { expectsFootage: true }).pass, false);
	// Blank frames fail either way.
	const blank = frames([0, 0, 0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 1, 1, 1]);
	assert.equal(renderGateVerdict({ durationSec: 20, frames: blank, audio: null }, {}).issues[0]?.code, "black");
});

test("mostly black fails, a dark stretch does not", () => {
	const most = renderGateVerdict({ durationSec: 30, frames: frames([0, 0, 0, 0, 0, 0, 90, 90]), audio: null }, { expectsFootage: true });
	assert.equal(most.pass, false);
	assert.match(most.issues[0].message, /black for most of the video \(6 of 8/);
	const some = renderGateVerdict({ durationSec: 30, frames: frames([0, 0, 0, 90, 90, 90, 90, 90]), audio: null }, { expectsFootage: true });
	assert.equal(some.pass, true);
	assert.equal(some.blackFraction, 3 / 8);
});

test("length: within tolerance passes, a template's deliberate cut is held to its slot", () => {
	const ok = { frames: frames([90]), audio: null };
	// 40.1 s against a 40.6 s span: inside a second.
	assert.equal(renderGateVerdict({ ...ok, durationSec: 40.1 }, { clipSpanSec: 40.6 }).pass, true);
	// The template cuts the footage to an 8 s slot: a 13 s file is what it should be.
	assert.equal(renderGateVerdict({ ...ok, durationSec: 13.07 }, { clipSpanSec: 40.6, footageSec: 8 }).pass, true);
	// Shorter than its own slot is still short.
	const short = renderGateVerdict({ ...ok, durationSec: 5 }, { clipSpanSec: 40.6, footageSec: 8 });
	assert.match(short.issues[0].message, /render is 5\.0 s, expected 8\.0 s$/);
	// The exporter said 26 s, the file is 13 s.
	const cut = renderGateVerdict({ ...ok, durationSec: 13.07 }, { timelineSec: 26.12 });
	assert.deepEqual(cut.issues.map((i) => i.code), ["length_mismatch"]);
	assert.match(cut.issues[0].message, /render is 13\.1 s, the timeline is 26\.1 s/);
	// 5 % of a long render is the slack, not one second.
	assert.equal(renderGateVerdict({ ...ok, durationSec: 117 }, { timelineSec: 120 }).pass, true);
});

test("luma and level helpers", () => {
	assert.deepEqual(lumaStats([0, 0, 0, 255, 255, 255, 255, 255]), { mean: 127.5, max: 255 });
	assert.deepEqual(lumaStats([]), { mean: 0, max: 0 });
	const a = sampleLevels([0.5, -0.5]);
	assert.equal(a.peak, 0.5);
	assert.equal(a.rms, 0.5);
	const m = mergeLevels(a, sampleLevels([0, 0]));
	assert.equal(m.peak, 0.5);
	assert.ok(Math.abs(m.rms - Math.sqrt(0.125)) < 1e-9);
	assert.deepEqual(renderGateSampleTimes(0), [0]);
	const t = renderGateSampleTimes(13.07);
	assert.equal(t.length, 8);
	assert.ok(t.every((x) => x > 0 && x < 13.07));
});

test("QC reads the expectations generate recorded, or the clip's span", () => {
	assert.deepEqual(
		qcExpectationsFromSocialMeta({ gen_start_sec: 244.4, gen_end_sec: 285.04, source: "bulk-generate" }),
		{ timelineSec: null, clipSpanSec: 285.04 - 244.4, footageSec: null, expectsFootage: true, expectsAudio: true },
	);
	assert.deepEqual(
		qcExpectationsFromSocialMeta({
			gen_start_sec: 0,
			gen_end_sec: 10,
			render_check: { timelineSec: 15, clipSpanSec: 10, footageSec: 10, expectsFootage: true, expectsAudio: false },
		}),
		{ timelineSec: 15, clipSpanSec: 10, footageSec: 10, expectsFootage: true, expectsAudio: false },
	);
	// A slideshow render carries no clip: nothing is expected of its sound.
	assert.deepEqual(qcExpectationsFromSocialMeta({ source: "bulk-generate" }), {
		timelineSec: null,
		clipSpanSec: null,
		footageSec: null,
		expectsFootage: false,
		expectsAudio: false,
	});
	assert.deepEqual(qcExpectationsFromArgs({ expect: qcExpectationsFromSocialMeta({ gen_start_sec: 1, gen_end_sec: 3 }) }), {
		timelineSec: null,
		clipSpanSec: 2,
		footageSec: null,
		expectsFootage: true,
		expectsAudio: true,
	});
});

test("the box's render gate matches the tab's", () => {
	const cases: Array<[RenderProbe, RenderExpectations]> = [
		[QA_PROBE, QA_EXPECT],
		[QA_PROBE, {}],
		[{ durationSec: 45.6, frames: frames([80, 95]), audio: { hasTrack: true, peak: 0.7, rms: 0.1 } }, QA_EXPECT],
		[{ durationSec: 10, frames: [], audio: { hasTrack: false, peak: null, rms: null } }, { expectsAudio: true }],
		[{ durationSec: 13.07, frames: frames([90]), audio: null }, { clipSpanSec: 40.6, footageSec: 8 }],
		[{ durationSec: 13.07, frames: frames([90]), audio: null }, { timelineSec: 26.12 }],
		[{ durationSec: null, frames: frames([0, 0, 0, 0, 0, 0, 90, 90]), audio: null }, { expectsFootage: true }],
	];
	for (const [probe, expect] of cases) {
		assert.deepEqual(box.renderGateVerdict(probe, expect), renderGateVerdict(probe, expect));
	}
	for (const d of [0, 0.4, 13.07, 61.2, 600]) assert.deepEqual(box.renderGateSampleTimes(d), renderGateSampleTimes(d));
	const args = { expect: { clipSpanSec: 40.6, expectsAudio: true, footageSec: "x" } };
	assert.deepEqual(box.qcExpectationsFromArgs(args), qcExpectationsFromArgs(args));
	assert.deepEqual(box.lumaOfPixels([0, 0, 0, 255, 255, 255], 3), { mean: 127.5, max: 255 });
	assert.deepEqual(box.parseVolumeDetect("mean_volume: -91.0 dB\nmax_volume: -inf dB").peak, 0);
	const loud = box.parseVolumeDetect("[Parsed_volumedetect_0 @ 0x1] mean_volume: -20.0 dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: -0.5 dB");
	assert.ok(Math.abs((loud.peak ?? 0) - 10 ** (-0.5 / 20)) < 1e-9);
	assert.ok(Math.abs((loud.rms ?? 0) - 0.1) < 1e-9);
	assert.deepEqual(box.parseVolumeDetect("nothing here"), { peak: null, rms: null });
});

/** The QA template's master, as composeGroupIfEmpty wrote it: footage slide + CTA, no src on the video. */
function qaMaster() {
	return {
		merge: [{ find: "{{ S2_CTA }}", replace: "Follow for more" }],
		output: { fps: 30, size: { width: 1080, height: 1920 }, format: "mp4" },
		timeline: {
			background: "#000000",
			tracks: [
				{
					clips: [
						{
							id: "tx_4",
							asset: { type: "text", text: "Follow for more" },
							start: 8,
							length: 5,
							openreelMerge: { key: "S2_CTA" },
							openreelLayout: "zone",
						},
					],
				},
				{
					clips: [
						{
							id: "md_2",
							asset: { fit: "cover", type: "video" },
							start: 0,
							length: 8,
							openreelZone: { h: 1, w: 1, x: 0, y: 0 },
							openreelMerge: { key: "S1_CLIP_SRC" },
						},
					],
				},
			],
		},
	};
}

test("a composed footage slide with no src takes the footage", () => {
	const edit = qaMaster();
	const slot = ensureFootageSlot(edit as never);
	assert.deepEqual(slot, { clipId: "md_2", composedSlide: true });
	const video = edit.timeline.tracks[1].clips[0] as Record<string, unknown>;
	assert.equal(readClipMergeKey(video), "CLIP_SRC");
	assert.equal((video.asset as { src?: string }).src, "{{ CLIP_SRC }}");
	assert.ok(edit.merge.some((m) => m.find === "CLIP_SRC"));
	// Without a measured length it stays as authored.
	assert.equal(footageSlotLength(edit as never), 8);
});

test("fitComposedFootage plays the whole clip and moves the CTA after it", () => {
	const edit = qaMaster();
	ensureFootageSlot(edit as never);
	assert.equal(fitComposedFootage(edit as never, "md_2", 40.64), true);
	const [cta] = edit.timeline.tracks[0].clips;
	const [video] = edit.timeline.tracks[1].clips;
	assert.equal(video.start, 0);
	assert.equal(video.length, 40.64);
	assert.equal(cta.start, 40.64);
	assert.equal(cta.length, 5);
	assert.equal(editEndSec(edit as never), 45.64);

	// A crossfade overlap, a lower third that ran with the slide, and a field under the deck.
	const deck = {
		timeline: {
			tracks: [
				{ clips: [{ id: "bg", asset: { type: "html" }, start: 0, length: 12.5 }] },
				{ clips: [{ id: "lt", asset: { type: "text" }, start: 0.3, length: 7.7 }] },
				{ clips: [{ id: "intro", asset: { type: "text" }, start: 0, length: 3 }] },
				{ clips: [{ id: "foot", asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 2.5, length: 5.5 }] },
				{ clips: [{ id: "cta", asset: { type: "text" }, start: 7.5, length: 5 }] },
			],
		},
	};
	fitComposedFootage(deck as never, "foot", 20.5);
	const by = Object.fromEntries(deck.timeline.tracks.map((t) => [t.clips[0].id, t.clips[0]]));
	assert.deepEqual([by.foot.start, by.foot.length], [2.5, 20.5]);
	assert.deepEqual([by.cta.start, by.cta.length], [22.5, 5]);
	assert.deepEqual([by.intro.start, by.intro.length], [0, 3]);
	assert.equal(by.lt.length, 22.7);
	assert.equal(by.bg.length, 27.5);

	// A deck with elastic markers says how it stretches; it is left to resolveEditTiming.
	const elastic = qaMaster();
	ensureFootageSlot(elastic as never);
	(elastic.timeline.tracks[0].clips[0] as Record<string, unknown>).openreelTiming = { length: "fixed", anchor: "end", fromEndSec: 5 };
	assert.equal(fitComposedFootage(elastic as never, "md_2", 40), false);
});

test("generate of a clip idea into the QA deck binds the footage and reports its length", async () => {
	const created: Array<{ edit: Record<string, unknown> }> = [];
	const outputs: Array<{ timelineSec?: number; footageSec?: number }> = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		if (!init || init.method !== "POST") {
			return { ok: true, status: 200, json: async () => ({ edit: qaMaster() }) } as never;
		}
		created.push(JSON.parse(String(init.body)));
		return { ok: true, status: 200, json: async () => ({ id: `out${created.length}` }) } as never;
	}) as typeof fetch;
	try {
		const result = await runMergeGenerate({
			context: { templatesApiBase: "/api/t", templatesApiQuery: "" },
			templatesByRatio: { "9:16": "master" },
			ratios: [{ id: "9:16", width: 1080, height: 1920 }],
			mergeData: { rows: [] },
			clipMatch: { expand: "clips×rows" },
			likedClips: [
				{ id: "idea", sourceUrl: "https://cdn.test/lovable.mp4", startSec: 244.4, endSec: 285.04, title: "And people maybe read" },
			],
			baseName: "QA 2026-11-08",
			reframeClip: async () => ({ urlsByRatio: { "9:16": "https://cdn.test/reframed.mp4" }, durationSec: 40.64 }),
			measureDuration: async () => 40.64,
			onOutputCreated: (info) => {
				outputs.push({ timelineSec: info.timelineSec, footageSec: info.footageSec });
			},
		});
		assert.equal(result.errors.length, 0);
		const edit = created[0].edit as ReturnType<typeof qaMaster>;
		const video = edit.timeline.tracks[1].clips[0] as Record<string, unknown>;
		assert.equal(readClipMergeKey(video), "CLIP_SRC");
		assert.equal(video.length, 40.64);
		assert.equal(edit.timeline.tracks[0].clips[0].start, 40.64);
		assert.equal(
			(edit.merge as Array<{ find: string; replace: string }>).find((m) => m.find === "CLIP_SRC")?.replace,
			"https://cdn.test/reframed.mp4",
		);
		assert.deepEqual(outputs, [{ timelineSec: 45.64, footageSec: 40.64 }]);
	} finally {
		globalThis.fetch = original;
	}
});

test("the job's progress follows the reframe and export percentages", () => {
	assert.equal(phasePercent("Rendering footage 90%"), 90);
	assert.equal(phasePercent("rendering 7%"), 7);
	assert.equal(phasePercent("Loading template…"), undefined);
	assert.equal(runProgressPercent(0, 1, "reframe", 90), 36);
	assert.equal(runProgressPercent(0, 1, "render", 0), 40);
	assert.equal(runProgressPercent(0, 1, "render", 100), 95);
	assert.equal(runProgressPercent(1, 2, "render", 100), 98);
	assert.equal(runProgressPercent(5, 5, "render", 100), 99);
});

/**
 * The 2026-11-09 QA rerun: the QA pipeline has reframe off, so the reframe step
 * trims the clip into one variant keyed "source". run-merge looked up only
 * "9:16", dropped the trimmed clip, and played the whole Lovable talk from 0 s
 * in the 8 s slide (13.07 s file, wrong part of the video, deck not stretched).
 */
async function runQaGenerate(
	urlsByRatio: Record<string, string> | null,
	startSec = 244.4,
	endSec = 285.04,
) {
	const created: Array<{ edit: Record<string, unknown> }> = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (_input: string, init?: RequestInit) => {
		if (!init || init.method !== "POST") {
			return { ok: true, status: 200, json: async () => ({ edit: qaMaster() }) } as never;
		}
		created.push(JSON.parse(String(init.body)));
		return { ok: true, status: 200, json: async () => ({ id: `out${created.length}` }) } as never;
	}) as typeof fetch;
	try {
		const result = await runMergeGenerate({
			context: { templatesApiBase: "/api/t", templatesApiQuery: "" },
			templatesByRatio: { "9:16": "master" },
			ratios: [{ id: "9:16", width: 1080, height: 1920 }],
			mergeData: { rows: [] },
			clipMatch: { expand: "clips×rows" },
			likedClips: [
				{ id: "idea", sourceUrl: "https://cdn.test/lovable.mp4", startSec, endSec, title: "And people maybe read" },
			],
			baseName: "QA 2026-11-08",
			reframeClip: async () =>
				urlsByRatio ? { urlsByRatio, durationSec: endSec - startSec } : null,
			measureDuration: async () => endSec - startSec,
		});
		return { result, created };
	} finally {
		globalThis.fetch = original;
	}
}

test("with reframe off, every size plays the trimmed 'source' footage and the deck stretches to it", async () => {
	assert.equal(pickFootageUrl({ source: "s" }, "9:16"), "s");
	assert.equal(pickFootageUrl({ "9:16": "v", source: "s" }, "9:16"), "v");
	assert.equal(pickFootageUrl(undefined, "9:16"), undefined);

	const { result, created } = await runQaGenerate({ source: "https://cdn.test/trimmed.mp4" });
	assert.equal(result.errors.length, 0);
	const edit = created[0].edit as ReturnType<typeof qaMaster>;
	assert.equal(
		(edit.merge as Array<{ find: string; replace: string }>).find((m) => m.find === "CLIP_SRC")?.replace,
		"https://cdn.test/trimmed.mp4",
	);
	const video = edit.timeline.tracks[1].clips[0] as Record<string, unknown>;
	assert.equal(video.length, 40.64);
	assert.equal(edit.timeline.tracks[0].clips[0].start, 40.64);
});

test("no trimmed footage for a clip that starts later fails the video instead of playing the source from 0 s", async () => {
	const { result, created } = await runQaGenerate(null);
	assert.equal(created.length, 0);
	assert.equal(result.errors.length, 1);
	assert.match(result.errors[0].message, /Couldn't trim the footage/);

	// A clip that starts at the top of its file may still play the source.
	const top = await runQaGenerate(null, 0, 12);
	assert.equal(top.result.errors.length, 0);
	assert.equal(
		(top.created[0].edit.merge as Array<{ find: string; replace: string }>).find((m) => m.find === "CLIP_SRC")?.replace,
		"https://cdn.test/lovable.mp4",
	);
});
