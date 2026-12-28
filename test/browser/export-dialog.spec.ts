import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The export dialog, mounted and read the way a user reads it.
 *
 * The export pipeline was covered thoroughly at the engine level — every track
 * type through the still, GIF, MP4 and audio encoders — and all of it passed
 * while the dialog rendered three empty tabs. The shared `TabsContent` spread
 * its `children` onto Radix's `Content` and then overrode them with its own
 * self-closing `motion.div`, so every panel was dropped. It still occupied its
 * `min-h-[300px]`, so the dialog looked intact and simply offered no format,
 * resolution or quality control at all.
 *
 * Engine tests cannot see that, and neither can a source-level assertion that
 * the controls are written down. Only mounting the thing shows whether they
 * reach the screen.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "export-dialog-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		// The editor tree reaches the app through the "@/" alias.
		...specResolve(),
		// The editor tree pulls in libraries that read `process.env` at module
		// scope; there is no bundler shimming it here as Next would.
		banner: {
			js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };",
		},
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("export-dialog"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__exportDialogTest?.mount))
		.toBe("function");
});

async function mount(page: Page, kind: "video" | "audio" | "image") {
	await page.evaluate((k) => window.__exportDialogTest.mount(k), kind);
	await expect(page.getByRole("tab", { name: "Video" })).toBeVisible();
}

/** The panel for the open tab, which is what went missing. */
function panel(page: Page) {
	return page.locator('[role="tabpanel"][data-state="active"]');
}

// ── The regression itself ────────────────────────────────────────────────────

for (const kind of ["video", "audio", "image"] as const) {
	test(`the ${kind} tab renders a panel with controls in it`, async ({
		page,
	}) => {
		await mount(page, kind);

		const body = panel(page);
		await expect(body).toBeVisible();

		// The bug produced a panel of the right size holding nothing, so the
		// assertion has to be about content rather than the panel existing.
		await expect(
			body.locator("button, input, [role='combobox']").first(),
		).toBeVisible();
		expect(
			(await body.innerText()).trim().length,
			"the panel rendered no text: its children were dropped",
		).toBeGreaterThan(0);
	});
}

// ── The controls the user came for ───────────────────────────────────────────

test("video offers a format, a codec and a size", async ({ page }) => {
	await mount(page, "video");
	const body = panel(page);

	await expect(body.getByText("Format", { exact: true })).toBeVisible();
	await expect(body.getByText("Codec", { exact: true })).toBeVisible();
	await expect(body.getByText("Frame Rate", { exact: true })).toBeVisible();

	// Size is the half the complaint was actually about.
	await expect(body.getByText("Size", { exact: true })).toBeVisible();
	for (const quality of ["480p", "720p", "1080p", "4K"]) {
		await expect(
			body.getByRole("button", { name: new RegExp(`^${quality}`) }),
		).toBeVisible();
	}
	await expect(body.getByText("Custom width")).toBeVisible();
});

test("video format and codec list the encoders the engine supports", async ({
	page,
}) => {
	await mount(page, "video");
	const body = panel(page);

	// Options live in a portal that only exists once the select is open, so the
	// only way to know the choices are really offered is to open it.
	await body.getByRole("combobox").first().click();
	for (const format of ["MP4", "WebM", "MOV"]) {
		await expect(page.getByRole("option", { name: format })).toBeVisible();
	}
	await page.keyboard.press("Escape");

	await body.getByRole("combobox").nth(1).click();
	for (const codec of ["H.264", "H.265 (HEVC)", "VP9", "AV1"]) {
		await expect(page.getByRole("option", { name: codec })).toBeVisible();
	}
});

/** What the open tab's nth menu offers. */
async function options(page: Page, nth: number): Promise<string[]> {
	await panel(page).getByRole("combobox").nth(nth).click();
	const texts = await page.getByRole("option").allInnerTexts();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("option")).toHaveCount(0);
	return texts;
}

async function choose(page: Page, nth: number, name: string): Promise<void> {
	await panel(page).getByRole("combobox").nth(nth).click();
	await page.getByRole("option", { name, exact: true }).click();
}

type Request = {
	kind?: string;
	settings?: { format?: string; codec?: string; bitDepth?: number; audioSettings?: { format?: string; bitDepth?: number } };
};

