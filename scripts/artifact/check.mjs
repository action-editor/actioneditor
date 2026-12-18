#!/usr/bin/env node
/**
 * Opens a built artifact folder in a real browser, the way the artifact
 * server serves one, and reports what went wrong. Publishes nothing.
 *
 *   node scripts/artifact/check.mjs                  .artifact
 *   node scripts/artifact/check.mjs <folder>         another build (AE_ARTIFACT_OUT)
 *   PORT=4950 SHOTS=/tmp/shots node scripts/artifact/check.mjs
 *   SERVE=1 node scripts/artifact/check.mjs          only serve, to look by hand
 *   DESKTOP=1 node scripts/artifact/check.mjs        also the floating window and global
 *                                                    shortcuts, against a stand-in desktop API
 *
 * The folder is served under /_f/check-1/ and nothing is served at the root,
 * as an artifact's files are: a root path the build or bridge.js failed to
 * move shows up here as a 404. Files kept in the artifact's asset storage
 * (ae-bridge/assets.json: FFmpeg's and the AI libraries' WebAssembly) are not
 * in the folder, so what needs them is not exercised.
 *
 * With no Claude desktop API on the page, bridge.js waits ten seconds for
 * one, then reloads once into the browser editor (desktop/src/artifact/
 * page-bridge.ts: goBrowser), which is what a viewer on claude.ai gets. The
 * check waits for that, then:
 *
 *   1. the editor has mounted (its toolbar and timeline are on the page)
 *   2. a text clip is added from the Text panel, and the project store shows it
 *   3. after a reload the same project opens with the clip still there
 *
 * Exits 1 on an uncaught error, a file the page asked for and did not get,
 * or a failed step.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = path.resolve(ROOT, process.argv[2] || ".artifact");
const PORT = Number(process.env.PORT || 4950);
const SHOTS = process.env.SHOTS;
const BASE = "/_f/check-1/";

if (!fs.existsSync(path.join(OUT, "index.html"))) {
	console.error(`[artifact:check] no page at ${OUT}: build it first (pnpm artifact:build)`);
	process.exit(2);
}

// The types the artifact server serves (scripts/artifact/build.mjs: SERVED), as far as a page cares.
const TYPES = {
	html: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	json: "application/json",
	wasm: "application/wasm",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	woff2: "font/woff2",
	woff: "font/woff",
	ttf: "font/ttf",
	mp3: "audio/mpeg",
	mp4: "video/mp4",
	webm: "video/webm",
	wav: "audio/wav",
	txt: "text/plain; charset=utf-8",
	ts: "text/plain; charset=utf-8",
};

const server = http.createServer((req, res) => {
	const url = new URL(req.url, "http://localhost");
	let rel = decodeURIComponent(url.pathname);
	if (!rel.startsWith(BASE)) {
		res.writeHead(404).end("not in the artifact's folder");
		return;
	}
	rel = rel.slice(BASE.length) || "index.html";
	const file = path.join(OUT, rel);
	if (!file.startsWith(OUT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
		res.writeHead(404).end("no such file");
		return;
	}
	res.writeHead(200, { "content-type": TYPES[path.extname(file).slice(1).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" });
	fs.createReadStream(file).pipe(res);
});
await new Promise((resolve, reject) => server.once("error", reject).listen(PORT, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${PORT}`;
console.log(`[artifact:check] ${path.relative(ROOT, OUT) || OUT} at ${origin}${BASE}`);
if (process.env.SERVE === "1") await new Promise(() => {});

if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const shot = async (page, name) => {
	if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }).catch(() => {});
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
// DESKTOP=1: a stand-in for the Claude desktop API of an installed app that
// was not given full access (the shared copy), so the floating window and the
// global shortcuts run (desktop/src/artifact/floating.ts). It allows what is
// asked, keeps the answers across reloads, and records what the page set.
if (process.env.DESKTOP === "1") {
	await context.addInitScript(() => {
		const KEY = "__fakeDesktopPermissions";
		const perms = JSON.parse(localStorage.getItem(KEY) || "null") || { notifications: "prompt", shortcuts: "prompt", overlay: "prompt", "menu-bar": "unavailable", "full-access": "unavailable" };
		const fake = { options: [], shortcuts: {}, menus: [] };
		window.__aeFakeDesktop = fake;
		const desktop = {
			install: { state: async () => "installed", request: async () => "installed" },
			permissions: {
				state: async (name) => (name ? perms[name] || "unavailable" : { ...perms }),
				request: async (names) => {
					for (const name of names || Object.keys(perms)) if (perms[name] === "prompt") perms[name] = "granted";
					localStorage.setItem(KEY, JSON.stringify(perms));
					return { ...perms };
				},
				manage: async () => {},
			},
			window: {
				setOptions: async (options) => {
					fake.options.push(options);
					return { applied: "now", reloading: false, options };
				},
				show: async () => {},
				setVisibleOnAllWorkspaces: async () => {},
			},
			app: { dock: { setIcon: async () => ({ written: true }), setBadge: async () => true } },
			os: { platform: async () => "darwin", arch: async () => "arm64" },
			globalShortcut: {
				register: async (accelerator, callback) => {
					fake.shortcuts[accelerator] = callback;
					return true;
				},
			},
			Menu: { setApplicationMenu: async (template) => void fake.menus.push(template) },
			notification: { show: async () => {} },
		};
		// Claude's "sample": answers a fixed line and records what it was asked.
		fake.asked = [];
		const sample = async (input, options) => {
			fake.asked.push({ input, options: { modelTier: options?.modelTier, cache: options?.cache, images: (options?.images ?? []).map((b) => `${b.type} ${b.size}`) } });
			return { text: "CLAUDE-STAND-IN", truncated: false };
		};
		window.claude = { use: async (name) => (name === "desktop" ? desktop : name === "sample" ? sample : null) };
	});
}
const page = await context.newPage();
const pageErrors = [];
const consoleErrors = [];
const missing = [];
// The message and where it was thrown (the first frames of the stack).
page.on("pageerror", (err) =>
	pageErrors.push(
		[err.message.split("\n")[0], ...(err.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 3)]
			.map((l) => l.trim().replaceAll(`${origin}${BASE}`, ""))
			.join(" < "),
	),
);
page.on("console", (msg) => {
	if (msg.type() === "error") consoleErrors.push(msg.text().split("\n")[0].slice(0, 300));
});
page.on("response", (res) => {
	const url = new URL(res.url());
	if (url.origin === origin && res.status() >= 400) missing.push(`${res.status()} ${url.pathname}`);
});
page.on("requestfailed", (req) => {
	const url = new URL(req.url());
	if (url.origin === origin) missing.push(`failed ${url.pathname}`);
});

const failures = [];
const step = async (name, fn) => {
	try {
		const note = await fn();
		console.log(`  ok    ${name}${note ? `: ${note}` : ""}`);
		return true;
	} catch (err) {
		failures.push(name);
		console.log(`  FAIL  ${name}: ${err.message.split("\n")[0]}`);
		return false;
	}
};

/** The editor's own frame: its toolbar and the timeline under the preview. */
const editorMounted = async () => {
	const wait = Number(process.env.MOUNT_MS || 60_000);
	await page.waitForSelector("[data-tour='toolbar']", { timeout: wait });
	await page.waitForSelector("[data-tour='timeline']", { timeout: wait });
};

