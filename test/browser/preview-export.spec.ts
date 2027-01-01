import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The preview shows what the export writes. Each test puts something on the
 * timeline of the real editor, and compares the pixels on the preview's canvas
 * with the frame the export makes at the same moment.
 */

// WebGPU, on the processor: the preview plays rows of plain footage with it wherever a browser has it.
test.use({ launchOptions: { args: ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"] } });

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "preview-export-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("preview-export"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

type Api = Window["__same"];

/** The mean difference over a block of 12 by 12 pixels, of 255, that is still the same picture. */
const SAME = 6;

/** The browser's warnings, in the report of a test that fails: on another machine nobody can look. */
const said: string[] = [];
test.beforeEach(({ page }) => {
	said.length = 0;
	page.on("console", (message) => {
		if (["warning", "error"].includes(message.type())) said.push(message.text().slice(0, 300));
	});
});
test.afterEach(async () => {
	if (test.info().status !== test.info().expectedStatus && said.length > 0) {
		await test.info().attach("what the browser said", { body: [...new Set(said)].slice(0, 20).join("\n"), contentType: "text/plain" });
	}
});

async function open(page: Page, width = 540, height = 960) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__same?.open)).toBe("function");
	await page.evaluate(([w, h]) => window.__same.open(w, h), [width, height] as const);

	/** Saves both pictures in the test's results when they differ. */
	const keep = async (name: string, frame: { worst: number; shown?: string; wanted?: string }) => {
		if (frame.worst <= SAME) return;
		for (const [side, picture] of [["preview", frame.shown], ["export", frame.wanted]] as const) {
			await writeFile(test.info().outputPath(`${name}-${side}.png`), Buffer.from((picture ?? "").split(",")[1] ?? "", "base64"));
		}
	};
	return {
		media: (spec: Parameters<Api["media"]>[0]) => page.evaluate((s) => window.__same.media(s), spec),
		graphic: (spec: Parameters<Api["graphic"]>[0], keys?: Parameters<Api["graphic"]>[1]) =>
			page.evaluate(([s, k]) => window.__same.graphic(s, k), [spec, keys] as const),
		particles: (config: Parameters<Api["particles"]>[0]) => page.evaluate((c) => window.__same.particles(c), config),
		adjustment: (from?: number) => page.evaluate((t) => window.__same.adjustment(t), from),
		caption: (text: string, padding?: number) => page.evaluate(([c, p]) => window.__same.caption(c, p), [text, padding] as const),
		pixel: (x: number, y: number) => page.evaluate(([a, b]) => window.__same.pixel(a, b), [x, y] as const),
		drawn: () => page.evaluate(() => window.__same.drawn()),
		detail: (time: number) => page.evaluate((t) => window.__same.detail(t), time),
		/** The preview shows the export's frame at these seconds of the timeline. */
		same: async (times: number[], options: { scale?: number } = {}, limit = SAME) => {
			for (const time of times) {
				const frame = await page.evaluate(([t, o]) => window.__same.compare(t, { ...o, pictures: true }), [time, options] as const);
				await keep(`at-${time}${options.scale ? `-times-${options.scale}` : ""}`, frame);
				expect.soft(frame.worst, `the preview at ${time} s, worst at ${frame.at}`).toBeLessThanOrEqual(limit);
			}
		},
		/** The same while it plays, from a second on which nothing moves, started `lead` seconds before it. */
		samePlaying: async (time: number, { limit = SAME, lead = 0, always = false } = {}) => {
			const frame = await page.evaluate(([t, o]) => window.__same.comparePlaying(t, { ...o, pictures: true }), [time, { lead, always }] as const);
			await keep(`playing-${time}`, frame);
			expect(frame.moved, "it plays").toBe(true);
			expect.soft(frame.worst, `the preview playing from ${time} s, worst at ${frame.at}`).toBeLessThanOrEqual(limit);
		},
	};
}

/** Wide footage on a tall canvas, with more pixels than the canvas is wide. */
const WIDE: [number, number] = [1280, 720];
/** The part of it that has the canvas's shape, somewhere that is not its middle. */
const TALL_PART = { x: 0.2, y: 0, width: 0.31640625, height: 1 };
/** A backdrop that shows what lies over it. */
const BACKDROP: Parameters<Api["media"]>[0] = { kind: "still", size: [540, 960] };

