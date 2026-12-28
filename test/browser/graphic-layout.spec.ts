import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * An inserted graphic's text stays inside its box: big words ran off both sides of a vertical video,
 * and a long quote was one line. And changing how a graphic moves leaves it what it is: each part of
 * a lower third stays in its place in the plate, a progress bar still fills, and its sound plays
 * once. Every part used to land in the middle of the same resting place. The moving item of a cycle sat
 * in the top left corner, and a progress bar filled from its middle.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "graphic-layout-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("graphic-layout"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

/** A fifth of a second of silence. */
function wav(): Buffer {
	const samples = 1600;
	const b = Buffer.alloc(44 + samples * 2);
	b.write("RIFF", 0);
	b.writeUInt32LE(36 + samples * 2, 4);
	b.write("WAVEfmt ", 8);
	b.writeUInt32LE(16, 16);
	b.writeUInt16LE(1, 20);
	b.writeUInt16LE(1, 22);
	b.writeUInt32LE(8000, 24);
	b.writeUInt32LE(16000, 28);
	b.writeUInt16LE(2, 32);
	b.writeUInt16LE(16, 34);
	b.write("data", 36);
	b.writeUInt32LE(samples * 2, 40);
	return b;
}

/** The page with the app's own Inter on it, so a text is as wide as in the app. */
async function open(page: Page) {
	await gotoHarness(page);
	await page.route("**/sfx/*.wav", (route) => route.fulfill({ status: 200, contentType: "audio/wav", body: wav() }));
	const inter = readFileSync(path.join(import.meta.dirname, "../../public/fonts/inter.woff2")).toString("base64");
	await page.addStyleTag({ content: `@font-face{font-family:"Inter";src:url(data:font/woff2;base64,${inter}) format("woff2");font-weight:100 900}` });
	await page.evaluate(() => Promise.all(["500", "700", "900"].map((weight) => document.fonts.load(`${weight} 48px "Inter"`))));
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__graphicLayout?.insert)).toBe("function");
}

async function insert(page: Page, kind: string, values: Record<string, string>, size = [1920, 1080]) {
	await open(page);
	await page.evaluate(([k, v, w, h]) => window.__graphicLayout.insert(k as string, v as Record<string, string>, w as number, h as number), [kind, values, ...size]);
	return {
		layout: () => page.evaluate(() => window.__graphicLayout.layout()),
		look: (look: "clean" | "punchy" | "cinematic") => page.evaluate((l) => window.__graphicLayout.look(l), look),
		knob: (index: number, motion: Record<string, string>) => page.evaluate(([i, m]) => window.__graphicLayout.knob(i as number, m as Record<string, string>), [index, motion] as const),
	};
}

const NAME = { NAME: "Maria Lopez", ROLE: "Barista" };

for (const [ratio, size] of [["16:9", [1920, 1080]], ["9:16", [1080, 1920]]] as const) {
	test(`the parts of a lower third keep their places when the look changes, ${ratio}`, async ({ page }) => {
		const graphic = await insert(page, "lower_third", NAME, [...size]);
		const before = await graphic.layout();
		expect(before.map((p) => p.what)).toEqual(["shape", "shape", "Maria Lopez", "Barista"]);
		const sounds = await page.evaluate(() => window.__graphicLayout.sounds());
		expect(sounds).toBeGreaterThan(0);

		expect((await graphic.look("punchy")).recompiled).toBe(4);
		expect(await graphic.layout()).toEqual(before);
		expect(await page.evaluate(() => window.__graphicLayout.sounds()), "and its sound plays once").toBe(sounds);

		await page.evaluate(() => window.__graphicLayout.forgetZones());
		await graphic.look("cinematic");
		expect(await graphic.layout(), "a project saved before the zones were kept").toEqual(before);
	});
}

test("one undo takes a look back whole, and the next look draws and sounds each graphic once", async ({ page }) => {
	await open(page);
	const kinds = await page.evaluate(() => window.__graphicLayout.kinds());
	let heard = 0;
	for (const kind of kinds) {
		const [placed, changed, undone, redone, , again] = await page.evaluate(async (k) => {
			const { insert, knob, look, redo, timeline, undo } = window.__graphicLayout;
			await insert(k, {}, 1920, 1080);
			// A part with a sound of its own, beside those of its graphic: a new look plays that one its way.
			await knob(0, { sound: true });
			const states = [timeline()];
			for (const step of [() => look("punchy"), undo, redo, undo, () => look("cinematic")]) {
				await step();
				states.push(timeline());
			}
			return states;
		}, kind);
		expect(undone, `${kind}: undone`).toEqual(placed);
		expect(redone, `${kind}: redone`).toEqual(changed);
		for (const after of [changed, again]) {
			expect(after.sounds.length, `${kind} in ${after.look}: its sounds`).toBe(placed.sounds.length);
			expect(after.shapes.length, `${kind} in ${after.look}: its shapes and frames`).toBe(placed.shapes.length);
		}
		heard += placed.sounds.length;
	}
	expect(heard).toBeGreaterThan(kinds.length / 2);
});

