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
let marketing: string;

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
		// The admin page's own imports read it; Vite fills it in on the site.
		define: { "import.meta.env": "{}" },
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
	// Its first line asks Google for the font.
	marketing = (await readFile(path.join(import.meta.dirname, "..", "..", "app", "theme", "marketing.css"), "utf8")).replace(/^@import.*$/m, "");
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
	/** Lists of typed-in social accounts, in order. */
	typed: unknown[];
}

async function stage(page: Page, over: Partial<Site> = {}, opts: { theme?: "light" | "dark"; settings?: boolean; machine?: boolean; askApify?: boolean } = {}): Promise<Site> {
	const site: Site = { state: { signedIn: true, goals: [], onboarded: false }, readStatus: 200, refuses: 0, saves: [], others: [], typed: [], ...over };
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
	await page.route(`${HARNESS_ORIGIN}/api/social-connections/typed`, (route) => {
		if (site.refuses-- > 0) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
		const { accounts } = route.request().postDataJSON() as { accounts: Array<{ text: string; platform: string }> };
		site.typed.push(accounts);
		return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ saved: accounts.map((a) => ({ platform: a.platform || "instagram", handle: "jane" })) }) });
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(([theme, settings, askApify]) => window.__onboarding.mount(theme, settings, askApify), [opts.theme ?? "light", opts.settings ?? false, opts.askApify ?? false] as const);
	return site;
}

const PLACES = [
	{ id: "united-states/texas/austin", label: "Austin, Texas, United States" },
	{ id: "united-states/minnesota/austin", label: "Austin, Minnesota, United States" },
];
interface Business {
	state: { profile: { website: string; industries: string[]; reach: string | null; places: typeof PLACES; filledBy: string | null }; industries: { id: string; label: string }[]; canLookUp: boolean; hasPages: boolean; canFindAccounts: boolean };
	saves: Array<Record<string, unknown>>;
	lookups: number;
	searches: number;
	accounts: unknown[];
}

/** The account's industry and area, with Claude's part played: a lookup says real estate in Austin. */
async function business(page: Page, over: Partial<Business["state"]> = {}): Promise<Business> {
	const b: Business = {
		state: {
			profile: { website: "", industries: [], reach: null, places: [], filledBy: null },
			industries: [{ id: "gaming", label: "Gaming" }, { id: "real-estate", label: "Real estate agent & brokerage" }, { id: "real-estate-investing", label: "Real estate investing" }],
			canLookUp: true,
			hasPages: false,
			canFindAccounts: true,
			...over,
		},
		saves: [],
		lookups: 0,
		searches: 0,
		accounts: [],
	};
	const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
	await page.route(`${HARNESS_ORIGIN}/api/account/business`, (route) => {
		if (route.request().method() === "PUT") {
			const change = route.request().postDataJSON() as Record<string, unknown>;
			if (change.website === "nonsense") return route.fulfill(json({ problem: "website" }, 400));
			b.saves.push(change);
			const places = change.places ? { places: PLACES.filter((p) => (change.places as string[]).includes(p.id)) } : {};
			Object.assign(b.state.profile, change, places, change.industries ? { filledBy: "person" } : {});
			b.state.hasPages ||= Boolean(change.website);
		}
		return route.fulfill(json(b.state));
	});
	await page.route(`${HARNESS_ORIGIN}/api/account/business/lookup`, (route) => {
		b.lookups++;
		Object.assign(b.state.profile, { industries: ["real-estate"], reach: "local", places: [PLACES[0]], filledBy: "claude" });
		return route.fulfill(json(b.state));
	});
	await page.route(`${HARNESS_ORIGIN}/api/account/business/places?*`, (route) => route.fulfill(json({ places: PLACES })));
	await page.route(`${HARNESS_ORIGIN}/api/research/industry-accounts*`, (route) => {
		if (route.request().method() === "POST") {
			b.searches++;
			const austin = { id: "1", platform: "instagram", handle: "austinhomes", profileUrl: "https://www.instagram.com/austinhomes", name: "Austin Homes", about: "House tours", sourceUrl: "https://list.example/", area: PLACES[0].label, style: "Walk and talk", lastPostOn: "2026-12-01" };
			b.accounts = [austin];
			// A search for more adds one the first time and none after.
			if (route.request().postDataJSON().more) b.accounts = [austin, { ...austin, id: "2", handle: "lonestar", profileUrl: "https://www.instagram.com/lonestar", name: "Lone Star Homes" }];
		}
		return route.fulfill(json({ accounts: b.accounts, searched: b.searches > 0 }));
	});
	return b;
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
	await skipBusiness(page);
}

/** The industry and area step, answered with nothing. */
async function skipBusiness(page: Page): Promise<void> {
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "business");
	await press(page, "Skip for now");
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
	await skipBusiness(page);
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

const atSocial = { state: { signedIn: true, goals: ["sell-products"], onboarded: false } };

