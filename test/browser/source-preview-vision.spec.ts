import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, type Page, type Request, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The source previewer's vision workspace, driven with real clicks: the
 * timeline, the go-to box, the tabs, search, the selection the transcript and
 * the vision list share, and what a clip actually posts.
 *
 * The rows are a minute of video: someone talking for 20 s, then a factory with
 * no faces. Words run from 1 to 6.5 s, and "factory" comes back at 30 s.
 */

let bundle: SpecBundle;
let video: Buffer;
let css: string;

/**
 * The app's own stylesheet. Without it the absolute layers lose
 * pointer-events-none and the layout is nothing like the product, so clicks land
 * on the wrong things and a screenshot says nothing.
 */
async function appCss(): Promise<string> {
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	const out = await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from });
	return out.css;
}

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "source-preview-vision-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: {
			js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };",
		},
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("source-preview-vision"),
	});
	bundle = specBundle(result.outputFiles);
	video = await readFile(path.join(import.meta.dirname, "fixtures", "vision-preview-60s.webm"));
	css = await appCss();
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/fixture/**`, (route) =>
		route.fulfill({ status: 200, contentType: "video/webm", body: video }),
	);
	// Whatever else the dialog asks the server for answers empty, so nothing waits.
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__visionPreview?.mountLocal)).toBe("function");
	await page.setViewportSize({ width: 1400, height: 1000 });
});

async function mountLocal(page: Page, opts: { indexed?: boolean; pipelineId?: string; longTranscript?: boolean } = {}) {
	await page.evaluate((o) => window.__visionPreview.mountLocal(o), opts);
	await expect(page.locator("video")).toBeVisible();
	await expect
		.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.readyState))
		.toBeGreaterThan(0);
	await page.locator("video").evaluate((v: HTMLVideoElement) => {
		v.muted = true;
		v.pause();
	});
}

const clock = (page: Page) => page.getByRole("textbox", { name: "Go to a time" });
const videoTime = (page: Page) => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime);

async function goTo(page: Page, time: string) {
	await clock(page).click();
	await clock(page).fill(time);
	await clock(page).press("Enter");
}

/** Every body posted to the clip route, for the assertions on what a clip sends. */
async function captureClips(page: Page) {
	const bodies: Array<{ ideas: Array<Record<string, unknown>> }> = [];
	await page.route(`${HARNESS_ORIGIN}/api/pipeline-apply-clip-ideas`, async (route) => {
		bodies.push(route.request().postDataJSON());
		await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
	});
	return bodies;
}