test("drawing a graphic half-way in leaves it where it rests, and the next look too", async ({ page }) => {
	await open(page);
	const kinds = await page.evaluate(() => window.__graphicLayout.kinds());
	for (const kind of kinds) {
		const [placed, drawn, changed] = await page.evaluate(async (k) => {
			const { draw, insert, layout, look } = window.__graphicLayout;
			const places = () => layout().map(({ what, x, y }) => `${what} at ${x}, ${y}`);
			await insert(k, {}, 1920, 1080);
			const states = [places()];
			await draw(0.1);
			states.push(places());
			await look("punchy");
			return [...states, places()];
		}, kind);
		expect(drawn, `${kind}, drawn`).toEqual(placed);
		expect(changed, `${kind}, in another look`).toEqual(placed);
	}
});

test("the name starts at the left of its plate, beside the bar", async ({ page }) => {
	const graphic = await insert(page, "lower_third", NAME);
	const [, bar, name, role] = await graphic.layout();
	expect(name.x).toBeCloseTo(bar.x - 0.005 + 0.025, 3);
	expect(role.x).toBe(name.x);
	expect(name.heldAt[0], "where it is held is where it rests").toBe(name.x);
});

test("a plate has the outline its graphic gives it, or none", async ({ page }) => {
	await insert(page, "lower_third", NAME);
	expect(await page.evaluate(() => window.__graphicLayout.outlines())).toEqual([0, 0]);
	const callout = await page.evaluate(async () => {
		await window.__graphicLayout.insert("callout_box", { TEXT: "Open every day" }, 1920, 1080);
		return window.__graphicLayout.outlines();
	});
	expect(callout).toEqual([4]);
});

test("a slide's empty picture slot is a plain plate, without an outline", async ({ page }) => {
	await open(page);
	const slot = await page.evaluate(async () => {
		await window.__graphicLayout.insertSlide("media_frame", { TITLE: "Our kitchen" }, 1920, 1080);
		return window.__graphicLayout.allOutlines();
	});
	expect(slot).toEqual([0]);
});
for (const [kind, width] of [["callout_box", 4], ["url_bar", 3]] as const) {
	for (const [ratio, size] of [["16:9", [1920, 1080]], ["9:16", [1080, 1920]]] as const) {
		test(`the plate of a ${kind} has round corners and one outline, in the preview and in the exported video, ${ratio}`, async ({ page }) => {
			await insert(page, kind, {}, [...size]);
			const { previewed, exported } = await page.evaluate(() => window.__graphicLayout.plate(true));
			for (const [where, drawn] of [["the preview", previewed], ["the exported video", exported]] as const) {
				expect(Math.abs(drawn.side - width), `${where}: at the side, ${drawn.side}`).toBeLessThanOrEqual(1);
				expect(Math.abs(drawn.top - width), `${where}: at the top, ${drawn.top}`).toBeLessThanOrEqual(1);
				expect(drawn.corner[0], `${where}: a corner`).toBeGreaterThan(8);
				expect(Math.abs(drawn.corner[0] - drawn.corner[1]), `${where}: a round corner, ${drawn.corner}`).toBeLessThanOrEqual(1);
			}
			expect(exported.corner).toEqual(previewed.corner);
			// A shape somebody drew keeps the outline it has: stretched with it.
			const own = await page.evaluate(() => window.__graphicLayout.plate(false));
			expect(own.exported.side).toBeGreaterThan(width + 1);
			expect(own.exported).toEqual(own.previewed);
		});
	}
}

test("another entrance leaves a part in place; another resting place moves it", async ({ page }) => {
	const graphic = await insert(page, "lower_third", NAME);
	const before = await graphic.layout();
	await graphic.knob(2, { enter: "pop" });
	expect(await graphic.layout()).toEqual(before);
	await graphic.knob(2, { enter: "pop", rest: "top" });
	const after = await graphic.layout();
	expect(after[2].y).toBeLessThan(0.4);
	expect([after[0], after[1], after[3]]).toEqual([before[0], before[1], before[3]]);
});