test.describe("a cropped or filled picture", () => {
	test("a reframe that keeps the whole picture has its blurred fill", async ({ page }) => {
		const { media, same, samePlaying, pixel } = await open(page);
		await media({ kind: "footage", size: WIDE, transform: { crop: { x: 0, y: 0, width: 1, height: 1 }, cropFillMode: "blur" } });
		await same([1]);
		// The bar above the picture is not black.
		expect(Math.max(...(await pixel(270, 40)))).toBeGreaterThan(60);
		// An export at another size blurs in proportion.
		await same([1], { scale: 2 });
		await samePlaying(1);
	});

	test("a reframe has all the detail of its footage, in the export as in the preview", async ({ page }) => {
		const { media, detail } = await open(page);
		await media({ kind: "footage", size: WIDE, stripes: 4, transform: { crop: TALL_PART } });
		const { steps, off } = await detail(1);
		expect(steps, "the preview shows the stripes").toBeGreaterThan(30);
		// Made as small as the canvas is wide first, they run into each other.
		expect(off).toBeLessThan(12);
	});

	test("a crop of the canvas's shape has the fill chosen for it where it is made smaller or moved", async ({ page }) => {
		const { media, same, samePlaying, pixel } = await open(page);
		await media({ kind: "footage", size: WIDE, transform: { crop: TALL_PART, cropFillMode: "blur", scale: { x: 0.8, y: 0.8 } } });
		await same([1]);
		expect(Math.max(...(await pixel(12, 480)))).toBeGreaterThan(60);
		await samePlaying(1);
		await media({
			kind: "footage",
			size: WIDE,
			transform: { crop: TALL_PART, backgroundFill: "color", backgroundFillColor: "#20a060", position: { x: 0, y: 200 } },
		});
		await same([1]);
		expect(await pixel(270, 40)).toEqual([0x20, 0xa0, 0x60]);
		await samePlaying(1);
	});

	test("a crop has the colour chosen behind it", async ({ page }) => {
		const { media, same, pixel } = await open(page);
		await media({
			kind: "footage",
			size: WIDE,
			transform: { crop: { x: 0.1, y: 0, width: 0.8, height: 1 }, backgroundFill: "color", backgroundFillColor: "#20a060" },
		});
		await same([1]);
		expect(await pixel(270, 40)).toEqual([0x20, 0xa0, 0x60]);
	});

	test("a crop that was moved, sized and turned stays there, over what is beneath it", async ({ page }) => {
		const { media, same, samePlaying, pixel } = await open(page);
		await media(BACKDROP);
		await same([1]);
		const under = await pixel(20, 900);
		await media({
			kind: "footage",
			size: WIDE,
			transform: { crop: { x: 0.3, y: 0, width: 0.5, height: 1 }, position: { x: 90, y: -200 }, scale: { x: 0.5, y: 0.5 }, rotation: 10 },
		});
		await same([1]);
		await same([1], { scale: 2 });
		// No fill over the backdrop.
		expect(await pixel(20, 900)).toEqual(under);
		await samePlaying(1);
	});

	test("a reframe follows its keyframes", async ({ page }) => {
		const { media, same } = await open(page);
		await media({
			kind: "footage",
			size: WIDE,
			transform: { crop: { x: 0, y: 0, width: 0.316, height: 1 } },
			keys: [
				[0, "crop.x", 0],
				[4, "crop.x", 0.68],
			],
		});
		await same([0.5, 2, 3.5]);
	});

	test("a zoomed-out clip keeps the fill behind it while it moves", async ({ page }) => {
		const { media, same } = await open(page);
		await media({
			kind: "footage",
			size: WIDE,
			transform: { scale: { x: 0.75, y: 0.75 }, backgroundFill: "blur" },
			keys: [
				[0, "position.y", -200],
				[4, "position.y", 200],
			],
		});
		await same([0.5, 3]);
	});

	test("rounded corners are cut in both", async ({ page }) => {
		const { media, same } = await open(page);
		await media({ kind: "still", size: [400, 400], transform: { scale: { x: 0.8, y: 0.8 }, borderRadius: 90 } });
		await same([1]);
		await same([1], { scale: 2 });
	});

	test("two videos play as they are exported: a cropped one over a zoomed one", async ({ page }) => {
		const { media, same, samePlaying } = await open(page);
		await media({ kind: "footage", size: WIDE, transform: { crop: { x: 0.342, y: 0, width: 0.316, height: 1 } } });
		await media({
			kind: "footage",
			size: [360, 640],
			transform: { crop: { x: 0, y: 0.2, width: 1, height: 0.5625 }, position: { x: 100, y: 250 }, scale: { x: 0.4, y: 0.4 }, borderRadius: 60 },
		});
		await same([1]);
		await samePlaying(1);
	});
});

