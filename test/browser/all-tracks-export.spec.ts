import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * Every track type, in one exported frame, at more than one size.
 *
 * Two questions this answers that reading the compositor cannot:
 *
 *   - "is anything silently missing" — text, graphics and 3D clips are held in
 *     module singletons rather than on the Track, and every renderer getter
 *     cross-filters on the track's `type`. A clip on a track of the wrong type
 *     is registered, addressable and reported as added, and draws nothing. The
 *     branch existing in `renderFrame` does not prove the pixels arrive.
 *   - "does it survive a size nobody authored at" — pixel-authored properties
 *     (font sizes, stroke widths, caption padding) are multiplied by
 *     `renderScale`, while layers composited through `viewportRect` are canvas
 *     fractions and must not be, and a media clip's `transform.scale` is a pure
 *     multiplier over a contain-fit that must not be either. Exporting a 1080p
 *     project at 4K used to apply the size ratio twice to media and push it off
 *     canvas; nothing caught it, because at 1:1 the ratio is 1 and the existing
 *     fixtures only ever sampled the centre of a uniform plate.
 *
 * `exportFrame` is the same per-frame call the MP4 encoder and the GIF encoder
 * consume, so a layer present here is present in all three exports.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "render-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("all-tracks-export"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() =>
			page.evaluate(() => typeof window.__renderTest?.renderAllTracks),
		)
		.toBe("function");
});

type Spec = Parameters<Window["__renderTest"]["renderAllTracks"]>[0];
type Result = Awaited<ReturnType<Window["__renderTest"]["renderAllTracks"]>>;
type Reading = Result["zones"][number];

function render(page: import("@playwright/test").Page, spec: Spec) {
	return page.evaluate((s) => window.__renderTest.renderAllTracks(s), spec);
}

type ExportKind = "gif" | "video" | "audio";
type ExportResult = Awaited<
	ReturnType<Window["__renderTest"]["exportAllTracks"]>
>;

function exportAs(
	page: import("@playwright/test").Page,
	kind: ExportKind,
	spec: Spec,
) {
	return page.evaluate(([k, s]) => window.__renderTest.exportAllTracks(k, s), [
		kind,
		spec,
	] as [ExportKind, Spec]);
}

function exported(result: ExportResult, name: string): Reading {
	if (!result.frame) throw new Error(`${result.kind} produced no frame`);
	const found = result.frame.zones.find((z) => z.name === name);
	if (!found) throw new Error(`no zone ${name}`);
	return found;
}

const PROJECT = { width: 1080, height: 1920 } as const;

/**
 * Every track type that paints. `background` is asserted separately: it is the
 * backdrop the others are measured against, so by construction it has no ink.
 */
const PAINTING = [
	"video",
	"image",
	"presenter",
	"shape",
	"sticker",
	"lottie",
	"svg",
	"text",
	"scene3d",
	"captions",
] as const;

function zone(result: Result, name: string): Reading {
	const found = result.zones.find((z) => z.name === name);
	if (!found) throw new Error(`no zone ${name}`);
	return found;
}

/**
 * Distance from a probe region's mean colour to the one its layer paints.
 *
 * Coarse on purpose. A region holding a caption's background *and* its glyphs
 * reads as a blend of the two, and the blend shifts with size as the glyphs get
 * relatively chunkier, so this cannot be tight. Exact colour identity is
 * established by `box`, which attributes a pixel to a layer only within a much
 * smaller distance than any two colours in the palette are apart; this is the
 * looser "the right layer is in this part of the frame" guard on top.
 */
function drift(reading: Reading): number {
	const [r, g, b] = reading.expect;
	return Math.hypot(reading.mean.r - r, reading.mean.g - g, reading.mean.b - b);
}

const DRIFT_LIMIT = 80;

function box(reading: Reading) {
	if (!reading.box) throw new Error(`${reading.name} painted nothing`);
	return reading.box;
}

function describeBox(reading: Reading): string {
	const b = reading.box;
	return b
		? `x${b.x.toFixed(3)} y${b.y.toFixed(3)} w${b.w.toFixed(3)} h${b.h.toFixed(3)}`
		: "nowhere in the frame";
}

test("every track type reaches the exported frame", async ({ page }) => {
	const frame = await render(page, PROJECT);

	for (const name of PAINTING) {
		const reading = zone(frame, name);
		// A layer wired to the wrong track type, or never composited at all,
		// leaves its colour nowhere in the frame.
		expect(reading.box, `${name} painted nothing`).not.toBeNull();
		expect(drift(reading), `${name} is the wrong colour`).toBeLessThan(
			DRIFT_LIMIT,
		);
	}
});

