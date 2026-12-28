import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * An export writes what its settings promise.
 *
 * The archive presets promised uncompressed sound and wrote AAC, the ProRes
 * ones wrote an H.264 MP4 into a file named .mov, and whichever codec was
 * asked for, the file held the first one the browser could encode (H.264)
 * while the export reported the one asked for. Each case here writes a short
 * timeline in Chromium and reads the file back.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "export-promises-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("export-promises"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__exportPromises?.exported)).toBe("function");
});

type Settings = Parameters<Window["__exportPromises"]["exported"]>[0];

const exported = (page: Page, settings: Settings) =>
	page.evaluate((s) => window.__exportPromises.exported(s), settings);

/** A preset's settings with a small picture, so that what is timed is not the encoder. */
const small = (settings: Settings): Settings => ({ ...settings, width: 320, height: 180, bitrate: 1000 });

/** 24-bit steps are 1.2e-7 apart; AAC at its best is thousands of times further off. */
const UNCOMPRESSED = 1e-6;

const CODEC_OF: Record<string, string> = { h264: "avc", h265: "hevc", vp8: "vp8", vp9: "vp9", av1: "av1" };

test("every preset's file has the container, the codec and the sound the preset names", async ({ page }) => {
	const presets = await page.evaluate(() => window.__exportPromises.videoPresets());
	expect(presets.length).toBeGreaterThan(15);
	const uncompressed: string[] = [];
	// One export for each kind of file the presets ask for, not one for each preset.
	const files = new Map<string, string[]>();
	for (const { id, settings } of presets) {
		const kind = [settings.format, settings.codec, settings.audioSettings.format, settings.audioSettings.bitDepth].join(" ");
		files.set(kind, [...(files.get(kind) ?? []), id]);
		if (settings.audioSettings.format === "wav") uncompressed.push(id);
	}
	expect(uncompressed.length, "some presets promise uncompressed sound").toBeGreaterThan(0);

	for (const ids of files.values()) {
		const preset = presets.find((p) => p.id === ids[0]);
		if (!preset) throw new Error(ids[0]);
		const { settings } = preset;
		const name = ids.join(", ");
		const file = await exported(page, small(settings));
		expect(file.container, name).toBe(settings.format);
		expect(file.videoCodec, name).toBe(CODEC_OF[settings.codec] ?? settings.codec);
		expect(file.says, name).toEqual({ codec: settings.codec, format: settings.format, why: [] });
		if (settings.audioSettings.format === "wav") {
			expect(file.soundCodec, name).toMatch(/^pcm-/);
			expect(file.soundError, name).toBeLessThan(UNCOMPRESSED);
			expect(file.sampleRate, name).toBe(settings.audioSettings.sampleRate);
			expect(file.soundSeconds, name).toBeCloseTo(0.5, 3);
		} else {
			expect(file.soundCodec, name).toBe(settings.format === "webm" ? "opus" : "aac");
		}
	}
});

test("an archive preset at its own size and rate", async ({ page }) => {
	const presets = await page.evaluate(() => window.__exportPromises.videoPresets());
	const archive = presets.find(({ settings }) => settings.audioSettings.format === "wav" && settings.height === 1080);
	expect(archive, "a 1080p preset with uncompressed sound").toBeTruthy();
	const file = await exported(page, archive?.settings ?? {});
	expect(file).toMatchObject({ container: "mov", videoCodec: "avc", soundCodec: "pcm-s24", channels: 2 });
	expect(file.soundError).toBeLessThan(UNCOMPRESSED);
});

test("an archive preset exported by another machine has the same sound and bitrate", async ({ page }) => {
	const presets = await page.evaluate(() => window.__exportPromises.videoPresets());
	const archive = presets.find(({ settings }) => settings.audioSettings.format === "wav" && settings.height === 1080);
	if (!archive) throw new Error("no 1080p preset with uncompressed sound");
	const file = await page.evaluate((s) => window.__exportPromises.exportedElsewhere(s), archive.settings);
	expect(file.gaveUp).toEqual([]);
	expect(file).toMatchObject({ container: "mov", videoCodec: "avc", soundCodec: "pcm-s24", channels: 2, bitrateKbps: archive.settings.bitrate });
	expect(file.soundError).toBeLessThan(UNCOMPRESSED);
	const sound = { ...archive.settings.audioSettings, format: "aac", bitrate: 256 } as const;
	const plain = await page.evaluate((s) => window.__exportPromises.exportedElsewhere(s), {
		...archive.settings,
		format: "mp4",
		width: 320,
		height: 180,
		bitrate: 1000,
		audioSettings: sound,
	} as const);
	expect(plain).toMatchObject({ container: "mp4", videoCodec: "avc", soundCodec: "aac" });
});

