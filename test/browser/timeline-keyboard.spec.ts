import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The timeline by keyboard: the
 * timeline is one Tab stop, the arrows walk between clips, Enter selects and
 * says so, and a clip that goes away hands the focus to its neighbour.
 *
 * The arrows also step the playhead, and have for as long as the editor has
 * existed. They mean "next clip" only while a clip holds the focus and the
 * focus came from the keyboard; after a click they step the playhead.
 *
 *   Video 1:  intro 0–4    middle 5–9    ending 10–12
 *   Video 2:     broll 1–3     cutaway 6–8
 *   Music:    music 0–12
 *   Titles:         title 2–5 ("Spring sale")
 *   Graphics:         a rectangle 3–6
 *   3D:           scene 1–7 ("Showroom")
 */

let bundle: SpecBundle;
let css: string;

async function appCss(): Promise<string> {
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	const out = await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from });
	return out.css;
}

async function buildPage(name: string): Promise<SpecBundle> {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "timeline-keyboard-entry.ts")],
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
		...specBundleOutput(name),
	});
	return specBundle(result.outputFiles);
}

test.beforeAll(async () => {
	bundle = await buildPage("timeline-keyboard");
	css = await appCss();
});

test.beforeEach(async ({ page }, testInfo) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await openTimeline(page, testInfo.title);
});

async function openTimeline(page: Page, title: string): Promise<void> {
	const testInfo = { title };
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) =>
		route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
	);
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__timelineKeys?.mount)).toBe("function");
	// One test starts with the playhead elsewhere, and names where in its title.
	const at = /playhead at (\d+)/.exec(testInfo.title);
	await page.evaluate(
		(options) => window.__timelineKeys.mount(options),
		{ playhead: at ? Number(at[1]) : undefined, readOnly: /read-only/.test(testInfo.title) },
	);
	await expect(page.locator("[data-timeline-clip]")).toHaveCount(9);
}

const clip = (page: Page, id: string) => page.locator(`[data-timeline-clip="${id}"]`);
const focusedClip = (page: Page) =>
	page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.timelineClip ?? null);
const playhead = (page: Page) => page.evaluate(() => window.__timelineKeys.playhead());
const selected = (page: Page) => page.evaluate(() => window.__timelineKeys.selected());

/** Tab from the button before the timeline until a clip has the focus. */
async function tabToClips(page: Page): Promise<void> {
	await page.locator("#before").focus();
	for (let i = 0; i < 60 && (await focusedClip(page)) === null; i++) await page.keyboard.press("Tab");
	expect(await focusedClip(page), "Tab reaches a clip").not.toBeNull();
}

test("clips say what they are: role, name with times, track, and selection", async ({ page }) => {
	await expect(page.getByRole("grid", { name: "Track Video 1" })).toBeVisible();
	await expect(page.getByRole("grid", { name: "Track Music" })).toBeVisible();
	const intro = page.getByRole("gridcell", { name: "Video clip intro.mp4, 0:00 to 0:04" });
	await expect(intro).toHaveAttribute("aria-selected", "false");
	await expect(page.getByRole("gridcell", { name: "Audio clip music.mp3, 0:00 to 0:12" })).toBeVisible();
	await expect(page.getByRole("region", { name: "Timeline" })).toBeVisible();
});

test("titles, graphics and 3D clips are named and reached by the same arrows", async ({ page }) => {
	await expect(page.getByRole("grid", { name: "Track Titles" })).toBeVisible();
	await expect(page.getByRole("gridcell", { name: "Text clip Spring sale, 0:02 to 0:05" })).toBeVisible();
	await expect(page.getByRole("gridcell", { name: "Graphic clip Rectangle, 0:03 to 0:06" })).toBeVisible();
	await expect(page.getByRole("gridcell", { name: "3D clip Showroom, 0:01 to 0:07" })).toBeVisible();

	await tabToClips(page);
	for (const key of ["ArrowDown", "ArrowDown", "ArrowDown"]) await page.keyboard.press(key);
	expect(await focusedClip(page)).toBe("title");
	await expect(clip(page, "title")).toHaveClass(/outline-2/);
	await page.keyboard.press("ArrowDown");
	await expect(page.getByRole("gridcell", { name: /^Graphic clip Rectangle/ })).toBeFocused();
	await page.keyboard.press("ArrowDown");
	expect(await focusedClip(page)).toBe("scene");
	await page.keyboard.press("Enter");
	expect(await selected(page)).toEqual(["scene"]);
	await expect(clip(page, "scene")).toHaveAttribute("aria-selected", "true");
	await expect(page.locator('[data-live-announcer] [aria-live="polite"]')).toContainText("Selected Showroom");
	await page.keyboard.press("ArrowUp");
	await page.keyboard.press("ArrowUp");
	expect(await focusedClip(page)).toBe("title");
	// One Tab stop for the whole timeline, whatever kinds of clip are on it.
	await expect(page.locator('[data-clip-nav][tabindex="0"]')).toHaveCount(1);
});

