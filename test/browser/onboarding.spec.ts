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
	state: { signedIn: boolean; goals: string[]; onboarded: boolean; askNewsletter?: boolean };
	/** What GET answers with. */
	readStatus: number;
	/** How many of the next saves fail. */
	refuses: number;
	saves: unknown[];
	/** Newsletter and key saves, in order. */
	others: unknown[];
}

async function stage(page: Page, over: Partial<Site> = {}, opts: { theme?: "light" | "dark"; settings?: boolean; machine?: boolean; askApify?: boolean } = {}): Promise<Site> {
	const site: Site = { state: { signedIn: true, goals: [], onboarded: false }, readStatus: 200, refuses: 0, saves: [], others: [], ...over };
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
	for (const path of ["account/newsletter", "keys/service"]) {
		await page.route(`${HARNESS_ORIGIN}/api/${path}`, (route) => {
			if (site.refuses-- > 0) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Apify did not accept that key." }) });
			site.others.push(route.request().postDataJSON());
			return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
		});
	}
	await page.route(`${HARNESS_ORIGIN}/api/posting/connections`, (route) =>
		route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ connections: [], publishers: [PUBLISHER] }) }),
	);
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(([theme, settings, askApify]) => window.__onboarding.mount(theme, settings, askApify), [opts.theme ?? "light", opts.settings ?? false, opts.askApify ?? false] as const);
	return site;
}

const PUBLISHER = {
	id: "upload-post",
	label: "Upload-Post",
	signupUrl: "https://upload-post.example/",
	platforms: ["x"],
	methods: [{ id: "own-key", available: true }],
	guide: { body: "Posts to your accounts.", linkLabel: "Create an Upload-Post account" },
};
const press = (page: Page, name: string) => dialog(page).getByRole("button", { name, exact: true }).click();
/** From the social accounts to the end, adding nothing. */
async function skipRest(page: Page): Promise<void> {
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "social");
	await press(page, "Continue");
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
	await expect(dialog(page).getByRole("link", { name: /Create an Upload-Post account/ })).toBeVisible();
	await skipRest(page);
	await expect(dialog(page)).toHaveCount(0);
	await expect(tour(page)).toBeVisible();
	expect(site.saves).toEqual([{ goals: ["grow-following", "sell-services"] }, { done: true }]);
});

for (const how of ["Skip for now", "Escape"] as const) {
	test(`${how} ends the question without goals, and the tour follows`, async ({ page }) => {
		const site = await stage(page);
		await dialog(page).getByRole("checkbox", { name: "Sell more products" }).check();
		if (how === "Escape") await page.keyboard.press("Escape");
		else {
			await press(page, how);
			await skipRest(page);
		}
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
	await skipRest(page);
	await expect(tour(page)).toBeVisible();
	expect(site.saves).toEqual([{ goals: ["monetize-social"] }, { done: true }]);
});

const asked = { signedIn: true, goals: [], onboarded: false, askNewsletter: true };

test("the newsletter is asked first of someone who has not said yes: a failure is said, a yes is kept", async ({ page }) => {
	const site = await stage(page, { state: asked, refuses: 1 });
	await press(page, "Yes, sign me up");
	await expect(dialog(page).getByRole("alert")).toContainText("not subscribed");
	await press(page, "Yes, sign me up");
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "goals");
	expect(site.others).toEqual([{ optIn: true, source: "onboarding" }]);
});

test("No thanks subscribes nobody and goes on to the goals", async ({ page }) => {
	const site = await stage(page, { state: asked });
	await expect(dialog(page)).toBeFocused();
	await press(page, "No thanks");
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "goals");
	expect(site.others).toEqual([]);
});

