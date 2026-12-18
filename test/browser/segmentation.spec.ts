import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, servePublicAssets, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * Background removal, asserted against the real model in a real browser.
 *
 * The Node suite can only check the pure helpers and the wiring; it cannot tell
 * whether MediaPipe's WASM and `.tflite` actually load and produce a usable
 * mask. That distinction is the whole bug: the previous implementation had no
 * model at all, and its heuristic classified nearly every pixel of ordinary
 * footage as foreground — so "remove background" removed almost nothing while
 * reporting success. Only real pixels from a real session can catch a
 * regression back to that.
 */

const SIZE = 256;

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "segmentation-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("segmentation"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	// After gotoHarness: routes match in reverse registration order, so this must
	// be registered last to beat the harness catch-all.
	await servePublicAssets(page, "/lib");
	await addSpecBundle(page, bundle);
	await expect
		.poll(() =>
			page.evaluate(() => typeof window.__segTest?.createSegmentationProvider),
		)
		.toBe("function");
});

/** A flat mid-tone frame: no person, so a real segmenter should keep ~nothing. */
const FLAT_FRAME = `
	const canvas = new OffscreenCanvas(${SIZE}, ${SIZE});
	const ctx = canvas.getContext("2d");
	const gradient = ctx.createLinearGradient(0, 0, ${SIZE}, ${SIZE});
	gradient.addColorStop(0, "#2f6f9f");
	gradient.addColorStop(1, "#9f6f2f");
	ctx.fillStyle = gradient;
	ctx.fillRect(0, 0, ${SIZE}, ${SIZE});
	const frame = canvas.transferToImageBitmap();
`;

/** Share of mask pixels classed as foreground. */
function coverageOf(alpha: number[]): number {
	return alpha.filter((a) => a > 127).length / alpha.length;
}

test("the MediaPipe segmenter loads its vendored model and runs", async ({
	page,
}) => {
	const result = await page.evaluate(async (frameSrc) => {
		const { MediaPipeSegmentationProvider } = window.__segTest;
		const provider = new MediaPipeSegmentationProvider();
		try {
			await provider.initialize();
		} catch (err) {
			return { error: (err as Error).message };
		}

		const frame = await new Function(`${frameSrc}; return frame;`)();
		const mask = await provider.segment(frame, 0.5);
		provider.dispose();

		return {
			method: mask.method,
			width: mask.width,
			height: mask.height,
			alpha: Array.from(mask.alpha as Uint8ClampedArray),
		};
	}, FLAT_FRAME);

	expect(
		result.error,
		`segmenter failed to initialize: ${result.error}`,
	).toBeUndefined();
	expect(result.method).toBe("mediapipe");
	expect(result.width).toBeGreaterThan(0);
	expect(result.alpha!.length).toBe(result.width! * result.height!);

	// The core regression: on a frame with no subject, a real model keeps almost
	// nothing. The old heuristic kept the great majority of exactly this kind of
	// frame, which is why background removal appeared to do nothing.
	expect(coverageOf(result.alpha!)).toBeLessThan(0.2);
});

test("the heuristic keeps most of a subjectless frame, which is why it is only a fallback", async ({
	page,
}) => {
	const alpha = await page.evaluate(async (frameSrc) => {
		const { HeuristicSegmentationProvider } = window.__segTest;
		const provider = new HeuristicSegmentationProvider();
		await provider.initialize();
		const frame = await new Function(`${frameSrc}; return frame;`)();
		const mask = await provider.segment(frame, 0.5);
		provider.dispose();
		return Array.from(mask.alpha as Uint8ClampedArray);
	}, FLAT_FRAME);

	// Documents the fallback's actual behaviour, so the comparison above is a
	// measured difference between the two backends rather than an assumption.
	expect(coverageOf(alpha)).toBeGreaterThan(0.8);
});

test("the factory prefers the model, and concurrent callers share one session", async ({
	page,
}) => {
	const result = await page.evaluate(async () => {
		const { createSegmentationProvider, disposeSegmentationProvider } =
			window.__segTest;
		disposeSegmentationProvider();
		// Racing callers must not each build their own MediaPipe session; during
		// playback this is called once per frame.
		const providers = await Promise.all([
			createSegmentationProvider(),
			createSegmentationProvider(),
			createSegmentationProvider(),
		]);
		const name = providers[0].name;
		const shared = providers.every((p) => p === providers[0]);
		disposeSegmentationProvider();
		return { name, shared };
	});

	expect(result.name).toBe("mediapipe");
	expect(result.shared).toBe(true);
});