test("the timeline is one Tab stop: one clip takes Tab, then its two handles, then Tab leaves the clips", async ({
	page,
}) => {
	await expect(page.locator('[data-clip-nav][tabindex="0"]')).toHaveCount(1);
	// No handle is a Tab stop until its own clip has the focus.
	await expect(page.locator('[data-trim-handle][tabindex="0"]')).toHaveCount(0);
	await tabToClips(page);
	expect(await focusedClip(page)).toBe("intro");
	await page.keyboard.press("Tab");
	await expect(page.getByRole("slider", { name: "Start of intro.mp4" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(page.getByRole("slider", { name: "End of intro.mp4" })).toBeFocused();
	await page.keyboard.press("Tab");
	// Out of the clips: not on another clip, not on a handle.
	expect(await focusedClip(page)).toBeNull();
	await expect(page.locator("[data-trim-handle]:focus")).toHaveCount(0);
	await expect(page.locator('[data-trim-handle][tabindex="0"]')).toHaveCount(0);
});

test("the arrows walk between clips and leave the playhead alone; Shift+arrow still steps it", async ({ page }) => {
	await tabToClips(page);
	expect(await focusedClip(page)).toBe("intro");
	await expect(clip(page, "intro")).toHaveClass(/outline-2/);
	const shot = test.info().outputPath("focused-clip.png");
	await page.screenshot({ path: shot });
	await test.info().attach("focused-clip", { path: shot, contentType: "image/png" });
	const start = await playhead(page);

	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("middle");
	await page.keyboard.press("ArrowDown");
	expect(await focusedClip(page)).toBe("cutaway");
	await page.keyboard.press("ArrowLeft");
	expect(await focusedClip(page)).toBe("broll");
	await page.keyboard.press("ArrowDown");
	expect(await focusedClip(page)).toBe("music");
	await page.keyboard.press("ArrowUp");
	await page.keyboard.press("ArrowUp");
	expect(await focusedClip(page)).toBe("intro");
	await page.keyboard.press("End");
	expect(await focusedClip(page)).toBe("ending");
	// Nowhere further right: the focus stays.
	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("ending");
	await page.keyboard.press("Home");
	expect(await focusedClip(page)).toBe("intro");
	expect(await playhead(page), "plain arrows did not move the playhead").toBe(start);
	// Only the focused clip is the Tab stop now.
	await expect(page.locator('[data-clip-nav][tabindex="0"]')).toHaveCount(1);
	await expect(clip(page, "intro")).toHaveAttribute("tabindex", "0");

	await page.keyboard.press("Shift+ArrowRight");
	expect(await playhead(page)).toBeCloseTo(start + 1, 5);
	expect(await focusedClip(page)).toBe("intro");
});

test("Enter selects the focused clip and says so; Shift+Enter adds to the selection", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("Enter");
	expect(await selected(page)).toEqual(["intro"]);
	await expect(clip(page, "intro")).toHaveAttribute("aria-selected", "true");
	// React Aria's announcer: a visually hidden live region.
	await expect(page.locator('[data-live-announcer] [aria-live="polite"]')).toContainText("Selected intro.mp4");

	// Ctrl+arrow moves the focus and leaves the selection, to build one.
	await page.keyboard.press("Control+ArrowRight");
	expect(await focusedClip(page)).toBe("middle");
	expect(await selected(page)).toEqual(["intro"]);
	await page.keyboard.press("Shift+Enter");
	expect((await selected(page)).sort()).toEqual(["intro", "middle"]);
	await expect(page.locator('[data-live-announcer] [aria-live="polite"]')).toContainText(
		"Added middle.mp4 to the selection",
	);
});

test("after a click the arrows step the playhead, as they always have", async ({ page }) => {
	await clip(page, "middle").click();
	expect(await selected(page)).toEqual(["middle"]);
	const start = await playhead(page);
	await page.keyboard.press("ArrowRight");
	expect(await playhead(page)).toBeGreaterThan(start);
	await expect(clip(page, "middle")).not.toHaveClass(/outline-2/);
});

test("Delete removes the selected clip, and the focus moves to its neighbour", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("Enter");
	await page.keyboard.press("Delete");
	await expect(clip(page, "middle")).toHaveCount(0);
	// middle was 5–9: intro ends at 4 (1 away), ending starts at 10 (1 away); the earlier wins.
	await expect.poll(() => focusedClip(page)).toBe("intro");
	await expect(page.locator('[data-clip-nav][tabindex="0"]')).toHaveCount(1);
});

test("with the playhead at 7 seconds, Tab starts on the clip under it, and follows it until a clip is focused", async ({
	page,
}) => {
	// middle is 5–9 on the top track.
	await expect(clip(page, "middle")).toHaveAttribute("tabindex", "0");
	await page.evaluate(() => window.__timelineKeys.setPlayhead(11));
	await expect(clip(page, "ending")).toHaveAttribute("tabindex", "0");
	await tabToClips(page);
	expect(await focusedClip(page)).toBe("ending");
	// Once a clip has had the focus, the Tab stop stays with it.
	await page.keyboard.press("ArrowLeft");
	await page.evaluate(() => window.__timelineKeys.setPlayhead(1));
	await page.waitForTimeout(400);
	await expect(clip(page, "middle")).toHaveAttribute("tabindex", "0");
	await expect(page.locator('[data-clip-nav][tabindex="0"]')).toHaveCount(1);
});

test("the focus stays on the clip through a split and its undo", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("middle");
	await page.evaluate(() => window.__timelineKeys.split("middle", 7));
	await expect(page.locator("[data-timeline-clip]")).toHaveCount(10);
	// The half that starts where the clip started keeps the focus.
	await expect(page.locator(":focus")).toHaveAttribute("data-nav-start", "5");
	await expect(page.locator(":focus")).toHaveAttribute("data-nav-duration", "2");
	await page.evaluate(() => window.__timelineKeys.undo());
	await expect(page.locator("[data-timeline-clip]")).toHaveCount(9);
	await expect(page.locator(":focus")).toHaveAttribute("data-nav-start", "5");
	await expect(page.locator(":focus")).toHaveAttribute("data-nav-duration", "4");
	// And the arrows still work from there.
	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("ending");
});

test("when every track and clip gets a new id, the focus returns to the clip in the same place", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("cutaway");
	await page.evaluate(() => window.__timelineKeys.renameIds("-woken"));
	await expect(clip(page, "cutaway-woken")).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	expect(await focusedClip(page)).toBe("broll-woken");
});

test("F6 moves the focus to the timeline from elsewhere, onto its clip", async ({ page }) => {
	await page.locator("#after").focus();
	await page.keyboard.press("F6");
	expect(await focusedClip(page)).toBe("intro");
	await expect(clip(page, "intro")).toHaveClass(/outline-2/);
	// Reached by keyboard, so the arrows move between clips.
	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("middle");
});