const TILT = { rotate3d: { x: 40, y: 55, z: 12 }, perspective: 900 };
const RING = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect x="10" y="10" width="180" height="180" fill="#3060ff" stroke="#ffffff" stroke-width="16"/><circle cx="70" cy="70" r="30" fill="#ffd000"/></svg>';
/** One of each graphic and a title, somewhere that is not the middle. */
const GRAPHICS = [
	{ kind: "shape", with: { style: { fill: { type: "solid", color: "#ff8800", opacity: 1 }, stroke: { color: "#ffffff", width: 12, opacity: 1 } } } },
	{ kind: "svg", svg: RING, with: {} },
	{ kind: "sticker", size: [200, 200], with: {} },
	{ kind: "text", text: "Tilt", with: {} },
] as const;
const PLACED = { position: { x: 0.4, y: 0.35 }, scale: { x: 1.6, y: 1.6 }, rotation: 15, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };

for (const item of GRAPHICS) {
	const name = item.kind === "text" ? "a title" : `a ${item.kind}`;

	test.describe(name, () => {
		const make = (more: object, transform: object = {}) =>
			({ ...item, with: { ...item.with, ...more, transform: { ...PLACED, ...transform } } }) as unknown as Parameters<Api["graphic"]>[0];

		test("is tilted where it stands", async ({ page }) => {
			const { graphic, same } = await open(page);
			await graphic(make({}, TILT));
			await same([1]);
			// Letters are drawn a little heavier at a smaller size.
			await same([1], { scale: 2 }, item.kind === "text" ? 20 : SAME);
		});

		test("keeps its tilt while it grows", async ({ page }) => {
			const growing: Parameters<Api["graphic"]>[1] = [
				[0, "scale.x", 0.8],
				[4, "scale.x", 1.6],
				[0, "scale.y", 0.8],
				[4, "scale.y", 1.6],
			];
			const flat = await open(page);
			await flat.graphic(make({}), growing);
			await flat.same([1, 3]);
			const whole = await flat.drawn();

			const { graphic, same, drawn } = await open(page);
			await graphic(make({}, TILT), growing);
			await same([1, 3]);
			// Turned by 40 and 55 degrees it covers less than half of what it covers flat.
			expect((await drawn()) / whole).toBeLessThan(0.7);
		});

		test("blends with the picture beneath it", async ({ page }) => {
			const { media, graphic, same, samePlaying } = await open(page);
			// The preview enlarges an SVG's picture, and "difference" turns its softer edge dark.
			const limit = item.kind === "svg" ? 12 : SAME;
			await media({ kind: "footage", size: [540, 960] });
			await graphic(make({ blendMode: "difference" }, { scale: { x: 2, y: 2 } }));
			await same([1], {}, limit);
			await samePlaying(1, { limit });
			// A second row of footage, which takes the playback with more than one row.
			await media({ kind: "footage", size: [360, 360], transform: { position: { x: 0, y: 300 }, scale: { x: 0.4, y: 0.4 } } });
			await graphic(make({ blendMode: "multiply", blendOpacity: 60 }, { position: { x: 0.5, y: 0.7 }, opacity: 0.8 }));
			await same([1], {}, limit);
			await samePlaying(1, { limit });
		});
	});
}

