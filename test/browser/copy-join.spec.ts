import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import type { AutomatedRunResult, AutomatedRunSpec } from "./copy-join-automated-entry";
import type { CopyJoinRunResult, CopyJoinRunSpec } from "./copy-join-entry";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Copy join in a real browser.
 *
 * test/copy-join.test.ts proves the planner and the packet writer in Node. What
 * it cannot run is the half that only exists in a browser: the WebCodecs
 * encoder that draws the spans between copies, and the timeline's sound mix
 * written beside the copied picture. This exports a trimmed H.264 clip twice
 * over (copied middle, drawn head and tail) and decodes the file with ffmpeg.
 *
 * Needs ffmpeg to make the source and an installed Chrome: run with
 * `COPY_JOIN_CHANNEL=chrome`. It skips itself otherwise. Playwright's own
 * Chromium can encode H.264 since 1.61, but it is no stand-in: its "Desktop
 * Chrome" device says Windows and its GPU is SwiftShader, so the export starts
 * at 0.66 scale (export-strategy.ts), and its fresh profile's 3 GiB storage
 * allowance leaves the chunk store no room to save (export-chunk-store.ts).
 */

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const channel = process.env.COPY_JOIN_CHANNEL;
test.skip(!channel, "needs an installed Chrome: run with COPY_JOIN_CHANNEL=chrome");
if (channel) test.use({ channel });

let bundle: SpecBundle;
let automatedBundle: SpecBundle;
let dir: string;
let source: string;

test.beforeAll(async () => {
	if (!hasFfmpeg) return;
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-join-browser-"));
	source = path.join(dir, "source.mp4");
	execFileSync("ffmpeg", [
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-t", "12", "-pix_fmt", "yuv420p",
		"-c:v", "libx264", "-preset", "veryfast", "-bf", "2", "-g", "60", "-profile:v", "high",
		"-c:a", "aac", "-ac", "2", source,
	]);
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "copy-join-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("copy-join"),
	});
	bundle = specBundle(result.outputFiles);
	const automated = await build({
		entryPoints: [path.join(import.meta.dirname, "copy-join-automated-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		// The automated path reaches the app through the "@/" alias, and
		// libraries under it read `process.env` at module scope.
		...specResolve(),
		banner: {
			js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };",
		},
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("copy-join-automated"),
	});
	automatedBundle = specBundle(automated.outputFiles);
});

test.afterAll(() => {
	if (dir && !process.env.COPY_JOIN_KEEP) fs.rmSync(dir, { recursive: true, force: true });
});

function frameTimes(file: string, stream: "v" | "a"): number[] {
	const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", `${stream}:0`, "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]).toString();
	return out.split("\n").map((l) => Number.parseFloat(l)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
}