test("a focused clip far along the timeline is scrolled into view", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addFarClip(120));
	await expect(clip(page, "far")).toHaveCount(1);
	const inView = () =>
		page.evaluate(() => {
			const area = document.querySelector("[data-timeline-tracks]")?.getBoundingClientRect();
			const el = document.querySelector('[data-timeline-clip="far"]')?.getBoundingClientRect();
			return !!area && !!el && el.left >= area.left && el.right <= area.right && el.top >= area.top && el.bottom <= area.bottom;
		});
	expect(await inView()).toBe(false);
	await tabToClips(page);
	await page.keyboard.press("End");
	expect(await focusedClip(page)).toBe("far");
	await expect.poll(inView).toBe(true);
});

const said = (page: Page) => page.locator('[data-live-announcer] [aria-live="polite"]');
const clipInStore = (page: Page, id: string) => page.evaluate((clipId) => window.__timelineKeys.clip(clipId), id);

test("the selection follows the arrows, so shortcuts act on the clip that has the focus", async ({ page }) => {
	await tabToClips(page);
	// Arriving by Tab changes nothing.
	expect(await selected(page)).toEqual([]);
	await page.keyboard.press("ArrowRight");
	expect(await selected(page)).toEqual(["middle"]);
	await expect(clip(page, "middle")).toHaveAttribute("aria-selected", "true");
	await page.keyboard.press("ArrowDown");
	expect(await selected(page)).toEqual(["cutaway"]);
	await page.keyboard.press("Delete");
	await expect(clip(page, "cutaway")).toHaveCount(0);
	await expect(said(page)).toContainText("Deleted 1 clip");
	await expect.poll(() => focusedClip(page)).toBe("broll");
	await page.keyboard.press("ControlOrMeta+z");
	await expect(clip(page, "cutaway")).toHaveCount(1);
	// Undo and redo say which step they took back.
	await expect(said(page)).toContainText("Undone: Delete clip");
	await page.keyboard.press("ControlOrMeta+Shift+z");
	await expect(clip(page, "cutaway")).toHaveCount(0);
	await expect(said(page)).toContainText("Redone: Delete clip");
});

test("Alt+arrows move the focused clip in time: a frame, or a second with Shift", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("End");
	expect(await focusedClip(page)).toBe("ending");
	await page.keyboard.press("Alt+Shift+ArrowRight");
	await expect.poll(async () => (await clipInStore(page, "ending"))?.startTime).toBeCloseTo(11, 5);
	await page.keyboard.press("Alt+ArrowLeft");
	await page.keyboard.press("Alt+ArrowLeft");
	await page.keyboard.press("Alt+ArrowLeft");
	await expect.poll(async () => (await clipInStore(page, "ending"))?.startTime).toBeCloseTo(10.9, 4);
	// Still focused, and said once, where it ended up.
	expect(await focusedClip(page)).toBe("ending");
	await expect(said(page)).toContainText("Moved ending.mp4 to 0:10.9");
	await expect(clip(page, "ending")).toHaveAccessibleName("Video clip ending.mp4, 0:10.9 to 0:12.9");
	// The playhead did not move.
	expect(await playhead(page)).toBe(0);
});

test("Alt+Down moves the clip to the next track of its kind and keeps the focus on it", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("End");
	await page.keyboard.press("Alt+ArrowDown");
	await expect.poll(async () => (await clipInStore(page, "ending"))?.trackId).toBe("v2");
	await expect(said(page)).toContainText("Moved ending.mp4 to Video 2");
	await expect(clip(page, "ending")).toBeFocused();
	expect((await clipInStore(page, "ending"))?.startTime).toBe(10);
	// Below Video 2 there is no other video track.
	await page.keyboard.press("Alt+ArrowDown");
	await expect(said(page)).toContainText("No track to move ending.mp4 to");
	expect((await clipInStore(page, "ending"))?.trackId).toBe("v2");
	// The arrows still walk from where it is now.
	await page.keyboard.press("ArrowLeft");
	expect(await focusedClip(page)).toBe("cutaway");
});

test("the trim handles are sliders: arrows trim by a frame or a second, one undo step for each press", async ({
	page,
}) => {
	await tabToClips(page);
	await page.keyboard.press("ArrowRight");
	// middle is 5–9.
	await page.keyboard.press("Tab");
	const start = page.getByRole("slider", { name: "Start of middle.mp4" });
	await expect(start).toBeFocused();
	await expect(start).toHaveAttribute("aria-valuetext", "0:05");
	await page.keyboard.press("Shift+ArrowRight");
	await expect(start).toHaveAttribute("aria-valuetext", "0:06");
	await expect(said(page)).toContainText("Start trimmed to 0:06");
	await expect
		.poll(() => clipInStore(page, "middle"))
		// The same result a drag of this handle gives (services/trim-history.ts records both).
		.toMatchObject({ startTime: 6, duration: 3 });
	expect(await playhead(page), "the handle's arrows did not step the playhead").toBe(0);

	await page.keyboard.press("Tab");
	const end = page.getByRole("slider", { name: "End of middle.mp4" });
	await expect(end).toBeFocused();
	for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
	await expect(end).toHaveAttribute("aria-valuetext", "0:08.9");
	await expect(said(page)).toContainText("End trimmed to 0:08.9");
	await expect.poll(async () => (await clipInStore(page, "middle"))?.duration).toBeCloseTo(2.9, 4);

	// Escape goes back to the clip, which now reads its new times.
	await page.keyboard.press("Escape");
	expect(await focusedClip(page)).toBe("middle");
	await expect(clip(page, "middle")).toHaveAccessibleName("Video clip middle.mp4, 0:06 to 0:08.9");

	// Each key press was its own step: one undo takes back one frame of the end.
	await page.keyboard.press("ControlOrMeta+z");
	await expect.poll(async () => (await clipInStore(page, "middle"))?.duration).toBeCloseTo(2.9 + 1 / 30, 4);
	expect((await clipInStore(page, "middle"))?.startTime).toBe(6);
});

