#!/usr/bin/env node
/**
 * Synthesize the tiny WAVs under public/sfx that motion graphics use by
 * default (lib/template/components/motion-sound.ts). Deterministic, no
 * sound library needed: run once and commit the files.
 *
 *   node scripts/synth-sfx.mjs
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RATE = 44100;
const OUT = join(process.cwd(), "public", "sfx");

function wav(samples) {
	const n = samples.length;
	const buf = Buffer.alloc(44 + n * 2);
	buf.write("RIFF", 0);
	buf.writeUInt32LE(36 + n * 2, 4);
	buf.write("WAVE", 8);
	buf.write("fmt ", 12);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(RATE, 24);
	buf.writeUInt32LE(RATE * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36);
	buf.writeUInt32LE(n * 2, 40);
	for (let i = 0; i < n; i++) {
		const v = Math.max(-1, Math.min(1, samples[i]));
		buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
	}
	return buf;
}

// Deterministic noise.
let seed = 0x2f6e2b1;
function rand() {
	seed = (seed * 1664525 + 1013904223) >>> 0;
	return seed / 0xffffffff - 0.5;
}

function render(seconds, fn) {
	const n = Math.round(seconds * RATE);
	const out = new Float32Array(n);
	for (let i = 0; i < n; i++) out[i] = fn(i / RATE, i / n);
	// Normalise to -1 dBFS.
	let peak = 0;
	for (const v of out) peak = Math.max(peak, Math.abs(v));
	const g = peak > 0 ? 0.89 / peak : 1;
	for (let i = 0; i < n; i++) out[i] *= g;
	return out;
}

function env(u, attack, release) {
	if (u < attack) return u / attack;
	if (u > 1 - release) return (1 - u) / release;
	return 1;
}

// A one-pole low-pass over noise, for the swish and the riser's air.
function lowpassNoise(alpha) {
	let y = 0;
	return () => {
		y += alpha * (rand() * 2 - y);
		return y;
	};
}

const sounds = {
	// Rising sweep with air, 1.2 s, into the chapter-card hit.
	riser: render(1.2, (() => {
		const noise = lowpassNoise(0.08);
		return (t, u) => {
			const f = 120 + 900 * u * u;
			const tone = Math.sin(2 * Math.PI * f * t) * 0.5;
			return (tone + noise() * 1.6 * u) * env(u, 0.05, 0.08) * (0.3 + 0.7 * u);
		};
	})()),
	// Low thump with a short noise burst, 0.35 s.
	hit: render(0.35, (() => {
		const noise = lowpassNoise(0.3);
		return (t, u) => {
			const f = 160 * Math.exp(-u * 4) + 40;
			const thump = Math.sin(2 * Math.PI * f * t) * Math.exp(-u * 6);
			const burst = noise() * Math.exp(-u * 18) * 1.2;
			return (thump + burst) * env(u, 0.004, 0.05);
		};
	})()),
	// Count-up ticks, eight short clicks rising in pitch over 0.6 s.
	tick: render(0.6, (t, u) => {
		const step = 0.6 / 8;
		const k = Math.floor(t / step);
		const local = (t - k * step) / step;
		const f = 900 + k * 140;
		return Math.sin(2 * Math.PI * f * t) * Math.exp(-local * 40) * (0.6 + 0.4 * (k / 8));
	}),
	// Filtered noise swell, 0.3 s.
	swish: render(0.3, (() => {
		const noise = lowpassNoise(0.12);
		return (_t, u) => noise() * 1.5 * Math.sin(Math.PI * u) ** 1.5;
	})()),
	// Soft click, 0.08 s.
	click: render(0.08, (t, u) => {
		return (Math.sin(2 * Math.PI * 1800 * t) * 0.6 + Math.sin(2 * Math.PI * 600 * t) * 0.4) * Math.exp(-u * 30);
	}),
	// High sines with tremolo, 0.9 s.
	shimmer: render(0.9, (t, u) => {
		const trem = 0.6 + 0.4 * Math.sin(2 * Math.PI * 9 * t);
		const a = Math.sin(2 * Math.PI * 2093 * t);
		const b = Math.sin(2 * Math.PI * 2637 * t + 0.4);
		const c = Math.sin(2 * Math.PI * 3136 * t + 0.9);
		return (a + b * 0.8 + c * 0.6) * trem * env(u, 0.1, 0.5) * 0.4;
	}),
};

mkdirSync(OUT, { recursive: true });
for (const [name, samples] of Object.entries(sounds)) {
	const file = join(OUT, `${name}.wav`);
	writeFileSync(file, wav(samples));
	console.log(`${file} (${(samples.length / RATE).toFixed(2)} s)`);
}