async function startExport(page: Page): Promise<Request> {
	await page.getByRole("button", { name: /Start Export/ }).click();
	const requests = (await page.evaluate(() => window.__exportDialogTest.requests())) as Request[];
	expect(requests.length).toBe(1);
	return requests[0];
}

test("each video format offers the codecs and the sound its file can have", async ({ page }) => {
	// Menus on the settings tab: format, codec, frame rate, then the sound's codec, rate and size.
	const [CODEC, SOUND, SOUND_SIZE] = [1, 3, 5];
	await mount(page, "video");
	const plan = page.locator("[data-export-plan]");

	// An MP4's sound was AAC whatever was chosen here, MP3 and WAV among it.
	expect(await options(page, SOUND)).toEqual(["AAC"]);

	await choose(page, 0, "WebM");
	expect(await options(page, CODEC)).toEqual(["VP9", "AV1"]);
	expect(await options(page, SOUND)).toEqual(["Opus"]);
	await expect(plan).toContainText("VP9 WEBM");

	await choose(page, 0, "MOV");
	expect(await options(page, CODEC)).toEqual(["H.264", "H.265 (HEVC)", "VP9", "AV1"]);
	expect(await options(page, SOUND)).toEqual(["AAC", "WAV (uncompressed)"]);
	await choose(page, SOUND, "WAV (uncompressed)");
	// Uncompressed sound has a depth, not a bitrate.
	expect(await options(page, SOUND_SIZE)).toEqual(["16-bit", "24-bit", "32-bit float"]);
	expect(await startExport(page)).toMatchObject({
		kind: "video",
		settings: { format: "mov", codec: "h264", audioSettings: { format: "wav", bitDepth: 24 } },
	});
});

test("a WebM is asked for with the codec the dialog showed", async ({ page }) => {
	await mount(page, "video");
	await choose(page, 0, "WebM");
	expect(await startExport(page)).toMatchObject({ kind: "video", settings: { format: "webm", codec: "vp9" } });
});

test("no preset names ProRes, and the archive ones can be picked", async ({ page }) => {
	await mount(page, "video");
	const body = panel(page);
	await body.getByRole("button", { name: "Presets" }).click();
	for (const platform of ["Broadcast", "Archive"]) {
		await body.getByRole("button", { name: platform, exact: true }).click();
		await expect(body.getByRole("button", { name: platform === "Archive" ? /Archive 4K/ : /4K Master/ })).toBeVisible();
		expect(await body.innerText()).not.toContain("ProRes");
	}
	for (const name of [/Archive 4K/, /Archive 1080p/]) {
		await expect(body.getByRole("button", { name })).toBeEnabled();
		await expect(body.getByRole("button", { name })).toContainText("uncompressed 24-bit audio");
	}
});

test("an audio preset asks for an audio file, not for a video", async ({ page }) => {
	await mount(page, "video");
	const body = panel(page);
	await body.getByRole("button", { name: "Presets" }).click();
	await body.getByRole("button", { name: "Audio", exact: true }).click();
	await body.getByRole("button", { name: /WAV Lossless/ }).click();
	// There is no picture to give a size and codec for.
	await expect(page.locator("[data-export-plan]")).toHaveCount(0);
	expect(await startExport(page)).toMatchObject({ kind: "audio", settings: { format: "wav", bitDepth: 24 } });
});

test("audio offers a format and the sample settings", async ({ page }) => {
	await mount(page, "audio");
	const body = panel(page);

	await expect(body.getByText("Format", { exact: true })).toBeVisible();
	await expect(body.getByText("Sample rate")).toBeVisible();
	await expect(body.getByText("Channels")).toBeVisible();

	await body.getByRole("combobox").first().click();
	for (const format of ["WAV (uncompressed)", "AAC", "MP3"]) {
		await expect(page.getByRole("option", { name: format })).toBeVisible();
	}
});

test("image offers the still formats and a size", async ({ page }) => {
	await mount(page, "image");
	const body = panel(page);

	for (const format of ["PNG", "JPEG", "WebP", "Animated GIF"]) {
		await expect(body.getByRole("button", { name: format })).toBeVisible();
	}
	await expect(body.getByText("Size", { exact: true })).toBeVisible();
});

