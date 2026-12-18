/**
 * Ambient beds: prompt/CLIP pick a loop; ffmpeg mixes it under speech.
 * MuseTalk must keep the clean wav.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	classifyBedFromPrompt,
	resolveAmbientBed,
} from "../workers/ai-image-video/src/ambient-bed.mjs";
import { retiredFilesPresent } from "../workers/ai-image-video/src/comfy-bundle-status.mjs";
import { bundleEntries } from "../workers/ai-image-video/src/stack-plan.mjs";
import { mixSpeechWithBed } from "../workers/ai-image-video/src/ffmpeg-media.mjs";

test("prompt keywords pick a bed; indoor idle is room", () => {
	assert.equal(classifyBedFromPrompt("birds in a garden, trees"), "birds");
	assert.equal(classifyBedFromPrompt("a river and waterfall"), "water");
	assert.equal(
		classifyBedFromPrompt("she is walking forward on the beach, smiling"),
		"waves",
	);
	assert.equal(classifyBedFromPrompt("ocean waves crashing on the shore"), "waves");
	assert.equal(classifyBedFromPrompt("heavy rain at night"), "rain");
	assert.equal(classifyBedFromPrompt("city street with traffic"), "street");
	assert.equal(
		classifyBedFromPrompt(
			"the same character, head and shoulders, looking at the camera",
		),
		"room",
	);
	assert.equal(classifyBedFromPrompt(""), null);
});

test("explicit bed and none win over the prompt", () => {
	assert.equal(
		resolveAmbientBed({ bed: "none", prompt: "forest birds" }).id,
		"none",
	);
	assert.equal(
		resolveAmbientBed({ bed: "rain", prompt: "forest birds" }).id,
		"rain",
	);
	assert.equal(
		resolveAmbientBed({ bed: "auto", prompt: "ocean waves" }).id,
		"waves",
	);
	assert.equal(
		resolveAmbientBed({ bed: "waves", prompt: "forest birds" }).id,
		"waves",
	);
});

test("mixSpeechWithBed keeps speech length and adds energy", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bed-mix-"));
	try {
		const speech = join(dir, "speech.wav");
		const bed = join(dir, "bed.wav");
		const mk = (path: string, freq: number) => {
			const r = spawnSync(
				"ffmpeg",
				[
					"-y",
					"-f",
					"lavfi",
					"-i",
					`sine=frequency=${freq}:sample_rate=24000:duration=2`,
					"-c:a",
					"pcm_s16le",
					path,
				],
				{ encoding: "utf8" },
			);
			assert.equal(
				r.status,
				0,
				r.error ? String(r.error) : r.stderr?.slice(-200),
			);
		};
		mk(speech, 440);
		mk(bed, 220);
		const mixed = await mixSpeechWithBed(await readFile(speech), bed, 2, 0.2);
		assert.ok(mixed.byteLength > 1000);
		const out = join(dir, "mix.wav");
		await writeFile(out, mixed);
		const probe = spawnSync(
			"ffprobe",
			["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out],
			{ encoding: "utf8" },
		);
		const dur = Number(String(probe.stdout).trim());
		assert.ok(dur > 1.8 && dur < 2.3, `duration ${dur}`);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

test("muxVideoAudio never loops picture — duration follows the motion clip", async () => {
	const { muxVideoAudio } = await import("../workers/ai-image-video/src/ffmpeg-media.mjs");
	const dir = await mkdtemp(join(tmpdir(), "mux-loop-"));
	try {
		const vid = join(dir, "short.mp4");
		const wav = join(dir, "long.wav");
		const mkv = spawnSync(
			"ffmpeg",
			[
				"-y",
				"-f",
				"lavfi",
				"-i",
				"color=c=blue:s=320x240:d=1:r=16",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				vid,
			],
			{ encoding: "utf8" },
		);
		assert.equal(
			mkv.status,
			0,
			mkv.error ? String(mkv.error) : mkv.stderr?.slice(-200),
		);
		const mka = spawnSync(
			"ffmpeg",
			[
				"-y",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:sample_rate=24000:duration=3",
				"-c:a",
				"pcm_s16le",
				wav,
			],
			{ encoding: "utf8" },
		);
		assert.equal(
			mka.status,
			0,
			mka.error ? String(mka.error) : mka.stderr?.slice(-200),
		);
		const mixed = await muxVideoAudio(await readFile(vid), await readFile(wav));
		const out = join(dir, "out.mp4");
		await writeFile(out, mixed);
		const probe = spawnSync(
			"ffprobe",
			["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out],
			{ encoding: "utf8" },
		);
		const dur = Number(String(probe.stdout).trim());
		assert.ok(dur > 0.8 && dur < 1.4, `mux duration ${dur} should follow the 1s video, not the 3s wav`);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

test("product path mixes the bed after S2V, not into the speech S2V hears", () => {
	const src = readFileSync("workers/ai-image-video/src/comfy-jobs.mjs", "utf8");
	assert.match(src, /mixSpeechWithBed\(speech/);
	assert.match(src, /writeComfyInput\(names\.audio, speech\)/);
	const mixAt = src.indexOf("mixSpeechWithBed(speech");
	const talkAt = src.indexOf('name: "talking_s2v"');
	assert.ok(talkAt > 0 && mixAt > talkAt, "bed mix must follow the S2V pass");
});

test("downloaded beds are CC0, public domain or CC BY, never share-alike", () => {
	const rows = bundleEntries("ambient-beds").filter(
		(e: { url?: string; localFile?: string }) => e.url || e.localFile,
	);
	assert.ok(rows.length >= 5);
	for (const row of rows) {
		assert.match(
			String(row.note ?? ""),
			/^Wikimedia Commons (CC0|public domain)/,
			`${row.id} must be CC0 or public domain`,
		);
		assert.doesNotMatch(
			String(row.url ?? row.localFile),
			/Water_sound_01|Rain_and_thunder|Deinerlindenweg|Oceanwavescrushing/,
		);
		assert.doesNotMatch(String(row.note), /^Wikimedia Commons CC BY/, `${row.id} needs attribution`);
	}
});

test("a replaced bed has a new path, and the old file is recognised by size", async () => {
	for (const row of bundleEntries("ambient-beds")) {
		for (const r of row.retires ?? []) {
			// aria2c -c on an older image would resume onto the old bytes.
			assert.notEqual(r.path, row.absPath, `${row.id} must not reuse ${r.path}`);
		}
	}
	const dir = await mkdtemp(join(tmpdir(), "bed-retired-"));
	try {
		const old = join(dir, "water.ogg");
		await writeFile(old, Buffer.alloc(1234));
		const entry = { retires: [{ path: old, bytes: 1234 }] };
		assert.deepEqual(retiredFilesPresent(entry), [old]);
		await writeFile(old, Buffer.alloc(1235));
		assert.deepEqual(retiredFilesPresent(entry), [], "a different file at that path is kept");
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

test("waves ships in the worker tree and the Dockerfile copies it before the bake", () => {
	const waves = bundleEntries("ambient-beds").find((e: { id: string }) => e.id === "ambient-waves");
	assert.equal(waves?.localFile, "assets/ambient-beds/waves.ogg");
	assert.ok(readFileSync(join("workers", "ai-image-video", waves.localFile)).byteLength > 1_000_000);
	const df = readFileSync("workers/ai-image-video/Dockerfile", "utf8");
	const copyAt = df.indexOf("COPY assets ./assets");
	assert.ok(copyAt > 0 && copyAt < df.indexOf("--bundle=ambient-beds"));
});