test("a picture in a round frame has no corners sticking out of it", async ({ page }) => {
	const { media, pixel, same, samePlaying } = await open(page);
	await media({ kind: "still", size: [540, 960], color: "#2040d0" });
	// As a graphic places them (editor/motion/apply-motion.ts): a circle that comes in from half its size, and a rounded box.
	const grows: Array<[number, string, number]> = [[0, "scale.x", 0.5], [0, "scale.y", 0.5], [0.5, "scale.x", 1], [0.5, "scale.y", 1]];
	await media({ kind: "still", size: [800, 400], keys: grows, transform: { fitBox: { x: 0.25, y: 0.1, w: 0.5, h: 0.28125 }, fitMode: "cover", borderRadius: 135 } });
	await media({ kind: "footage", size: [320, 240], transform: { fitBox: { x: 0.1, y: 0.55, w: 0.8, h: 0.3 }, fitMode: "cover", borderRadius: 60 } });
	// At first it is a circle of half the size, not the wide picture cut at the circle it grows into.
	for (const [time, x, y] of [[0, 140, 168], [0, 160, 231], [1, 140, 101], [1, 58, 532]]) {
		await same([time]);
		expect(await pixel(x, y), `what is behind shows at the corner, at ${time} s`).toEqual([32, 64, 208]);
	}
	await same([1], { scale: 2 });
	await samePlaying(1);
});

test("a picture that flies in is where its frame is, in the export as in the preview", async ({ page }) => {
	const { media, pixel, same } = await open(page);
	await media({ kind: "still", size: [540, 960], color: "#2040d0" });
	// As a graphic's springy entrance keys it: past its place, then back.
	await media({
		kind: "still",
		size: [200, 200],
		color: "#ffe000",
		keys: [[0, "position.x", -400, "easeOutBack"], [1, "position.x", 0], [0, "opacity", 0, "easeOutBack"], [1, "opacity", 1]],
		transform: { fitBox: { x: 0.35, y: 0.4, w: 0.3, h: 0.17 }, fitMode: "cover" },
	});
	await same([0.3, 0.5, 0.7, 1, 2]);
	expect(await pixel(270, 465), "it has come to rest").toEqual([255, 224, 0]);
});

test("a still zooms towards a corner without leaving its box", async ({ page }) => {
	const { media, pixel, same } = await open(page);
	await media({ kind: "still", size: [540, 960], color: "#2040d0" });
	// As the "Zoom still" graphic keys it (editor/motion/insert-graphic.ts).
	const zoom = (property: string, from: number, to: number): Array<[number, string, number]> => [[0, property, from], [4, property, to]];
	await media({
		kind: "still",
		size: [800, 600],
		color: "#ffe000",
		keys: [...zoom("crop.x", 0, 0.05), ...zoom("crop.y", 0, 0.05), ...zoom("crop.width", 1, 0.8), ...zoom("crop.height", 1, 0.8)],
		transform: { crop: { x: 0, y: 0, width: 1, height: 1 }, fitBox: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 }, fitMode: "cover" },
	});
	for (const time of [0, 2, 4]) {
		await same([time]);
		for (const [x, y, color] of [[50, 90, "behind"], [490, 486, "behind"], [58, 100, "picture"], [482, 476, "picture"]] as const) {
			expect(await pixel(x, y), `at ${x}, ${y} after ${time} s`).toEqual(color === "behind" ? [32, 64, 208] : [255, 224, 0]);
		}
	}
	await media({
		kind: "still",
		size: [800, 600],
		keys: [...zoom("crop.x", 0, 0.05), ...zoom("crop.y", 0, 0.05), ...zoom("crop.width", 1, 0.8), ...zoom("crop.height", 1, 0.8)],
		transform: { crop: { x: 0, y: 0, width: 1, height: 1 }, fitBox: { x: 0.1, y: 0.5, w: 0.8, h: 0.4 }, fitMode: "cover", borderRadius: 40 },
	});
	await same([0, 2, 4]);
});