test("titles move and trim by the same keys", async ({ page }) => {
	await tabToClips(page);
	for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
	expect(await focusedClip(page)).toBe("title");
	await page.keyboard.press("Alt+Shift+ArrowRight");
	await expect(clip(page, "title")).toHaveAccessibleName("Text clip Spring sale, 0:03 to 0:06");
	await expect(said(page)).toContainText("Moved Spring sale to 0:03");
	await expect(clip(page, "title")).toBeFocused();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Tab");
	await expect(page.getByRole("slider", { name: "End of Spring sale" })).toBeFocused();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(clip(page, "title")).toHaveAccessibleName("Text clip Spring sale, 0:03 to 0:07");
	await expect(said(page)).toContainText("End trimmed to 0:07");
});

test("splitting at the playhead is announced", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("ArrowRight");
	await page.evaluate(() => window.__timelineKeys.setPlayhead(7));
	await page.keyboard.press("s");
	await expect(page.locator("[data-timeline-clip]")).toHaveCount(10);
	await expect(said(page)).toContainText("Split at 0:07");
});

// Stage 3: the playhead, markers and keyframes.

/** Tab on from the clips until the focus is on an element that matches. */
async function tabOnTo(page: Page, selector: string): Promise<void> {
	await tabToClips(page);
	const there = () => page.evaluate((sel) => document.activeElement?.matches(sel) ?? false, selector);
	for (let i = 0; i < 20 && !(await there()); i++) await page.keyboard.press("Tab");
	expect(await there(), `Tab reaches ${selector}`).toBe(true);
}
const focusedName = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? null);

test("the playhead is a slider: arrows step a frame or a second, Home and End go to the ends", async ({ page }) => {
	const slider = page.getByRole("slider", { name: "Playhead" });
	// It is a Tab stop of its own, before the clips.
	await page.locator("#before").focus();
	for (let i = 0; i < 60 && !(await slider.evaluate((el) => el === document.activeElement)); i++) {
		await page.keyboard.press("Tab");
	}
	await expect(slider).toBeFocused();
	await expect(slider).toHaveAttribute("aria-valuetext", "0:00");
	await page.keyboard.press("ArrowRight");
	// One frame, once: the shortcut service did not step it as well.
	expect(await playhead(page)).toBeCloseTo(1 / 30, 5);
	await page.keyboard.press("Shift+ArrowRight");
	expect(await playhead(page)).toBeCloseTo(1 + 1 / 30, 5);
	await expect(slider).toHaveAttribute("aria-valuetext", "0:01");
	await page.keyboard.press("End");
	expect(await playhead(page)).toBe(12);
	await expect(slider).toHaveAttribute("aria-valuetext", "0:12");
	await expect(slider).toHaveAttribute("aria-valuenow", "12");
	await page.keyboard.press("Home");
	expect(await playhead(page)).toBe(0);
	await expect(slider).toBeFocused();
});

test("markers are one Tab stop: arrows move between them, Enter seeks, F2 renames, Delete removes", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addMarkersAndKeyframes());
	await expect(page.locator("[data-marker-button]")).toHaveCount(3);
	await expect(page.locator('[data-marker-button][tabindex="0"]')).toHaveCount(1);
	await tabOnTo(page, "[data-marker-button]");
	expect(await focusedName(page)).toBe("Marker Intro at 0:02");
	await page.keyboard.press("ArrowRight");
	expect(await focusedName(page)).toBe("Marker Hook at 0:06");
	expect(await playhead(page), "the arrow did not step the playhead").toBe(0);

	await page.keyboard.press("Enter");
	expect(await playhead(page)).toBe(6);
	await expect(said(page)).toContainText("Playhead at 0:06");

	await page.keyboard.press("F2");
	await expect(page.locator("[data-marker] input")).toBeFocused();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("Chorus");
	await page.keyboard.press("Enter");
	await expect(page.getByRole("button", { name: "Marker Chorus at 0:06" })).toBeFocused();

	// Tab reaches the marker's own Rename and Remove buttons.
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Edit marker" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Remove marker" })).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Shift+Tab");

	await page.keyboard.press("Delete");
	await expect(page.locator("[data-marker-button]")).toHaveCount(2);
	await expect(said(page)).toContainText("Removed marker Chorus");
	await expect(page.getByRole("button", { name: "Marker Outro at 0:11" })).toBeFocused();
	// No clip was deleted with it.
	await expect(page.locator("[data-timeline-clip]")).toHaveCount(9);
	await page.keyboard.press("Home");
	expect(await focusedName(page)).toBe("Marker Intro at 0:02");
	await expect(page.locator('[data-marker-button][tabindex="0"]')).toHaveCount(1);
});

test("after a click on a marker the arrows step the playhead, and Delete does not remove it", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addMarkersAndKeyframes());
	await page.getByRole("button", { name: "Marker Hook at 0:06" }).click();
	expect(await playhead(page)).toBe(6);
	await page.keyboard.press("ArrowRight");
	expect(await playhead(page)).toBeGreaterThan(6);
	await page.keyboard.press("Delete");
	await expect(page.locator("[data-marker-button]")).toHaveCount(3);
});