test("threshold changes how much of the frame survives", async ({ page }) => {
	// A person-shaped silhouette gives the segmenter something to find, so the
	// threshold sweep acts on a real confidence gradient rather than on noise.
	//
	// The thresholds are low because a flat drawn silhouette is not a photograph:
	// measured peak confidence on this shape is ~0.42, so a sweep through 0.9
	// would sit entirely above the signal and read as flat zero either way.
	const coverages = await page.evaluate(async (size) => {
		const { MediaPipeSegmentationProvider } = window.__segTest;
		const provider = new MediaPipeSegmentationProvider();
		await provider.initialize();

		const canvas = new OffscreenCanvas(size, size);
		const ctx = canvas.getContext("2d")!;
		ctx.fillStyle = "#101820";
		ctx.fillRect(0, 0, size, size);
		ctx.fillStyle = "#e8c39e";
		ctx.beginPath();
		ctx.arc(size / 2, size * 0.32, size * 0.16, 0, Math.PI * 2); // head
		ctx.fill();
		ctx.beginPath();
		ctx.ellipse(
			size / 2,
			size * 0.85,
			size * 0.28,
			size * 0.38,
			0,
			0,
			Math.PI * 2,
		); // torso
		ctx.fill();
		const frame = canvas.transferToImageBitmap();

		const out: Array<{ threshold: number; coverage: number }> = [];
		for (const threshold of [0.02, 0.1, 0.35]) {
			const mask = await provider.segment(frame, threshold);
			const alpha = mask.alpha as Uint8ClampedArray;
			let kept = 0;
			for (let i = 0; i < alpha.length; i++) if (alpha[i] > 127) kept++;
			out.push({ threshold, coverage: kept / alpha.length });
		}
		provider.dispose();
		return out;
	}, SIZE);

	// The model finds the subject at all: some of the frame survives a low
	// threshold. Without this the monotonicity check below would also pass on an
	// all-zero mask.
	expect(coverages[0].coverage).toBeGreaterThan(0);

	// Raising the threshold must never keep more. `threshold` used to be accepted
	// and discarded, which made this sweep completely flat.
	for (let i = 1; i < coverages.length; i++) {
		expect(coverages[i].coverage).toBeLessThanOrEqual(
			coverages[i - 1].coverage,
		);
	}
	expect(coverages[0].coverage).toBeGreaterThan(coverages[2].coverage);
});

test("the engine composites onto a solid colour at full frame resolution", async ({
	page,
}) => {
	// Exercises the whole engine path: segment small, upscale the mask, composite
	// at the frame's real size. Mask upscaling is where an off-by-half-texel or a
	// transposed dimension shows up.
	const result = await page.evaluate(async () => {
		const { BackgroundRemovalEngine } = window.__segTest;
		const engine = new BackgroundRemovalEngine();
		await engine.initialize();

		const W = 640;
		const H = 360;
		const canvas = new OffscreenCanvas(W, H);
		const ctx = canvas.getContext("2d")!;
		ctx.fillStyle = "#123456";
		ctx.fillRect(0, 0, W, H);
		const frame = canvas.transferToImageBitmap();

		engine.setSettings("clip-1", {
			enabled: true,
			mode: "color",
			backgroundColor: "#ff0000",
			edgeBlur: 0,
			threshold: 0.5,
		});

		const out = await engine.processFrame("clip-1", frame, W, H);
		const read = new OffscreenCanvas(out.width, out.height);
		const readCtx = read.getContext("2d")!;
		readCtx.drawImage(out, 0, 0);
		const { data } = readCtx.getImageData(0, 0, out.width, out.height);

		let red = 0;
		for (let i = 0; i < data.length; i += 4) {
			if (data[i] > 200 && data[i + 1] < 60 && data[i + 2] < 60) red++;
		}

		const method = engine.getLastMethod();
		engine.dispose();
		return {
			width: out.width,
			height: out.height,
			method,
			redShare: red / (data.length / 4),
		};
	});

	// The composite keeps the frame's dimensions, not the segmenter's 256x256.
	expect(result.width).toBe(640);
	expect(result.height).toBe(360);
	expect(result.method).toBe("mediapipe");
	// No subject in the frame, so the replacement colour should dominate. Under
	// the old heuristic this frame's saturated blue read as foreground and
	// survived, leaving no red at all.
	expect(result.redShare).toBeGreaterThan(0.8);
});

test("model assets are served same-origin, not from Google storage", async ({
	page,
}) => {
	// A datacenter fetch to storage.googleapis.com is exactly what fails on the
	// Salad worker, so the vendored copies must be the ones in use.
	const external: string[] = [];
	page.on("request", (req) => {
		const url = req.url();
		if (!url.startsWith(HARNESS_ORIGIN) && !url.startsWith("data:"))
			external.push(url);
	});

	await page.evaluate(async () => {
		const { MediaPipeSegmentationProvider } = window.__segTest;
		const provider = new MediaPipeSegmentationProvider();
		await provider.initialize();
		provider.dispose();
	});

	expect(external).toEqual([]);
});
