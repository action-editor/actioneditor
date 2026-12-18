import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Links across the files on this computer, for a guest: two files kept in
 * this browser name the same person, and a card in one shows the card in the
 * other as related, with why; the hubs across the files list both; the clip
 * idea's related moments say the same. The index is built in the tab
 * (services/local-card-index.ts): no card or link request reaches a server.
 */

let bundle: SpecBundle;
let video: Buffer;
let css: string;

/** The app's own stylesheet, so the layout and the clicks are the product's (as source-preview-vision.spec.ts). */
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
		entryPoints: [path.join(import.meta.dirname, "local-cross-file-links-entry.ts")],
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
		...specBundleOutput("local-cross-file-links"),
	});
	bundle = specBundle(result.outputFiles);
	video = await readFile(path.join(import.meta.dirname, "fixtures", "vision-preview-60s.webm"));
	css = await appCss();
});

/** Every request the page makes to the server's API, answered empty and kept. */
let asked: string[] = [];

test.beforeEach(async ({ page }) => {
	asked = [];
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/fixture/**`, (route) => route.fulfill({ status: 200, contentType: "video/webm", body: video }));
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => {
		asked.push(new URL(route.request().url()).pathname);
		return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__links?.seed)).toBe("function");
	await page.setViewportSize({ width: 1400, height: 1000 });
});

/** Card and link requests: none may leave the tab for a file on this computer. */
const cardOrLinkRequests = () => asked.filter((p) => /^\/api\/(cards|clip-links|source-store|source-records|signposts)/.test(p));

async function openCards(page: Page) {
	const { factory } = await page.evaluate(() => window.__links.seed());
	await page.evaluate((id) => window.__links.mountPreview(id, "factory.webm"), factory);
	await expect(page.locator("video")).toBeVisible();
	await page.locator("video").evaluate((v: HTMLVideoElement) => {
		v.muted = true;
		v.pause();
	});
	await page.getByRole("button", { name: "Cards", exact: true }).click();
	// The card, not the transcript beside it, which says the same words.
	await expect(page.locator("li", { hasText: "Marco Bellini started this company" }).first()).toBeVisible();
	return factory;
}

test("a card links to the card in another file on this computer, says why, and opens it there", async ({ page }) => {
	await openCards(page);
	const card = page.locator("li", { hasText: "Marco Bellini started this company" }).first();
	const related = card.getByRole("button", { name: "Related", exact: true });
	await expect(related).toHaveAttribute("aria-expanded", "false");
	await related.click();
	await expect(related).toHaveAttribute("aria-expanded", "true");

	const other = card.locator("[data-cards-related] li", { hasText: "visit.webm" });
	await expect(other).toBeVisible();
	await expect(other).toContainText('Both are about "Marco Bellini".');
	await expect(other).toContainText("Same topic");
	await expect(other).toContainText("I met Marco Bellini who runs the factory floor.");

	// Its time opens the other file in the previewer, at the card.
	await other.getByRole("button").first().click();
	await expect.poll(() => page.evaluate(() => window.__opened?.name)).toBe("visit.webm");
	const sec = await page.evaluate(() => window.__opened?.sec ?? 0);
	expect(sec).toBeGreaterThan(5);
	await expect(page.getByText("visit.webm").first()).toBeVisible();

	expect(cardOrLinkRequests()).toEqual([]);
});

test("the hubs across the files list a name both files say, with a card from each", async ({ page }) => {
	await openCards(page);
	const across = page.getByRole("button", { name: /Across your files/ });
	await across.click();
	await expect(across).toHaveAttribute("aria-expanded", "true");
	const hub = page.locator("[data-cards-hubs]").getByRole("button", { name: /Marco Bellini · 2/ });
	await expect(hub).toBeVisible();
	await expect(hub).toHaveAttribute("title", "2 moments in 2 files");
	await hub.click();
	await expect(hub).toHaveAttribute("aria-pressed", "true");
	await expect(page.locator("[data-hub-note-file]")).toHaveCount(2);
	await expect(page.getByText(/visit\.webm: I met Marco Bellini/)).toBeVisible();
	await expect(page.getByText(/this video: Marco Bellini started/)).toBeVisible();
	expect(cardOrLinkRequests()).toEqual([]);
});

test("a clip idea of a file on this computer lists the related moment in the other file, with no pin or hide", async ({ page }) => {
	const { factory } = await page.evaluate(() => window.__links.seed());
	// "Marco Bellini started this company to make housing cheaper." is said from 7.1 s to 10.6 s.
	await page.evaluate((id) => window.__links.mountClipRelated(id, 7, 10.6), factory);
	await page.getByRole("button", { name: /Related moments/ }).click();
	const item = page.locator("div.rounded", { hasText: "visit.webm" }).first();
	await expect(item).toBeVisible();
	await expect(item).toContainText('Both are about "Marco Bellini".');
	await expect(page.getByRole("button", { name: "Pin" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Not related" })).toHaveCount(0);
	await expect(page.getByText(/Compared on this computer: 2 of 2 files here have cards\./)).toBeVisible();
	await page.getByRole("button", { name: /Marco Bellini · 2/ }).click();
	await expect(page.getByText(/visit\.webm: /)).toBeVisible();
	expect(cardOrLinkRequests()).toEqual([]);
	expect(asked.filter((p) => p.startsWith("/api/clip-links"))).toEqual([]);
});