for (const [ratio, size] of [["16:9", [1920, 1080]], ["9:16", [1080, 1920]]] as const) {
	test(`a progress bar fills from the left end of its faint track, in the preview and in the exported video, ${ratio}`, async ({ page }) => {
		const graphic = await insert(page, "progress_bar", {}, [...size]);
		for (const look of ["clean", "punchy"] as const) {
			await graphic.look(look);
			const [[track], bars] = await page.evaluate(async () => [await window.__graphicLayout.drawn(0, [2]), await window.__graphicLayout.drawn(1, [1, 2.5, 4.5])]);
			for (const where of ["previewed", "exported"] as const) {
				const { left, right, solid } = track[where];
				expect(solid, `${look}, ${where}: the track`).toBeCloseTo(0.25, 2);
				expect(Math.max(Math.abs(left - 0.06), Math.abs(right - 0.94)), `${look}, ${where}: the track from ${left} to ${right}`).toBeLessThan(0.002);
				// Empty for a quarter of a second, full a fifth of a second before its end.
				for (const [i, second] of [1, 2.5, 4.5].entries()) {
					const bar = bars[i][where];
					const what = `${look}, ${where} at ${second} s: from ${bar.left} to ${bar.right}`;
					expect(Math.abs(bar.left - left), what).toBeLessThan(0.003);
					expect(Math.abs(bar.right - left - ((right - left) * (second - 0.25)) / 4.8), what).toBeLessThan(0.003);
				}
			}
		}
	});

	test(`the moving item of a cycle goes from step to step, in the preview and in the exported video, ${ratio}`, async ({ page }) => {
		const graphic = await insert(page, "cycle", { ITEMS: "Plan\nFilm\nEdit" }, [...size]);
		for (const look of ["clean", "punchy"] as const) {
			await graphic.look(look);
			const [steps, item] = await page.evaluate(async () => {
				const { drawn, stops } = window.__graphicLayout;
				return [[...(await drawn(0, [3])), ...(await drawn(1, [3])), ...(await drawn(2, [3]))], await drawn(-1, stops(-1))];
			});
			expect(item.length, `${look}: once round`).toBe(4);
			for (const where of ["previewed", "exported"] as const) {
				const middle = (box: (typeof item)[number]) => [(box[where].left + box[where].right) / 2, (box[where].top + box[where].bottom) / 2];
				for (const [i, at] of item.entries()) {
					const [x, y] = middle(at);
					const [stepX, stepY] = middle(steps[i % 3]);
					const what = `${look}, ${where}: at ${x}, ${y} for step ${(i % 3) + 1} at ${stepX}, ${stepY}`;
					expect(Math.hypot(x - stepX, y - stepY), what).toBeLessThan(0.004);
				}
			}
		}
	});
}

const QUOTE = "The corner place is where the whole street meets before work, and nobody is ever in a hurry";

test("a graphic's words stay inside their box on a vertical video", async ({ page }) => {
	await open(page);
	const cases: Array<[kind: string, values: Record<string, string>]> = [
		["keyword_pop", { TEXT: "Flowers" }],
		["keyword_pop", { TEXT: "WOW" }],
		["quote_card", { QUOTE, ATTRIBUTION: "Maria Lopez" }],
		["chapter_card", { TITLE: "Congratulations", NUMBER: "3" }],
		["callout_box", { TEXT: "Open every day from seven in the morning", LABEL: "Hours" }],
	];
	for (const [kind, values] of cases) {
		const texts = await page.evaluate(async ([k, v]) => {
			await window.__graphicLayout.insert(k as string, v as Record<string, string>, 1080, 1920);
			return window.__graphicLayout.texts();
		}, [kind, values] as const);
		expect(texts.length, kind).toBeGreaterThan(0);
		for (const { text, left, right, top, bottom, zone } of texts) {
			const where = `${kind} "${text}" from ${left} to ${right}`;
			expect(left, where).toBeGreaterThanOrEqual((zone?.x ?? 0) - 0.005);
			expect(right, where).toBeLessThanOrEqual((zone?.x ?? 0) + (zone?.w ?? 1) + 0.005);
			expect(bottom - top, `${where}: its height`).toBeLessThanOrEqual((zone?.h ?? 1) + 0.005);
		}
		if (kind === "quote_card") expect(texts[0].lines, "a long quote wraps").toBeGreaterThan(1);
	}
});

test("a slide's text wraps in its column and starts at its left edge", async ({ page }) => {
	await open(page);
	for (const [width, height] of [[1920, 1080], [1080, 1080], [720, 1280]]) {
		const texts = await page.evaluate(async ([w, h]) => {
			await window.__graphicLayout.insertSlide("title_body", { TITLE: "Why the corner place works", BODY: "People come for the coffee and stay for the company, and the owners know every one of them by name." }, w, h);
			return window.__graphicLayout.texts();
		}, [width, height]);
		expect(texts.length).toBe(2);
		for (const { text, left, right, top, bottom, lines } of texts) {
			const where = `${width}x${height} "${text}" from ${left} to ${right}`;
			expect(left, where).toBeGreaterThanOrEqual(0.04);
			expect(right, where).toBeLessThanOrEqual(0.96);
			expect(top, where).toBeGreaterThanOrEqual(0);
			expect(bottom, where).toBeLessThanOrEqual(1);
			if (text.startsWith("People")) expect(lines, where).toBeGreaterThan(1);
		}
	}
});