test("a trimmed clip exports with its middle copied and its ends drawn", async ({ page }) => {
	test.skip(!hasFfmpeg, "ffmpeg is not installed");
	test.setTimeout(120_000);
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/fixtures/source.mp4`, (route) =>
		route.fulfill({ status: 200, contentType: "video/mp4", body: fs.readFileSync(source) }),
	);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__copyJoinTest?.run)).toBe("function");

	// Key frames every 2 s. Clip one uses 1.3–11.2 s; clip two uses 0–4 s after it.
	const spec: CopyJoinRunSpec = {
		url: `${HARNESS_ORIGIN}/fixtures/source.mp4`,
		width: 640,
		height: 360,
		sourceDuration: 12,
		clips: [
			{ startTime: 0, inPoint: 1.3, outPoint: 11.2 },
			{ startTime: 9.9, inPoint: 0, outPoint: 4 },
		],
		copyJoin: "source",
	};
	const result: CopyJoinRunResult = await page.evaluate((s) => window.__copyJoinTest.run(s), spec);
	test.skip(!result.canEncodeAvc, "this browser has no H.264 encoder (run with COPY_JOIN_CHANNEL=chrome)");

	expect(result.plan).toBe("render:0.00-0.70 copy:0.70-8.70 render:8.70-9.90 copy:9.90-13.90");
	expect(result.error ?? "").toBe("");
	expect(result.ok).toBe(true);
	expect(result.copyJoin).not.toBeNull();
	expect(result.copyJoin?.copiedSec).toBeCloseTo(12, 1);
	expect(result.copyJoin?.renderedSec).toBeCloseTo(1.9, 1);

	const out = path.join(dir, "out.mp4");
	fs.writeFileSync(out, Buffer.from(result.base64, "base64"));
	if (process.env.COPY_JOIN_KEEP) fs.copyFileSync(out, process.env.COPY_JOIN_KEEP);

	const decode = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-xerror", "-i", out, "-f", "null", "-"]);
	expect(decode.stderr.toString().trim()).toBe("");
	expect(decode.status).toBe(0);

	const video = frameTimes(out, "v");
	// 21 + 240 + 36 + 120 frames.
	expect(video.length).toBe(417);
	expect(video[0]).toBeLessThan(0.02);
	expect(video[video.length - 1]).toBeGreaterThan(13.8);
	for (let i = 1; i < video.length; i++) {
		expect(video[i] - video[i - 1]).toBeGreaterThan(0);
		expect(video[i] - video[i - 1]).toBeLessThan(0.051);
	}
	const audio = frameTimes(out, "a");
	expect(audio.length).toBeGreaterThan(600);
	expect(audio[audio.length - 1]).toBeGreaterThan(13.7);
	expect(audio[audio.length - 1]).toBeLessThan(14.0);
});

/** A file's sound as mono 48 kHz samples, at the times a player would play them. */
function decodeAudio(file: string): Float32Array {
	const raw = execFileSync(
		"ffmpeg",
		["-hide_banner", "-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"],
		{ maxBuffer: 256 * 2 ** 20 },
	);
	return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4)).slice();
}

/** Hash of every decoded picture, in order. */
function frameHashes(file: string): string[] {
	const out = execFileSync(
		"ffmpeg",
		["-hide_banner", "-v", "error", "-i", file, "-an", "-f", "framemd5", "-"],
		{ maxBuffer: 64 * 2 ** 20 },
	).toString();
	return out.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(",").pop()?.trim() ?? "");
}

/**
 * How far `got` sits from `want` over [from, to) samples (the lag, within
 * `reach`, at which they match best) and what is left once it is lined up:
 * the RMS and the largest difference, relative to the signal's RMS.
 */
function compare(want: Float32Array, got: Float32Array, from: number, to: number, reach: number) {
	let bestLag = 0;
	let best = Number.POSITIVE_INFINITY;
	for (let lag = -reach; lag <= reach; lag += 1) {
		let sum = 0;
		for (let i = from; i < to; i += 7) {
			const d = (got[i + lag] ?? 0) - (want[i] ?? 0);
			sum += d * d;
		}
		if (sum < best) {
			best = sum;
			bestLag = lag;
		}
	}
	let energy = 0;
	let error = 0;
	let peak = 0;
	for (let i = from; i < to; i++) {
		const d = (got[i + bestLag] ?? 0) - (want[i] ?? 0);
		error += d * d;
		energy += (want[i] ?? 0) ** 2;
		peak = Math.max(peak, Math.abs(d));
	}
	const rms = Math.sqrt(energy / (to - from)) || 1;
	return { lag: bestLag, rms: Math.sqrt(error / (to - from)) / rms, peak: peak / rms };
}

test("drawn chunks are saved and reused, and untouched sound is copied", async ({ page }) => {
	test.skip(!hasFfmpeg, "ffmpeg is not installed");
	test.setTimeout(300_000);
	// A sound with no repeats, so a copy that landed in the wrong place shows,
	// that dips to silence once a second, as speech does between words.
	const footage = path.join(dir, "footage.mp4");
	execFileSync("ffmpeg", [
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
		"-f", "lavfi", "-i", "aevalsrc=(0.3*sin(2*PI*(200+40*t)*t)+0.2*sin(2*PI*(1000+15*t)*t))*pow(sin(PI*t)\\,2):s=48000",
		"-t", "12", "-pix_fmt", "yuv420p",
		"-c:v", "libx264", "-preset", "veryfast", "-bf", "2", "-g", "60", "-profile:v", "high",
		"-c:a", process.env.COPY_JOIN_AAC ?? "aac", "-b:a", "192k", "-ac", "2", footage,
	]);
	const music = path.join(dir, "music.m4a");
	execFileSync("ffmpeg", [
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "aevalsrc=0.25*sin(2*PI*(600+25*t)*t):s=48000",
		"-t", "4", "-c:a", "aac", "-b:a", "192k", "-ac", "2", music,
	]);

	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/fixtures/footage.mp4`, (route) =>
		route.fulfill({ status: 200, contentType: "video/mp4", body: fs.readFileSync(footage) }),
	);
	await page.route(`${HARNESS_ORIGIN}/fixtures/music.m4a`, (route) =>
		route.fulfill({ status: 200, contentType: "audio/mp4", body: fs.readFileSync(music) }),
	);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__copyJoinTest?.run)).toBe("function");

	// 36 s: the footage untouched, then twice drawn (slightly see-through),
	// then untouched again. Music joins the mix from 5 to 9 s.
	const spec: CopyJoinRunSpec = {
		url: `${HARNESS_ORIGIN}/fixtures/footage.mp4`,
		width: 640,
		height: 360,
		sourceDuration: 12,
		clips: [
			{ startTime: 0, inPoint: 0, outPoint: 12 },
			{ startTime: 12, inPoint: 0, outPoint: 8, opacity: 0.99 },
			{ startTime: 20, inPoint: 8, outPoint: 12, opacity: 0.99 },
			{ startTime: 24, inPoint: 0, outPoint: 12 },
		],
		copyJoin: "source",
		music: { url: `${HARNESS_ORIGIN}/fixtures/music.m4a`, startTime: 5, duration: 4 },
		saveChunks: true,
		editList: true,
	};
	const first: CopyJoinRunResult = await page.evaluate((s) => window.__copyJoinTest.run(s), spec);
	test.skip(!first.canEncodeAvc, "this browser has no H.264 encoder (run with COPY_JOIN_CHANNEL=chrome)");
	expect(first.error ?? "").toBe("");
	expect(first.onDisk, "the export is written to disk, not held in memory").toBe(true);
	expect(first.plan).toBe("copy:0.00-12.00 render:12.00-24.00 copy:24.00-36.00");
	expect(first.planned?.savedRenderSeconds).toBe(0);
	expect(first.copyJoin?.reusedSec).toBe(0);
	expect(first.copyJoin?.audio?.reusedSec).toBe(0);
	// All 36 s of sound is the footage's own except the 4 s under the music
	// and up to a second at each join (moved to the nearest quiet moment).
	expect(first.copyJoin?.audio?.copiedSec).toBeGreaterThan(20);
	expect(first.copyJoin?.audio?.mixedSec).toBeGreaterThan(4);
	expect(first.copyJoin?.audio?.mixedSec).toBeLessThan(16);
	// The estimate shown beforehand does not move the joins, so it runs a little high.
	expect(first.planned?.audioCopySeconds).toBeGreaterThanOrEqual(first.copyJoin?.audio?.copiedSec ?? 99);
	expect(first.planned?.audioCopySeconds).toBeLessThan((first.copyJoin?.audio?.copiedSec ?? 0) + 10);

	const firstFile = path.join(dir, "first.mp4");
	fs.writeFileSync(firstFile, Buffer.from(first.base64, "base64"));
	if (process.env.COPY_JOIN_KEEP) fs.copyFileSync(firstFile, process.env.COPY_JOIN_KEEP);
	const decode = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-xerror", "-i", firstFile, "-f", "null", "-"]);
	expect(decode.stderr.toString().trim()).toBe("");
	expect(frameTimes(firstFile, "v").length).toBe(36 * 30);

	// ── the sound, against the sources laid out by hand ──────────────────────
	const rate = 48000;
	const src = decodeAudio(footage);
	const mus = decodeAudio(music);
	const want = new Float32Array(36 * rate);
	for (const c of spec.clips) {
		const length = Math.round((c.outPoint - c.inPoint) * rate);
		want.set(src.subarray(Math.round(c.inPoint * rate), Math.round(c.inPoint * rate) + length), Math.round(c.startTime * rate));
	}
	for (let i = 0; i < 4 * rate && i < mus.length; i++) want[5 * rate + i] += mus[i];
	const got = decodeAudio(firstFile);
	expect(Math.abs(got.length - 36 * rate)).toBeLessThan(2048);

	const report: Record<string, { lag: number; rms: number; peak: number }> = {};
	// Copied stretches: the source's own packets, so once lined up nothing is
	// left over, and they sit within half a packet (512 samples) of their place.
	for (const [name, from, to] of [["copy 1.2-3.8", 1.2, 3.8], ["copy 13.2-18.8", 13.2, 18.8], ["copy 25.2-34.8", 25.2, 34.8]] as const) {
		const r = compare(want, got, from * rate, to * rate, 700);
		report[name] = r;
		expect(Math.abs(r.lag), name).toBeLessThanOrEqual(513);
		expect(r.rms, name).toBeLessThan(0.02);
	}
	// The mixed stretch under the music sits exactly where the copied sound
	// on either side of it does, and differs by a second encode's worth.
	const mixed = compare(want, got, 5.5 * rate, 8.5 * rate, 700);
	report["mix 5.5-8.5"] = mixed;
	expect(mixed.lag).toBe(report["copy 1.2-3.8"].lag);
	expect(mixed.rms).toBeLessThan(0.1);
	// Where the music comes in and goes out the footage's sound carries on,
	// so it must carry on without a jump. Lined up as the copies are, the
	// whole first clip (two joins, the music between them) matches all the
	// way through: no stretch of 5 ms is off by more than 3% of the level.
	const lag = report["copy 1.2-3.8"].lag;
	let level = 0;
	for (let i = rate; i < 11 * rate; i++) level += want[i] ** 2;
	level = Math.sqrt(level / (10 * rate));
	let worst = 0;
	let worstAt = 0;
	for (let from = rate; from < 11 * rate; from += 256) {
		let error = 0;
		for (let i = from; i < from + 256; i++) error += ((got[i + lag] ?? 0) - want[i]) ** 2;
		const off = Math.sqrt(error / 256) / level;
		if (off > worst) {
			worst = off;
			worstAt = from / rate;
		}
	}
	report["worst 5 ms in 1-11 s"] = { lag, rms: worst, peak: worstAt };
	console.log("copy-join sound:", JSON.stringify(report));
	expect(worst, `worst stretch at ${worstAt.toFixed(3)} s`).toBeLessThan(0.03);

	// ── again, unchanged: every drawn chunk and every mixed stretch is taken back ──
	const second: CopyJoinRunResult = await page.evaluate((s) => window.__copyJoinTest.run(s), spec);
	expect(second.error ?? "").toBe("");
	expect(second.planned?.savedRenderSeconds).toBeCloseTo(12, 3);
	expect(second.copyJoin?.reusedSec).toBeCloseTo(12, 3);
	expect(second.copyJoin?.audio?.reusedSec).toBeCloseTo(second.copyJoin?.audio?.mixedSec ?? -1, 3);
	const secondFile = path.join(dir, "second.mp4");
	fs.writeFileSync(secondFile, Buffer.from(second.base64, "base64"));
	expect(frameHashes(secondFile)).toEqual(frameHashes(firstFile));
	const again = decodeAudio(secondFile);
	expect(compare(got, again, rate, 35 * rate, 0).peak).toBeLessThan(1e-6);
	expect(second.copyJoin?.audio?.copiedSec).toBe(first.copyJoin?.audio?.copiedSec);
	console.log(`copy-join timing: first ${Math.round(first.ms)} ms, second ${Math.round(second.ms)} ms`);
	expect(second.ms).toBeLessThan(first.ms);

	// ── an edit inside 20-24 s: only that chunk is drawn again ───────────────
	const edited: CopyJoinRunSpec = {
		...spec,
		clips: spec.clips.map((c) => (c.startTime === 20 ? { ...c, opacity: 0.6 } : c)),
	};
	const third: CopyJoinRunResult = await page.evaluate((s) => window.__copyJoinTest.run(s), edited);
	expect(third.error ?? "").toBe("");
	expect(third.planned?.savedRenderSeconds).toBeCloseTo(8, 3);
	expect(third.copyJoin?.reusedSec).toBeCloseTo(8, 3);
	const thirdFile = path.join(dir, "third.mp4");
	fs.writeFileSync(thirdFile, Buffer.from(third.base64, "base64"));
	const a = frameHashes(firstFile);
	const b = frameHashes(thirdFile);
	expect(b.length).toBe(a.length);
	expect(b.slice(0, 20 * 30)).toEqual(a.slice(0, 20 * 30));
	expect(b.slice(24 * 30)).toEqual(a.slice(24 * 30));
	expect(b.slice(20 * 30, 24 * 30)).not.toEqual(a.slice(20 * 30, 24 * 30));
});