test("a Local file gets the timeline, the transcript and the tabs, and never calls the route", async ({ page }) => {
	const asked: string[] = [];
	page.on("request", (r: Request) => {
		if (r.url().includes("/api/source-vision/details")) asked.push(r.url());
	});
	await mountLocal(page);
	await expect(page.getByRole("button", { name: "This moment" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Whole video" })).toBeVisible();
	await expect(page.getByRole("tab", { name: "Scene" })).toBeVisible();
	await expect(page.getByText(/Transcript · 13 words/)).toBeVisible();
	await expect(page.locator("canvas[aria-label^='Timeline']")).toBeVisible();
	expect(asked).toEqual([]);
});

test("the go-to box seeks, the moment's tabs follow, and bad input does not jump", async ({ page }) => {
	await mountLocal(page);
	await goTo(page, "0:32");
	await expect.poll(() => videoTime(page)).toBeCloseTo(32, 0);
	await expect(page.getByText("A factory floor with workers", { exact: false }).first()).toBeVisible();
	await expect(page.getByText("Large industrial building")).toBeVisible();

	await page.getByRole("tab", { name: "Text" }).click();
	await expect(page.getByRole("button", { name: "Grand Opening" })).toBeVisible();

	await goTo(page, "nonsense");
	await expect(clock(page)).toHaveAttribute("aria-invalid", "true");
	expect(Math.round(await videoTime(page))).toBe(32);
});

test("clicking the timeline seeks to the place clicked", async ({ page }) => {
	await mountLocal(page);
	const canvas = page.locator("canvas[aria-label^='Timeline']");
	const box = await canvas.boundingBox();
	if (!box) throw new Error("no timeline");
	await page.mouse.click(box.x + box.width / 2, box.y + 10);
	await expect.poll(() => videoTime(page)).toBeCloseTo(30, 0);
});

test("saved boxes are a layer: they draw paused and playing, follow the switches, and the choice is remembered", async ({ page }) => {
	await mountLocal(page);
	await goTo(page, "0:04");
	const boxes = page.locator("[data-vision-box]");
	await expect.poll(() => boxes.count()).toBeGreaterThan(0);

	// A kind goes on its own.
	await page.getByRole("checkbox", { name: "faces" }).uncheck();
	await expect(page.locator("[data-vision-box='faces']")).toHaveCount(0);
	await expect.poll(() => page.locator("[data-vision-box='objects']").count()).toBeGreaterThan(0);
	await page.getByRole("checkbox", { name: "faces" }).check();

	// Playing keeps them on the picture, moving with the time.
	await page.locator("video").evaluate((v: HTMLVideoElement) => {
		v.muted = true;
		return v.play();
	});
	await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 4.5)).toBe(true);
	await expect.poll(() => boxes.count()).toBeGreaterThan(0);

	// The whole layer goes with one switch, playing or not, and comes back.
	await page.getByRole("checkbox", { name: "Boxes" }).uncheck();
	await expect(boxes).toHaveCount(0);
	await expect(page.getByRole("checkbox", { name: "objects" })).toBeDisabled();
	await page.locator("video").evaluate((v: HTMLVideoElement) => v.pause());
	await expect(boxes).toHaveCount(0);
	const saved = await page.evaluate(() => window.localStorage.getItem("source-preview-vision-boxes"));
	expect(JSON.parse(saved ?? "{}").on).toBe(false);
	await page.getByRole("checkbox", { name: "Boxes" }).check();
	await expect.poll(() => boxes.count()).toBeGreaterThan(0);
});

test("boxes slide between stills, and the appearance crop is its own switch, off by default", async ({ page }) => {
	await mountLocal(page);
	await goTo(page, "0:06");
	await expect(page.getByRole("checkbox", { name: "appearance" })).not.toBeChecked();
	await expect(page.locator("[data-vision-box='appearance']")).toHaveCount(0);
	await page.getByRole("checkbox", { name: "appearance" }).check();
	await expect.poll(() => page.locator("[data-vision-box='appearance']").count()).toBeGreaterThan(0);
	// The fixture's face moves right from the still at 0:04 to the one at 0:08.
	const face = page.locator("[data-vision-box='faces']").first();
	const left = () => face.evaluate((el) => Number.parseFloat((el as HTMLElement).style.left));
	const midway = await left();
	await goTo(page, "0:04");
	await expect.poll(left).toBeLessThan(midway);
	await goTo(page, "0:08");
	await expect.poll(left).toBeGreaterThan(midway);
});

test("Reframe is off until checked, then shows the new resolution over the video with choices", async ({ page }) => {
	await mountLocal(page);
	await goTo(page, "0:04");
	const box = page.locator("[data-reframe-window]");
	await expect(box).toHaveCount(0);
	await expect(page.getByRole("combobox", { name: "Reframe resolution" })).toHaveCount(0);

	await page.getByRole("checkbox", { name: "Reframe" }).check();
	await expect(box).toBeVisible();
	await expect(box).toContainText("1080×1920");
	// Until someone picks, the window follows its subject by itself; a person is a choice, not the default.
	await expect(page.getByRole("combobox", { name: "What the reframe window follows" })).toHaveValue("auto");
	await expect(page.getByRole("button", { name: /Follow the person/ })).toHaveAttribute("aria-pressed", "false");
	await expect(page.getByRole("button", { name: /Fit the whole picture/ })).toBeVisible();
	const shape = () =>
		box.evaluate((el) => {
			const r = el.getBoundingClientRect();
			return r.width / r.height;
		});
	expect(await shape()).toBeCloseTo(9 / 16, 1);

	await page.getByRole("combobox", { name: "Reframe resolution" }).selectOption("1:1");
	await expect.poll(shape).toBeCloseTo(1, 1);

	await page.getByRole("combobox", { name: "Reframe resolution" }).selectOption("custom");
	await page.getByRole("spinbutton", { name: "Custom width" }).fill("800");
	await page.getByRole("spinbutton", { name: "Custom height" }).fill("1000");
	await expect(box).toContainText("800×1000");
	await expect.poll(shape).toBeCloseTo(0.8, 1);

	await page.getByRole("button", { name: /Fit the whole picture/ }).click();
	await expect(page.getByText(/Bars left and right|Bars top and bottom/)).toBeVisible();

	await page.getByRole("checkbox", { name: "Reframe" }).uncheck();
	await expect(box).toHaveCount(0);
});

test("a box sits where its row says, labelled", async ({ page }) => {
	await mountLocal(page);
	await goTo(page, "0:04");
	const object = page.locator("[data-vision-box='objects']").first();
	await expect(object).toBeVisible();
	await expect(object).toContainText(/%$/);
	const placed = await object.evaluate((el) => {
		const box = el.getBoundingClientRect();
		const video = document.querySelector("video")?.getBoundingClientRect();
		return !!video && box.left >= video.left - 1 && box.right <= video.right + 1 && box.top >= video.top - 1 && box.bottom <= video.bottom + 1;
	});
	expect(placed).toBe(true);
});

test("Whole video summarizes the file, splits chapters and offers what it found", async ({ page }) => {
	await mountLocal(page);
	await page.getByRole("button", { name: "Whole video" }).click();
	await expect(page.getByText(/15 captions, 2 distinct/)).toBeVisible();
	await expect(page.getByText("Chapters (2)")).toBeVisible();

	await page.getByRole("tab", { name: "Suggested" }).click();
	await expect(page.getByRole("heading", { name: "No faces in frame" })).toBeVisible();
	await expect(page.getByRole("heading", { name: "One person speaking" })).toBeVisible();
	await expect(page.getByRole("heading", { name: "Text on screen" })).toBeVisible();
});

test("clicking an object lists where it appears", async ({ page }) => {
	await mountLocal(page);
	await page.getByRole("button", { name: "Whole video" }).click();
	await page.getByRole("tab", { name: "Objects" }).click();
	await page.getByRole("button", { name: /cup/ }).click();
	await expect(page.getByText(/1 range for “cup”/)).toBeVisible();
	await page.getByRole("button", { name: "0:32–0:36" }).click();
	await expect.poll(() => videoTime(page)).toBeCloseTo(32, 0);
	await page.getByRole("button", { name: "Close results" }).click();
	await expect(page.getByRole("tab", { name: "Objects" })).toBeVisible();
});

test("search merges hits into ranges, Play stops at the end, and Select highlights the words", async ({ page }) => {
	await mountLocal(page);
	await page.getByRole("textbox", { name: /Search inside/ }).fill("another");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	await expect(page.getByText(/1 range for “another”/)).toBeVisible();

	const later = page.locator("li", { hasText: "Another factory shot" }).first();
	await later.getByRole("button", { name: "Play" }).click();
	await expect.poll(async () => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused), { timeout: 15_000 }).toBe(true);
	const stopped = await videoTime(page);
	expect(stopped).toBeGreaterThanOrEqual(30);
	expect(stopped).toBeLessThan(33);

	await later.getByRole("button", { name: "Select" }).click();
	await expect(page.getByText(/Selected 0:(29|30)/)).toBeVisible();
	await expect(page.locator("button[data-word-index].bg-amber-9\\/40")).toHaveCount(3);
});