test("what lies over a rounded card plays whole where it reaches beyond the card", async ({ page }) => {
	const { media, graphic, same, samePlaying } = await open(page);
	await media({ kind: "footage", size: [540, 960] });
	const card = { ...PLACED, position: { x: 0.5, y: 0.4 }, scale: { x: 2, y: 2 } };
	const painted = (color: string, cornerRadius?: number) =>
		({ fill: { type: "solid", color, opacity: 1 }, stroke: { color: "#203040", width: 8, opacity: 1 }, cornerRadius }) as never;
	await graphic({ kind: "shape", with: { transform: card, style: painted("#ffffff", 40) } });
	await media({ kind: "footage", size: [360, 360], transform: { position: { x: 60, y: 60 }, scale: { x: 0.5, y: 0.5 } } });
	await graphic({ kind: "shape", with: { transform: { ...card, position: { x: 0.2, y: 0.8 } }, style: painted("#00c0ff") } });
	await graphic({ kind: "text", text: "Wider than its card", with: { transform: { ...card, scale: { x: 1, y: 1 } } } });
	await same([1]);
	await samePlaying(1);
});

test("every kind of shape is drawn as it is exported", async ({ page }) => {
	const { graphic, same } = await open(page, 960, 540);
	const at = (x: number, y: number) => ({ position: { x, y }, scale: { x: 2, y: 2 }, rotation: 20 }) as never;
	await graphic({ kind: "shape", shape: "arrow", with: { transform: at(0.2, 0.25) } });
	await graphic({ kind: "shape", shape: "star", with: { transform: at(0.5, 0.25) } });
	await graphic({ kind: "shape", shape: "polygon", with: { transform: at(0.8, 0.25), points: [{ x: 0.5, y: 0 }, { x: 1, y: 0.4 }, { x: 0.8, y: 1 }, { x: 0.2, y: 1 }, { x: 0, y: 0.4 }] } });
	const gradient = { type: "linear", angle: 0, stops: [{ offset: 0, color: "#ff0000" }, { offset: 1, color: "#0000ff" }] };
	await graphic({ kind: "shape", with: { transform: at(0.2, 0.75), style: { fill: { type: "gradient", gradient, opacity: 1 }, stroke: { color: "#ffffff", width: 0, opacity: 1 } } as never } });
	await graphic({ kind: "shape", shape: "triangle", with: { transform: at(0.5, 0.75), style: { fill: { type: "solid", color: "#20a060", opacity: 0.5 }, stroke: { color: "#ffffff", width: 4, opacity: 1 } } as never } });
	await graphic({ kind: "shape", shape: "circle", with: { transform: at(0.8, 0.75) } });
	await same([1]);
});

test("a caption's box is as high as it is exported, whatever its margin", async ({ page }) => {
	const { media, caption, same } = await open(page);
	await media(BACKDROP);
	for (const padding of [0, 12, 40]) {
		await caption("In a box", padding);
		await same([1]);
	}
});

test("an adjustment layer changes the picture while it plays too", async ({ page }) => {
	const { media, adjustment, same, samePlaying, pixel } = await open(page);
	await media({ kind: "footage", size: [540, 960] });
	await same([1]);
	// The yellow mark turns grey.
	const blueOff = async () => { const [r, , b] = await pixel(360, 300); return r - b; };
	expect(await blueOff()).toBeGreaterThan(150);
	await adjustment();
	await same([2]);
	expect(await blueOff(), "the layer changes the picture").toBeLessThan(30);
	// Each picture made for it is as large as the canvas: none may be left open.
	await page.evaluate(() => {
		const count = { made: 0, closed: 0 };
		const make = window.createImageBitmap;
		const close = ImageBitmap.prototype.close;
		Object.assign(window, { __pictures: count });
		window.createImageBitmap = (async (...args: Parameters<typeof make>) => {
			count.made++;
			return make(...args);
		}) as typeof make;
		ImageBitmap.prototype.close = function () {
			if (this.width) count.closed++;
			close.call(this);
		};
	});
	await samePlaying(1);
	const { made, closed } = await page.evaluate(() => (window as unknown as { __pictures: { made: number; closed: number } }).__pictures);
	expect(made, "pictures made while playing").toBeGreaterThan(10);
	expect(made - closed, "pictures left open").toBeLessThan(10);
});

test("a clip that goes on after its file has ended holds the last picture", async ({ page }) => {
	const { media, same } = await open(page);
	await media({ kind: "footage", size: [540, 960], clip: { inPoint: 5, outPoint: 13 } });
	await same([1, 4, 6]);
});