await page.goto(`${origin}${BASE}`, { waitUntil: "load", timeout: 120_000 });
await step("the page loads and the editor mounts", editorMounted);
// bridge.js gives up on the desktop API after ten seconds and reloads into the browser editor.
await step("bridge.js settles into the browser editor", async () => {
	await page.waitForFunction(() => localStorage.getItem("ae.artifact.mode") === "browser", null, { timeout: 30_000 });
	await page.waitForLoadState("load");
	await editorMounted();
	return "ae.artifact.mode = browser";
});
await page.waitForTimeout(Number(process.env.WAIT_MS || 3000));
await shot(page, "1-mounted");

// STEPS=0: only that it mounts.
if (process.env.STEPS !== "0" && failures.length === 0) await runEditSteps();
if (process.env.DESKTOP === "1" && failures.length === 0) await runDesktopSteps();

await shot(page, "9-end");
await browser.close();
server.close();

const unique = (list) => [...new Set(list)];
console.log(`  uncaught errors: ${pageErrors.length}`);
for (const e of unique(pageErrors).slice(0, 10)) console.log(`    ${e}`);
console.log(`  files not served: ${unique(missing).length}`);
for (const e of unique(missing).slice(0, 20)) console.log(`    ${e}`);
console.log(`  console errors: ${consoleErrors.length}`);
for (const e of unique(consoleErrors).slice(0, 15)) console.log(`    ${e}`);
if (SHOTS) console.log(`  screenshots: ${SHOTS}`);
const failed = failures.length > 0 || pageErrors.length > 0;
console.log(failed ? "[artifact:check] FAILED" : "[artifact:check] passed");
process.exit(failed ? 1 : 0);