test("search finds what is on screen when nobody says it", async ({ page }) => {
	await mountLocal(page);
	await page.getByRole("textbox", { name: /Search inside/ }).fill("assembling panel");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	await expect(page.getByText(/1 range for “assembling panel”/)).toBeVisible();
	const row = page.locator("li", { hasText: "0:20–1:00" });
	await expect(row).toContainText("A factory floor with workers");
	await expect(row).toContainText("caption");
});

test("a vision range snaps to its sentence, clips those edges, and the snap can be undone", async ({ page }) => {
	const clips = await captureClips(page);
	await mountLocal(page, { pipelineId: "pipe-1" });
	await page.getByRole("button", { name: "Whole video" }).click();
	await page.getByRole("tab", { name: "Scene" }).click();
	// Draw a range mid-sentence through the search results instead: the word "the".
	await page.getByRole("textbox", { name: /Search inside/ }).fill("homes");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	const row = page.locator("li", { hasText: /homes/i }).first();
	await row.getByRole("button", { name: "Select" }).click();
	await expect(page.getByText(/snapped to words/)).toBeVisible();

	await page.locator("div", { hasText: /^Selected/ }).getByRole("button", { name: "Clip", exact: true }).click();
	await expect(page.getByText("Clip added to this pipeline").first()).toBeVisible();
	expect(clips).toHaveLength(1);
	const idea = clips[0]?.ideas[0] as { startSec: number; endSec: number; text: string; isFullVideo: boolean };
	// "This is where we build homes." runs 3 to 6.45 s.
	expect(idea.startSec).toBeCloseTo(3, 1);
	expect(idea.endSec).toBeCloseTo(6.45, 1);
	expect(idea.text).toContain("build homes.");
	expect(idea.isFullVideo).toBe(false);

	await page.getByRole("button", { name: "Undo snap" }).click();
	await expect(page.getByText(/snapped to words/)).toHaveCount(0);
});