test("an outline is as wide on a canvas of any size", async ({ page }) => {
	for (const [width, height] of [
		[540, 960],
		[1280, 720],
	]) {
		const { graphic, same } = await open(page, width, height);
		await graphic({
			kind: "shape",
			with: {
				transform: { ...PLACED, scale: { x: 2, y: 2 } },
				style: { fill: { type: "none", opacity: 1 }, stroke: { color: "#ffffff", width: 14, opacity: 1 } },
			},
		});
		await same([1]);
	}
});

test("a wide card's round corners and even outline stay so while it is tilted", async ({ page }) => {
	const { graphic, same } = await open(page);
	await graphic({
		kind: "shape",
		with: {
			transform: { ...PLACED, scale: { x: 3, y: 1.2 }, ...TILT },
			style: {
				fill: { type: "solid", color: "#ff8800", opacity: 1 },
				stroke: { color: "#ffffff", width: 14, opacity: 1, even: true },
				cornerRadius: 40,
			},
		},
	});
	await same([1]);
	await same([1], { scale: 2 });
});

test("footage blends with the row beneath it, and is tilted as it is exported", async ({ page }) => {
	const { media, same, samePlaying } = await open(page);
	await media({ kind: "footage", size: [540, 960] });
	await media({ kind: "footage", size: WIDE, clip: { blendMode: "difference", blendOpacity: 70 }, transform: { scale: { x: 0.9, y: 0.9 } } });
	await same([1]);
	await samePlaying(1);
	await media({ kind: "still", size: [300, 300], clip: { blendMode: "screen" }, transform: { ...TILT, position: { x: -60, y: 260 }, scale: { x: 0.5, y: 0.5 } } });
	await same([1]);
	await same([1], { scale: 2 });
	await samePlaying(1);
});

test("tilted footage is as large as it is exported, whatever size its frames were decoded at", async ({ page }) => {
	const { media, same, samePlaying } = await open(page);
	await media({ kind: "footage", size: [1280, 720], transform: { ...TILT, scale: { x: 1.2, y: 1.2 } } });
	await same([1]);
	await same([1], { scale: 2 });
	await samePlaying(1);
	await media({ kind: "footage", size: WIDE, transform: { ...TILT, position: { x: 0, y: 300 } } });
	await same([1]);
	await samePlaying(1);
});

test("footage on two rows plays at the canvas's size after that changed", async ({ page }) => {
	const { media, samePlaying } = await open(page);
	await page.evaluate(() => window.__same.open(960, 540));
	for (let row = 0; row < 2; row++) await media({ kind: "footage", size: [960, 540] });
	await samePlaying(1);
});

test("a frame the GPU cannot draw all of is drawn without it", async ({ page }) => {
	const { media, graphic, samePlaying } = await open(page);
	for (let row = 0; row < 2; row++) await media({ kind: "footage", size: [540, 960] });
	await graphic({ kind: "shape", with: { style: { stroke: { color: "#ffffff", width: 14, opacity: 1 } } as never } });
	await graphic({ kind: "text", text: "On top", with: {} });
	const given = () => page.evaluate(() => window.__same.given());
	// Four pictures a frame. Where every second frame fails, it looks like those in between.
	await page.evaluate(() => window.__same.spoilGpu(8));
	await samePlaying(1, { always: true });
	expect(await given(), "it is asked again after a frame that went well").toBeGreaterThan(12);
	// Where all of them fail, it is not asked any more after three.
	await page.evaluate(() => window.__same.spoilGpu(4));
	await samePlaying(1);
	expect(await given()).toBeLessThanOrEqual(12);
});

test("footage that begins a little after 0 is there from the start, beneath another row", async ({ page }) => {
	const { media } = await open(page);
	await media({ kind: "footage", size: [540, 960], late: 0.4 });
	await media({ kind: "footage", size: [540, 960], transform: { scale: { x: 0.4, y: 0.4 } } });
	const { at, shown, black } = await page.evaluate(() => window.__same.fromTheStart());
	expect(at, "it plays").toBeGreaterThan(0.8);
	expect(black, `black pictures of ${shown}`).toBe(0);
});