test("the render tools' fastExport copies the footage and reports the split", async ({ page }) => {
	test.skip(!hasFfmpeg, "ffmpeg is not installed");
	test.setTimeout(180_000);
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/fixtures/source.mp4`, (route) =>
		route.fulfill({ status: 200, contentType: "video/mp4", body: fs.readFileSync(source) }),
	);
	await addSpecBundle(page, automatedBundle);
	await expect.poll(() => page.evaluate(() => typeof window.__copyJoinAutomatedTest?.run)).toBe("function");

	const base = {
		url: `${HARNESS_ORIGIN}/fixtures/source.mp4`,
		sourceWidth: 640,
		sourceHeight: 360,
		sourceDuration: 12,
		clips: [
			{ startTime: 0, inPoint: 1.3, outPoint: 11.2 },
			{ startTime: 9.9, inPoint: 0, outPoint: 4 },
		],
	};

	// Asked for at 1280x720: "source" keeps the footage's 640x360 and copies it.
	const sourceSpec: AutomatedRunSpec = { ...base, width: 1280, height: 720, copyJoin: "source" };
	const copied: AutomatedRunResult = await page.evaluate((s) => window.__copyJoinAutomatedTest.run(s), sourceSpec);
	test.skip(!copied.canEncodeAvc, "this browser has no H.264 encoder (run with COPY_JOIN_CHANNEL=chrome)");
	expect(copied.error ?? "").toBe("");
	// First, so a refusal fails with its reason rather than a missing number.
	expect(copied.fields?.fastExportSkipped).toBeUndefined();
	expect(copied.fields?.fastExport?.copiedSec).toBeCloseTo(12, 1);
	expect(copied.fields?.fastExport?.encodedSec).toBeCloseTo(1.9, 1);
	expect(copied.fields?.fastExport?.joins).toBe(3);
	expect(copied.fields?.width).toBe(640);
	expect(copied.fields?.height).toBe(360);
	expect(copied.fields?.measuredFrom).toBe("file");
	expect(copied.fields?.capped).toBeUndefined();
	expect(copied.fields?.notice ?? "").toContain("fast export keeps the source video's size");

	const out = path.join(dir, "automated.mp4");
	fs.writeFileSync(out, Buffer.from(copied.base64, "base64"));
	const decode = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-xerror", "-i", out, "-f", "null", "-"]);
	expect(decode.stderr.toString().trim()).toBe("");
	expect(frameTimes(out, "v").length).toBe(417);

	// "auto" at 1280x720 is not the footage's size, so the normal export runs
	// at the size asked for and the result says why nothing was copied.
	const autoSpec: AutomatedRunSpec = { ...base, width: 1280, height: 720, copyJoin: "auto" };
	const encoded: AutomatedRunResult = await page.evaluate((s) => window.__copyJoinAutomatedTest.run(s), autoSpec);
	expect(encoded.error ?? "").toBe("");
	expect(encoded.fields?.fastExport).toBeUndefined();
	expect(encoded.fields?.fastExportSkipped ?? "").not.toBe("");
	expect(encoded.fields?.width).toBe(1280);
	expect(encoded.fields?.height).toBe(720);
});