test("a range nobody speaks over clips with its caption as the words", async ({ page }) => {
	const clips = await captureClips(page);
	await mountLocal(page, { pipelineId: "pipe-1" });
	await page.getByRole("button", { name: "Whole video" }).click();
	await page.getByRole("tab", { name: "Suggested" }).click();
	await page.locator("li", { hasText: /0:20–1:00/ }).getByRole("button", { name: "Select" }).click();
	await page.getByRole("button", { name: "Undo snap" }).click({ timeout: 1000 }).catch(() => undefined);
	await page.locator("div", { hasText: /^Selected/ }).getByRole("button", { name: "Clip", exact: true }).click();
	await expect.poll(() => clips.length).toBe(1);
	const idea = clips[0]?.ideas[0] as { text: string; startSec: number };
	expect(idea.startSec).toBe(20);
	// The range runs over the three words at 30 s, so those are what it says.
	expect(idea.text).toBe("Another factory shot.");

	await page.getByRole("textbox", { name: "Go to a time" }).click();
	await page.locator("div", { hasText: /^Selected/ }).getByRole("button", { name: "Clear" }).click();
	await expect(page.getByText(/^Selected/)).toHaveCount(0);
});

test("several ranges go in one request, after a confirmation that says what it starts", async ({ page }) => {
	const clips = await captureClips(page);
	await mountLocal(page, { pipelineId: "pipe-1" });
	await page.getByRole("textbox", { name: /Search inside/ }).fill("factory");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	// Two places it is said, and the 40 s of factory floor as one row of what the file is.
	await expect(page.getByText(/3 ranges/)).toBeVisible();
	await expect(page.locator("li", { hasText: "75% of the video" })).toBeVisible();
	for (const box of await page.getByRole("checkbox", { name: /^Choose/ }).all()) await box.check();
	await page.getByRole("button", { name: "Clip selected ranges (3)" }).click();
	expect(clips).toHaveLength(0);
	await page.getByRole("button", { name: "Confirm: generate 3 clips" }).click();
	await expect.poll(() => clips.length).toBe(1);
	expect(clips[0]?.ideas).toHaveLength(3);
});