test("social accounts are typed one per field: an address names its platform, a handle asks for one, and Continue saves them", async ({ page }) => {
	const site = await stage(page, atSocial);
	const box = dialog(page);
	await box.getByLabel("Account 1", { exact: true }).fill("https://www.instagram.com/jane");
	await expect(box.locator("[data-typed-accounts]")).toContainText("Instagram");
	await expect(box.getByRole("combobox")).toHaveCount(0);
	await press(page, "Add another account");
	await box.getByLabel("Account 2", { exact: true }).fill("@jane");
	const platform = box.getByRole("combobox", { name: "Platform of account 2" });
	await expect(platform).toBeVisible();
	await press(page, "Continue");
	await expect(box.getByRole("alert")).toContainText("Choose the platform");
	expect(site.typed).toEqual([]);
	await platform.selectOption("TikTok");
	await expect(box.getByRole("alert")).toHaveCount(0);
	site.refuses = 1;
	await press(page, "Continue");
	await expect(box.getByRole("alert")).toContainText("not saved");
	await press(page, "Continue");
	await skipBusiness(page);
	await expect(tour(page)).toBeVisible();
	expect(site.typed).toEqual([[{ text: "https://www.instagram.com/jane", platform: "" }, { text: "@jane", platform: "tiktok" }]]);
	expect(site.saves).toEqual([{ done: true }]);
});