test("choosing Animated GIF swaps the single time for a range", async ({
	page,
}) => {
	await mount(page, "image");
	const body = panel(page);

	// A still renders one instant, so it asks for one time.
	await expect(body.getByText("Time (seconds)")).toBeVisible();
	await expect(body.getByText("End (seconds)")).toBeHidden();

	await body.getByRole("button", { name: "Animated GIF" }).click();

	await expect(body.getByText("Start (seconds)")).toBeVisible();
	await expect(body.getByText("End (seconds)")).toBeVisible();
	await expect(body.getByText("Loop forever")).toBeVisible();
	await expect(body.getByText("Time (seconds)")).toBeHidden();
});

test("both the still and the GIF can be filled from the playhead", async ({
	page,
}) => {
	await mount(page, "image");
	const body = panel(page);

	// The shortcut the original request asked for: "enter a time, or fill it
	// in from the playhead". It has to survive the switch to GIF.
	await expect(body.getByRole("button", { name: "Playhead" })).toBeVisible();
	await body.getByRole("button", { name: "Animated GIF" }).click();
	await expect(body.getByRole("button", { name: "Playhead" })).toBeVisible();
});

// ── That the dialog is not merely decorative ─────────────────────────────────

test("Start Export hands back a request describing what was picked", async ({
	page,
}) => {
	await mount(page, "image");
	const body = panel(page);

	await body.getByRole("button", { name: "WebP" }).click();
	await page.getByRole("button", { name: /Start Export/ }).click();

	const requests = (await page.evaluate(() =>
		window.__exportDialogTest.requests(),
	)) as Array<{ kind?: string; time?: number; settings?: { format?: string } }>;

	expect(requests.length, "no export request was emitted").toBe(1);
	expect(requests[0].kind).toBe("image");
	expect(
		requests[0].settings?.format,
		"the format picked in the UI has to reach the request",
	).toBe("webp");
	// Prefilled from the playhead the dialog was mounted with.
	expect(requests[0].time).toBe(2.5);
});

// ── Fast export ──────────────────────────────────────────────────────────────

type VideoRequest = {
	kind?: string;
	prepareSources?: boolean;
	settings?: { width?: number; height?: number; frameRate?: number; codec?: string; copyJoin?: string };
};

test("Fast export on a timeline with no video says so and asks for the normal export", async ({
	page,
}) => {
	await mount(page, "video");
	const block = page.locator("[data-fast-export]");
	await expect(block.getByText("Fast export", { exact: true })).toBeVisible();

	await block.getByRole("switch").click();
	await expect(block.locator("[data-fast-export-refused]")).toContainText(
		"the normal export will run",
	);

	await page.getByRole("button", { name: /Start Export/ }).click();
	const requests = (await page.evaluate(() => window.__exportDialogTest.requests())) as VideoRequest[];
	expect(requests.length).toBe(1);
	expect(requests[0].kind).toBe("video");
	expect(requests[0].settings?.copyJoin, "a refused fast export must not be asked for").toBeUndefined();
	expect(requests[0].settings?.width).toBe(1080);
});