test("words picked in the transcript fill the Selection scope, and Clear takes them away", async ({ page }) => {
	await mountLocal(page);
	const word = (i: number) => page.locator(`button[data-word-index="${i}"]`);
	await word(0).dblclick();
	await word(3).dblclick();
	await expect(page.getByText(/Selected 0:01/)).toBeVisible();
	await expect(page.locator("button[data-word-index].bg-amber-9\\/40")).toHaveCount(4);
	await expect(page.getByRole("button", { name: "Selection" })).toBeVisible();
	await expect(page.getByText(/A woman speaks to the camera/).first()).toBeVisible();
	await page.locator("div", { hasText: /^Selected/ }).getByRole("button", { name: "Clear" }).click();
	await expect(page.locator("button[data-word-index].bg-amber-9\\/40")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Selection" })).toHaveCount(0);
});

test("shift-drag on the timeline selects, and dragging its edge moves the words", async ({ page }) => {
	await mountLocal(page);
	const canvas = page.locator("canvas[aria-label^='Timeline']");
	const box = await canvas.boundingBox();
	if (!box) throw new Error("no timeline");
	const x = (sec: number) => box.x + (sec / 60) * box.width;
	const y = box.y + 10;
	await page.keyboard.down("Shift");
	await page.mouse.move(x(1), y);
	await page.mouse.down();
	await page.mouse.move(x(3), y, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	await expect(page.getByText(/^Selected 0:0/)).toBeVisible();
	const before = await page.locator("button[data-word-index].bg-amber-9\\/40").count();
	expect(before).toBeGreaterThan(0);
	await page.mouse.move(x(3), y);
	await page.mouse.down();
	await page.mouse.move(x(6), y, { steps: 4 });
	await page.mouse.up();
	await expect.poll(() => page.locator("button[data-word-index].bg-amber-9\\/40").count()).toBeGreaterThan(before);
});

/** Scrolled to it, is the whole of this element inside the dialog and the window? */
async function reachable(page: Page, name: string, role: "button" | "tab" = "button") {
	const target = page.getByRole(role, { name, exact: true });
	await target.scrollIntoViewIfNeeded();
	const box = await target.boundingBox();
	const dialog = await page.getByRole("dialog").boundingBox();
	const size = page.viewportSize();
	expect(box && dialog && size).toBeTruthy();
	if (!box || !dialog || !size) return;
	expect(box.y).toBeGreaterThanOrEqual(dialog.y);
	expect(box.y + box.height).toBeLessThanOrEqual(Math.min(dialog.y + dialog.height, size.height));
}

test("the two sections sit side by side, and take turns under that width with everything reachable", async ({ page }) => {
	await mountLocal(page);
	const transcript = page.getByText(/Transcript · 13 words/);
	const moment = page.getByRole("button", { name: "This moment" });
	const wide = { t: await transcript.boundingBox(), m: await moment.boundingBox() };
	expect(wide.m?.x ?? 0).toBeGreaterThan((wide.t?.x ?? 0) + 300);
	await expect(page.getByRole("button", { name: "Vision", exact: true })).toBeHidden();

	for (const [width, height] of [
		[1000, 800],
		[600, 800],
		[390, 800],
		[390, 600],
		[800, 450],
	]) {
		await page.setViewportSize({ width, height });
		await page.getByRole("dialog").evaluate((d) => {
			d.scrollTop = 0;
		});
		await expect(transcript).toBeVisible();
		await expect(moment).toBeHidden();
		await reachable(page, "Vision");
		await page.getByRole("button", { name: "Vision", exact: true }).click();
		await expect(moment).toBeVisible();
		await expect(transcript).toBeHidden();
		await reachable(page, "This moment");
		await page.getByRole("button", { name: "Transcript", exact: true }).click();
		await expect(transcript).toBeVisible();
		// Nothing past the dialog's own scroll, and no sideways scroll anywhere.
		const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		expect(sideways).toBeLessThanOrEqual(0);
		const dialog = await page.getByRole("dialog").boundingBox();
		expect((dialog?.y ?? 0) + (dialog?.height ?? 0)).toBeLessThanOrEqual(height);
		// The close button stays on screen wherever the dialog is scrolled.
		await page.getByRole("dialog").evaluate((d) => {
			d.scrollTop = d.scrollHeight;
		});
		const close = await page.getByRole("dialog").locator("button").first().boundingBox();
		expect(close?.y ?? -1).toBeGreaterThanOrEqual(dialog?.y ?? 0);
	}
});

test("a search under the side-by-side width shows its results", async ({ page }) => {
	await mountLocal(page);
	await page.setViewportSize({ width: 390, height: 800 });
	await page.getByPlaceholder(/Find in this video/).fill("factory");
	await page.getByPlaceholder(/Find in this video/).press("Enter");
	await expect(page.getByText(/“factory”/)).toBeVisible();
});

test("following the words moves only the transcript, not the dialog around it", async ({ page }) => {
	await mountLocal(page, { longTranscript: true });
	await page.setViewportSize({ width: 390, height: 600 });
	const dialog = page.getByRole("dialog");
	// Clicking the box may scroll the dialog to it, so it goes back to the top after that.
	await clock(page).click();
	await clock(page).fill("0:50");
	await dialog.evaluate((d) => {
		d.scrollTop = 0;
	});
	await clock(page).press("Enter");
	const pane = page.locator("button[data-word-index]").first().locator("xpath=ancestor::div[contains(@class,'overflow-y-auto')][1]");
	await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
	await page.waitForTimeout(500);
	expect(await dialog.evaluate((d) => d.scrollTop)).toBe(0);
});

test("a search row with a badge keeps its file name readable in the Sources panel's width", async ({ page }) => {
	await page.evaluate(() => window.__visionPreview.mountRows());
	const name = page.getByText("Foldhome - Live with Marco Bellini.mp4");
	await expect(name).toBeVisible();
	expect((await name.boundingBox())?.width ?? 0).toBeGreaterThan(150);
	await expect(page.getByText("Whole video")).toBeVisible();
	await expect(page.getByTitle("Preview").first()).toBeVisible();
	const rows = page.locator("#rows");
	expect(await rows.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test("the file filter narrows the rows at once, and going back asks nothing", async ({ page }) => {
	const row = (name: string, coverage?: number) => ({
		accountId: "campaign:1",
		provider: "Campaign",
		fileId: name,
		name,
		matchedOn: "transcript",
		...(coverage === undefined ? {} : { coverage }),
	});
	const asked: Array<string | null> = [];
	let releaseFiltered = () => {};
	const held = new Promise<void>((resolve) => {
		releaseFiltered = resolve;
	});
	await page.route(`${HARNESS_ORIGIN}/api/media/search**`, async (route) => {
		const filter = new URL(route.request().url()).searchParams.get("fileMatch");
		asked.push(filter);
		if (filter) await held;
		const results =
			filter === "mostly"
				? [row("whole.mp4", 1), row("further-down.mp4", 0.6)]
				: [row("whole.mp4", 1), row("passing.mp4", 0.02), row("spoken.mp4")];
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ results, moments: [], coverageCounts: { mostly: 2, contains: 2 } }),
		});
	});
	await page.evaluate(() => window.__visionPreview.mountSearch());
	const hits = page.locator("#hits li");
	await expect(hits).toHaveText(["whole.mp4", "passing.mp4", "spoken.mp4"]);

	// The filtered answer is still held, so these rows can only come from the list in hand.
	await page.getByRole("button", { name: "Mostly this (2)" }).click();
	await expect(hits).toHaveText(["whole.mp4"]);
	await expect.poll(() => asked).toContain("mostly");
	releaseFiltered();
	await expect(hits).toHaveText(["whole.mp4", "further-down.mp4"]);

	const before = asked.length;
	await page.getByRole("button", { name: "All", exact: true }).click();
	await expect(hits).toHaveText(["whole.mp4", "passing.mp4", "spoken.mp4"]);
	await page.getByRole("button", { name: "Mostly this (2)" }).click();
	await expect(hits).toHaveText(["whole.mp4", "further-down.mp4"]);
	await page.waitForTimeout(400);
	expect(asked).toHaveLength(before);
});

test("a file with no index offers to index it", async ({ page }) => {
	await mountLocal(page, { indexed: false });
	await expect(page.getByRole("button", { name: "Index this video" })).toBeVisible();
	await expect(page.getByText("Runs in this browser tab.")).toBeVisible();
	await expect(page.getByText(/Transcript · 13 words/)).toBeVisible();
});

/** A cloud file with an index, the given passes, and every index request kept. */
async function mountCloudWithPasses(page: Page, passes: Record<string, string>) {
	const posted: Array<Record<string, unknown>> = [];
	const overview = await page.evaluate(() => window.__visionPreview.cloudOverview());
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/details**`, (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify(new URL(route.request().url()).searchParams.has("from") ? { rows: { faces: [], objects: [], text: [], moments: [], tags: [] } } : { overview }),
		}),
	);
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/status**`, (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				files: [{ provider: "Campaign", fileId: "cloud-file", status: "done", segmentStatus: "done", labels: [], clusterId: null, passes }],
			}),
		}),
	);
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/index`, async (route) => {
		posted.push(route.request().postDataJSON());
		await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ available: true, status: "running", jobId: "j" }) });
	});
	await page.evaluate(() => window.__visionPreview.mountCloud());
	await expect(clock(page)).toBeVisible();
	return posted;
}

test("failed captions beside a finished index offer to finish, and opening the file starts nothing", async ({ page }) => {
	const posted = await mountCloudWithPasses(page, { index: "done", segments: "done", captions: "failed" });
	const finish = page.getByRole("button", { name: "Finish indexing" });
	await expect(finish).toBeVisible();
	await expect(page.getByText("Captions failed")).toBeVisible();
	await expect(page.getByText("Look-alike search done")).toBeVisible();
	await page.waitForTimeout(300);
	expect(posted).toHaveLength(0);
	await finish.click();
	await expect.poll(() => posted.length).toBe(1);
	expect(posted[0].files).toEqual([expect.objectContaining({ provider: "Campaign", fileId: "cloud-file" })]);
	expect(posted[0].captions).toBeUndefined();
});

test("skipped captions are asked for again by force", async ({ page }) => {
	const posted = await mountCloudWithPasses(page, { index: "done", segments: "done", captions: "skipped" });
	await page.getByRole("button", { name: "Finish indexing" }).click();
	await expect.poll(() => posted.length).toBe(1);
	expect(posted[0].captions).toBe("force");
});

test("every pass done offers nothing", async ({ page }) => {
	await mountCloudWithPasses(page, { index: "done", segments: "done", captions: "done" });
	await expect(page.getByRole("button", { name: "This moment" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Finish indexing" })).toHaveCount(0);
	await expect(page.getByText(/^Indexing…/)).toHaveCount(0);
});

test("a running pass shows how far it is and cannot be pressed", async ({ page }) => {
	await mountCloudWithPasses(page, { index: "done", segments: "running", captions: "none" });
	await expect(page.getByRole("button", { name: /Indexing… 1 of 3/ })).toBeDisabled();
});

test("a cloud file reads the overview and pages of rows from the route", async ({ page }) => {
	const asked: string[] = [];
	const overview = await page.evaluate(() => window.__visionPreview.cloudOverview());
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/details**`, (route) => {
		const url = new URL(route.request().url());
		asked.push(url.search);
		return route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify(
				url.searchParams.has("from")
					? {
							rows: {
								faces: [],
								objects: [],
								text: [],
								tags: [],
								moments: [{ tSec: 0, tEndSec: 4, kind: "caption", caption: "From a page of rows", setting: "Paged" }],
							},
						}
					: { overview },
			),
		});
	});
	await page.evaluate(() => window.__visionPreview.mountCloud());
	await expect(page.getByText("From a page of rows")).toBeVisible();
	expect(asked.some((q) => q.includes("provider=Campaign") && q.includes("fileId=cloud-file") && !q.includes("from="))).toBe(true);
	expect(asked.some((q) => q.includes("from=0&to=120"))).toBe(true);
	await page.getByRole("button", { name: "Whole video" }).click();
	await page.getByRole("tab", { name: "People" }).click();
	await expect(page.getByRole("button", { name: /Foldhome/ })).toBeVisible();
});

