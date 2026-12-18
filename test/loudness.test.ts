import assert from "node:assert/strict";
import test from "node:test";
import { applyGainAndLimit, LoudnessMeter, planLoudness } from "../packages/actioneditor-core/src/audio/loudness";

function sine(seconds: number, sampleRate: number, amplitude: number, hz = 1000): Float32Array {
	const out = new Float32Array(Math.round(seconds * sampleRate));
	for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate);
	return out;
}

test("a 1 kHz tone at -20 dBFS reads about -20 LUFS, chunked or not", () => {
	const sr = 48000;
	const amp = 10 ** (-20 / 20) * Math.SQRT2; // -20 dBFS RMS
	const tone = sine(4, sr, amp);
	const whole = new LoudnessMeter(sr, 2);
	whole.add([tone, tone]);
	const lufs = whole.integratedLufs();
	assert.ok(lufs != null && Math.abs(lufs - -17) < 1.2, `stereo tone ${lufs}`); // two channels sum: +3 dB
	const chunked = new LoudnessMeter(sr, 2);
	for (let i = 0; i < tone.length; i += 7000) {
		const part = tone.subarray(i, Math.min(tone.length, i + 7000));
		chunked.add([part, part]);
	}
	const again = chunked.integratedLufs();
	assert.ok(again != null && Math.abs(again - lufs) < 0.3, `chunked ${again} vs ${lufs}`);
	assert.ok(Math.abs(whole.samplePeak - amp) < 1e-3);
});

test("the gate ignores silence and the plan raises a quiet mix to the target", () => {
	const sr = 48000;
	const amp = 10 ** (-24 / 20) * Math.SQRT2;
	const meter = new LoudnessMeter(sr, 1);
	meter.add([sine(2, sr, amp)]);
	meter.add([new Float32Array(sr * 6)]);
	meter.add([sine(2, sr, amp)]);
	const lufs = meter.integratedLufs();
	assert.ok(lufs != null && Math.abs(lufs - -24) < 1.2, `gated ${lufs}`);
	const plan = planLoudness(lufs, meter.samplePeak, { targetLufs: -14, ceilingDb: -1 });
	assert.ok(Math.abs(plan.gainDb - 10) < 1.3);
	assert.equal(plan.limit, false);
	const silent = new LoudnessMeter(sr, 1);
	silent.add([new Float32Array(sr * 3)]);
	assert.equal(silent.integratedLufs(), null);
	assert.equal(planLoudness(silent.integratedLufs(), 0, { targetLufs: -14, ceilingDb: -1 }).gain, 1);
});

test("the limiter holds raised peaks under the ceiling across chunks", () => {
	const sr = 48000;
	const ceiling = 10 ** (-1 / 20);
	const loud = sine(0.5, sr, 0.5);
	const a = loud.slice(0, 12000);
	const b = loud.slice(12000);
	const state = applyGainAndLimit([a], 4, ceiling, sr);
	applyGainAndLimit([b], 4, ceiling, sr, state);
	let peak = 0;
	for (const ch of [a, b]) for (const v of ch) peak = Math.max(peak, Math.abs(v));
	assert.ok(peak <= ceiling + 1e-4, `peak ${peak}`);
	// Quiet material gets the full gain.
	const soft = sine(0.2, sr, 0.05);
	applyGainAndLimit([soft], 2, ceiling, sr);
	let softPeak = 0;
	for (const v of soft) softPeak = Math.max(softPeak, Math.abs(v));
	assert.ok(Math.abs(softPeak - 0.1) < 1e-3);
});