test("keyframes are buttons: arrows move between them and their rows, Alt+arrows move one, Enter opens it, Delete deletes it", async ({
	page,
}) => {
	await page.evaluate(() => window.__timelineKeys.addMarkersAndKeyframes());
	await expect(page.locator("[data-keyframe-marker]")).toHaveCount(3);
	await expect(page.locator('[data-keyframe-marker][tabindex="0"]')).toHaveCount(1);
	await tabOnTo(page, "[data-keyframe-marker]");
	// Walk to the opacity row's first keyframe, wherever Tab landed.
	const opacityFirst = "Opacity keyframe at 0:05";
	for (const key of ["Home", "ArrowUp", "ArrowDown", "ArrowDown"]) {
		if ((await focusedName(page)) === opacityFirst) break;
		await page.keyboard.press(key);
		if (key !== "Home") await page.keyboard.press("Home");
	}
	expect(await focusedName(page)).toBe(opacityFirst);
	await page.keyboard.press("ArrowRight");
	expect(await focusedName(page)).toBe("Opacity keyframe at 0:07");
	expect(await playhead(page), "the arrow did not step the playhead").toBe(0);

	// Alt+Shift+Right: a second later, still focused, and read out.
	await page.keyboard.press("Alt+Shift+ArrowRight");
	await expect.poll(() => focusedName(page)).toBe("Opacity keyframe at 0:08");
	await expect(said(page)).toContainText("Keyframe moved to 0:08");
	expect((await page.evaluate(() => window.__timelineKeys.keyframes("middle"))).find((k) => k.id === "kf-o2")?.time).toBe(3);
	// The clip did not move with it.
	expect((await clipInStore(page, "middle"))?.startTime).toBe(5);

	// Enter opens the keyframe with its value focused; Escape comes back to it.
	await page.keyboard.press("Enter");
	await expect(page.locator("[data-keyframe-popover] input").first()).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.locator("[data-keyframe-popover]")).toHaveCount(0);
	await expect.poll(() => focusedName(page)).toBe("Opacity keyframe at 0:08");

	await page.keyboard.press("Delete");
	await expect(page.locator("[data-keyframe-marker]")).toHaveCount(2);
	await expect(said(page)).toContainText("Keyframe deleted");
	await expect.poll(() => focusedName(page)).toBe(opacityFirst);
	await expect(page.locator("[data-timeline-clip]")).toHaveCount(9);
});

// Stage 4: what only a drag did.

test("Shift+F10 opens a clip's menu; Move to time moves it to a typed time and gives the focus back", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("middle");
	await page.keyboard.press("Shift+F10");
	await page.getByRole("menuitem", { name: "Move to time…" }).press("Enter");

	const dialog = page.getByRole("dialog", { name: "Move middle.mp4" });
	const field = dialog.getByLabel("Start time");
	await expect(field).toBeFocused();
	await expect(field).toHaveValue("0:05");
	// Not a time: the dialog stays and says what to type.
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("soon");
	await page.keyboard.press("Enter");
	await expect(field).toHaveAttribute("aria-invalid", "true");
	await expect(dialog.getByRole("alert")).toContainText("Enter a time like 1:05");
	expect((await clipInStore(page, "middle"))?.startTime).toBe(5);

	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("0:13.5");
	await page.keyboard.press("Enter");
	await expect(dialog).toHaveCount(0);
	await expect.poll(async () => (await clipInStore(page, "middle"))?.startTime).toBe(13.5);
	await expect(said(page)).toContainText("Moved middle.mp4 to 0:13.5");
	await expect.poll(() => focusedClip(page)).toBe("middle");
	await expect(clip(page, "middle")).toHaveAccessibleName("Video clip middle.mp4, 0:13.5 to 0:17.5");

	// Escape leaves the clip where it is, with the focus.
	await page.keyboard.press("Shift+F10");
	await page.getByRole("menuitem", { name: "Move to time…" }).press("Enter");
	await expect(page.getByLabel("Start time")).toHaveValue("0:13.5");
	await page.keyboard.press("Escape");
	await expect.poll(() => focusedClip(page)).toBe("middle");
	expect((await clipInStore(page, "middle"))?.startTime).toBe(13.5);
});

test("Move to track lists the other unlocked tracks of the clip's kind and moves it there", async ({ page }) => {
	await tabToClips(page);
	await page.keyboard.press("End");
	expect(await focusedClip(page)).toBe("ending");
	await page.keyboard.press("Shift+F10");
	await page.getByRole("menuitem", { name: "Move to track" }).press("Enter");
	// Video 2 only: not its own track, not the audio, title, graphics or 3D rows.
	const choices = page.getByRole("menu").last().getByRole("menuitem");
	await expect(choices).toHaveText(["Video 2"]);
	await choices.first().press("Enter");
	await expect.poll(async () => (await clipInStore(page, "ending"))?.trackId).toBe("v2");
	expect((await clipInStore(page, "ending"))?.startTime).toBe(10);
	await expect(said(page)).toContainText("Moved ending.mp4 to Video 2");
	await expect.poll(() => focusedClip(page)).toBe("ending");
});

test("a title has Move to time in its menu too", async ({ page }) => {
	await tabToClips(page);
	for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
	expect(await focusedClip(page)).toBe("title");
	await page.keyboard.press("Shift+F10");
	await page.getByRole("menuitem", { name: "Move to time…" }).press("Enter");
	await expect(page.getByRole("dialog", { name: "Move Spring sale" })).toBeVisible();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("8");
	await page.keyboard.press("Enter");
	await expect(clip(page, "title")).toHaveAccessibleName("Text clip Spring sale, 0:08 to 0:11");
	await expect(said(page)).toContainText("Moved Spring sale to 0:08");
});

test("a 3D clip has Move to time in its menu, and moves through its own engine", async ({ page }) => {
	await tabToClips(page);
	for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowDown");
	expect(await focusedClip(page)).toBe("scene");
	await page.keyboard.press("Shift+F10");
	await page.getByRole("menuitem", { name: "Move to time…" }).press("Enter");
	await expect(page.getByRole("dialog", { name: "Move Showroom" })).toBeVisible();
	await expect(page.getByLabel("Start time")).toHaveValue("0:01");
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("4");
	await page.keyboard.press("Enter");
	await expect(clip(page, "scene")).toHaveAccessibleName("3D clip Showroom, 0:04 to 0:10");
	await expect(said(page)).toContainText("Moved Showroom to 0:04");
	await expect.poll(() => focusedClip(page)).toBe("scene");
});