test("Fast export on untouched footage shows the split and asks for a copy in the footage's format", async ({
	page,
}) => {
	test.skip(spawnSync("ffmpeg", ["-version"]).status !== 0, "ffmpeg is not installed");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-export-dialog-"));
	try {
		const source = path.join(dir, "source.mp4");
		// 640x360 at 25 fps: neither is what the dialog offers by default, so the
		// request can only carry them if they were read from the file.
		execFileSync("ffmpeg", [
			"-hide_banner", "-loglevel", "error", "-y",
			"-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
			"-t", "8", "-pix_fmt", "yuv420p",
			"-c:v", "libx264", "-preset", "veryfast", "-g", "50", "-profile:v", "high", source,
		]);
		await page.route(`${HARNESS_ORIGIN}/fixtures/fast-export.mp4`, (route) =>
			route.fulfill({ status: 200, contentType: "video/mp4", body: fs.readFileSync(source) }),
		);
		await page.evaluate(
			(url) => window.__exportDialogTest.loadVideoProject({ url, width: 1280, height: 720, duration: 8 }),
			`${HARNESS_ORIGIN}/fixtures/fast-export.mp4`,
		);
		await page.evaluate(() =>
			window.__exportDialogTest.mount("video", { width: 1280, height: 720, duration: 8 }),
		);

		const block = page.locator("[data-fast-export]");
		await block.getByRole("switch").click();
		await expect(block.locator("[data-fast-export-plan]")).toContainText("0:08 copied without encoding");
		await expect(page.locator("[data-export-plan]")).toContainText("Fast export");
		await expect(page.locator("[data-export-plan]")).toContainText("640×360");

		await page.getByRole("button", { name: /Start Export/ }).click();
		const requests = (await page.evaluate(() => window.__exportDialogTest.requests())) as VideoRequest[];
		expect(requests.length).toBe(1);
		expect(requests[0].settings?.copyJoin).toBe("source");
		expect(requests[0].settings?.width).toBe(640);
		expect(requests[0].settings?.height).toBe(360);
		expect(requests[0].settings?.frameRate).toBe(25);
		expect(requests[0].settings?.codec).toBe("h264");
		expect(requests[0].prepareSources, "a copy keeps the footage as it is").toBe(false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a long video turns Fast export on by itself when the size stays as chosen, and only offers it otherwise", async ({
	page,
}) => {
	test.skip(spawnSync("ffmpeg", ["-version"]).status !== 0, "ffmpeg is not installed");
	test.setTimeout(120_000);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-export-long-"));
	try {
		// Ten minutes and ten seconds, small and slow so it is quick to make.
		const source = path.join(dir, "long.mp4");
		execFileSync("ffmpeg", [
			"-hide_banner", "-loglevel", "error", "-y",
			"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10",
			"-t", "610", "-pix_fmt", "yuv420p",
			"-c:v", "libx264", "-preset", "ultrafast", "-g", "50", "-profile:v", "high", source,
		]);
		await page.route(`${HARNESS_ORIGIN}/fixtures/long.mp4`, (route) =>
			route.fulfill({ status: 200, contentType: "video/mp4", body: fs.readFileSync(source) }),
		);
		const url = `${HARNESS_ORIGIN}/fixtures/long.mp4`;
		const block = page.locator("[data-fast-export]");

		// The canvas is the footage's size: nothing about the file changes, so it is on.
		await mount(page, "video");
		await page.evaluate((u) => window.__exportDialogTest.loadVideoProject({ url: u, width: 320, height: 180, duration: 610 }), url);
		await page.evaluate(() => window.__exportDialogTest.mount("video", { width: 320, height: 180, duration: 610 }));
		await expect(block.locator("[data-fast-export-auto]")).toContainText("Turned on because this video is 10:10 long");
		await expect(block.getByRole("switch")).toBeChecked();
		await expect(block.locator("[data-fast-export-plan]")).toContainText("10:10 copied without encoding");
		await page.getByRole("button", { name: /Start Export/ }).click();
		let requests = (await page.evaluate(() => window.__exportDialogTest.requests())) as VideoRequest[];
		expect(requests[0].settings?.copyJoin).toBe("source");
		expect(requests[0].settings?.width).toBe(320);

		// Switched off by hand, it stays off.
		await block.getByRole("switch").click();
		await expect(block.getByRole("switch")).not.toBeChecked();
		await expect(block.locator("[data-fast-export-auto]")).toHaveCount(0);
		await expect(block.locator("[data-fast-export-suggested]")).toContainText("Fast export would copy 10:10");
		await expect(block.getByRole("switch")).not.toBeChecked();

		// A canvas twice the footage's size: a copy would change the file's
		// size, so the switch is offered with what it would do, not turned on.
		await page.evaluate((u) => window.__exportDialogTest.loadVideoProject({ url: u, width: 640, height: 360, duration: 610 }), url);
		await page.evaluate(() => window.__exportDialogTest.mount("video", { width: 640, height: 360, duration: 610 }));
		await expect(block.locator("[data-fast-export-suggested]")).toContainText("as a 320×180 file");
		await expect(block.getByRole("switch")).not.toBeChecked();
		await page.getByRole("button", { name: /Start Export/ }).click();
		requests = (await page.evaluate(() => window.__exportDialogTest.requests())) as VideoRequest[];
		expect(requests.length).toBe(1);
		expect(requests[0].settings?.copyJoin).toBeUndefined();
		expect(requests[0].settings?.width).toBe(640);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