test("Save accounts keeps them and stays; Skip for now leaves without saving what is typed", async ({ page }) => {
	const site = await stage(page, atSocial);
	await dialog(page).getByLabel("Account 1", { exact: true }).fill("instagram.com/jane");
	await press(page, "Save accounts");
	await expect(dialog(page).getByRole("status")).toContainText("jane (Instagram)");
	await expect(dialog(page).getByLabel("Account 1", { exact: true })).toHaveValue("");
	await dialog(page).getByLabel("Account 1", { exact: true }).fill("not a handle");
	await press(page, "Skip for now");
	await skipBusiness(page);
	await expect(tour(page)).toBeVisible();
	expect(site.typed).toHaveLength(1);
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
	for (const step of ["newsletter", "goals", "social", "business", "apify"] as const) {
		test(`no critical or serious axe findings (${step}, ${theme}), and it fits a phone`, async ({ page }) => {
			await page.setViewportSize({ width: 375, height: 667 });
			await stage(page, { state: { ...asked, askNewsletter: step === "newsletter", goals: ["social", "business", "apify"].includes(step) ? ["sell-products"] : [] } }, { theme, askApify: step === "apify" });
			if (step === "business") await business(page, { hasPages: true });
			if (step === "business" || step === "apify") await press(page, "Continue");
			if (step === "apify") await skipBusiness(page);
			if (step === "business") {
				await expect(dialog(page).getByText("Suggested by Claude")).toBeVisible();
				await dialog(page).getByRole("combobox", { name: "Industries" }).click();
				await expect(dialog(page).getByRole("listbox")).toBeVisible();
			}
			await expect(dialog(page)).toHaveAttribute("data-onboarding", step);
			if (step === "social") await expect(dialog(page).getByRole("link", { name: /Create an Upload-Post account/ })).toBeVisible();
			if (step === "social") {
				await dialog(page).getByLabel("Account 1", { exact: true }).fill("@jane");
				await press(page, "Save accounts");
				await expect(dialog(page).getByRole("alert")).toBeVisible();
			}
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

for (const theme of ["light", "dark"] as const) {
	test(`Social Accounts lists a typed-in account as not connected, adds another and removes one (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 667 });
		const row = (id: string, name: string, over: object) => ({ id, platform: "instagram", display_name: name, avatar_url: null, account_type: "account", profile_url: `https://www.instagram.com/${name}`, created_at: "2026-12-28T00:00:00Z", is_owner: true, hosting: "own", own_account: true, ...over });
		let rows = [row("t1", "jane", { publisher: "none", source: "", can_post: false }), row("c1", "acme", { publisher: "upload-post", source: "Upload-Post", can_post: true })];
		const removed: string[] = [];
		await gotoHarness(page);
		await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => {
			const url = new URL(route.request().url());
			const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
			if (url.pathname === "/api/social-connections/typed") {
				rows = [row("t2", "shop", { publisher: "none", source: "", can_post: false }), ...rows];
				return json({ saved: [{ platform: "instagram", handle: "shop" }] });
			}
			if (url.pathname !== "/api/social-connections") return json({});
			if (route.request().method() === "DELETE") {
				removed.push(url.searchParams.get("id") ?? "");
				rows = rows.filter((r) => r.id !== url.searchParams.get("id"));
				return json({ ok: true });
			}
			expect(url.searchParams.get("typed")).toBe("1");
			return json({ connections: rows });
		});
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountAccounts(t), theme);
		const panel = page.locator("[data-tour=social-panel]");
		const jane = panel.getByRole("listitem").filter({ hasText: "jane" });
		await expect(jane).toContainText("Not connected for posting");
		await expect(jane.getByRole("button", { name: "Manage" })).toHaveCount(0);
		// On a phone the buttons go below the name and badges, not over them.
		const [badge, remove] = [await jane.getByText("Not connected for posting").boundingBox(), await jane.getByRole("button", { name: "Remove" }).boundingBox()];
		expect(badge && remove && badge.y + badge.height <= remove.y, JSON.stringify([badge, remove])).toBe(true);
		await expect(panel.getByRole("listitem").filter({ hasText: "acme" }).getByRole("button", { name: "Disconnect" })).toBeVisible();
		await page.screenshot({ path: test.info().outputPath(`accounts-${theme}.png`) });
		expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await panel.getByLabel("Account 1", { exact: true }).fill("instagram.com/shop");
		await panel.getByRole("button", { name: "Save accounts" }).click();
		await expect(panel.getByRole("listitem").filter({ hasText: "shop" })).toBeVisible();
		await jane.getByRole("button", { name: "Remove" }).click();
		await expect(jane).toHaveCount(0);
		expect(removed).toEqual(["t1"]);
		const results = await new AxeBuilder({ page }).include("[data-tour=social-panel]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(results.violations.filter((v) => ["critical", "serious"].includes(v.impact ?? "")).map((v) => `${v.id}: ${v.nodes.map((n) => n.failureSummary).join()}`)).toEqual([]);
	});
}

test("a website is saved, Claude fills in the industry once, and the person corrects it with the keyboard", async ({ page }) => {
	const site = await stage(page, { state: { signedIn: true, goals: ["sell-services"], onboarded: false } });
	const b = await business(page);
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "social");
	const website = dialog(page).getByLabel("Your website");
	await website.fill("nonsense");
	await press(page, "Continue");
	await expect(dialog(page).getByText("That is not a website address")).toBeVisible();
	await website.fill("homes.com");
	await press(page, "Continue");
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "business");
	await expect(dialog(page).getByText("Suggested by Claude")).toBeVisible();
	await expect(dialog(page).getByText("Austin, Texas, United States")).toBeVisible();
	const industries = dialog(page).getByRole("combobox", { name: "Industries" });
	await industries.fill("estate inv");
	await expect(dialog(page).getByRole("option")).toHaveCount(1);
	await industries.press("Enter");
	// Escape shuts the list and leaves the window.
	await industries.press("Escape");
	await expect(dialog(page).getByRole("listbox")).toHaveCount(0);
	await dialog(page).getByRole("button", { name: "Remove Austin, Texas, United States" }).click();
	const places = dialog(page).getByRole("combobox", { name: "Cities, states or countries" });
	await places.fill("austin");
	await expect(dialog(page).getByRole("option")).toHaveCount(2);
	await places.press("ArrowDown");
	await places.press("Enter");
	await press(page, "Continue");
	await expect(dialog(page)).toHaveCount(0);
	expect(b.lookups).toBe(1);
	expect(b.saves).toEqual([{ website: "homes.com" }, { industries: ["real-estate", "real-estate-investing"], reach: "local", places: ["united-states/minnesota/austin"] }]);
	expect(site.saves).toContainEqual({ done: true });
});

test("with nothing to read, or Claude switched off, nobody is looked up and the lists are there", async ({ page }) => {
	await stage(page, { state: { signedIn: true, goals: ["sell-services"], onboarded: false } });
	const b = await business(page);
	await press(page, "Continue");
	await expect(dialog(page).getByRole("combobox", { name: "Industries" })).toBeEnabled();
	expect(b.lookups).toBe(0);
	await expect(dialog(page).getByRole("alert")).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) {
	test(`My industry searches once, follows an account and passes axe on a phone (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const followed: string[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/followed/*`, (route) => {
			followed.push(route.request().url().split("/").pop() ?? "");
			return route.fulfill({ status: 200, body: "{}" });
		});
		const b = await business(page, { hasPages: true, profile: { website: "https://homes.com", industries: ["real-estate"], reach: "local", places: [PLACES[0]], filledBy: "claude" } });
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountPage(t, "industry"), theme);
		await expect(page.getByLabel("Area", { exact: true }).getByRole("option")).toHaveText(["Austin, Texas, United States", "United States", "Worldwide"]);
		await page.getByRole("button", { name: "Find top accounts" }).click();
		await expect(page.getByRole("link", { name: "Austin Homes" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Find top accounts" })).toHaveCount(0);
		await page.getByRole("button", { name: "Follow Austin Homes" }).click();
		await expect(page.getByText("In Following")).toBeVisible();
		expect([b.searches, followed]).toEqual([1, ["austinhomes"]]);
		const more = page.getByRole("button", { name: "Find more accounts" });
		await more.click();
		await expect(page.getByRole("link", { name: "Lone Star Homes" })).toBeVisible();
		await expect(page.getByRole("link", { name: "Austin Homes" })).toBeVisible();
		await expect(page.getByText("No other accounts were found.")).toHaveCount(0);
		await more.click();
		await expect(page.getByText("No other accounts were found.")).toBeVisible();
		await page.getByRole("combobox", { name: "Industries" }).first().click();
		await expect(page.getByRole("listbox")).toBeVisible();
		const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/industry-${theme}.png`, fullPage: true });
	});
}

const PLAN = {
	summary: "Name the brokerage on every profile, then film tours.",
	audience: "first-time buyers",
	reviews: [
		{ url: "https://homes.com", read: true, there: "Listings and a contact form.", works: "Tours of kitchens get the most replies.", fix: "Say which city you serve." },
		{ url: "https://www.tiktok.com/@janehomes", read: false, there: "", works: "", fix: "" },
	],
	watch: [{ id: "1", platform: "instagram", handle: "austinhomes", profileUrl: "https://www.instagram.com/austinhomes", name: "Austin Homes", about: "House tours", sourceUrl: "https://list.example/", area: "Austin, Texas, United States", style: "Walk and talk", lastPostOn: "2026-12-01", why: "Study the first line." }],
	ideas: [
		{ id: "i1", opening: "What $900k buys here", style: "Walk-through tour", format: "pov", platform: "instagram", why: "Tours lead in this list.", sourceUrl: "https://list.example/", vote: 0, usedAt: null, madeAt: "2026-12-28T10:00:00Z" },
		{ id: "i2", opening: "Three things I check first", style: "To camera", format: "talking-head-captions", platform: "tiktok", why: "Shows how you work.", sourceUrl: "", vote: 0, usedAt: null, madeAt: "2026-12-28T10:00:00Z" },
		{ id: "i3", opening: "An idea from last month", style: "Skit", format: "skit", platform: "", why: "", sourceUrl: "", vote: -1, usedAt: null, madeAt: "2026-11-28T10:00:00Z" },
	],
	rules: [{ rule: "Name the brokerage in every ad.", sourceUrl: "https://rules.example/" }],
};

const POSTS = {
	hasApify: true,
	own: { posts: [{ account: "janehomes", platform: "instagram", url: "https://www.instagram.com/p/1", text: "Kitchen before and after", postedAt: "2026-12-01T00:00:00Z", views: 12400, likes: 310, comments: 12, shares: null, times: 4.2, sourceUrl: "" }, { account: "janehomes", platform: "tiktok", url: "", text: "Moving day", postedAt: null, views: 900, likes: null, comments: null, shares: null, times: null, sourceUrl: "https://list.example/top" }], readAt: "2026-12-28T09:00:00Z", accounts: 2, needApify: 0, usd: 0.06 },
	market: { posts: [] as unknown[], readAt: null as string | null, accounts: 3, needApify: 0, usd: 0.12 },
};

for (const theme of ["light", "dark"] as const) {
	test(`Content Ideas shows what works, takes votes, starts a video, is saved, and passes axe on a phone (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const b = await business(page);
		const state = { plan: null as unknown, market: [{ what: "Price-first tours", format: "pov", sourceUrl: "https://news.example/" }], madeAt: null as string | null, running: false, blocked: null as string | null, industry: "real-estate", area: "world", steerId: "content-plan:u" };
		const asked: unknown[] = [];
		let answers = false;
		await page.route(`${HARNESS_ORIGIN}/api/research/plan`, (route) => {
			if (route.request().method() === "POST") {
				asked.push(route.request().postDataJSON());
				if (!answers) return route.fulfill({ status: 502, contentType: "application/json", body: "{}" });
				Object.assign(state, { plan: PLAN, madeAt: "2026-12-28T10:00:00Z" });
			}
			return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) });
		});
		const changes: unknown[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/research/ideas`, (route) => {
			changes.push(route.request().postDataJSON());
			return route.fulfill({ status: changes.length === 2 ? 500 : 200, contentType: "application/json", body: '{"ok":true}' });
		});
		await page.route(`${HARNESS_ORIGIN}/api/research/posts`, (route) => {
			const read = route.request().method() === "POST";
			if (read) expect(route.request().postDataJSON()).toEqual({ which: "market" });
			const market = { ...POSTS.market, posts: [{ ...POSTS.own.posts[0], account: "nychomes", url: "https://www.instagram.com/p/2", text: "Price first, then the tour", times: 9 }], readAt: "2026-12-28T11:00:00Z", accounts: 0 };
			return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(read ? { ...POSTS, market, failed: ["lahomes"] } : POSTS) });
		});
		const saved: Array<{ tool: string; args: { markdown: string } }> = [];
		await page.route(`${HARNESS_ORIGIN}/api/mcp/invoke`, (route) => {
			saved.push(route.request().postDataJSON());
			return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
		});
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountPage(t, "plan"), theme);
		await expect(page.getByRole("button", { name: "Save as a document" })).toHaveCount(0);
		await page.getByRole("button", { name: "Get ideas" }).click();
		await expect(page.getByRole("alert")).toHaveText("The ideas were not finished. Try again later.");
		answers = true;
		await page.getByRole("button", { name: "Get ideas" }).click();
		await expect(page.getByText("“What $900k buys here”")).toBeVisible();
		await expect(page.getByRole("alert")).toHaveCount(0);
		await expect(page.getByText("Claude could not read this page.")).toBeVisible();
		await expect(page.getByText("Instagram · Austin, Texas, United States · last post seen Dec 1, 2026")).toBeVisible();
		expect([asked, b.searches]).toEqual([[{ locale: "en" }, { locale: "en" }], 2]);
		// What works: theirs, then the market's once it is read.
		const own = page.getByRole("region", { name: "What works for you" });
		await expect(own).toContainText("4.2× this account's usual");
		await expect(own).toContainText("Instagram · janehomes · 12K views · 310 likes · 12 comments");
		await expect(own).toContainText("Found on the web by Claude. It may be out of date. Source");
		await expect(own.locator('a[href="https://list.example/top"]')).toHaveCount(1);
		await expect(own).toContainText("Tours of kitchens get the most replies.");
		const market = page.getByRole("region", { name: "What works in your market" });
		await expect(market).toContainText("Price-first tours");
		await expect(market).toContainText("about $0.12 at most");
		await market.getByRole("button", { name: "Read posts from 3 top accounts" }).click();
		await expect(market.getByRole("link", { name: "Price first, then the tour" })).toBeVisible();
		await expect(market.getByRole("alert")).toHaveText("Not read: lahomes");
		// Votes, and a card that stays where it is until the list is filtered again.
		const cards = page.locator("[data-idea]");
		await expect(cards).toHaveCount(2);
		const dislike = page.getByRole("button", { name: "Not for me: Three things I check first" });
		await dislike.click();
		await expect(dislike).toHaveAttribute("aria-pressed", "true");
		await expect(cards).toHaveCount(2);
		const like = page.getByRole("button", { name: "I like this idea: What $900k buys here" });
		await like.click();
		await expect(page.getByText("Your vote was not saved. Try again.")).toBeVisible();
		await expect(like).toHaveAttribute("aria-pressed", "false");
		await like.click();
		await expect(like).toHaveAttribute("aria-pressed", "true");
		expect(changes).toEqual([{ id: "i2", vote: -1 }, { id: "i1", vote: 1 }, { id: "i1", vote: 1 }]);
		await page.getByLabel("Show", { exact: true }).selectOption("down");
		await expect(cards).toHaveCount(2);
		await page.getByLabel("Kind of video").selectOption("skit");
		await expect(cards).toHaveCount(1);
		await page.getByLabel("Show", { exact: true }).selectOption("all");
		await page.getByLabel("Kind of video").selectOption("");
		await page.getByRole("searchbox", { name: "Search ideas" }).fill("tour 900k");
		await expect(cards).toHaveCount(1);
		await page.getByRole("searchbox", { name: "Search ideas" }).fill("");
		const list = page.getByRole("list", { name: "Ideas for you" });
		await page.getByRole("button", { name: "Next ideas" }).click();
		await expect.poll(() => list.evaluate((el) => el.scrollLeft)).toBeGreaterThan(200);
		await page.getByRole("button", { name: "Previous ideas" }).click();
		await expect.poll(() => list.evaluate((el) => el.scrollLeft)).toBeLessThan(20);
		await page.getByRole("button", { name: "Make with AI: What $900k buys here" }).click();
		await expect(page.locator("output")).toHaveText("Make a short vertical video that opens with: “What $900k buys here” Style: Walk-through tour");
		await page.getByRole("button", { name: "Save as a document" }).click();
		await expect(page.getByText("Saved in My Files as content-ideas-2026-12-28.md.")).toBeVisible();
		expect(saved[0].tool).toBe("source_create_document");
		expect(saved[0].args.markdown).toContain("## Ideas for you");
		const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/plan-${theme}.png`, fullPage: true });
		// With room, the two panels are side by side.
		await page.setViewportSize({ width: 800, height: 900 });
		const [left, right] = [await own.boundingBox(), await market.boundingBox()];
		expect(left?.y).toBe(right?.y);
		expect(right?.x).toBeGreaterThan(left?.x ?? 0);
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/plan-wide-${theme}.png` });
	});
}

test("a plan still being written elsewhere is waited for, and one with no industry says what to do", async ({ page }) => {
	await gotoHarness(page);
	await page.clock.install();
	const state = { plan: null as unknown, market: [{ what: "Price-first tours", format: "pov", sourceUrl: "https://news.example/" }], madeAt: null as string | null, running: true, blocked: null as string | null, industry: "real-estate", area: "world", steerId: "content-plan:u" };
	await page.route(`${HARNESS_ORIGIN}/api/research/posts`, (route) => route.fulfill({ status: 500, body: "{}" }));
	await page.route(`${HARNESS_ORIGIN}/api/research/plan`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) }));
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(() => window.__onboarding.mountPage("light", "plan"));
	await expect(page.getByText("Claude is writing your ideas.")).toBeVisible();
	await expect(page.getByRole("button", { name: "Get ideas" })).toBeDisabled();
	Object.assign(state, { plan: PLAN, running: false, blocked: "industry" });
	await page.clock.runFor(11_000);
	await expect(page.getByRole("heading", { name: "Ideas for you" })).toBeVisible();
	await expect(page.getByText("Pick your industry first.")).toBeVisible();
	await page.getByRole("button", { name: "Go to My industry" }).click();
	await expect(page.locator("output")).toHaveText("industry");
});

const REPORT = {
	summary: PLAN.summary,
	audience: PLAN.audience,
	reviews: PLAN.reviews,
	ideas: PLAN.ideas.slice(0, 2),
	rules: PLAN.rules,
	ownPosts: POSTS.own.posts,
	marketPosts: [{ ...POSTS.own.posts[0], account: "nychomes", text: "What $2M buys in Queens", views: 812000, times: 9.6 }],
};
const CLIENT = { id: "00000000-0000-4000-8000-0000000000aa", name: "Jane Homes", website: "https://homes.com", accounts: [{ platform: "instagram", handle: "janehomes", profileUrl: "https://www.instagram.com/janehomes" }], industry: "real-estate", area: "world", place: "", report: null as unknown, madeAt: null as string | null, running: false, shared: false, path: "/plan/0123456789abcdef0123456789abcdef" };

for (const theme of ["light", "dark"] as const) {
	test(`a client is added, its plan made in three steps, and its link turned on, on a phone and past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		await business(page);
		const state = { clients: [] as Array<typeof CLIENT>, industries: [{ id: "real-estate", label: "Real estate" }], hasClaude: true, hasApify: true };
		const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
		const steps: unknown[] = [];
		let key = false;
		await page.route(`${HARNESS_ORIGIN}/api/research/clients`, (route) => {
			const method = route.request().method();
			if (method !== "GET") {
				const body = route.request().postDataJSON() as Record<string, unknown>;
				sent.push({ method, body });
				if (method === "POST" && body.industry === "") return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ problem: "industry" }) });
				if (method === "POST") state.clients = [{ ...CLIENT }];
				if (method === "PATCH") Object.assign(state.clients[0], body);
				if (method === "DELETE") state.clients = [];
			}
			return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) });
		});
		await page.route(`${HARNESS_ORIGIN}/api/research/clients/run`, (route) => {
			const { step } = route.request().postDataJSON() as { step: string };
			steps.push(step);
			if (!key) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Add your Claude key.", key: true }) });
			if (step === "accounts") return route.fulfill({ status: 502, contentType: "application/json", body: "{}" });
			if (step === "plan") Object.assign(state.clients[0], { report: REPORT, madeAt: "2026-12-28T10:00:00Z" });
			return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...state, failed: step === "posts" ? ["nychomes"] : [] }) });
		});
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountPage(t, "clients"), theme);

		await page.getByRole("button", { name: "Add a client" }).click();
		await page.getByLabel("Business name").fill("Jane Homes");
		await page.getByLabel("Website").fill("homes.com");
		await page.getByLabel("Social profiles").fill("https://www.instagram.com/janehomes\n");
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByRole("alert")).toHaveText("Pick an industry from the list.");
		await page.getByRole("combobox", { name: "Industry" }).fill("real");
		await page.getByRole("option", { name: "Real estate" }).click();
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/client-form-${theme}.png`, fullPage: true });
		await page.getByRole("button", { name: "Save", exact: true }).click();
		const make = page.getByRole("button", { name: "Make plan: Jane Homes" });
		await expect(make).toBeVisible();
		expect(sent.at(-1)?.body).toEqual({ name: "Jane Homes", website: "homes.com", accounts: ["https://www.instagram.com/janehomes"], industry: "real-estate", area: "world" });

		// A key that does not work stops it; a lookup that fails does not.
		await make.click();
		await expect(page.getByRole("alert")).toHaveText("Your key could not be used: Add your Claude key.");
		expect(steps).toEqual(["accounts"]);
		key = true;
		await make.click();
		await expect(page.getByText("No new top accounts were looked up. Not read: nychomes.")).toBeVisible();
		expect(steps).toEqual(["accounts", "accounts", "posts", "plan"]);
		await expect(page.getByRole("link", { name: "See the page" })).toHaveAttribute("href", CLIENT.path);
		await expect(page.getByLabel("Link to the plan for Jane Homes")).toHaveCount(0);
		await page.getByLabel("Anyone with the link can see it").click();
		await expect(page.getByLabel("Link to the plan for Jane Homes")).toHaveValue(HARNESS_ORIGIN + CLIENT.path);
		expect(sent.at(-1)).toEqual({ method: "PATCH", body: { id: CLIENT.id, shared: true } });
		const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/clients-${theme}.png`, fullPage: true });

		await page.getByRole("button", { name: "Remove: Jane Homes" }).click();
		expect(sent.at(-1)?.method).toBe("PATCH");
		await page.getByRole("button", { name: "Yes, remove" }).click();
		await expect(make).toHaveCount(0);
		await expect(page.locator("[data-client]")).toHaveCount(0);
	});

	test(`a post that is gone or whose player is blocked is a link, one that plays stays a player (${theme})`, async ({ page }) => {
		await gotoHarness(page);
		await addSpecBundle(page, bundle);
		const html = (script: string) => ({ contentType: "text/html", body: `<script>${script}</script>` });
		const answer = (say: string) => html(`addEventListener("message", () => parent.postMessage(${JSON.stringify(say)}, "*"))`);
		await page.route("https://www.youtube-nocookie.com/**", (r) => {
			const url = r.request().url();
			return r.fulfill(url.includes("goneVideo01") ? answer('{"event":"onError","info":150}') : url.includes("goodVideo01") ? answer('{"event":"onReady"}') : html(""));
		});
		await page.route("https://www.tiktok.com/**", (r) => r.fulfill(html('parent.postMessage({ type: "onPlayerError", value: { errorType: "INVALID_VIDEO" } }, "*")')));
		const post = (text: string, platform: string, url: string) => ({ ...REPORT.marketPosts[0], text, platform, url });
		const marketPosts = [
			post("Gone video", "youtube", "https://www.youtube.com/watch?v=goneVideo01"),
			post("Good video", "youtube", "https://www.youtube.com/watch?v=goodVideo01"),
			post("Blocked video", "youtube", "https://www.youtube.com/watch?v=mute_Video1"),
			post("Gone clip", "tiktok", "https://www.tiktok.com/@a/video/6718335390845095999"),
		];
		const data = { shared: true, name: CLIENT.name, website: "", accounts: [], madeAt: "2026-12-28T10:00:00Z", report: { ...REPORT, ownPosts: [], marketPosts }, packages: [] };
		await page.evaluate(([t, d]) => window.__onboarding.mountShared(t, d as never), [theme, data] as const);
		await expect(page.getByRole("link", { name: "Gone clip" })).toBeVisible();
		await expect(page.getByRole("link", { name: "Gone video" })).toHaveAttribute("href", "https://www.youtube.com/watch?v=goneVideo01");
		await page.locator('iframe[title="Blocked video"]').scrollIntoViewIfNeeded();
		await expect(page.getByRole("link", { name: "Blocked video" })).toBeVisible({ timeout: 15_000 });
		await expect(page.locator('iframe[title="Good video"]')).toBeVisible();
	});

	test(`a shared plan shows the posts, the ideas with how the app helps, and what is sold, past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		await page.addStyleTag({ content: css });
		await page.addStyleTag({ content: marketing });
		await addSpecBundle(page, bundle);
		const pack = (name: string, amount: string, summary: string) => ({ name, amount, summary, currency: "USD", monthly: true, path: `/buy/${amount}` });
		const packages = [
			pack("Posting", "500", "We post for you on your main accounts."),
			pack("Posting and fan pages", "1000", "Posting on your main accounts, and clips of your own content on up to 5 fan pages on each of up to 5 platforms."),
			pack("Posting, fan pages and ads", "2000", "Everything in Posting, fan pages that we run, and management of up to $3,000 a month in ads. The ad budget is paid separately."),
		];
		const watch = [{ platform: "instagram", name: "NYC Homes", profileUrl: "https://www.instagram.com/nychomes", style: "Price first", lastPostOn: "2026-12-20", why: "Openings." }];
		const data = { shared: false, name: CLIENT.name, website: CLIENT.website, accounts: CLIENT.accounts, madeAt: "2026-12-28T10:00:00Z", report: { ...REPORT, watch }, packages };
		// The starter: no page saved, so the site's own products and nobody's sales copy.
		await page.evaluate(([t, d]) => window.__onboarding.mountShared(t, d as never), [theme, data] as const);
		await expect(page.getByRole("heading", { level: 1 })).toHaveText("Content plan for Jane Homes");
		await expect(page.getByText("Only you can see this page.")).toBeVisible();
		await expect(page.getByText("9.6× this account's usual")).toBeVisible();
		await expect(page.getByText("Action Editor writes the captions from what you say")).toHaveCount(2);
		await expect(page.getByRole("link", { name: "Sign up: Posting", exact: true })).toHaveAttribute("href", "/buy/500");
		await expect(page.getByText("$1,000")).toBeVisible();
		await expect(page.getByRole("link", { name: "NYC Homes" })).toBeVisible();
		await expect(page.getByText("No profile was given for: Facebook, TikTok, YouTube, LinkedIn.")).toBeVisible();
		// Pages that Claude could not read are not shown as reviewed.
		await expect(page.getByText("tiktok.com/@janehomes")).toHaveCount(0);

		// The owner's own page: their words with the client's name, their packages at the product's price, and the calculator.
		await page.evaluate(() => {
			document.body.replaceChildren();
		});
		const blocks = [
			{ id: "a", type: "hero", props: { headline: "What {name} should post" } },
			{ id: "b", type: "estimator", props: { title: "What it could bring in", nowPosts: 3, nowAccounts: 1, choices: [{ name: "Posting", posts: 3, accounts: 4, pages: 0, ads: 0 }, { name: "Fan pages", posts: 3, accounts: 4, pages: 20, ads: 2000 }], views: 1000, newViews: 100, cpm: 20, click: 1, lead: 10, sale: 10, value: 0, currency: "USD" } },
			{ id: "c", type: "packages", props: { title: "Plans", items: [{ name: "Posting plan", badge: "Start here", price: "$1", period: "a month", line: "We post.", points: ["Captions", "Scheduling"], note: "", button: "Start", link: "/buy/500" }] } },
		];
		await page.evaluate(([t, d, b]) => window.__onboarding.mountShared(t, d as never, b as never), [theme, data, blocks] as const);
		await expect(page.getByRole("heading", { level: 1 })).toHaveText("What Jane Homes should post");
		await expect(page.getByText("$500")).toBeVisible();
		await expect(page.getByText("$1", { exact: true })).toHaveCount(0);
		await expect(page.getByRole("link", { name: "Start: Posting plan" })).toHaveAttribute("href", "/buy/500");
		await page.getByText("Change the assumptions").click();
		await page.getByLabel("Views of a post on an account you have").fill("1000");
		const views = page.getByRole("row", { name: /^Views/ }).getByRole("cell");
		await expect(views).toHaveText(["13,000", "16,900"]);
		await expect(page.getByLabel("Ads a month")).toHaveValue("0");
		await page.getByLabel("Fan pages", { exact: true }).first().check();
		// 13 posts a month: the account they have at 1,000, 3 new ones and 20 pages at 100, and $2,000 of ads at $20 for 1,000.
		await expect(views).toHaveText(["13,000", "142,900"]);
		await page.getByRole("slider", { name: "Ads a month" }).fill("0");
		await expect(views).toHaveText(["13,000", "42,900"]);
		const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
		if (process.env.SHOTS) {
			await page.screenshot({ path: `${process.env.SHOTS}/shared-${theme}.png`, fullPage: true });
			await page.setViewportSize({ width: 1100, height: 900 });
			await page.screenshot({ path: `${process.env.SHOTS}/shared-wide-${theme}.png`, fullPage: true });
		}
	});
}

test("the owner saves a key that is not shown again, and switches a use on", async ({ page }) => {
	await gotoHarness(page);
	const state = { canKeep: true, keyHint: null as string | null, model: null as string | null, models: [] as unknown[], profilesOn: false, accountsOn: false, plansOn: false, monthlyLimit: 200, usedThisMonth: 0, inputTokens: 0, outputTokens: 0, searches: 0 };
	const changes: Array<Record<string, unknown>> = [];
	await page.route(`${HARNESS_ORIGIN}/api/site/ai`, (route) => {
		if (route.request().method() === "PUT") {
			const { key, ...rest } = route.request().postDataJSON() as { key?: string };
			changes.push({ ...rest, ...(key ? { key } : {}) });
			if (key) Object.assign(state, { keyHint: key.slice(-4), model: "claude-opus-9", models: [{ id: "claude-opus-9", label: "Claude Opus 9" }] });
			Object.assign(state, rest);
		}
		return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) });
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(() => window.__onboarding.mountPage("light", "site-ai"));
	await expect(page.getByRole("checkbox")).toHaveCount(0);
	await page.getByLabel("Key", { exact: true }).fill("sk-ant-made-up-key-1234");
	await page.getByRole("button", { name: "Check and save" }).click();
	await expect(page.getByText("A key ending in 1234 is saved.")).toBeVisible();
	await expect(page.getByLabel("Replace it with")).toHaveValue("");
	await page.getByRole("checkbox", { name: /Work out a new person/ }).click();
	await expect(page.getByRole("checkbox", { name: /Work out a new person/ })).toBeChecked();
	expect(changes).toEqual([{ key: "sk-ant-made-up-key-1234" }, { profilesOn: true }]);
	const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
	expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/site-ai.png`, fullPage: true });
});