test("an assistant's edits are said once, as one summary", async ({ page }) => {
	await page.evaluate(() =>
		window.__timelineKeys.assistantMoves([
			["middle", 6],
			["ending", 11],
		]),
	);
	await expect(said(page)).toContainText("An assistant made 2 changes to the timeline: Move clip");
	await expect(said(page)).not.toContainText("Moved middle.mp4");
});

test("library files are Tab stops: Enter adds one to the timeline, and its buttons show on focus", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.mountLibrary());
	const beach = page.locator('[data-library-item="lib-beach"]');
	await expect(beach).toHaveAccessibleName("beach.mp4");
	await expect(beach.getByTitle("Add to timeline")).toHaveCount(0);
	await page.locator("#after").focus();
	await page.keyboard.press("Tab");
	await expect(beach).toBeFocused();
	await expect(beach.getByTitle("Add to timeline")).toBeVisible();
	await page.keyboard.press("Enter");
	expect(await page.evaluate(() => window.__timelineKeys.libraryAdds())).toEqual(["lib-beach"]);
	// Tab goes through the file's own buttons, then on to the next file.
	await page.keyboard.press("Tab");
	await expect(beach.getByTitle("Add to timeline")).toBeFocused();
	for (let i = 0; i < 6 && !(await page.locator('[data-library-item="lib-logo"]').evaluate((el) => el === document.activeElement)); i++) {
		await page.keyboard.press("Tab");
	}
	await expect(page.locator('[data-library-item="lib-logo"]')).toBeFocused();
	await page.keyboard.press("Enter");
	expect(await page.evaluate(() => window.__timelineKeys.libraryAdds())).toEqual(["lib-beach", "lib-logo"]);
});

test("a marker's Rename and Remove buttons are at least 24px", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addMarkersAndKeyframes());
	await tabOnTo(page, "[data-marker-button]");
	const marker = page.locator('[data-marker="m-intro"]');
	for (const name of ["Edit marker", "Remove marker"]) {
		const box = await marker.getByRole("button", { name, exact: true }).boundingBox();
		expect(box, name).not.toBeNull();
		expect(box!.width, name).toBeGreaterThanOrEqual(24);
		expect(box!.height, name).toBeGreaterThanOrEqual(24);
	}
});

/** The point on Video 2's lane at 0:05 (the start of middle.mp4 on the row above; Video 2 is empty there). */
async function videoTwoAtFive(page: Page): Promise<{ x: number; y: number }> {
	const middle = await clip(page, "middle").boundingBox();
	const lane = await page.locator('[data-track-row="v2"]').boundingBox();
	if (!middle || !lane) throw new Error("no layout");
	return { x: middle.x + 1, y: lane.y + lane.height / 2 };
}

test("a caption file dropped on the timeline adds its captions, later by the drop's time", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addCaptions());
	const { x, y } = await videoTwoAtFive(page);
	const vtt = "WEBVTT\n\n00:01.000 --> 00:02.000\nFirst\n\n00:03.000 --> 00:04.500\nSecond";
	await page.evaluate(([px, py, text]) => window.__timelineKeys.drop(px, py, { file: { name: "talk.vtt", text } }), [x, y, vtt] as const);
	await expect.poll(async () => (await page.evaluate(() => window.__timelineKeys.subtitles())).length).toBe(4);
	const subs = await page.evaluate(() => window.__timelineKeys.subtitles());
	// The two already there stay; the file's two start 5 s later than in the file.
	expect(subs.map((s) => s.id)).toEqual(expect.arrayContaining(["cap-hello", "cap-sale"]));
	const added = subs.filter((s) => !s.id.startsWith("cap-")).map((s) => [s.startTime, s.endTime]);
	expect(added).toEqual([
		[6, 7],
		[8, 9.5],
	]);
	await expect(said(page)).toContainText("Added 2 captions from talk.vtt");
});

test("a 3D model dropped on the timeline goes into the 3D scene at the drop's time", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addModelItem());
	const { x, y } = await videoTwoAtFive(page);
	await page.evaluate(([px, py]) => window.__timelineKeys.drop(px, py, { json: JSON.stringify({ mediaId: "lib-robot" }) }), [x, y] as const);
	await expect.poll(() => page.evaluate(() => window.__timelineKeys.objects())).toEqual([{ name: "robot", startTime: 5, duration: 5 }]);
	// The scene (1–7) widened to hold five seconds of it.
	expect(await page.evaluate(() => window.__timelineKeys.scenes())).toEqual([{ startTime: 1, duration: 9 }]);
});

test("the presenter's Add button dropped on the timeline adds the presenter at the drop's time", async ({ page }) => {
	const { x, y } = await videoTwoAtFive(page);
	await page.evaluate(([px, py]) => window.__timelineKeys.drop(px, py, { panel: "presenter" }), [x, y] as const);
	expect(await page.evaluate(() => window.__timelineKeys.panelDrops())).toEqual([["presenter", 5]]);
	// On the empty area under the tracks too.
	const region = await page.locator("[data-timeline-tracks]").boundingBox();
	if (!region) throw new Error("no layout");
	await page.evaluate(([px, py]) => window.__timelineKeys.drop(px, py, { panel: "presenter" }), [x, region.y + region.height - 10] as const);
	expect((await page.evaluate(() => window.__timelineKeys.panelDrops())).length).toBe(2);
});

test("the captions track's + menu imports a caption file, the way in without a drag", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addCaptions());
	const plus = page.locator('[data-tour="track-add"][data-track-type="captions"]').first();
	await plus.focus();
	await page.keyboard.press("Enter");
	const item = page.getByRole("menuitem", { name: "Import captions file (.srt, .vtt)…" });
	await expect(item).toBeVisible();
	const chooser = page.waitForEvent("filechooser");
	await item.press("Enter");
	await (await chooser).setFiles({ name: "talk.srt", mimeType: "text/plain", buffer: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nFrom the menu\n") });
	await expect.poll(async () => (await page.evaluate(() => window.__timelineKeys.subtitles())).length).toBe(3);
});

