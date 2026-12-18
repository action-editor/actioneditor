/**
 * Exact duration: pad silence if speech is short, hard-trim if long.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clampSpeechStartSec,
	encodeWav,
	padTrimPcm16Wav,
	parseWav,
	placeSpeechInClip,
	silenceWav,
	trimLeadingSilence,
	wavDurationSec,
	concatWavs,
	mixWavs,
} from "../workers/ai-image-video/src/tts-runtime.mjs";
import {
	clampDurationSec,
	normalizeCast,
	shouldSkipWan,
	speechTailSec,
	defaultSceneDurationSec,
	runSceneJob,
	S2V_MAX_SEC,
	s2vDurationForSpeech,
	wanDurationForSpeech,
} from "../workers/ai-image-video/src/comfy-jobs.mjs";
import { writeFileSync } from "node:fs";

test("padTrimPcm16Wav pads short audio and trims long audio to durationSec", () => {
	const short = silenceWav(0.5, 24000, 1);
	const padded = padTrimPcm16Wav(short, 2);
	assert.ok(Math.abs(wavDurationSec(padded) - 2) < 0.02);

	const long = silenceWav(5, 24000, 1);
	const trimmed = padTrimPcm16Wav(long, 2);
	assert.ok(Math.abs(wavDurationSec(trimmed) - 2) < 0.02);
});

test("concat then pad/trim yields the scene length", () => {
	const a = silenceWav(0.4);
	const b = silenceWav(0.4);
	const mixed = padTrimPcm16Wav(concatWavs([a, b]), 3);
	assert.ok(Math.abs(wavDurationSec(mixed) - 3) < 0.02);
});

test("mixWavs clamps to durationSec", () => {
	const a = encodeWav(new Int16Array(24000), 24000, 1);
	const b = encodeWav(new Int16Array(48000), 24000, 1);
	const m = mixWavs([a, b], 1.5);
	assert.ok(Math.abs(wavDurationSec(m) - 1.5) < 0.02);
});

test("normalizeCast invents a line when generateDialogue and lines are empty", () => {
	const cast = normalizeCast({
		generateDialogue: true,
		cast: [{ name: "Ada", voiceId: "af_heart" }],
	});
	assert.equal(cast.length, 1);
	assert.ok(cast[0].lines[0].includes("Ada"));
});

test("normalizeCast keeps per-speaker startSec", async () => {
	const { normalizeCast } = await import("../workers/ai-image-video/src/comfy-jobs.mjs");
	const cast = normalizeCast({
		cast: [
			{ name: "a", lines: ["Hi"], voiceId: "af_heart", startSec: 0 },
			{ name: "b", lines: ["Hey"], voiceId: "am_echo", startSec: 2 },
		],
	});
	assert.equal(cast[0].startSec, 0);
	assert.equal(cast[1].startSec, 2);
});

test("trimLeadingSilence drops parked clone silence and keeps a short pad", () => {
	const sr = 24000;
	const samples = new Int16Array(sr * 2);
	samples.fill(0);
	samples.fill(12000, Math.round(sr * 0.94));
	const wav = encodeWav(samples, sr, 1);
	const trimmed = trimLeadingSilence(wav);
	assert.ok(trimmed.trimmedSec > 0.85 && trimmed.trimmedSec < 0.96);
	assert.ok(Math.abs(wavDurationSec(trimmed) - (2 - trimmed.trimmedSec)) < 0.03);
	const out = parseWav(trimmed).samples;
	assert.ok(Math.abs(out[Math.round(sr * 0.05)]) > 1000);
	const already = encodeWav(new Int16Array(sr).fill(8000), sr, 1);
	const kept = trimLeadingSilence(already);
	assert.equal(kept.trimmedSec, 0);
});

test("placeSpeechInClip puts a short line inside a longer clip", () => {
	const tone = encodeWav(new Int16Array(24000).fill(12000), 24000, 1);
	const placed = placeSpeechInClip(tone, 5, 2);
	assert.ok(Math.abs(wavDurationSec(placed) - 5) < 0.02);
	const samples = parseWav(placed).samples;
	const at1s = samples[24000];
	const at2s = samples[48000];
	assert.equal(at1s, 0);
	assert.ok(Math.abs(at2s) > 1000);
	assert.equal(clampSpeechStartSec(5, 2), 2);
	assert.equal(clampSpeechStartSec(5, 99), 4.75);
});

test("clampDurationSec is 1..12", () => {
	assert.equal(clampDurationSec(0), 1);
	assert.equal(clampDurationSec(99), 12);
	assert.equal(clampDurationSec("nope"), 2);
});

test("a scene with a line and no length gets Wan's full motion length; a silent one keeps 2 seconds", () => {
	assert.equal(defaultSceneDurationSec({ script: "Good morning. Here is the one thing I wish I had known." }), 5);
	assert.equal(defaultSceneDurationSec({}), 2);
	assert.equal(defaultSceneDurationSec(undefined), 2);
	// The speech fit then shortens it to the line.
	assert.ok(Math.abs(wanDurationForSpeech(defaultSceneDurationSec({ script: "Hello there." }), 0.9) - 1.08) < 0.001);
});

test("a one-word line stays at Wan's one-second minimum", () => {
	assert.equal(wanDurationForSpeech(4, 0.67), 1);
	assert.ok(Math.abs(wanDurationForSpeech(4, 3) - 3.18) < 0.001);
	assert.equal(wanDurationForSpeech(4, 0.2), 4);
	assert.equal(wanDurationForSpeech(2, 5), 2);
	// A job can ask for a longer tail (the interview uses 0.7 s); it is capped at 1.5 s.
	assert.ok(Math.abs(wanDurationForSpeech(4, 2, 0.7) - 2.7) < 0.001);
	assert.equal(speechTailSec({}), 0.18);
	assert.equal(speechTailSec({ speechTailSec: 0.7 }), 0.7);
	assert.equal(speechTailSec({ speechTailSec: 9 }), 1.5);
	assert.equal(speechTailSec({ speechTailSec: -1 }), 0.18);
});

test("close-up with no motion skips Wan", () => {
	assert.equal(shouldSkipWan({ closeUp: true }), true);
	assert.equal(shouldSkipWan({ closeUp: true, motionPrompt: "walk past shops" }), false);
	assert.equal(shouldSkipWan({ motionPrompt: "walk" }), false);
	assert.equal(
		shouldSkipWan({
			videoUrl: "https://example.com/walk.mp4",
			script: "hello",
			motionPrompt: "walk past shops",
		}),
		true,
	);
});

test("a speaking clip takes its line's length, up to S2V's four chunks", () => {
	assert.equal(S2V_MAX_SEC, 20);
	assert.ok(Math.abs(s2vDurationForSpeech(5, 9) - 9.18) < 0.001, "past the 5 s default: S2V goes on in more chunks");
	assert.ok(Math.abs(s2vDurationForSpeech(5, 3) - 3.18) < 0.001, "a short line still shrinks the clip");
	assert.equal(s2vDurationForSpeech(5, 30), 20, "a longer line is a second scene");
	assert.equal(s2vDurationForSpeech(5, 0.2), 5, "no line read: as it was");
	assert.equal(s2vDurationForSpeech(4, 0.5), 1);
	assert.equal(clampDurationSec(30, 2, S2V_MAX_SEC), 20);
});

test("the scene job speaks a 9 s line whole: S2V hears all of it and draws 9 s", async () => {
	const voice = (sec: number) => {
		const n = Math.round(sec * 24000);
		const s = new Int16Array(n);
		for (let i = 0; i < n; i++) s[i] = Math.round(8000 * Math.sin(i / 7));
		return encodeWav(s, 24000, 1);
	};
	const seen: { audioSec?: number; inputs?: Record<string, unknown>; timeoutMs?: number; spoke?: string } = {};
	const stop = new Error("stop after S2V");
	await assert.rejects(
		runSceneJob(
			{ jobId: "long-line", args: { image: "https://example.com/still.png", script: "A line of about nine seconds.", voiceId: "af_heart", talkingStyle: "stylized" } },
			{
				runLockedWorkflow: async (o: { name: string; inputs: Record<string, unknown>; timeoutMs: number }) => {
					if (o.name !== "talking_s2v") return null;
					seen.inputs = o.inputs;
					seen.timeoutMs = o.timeoutMs;
					throw stop;
				},
				fetchBytes: async () => new Uint8Array(),
				writeComfyInput: async (name: string, bytes: Uint8Array) => {
					seen.audioSec = wavDurationSec(bytes);
					return name;
				},
				freeComfy: async () => {},
				reportProgress: () => {},
				// The desktop's seam (its Kokoro); a box without it runs tts-synth.py.
				synthSpeech: async ({ text, outPath }: { text: string; outPath: string }) => {
					seen.spoke = text;
					writeFileSync(outPath, voice(9));
					return outPath;
				},
			},
		),
		(e: Error) => e === stop,
	);
	assert.equal(seen.spoke, "A line of about nine seconds.");
	assert.ok(Math.abs(Number(seen.inputs?.durationSec) - 9.18) < 0.01, `clip ${seen.inputs?.durationSec}`);
	assert.ok(Math.abs(Number(seen.audioSec) - 9.18) < 0.01, `track ${seen.audioSec}`);
	assert.ok(Number(seen.timeoutMs) >= 2 * 20 * 60_000, "two chunks get two scenes' time");
});