test("settings saved with ProRes still export, in the MOV and with the sound they ask for, and the result says H.264", async ({
	page,
}) => {
	const file = await exported(page, {
		format: "mov",
		codec: "prores",
		proresProfile: "hq",
		width: 320,
		height: 180,
		frameRate: 30,
		bitrate: 880000,
		audioSettings: { format: "wav", sampleRate: 48000, bitDepth: 24, bitrate: 0, channels: 2 },
	});
	expect(file).toMatchObject({ container: "mov", videoCodec: "avc", soundCodec: "pcm-s24" });
	expect(file.soundError).toBeLessThan(UNCOMPRESSED);
	expect(file.says).toMatchObject({ codec: "h264", format: "mov", why: [expect.stringMatching(/^ProRes is written as H\.264$/)] });
});

test("uncompressed sound comes in the depth asked for, and only where players read it", async ({ page }) => {
	const sound = { format: "wav", sampleRate: 48000, bitDepth: 24, bitrate: 0, channels: 2 } as const;
	const settings = small({ format: "mov", codec: "h264", frameRate: 30 });
	expect((await exported(page, { ...settings, audioSettings: { ...sound, bitDepth: 16 } })).soundCodec).toBe("pcm-s16");
	expect((await exported(page, { ...settings, audioSettings: { ...sound, bitDepth: 32 } })).soundCodec).toBe("pcm-f32");
	// An MP4 can hold it on paper, but few players read it there.
	expect((await exported(page, { ...settings, format: "mp4", audioSettings: sound })).soundCodec).toBe("aac");
	// The rate asked for, up to the 48 kHz a MOV can state; it lasts as long at each.
	for (const [asked, written] of [
		[44100, 44100],
		[96000, 48000],
	] as const) {
		const file = await exported(page, { ...settings, audioSettings: { ...sound, sampleRate: asked } });
		expect(file).toMatchObject({ soundCodec: "pcm-s24", sampleRate: written });
		expect(file.soundSeconds).toBeCloseTo(0.5, 3);
	}
});

test("the codec asked for is the codec written, and the export says which it was", async ({ page }) => {
	for (const [codec, format] of [
		["vp9", "mp4"],
		["av1", "mp4"],
		["h265", "mov"],
	] as const) {
		const asked = CODEC_OF[codec] as "vp9" | "av1" | "hevc";
		const can = await page.evaluate((c) => window.__exportPromises.encodes(c, 320, 180), asked);
		const file = await exported(page, small({ format, codec, frameRate: 30 }));
		expect(file.videoCodec, `${codec} in ${format}`).toBe(can ? asked : "avc");
		expect(CODEC_OF[file.says.codec], codec).toBe(file.videoCodec);
		// Something else than what was asked for never goes without a word.
		expect(file.says.why.length, codec).toBe(can ? 0 : 1);
	}
	// A WebM holds no H.264, so it is a VP9 file and says so.
	const web = await exported(page, small({ format: "webm", codec: "h264", frameRate: 30 }));
	expect(web).toMatchObject({ videoCodec: "vp9", says: { codec: "vp9", format: "webm" } });
});

test("a part of wide footage is as sharp in the file as it is in the footage", async ({ page }) => {
	// The second clip is still read after the first one's decoder was closed, five seconds past its end.
	const off = await page.evaluate(() => window.__exportPromises.reframed(7, [0.5, 1.5, 7.5]));
	for (const [i, far] of off.entries()) expect(far, `frame ${i}`).toBeLessThan(12);
});

test("a WAV lasts as long as the timeline at every rate the dialog offers", async ({ page }) => {
	for (const sampleRate of [44100, 48000, 96000] as const) {
		const file = await page.evaluate(
			(rate) => window.__exportPromises.exportedSound({ format: "wav", sampleRate: rate, bitDepth: 24, channels: 2 }),
			sampleRate,
		);
		expect(file.sampleRate).toBe(sampleRate);
		expect(file.soundSeconds, `${sampleRate} Hz`).toBeCloseTo(0.5, 2);
	}
});