test("a track's + buttons answer a press anywhere in 24px", async ({ page }) => {
	const buttons = page.locator('[data-tour="track-add"]');
	expect(await buttons.count()).toBeGreaterThan(0);
	// The first is a track header's, the last a lane's.
	for (const button of [buttons.first(), buttons.last()]) {
		await button.scrollIntoViewIfNeeded();
		// Measured and pressed in one step, and the press has to reach this button. The lane's sits
		// at the playhead, at the start of the lane here, beside the track names: another track's +
		// there once answered for it, on the frames before the names caught up with the scroll.
		const missed = await button.evaluate((el) => {
			const box = el.getBoundingClientRect();
			const cx = box.x + box.width / 2;
			const cy = box.y + box.height / 2;
			return [[-11.5, 0], [11.5, 0], [0, -11.5], [0, 11.5]]
				.filter(([dx, dy]) => document.elementFromPoint(cx + dx, cy + dy)?.closest('[data-tour="track-add"]') !== el)
				.map(([dx, dy]) => `${dx},${dy} from the centre`);
		});
		expect(missed).toEqual([]);
	}
});

test("a track's menu button opens its menu: Move up and Move down reorder it, Height sets its height", async ({ page }) => {
	const options = page.getByRole("button", { name: "Options for Video 2" });
	await options.focus();
	await expect(options).toBeVisible();
	await page.keyboard.press("Enter");
	await page.getByRole("menuitem", { name: "Move up" }).press("Enter");
	await expect.poll(() => page.evaluate(() => window.__timelineKeys.trackOrder().slice(0, 2))).toEqual(["v2", "v1"]);
	await expect(said(page)).toContainText("Moved Video 2 up");
	await expect(options).toBeFocused();

	// First now: it cannot go further up.
	await page.keyboard.press("Enter");
	await expect(page.getByRole("menuitem", { name: "Move up" })).toBeDisabled();
	await page.getByRole("menuitem", { name: "Move down" }).press("Enter");
	await expect.poll(() => page.evaluate(() => window.__timelineKeys.trackOrder().slice(0, 2))).toEqual(["v1", "v2"]);
	await expect(said(page)).toContainText("Moved Video 2 down");
	await expect(options).toBeFocused();

	await page.keyboard.press("Enter");
	await page.getByRole("menuitem", { name: "Height" }).press("Enter");
	await expect(page.getByRole("menuitemradio", { name: "Medium" })).toBeChecked();
	await page.getByRole("menuitemradio", { name: "Large", exact: true }).press("Enter");
	await expect
		.poll(() => page.locator('[data-track-header="v2"]').evaluate((el) => el.getBoundingClientRect().height))
		.toBe(120);
});

test("titles, graphics and 3D clips still take a click inside their track's grid", async ({ page }) => {
	await clip(page, "title").click();
	expect(await selected(page)).toEqual(["title"]);
	await clip(page, "scene").click({ position: { x: 5, y: 5 } });
	expect(await selected(page)).toEqual(["scene"]);
	const shape = page.locator('[data-timeline-clip]:not([data-timeline-clip="title"])').filter({ hasText: /Rectangle/i }).first();
	if (await shape.count()) {
		await shape.click({ position: { x: 5, y: 5 } });
		expect(await selected(page)).toHaveLength(1);
		expect(await selected(page)).not.toEqual(["scene"]);
	}
});

const subtitles = (page: Page) => page.evaluate(() => window.__timelineKeys.subtitles());

test("captions are clips too: named, reached by the arrows, moved, trimmed and deleted by keyboard", async ({ page }) => {
	await page.evaluate(() => window.__timelineKeys.addCaptions());
	const hello = clip(page, "cap-hello");
	await expect(hello).toHaveAttribute("role", "gridcell");
	await expect(hello).toHaveAccessibleName(/Caption.*Hello there.*0:01/);
	await expect(page.getByRole("grid", { name: /Captions/ })).toHaveCount(1);

	// Down from the lowest clip above lands in the captions lane; the selection follows.
	await tabToClips(page);
	for (let i = 0; i < 12 && !(await focusedClip(page))?.startsWith("cap-"); i++) await page.keyboard.press("ArrowDown");
	expect(await focusedClip(page)).toMatch(/^cap-/);
	await page.keyboard.press("Home");
	expect(await focusedClip(page)).toBe("cap-hello");
	expect(await page.evaluate(() => window.__timelineKeys.selection())).toEqual([{ type: "subtitle", id: "cap-hello" }]);
	await page.keyboard.press("ArrowRight");
	expect(await focusedClip(page)).toBe("cap-sale");

	// Alt+Shift+Right moves it a second, and its word timings with it.
	await page.keyboard.press("Alt+Shift+ArrowRight");
	await expect.poll(async () => (await subtitles(page))[1]).toEqual({ id: "cap-sale", startTime: 5, endTime: 7, words: [5, 5.5] });
	await expect(said(page)).toContainText(/Moved .*The sale starts now/);
	expect(await focusedClip(page)).toBe("cap-sale");

	// Tab reaches its start handle, a slider; Shift+Right trims a second off.
	await page.keyboard.press("Tab");
	await expect(page.locator(":focus")).toHaveAttribute("role", "slider");
	await page.keyboard.press("Shift+ArrowRight");
	await expect.poll(async () => (await subtitles(page))[1].startTime).toBe(6);
	expect((await subtitles(page))[1].endTime).toBe(7);
	await page.keyboard.press("Escape");
	expect(await focusedClip(page)).toBe("cap-sale");

	// Delete removes the caption and says so; the focus goes to the one left.
	await page.keyboard.press("Delete");
	await expect.poll(async () => (await subtitles(page)).map((s) => s.id)).toEqual(["cap-hello"]);
	await expect(said(page)).toContainText("Deleted caption The sale starts now");
	await expect.poll(() => focusedClip(page)).toBe("cap-hello");

	// Its menu, from the keyboard: Move to time… moves it, word timings and all.
	await page.keyboard.press("Shift+F10");
	await page.getByRole("menuitem", { name: "Move to time…" }).click();
	const field = page.locator("[data-move-to-time]");
	await expect(field).toHaveValue("0:01");
	await field.fill("0:10");
	await page.keyboard.press("Enter");
	await expect.poll(async () => (await subtitles(page))[0]).toMatchObject({ id: "cap-hello", startTime: 10, endTime: 12 });
	await expect.poll(() => focusedClip(page)).toBe("cap-hello");
	await page.keyboard.press("Shift+F10");
	await expect(page.getByRole("menuitem", { name: "Remove caption" })).toBeVisible();
	await page.keyboard.press("Escape");

	// A caption still takes a click and a drag.
	await page.locator("#after").click();
	await hello.click({ position: { x: 20, y: 8 } });
	expect(await page.evaluate(() => window.__timelineKeys.selection())).toEqual([{ type: "subtitle", id: "cap-hello" }]);
});