test("a clip that has to catch up while it plays keeps its last picture", async ({ page }) => {
	const { media } = await open(page);
	await media({ kind: "footage", size: [540, 960] });
	const { at, shown, black } = await page.evaluate(() => window.__same.catchUp());
	expect(at, "it plays").toBeGreaterThan(1.5);
	expect(black, `black pictures of ${shown}`).toBe(0);
});

test("a picture that is still being decoded when playback stops is not shown any more", async ({ page }) => {
	const { media, graphic } = await open(page);
	for (let row = 0; row < 2; row++) await media({ kind: "footage", size: [540, 960] });
	// Drawn without the footage, it was black but for this.
	await graphic({ kind: "shape", with: {} });
	const { at, shown, black, movedOn } = await page.evaluate(() => window.__same.stopWhileDecoding());
	expect(at, "it plays").toBeGreaterThan(1.3);
	expect(black, `pictures without the footage, of ${shown}`).toBe(0);
	expect(movedOn, "the playhead stays").toBe(0);
});

for (const rows of [1, 2]) {
	const on = rows === 1 ? "one row" : "two rows";
	test(`playback of ${on} that is stopped while it gets ready does not start`, async ({ page }) => {
		const { media } = await open(page);
		for (let row = 0; row < rows; row++) await media({ kind: "footage", size: [540, 960] });
		await media({ kind: "sound", size: [0, 0] });
		expect(await page.evaluate(() => window.__same.stopWhileStarting())).toEqual({ running: false, sounds: 0 });
	});

	test(`a save while ${on} play does not start the playback anew`, async ({ page }) => {
		const { media, graphic } = await open(page);
		for (let row = 0; row < rows; row++) await media({ kind: "footage", size: [540, 960] });
		await graphic({ kind: "text", text: "{{ TITLE }}", with: {} });
		const { shown, black, restarts } = await page.evaluate(() => window.__same.saveWhilePlaying());
		expect(restarts).toBe(0);
		expect(black, `black pictures of ${shown}`).toBe(0);
	});
}

test.describe("particles", () => {
	test("have their own size, colour and place", async ({ page }) => {
		const { media, particles, same, pixel } = await open(page);
		await media({ kind: "still", size: [540, 960], color: "#101010" });
		await particles({ size: { min: 40, max: 40 }, colors: ["#ff4000"], wind: { x: 120, y: 0, z: 0 }, gravity: 220 });
		// A still in mid-life, a step back and a jump.
		await same([3, 1, 5]);
		await same([3], { scale: 2 });
		await particles({ size: { min: 40, max: 40 }, colors: ["#ff4000"] });
		await same([3]);
		expect(await pixel(270 + 16, 480)).toEqual([0xff, 0x40, 0x00]);
	});

	for (const rows of [1, 2]) {
		test(`play on where ${rows === 1 ? "the footage ends" : "footage on two rows ends"}, over silence and over sound`, async ({ page }) => {
			const { media, particles, same, samePlaying } = await open(page);
			const clip = { duration: 2, outPoint: 2 };
			await media({ kind: "footage", size: [540, 960], clip });
			if (rows === 2) await media({ kind: "footage", size: [360, 360], clip, transform: { scale: { x: 0.4, y: 0.4 } } });
			// Something later on, as the timeline ends with its last clip.
			await media({ kind: "still", size: [100, 100], clip: { startTime: 7, duration: 1, outPoint: 1 } });
			await particles({ size: { min: 160, max: 160 }, colors: ["#ff4000"] });
			await same([1, 4]);
			await samePlaying(4);
			await samePlaying(3, { lead: 1.5 });
			await media({ kind: "sound", size: [0, 0] });
			await same([4]);
			await samePlaying(4);
			await samePlaying(3, { lead: 1.5 });
		});
	}

	test("lie below the captions, paused and playing", async ({ page }) => {
		const { media, particles, caption, same, samePlaying } = await open(page);
		await media({ kind: "footage", size: [540, 960] });
		await particles({ size: { min: 160, max: 160 }, colors: ["#ff4000"] });
		await caption("In front");
		await same([3]);
		await samePlaying(3);
		await media({ kind: "footage", size: [360, 360], transform: { position: { x: 0, y: 350 }, scale: { x: 0.3, y: 0.3 } } });
		await samePlaying(3);
	});
});