test("every track type lands where it was placed", async ({ page }) => {
	const frame = await render(page, PROJECT);

	for (const name of PAINTING) {
		const reading = zone(frame, name);
		const b = box(reading);
		// Centre rather than extent, so a layer that legitimately covers only
		// part of its probe — glyphs, a small shape — is still held to the spot
		// it was positioned at.
		expect(
			Math.abs(b.x + b.w / 2 - reading.expectCentre.x),
			`${name} is off-centre horizontally: ${describeBox(reading)}`,
		).toBeLessThan(0.02);
		expect(
			Math.abs(b.y + b.h / 2 - reading.expectCentre.y),
			`${name} is off-centre vertically: ${describeBox(reading)}`,
		).toBeLessThan(0.02);
	}
});

test("the background track paints behind everything else", async ({ page }) => {
	const painted = await render(page, PROJECT);
	const dropped = await render(page, { ...PROJECT, hide: ["background"] });

	// The backdrop is what every other layer is measured against, so it is
	// probed by its absence of ink, in a spot no other layer reaches. Hiding it
	// is what makes that meaningful: `renderFrame` clears to black, so without
	// the background track the same spot reads as fully inked instead.
	expect(zone(painted, "background").ink).toBeLessThan(0.01);
	expect(zone(dropped, "background").ink).toBeGreaterThan(0.99);
});

test("an object3d clip reaches the scene renderer", async ({ page }) => {
	const frame = await render(page, PROJECT);

	// object3d tracks are never iterated by the compositor — they are collected
	// through the scene they belong to. The provider's object count is the only
	// place that wiring is observable from outside.
	expect(frame.sceneCalls).toBe(1);
	expect(frame.sceneObjects).toBe(1);
	expect(frame.lottieCalls).toBe(1);
});

test("a hidden track drops out, and takes only itself with it", async ({
	page,
}) => {
	const frame = await render(page, { ...PROJECT, hide: ["graphics"] });

	// The negative control: without it, a test that asserts "everything painted"
	// still passes when a renderer ignores `hidden` and draws unconditionally.
	for (const name of ["shape", "sticker", "lottie", "svg"]) {
		expect(
			zone(frame, name).box,
			`${name} survived a hidden graphics track`,
		).toBeNull();
	}
	for (const name of ["video", "image", "presenter", "text", "captions"]) {
		expect(
			zone(frame, name).box,
			`hiding graphics also dropped ${name}`,
		).not.toBeNull();
	}
});

test("hiding the captions track drops the captions", async ({ page }) => {
	const frame = await render(page, { ...PROJECT, hide: ["captions"] });

	// Captions are not clips on the track — they live in `timeline.subtitles`
	// and the track only gates them, which is easy to wire one way and not the
	// other.
	expect(zone(frame, "captions").box).toBeNull();
	expect(zone(frame, "text").box).not.toBeNull();
});

test("an audio track changes nothing about the frame", async ({ page }) => {
	const withAudio = await render(page, PROJECT);
	const withoutAudio = await render(page, { ...PROJECT, hide: ["audio"] });

	for (const name of PAINTING) {
		expect(
			zone(withoutAudio, name).box,
			`${name} moved when the audio track was hidden`,
		).toEqual(zone(withAudio, name).box);
	}
});

test("a backdrop added before the other layers still sits behind them", async ({
	page,
}) => {
	// `editor_begin` adds its background colour before anything else exists,
	// which lands the track at the front of the draw order. It used to paint an
	// opaque plate over the entire video; the renderer now pins a background
	// track to the back wherever it sits in the list.
	const frame = await render(page, { ...PROJECT, backgroundFirst: true });

	for (const name of PAINTING) {
		const reading = zone(frame, name);
		expect(
			reading.box,
			`${name} is hidden behind the backdrop: ${describeBox(reading)}`,
		).not.toBeNull();
	}
});

// ── The same timeline, through each real export ─────────────────────────
//
// Everything above goes through `exportFrame`. The encoders share
// `renderFrame` with it, so in principle a layer in the still is a layer in
// the file — but the encoders own their own sizing, their own frame loop and
// a colour pipeline a still never touches, so "in principle" is the part
// worth checking. These run the real generators and read the layers back out
// of the encoded bytes.