test("someone back from connecting an account goes on from there, and a refused Apify key can be typed again", async ({ page }) => {
	const site = await stage(page, { state: { ...asked, goals: ["sell-products"] } }, { askApify: true });
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "social");
	await press(page, "Continue");
	await expect(dialog(page)).toContainText("Updates are not available yet");
	const save = dialog(page).getByRole("button", { name: "Save and finish" });
	await expect(save).toBeDisabled();
	await dialog(page).getByLabel("Apify API key").fill(" test-key ");
	site.refuses = 1;
	await save.click();
	await expect(dialog(page).getByRole("alert")).toContainText("Apify did not accept that key.");
	await save.click();
	await expect(tour(page)).toBeVisible();
	expect(site.others).toEqual([{ provider: "apify", key: "test-key" }]);
	expect(site.saves).toEqual([{ done: true }]);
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
	for (const step of ["newsletter", "goals", "social", "apify"] as const) {
		test(`no critical or serious axe findings (${step}, ${theme}), and it fits a phone`, async ({ page }) => {
			await page.setViewportSize({ width: 375, height: 667 });
			await stage(page, { state: { ...asked, askNewsletter: step === "newsletter", goals: step === "social" || step === "apify" ? ["sell-products"] : [] } }, { theme, askApify: step === "apify" });
			if (step === "apify") await press(page, "Continue");
			await expect(dialog(page)).toHaveAttribute("data-onboarding", step);
			if (step === "social") await expect(dialog(page).getByRole("link", { name: /Create an Upload-Post account/ })).toBeVisible();
			await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
			const box = await dialog(page).boundingBox();
			expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 375 && box.y + box.height <= 667, JSON.stringify(box)).toBe(true);
			expect(await dialog(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
			await page.screenshot({ path: test.info().outputPath(`onboarding-${step}-${theme}.png`) });
			const results = await new AxeBuilder({ page }).include("[data-onboarding]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
			expect(results.violations.filter((v) => ["critical", "serious"].includes(v.impact ?? "")).map((v) => `${v.id}: ${v.nodes.map((n) => n.failureSummary).join()}`)).toEqual([]);
		});
	}
}

/** The sign-up window a new visitor meets (components/guest-editor/guest-welcome.tsx). */
async function visit(page: Page, theme: "light" | "dark" = "light"): Promise<void> {
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate((t) => window.__onboarding.mountWelcome(t), theme);
}
const welcome = (page: Page) => page.locator("[data-guest-welcome]");
const landing = (page: Page) => page.evaluate(() => document.documentElement.getAttribute("data-guest-landing"));

for (const how of ["Close", "Continue as guest"] as const) {
	test(`a new visitor is asked to sign up once; ${how} ${how === "Close" ? "leaves the page open" : "opens the editor"}`, async ({ page }) => {
		await visit(page);
		await expect(welcome(page).getByRole("link", { name: "Sign up free" })).toHaveAttribute("href", /^\/login\?/);
		await expect(welcome(page).getByRole("link", { name: "Sign up free" })).toBeFocused();
		await expect(welcome(page).getByRole("link", { name: "Log in" })).toBeVisible();
		await welcome(page).getByRole("button", { name: how }).click();
		await expect(welcome(page)).toHaveCount(0);
		expect(await landing(page)).toBe(how === "Close" ? null : "closed");
		await visit(page);
		await page.waitForTimeout(500);
		await expect(welcome(page)).toHaveCount(0);
	});
}

for (const theme of ["light", "dark"] as const) {
	test(`the sign-up window fits a phone and has no critical or serious axe findings (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 667 });
		await visit(page, theme);
		await expect(welcome(page)).toBeVisible();
		await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
		const box = await welcome(page).boundingBox();
		expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 375 && box.y + box.height <= 667, JSON.stringify(box)).toBe(true);
		await page.screenshot({ path: test.info().outputPath(`welcome-${theme}.png`) });
		const results = await new AxeBuilder({ page }).include("[data-guest-welcome]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(results.violations.filter((v) => ["critical", "serious"].includes(v.impact ?? "")).map((v) => `${v.id}: ${v.nodes.map((n) => n.failureSummary).join()}`)).toEqual([]);
	});
}