/** The floating window and global shortcuts, against the stand-in desktop API. */
async function runDesktopSteps() {
	const fake = (read) => page.evaluate(read);
	/** Every clock on the page ("00:00:01:12"), to tell whether the playhead moved. */
	const clocks = () =>
		page.evaluate(() =>
			[...document.querySelectorAll("body *")]
				.filter((el) => el.children.length === 0 && /^\d{2}:\d{2}:\d{2}(:\d{2})?$/.test((el.textContent || "").trim()))
				.map((el) => el.textContent.trim())
				.join(" "),
		);
	await step("the app's window and menu are set for the editor", async () => {
		const got = await fake(() => ({ options: window.__aeFakeDesktop.options.at(-1), menus: window.__aeFakeDesktop.menus.at(-1)?.map((m) => m.label || m.role) }));
		if (!got.options || got.options.frame === false) throw new Error(`window options ${JSON.stringify(got.options)}`);
		if (!got.menus?.includes("Playback")) throw new Error(`menu ${JSON.stringify(got.menus)}`);
		return got.menus.join(", ");
	});
	await step("the menu turns the global shortcuts on", async () => {
		await fake(() => {
			const playback = window.__aeFakeDesktop.menus.at(-1).find((m) => m.label === "Playback");
			playback.submenu.find((item) => /Turn On Shortcuts/.test(item.label || "")).click();
		});
		await page.waitForFunction(() => Object.keys(window.__aeFakeDesktop.shortcuts).length === 4, null, { timeout: 10_000 });
		return (await fake(() => Object.keys(window.__aeFakeDesktop.shortcuts))).join(", ");
	});
	await step("the play shortcut moves the playhead, and stops it", async () => {
		const before = await clocks();
		await fake(() => window.__aeFakeDesktop.shortcuts["Alt+Shift+P"]());
		await page.waitForTimeout(1500);
		await fake(() => window.__aeFakeDesktop.shortcuts["Alt+Shift+P"]());
		await page.waitForTimeout(400);
		const after = await clocks();
		await page.waitForTimeout(600);
		const later = await clocks();
		if (!before || before === after) throw new Error(`clocks did not move: ${before}`);
		if (after !== later) throw new Error(`still playing: ${after} then ${later}`);
		return `${before} → ${after}`;
	});
	await step("Claude on the person's plan is offered to the editor", async () => {
		await page.waitForFunction(() => typeof window.actionEditorClaude?.complete === "function", null, { timeout: 15_000 });
		const got = await page.evaluate(() => window.actionEditorClaude.complete("hello", { modelTier: "quick" }));
		if (got.text !== "CLAUDE-STAND-IN") throw new Error(JSON.stringify(got));
	});
	await step("a picture goes to Claude with the question", async () => {
		const sent = await page.evaluate(async () => {
			const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], { type: "image/png" });
			await window.actionEditorClaude.complete("what is this?", { images: [png] });
			return window.__aeFakeDesktop.asked.at(-1).options.images;
		});
		if (sent?.[0] !== "image/png 8") throw new Error(JSON.stringify(sent));
		return sent[0];
	});
	await step("a file the shared copy lacks fails, and the page says where the feature works", async () => {
		const got = await page.evaluate(() => fetch("lib/ffmpeg/ffmpeg-core.wasm").then((r) => `answered ${r.status}`, (e) => `rejected: ${e.message}`));
		if (!got.startsWith("rejected")) throw new Error(got);
		await page.waitForTimeout(500);
		await shot(page, "4-missing");
		return got;
	});
	await step("the float shortcut makes the window the floating view", async () => {
		await page.setViewportSize({ width: 480, height: 298 });
		await Promise.all([page.waitForEvent("load", { timeout: 60_000 }), fake(() => void window.__aeFakeDesktop.shortcuts["Alt+Shift+F"]())]);
		await page.waitForSelector("action-editor-floating", { state: "attached", timeout: 30_000 });
		const options = await fake(() => window.__aeFakeDesktop.options.at(-1));
		if (options.frame !== false || options.alwaysOnTop !== true) throw new Error(`window options ${JSON.stringify(options)}`);
		await page.waitForSelector("canvas[data-ae-preview-canvas]", { state: "attached", timeout: 60_000 });
		await page.waitForTimeout(2500);
		await shot(page, "5-floating");
		// The picture in the floating view is the editor's preview: the title's white letters on black.
		const picture = await page.evaluate(async () => {
			await new Promise((r) => setTimeout(r, 500));
			const c = document.querySelector("action-editor-floating").shadowRoot.querySelector("canvas");
			if (!c.width) return { width: 0, lit: 0, hidden: c.hidden };
			const data = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
			let lit = 0;
			for (let i = 0; i < data.length; i += 4) if (data[i] > 128) lit++;
			return { width: c.width, height: c.height, lit, hidden: c.hidden };
		});
		if (picture.hidden || !picture.width) throw new Error(`no picture: ${JSON.stringify(picture)}`);
		if (!picture.lit) throw new Error(`the picture is blank: ${JSON.stringify(picture)}`);
		return `${picture.width}×${picture.height} picture, ${picture.lit} lit pixels`;
	});
	await step("the same shortcut brings the editor back", async () => {
		await page.waitForFunction(() => Boolean(window.__aeFakeDesktop.shortcuts["Alt+Shift+F"]), null, { timeout: 10_000 });
		await page.setViewportSize({ width: 1440, height: 900 });
		await Promise.all([page.waitForEvent("load", { timeout: 60_000 }), fake(() => void window.__aeFakeDesktop.shortcuts["Alt+Shift+F"]())]);
		await editorMounted();
		if (await page.locator("action-editor-floating").count()) throw new Error("the floating view is still on the page");
		const options = await fake(() => window.__aeFakeDesktop.options.at(-1));
		if (options.frame === false) throw new Error(`window options ${JSON.stringify(options)}`);
	});
}