test("cloud search shows moments first, says it is searching, keeps look-alike hits over the floor, and names how much of the file a covering row is", async ({ page }) => {
	const overview = await page.evaluate(() => window.__visionPreview.cloudOverview());
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/details**`, (route) => {
		const paged = new URL(route.request().url()).searchParams.has("from");
		return route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify(paged ? { rows: { faces: [], objects: [], text: [], tags: [], moments: [] } } : { overview }),
		});
	});
	const moment = (over: Record<string, unknown>) => ({ fileId: "cloud-file", provider: "Campaign", matchedOn: ["entity"], score: 0.5, snippet: "", ...over });
	await page.route(`${HARNESS_ORIGIN}/api/media/search**`, (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				moments: [
					moment({ t0: 10, t1: 12, matchedOn: ["caption"], snippet: "A caption here", score: 0.9 }),
					moment({ t0: 0, t1: 58, snippet: "logo: zoom", standing: true, coverage: 0.97 }),
				],
			}),
		}),
	);
	const held: { answer?: () => Promise<void> } = {};
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/search`, (route) => {
		held.answer = () =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					ok: true,
					status: "done",
					jobId: null,
					spoken: [],
					hits: [
						{ t0: 40, t1: 44, score: 0.35 },
						{ t0: 50, t1: 54, score: 0.05 },
					],
				}),
			});
	});
	await page.evaluate(() => window.__visionPreview.mountCloud());
	await page.getByRole("textbox", { name: /Search inside/ }).fill("zoom");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	// The moments are in while the vision box is still working.
	await expect(page.getByText(/2 ranges so far for “zoom”/)).toBeVisible();
	await expect(page.locator("li", { hasText: "A caption here" })).toBeVisible();
	await expect.poll(() => held.answer !== undefined).toBe(true);
	await held.answer?.();
	await expect(page.getByText(/3 ranges for “zoom”/)).toBeVisible();
	const rows = page.locator("li").filter({ has: page.getByRole("button", { name: "Select" }) });
	await expect(rows.first()).toContainText("A caption here");
	await expect(page.locator("li", { hasText: "0:40–0:44" })).toContainText("looks like");
	await expect(page.locator("li", { hasText: "0:50–0:54" })).toHaveCount(0);
	const whole = page.locator("li", { hasText: "logo: zoom" });
	await expect(whole).toContainText("Whole video");
	await expect(whole).toContainText("0:00–0:58");
	// In time order it sits at its own start, and it clips like any other range.
	await page.getByRole("button", { name: "Best first" }).click();
	await expect(rows.first()).toContainText("Whole video");
	await expect(whole.getByRole("button", { name: "Select" })).toBeVisible();
});