test("a GIF carries every track type", async ({ page }) => {
	const gif = await exportAs(page, "gif", PROJECT);

	expect(gif.ok, gif.error ?? "").toBe(true);
	expect(gif.mime).toBe("image/gif");
	expect(gif.bytes).toBeGreaterThan(1000);

	for (const name of PAINTING) {
		const reading = exported(gif, name);
		expect(reading.box, `${name} is missing from the GIF`).not.toBeNull();
		const b = box(reading);
		expect(
			Math.abs(b.x + b.w / 2 - reading.expectCentre.x),
			`${name} is misplaced in the GIF: ${describeBox(reading)}`,
		).toBeLessThan(0.02);
		expect(
			Math.abs(b.y + b.h / 2 - reading.expectCentre.y),
			`${name} is misplaced in the GIF: ${describeBox(reading)}`,
		).toBeLessThan(0.02);
	}
});

test("an MP4 carries every track type", async ({ page }) => {
	const mp4 = await exportAs(page, "video", PROJECT);

	expect(mp4.ok, mp4.error ?? "").toBe(true);
	expect(mp4.mime).toBe("video/mp4");
	expect(mp4.bytes).toBeGreaterThan(1000);

	for (const name of PAINTING) {
		const reading = exported(mp4, name);
		expect(reading.box, `${name} is missing from the MP4`).not.toBeNull();
		const b = box(reading);
		expect(
			Math.abs(b.x + b.w / 2 - reading.expectCentre.x),
			`${name} is misplaced in the MP4: ${describeBox(reading)}`,
		).toBeLessThan(0.02);
		expect(
			Math.abs(b.y + b.h / 2 - reading.expectCentre.y),
			`${name} is misplaced in the MP4: ${describeBox(reading)}`,
		).toBeLessThan(0.02);
	}
});

test("the still, the GIF and the MP4 agree on the layout", async ({ page }) => {
	const still = await render(page, PROJECT);
	const gif = await exportAs(page, "gif", PROJECT);
	const mp4 = await exportAs(page, "video", PROJECT);

	// The three exports are only as consistent as the code they share. Holding
	// them against each other catches an encoder that resizes or reframes on
	// its own, which each one passing its own placement check would not.
	for (const name of PAINTING) {
		const reference = box(zone(still, name));
		for (const [label, result] of [
			["GIF", gif],
			["MP4", mp4],
		] as const) {
			const got = box(exported(result, name));
			for (const axis of ["x", "y", "w", "h"] as const) {
				expect(
					Math.abs(got[axis] - reference[axis]),
					`${name}.${axis} differs between the still and the ${label}`,
				).toBeLessThan(0.03);
			}
		}
	}
});

test("an audio export covers the whole timeline", async ({ page }) => {
	const audio = await exportAs(page, "audio", PROJECT);

	expect(audio.ok, audio.error ?? "").toBe(true);
	expect(audio.mime).toBe("audio/wav");
	expect(audio.frame).toBeNull();

	// 10s at 48kHz, stereo, 16-bit, plus the 44-byte header. Exact, so this
	// fails if the export covers the wrong span rather than merely producing
	// a plausible-looking file.
	expect(audio.bytes).toBe(44 + 10 * 48000 * 2 * 2);
});

/**
 * Down, up, and past the project — the last being the case the source-upscale
 * work made routine, where a 1080p timeline is exported at 4K.
 */
const SIZES = [
	{ label: "half", outWidth: 540, outHeight: 960 },
	{ label: "1.33x", outWidth: 1440, outHeight: 2560 },
	{ label: "4K", outWidth: 2160, outHeight: 3840 },
] as const;

for (const { label, outWidth, outHeight } of SIZES) {
	test(`every layer holds its place at a ${label} export`, async ({ page }) => {
		const reference = await render(page, PROJECT);
		const scaled = await render(page, { ...PROJECT, outWidth, outHeight });

		expect(scaled.width).toBe(outWidth);
		expect(scaled.height).toBe(outHeight);

		for (const name of PAINTING) {
			const a = zone(reference, name);
			const b = zone(scaled, name);

			expect(
				b.box,
				`${name} vanished at ${outWidth}x${outHeight}`,
			).not.toBeNull();
			expect(
				drift(b),
				`${name} changed colour at ${outWidth}x${outHeight}`,
			).toBeLessThan(DRIFT_LIMIT);

			// Canvas fractions, so a layer that scaled with the canvas reads the
			// same box at every size. Media is the sharp end: its scale is a pure
			// multiplier over a contain-fit, so applying the size ratio to it
			// again zooms the picture by that ratio.
			const ref = box(a);
			const got = box(b);
			for (const axis of ["x", "y", "w", "h"] as const) {
				expect(
					Math.abs(got[axis] - ref[axis]),
					`${name}.${axis} moved between sizes: ${describeBox(
						a,
					)} at project size, ${describeBox(b)} at ${outWidth}x${outHeight}`,
				).toBeLessThan(0.01);
			}
		}
	});
}