async function runEditSteps() {
	// The welcome card over the editor, the first time a browser opens it.
	const asGuest = page.getByText("Continue as guest", { exact: true });
	if (await asGuest.isVisible().catch(() => false)) await asGuest.click();

	const added = await step("a text clip is added from the timeline", async () => {
		// Add Track → Text, then the new lane's own + → its first entry (a title).
		await page.click("[data-tour='add-track']");
		await page.click("[data-tour='add-track-text']");
		await page.click("[data-tour='track-add'][data-track-type='text']");
		const items = page.getByRole("menuitem");
		await items.first().waitFor({ timeout: 10_000 });
		const labels = await items.allTextContents();
		// A text lane offers a template component, then its own kind (headless Chromium reads English).
		await items.filter({ hasText: /title/i }).first().click();
		await timelineClip().waitFor({ timeout: 15_000 });
		return `menu: ${labels.map((l) => l.trim()).join(" | ")}`;
	});
	await page.waitForTimeout(1000);
	await shot(page, "2-text-clip");
	if (!added) return;

	await step("the project is saved in this browser", async () => {
		// The first-visit tour opens over the editor a moment after the welcome card closes.
		const skipTour = page.getByText("Skip Tour", { exact: true });
		if (await skipTour.isVisible().catch(() => false)) await skipTour.click();
		await page.click("[data-tour='save-template']");
		await page.waitForFunction(
			async () => {
				const names = (await indexedDB.databases()).map((d) => d.name);
				return names.length > 0;
			},
			null,
			{ timeout: 15_000 },
		);
		await page.waitForTimeout(2500);
	});

	await step("after a reload the same project opens with the clip", async () => {
		await page.reload({ waitUntil: "load" });
		await editorMounted();
		await timelineClip().waitFor({ timeout: 30_000 });
	});
	await page.waitForTimeout(1500);
	await shot(page, "3-after-reload");
}

/** The title clip on the timeline, by the text a new one carries (TrackAddButton: "New title"). */
function timelineClip() {
	return page.locator("[data-tour='timeline']").getByText("New title").first();
}