test("a phrase with no full match says it is showing any of its words", async ({ page }) => {
	const overview = await page.evaluate(() => window.__visionPreview.cloudOverview());
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/details**`, (route) =>
		route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ overview }) }),
	);
	await page.route(`${HARNESS_ORIGIN}/api/media/search**`, (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				anyWord: true,
				moments: [{ fileId: "cloud-file", provider: "Campaign", t0: 20, t1: 24, matchedOn: ["caption"], snippet: "A factory floor", score: 0.9 }],
			}),
		}),
	);
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/search`, (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ ok: true, status: "done", jobId: null, anyWord: true, spoken: [{ t0: 50, t1: 51, text: "factory" }], hits: [] }),
		}),
	);
	await page.evaluate(() => window.__visionPreview.mountCloud());
	await page.getByRole("textbox", { name: /Search inside/ }).fill("factory tour footage");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	await expect(page.getByText(/2 ranges for “factory tour footage”/)).toBeVisible();
	await expect(page.getByText("Nothing has all of those words, so these have any of them.")).toBeVisible();
});

test("a moment with every word keeps the note off and the single words out, and flat look-alikes join a covering row", async ({ page }) => {
	const overview = await page.evaluate(() => window.__visionPreview.cloudOverview());
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/details**`, (route) =>
		route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ overview }) }),
	);
	await page.route(`${HARNESS_ORIGIN}/api/media/search**`, (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				moments: [
					{ fileId: "cloud-file", provider: "Campaign", t0: 0, t1: 60, matchedOn: ["caption"], snippet: "A document on a computer screen", score: 0.9, standing: true, coverage: 0.72 },
				],
			}),
		}),
	);
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/search`, (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				ok: true,
				status: "done",
				jobId: null,
				anyWord: true,
				spoken: [{ t0: 50, t1: 51, text: "screen" }],
				hits: [
					{ t0: 10, t1: 14, score: 0.25 },
					{ t0: 30, t1: 34, score: 0.24 },
					{ t0: 44, t1: 48, score: 0.24 },
				],
			}),
		}),
	);
	await page.evaluate(() => window.__visionPreview.mountCloud());
	await page.getByRole("textbox", { name: /Search inside/ }).fill("a computer screen showing a document");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	await expect(page.getByText(/1 range for “a computer screen showing a document”/)).toBeVisible();
	const row = page.locator("li", { hasText: "A document on a computer screen" });
	await expect(row).toContainText("72% of the video");
	await expect(row).toContainText("looks like");
	await expect(page.getByText(/Nothing has all of those words/)).toHaveCount(0);
	await expect(page.locator("li", { hasText: "0:50" })).toHaveCount(0);
});

test("a file the caller may not read falls back to the plain preview", async ({ page }) => {
	await page.route(`${HARNESS_ORIGIN}/api/source-vision/details**`, (route) =>
		route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"File not found"}' }),
	);
	await page.evaluate(() => window.__visionPreview.mountCloud());
	await expect(page.locator("video")).toBeVisible();
	await expect(page.getByRole("button", { name: "Whole video" })).toHaveCount(0);
	await expect(page.locator("canvas[aria-label^='Timeline']")).toHaveCount(0);
});
