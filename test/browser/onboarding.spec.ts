import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/** The first-visit question comes before the Welcome tour, once, and never stands in anyone's way. */

let bundle: SpecBundle;
let css: string;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "onboarding-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("onboarding"),
	});
	bundle = specBundle(result.outputFiles);
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	css = (await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from })).css;
});

interface Site {
	state: { signedIn: boolean; goals: string[]; onboarded: boolean };
	/** What GET answers with. */
	readStatus: number;
	/** How many of the next saves fail. */
	refuses: number;
	saves: unknown[];
}

async function stage(page: Page, over: Partial<Site> = {}, opts: { theme?: "light" | "dark"; settings?: boolean; machine?: boolean } = {}): Promise<Site> {
	const site: Site = { state: { signedIn: true, goals: [], onboarded: false }, readStatus: 200, refuses: 0, saves: [], ...over };
	if (opts.machine) await page.addInitScript(() => Object.assign(window, { __isSaladWorker: true }));
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
	await page.route(`${HARNESS_ORIGIN}/api/account/onboarding`, (route) => {
		if (route.request().method() === "GET") {
			return route.fulfill({ status: site.readStatus, contentType: "application/json", body: JSON.stringify(site.state) });
		}
		if (site.refuses-- > 0) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
		site.saves.push(route.request().postDataJSON());
		return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(([theme, settings]) => window.__onboarding.mount(theme, settings), [opts.theme ?? "light", opts.settings ?? false] as const);
	return site;
}

const dialog = (page: Page) => page.locator("[data-onboarding]");
const tour = (page: Page) => page.locator("[data-tour-card]");

test("the question comes first, a click beside it does not close it, and the tour follows the answer", async ({ page }) => {
	const site = await stage(page);
	await expect(dialog(page)).toBeVisible();
	const go = dialog(page).getByRole("button", { name: "Continue" });
	await expect(go).toBeDisabled();
	await page.mouse.click(5, 5);
	// Longer than the tour's own delay: it is waiting, not late.
	await page.waitForTimeout(1500);
	await expect(dialog(page)).toBeVisible();
	await expect(tour(page)).toHaveCount(0);
	await dialog(page).getByRole("checkbox", { name: "Sell more services" }).check();
	await dialog(page).getByRole("checkbox", { name: "Grow my social media following" }).check();
	await go.click();
	await expect(dialog(page)).toHaveCount(0);
	await expect(tour(page)).toBeVisible();
	expect(site.saves).toEqual([{ goals: ["grow-following", "sell-services"], done: true }]);
});

for (const how of ["Skip for now", "Escape"] as const) {
	test(`${how} ends the question without goals, and the tour follows`, async ({ page }) => {
		const site = await stage(page);
		await dialog(page).getByRole("checkbox", { name: "Sell more products" }).check();
		if (how === "Escape") await page.keyboard.press("Escape");
		else await dialog(page).getByRole("button", { name: how }).click();
		await expect(tour(page)).toBeVisible();
		await expect(dialog(page)).toHaveCount(0);
		expect(site.saves).toEqual([{ done: true }]);
	});
}

test("a save that fails says so, keeps the ticks, and can be tried again", async ({ page }) => {
	const site = await stage(page, { refuses: 1 });
	const box = dialog(page).getByRole("checkbox", { name: "Get my social media monetized" });
	await box.check();
	await dialog(page).getByRole("button", { name: "Continue" }).click();
	await expect(dialog(page).getByRole("alert")).toContainText("not saved");
	await expect(box).toBeChecked();
	await dialog(page).getByRole("button", { name: "Continue" }).click();
	await expect(tour(page)).toBeVisible();
	expect(site.saves).toEqual([{ goals: ["monetize-social"], done: true }]);
});

for (const [who, over, machine] of [
	["someone who already answered", { state: { signedIn: true, goals: [], onboarded: true } }, false],
	["a page that cannot read the answer", { readStatus: 500 }, false],
	["a machine's own page", {}, true],
] as const) {
	test(`${who} is not asked, and the tour opens as before`, async ({ page }) => {
		await stage(page, over as Partial<Site>, { machine });
		await expect(tour(page)).toBeVisible();
		await expect(dialog(page)).toHaveCount(0);
	});
}

test("Settings shows the goals, saves a change, and puts back one that was not saved", async ({ page }) => {
	const site = await stage(page, { state: { signedIn: true, goals: ["sell-products"], onboarded: true } }, { settings: true });
	const products = page.getByRole("checkbox", { name: "Sell more products" });
	const services = page.getByRole("checkbox", { name: "Sell more services" });
	await expect(products).toBeChecked();
	await services.click();
	await expect.poll(() => site.saves).toEqual([{ goals: ["sell-products", "sell-services"] }]);
	await expect(products).toBeEnabled();
	site.refuses = 1;
	await products.click();
	await expect(page.getByRole("alert")).toContainText("not saved");
	await expect(products).toBeChecked();
});

for (const theme of ["light", "dark"] as const) {
	test(`no critical or serious axe findings (${theme}), and it fits a phone`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 667 });
		await stage(page, {}, { theme });
		await dialog(page).getByRole("checkbox", { name: "Sell more products" }).check();
		await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
		const box = await dialog(page).boundingBox();
		expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 375 && box.y + box.height <= 667, JSON.stringify(box)).toBe(true);
		const shot = test.info().outputPath(`onboarding-${theme}.png`);
		await page.screenshot({ path: shot });
		const results = await new AxeBuilder({ page }).include("[data-onboarding]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(results.violations.filter((v) => ["critical", "serious"].includes(v.impact ?? "")).map((v) => `${v.id}: ${v.nodes.map((n) => n.failureSummary).join()}`)).toEqual([]);
	});
}