test("a read-only timeline is walked and read by keyboard, and nothing in it changes", async ({ page }) => {
	await page.evaluate(() => {
		window.__timelineKeys.addCaptions();
		window.__timelineKeys.addMarkersAndKeyframes();
	});
	await tabToClips(page);
	const first = await focusedClip(page);
	await page.keyboard.press("ArrowRight");
	const second = await focusedClip(page);
	expect(second).not.toBe(first);
	// Nothing is selected, moved or deleted; a move says why.
	expect(await page.evaluate(() => window.__timelineKeys.selection())).toEqual([]);
	await page.keyboard.press("Enter");
	expect(await page.evaluate(() => window.__timelineKeys.selection())).toEqual([]);
	const before = await clipInStore(page, second as string);
	await page.keyboard.press("Alt+ArrowRight");
	await expect(said(page)).toContainText("This timeline is read-only");
	await page.keyboard.press("Delete");
	await page.keyboard.press("Shift+F10");
	await expect(page.getByRole("menu")).toHaveCount(0);
	expect(await clipInStore(page, second as string)).toEqual(before);
	// No trim sliders and no track menu buttons.
	await expect(page.locator("[data-timeline-tracks] [role=slider]")).toHaveCount(0);
	await expect(page.locator("[data-track-menu]")).toHaveCount(0);
	// A caption is reached and stays.
	await clip(page, "cap-hello").focus();
	await page.keyboard.press("Delete");
	await page.keyboard.press("Alt+ArrowRight");
	expect((await subtitles(page))[0]).toMatchObject({ id: "cap-hello", startTime: 1, endTime: 3 });
	// A marker seeks; it is not renamed or removed.
	await page.locator("[data-marker-button]").first().focus();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Enter");
	await page.keyboard.press("F2");
	await expect(page.locator("[data-marker-button] input, input[data-marker-rename]")).toHaveCount(0);
	await page.keyboard.press("Delete");
	expect(await page.evaluate(() => window.__timelineKeys.markers())).toHaveLength(3);
	// The playhead still moves.
	await page.locator("[data-playhead-slider]").focus();
	await page.keyboard.press("Home");
	await page.keyboard.press("Shift+ArrowRight");
	expect(await playhead(page)).toBe(1);
});

test("on a phone the touch paths are as they were, and a keyboard attached to it still works", async ({ browser }) => {
	const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
	const page = await context.newPage();
	try {
		await openTimeline(page, "phone");
		await page.evaluate(() => window.__timelineKeys.addCaptions());
		// A tap selects a clip, a title and a caption, and gives none of them the keyboard's keys.
		for (const id of ["middle", "title"]) {
			await clip(page, id).tap();
			expect(await selected(page), id).toEqual([id]);
		}
		await clip(page, "cap-hello").tap({ position: { x: 12, y: 8 } });
		expect(await page.evaluate(() => window.__timelineKeys.selection())).toEqual([{ type: "subtitle", id: "cap-hello" }]);
		await expect(page.locator("[data-timeline-clip][data-clip-keys]")).toHaveCount(0);
		// The track menu button takes no touch: a tap where it sits reaches the header under it.
		expect(
			await page.locator("[data-track-menu]").first().evaluate((el) => getComputedStyle(el).pointerEvents),
		).toBe("none");
		// With a keyboard attached: Tab reaches a clip, the arrows walk, the button opens the menu.
		await tabToClips(page);
		const first = await focusedClip(page);
		await page.keyboard.press("ArrowUp");
		expect(await focusedClip(page)).not.toBe(first);
		await page.locator("[data-track-menu]").first().focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("menuitem", { name: "Move down" })).toBeVisible();
	} finally {
		await context.close();
	}
});

test("the shortcuts overlay lists the timeline's keys", async ({ page }) => {
	await page.locator("#before").focus();
	await page.keyboard.press("Shift+Slash");
	const help = page.locator("[data-timeline-keyboard-help]");
	await expect(help).toBeVisible();
	await expect(help.getByRole("heading", { name: "Timeline by keyboard" })).toBeVisible();
	await expect(help.getByText("Open the clip's menu (Move to time, Move to track)")).toBeVisible();
	await expect(help.getByText("Shift+F10")).toBeVisible();
	// The older sections read their text from the messages.
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByRole("heading", { name: "Keyboard Shortcuts" })).toBeVisible();
	await expect(dialog.getByText("Ripple Delete", { exact: true })).toBeVisible();
	await expect(dialog.getByText("Remove selected clips and close the gap on that track")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Playback" })).toBeVisible();
	// The search narrows it like the rest.
	await page.getByRole("dialog").getByRole("textbox").first().fill("trim");
	await expect(help.locator("dt")).toHaveText(["Trim the clip's start or end"]);
});
