import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, test } from "@playwright/test";
import { build } from "esbuild";
import type { ClientStep, Refused, ResearchState } from "../../lib/business/client-plan";
import { type PlanEmail, planEmail, previewOf } from "../../lib/business/plan-email";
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
	marketing += await readFile(path.join(import.meta.dirname, "..", "..", "app", "(shared)", "plan", "plan.css"), "utf8");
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
			const austin = { id: "1", platform: "instagram", handle: "austinhomes", profileUrl: "https://www.instagram.com/austinhomes", name: "Austin Homes", about: "House tours", sourceUrl: "https://list.example/", area: PLACES[0].label, style: "Walk and talk", lastPostOn: "2026-12-01", usualViews: 12_400 as number | null };
			b.accounts = [austin];
			// A search for more adds one the first time and none after.
			if (route.request().postDataJSON().more) b.accounts = [austin, { ...austin, id: "2", handle: "lonestar", profileUrl: "https://www.instagram.com/lonestar", name: "Lone Star Homes", usualViews: null }];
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
	await expect(dialog(page)).toContainText("only when you press the button");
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

interface FirstPlanSite {
	claude: "free" | null;
	free: "newsletter" | null;
	/** Steps asked for, in order. */
	steps: string[];
	/** How many times the pipeline was asked for. */
	made: number;
	fails?: boolean;
	/** An Apify key somebody shared with them. */
	apify?: boolean;
	/** The site pays for the first reading of their posts. */
	firstReading?: boolean;
	/** Nobody looked yet which of the campaigns that pay for clips fit this industry. */
	campaigns?: boolean;
	/** What Claude finds the videos can be about, what is picked and what is typed. */
	finds: string[];
	offered: string[];
	chosen: string[];
	words: string;
}

const NONE_REFUSED: Refused = { website: false, accounts: [] };
/** What a plan's research starts from, asked with or without what is ticked. */
const researchOf = (plan: string) => (url: URL) => url.pathname === `/api/plan/${plan}/research`;
/** The price for what is ticked: each subject is a market of its own. */
const pricedFor = (route: Route, { usd }: Pick<ResearchState, "usd">): Partial<ResearchState> => {
	const ticked = new URL(route.request().url()).searchParams.get("chosen");
	return ticked ? { usd: usd * ticked.split(",").length } : {};
};
/** The pipeline a person gets from signing up, and its plan's research. */
async function firstPlan(page: Page, over: Partial<FirstPlanSite> = {}): Promise<FirstPlanSite> {
	const f: FirstPlanSite = { claude: "free", free: null, steps: [], made: 0, finds: ["Selling plants"], offered: [], chosen: [], words: "", ...over };
	const state = (): ResearchState => ({ website: "https://garden.example", accounts: [], pages: [], goals: [], offered: f.offered, chosen: f.chosen, words: f.words, area: "world", place: "", madeAt: null, running: false, signedIn: true, claude: f.claude, free: f.free, hasApify: f.apify === true, firstReading: f.firstReading === true, usd: f.apify ? 0.42 : 0, credit: null, campaigns: f.campaigns === true, adds: [], addsFree: false, shared: { claude: false, apify: f.apify === true } });
	const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
	await page.route(`${HARNESS_ORIGIN}/api/account/onboarding/pipeline`, (route) => {
		f.made++;
		return route.fulfill(json({ pipeline: { pipelineId: "p1", name: "indoorgarden", plan: "indoorgarden-abcde" } }));
	});
	await page.route(`${HARNESS_ORIGIN}/api/account/newsletter`, (route) => {
		Object.assign(f, { claude: "free", free: null });
		return route.fulfill(json({}));
	});
	await page.route(researchOf("indoorgarden-abcde"), (route) => {
		if (route.request().method() === "PATCH") Object.assign(f, route.request().postDataJSON());
		return route.fulfill(json({ ...state(), ...pricedFor(route, state()), refused: NONE_REFUSED }));
	});
	await page.route(`${HARNESS_ORIGIN}/api/plan/indoorgarden-abcde/research/run`, (route) => {
		const { step } = route.request().postDataJSON() as { step: string };
		f.steps.push(step);
		if (step === "business" && !f.fails) Object.assign(f, { offered: f.finds, chosen: f.finds.length === 1 ? f.finds : [] });
		return route.fulfill(f.fails ? json({ error: "no" }, 502) : json({ ...state(), failed: [] }));
	});
	return f;
}
const toPlan = async (page: Page) => {
	await press(page, "Continue");
	await skipBusiness(page);
	await expect(dialog(page)).toHaveAttribute("data-onboarding", "plan");
};
const messages = (page: Page) => page.evaluate(() => window.__onboarding.messages());

test("their pipeline is made once, and Make my plan writes its plan after the window has closed", async ({ page }) => {
	const site = await stage(page, atSocial);
	const f = await firstPlan(page, { campaigns: true });
	await toPlan(page);
	await expect(dialog(page)).toContainText("indoorgarden");
	expect(f.steps).toEqual([]);
	await press(page, "Make my plan");
	await expect(dialog(page)).toHaveCount(0);
	await expect.poll(() => messages(page)).toEqual(["Your plan is ready"]);
	await expect.poll(() => f.steps.at(-1)).toBe("questions");
	expect([f.steps, f.made, site.saves]).toEqual([["business", "accounts", "study", "campaigns", "plan", "questions"], 1, [{ done: true }]]);
});

test("someone whose pages are about several things says which the plan is for, before it is written", async ({ page }) => {
	await stage(page, atSocial);
	const f = await firstPlan(page, { finds: ["Growing food", "Healthy eating", "Garden design"], firstReading: true });
	await toPlan(page);
	await expect(dialog(page)).toContainText("This site pays for the first reading of your own posts.");
	await press(page, "Make my plan");
	const write = dialog(page).getByRole("button", { name: "Write my plan" });
	await expect(write).toBeDisabled();
	expect(f.steps).toEqual(["business"]);
	await dialog(page).getByLabel("Growing food").check();
	await dialog(page).getByLabel("Healthy eating").check();
	// Two at most.
	await expect(dialog(page).getByLabel("Garden design")).toBeDisabled();
	await dialog(page).getByLabel("In your own words (optional)").fill("Without a yard");
	await write.click();
	await expect(dialog(page)).toHaveCount(0);
	await expect.poll(() => messages(page)).toEqual(["Your plan is ready"]);
	await expect.poll(() => f.steps.at(-1)).toBe("questions");
	expect([f.steps, f.chosen, f.words]).toEqual([["business", "accounts", "posts", "study", "plan", "questions"], ["Growing food", "Healthy eating"], "Without a yard"]);
});

test("the price goes with what is ticked, before it is saved", async ({ page }) => {
	await stage(page, atSocial);
	const f = await firstPlan(page, { finds: ["Growing food", "Healthy eating"], apify: true });
	await toPlan(page);
	await press(page, "Make my plan");
	await dialog(page).getByLabel("Growing food").check();
	await expect(dialog(page)).toContainText("They pay Apify for it, about $0.42 at most.");
	await dialog(page).getByLabel("Healthy eating").check();
	await expect(dialog(page)).toContainText("They pay Apify for it, about $0.84 at most.");
	await dialog(page).getByLabel("Growing food").uncheck();
	await expect(dialog(page)).toContainText("They pay Apify for it, about $0.42 at most.");
	expect(f.chosen).toEqual([]);
});

test("Not now asks Claude nothing, and leaving early still makes the pipeline", async ({ page }) => {
	await stage(page, atSocial);
	const f = await firstPlan(page, { apify: true });
	await toPlan(page);
	await expect(dialog(page)).toContainText("They pay Apify for it, about $0.42 at most.");
	await press(page, "Not now");
	await expect(tour(page)).toBeVisible();
	expect([f.steps, f.made]).toEqual([[], 1]);
	await page.goto("about:blank");
	await page.unrouteAll();
	await stage(page, atSocial);
	const again = await firstPlan(page);
	await expect(dialog(page)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect.poll(() => again.made).toBe(1);
	expect(again.steps).toEqual([]);
});

test("a free plan waits for the newsletter's yes, and one that fails says where to start it again", async ({ page }) => {
	await stage(page, atSocial);
	const f = await firstPlan(page, { claude: null, free: "newsletter", fails: true });
	await toPlan(page);
	const make = dialog(page).getByRole("button", { name: "Make my plan" });
	await expect(make).toBeDisabled();
	await dialog(page).getByRole("checkbox").check();
	await make.click();
	await expect(dialog(page).getByRole("alert")).toContainText("could not be started");
	expect(f.claude).toBe("free");
	// Their pages can be read now, and the writing fails.
	Object.assign(f, { offered: ["Selling plants"], chosen: ["Selling plants"] });
	await make.click();
	await expect.poll(() => messages(page)).toEqual(["Your plan was not finished"]);
});

test("without a Claude key to use there is no button that cannot work", async ({ page }) => {
	await stage(page, atSocial);
	await firstPlan(page, { claude: null });
	await toPlan(page);
	await expect(dialog(page).getByRole("button", { name: "Make my plan" })).toHaveCount(0);
	await expect(dialog(page).getByRole("link", { name: /Keys/ })).toBeVisible();
});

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
	for (const step of ["newsletter", "goals", "social", "business", "apify", "plan", "direction"] as const) {
		test(`no critical or serious axe findings (${step}, ${theme}), and it fits a phone`, async ({ page }) => {
			await page.setViewportSize({ width: 375, height: 667 });
			await stage(page, { state: { ...asked, askNewsletter: step === "newsletter", goals: ["social", "business", "apify", "plan", "direction"].includes(step) ? ["sell-products"] : [] } }, { theme, askApify: step === "apify" });
			if (step === "business") await business(page, { hasPages: true });
			if (step === "plan") {
				await firstPlan(page, { claude: null, free: "newsletter" });
				await toPlan(page);
			}
			if (step === "direction") {
				await firstPlan(page, { finds: ["Growing your own fresh food", "Nutrients and benefits of vegetables", "Growing microgreens and sprouts", "Seed saving and heirloom varieties"] });
				await toPlan(page);
				await press(page, "Make my plan");
				await dialog(page).getByLabel("Growing your own fresh food").check();
			}
			if (step === "business" || step === "apify") await press(page, "Continue");
			if (step === "apify") await skipBusiness(page);
			if (step === "business") {
				await expect(dialog(page).getByText("Suggested by Claude")).toBeVisible();
				await dialog(page).getByRole("combobox", { name: "Industries" }).click();
				await expect(dialog(page).getByRole("listbox")).toBeVisible();
			}
			await expect(dialog(page)).toHaveAttribute("data-onboarding", step === "direction" ? "plan" : step);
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
		// What a post of theirs usually gets, where enough of them were read.
		await expect(page.getByText(/last post seen/)).toHaveText([/ · usually 12K views a post$/, /seen Dec 1, 2026$/]);
		await page.getByRole("combobox", { name: "Industries" }).first().click();
		await expect(page.getByRole("listbox")).toBeVisible();
		await reads(page, `industry-${theme}`);
	});
}

const PLAN = {
	summary: "Name the brokerage on every profile, then film tours.",
	audience: "first-time buyers",
	reviews: [
		{ url: "https://homes.com", read: true, there: "Listings and a contact form.", works: "Tours of kitchens get the most replies.", fix: "Say which city you serve." },
		{ url: "https://www.tiktok.com/@janehomes", read: false, there: "", works: "", fix: "" },
	],
	watch: [{ id: "1", platform: "instagram", handle: "austinhomes", profileUrl: "https://www.instagram.com/austinhomes", name: "Austin Homes", about: "House tours", sourceUrl: "https://list.example/", area: "Austin, Texas, United States", style: "Walk and talk", lastPostOn: "2026-12-01", usualViews: null, why: "Study the first line." }],
	ideas: [
		{ id: "i1", opening: "What $900k buys here", style: "Walk-through tour", format: "pov", platform: "instagram", why: "Tours lead in this list.", sourceUrl: "https://list.example/", vote: 0, usedAt: null, madeAt: "2026-12-28T10:00:00Z" },
		{ id: "i2", opening: "Three things I check first", style: "To camera", format: "talking-head-captions", platform: "tiktok", why: "Shows how you work.", sourceUrl: "", vote: 0, usedAt: null, madeAt: "2026-12-28T10:00:00Z" },
		{ id: "i3", opening: "An idea from last month", style: "Skit", format: "skit", platform: "", why: "", sourceUrl: "", vote: -1, usedAt: null, madeAt: "2026-11-28T10:00:00Z" },
	],
	rules: [{ rule: "Name the brokerage in every ad.", sourceUrl: "https://rules.example/" }],
	todo: ["Say what the corner flat costs: no page gives a price.", "Film the street door on a weekday morning."],
	kinds: [
		{ name: "Tour with its price", own: { posts: 9, times: 2.1 }, market: { posts: 24, times: 1.6 }, next: "more" },
		{ name: "Quote card", own: { posts: 12, times: 0.4 }, market: null, next: "less" },
		{ name: "A buyer's story", own: null, market: { posts: 11, times: 1.9 }, next: "try" },
	],
};
const BUILT = { opening: "The price, said at the street door.", story: "Three rooms in the order somebody walks them, then the view.", ask: "Which room would you change first?" };

const POSTS = {
	hasApify: true,
	sharedKey: false,
	own: { posts: [{ account: "janehomes", platform: "instagram", url: "https://www.instagram.com/p/1", text: "Kitchen before and after", postedAt: "2026-12-01T00:00:00Z", views: 12400, likes: 310, comments: 12, shares: null, times: 4.2, sourceUrl: "" }, { account: "janehomes", platform: "tiktok", url: "", text: "Moving day", postedAt: null, views: 900, likes: null, comments: null, shares: null, times: null, sourceUrl: "https://list.example/top" }], readAt: "2026-12-28T09:00:00Z", accounts: 2, needApify: 0, usd: 0.06 },
	market: { posts: [] as unknown[], readAt: null as string | null, accounts: 3, needApify: 0, usd: 0.42, search: true },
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
				// Which kinds of post work is a request of its own, and a plan is made without it too.
				if (!answers || route.request().postDataJSON().study) return route.fulfill({ status: 502, contentType: "application/json", body: "{}" });
				Object.assign(state, { plan: PLAN, madeAt: "2026-12-28T10:00:00Z" });
			}
			return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) });
		});
		const changes: unknown[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/research/ideas`, (route) => {
			changes.push(route.request().postDataJSON());
			return route.fulfill({ status: changes.length === 2 ? 500 : 200, contentType: "application/json", body: '{"ok":true}' });
		});
		const read: string[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/research/posts*`, (route) => {
			if (route.request().method() === "GET") return route.fulfill(json(POSTS));
			const { step } = route.request().postDataJSON() as { step: string };
			read.push(step);
			// The posts are read without a search too.
			if (step === "search") return route.fulfill(json({}, 502));
			const post = { ...POSTS.own.posts[0], account: "nychomes", url: "https://www.instagram.com/p/2", text: "Price first, then the tour", times: 9, ...(step === "videos" ? { built: BUILT } : {}) };
			const market = { ...POSTS.market, posts: [post], readAt: "2026-12-28T11:00:00Z", accounts: 0, search: false };
			return route.fulfill(json({ ...POSTS, sharedKey: true, market, failed: step === "market" ? ["lahomes"] : [] }));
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
		expect([asked, b.searches]).toEqual([[{ locale: "en", study: true }, { locale: "en" }, { locale: "en", study: true }, { locale: "en" }], 2]);
		const part = (name: string) => page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) }).last();
		await expect(part("Which kinds of post work").getByRole("listitem")).toHaveText([
			"Tour with its priceYours: 2.1× your usual, 9 postsOthers in your market: 1.6× their usual, 24 postsMake more of these",
			"Quote cardYours: 0.4× your usual, 12 postsMake fewer of these",
			"A buyer's storyOthers in your market: 1.9× their usual, 11 postsTry one of these",
		]);
		await expect(part("What only you can do").getByRole("listitem")).toHaveText(PLAN.todo);
		// What works: theirs, then the market's once it is read.
		const own = page.getByRole("region", { name: "What works for you" });
		await expect(own).toContainText("4.2× this account's usual");
		await expect(own).toContainText("Instagram · janehomes · 12K views · 310 likes · 12 comments");
		await expect(own).toContainText("Found on the web by AI. It may be out of date. Source");
		await expect(own.locator('a[href="https://list.example/top"]')).toHaveCount(1);
		await expect(own).toContainText("Tours of kitchens get the most replies.");
		const market = page.getByRole("region", { name: "What works in your market" });
		await expect(market).toContainText("Price-first tours");
		await expect(market).toContainText("about $0.42 at most");
		await expect(own).toContainText("Uses your Apify credit, about $0.06 at most.");
		await market.getByRole("button", { name: "Find and read the top posts" }).click();
		await expect(own).toContainText("Uses Apify credit from the person who shared their key, about $0.06 at most.");
		await expect(market.getByRole("link", { name: "Price first, then the tour" })).toBeVisible();
		await expect(market.getByRole("alert")).toHaveText("Not read: lahomes");
		expect(read).toEqual(["search", "market", "videos"]);
		await market.getByText("How it is built").click();
		await expect(market).toContainText(BUILT.story);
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
		expect(saved[0].args.markdown).toContain("## What only you can do");
		await reads(page, `plan-${theme}`);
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
	const none = { posts: [], readAt: null, accounts: 0, needApify: 0, usd: 0 };
	await page.route(`${HARNESS_ORIGIN}/api/research/posts*`, (route) => route.fulfill(json({ hasApify: false, sharedKey: false, own: { ...none, accounts: 2, free: true }, market: { ...none, needApify: 3 } })));
	await page.route(`${HARNESS_ORIGIN}/api/research/plan`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) }));
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(() => window.__onboarding.mountPage("light", "plan"));
	await expect(page.getByText("Claude is writing your ideas.")).toBeVisible();
	await expect(page.getByRole("button", { name: "Get ideas" })).toBeDisabled();
	Object.assign(state, { plan: PLAN, running: false, blocked: "industry" });
	await page.clock.runFor(11_000);
	await expect(page.getByRole("heading", { name: "Ideas for you" })).toBeVisible();
	// Without an Apify key of theirs, the site may pay for their own posts once, and never for the market's.
	const own = page.getByRole("region", { name: "What works for you" });
	await expect(own.getByRole("button", { name: "Read posts from 2 accounts" })).toBeVisible();
	await expect(own).toContainText("This site pays for this first reading.");
	await expect(own).not.toContainText("credit");
	await expect(page.getByRole("region", { name: "What works in your market" }).getByRole("button")).toHaveCount(0);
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
	todo: PLAN.todo,
	kinds: PLAN.kinds,
	ownPosts: POSTS.own.posts,
	marketPosts: [{ ...POSTS.own.posts[0], account: "nychomes", text: "What $2M buys in Queens", views: 812000, times: 9.6, kind: PLAN.kinds[0].name, built: BUILT }],
};
/** An idea that answers what people ask. */
const ASKED = { opening: "What a home survey costs, and what it finds", style: "Talk to camera", format: "talking-head-captions", platform: "instagram", why: "It comes up every month.", sourceUrl: "https://forum.example/first-homes", asked: { question: "What does a survey cost?", where: "First Homes Forum" } };
const NAME = "jane-homes";
const RESEARCH = { name: "Jane Homes", website: "https://homes.com", accounts: [{ platform: "instagram", handle: "janehomes", profileUrl: "https://www.instagram.com/janehomes" }], madeAt: "2026-12-28T10:00:00Z", report: REPORT };
/** What a plan page's server gives someone who only has the link, and `over`. */
function planData(over: Record<string, unknown> = {}) {
	return {
		planId: NAME,
		found: {
			detail: {
				plan: { id: NAME, title: "Jane Homes", intro: "", objective: "", objective_description: "", budget_type: "monthly", daily_budget: 0, end_date: null, estimates: {}, comparison: {}, shotstack_template_id: null, created_at: "2026-12-27T10:00:00Z", updated_at: "2026-12-27T10:00:00Z" },
				platforms: [],
				content: [],
				planComments: [],
				contentComments: {},
				template: null,
			},
			view: { layout: { main: [], side: [], full: [] }, visitors: { comments: true, contentRows: false, blocks: [] }, entries: [] },
			page: { edit: false, mine: false, locked: true, on: true, hasPassword: false, approvers: "link", owner: false, approve: true, hasPipeline: true, unclaimed: false, signedIn: false, build: false, adding: true, blocks: null, goals: [], research: null, weeks: [], packages: [], pipeline: null, links: [], client: { title: "", description: "", image: "", header: null, footer: null, links: { openHref: null, mcpUrl: "/api/mcp" }, draft: false, blocks: null }, stage: "new", hide: [], deal: null, report: false, ...over },
		},
	};
}
async function openPlan(page: Page, theme: "light" | "dark", over: Record<string, unknown> = {}, props: Record<string, unknown> = {}): Promise<void> {
	await page.addStyleTag({ content: css });
	await page.addStyleTag({ content: marketing });
	await addSpecBundle(page, bundle);
	await page.evaluate(([t, d]) => window.__onboarding.mountPlan(t, d as never), [theme, { ...planData(over), ...props }] as const);
}
/** Nothing axe finds, and nothing wider than a phone. */
async function reads(page: Page, shot: string): Promise<void> {
	// A colour on its way to another is not one to read by. What turns without end is not waited for.
	await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY));
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${shot}.png`, fullPage: true });
	const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
	expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
	expect(await page.locator("body").innerText()).not.toMatch(/\bNaN\b|\bundefined\b|\[object /);
}
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

/** A plan's research on the server, with Claude's and Apify's parts played. */
async function research(page: Page, over: Partial<ResearchState> = {}) {
	const state: ResearchState = { website: "", accounts: [], pages: [], goals: [], offered: [], chosen: [], words: "", area: "world", place: "", madeAt: null, running: false, signedIn: true, claude: "own", free: null, hasApify: true, firstReading: false, usd: over.hasApify === false ? 0 : 0.42, credit: null, campaigns: false, adds: [], addsFree: false, shared: { claude: false, apify: false }, ...over };
	const done = { state, saved: [] as unknown[], steps: [] as ClientStep[], apify: [] as boolean[], joined: 0, keyWorks: true, /** What people ask is found once this is over. */ found: Promise.resolve() };
	await weekly(page);
	await page.route(researchOf(NAME), (route) => {
		if (route.request().method() === "PATCH") {
			const change = route.request().postDataJSON() as { accounts: string[] };
			done.saved.push(change);
			const profiles = change.accounts.filter((a) => a.includes("instagram.com"));
			Object.assign(state, change, { accounts: profiles.map((profileUrl) => ({ platform: "instagram", handle: "janehomes", profileUrl })), pages: change.accounts.filter((a) => a.startsWith("https://") && !profiles.includes(a)) });
			return route.fulfill(json({ ...state, refused: { website: false, accounts: change.accounts.filter((a) => !a.startsWith("https://")) } }));
		}
		return route.fulfill(json({ ...state, ...pricedFor(route, state) }));
	});
	await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/research/run`, async (route) => {
		const { step, apify } = route.request().postDataJSON() as { step: ClientStep; apify: boolean };
		done.steps.push(step);
		done.apify.push(apify);
		if (step === "questions") await done.found;
		if (!done.keyWorks) return route.fulfill(json({ error: "Claude did not accept that key.", key: true }, 400));
		if (step === "accounts") return route.fulfill(json({}, 502));
		if (step === "business") Object.assign(state, { offered: ["Selling homes", "Renting", "Moving house"] });
		if (step === "ways" || step === "questions") Object.assign(state, { adds: state.adds.filter((what) => what !== step) });
		if (step === "plan") Object.assign(state, { madeAt: "2026-12-29T10:00:00Z", adds: ["questions"], ...(state.claude === "free" ? { claude: null, free: "used" } : {}) });
		return route.fulfill(json({ ...state, failed: step === "posts" ? ["nychomes"] : [] }));
	});
	await page.route(`${HARNESS_ORIGIN}/api/account/newsletter`, (route) => {
		done.joined++;
		Object.assign(state, { claude: "free", free: null });
		return route.fulfill(json({}));
	});
	return done;
}

/** The weekly readings of the plans, on the server. */
async function weekly(page: Page, over: Record<string, unknown> = {}) {
	const read = (platform: string, weekday: number, usd: number, readAt: string | null) => ({ platform, weekday, usd, readAt });
	const state: Record<string, unknown> = { offered: true, usd: null, by: null, spent: 0, hasApify: true, reads: [read("facebook", 1, 0.25, null), read("instagram", 4, 0.14, "2026-12-24T14:00:00Z")], ...over };
	const limits: Array<number | null> = [];
	await page.route(`${HARNESS_ORIGIN}/api/plan/*/research/weekly`, (route) => {
		if (route.request().method() === "PUT") {
			const { usd } = route.request().postDataJSON() as { usd: number | null };
			limits.push(usd);
			if (usd !== null && usd > 1000) return route.fulfill(json({ problem: "usd" }, 400));
			Object.assign(state, { usd, by: usd === null ? null : "me" });
		}
		return route.fulfill(json(state));
	});
	return { state, limits };
}

const VIDEO = path.join(import.meta.dirname, "fixtures", "vision-preview-60s.webm");
const PICTURE = path.join(import.meta.dirname, "..", "..", "public", "landing", "short-form-600.webp");
const ITEMS = [
	{ key: "video:a1", kind: "video", title: "Three things buyers miss", text: "Look up.\n\n#homes", src: "https://files.example/a1.mp4", poster: "https://files.example/a1.jpg", seconds: 34, source: "", posts: [{ platform: "instagram", account: "janehomes", text: "" }], at: "2027-01-04T14:00:00Z", answer: { status: "approved", by: "Jane", at: "2026-12-28T10:00:00Z" }, comments: [] },
	{ key: "video:a2", kind: "video", title: "Tour of the kitchen", text: "", src: "https://files.example/a2.mp4", poster: null, seconds: 21, source: "", posts: [], at: null, answer: null, comments: [{ id: "c1", by: "Sam", text: "Can the price be first?", at: "2026-12-28T10:00:00Z" }] },
	{ key: "clip:b1", kind: "clip", title: "Why listings sit", text: "Most sit because of the first photo.", src: null, poster: null, seconds: 40, source: "Interview", posts: [], at: null, answer: null, comments: [] },
];
const PIPELINE = {
	items: ITEMS,
	dates: [
		{ id: "d1", title: "Three things buyers miss", at: "2027-01-04T14:00:00Z", posted: false, places: [{ platform: "instagram", account: "janehomes", url: "" }] },
		{ id: "d2", title: "Moving day", at: "2026-12-20T14:00:00Z", posted: true, places: [{ platform: "tiktok", account: "janehomes", url: "https://www.tiktok.com/@janehomes/video/1" }] },
	],
	accounts: [{ platform: "instagram", name: "janehomes", avatarUrl: "", profileUrl: "https://www.instagram.com/janehomes" }],
	sources: [{ name: "Interview", seconds: 1840 }],
	logo: "",
};

/** Weeks of a plan's numbers, the newest first: one network each day of the week, read at two in the afternoon. */
const week = (platform: string, date: string, over: Record<string, unknown>) => ({ platform, week: date, readAt: `${date}T14:00:00Z`, accounts: ["janehomes"], posts: 3, views: null, likes: null, comments: null, shares: null, best: null, ...over });
const views = (n: number) => ({ views: n, likes: Math.round(n / 40), comments: Math.round(n / 800) });
const on = (platform: string, day: number, date: string, over: Record<string, unknown>) => ({ ...week(platform, date, over), readAt: new Date(Date.parse(`${date}T14:00:00Z`) + (day - 1) * 86_400_000).toISOString() });
const WEEKS = [
	on("instagram", 4, "2026-12-28", { ...views(9400), posts: 4, best: { ...POSTS.own.posts[0], account: "janehomes", text: "Three things buyers miss", url: "https://www.instagram.com/p/1/", times: 2.4 } }),
	on("youtube", 3, "2026-12-28", { posts: 0, views: 0, likes: 0, comments: 0 }),
	on("tiktok", 2, "2026-12-28", { ...views(15_200), shares: 210 }),
	on("facebook", 1, "2026-12-28", { likes: 80, comments: 9, shares: 7 }),
	on("instagram", 4, "2026-12-21", views(6900)),
	on("facebook", 1, "2026-12-21", { likes: 41, comments: 3, shares: 2 }),
	on("instagram", 4, "2026-12-14", views(7300)),
	on("tiktok", 2, "2026-12-14", views(9900)),
	on("instagram", 4, "2026-12-07", views(5100)),
	on("instagram", 4, "2026-11-30", views(4800)),
];

const NO_PICTURE = path.join(import.meta.dirname, "..", "..", "public", "landing", "email-none.png");
const EMAIL: PlanEmail = planEmail("Action Editor", null);
/** What the fields hold for someone with two plans: one with news, and one where nothing was read yet. */
const EMAIL_VALUES: Record<string, string> = {
	plan_count: "2",
	plan_news: "yes",
	...Object.fromEntries([1, 2].flatMap((n) => ["link", "best_link", "post_link", "video_1_link", "video_2_link", "video_3_link"].map((key) => [`plan_${n}_${key}`, "https://site.example/plan/jane-homes"]))),
	...Object.fromEntries([1, 2].flatMap((n) => [1, 2, 3].map((v) => [`plan_${n}_video_${v}_picture`, `https://site.example/${n === 1 && v < 3 ? `still-${v}.webp` : "none.png"}`]))),
	plan_1_name: "Jane Homes",
	plan_1_website: "homes.com",
	plan_1_week_label: "Last 7 days: Instagram",
	plan_1_week: "4 posts, 9,400 views, +36% from the week before",
	plan_1_best_label: "Best post",
	plan_1_best: "janehomes: Three things buyers miss before they walk into an open house",
	plan_1_waiting_label: "Waiting for your approval: 2",
	plan_1_video_1: "Tour of the kitchen",
	plan_1_video_2: "What $2M buys in Queens, and why the one next door sells first",
	plan_1_idea_label: "To film next",
	plan_1_idea: "Stand at the street door and say the price first.",
	plan_1_post_label: "Doing well in your market",
	plan_1_post: "nychomes: What $2M buys in Queens",
	plan_2_name: "Second <plan>",
};

for (const theme of ["light", "dark"] as const) {
	test(`whoever has the link approves a video, asks for changes, comments and leaves a link, on a phone and past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		await page.route("https://files.example/**", (route) => route.fulfill(route.request().url().endsWith(".jpg") ? { contentType: "image/webp", path: PICTURE } : { contentType: "video/webm", path: VIDEO }));
		const sent: Array<Record<string, unknown>> = [];
		const said: Record<string, { answer: unknown; comments: unknown[] }> = Object.fromEntries(ITEMS.map((i) => [i.key, { answer: i.answer, comments: [...i.comments] }]));
		let works = false;
		await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/items`, (route) => {
			const body = route.request().postDataJSON() as { key: string; status?: string; comment?: string; name: string };
			sent.push(body);
			if (!works) return route.fulfill(json({ error: "no" }, 500));
			const now = said[body.key];
			const at = "2026-12-29T10:00:00Z";
			if (body.status !== undefined) now.answer = body.status ? { status: body.status, by: body.name, at } : null;
			if (body.comment) now.comments.push({ id: `c${sent.length}`, by: body.name, text: body.comment, at });
			return route.fulfill(json(now));
		});
		await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/links`, (route) => {
			const body = route.request().postDataJSON() as { url: string; note: string; name: string };
			sent.push(body);
			return route.fulfill(json({ id: "l1", url: `https://${body.url}`, note: body.note, by: body.name, at: "2026-12-29T10:00:00Z", mine: false }, 201));
		});
		// Something is scheduled, so it is the page of a client.
		await openPlan(page, theme, { pipeline: PIPELINE, stage: "client" });

		// What waits is first, with nothing of the page's tools.
		await expect(page.getByRole("heading", { level: 1 })).toHaveText("Jane Homes");
		await expect(page.locator("[data-plan-tools]")).toHaveCount(0);
		await expect(page.getByText("2 wait for your answer.")).toBeVisible();
		const cards = page.locator(".ael-cp-clip");
		await expect(cards.locator("h3")).toHaveText(["Tour of the kitchen", "Why listings sit", "Three things buyers miss"]);
		await expect(cards.nth(1)).toContainText("Clip idea · 0:40 · Interview");
		await expect(cards.nth(2)).toContainText("Approved by Jane, Dec 28, 2026");
		// A finished video shows its still until it is played.
		await expect(cards.nth(2).locator("video")).toHaveAttribute("poster", "https://files.example/a1.jpg");
		await expect(cards.nth(0).locator("video")).not.toHaveAttribute("poster");

		await page.getByLabel("Your name").first().fill("Jane");
		await cards.nth(0).getByRole("button", { name: "Approve" }).click();
		await expect(cards.nth(0).getByRole("alert")).toHaveText("That didn't work. Try again.");
		works = true;
		await cards.nth(0).getByRole("button", { name: "Approve" }).click();
		await expect(cards.nth(0).getByRole("group", { name: "Approved by Jane, Dec 29, 2026" })).toBeVisible();
		await expect(cards.nth(0).getByRole("button", { name: "Approve" })).toHaveAttribute("aria-pressed", "true");
		await expect(cards.locator("h3")).toHaveText(["Tour of the kitchen", "Why listings sit", "Three things buyers miss"]);
		// Asking for changes goes on to say which.
		await cards.nth(1).getByRole("button", { name: "Ask for changes" }).click();
		await expect(cards.nth(1).getByLabel("What should change?")).toBeFocused();
		await page.keyboard.type("Say the street first");
		await cards.nth(1).getByRole("button", { name: "Send" }).click();
		await expect(cards.nth(1).getByRole("listitem")).toContainText("Say the street first");
		await expect(page.getByText("Nothing waits for your answer.")).toBeVisible();
		// The same button again takes an answer back.
		await cards.nth(0).getByRole("button", { name: "Approve" }).click();
		await expect(page.getByText("1 waits for your answer.")).toBeVisible();
		await expect(page.getByText("Approving tells the team. It does not post the video by itself.")).toBeVisible();
		expect(sent.slice(1)).toEqual([
			{ key: "video:a2", status: "approved", name: "Jane" },
			{ key: "clip:b1", status: "rejected", name: "Jane" },
			{ key: "clip:b1", comment: "Say the street first", name: "Jane" },
			{ key: "video:a2", status: "", name: "Jane" },
		]);

		const next = page.locator(".ael-cp-calendar section").first();
		await expect(next).toContainText("Coming up");
		await expect(next).toContainText("Monday, January 4, 2027");
		await expect(page.getByRole("link", { name: "See the post" })).toHaveAttribute("href", "https://www.tiktok.com/@janehomes/video/1");

		await page.getByLabel("Web address").fill("drive.example/footage");
		await page.getByLabel("What is it? (optional)").fill("Drone footage");
		await page.getByRole("button", { name: "Add link" }).click();
		await expect(page.getByRole("link", { name: "drive.example/footage" })).toHaveAttribute("href", "https://drive.example/footage");
		await expect(page.getByLabel("Web address")).toHaveValue("");
		expect(sent.at(-1)).toEqual({ url: "drive.example/footage", note: "Drone footage", name: "Jane" });
		await reads(page, `plan-visitor-${theme}`);
	});

	test(`someone who may not approve is told who may, reads the answers and still comments, past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		await page.route("https://files.example/**", (route) => route.fulfill({ status: 404, body: "" }));
		const client = { ...(planData().found.page.client as object), draft: true };
		await openPlan(page, theme, { pipeline: PIPELINE, approvers: "pipeline", approve: false, client });
		await expect(page.getByText("2 wait for approval.")).toBeVisible();
		await expect(page.getByText("Only people invited to this plan can approve or ask for changes here.")).toBeVisible();
		await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", /next=%2Fplan%2Fjane-homes/);
		await expect(page.getByRole("button", { name: /^(Approve|Ask for changes)$/ })).toHaveCount(0);
		const cards = page.locator(".ael-cp-clip");
		await expect(cards.nth(0)).toContainText("Waiting for approval");
		await expect(cards.nth(2)).toContainText("Approved by Jane, Dec 28, 2026");
		await expect(cards.nth(0).getByLabel("Comment")).toBeVisible();
		// The page is open to them: only the site owner's layout for it is a draft.
		await expect(page.getByText("You see this plan in your own layout, which is still a draft.")).toBeVisible();
		await expect(page.getByText("only this site's owners can see this page")).toHaveCount(0);
		await reads(page, `plan-not-an-approver-${theme}`);
	});

	test(`a plan's maker says what it is for and has it researched, on a phone and past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const done = await research(page, { hasApify: false });
		await openPlan(page, theme, { edit: true, mine: true, signedIn: true, build: true, hasPipeline: false, client: null });
		const form = page.locator("[data-plan-research]");
		await expect(form.getByRole("link", { name: "Settings → Keys" })).toHaveAttribute("href", "/app/media?settings=api-keys");
		await form.getByLabel("Get more leads").check();
		await form.getByLabel("Website").fill("homes.com");
		const addresses = form.getByLabel("Social profiles and other public pages");
		await addresses.fill("https://www.instagram.com/janehomes\nnonsense\nhttps://reviews.example/jane");
		await form.getByRole("button", { name: "Save", exact: true }).click();
		// What cannot be used is named and stays to be corrected; the rest is saved, and nothing is made before that.
		await expect(form.getByRole("alert")).toContainText("These addresses cannot be used: nonsense.");
		await expect(form.getByRole("alert")).toContainText("The rest is saved.");
		await expect(addresses).toHaveValue("https://www.instagram.com/janehomes\nhttps://reviews.example/jane\nnonsense");
		await reads(page, `plan-refused-${theme}`);
		await form.getByRole("button", { name: "Run the analysis" }).click();
		await expect.poll(() => done.saved.length).toBe(2);
		await expect(form.getByRole("alert")).toContainText("nonsense");
		expect(done.steps).toEqual([]);
		await addresses.fill("https://www.instagram.com/janehomes\nhttps://reviews.example/jane\n");
		await reads(page, `plan-research-${theme}`);
		await expect(form).toContainText("on your own Claude key. Claude charges your account for it.");
		await expect(form).not.toContainText("Posts are read");
		// A key that does not work stops it.
		done.keyWorks = false;
		await form.getByRole("button", { name: "Run the analysis" }).click();
		await expect(form.getByRole("alert")).toHaveText("Your key could not be used: Claude did not accept that key.");
		expect(done.saved.at(-1)).toEqual({ goals: ["get-leads"], website: "homes.com", accounts: ["https://www.instagram.com/janehomes", "https://reviews.example/jane"], chosen: [], words: "", area: "world" });
		expect(done.steps).toEqual(["business"]);
		// With an Apify key added in another tab posts are read too; a lookup that fails stops nothing.
		done.keyWorks = true;
		Object.assign(done.state, { hasApify: true, usd: 0.42, shared: { claude: true, apify: true } });
		await page.evaluate(() => window.dispatchEvent(new Event("focus")));
		await expect(form).toContainText("on a Claude key somebody shared with you. They pay Claude for it.");
		await expect(form).toContainText("Posts are read with an Apify key somebody shared with you. They pay Apify for it, about $0.42 at most.");
		await expect(form.getByRole("link", { name: "Settings → Keys" })).toHaveCount(0);
		await form.getByRole("button", { name: "Run the analysis" }).click();
		// What it is about is theirs to say, where they can see it; nothing is written before that.
		await expect(form.getByRole("group", { name: "What should the videos be about?" }).getByRole("alert")).toContainText("Pick what the videos should be about");
		await expect(form.getByLabel("Selling homes")).toBeFocused();
		await expect(form.getByLabel("Selling homes")).toBeInViewport();
		expect(done.steps).toEqual(["business", "business"]);
		await form.getByLabel("Selling homes").check();
		await expect(form).toContainText("about $0.42 at most.");
		await form.getByLabel("Moving house").check();
		await expect(form).toContainText("about $0.84 at most.");
		await expect(form.getByLabel("Renting")).toBeDisabled();
		await reads(page, `plan-direction-${theme}`);
		// The plan is shown without loading the page again, which would cut the writing of its scripts short.
		const opening = PLAN.ideas[0].opening;
		let drafts: Record<string, unknown> = {};
		let write = () => {};
		const written = new Promise<void>((resolve) => {
			write = resolve;
		});
		await page.route(`${HARNESS_ORIGIN}/plan-page`, (route) => route.fulfill(json(planData({ edit: true, mine: true, signedIn: true, build: true, hasPipeline: false, client: null, research: RESEARCH }).found)));
		await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/scripts`, async (route) => {
			if (route.request().method() === "POST") {
				await written;
				drafts = { [opening]: KALE_DRAFT };
			}
			return route.fulfill(json({ drafts, key: "own", pipelineId: null }));
		});
		let found = () => {};
		done.found = new Promise<void>((resolve) => {
			found = resolve;
		});
		await form.getByRole("button", { name: "Run the analysis" }).click();
		await expect.poll(() => done.steps).toEqual(["business", "business", "accounts", "posts", "search", "market", "study", "plan", "questions"]);
		expect(done.saved.at(-1)).toMatchObject({ chosen: ["Selling homes", "Moving house"] });
		// Nobody waits for what people ask either.
		await expect(page.locator("#plan").getByRole("heading", { name: `“${opening}”` })).toBeVisible();
		await expect(form.getByRole("status")).toContainText("looking for what people ask, to find more post ideas. Keep this page open.");
		await expect(page.locator("[data-plan-adds]")).toHaveCount(0);
		found();
		await expect(form.getByRole("status")).toContainText("The analysis is done.");
		await expect(form.getByRole("status")).toContainText("Claude is writing a script for each idea. Keep this page open");
		await expect(form.getByRole("link", { name: "See the plan" })).toHaveAttribute("href", "#plan");
		await expect(page.locator("#plan").getByRole("heading", { name: `“${opening}”` })).toBeVisible();
		await expect(page.locator("#plan").getByText("Script", { exact: true })).toHaveCount(0);
		// Off the button, whose colour under the pointer is not one to read by.
		await page.mouse.move(0, 0);
		await reads(page, `plan-made-${theme}`);
		write();
		await expect(form.getByRole("status")).toContainText("The scripts of the ideas are ready.");
		await expect(page.locator("#plan").getByText("Script", { exact: true })).toHaveCount(1);
		await expect(page.locator(".ael-cp-script ol")).toHaveCSS("list-style-type", "decimal");
	});

	test(`an analysis leaves Apify out where the person says so, and while its credit is used up (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const done = await research(page, { website: "https://homes.com", offered: ["Selling homes"], chosen: ["Selling homes"], campaigns: true });
		await openPlan(page, theme, { edit: true, mine: true, signedIn: true, build: true, hasPipeline: false, client: null });
		const form = page.locator("[data-plan-research]");
		const reading = form.getByLabel("Read posts with Apify");
		await expect(reading).toBeChecked();
		await expect(form).toContainText("Posts are read with your own Apify key. Apify charges your account for it, about $0.42 at most.");
		await reading.uncheck();
		await expect(form).toContainText("The plan is then made from the pages Claude can open, without the view counts of most posts.");
		await expect(form).not.toContainText("$0.42");
		await reads(page, `plan-without-apify-${theme}`);
		await form.getByRole("button", { name: "Run the analysis" }).click();
		await expect.poll(() => done.steps).toEqual(["accounts", "study", "campaigns", "plan", "questions"]);
		expect([...new Set(done.apify)]).toEqual([false]);
		await expect(form.getByRole("status")).toContainText("The analysis is done.");
		// Used up: nothing to tick, and it says from when there is new credit. What they buy in another tab is there when they come back.
		const until = "2027-01-24T20:00:00Z";
		Object.assign(done.state, { credit: { over: true, enough: false, until } });
		await form.getByRole("button", { name: "Save", exact: true }).click();
		await expect(form).toContainText("The Apify credit is used up. New credit comes on Jan 24, 2027. Until then the plan is made without reading posts.");
		await expect(reading).toHaveCount(0);
		Object.assign(done.state, { credit: { over: false, enough: true, until } });
		await page.evaluate(() => window.dispatchEvent(new Event("focus")));
		await expect(reading).toBeVisible();
	});

	test(`what is new since a plan was made is added to it, and the plan is not made again (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const done = await research(page, { website: "https://homes.com", madeAt: "2026-12-29T10:00:00Z", offered: ["Selling homes"], chosen: ["Selling homes"], campaigns: true, adds: ["ways", "questions"] });
		const seen = { edit: true, mine: true, signedIn: true, build: true, hasPipeline: false, client: null, goals: ["sell-products"] };
		await page.route(`${HARNESS_ORIGIN}/plan-page`, (route) => route.fulfill(json(planData({ ...seen, research: { ...RESEARCH, report: { ...REPORT, ideas: [REPORT.ideas[0], ASKED, REPORT.ideas[1]], order: { amount: 50, currency: "USD", url: "https://homes.com/shop" } } } }).found)));
		let asked = 0;
		await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/scripts`, (route) => {
			if (route.request().method() === "POST") asked++;
			return route.fulfill(json({ drafts: {}, key: "own", pipelineId: null }));
		});
		await openPlan(page, theme, { ...seen, research: RESEARCH });
		await page.getByText("Change the assumptions").click();
		await expect(page.getByLabel("Average order (USD)")).toHaveValue("0");
		await page.getByRole("button", { name: "Analysis", exact: true }).click();
		const adds = page.locator("[data-plan-adds]");
		await expect(adds.getByRole("listitem")).toHaveText([/^Which ways to use this app/, /^More post ideas: what people ask/]);
		await expect(adds).toContainText("Adding them changes nothing that is in the plan already");
		await reads(page, `plan-adds-${theme}`);
		await adds.getByRole("button", { name: "Add what is new" }).click();
		await expect.poll(() => done.steps).toEqual(["campaigns", "ways", "questions"]);
		await expect(page.locator("[data-plan-research]").getByRole("status")).toContainText("Done. The rest of the plan is as it was.");
		// The ideas it brought get their scripts, as the others did.
		await expect(page.locator("[data-plan-research]").getByRole("status")).toContainText("The scripts of the ideas are ready.");
		expect(asked).toBe(1);
		await expect(adds).toHaveCount(0);
		// The calculator on the open page goes on from the price that came with it, and the new idea says what people ask.
		await expect(page.getByLabel("Average order (USD)")).toHaveValue("50");
		await expect(page.locator("#plan").getByText("People ask: “What does a survey cost?”")).toBeVisible();
		await expect(page.locator("#plan").getByRole("link", { name: "First Homes Forum" })).toHaveAttribute("href", ASKED.sourceUrl);
		await page.mouse.move(0, 0);
		await reads(page, `plan-asked-${theme}`);
		// What goes with a plan the site gave costs somebody without a key nothing.
		Object.assign(done.state, { adds: ["questions"], addsFree: true, claude: null, free: "used" });
		await page.locator("[data-plan-research]").getByRole("button", { name: "Save", exact: true }).click();
		await expect(adds).toContainText("and is free: it goes with your free analysis.");
		await expect(adds).not.toContainText("costs");
		await adds.getByRole("button", { name: "Add what is new" }).click();
		await expect.poll(() => done.steps.at(-1)).toBe("questions");
		await expect(adds).toHaveCount(0);
	});

	test(`a free plan can be made once more for another direction, and not for the same (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const done = await research(page, { claude: null, free: "change", hasApify: false, madeAt: "2026-12-29T10:00:00Z", offered: ["Selling homes", "Renting"], chosen: ["Selling homes"] });
		await openPlan(page, theme, { edit: true, mine: true, signedIn: true, build: true, hasPipeline: false, client: null });
		const form = page.locator("[data-plan-research]");
		const again = form.getByRole("button", { name: "Run it again" });
		await expect(form).toContainText("You can change what the videos are about once");
		await expect(again).toBeDisabled();
		await form.getByLabel("Selling homes").uncheck();
		await form.getByLabel("Renting").check();
		await again.click();
		await expect.poll(() => done.steps).toEqual(["accounts", "study", "plan", "questions"]);
	});

	test(`the first analysis is free for whoever joins the newsletter, and one made elsewhere is waited for (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const done = await research(page, { claude: null, free: "newsletter", hasApify: false, firstReading: true, offered: ["Selling homes"], chosen: ["Selling homes"] });
		await openPlan(page, theme, { edit: true, mine: true, signedIn: true, build: true, hasPipeline: false, client: null });
		const form = page.locator("[data-plan-research]");
		const run = form.getByRole("button", { name: "Run the analysis" });
		await expect(run).toBeDisabled();
		await expect(form).toContainText("Your first analysis is free with our newsletter");
		await expect(form).toContainText("To include other accounts' posts with their view counts, add your own Apify key");
		await form.getByLabel("Send me the newsletter. I can leave it any time.").check();
		await reads(page, `plan-free-${theme}`);
		await run.click();
		await expect.poll(() => done.steps).toEqual(["accounts", "posts", "study", "plan", "questions"]);
		expect(done.joined).toBe(1);
	});

	test(`a pipeline gets its plan link, reads what was answered, and sets who opens it, past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		await research(page);
		const PIPE = "00000000-0000-4000-8000-00000000000a";
		const none = { plan: null as unknown, ideas: [], said: [] as unknown[], links: [] as unknown[], free: [{ id: "old-plan", title: "An old plan" }] };
		let state = { ...none };
		const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
		const moved: string[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/pipeline-plan*`, (route) => {
			const method = route.request().method();
			if (method !== "GET") {
				const body = route.request().postDataJSON() as { pipelineId: string; plan?: string };
				sent.push({ method, body });
				if (body.plan === "taken-name") return route.fulfill(json({ error: "taken", problem: "taken" }, 409));
				state = method === "DELETE" ? { ...none } : { ...none, plan: { name: body.plan, title: "Jane Homes", on: true, hasPassword: false, approvers: "link", owner: true, steerId: "content-plan:plan:p1" }, free: [] };
			}
			return route.fulfill(json(state));
		});
		await page.route(`${HARNESS_ORIGIN}/api/plan/*/page`, (route) => {
			const body = route.request().postDataJSON() as { on?: boolean; password?: string; approvers?: string; name?: string };
			sent.push({ method: "PUT", body });
			moved.push(new URL(route.request().url()).pathname.split("/")[3]);
			if (body.name === "somebody-s") return route.fulfill(json({ error: "taken", problem: "taken" }, 409));
			return route.fulfill(json({ ...(body.name ? { name: body.name } : {}), ...(body.approvers ? { approvers: body.approvers } : {}), ...(body.on === undefined ? {} : { on: body.on }), ...(body.password === undefined ? {} : { hasPassword: body.password !== "" }) }));
		});
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountPage(t, "plan-link"), theme);

		const box = page.locator("[data-plan-link-box]");
		const window_ = page.locator("[data-plan-window]");
		await box.getByRole("button", { name: "Create plan link" }).click();
		// The pipeline's name, and letters nobody guesses.
		await expect(window_.getByLabel("Name in the link")).toHaveValue(/^jane-homes-[a-z0-9]{5}$/);
		await reads(page, `plan-link-create-${theme}`);
		await window_.getByLabel("Name in the link").fill("Taken Name");
		await window_.getByRole("button", { name: "Create plan link" }).click();
		await expect(window_.getByRole("alert")).toHaveText("There is a plan with that name already. Pick another name.");
		await window_.getByLabel("Name in the link").fill("Jane Homes!");
		await window_.getByRole("button", { name: "Create plan link" }).click();
		expect(sent.map((s) => s.body)).toEqual([{ pipelineId: PIPE, plan: "taken-name" }, { pipelineId: PIPE, plan: "jane-homes" }]);
		// Nothing was answered yet: what there is to do is the analysis.
		await expect(window_.locator("[data-plan-research]")).toBeVisible();
		await window_.getByRole("button", { name: "Access and approvals" }).click();
		await window_.getByLabel("Anyone with the link can open it").click();
		await expect(window_.getByText("Only you and the people of its pipeline can open it now.")).toBeVisible();
		await window_.getByLabel("Password (optional)").fill("open sesame");
		await window_.getByRole("button", { name: "Set password" }).click();
		await expect(window_.getByLabel("New password")).toHaveValue("");
		const approvers = window_.getByLabel("Who can approve or ask for changes");
		await expect(approvers.getByRole("option")).toHaveText(["Anyone with the link", "Only people on its pipeline", "Only the pipeline's owner"]);
		await approvers.selectOption("pipeline");
		await expect(window_.getByRole("status")).toHaveText("Saved.");
		await expect(approvers).toHaveValue("pipeline");
		expect(sent.slice(2)).toEqual([{ method: "PUT", body: { on: false } }, { method: "PUT", body: { password: "open sesame" } }, { method: "PUT", body: { approvers: "pipeline" } }]);
		// Another address: what is typed is shown as it will be, and a name somebody has is refused.
		const address = window_.getByLabel("Address of this page");
		const move = window_.getByRole("button", { name: "Change address" });
		await expect(address).toHaveValue("jane-homes");
		await expect(move).toBeDisabled();
		await address.fill("Somebody's");
		await move.click();
		await expect(window_.getByRole("alert")).toHaveText("That address is taken. Pick another one.");
		await address.fill("Jane 2027");
		await expect(window_).toContainText("/plan/jane-2027");
		await reads(page, `plan-link-who-${theme}`);
		await move.click();
		await expect(window_.getByRole("status")).toHaveText("Saved.");
		await expect(address).toHaveValue("jane-2027");
		await window_.getByLabel("Who can approve or ask for changes").selectOption("link");
		await expect.poll(() => moved).toEqual(["jane-homes", "jane-homes", "jane-homes", "jane-homes", "jane-homes", "jane-2027"]);
		await window_.getByRole("button", { name: "Close" }).click();
		await expect(box).toContainText("/plan/jane-2027");
		await expect(box).toContainText("The link is off.");

		// What people answered, and what they left.
		Object.assign(state, { said: [{ key: "video:a2", title: "Tour of the kitchen", answer: { status: "rejected", by: "Jane", at: "2026-12-29T10:00:00Z" }, comments: [{ id: "c1", by: "Jane", text: "Say the street first", at: "2026-12-29T10:00:00Z" }] }], links: [{ id: "l1", url: "https://drive.example/footage", note: "Drone footage", by: "Jane", at: "2026-12-29T10:00:00Z", mine: false }] });
		await box.getByRole("button", { name: "Manage" }).click();
		await expect(window_).toContainText("Changes asked by Jane, Dec 29, 2026");
		await expect(window_).toContainText("Say the street first");
		await expect(window_.getByRole("link", { name: "Drone footage" })).toHaveAttribute("href", "https://drive.example/footage");
		await reads(page, `plan-link-answers-${theme}`);
		await window_.getByRole("button", { name: "Access and approvals" }).click();
		await window_.getByRole("button", { name: "Disconnect from this pipeline" }).click();
		await expect(window_).toHaveCount(0);
		await expect(box.getByRole("button", { name: "Create plan link" })).toBeVisible();
		expect(sent.at(-1)).toEqual({ method: "DELETE", body: { pipelineId: PIPE } });
		// One made before is put on the pipeline instead.
		await box.getByRole("button", { name: "Create plan link" }).click();
		await window_.getByLabel("Or use a plan you made").selectOption("old-plan");
		await window_.getByRole("button", { name: "Connect", exact: true }).click();
		await expect(box).toContainText("/plan/old-plan");
	});

	test(`the plans of the email updates are put in order, up to five, past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const plans = ["one", "two", "three", "four", "five", "six"].map((id, i) => ({ id, pageId: `p${i + 1}`, title: `Plan ${id}`, pipeline: i === 0 ? "Jane Homes" : "", on: true, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }));
		const mine = { plans, pipelines: [], emailed: ["p1"], newsletter: false };
		const orders: string[][] = [];
		await page.route(`${HARNESS_ORIGIN}/api/plans`, (route) => {
			if (route.request().method() === "PUT") {
				const { emailed } = route.request().postDataJSON() as { emailed: string[] };
				orders.push(emailed);
				if (orders.length === 1) return route.fulfill(json({}, 500));
				mine.emailed = emailed;
			}
			return route.fulfill(json(mine));
		});
		await page.route(`${HARNESS_ORIGIN}/api/account/newsletter`, (route) => {
			mine.newsletter = true;
			return route.fulfill(json({}));
		});
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountPage(t, "updates"), theme);
		await page.getByRole("button", { name: "Join the newsletter" }).click();
		await expect(page.getByRole("button", { name: "Join the newsletter" })).toHaveCount(0);

		const chosen = page.locator("ol [data-email-plan]");
		// One that was not saved is as it was.
		await page.getByRole("button", { name: "Add Plan two" }).click();
		await expect(page.getByRole("alert")).toHaveText("That was not saved. Try again.");
		await expect(chosen).toHaveCount(1);
		for (const id of ["two", "three", "four", "five"]) await page.getByRole("button", { name: `Add Plan ${id}` }).click();
		await expect(chosen).toHaveCount(5);
		await expect(page.getByText("5 are chosen. Take one out to add another.")).toBeVisible();
		await expect(page.getByRole("button", { name: "Add Plan six" })).toBeDisabled();
		await page.getByRole("button", { name: "Move Plan two up" }).click();
		await page.getByRole("button", { name: "Move Plan two up" }).press("Enter");
		await page.getByRole("button", { name: "Move Plan three down" }).click();
		await page.getByRole("button", { name: "Take out Plan five" }).click();
		await expect(chosen.locator("a")).toHaveText(["Plan two", "Plan one", "Plan four", "Plan three"]);
		await expect.poll(() => orders.at(-1)).toEqual(["p2", "p1", "p4", "p3"]);
		await reads(page, `email-plans-${theme}`);
	});

	test(`a plan's people have its numbers read each week, for at most what they say, past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const plan = { id: NAME, pageId: "p1", title: "Jane Homes", pipeline: "", on: true, edit: true, approve: true, weekly: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
		await page.route(`${HARNESS_ORIGIN}/api/plans`, (route) => route.fulfill(json({ plans: [plan], pipelines: [], emailed: ["p1"], newsletter: true })));
		const done = await research(page);
		const { state, limits } = await weekly(page);
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountPage(t, "updates"), theme);
		await page.getByText("Numbers every week: off").click();
		const box = page.locator("[data-plan-weekly]");
		await expect(box.getByRole("listitem")).toHaveText(["Facebook: Monday (not read yet)", "Instagram: Thursday (last read Dec 24, 2026)"]);
		await expect(box).toContainText("$0.39 a week at most");
		// What a month costs is there to start from; with less, some readings are left out.
		const limit = box.getByLabel("Most to use in 30 days, in US dollars");
		await expect(limit).toHaveValue("2");
		await limit.fill("1");
		await expect(limit).toHaveAccessibleDescription("A month can cost $2.00. With less, some readings are left out.");
		await limit.fill("5000");
		await box.getByRole("button", { name: "Turn on" }).click();
		await expect(box.getByRole("alert")).toHaveText("Enter an amount from 1 to 1000.");
		await limit.fill("5");
		plan.weekly = true;
		await box.getByRole("button", { name: "Turn on" }).click();
		await expect(box.getByRole("status")).toHaveText("Saved. It is on.");
		await expect(page.getByText("Numbers every week: on")).toBeVisible();
		await expect(box).toContainText("On, with your Apify key. In the last 30 days it used at most $0.00 of $5.00.");
		await expect(box.getByRole("button", { name: "Change the limit" })).toBeDisabled();
		await limit.fill("10");
		await box.getByRole("button", { name: "Change the limit" }).click();
		await expect(box).toContainText("$0.00 of $10.00");
		Object.assign(state, { spent: 0.39, reads: (state.reads as object[]).map((r) => ({ ...r, readAt: "2026-12-29T14:00:00Z" })) });
		await box.getByRole("button", { name: "Read now" }).click();
		await expect(box.getByRole("status")).toHaveText("The numbers are up to date. Not read: nychomes.");
		await expect(box.getByRole("listitem").first()).toHaveText("Facebook: Monday (last read Dec 29, 2026)");
		await expect(box).toContainText("$0.39 of $10.00");
		expect(done.steps).toEqual(["posts", "market"]);
		await reads(page, `weekly-${theme}`);
		await box.getByRole("button", { name: "Turn off" }).click();
		await expect(box.getByRole("status")).toHaveText("Saved. It is off.");
		expect(limits).toEqual([5000, 5, 10, null]);
	});

	test(`a plan's numbers are shown week by week, with every one of them in a table, past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		await openPlan(page, theme, { weeks: WEEKS });
		await expect(page.getByRole("heading", { name: "Numbers by week" })).toBeVisible();
		const card = (name: string) => page.locator(".ael-cp-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
		await expect(card("Instagram").locator(".ael-cp-figure")).toHaveText("9.4K views");
		await expect(card("Instagram")).toContainText("+36% from the week before");
		await expect(card("Instagram")).toContainText("4 posts · 235 likes · 12 comments");
		await expect(card("Instagram").getByRole("link", { name: "Three things buyers miss" })).toHaveAttribute("href", "https://www.instagram.com/p/1/");
		await expect(card("Instagram")).toContainText("2.4× this account's usual");
		// A network that does not say how often a post was seen is told by what people did.
		await expect(card("Facebook").locator(".ael-cp-figure")).toHaveText("96 likes, comments and shares");
		// The week between was not read: nothing to compare with.
		await expect(card("TikTok")).not.toContainText("from the week before");
		await expect(card("YouTube")).toContainText("Nothing was posted.");
		// A column says its week's number under the pointer.
		const columns = card("Instagram").locator(".ael-cp-weeks li");
		await expect(columns).toHaveCount(5);
		await expect(columns.nth(3).locator("p")).toBeHidden();
		await columns.nth(3).hover();
		await expect(columns.nth(3).locator("p")).toBeVisible();
		await expect(columns.nth(3).locator("p")).toHaveText("6.9K views 7 days to Dec 24");
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/numbers-pointer-${theme}.png` });
		await page.getByText("Every week as a table").click();
		await expect(page.getByRole("row", { name: /Dec 24, 2026.*Instagram/ }).getByRole("cell")).toHaveText(["Instagram", "3", "6,900", "173", "9", "–"]);
		await reads(page, `numbers-${theme}`);
		if (process.env.SHOTS) {
			await page.setViewportSize({ width: 1100, height: 900 });
			await page.screenshot({ path: `${process.env.SHOTS}/numbers-wide-${theme}.png`, fullPage: true });
		}
	});

	test(`the site's owner sees the email about plans and copies it, past axe (${theme})`, async ({ page, context }) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: HARNESS_ORIGIN });
		await gotoHarness(page);
		await page.route("https://site.example/**", (route) => route.fulfill({ contentType: route.request().url().endsWith("none.png") ? "image/png" : "image/webp", path: route.request().url().endsWith("none.png") ? NO_PICTURE : PICTURE }));
		const setup = { on: false, key: true, token: false, publication: false, webhook: "https://site.example/api/beehiiv/webhook", email: EMAIL, plans: 2, fields: EMAIL_VALUES };
		const days: string[] = [];
		const saved: unknown[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/site/plan-emails*`, (route) => {
			days.push(new URL(route.request().url()).searchParams.get("day") ?? "");
			return route.fulfill(json({ ...setup, fields: days.at(-1) === "5" ? { ...EMAIL_VALUES, plan_news: "" } : EMAIL_VALUES }));
		});
		await page.route(`${HARNESS_ORIGIN}/api/site/settings`, (route) => {
			saved.push(route.request().postDataJSON());
			return route.fulfill(saved.length === 1 ? json({ error: "Only the site's owner can change this." }, 403) : json({}));
		});
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await page.evaluate((t) => window.__onboarding.mountPage(t, "plan-emails"), theme);
		await expect(page.getByText("BEEHIIV_WEBHOOK_TOKEN is missing from this site's secrets (Keys), so BeeHiiv gets no values yet.")).toBeVisible();
		await expect(page.getByText("This site does not name its BeeHiiv publication yet (Site → Newsletter), so nobody is subscribed and BeeHiiv gets no values.")).toBeVisible();

		const reading = page.getByRole("checkbox", { name: /Read the numbers of plans for these emails/ });
		await reading.click();
		await expect(page.getByRole("alert")).toHaveText("Only the site's owner can change this.");
		await expect(reading).not.toBeChecked();
		await reading.click();
		await expect(reading).toBeChecked();
		expect(saved).toEqual([{ planUpdates: true }, { planUpdates: true }]);

		await expect(page.getByText("Subject: Jane Homes: what is new today")).toBeVisible();
		const email = page.frameLocator('iframe[title="Preview of the email"]');
		await expect(email.getByRole("heading", { level: 2 })).toHaveText(["Jane Homes", "Second <plan>"]);
		await page.getByLabel("Weekday").selectOption("Friday");
		await expect(page.getByText("There is nothing new for that day, so this email would not go out.")).toBeVisible();
		expect(days.at(-1)).toBe("5");

		const copied = async (name: string) => {
			const button = page.getByRole("button", { name, exact: true });
			await button.click();
			await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
			await expect(button).toBeVisible();
			return page.evaluate(() => navigator.clipboard.readText());
		};
		expect(await copied("Copy the subject")).toBe(EMAIL.subject);
		expect(await copied("Copy the HTML of plan 3")).toBe(EMAIL.parts[2].html);
		// The address is without the token, which nobody reads off a screen.
		expect(await copied("Copy the address")).toMatch(/^https:\/\/site\.example\/api\/beehiiv\/webhook\?token=<BEEHIIV_WEBHOOK_TOKEN>&refresh=plans&zone=[\w/]+$/);
		await expect(page.getByText("plan_count is 3 or 4 or 5")).toBeVisible();
		await page.evaluate(() => window.scrollTo(0, 0));
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/admin-emails-${theme}.png`, fullPage: true });
		const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
		expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
		await page.setViewportSize({ width: 375, height: 800 });
		await reads(page, `admin-emails-phone-${theme}`);
	});

	test(`a post that is gone or whose player is blocked is a link, one that plays stays a player (${theme})`, async ({ page }) => {
		await gotoHarness(page);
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
		await openPlan(page, theme, { research: { ...RESEARCH, report: { ...REPORT, ownPosts: [], marketPosts } } });
		await expect(page.getByRole("link", { name: "Gone clip" })).toBeVisible();
		await expect(page.getByRole("link", { name: "Gone video" })).toHaveAttribute("href", "https://www.youtube.com/watch?v=goneVideo01");
		await page.locator('iframe[title="Blocked video"]').scrollIntoViewIfNeeded();
		await expect(page.getByRole("link", { name: "Blocked video" })).toBeVisible({ timeout: 15_000 });
		await expect(page.locator('iframe[title="Good video"]')).toBeVisible();
	});

	test(`a plan shows the posts, the ideas with how the app helps, what is sold, and what each way of earning brings, past axe (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const pack = (name: string, amount: string, summary: string) => ({ id: `product-${amount}`, linkName: amount, listed: true, name, amount, summary, currency: "USD", monthly: true, setupFee: null, path: `/buy/${amount}` });
		const packages = [
			pack("Posting", "500", "We post for you on your main accounts."),
			pack("Posting and fan pages", "1000", "Posting on your main accounts, and clips of your own content on up to 5 fan pages on each of up to 5 platforms."),
			pack("Posting, fan pages and ads", "2000", "Everything in Posting, fan pages that we run, and management of up to $3,000 a month in ads. The ad budget is paid separately."),
		];
		const watch = [{ platform: "instagram", name: "NYC Homes", profileUrl: "https://www.instagram.com/nychomes", style: "Price first", lastPostOn: "2026-12-20", why: "Openings.", usualViews: 21_400 }];
		const ways = [{ way: "own", why: "A long talk of yours is online." }, { way: "campaigns", why: "One campaign is about homes." }, { way: "create", why: "" }];
		const recordings = [{ title: "Buying a first home", url: "https://podcast.example/1", minutes: 48, publishedOn: "2026-11-02", show: "The Homes Show", about: "What closing costs." }];
		const campaigns = [{ id: "c1", url: "https://campaigns.example/tiny-homes", title: "Tiny homes", brand: "Homes Inc", about: "", imageUrl: "", takes: ["clips", "new"], platforms: ["instagram", "tiktok"], payModel: "views", payMin: 1.5, payMax: null, budgetLeft: 4200, currency: "USD", apply: true, endsOn: "2027-02-28", readAt: "2026-12-31T12:00:00Z", why: "Your followers look at homes." }];
		const found = { research: { ...RESEARCH, campaigns, report: { ...REPORT, watch, ways, recordings } }, packages, goals: ["sell-products", "monetize-social"] };
		// The starter: no page saved, so the site's own products and nobody's sales copy.
		await openPlan(page, theme, found);
		await expect(page.getByRole("heading", { level: 1 })).toHaveText("Jane Homes");
		await expect(page.getByText("9.6× this account's usual")).toBeVisible();
		await expect(page.getByText("Action Editor writes the captions from what you say")).toHaveCount(2);
		await expect(page.getByRole("link", { name: "Sign up: Posting", exact: true })).toHaveAttribute("href", `/buy/500?plan=${NAME}`);
		await expect(page.getByText("$1,000")).toBeVisible();
		await expect(page.getByRole("link", { name: "NYC Homes" })).toBeVisible();
		await expect(page.getByText("No profile was given for: Facebook, TikTok, YouTube, LinkedIn.")).toBeVisible();
		// What five posts or more say of a kind, what is theirs to do, and how the best post is built.
		const block = (name: string) => page.locator(".ael-sec").filter({ has: page.getByRole("heading", { name, exact: true }) });
		await expect(block("Which kinds of post work").getByRole("listitem")).toHaveText([/^Tour with its price.*more of these.*2\.1× your usual, 9 posts.*1\.6× their usual, 24 posts$/, /^Quote card.*fewer of these.*0\.4× your usual, 12 posts$/, /^A buyer's story.*Try one of these.*1\.9× their usual, 11 posts$/]);
		await expect(block("What only you can do").getByRole("listitem")).toHaveText(PLAN.todo);
		await expect(block("What only you can do").getByRole("list")).toHaveCSS("list-style-type", "decimal");
		await expect(page.getByText("usually 21K views a post")).toBeVisible();
		// The ways to post more, the best fit first, each with what there is to begin with.
		const uses = block("How to post more with Action Editor");
		await expect(uses.getByRole("heading", { level: 3 })).toHaveText(["Clip your own recordings", "Clip other people's content and get paid", "Make new videos without filming"]);
		await expect(uses.getByText("Best fit for you", { exact: true })).toHaveCount(1);
		await expect(uses.locator('[data-way="own"]')).toContainText("Best fit for you");
		await expect(uses.getByRole("link", { name: "Buying a first home" })).toHaveAttribute("href", "https://podcast.example/1");
		await expect(uses).toContainText("48 minutes · Nov 2, 2026 · you were a guest on The Homes Show, so ask them first");
		await expect(uses.getByRole("link", { name: "Tiny homes" })).toHaveAttribute("href", "https://campaigns.example/tiny-homes");
		await expect(uses).toContainText("$1.50 for 1,000 views");
		await expect(uses).toContainText("takes clips and new videos · $4,200 of the budget left · ends Feb 28, 2027 · you apply first");
		await expect(uses).toContainText("Say in each of these posts that it is paid.");
		// Who made it, and what to do about a mistake.
		await expect(page.getByText("This plan was compiled by AI and may or may not have been reviewed by a human yet.")).toBeVisible();
		await expect(page.getByText("If you notice something, comment on the plan.")).toBeVisible();
		await page.getByText("How it is built").click();
		await expect(page.getByText(BUILT.opening)).toBeVisible();
		await reads(page, `plan-starter-${theme}`);
		// The site's blocks are light in either theme, so the plan's own parts and its form fields are too.
		const looks = (sel: string) => page.locator(sel).first().evaluate((el) => [getComputedStyle(el).colorScheme, getComputedStyle(el).getPropertyValue("--gray-12").trim()]);
		const [scheme, ink] = await looks(".ael-for-client input[type=checkbox]");
		expect(scheme).toBe("light");
		expect((await looks("[data-plan-light]"))[1]).toBe(ink);
		expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--gray-12").trim() === getComputedStyle(document.querySelector("[data-plan-light]") as Element).getPropertyValue("--gray-12").trim())).toBe(theme === "light");
		// A page that Claude could not read is named as one it did not check, and not shown as reviewed.
		await expect(page.getByText("tiktok.com/@janehomes")).toHaveText("Not checked, because they could not be opened: tiktok.com/@janehomes.");
		// The calculator opens with what the plan's goals earn by.
		for (const [way, on] of [["Products", true], ["Services", false], ["Paid per lead", false], ["Paid for views", true], ["Newsletter ads", true]] as const) await expect(page.getByLabel(way, { exact: true })).toBeChecked({ checked: on });

		// The owner's own page: their words with the client's name, their packages at the product's price, and the calculator.
		await page.evaluate(() => {
			document.body.replaceChildren();
		});
		const blocks = [
			{ id: "a", type: "hero", props: { headline: "What {name} should post" } },
			{ id: "b", type: "estimator", props: { title: "What it could bring in", nowPosts: 3, nowAccounts: 1, choices: [{ name: "Posting", posts: 3, accounts: 4, pages: 0, ads: 0 }, { name: "Fan pages", posts: 3, accounts: 4, pages: 20, ads: 2000 }], views: 1000, newViews: 100, cpm: 20, click: 1, lead: 10, sale: 10, value: 0, currency: "USD" } },
			{ id: "c", type: "packages", props: { title: "Plans", items: [{ name: "Posting plan", badge: "Start here", price: "$1", period: "a month", line: "We post.", points: ["Captions", "Scheduling"], note: "", button: "Start", link: "/buy/500" }] } },
		];
		await page.evaluate(([t, d]) => window.__onboarding.mountPlan(t, d as never), [theme, planData({ ...found, goals: [], blocks })] as const);
		await expect(page.getByRole("heading", { level: 1 })).toHaveText("What Jane Homes should post");
		await expect(page.getByText("$500")).toBeVisible();
		await expect(page.getByText("$1", { exact: true })).toHaveCount(0);
		await expect(page.getByRole("link", { name: "Start: Posting plan" })).toHaveAttribute("href", `/buy/500?plan=${NAME}`);
		await page.getByText("Change the assumptions").click();
		await page.getByLabel("Views of a post on an account you have").fill("1000");
		const row = (name: RegExp) => page.getByRole("row", { name }).getByRole("cell");
		const views = row(/^Views/);
		// The plan's posts come on top of theirs.
		await expect(views).toHaveText(["13,000", "29,900"]);
		await expect(page.getByLabel("Ads a month")).toHaveValue("0");
		await page.getByLabel("Fan pages", { exact: true }).first().check();
		// 13 posts a month more: the account they have at 1,000, 3 new ones and 20 pages at 100, and $2,000 of ads at $20 for 1,000.
		await expect(views).toHaveText(["13,000", "155,900"]);
		await page.getByRole("slider", { name: "Ads a month" }).fill("0");
		await expect(views).toHaveText(["13,000", "55,900"]);
		// Each way of earning asks for its own numbers, and they are added up.
		await expect(page.getByRole("row", { name: /^From/ })).toHaveCount(0);
		await page.getByLabel("Services", { exact: true }).uncheck();
		await page.getByLabel("Paid per lead", { exact: true }).check();
		await page.getByLabel("Pay for one lead or sign-up (USD)").fill("5");
		await expect(row(/^From leads/)).toHaveText(["$65", "$280"]);
		await page.getByLabel("Paid for views", { exact: true }).check();
		await page.getByLabel("Pay for 1,000 views of your posts (USD)").fill("2");
		await expect(row(/^From views/)).toHaveText(["$26", "$112"]);
		await page.getByLabel("Newsletter ads", { exact: true }).check();
		await page.getByLabel("Visitors who join your newsletter (%)").fill("10");
		await page.getByLabel("Emails you send a month").fill("4");
		await page.getByLabel("Ad pay for each email, per subscriber (USD)").fill("0.05");
		await expect(row(/^New subscribers/)).toHaveText(["13", "56"]);
		await expect(row(/^From new subscribers/)).toHaveText(["$2.60", "$11"]);
		await page.getByLabel("Products", { exact: true }).check();
		await page.getByLabel("Visitors who buy (%)").fill("1");
		await page.getByLabel("Average order (USD)").fill("40");
		await expect(row(/^From products/)).toHaveText(["$52", "$224"]);
		await expect(row(/^In all/)).toHaveText(["$146", "$626"]);
		if (process.env.SHOTS) {
			await page.setViewportSize({ width: 1100, height: 900 });
			await page.screenshot({ path: `${process.env.SHOTS}/shared-wide-${theme}.png`, fullPage: true });
			await page.setViewportSize({ width: 375, height: 800 });
		}
		await reads(page, `shared-${theme}`);
	});
}

const SETUP = "00000000-0000-4000-8000-0000000000f1";
const OFFER = { id: SETUP, name: "Set-up", amount: "97.00", currency: "USD", monthly: false };
const AFTER = { text: "It comes with one call. Pick a time that suits you.", link: "https://calls.example/book", label: "Book your call" };
/** Expects these headings of a plan in this order, whatever stands between them. */
async function inOrder(page: Page, names: string[]): Promise<void> {
	await expect.poll(async () => (await page.getByRole("heading", { level: 2 }).allInnerTexts()).filter((h) => names.includes(h))).toEqual(names);
}

for (const theme of ["light", "dark"] as const) {
	test(`a plan is a story for somebody new and starts with what waits for a client, and its people say which it is (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const sent: unknown[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/page`, (route) => {
			sent.push(route.request().postDataJSON());
			return route.fulfill(json({ blocks: null }));
		});
		const terms = { stage: null, paid: null, hide: [] };
		const packages = [{ ...OFFER, id: "product-500", linkName: "500", listed: true, name: "Posting", amount: "500", summary: "We post for you.", monthly: true, setupFee: null, path: "/buy/500" }];
		const research = { ...RESEARCH, report: { ...REPORT, ways: [{ way: "create", why: "" }] } };
		const seen = { edit: true, mine: true, owner: true, signedIn: true, research, packages, stage: "new", deal: { terms, usual: "new", facts: [], products: null } };
		const next = { ...seen, stage: "client", deal: { terms, usual: "client", facts: [{ what: "bought", name: "Set-up", at: "2026-12-30T10:00:00Z" }], products: [OFFER, { ...OFFER, id: "product-500", name: "Posting", amount: "500.00", monthly: true }] } };
		await page.route(`${HARNESS_ORIGIN}/plan-page`, (route) => route.fulfill(json(planData(next).found)));
		await openPlan(page, theme, seen);
		await inOrder(page, ["Your pages today", "How to post more with Action Editor", "What to post next", "Want it done for you?", "Top posts in your market", "What only you can do"]);

		await page.getByRole("button", { name: "Who it is for" }).click();
		const deal = page.locator("[data-plan-deal]");
		const who = deal.getByLabel("This page is for");
		await expect(who).toHaveValue("");
		// What was paid for elsewhere is the site owner's to say.
		await expect(deal.getByLabel("Paid outside this site")).toHaveCount(0);
		await expect(deal.getByRole("listitem")).toHaveCount(0);
		await reads(page, `plan-deal-${theme}`);
		await who.selectOption({ index: 2 });
		await expect(deal.getByRole("status")).toHaveText("Saved.");
		await expect(deal.getByRole("listitem")).toHaveText("Set-up: bought here on Dec 30, 2026");
		await inOrder(page, ["What only you can do", "What to post next", "How to post more with Action Editor", "Your pages today", "Top posts in your market", "Want us to do more?"]);
		await deal.getByLabel("Paid outside this site").selectOption({ label: "Posting, $500.00 a month" });
		await expect.poll(() => sent).toEqual([{ stage: "client" }, { paid: "product-500" }]);
		await reads(page, `plan-deal-owner-${theme}`);
	});

	test(`a plan's people keep the calculator's numbers for it, and others only try their own (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const sent: unknown[] = [];
		let works = true;
		await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/page`, (route) => {
			if (!works) return route.fulfill(json({ error: "no" }, 500));
			sent.push(route.request().postDataJSON());
			return route.fulfill(json({}));
		});
		const blocks = [{ id: "b", type: "estimator", props: { title: "What it could bring in", nowPosts: 2, nowAccounts: 1, choices: [{ name: "Posting", posts: 14, accounts: 5, pages: 0, ads: 0 }], views: 250, newViews: 250, cpm: 20, click: 1, lead: 5, sale: 10, value: 0, currency: "USD" } }];
		const deal = { terms: { stage: null, paid: null, hide: [] }, usual: "new", facts: [], products: null };
		const seen = { edit: true, mine: true, owner: true, signedIn: true, goals: ["get-leads"], blocks };
		await openPlan(page, theme, { ...seen, deal });
		const [optIn, buys, value] = [page.getByLabel("Opt-in rate"), page.getByLabel("Conversion rate"), page.getByLabel("Value of each sale")];
		await expect(optIn).toHaveValue("5");
		await optIn.fill("4");
		await buys.fill("25");
		await value.fill("30000");
		// On a phone an amount stays on one line, millions too.
		const lines = (amount: string) => page.getByText(amount, { exact: true }).evaluate((el) => { const words = document.createRange(); words.selectNodeContents(el); return words.getClientRects().length; });
		// Fonts differ from phone to phone: these are about the widest.
		const wide = await page.addStyleTag({ content: ".ael-c .ael-es td strong{font-family:Verdana,'DejaVu Sans',sans-serif!important}" });
		await value.fill("1500000");
		await expect(page.getByText("$11,700,000", { exact: true })).toBeVisible();
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/plan-amount-${theme}.png`, fullPage: true });
		expect(await lines("$11,700,000")).toBe(1);
		await wide.evaluate((el) => (el as Element).remove());
		await value.fill("30000");
		const save = page.getByRole("button", { name: "Save for this plan" });
		await expect(page.getByRole("button", { name: "Back to the usual numbers" })).toHaveCount(0);
		works = false;
		await save.click();
		await expect(page.getByText("That didn't work. Try again.")).toBeVisible();
		works = true;
		await save.click();
		await expect(page.getByText("Saved for this plan.")).toBeVisible();
		// Only what was changed is kept.
		expect(sent).toEqual([{ sums: { rates: { lead: 4, sale: 25, value: 30000 } } }]);
		await reads(page, `plan-sums-${theme}`);
		await page.getByRole("button", { name: "Back to the usual numbers" }).click();
		await expect(value).toHaveValue("0");
		await expect(optIn).toHaveValue("5");
		expect(sent.at(-1)).toEqual({ sums: null });

		// Somebody else opens it with what was kept, and has nothing to save with.
		await page.evaluate(() => document.body.replaceChildren());
		await page.evaluate(([t, d]) => window.__onboarding.mountPlan(t, d as never), [theme, planData({ blocks, goals: ["get-leads"], sums: { rates: { lead: 4, sale: 25, value: 30000 } } })] as const);
		await expect(value).toHaveValue("30000");
		await expect(buys).toHaveValue("25");
		await expect(save).toHaveCount(0);
	});

	test(`a product bought from a plan says what comes next and leads back to the plan (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 800 });
		await gotoHarness(page);
		const told: unknown[] = [];
		await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}/buy`, (route) => {
			told.push(route.request().postDataJSON());
			return route.fulfill({ status: 204 });
		});
		const product = { ...OFFER, productId: `access_${SETUP}`, summary: "A call and our training.", billing: "one_time", setupFee: null, unlocks: ["training"] };
		const data = { product, canBuy: true, includes: [{ kind: "training" }], held: false, next: true, after: null, signedIn: false, email: null, claimPath: null };
		const open = (over: object) => page.evaluate(([t, d]) => window.__onboarding.mountBuy(t, `/buy/${d.product.productId.slice(7)}?plan=jane-homes`, d as never), [theme, { ...data, ...over }] as const);
		await page.addStyleTag({ content: css });
		await addSpecBundle(page, bundle);
		await open({});
		// The plan is kept through signing in.
		await expect(page.getByRole("link", { name: "Continue to payment" })).toHaveAttribute("href", new RegExp(encodeURIComponent(`/buy/${SETUP}?pay=1&plan=${NAME}`)));
		await expect(page.getByText("Right after you pay, we email you what to do next.")).toBeVisible();

		await open({ signedIn: true, email: "jane@homes.example" });
		await page.evaluate(() => window.addEventListener("ec:open-checkout", (e) => document.body.setAttribute("data-opened", (e as CustomEvent).detail.productId)));
		await page.getByRole("button", { name: "Pay $97.00" }).click();
		await expect(page.locator("body")).toHaveAttribute("data-opened", `access_${SETUP}`);
		await expect.poll(() => told).toEqual([{ product: SETUP, move: false }]);
		await reads(page, `buy-${theme}`);

		await page.route(`${HARNESS_ORIGIN}/buy-page`, (route) => route.fulfill(json({ ...data, signedIn: true, held: true, after: AFTER })));
		await page.evaluate(() => window.dispatchEvent(new CustomEvent("ec:entitlements-changed")));
		await expect(page.getByRole("status")).toContainText(AFTER.text);
		await expect(page.getByRole("link", { name: AFTER.label })).toHaveAttribute("href", AFTER.link);
		await expect(page.getByRole("link", { name: "Back to your plan" })).toHaveAttribute("href", `/plan/${NAME}`);
		await expect(page.getByRole("button", { name: /^Pay/ })).toHaveCount(0);
		await reads(page, `bought-${theme}`);
	});
}

test("somebody on their way to buy something is shown no newsletter box, and nothing is said for them", async ({ page }) => {
	await gotoHarness(page);
	const asked: string[] = [];
	const sent: Array<Record<string, unknown>> = [];
	await page.route(`${HARNESS_ORIGIN}/api/auth/**`, (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.endsWith("/newsletter-choice")) asked.push(path);
		else sent.push(route.request().postDataJSON());
		return route.fulfill(json({ ask: true, ok: true }));
	});
	await addSpecBundle(page, bundle);
	const signIn = async (next: string) => {
		await page.evaluate((path) => window.__onboarding.mountBuy("light", path, null), next);
		await page.getByLabel("Email", { exact: false }).first().fill("jane@homes.example");
	};
	const box = page.getByRole("checkbox");
	await signIn("/app");
	await expect(box).toBeVisible();
	await expect(box).not.toBeChecked();
	expect(asked).toHaveLength(1);
	await signIn(`/buy/${SETUP}?pay=1&plan=${NAME}`);
	await page.keyboard.press("Enter");
	await expect.poll(() => sent.length).toBe(1);
	expect(sent[0]).toMatchObject({ email: "jane@homes.example", updates: false });
	await expect(box).toHaveCount(0);
	expect(asked).toHaveLength(1);
});

test("an address without a plan can be started without an account, and says what signing up is good for", async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 800 });
	await gotoHarness(page);
	let started = 0;
	await page.route(`${HARNESS_ORIGIN}/api/plan/${NAME}`, (route) => {
		expect(route.request().method()).toBe("PUT");
		started++;
		return route.fulfill(started === 1 ? json({ error: "Too many new plans. Wait a few minutes." }, 429) : json({ id: NAME, created: true, claim: "a-claim" }, 201));
	});
	await openPlan(page, "light", {}, { found: null, offer: { signedIn: false, free: true } });
	await expect(page.locator("[data-plan-offer]")).toContainText("Sign up free and join our newsletter, and we analyze one business for you");
	await expect(page.getByRole("link", { name: "Sign up free" })).toHaveAttribute("href", /next=%2Fplan%2Fjane-homes.*updates=1/);
	await reads(page, "plan-start");
	await page.getByRole("button", { name: "Start this plan" }).click();
	await expect(page.getByRole("alert")).toHaveText("Too many new plans. Wait a few minutes.");
	// What lets its maker have it once they sign up stays in their browser.
	await Promise.all([page.waitForEvent("load"), page.getByRole("button", { name: "Start this plan" }).click()]);
	expect(await page.evaluate((name) => localStorage.getItem(`ae-plan-claim:${name}`), NAME)).toBe("a-claim");
});

test("weekly numbers say whose key pays, ask for a key, and are read by hand where no updates are sent; a plan of somebody else's has none", async ({ page }) => {
	await gotoHarness(page);
	const plan = (id: string, edit: boolean) => ({ id, pageId: id, title: id, pipeline: "", on: true, edit, approve: true, weekly: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" });
	await page.route(`${HARNESS_ORIGIN}/api/plans`, (route) => route.fulfill(json({ plans: [plan("mine", true), plan("shared", false)], pipelines: [], emailed: ["mine", "shared"], newsletter: true })));
	const { state, limits } = await weekly(page, { hasApify: false });
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(() => window.__onboarding.mountPage("light", "updates"));
	const summary = page.getByText("Numbers every week: off");
	await expect(summary).toHaveCount(1);
	const box = page.locator("[data-plan-weekly]");
	const buttons = box.getByRole("button");
	/** Read anew each time it is opened. */
	const opened = async (over: Record<string, unknown>) => {
		if (await box.count()) await summary.click();
		await expect(box).toHaveCount(0);
		Object.assign(state, over);
		await summary.click();
		await expect(box.getByRole("listitem")).toHaveCount(2);
	};
	await opened({});
	await expect(box).toContainText("Reading posts needs your own Apify key.");
	await expect(box.getByRole("link", { name: "Settings → Keys" })).toHaveAttribute("href", "/app/media?settings=api-keys");
	await expect(buttons).toHaveCount(0);
	// On someone else's key: anyone of the plan can stop it, and nobody but its payer sets how much.
	await opened({ usd: 10, by: "other", spent: 1.5 });
	await expect(box).toContainText("On, with the Apify key of someone else on this plan. In the last 30 days it used at most $1.50 of $10.00.");
	await expect(box).not.toContainText("needs your own Apify key");
	await expect(box.getByRole("spinbutton")).toHaveCount(0);
	await expect(buttons).toHaveText(["Turn off"]);
	await opened({ offered: false, usd: null, by: null, spent: 0, hasApify: true });
	await expect(box).toContainText("as of when the posts were read.");
	await expect(box.getByRole("listitem")).toHaveText(["Facebook (not read yet)", "Instagram (last read Dec 24, 2026)"]);
	await expect(buttons).toHaveText(["Read now"]);
	expect(limits).toEqual([]);
});

const KALE = "Two vegetables, both called kale";
async function ideaVideo(page: Page, theme: "light" | "dark", site: { key: string | null; drafts: Record<string, unknown> }): Promise<{ saved: unknown[]; asked: unknown[] }> {
	const seen = { saved: [] as unknown[], asked: [] as unknown[] };
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
	await page.route(`${HARNESS_ORIGIN}/api/plan/garden/scripts`, (route) => {
		const method = route.request().method();
		if (method === "PATCH") {
			seen.saved.push(route.request().postDataJSON());
			return route.fulfill(json({ draft: route.request().postDataJSON().draft }));
		}
		if (method === "POST") {
			seen.asked.push(route.request().postDataJSON());
			site.drafts = { [KALE]: KALE_DRAFT };
		}
		return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ drafts: site.drafts, key: site.key, pipelineId: "00000000-0000-4000-8000-00000000000a" }) });
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate((t) => window.__onboarding.mountPage(t, "idea-video"), theme);
	return seen;
}
const KALE_DRAFT = {
	length: 15,
	ratio: "9:16",
	voice: "",
	captions: "default",
	shots: [
		{ line: "Two vegetables, both called kale.", prompt: "A photo of two bunches of kale.", motion: "Hands lift both.", move: "ai" },
		{ line: "Curly kale has ruffled leaves.", prompt: "A photo of curly kale.", motion: "", move: "camera" },
	],
	post: { title: "Which kale?", caption: "Same name, two plants.", hashtags: ["kale", "garden"] },
};

for (const theme of ["light", "dark"] as const) {
	test(`an idea's video is changed before it is made, says what it costs, and reads past axe and on a phone in ${theme}`, async ({ page }) => {
		const seen = await ideaVideo(page, theme, { key: "own", drafts: { [KALE]: KALE_DRAFT } });
		const box = page.getByRole("dialog", { name: "Make this video" });
		await expect(box.getByText("Still to make: 2 pictures and 1 AI clip.")).toBeVisible();
		const line = box.getByLabel("What the voice says").nth(1);
		await line.fill("Curly kale is the ruffled one.");
		await expect.poll(() => (seen.saved.at(-1) as { draft?: typeof KALE_DRAFT })?.draft?.shots[1].line).toBe("Curly kale is the ruffled one.");
		await expect(box.getByText("was not saved")).toHaveCount(0);
		expect(seen.asked).toEqual([]);
		// The post will say what its pictures are, unless its own text does.
		const note = box.locator("[data-ai-note]");
		await expect(note).toContainText("The pictures in this video are AI-made illustrations.");
		const caption = box.getByLabel("Caption", { exact: true });
		await caption.fill("Two plants. Pictures are AI-made illustrations.");
		await expect(note).toHaveCount(0);
		await caption.fill("Same name, two plants.");
		await expect(note).toBeVisible();

		for (const [name, size] of [["wide", { width: 1100, height: 900 }], ["phone", { width: 375, height: 800 }]] as const) {
			await page.setViewportSize(size);
			const { violations } = await new AxeBuilder({ page }).include("[data-idea-video]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
			expect(violations.map((v) => [v.id, v.nodes.map((n) => n.html)])).toEqual([]);
			expect(await box.evaluate((el) => [...el.querySelectorAll("*")].filter((c) => c.getBoundingClientRect().right > innerWidth + 1).length)).toBe(0);
			if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `idea-video-${name}-${theme}.png`) });
		}
	});
}

const SITE = "00000000-0000-4000-8000-0000000000b1";
for (const theme of ["light", "dark"] as const) {
	test(`a shot can show a picture of the person's own website or their clip, cropped where they say, past axe and on a phone in ${theme}`, async ({ page }) => {
		const png = await page.evaluate(() => {
			const c = document.createElement("canvas");
			[c.width, c.height] = [600, 300];
			(c.getContext("2d") as CanvasRenderingContext2D).fillRect(0, 0, 600, 300);
			return c.toDataURL("image/png").split(",")[1];
		});
		const clip = { kind: "clip", url: "https://files.example/garden.mp4", name: "garden.mp4", width: 1920, height: 1080, seconds: 6, from: 0, focus: 0.5 };
		const seen = await ideaVideo(page, theme, { key: "own", drafts: { [KALE]: { ...KALE_DRAFT, shots: [KALE_DRAFT.shots[0], { ...KALE_DRAFT.shots[1], own: clip }] } } });
		await page.route("https://files.example/**", (route) => (route.request().url().endsWith(".png") ? route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from(png, "base64") }) : route.abort()));
		let read = false;
		await page.route(`${HARNESS_ORIGIN}/api/pipeline-websites**`, (route) => route.fulfill(json({ websites: [{ id: SITE, url: "https://garden.example/", lastError: null }] })));
		await page.route(`${HARNESS_ORIGIN}/api/pipeline-websites/${SITE}/refresh`, (route) => {
			read = true;
			return route.fulfill(json({ ok: true }));
		});
		await page.route(`${HARNESS_ORIGIN}/api/pipeline-websites/${SITE}/pages`, (route) =>
			route.fulfill(json({ pages: [{ id: "p1", url: "https://garden.example/", title: "Our garden", status: read ? "ingested" : "pending", error: null, assets: read ? [{ kind: "image", originalUrl: "https://garden.example/kale.png", hostedUrl: "https://files.example/kale.png" }] : [] }] })),
		);
		// The routes above were not there when the window first asked.
		await page.evaluate((t) => window.__onboarding.mountPage(t, "idea-video"), theme);
		const box = page.getByRole("dialog", { name: "Make this video" }).last();
		await expect(box.getByText("Still to make: 1 picture and 1 AI clip.")).toBeVisible();
		await expect(box.locator("[data-ai-note]")).toContainText("Some pictures in this video are AI-made illustrations.");

		const second = box.locator('[data-shot="2"]');
		await expect(second.getByLabel("What the picture shows")).toHaveCount(0);
		await expect(second.getByText("The clip plays without its own sound, under the voice.")).toBeVisible();
		await second.getByLabel(/^Starts at/).fill("5");
		await expect(second.getByText(/^This clip may be too short: .* has 1\.0 left/)).toBeVisible();

		const first = box.locator('[data-shot="1"]');
		await first.getByLabel("What this shot shows").selectOption("photo");
		await expect(first.getByText("Until you choose one, this shot uses an AI picture.")).toBeVisible();
		await first.getByRole("button", { name: "Choose a picture from my website for shot 1" }).click();
		await expect(first.getByText("This website has not been read yet.")).toBeVisible();
		expect(read, "no website is read by itself").toBe(false);
		await first.getByRole("button", { name: "Read my website" }).click();
		await first.getByRole("button", { name: "Use picture 1 from Our garden" }).click();
		await expect(first.getByRole("img", { name: "Our garden" })).toBeVisible();
		await expect(box.getByText("Still to make: no pictures and 1 AI clip.")).toBeVisible();
		await expect(box.locator("[data-ai-note]")).toHaveCount(0);
		await first.getByLabel("Part that shows, from left to right").fill("1");
		await expect(first.getByRole("img", { name: "Our garden" })).toHaveCSS("object-position", "100% 50%");
		const kept = () => (seen.saved.at(-1) as { draft?: { shots: Array<{ own?: Record<string, unknown> }> } } | undefined)?.draft?.shots.map((s) => s.own);
		await expect.poll(kept).toEqual([{ kind: "photo", url: "https://files.example/kale.png", name: "Our garden", width: 600, height: 300, focus: 1 }, { ...clip, from: 5 }]);

		for (const [name, size] of [["wide", { width: 1100, height: 900 }], ["phone", { width: 375, height: 800 }]] as const) {
			await page.setViewportSize(size);
			const { violations } = await new AxeBuilder({ page }).include("[data-idea-video]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
			expect(violations.map((v) => [v.id, v.nodes.map((n) => n.html)])).toEqual([]);
			expect(await box.evaluate((el) => [...el.querySelectorAll("*")].filter((c) => c.getBoundingClientRect().right > innerWidth + 1).length)).toBe(0);
			if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `own-shot-${name}-${theme}.png`) });
		}
		await first.getByLabel("What this shot shows").selectOption("ai");
		await expect(first.getByLabel("What the picture shows")).toBeVisible();
	});
}

test("an idea without a script is written one when asked, and without a Claude key it says where to add it", async ({ page }) => {
	const seen = await ideaVideo(page, "light", { key: "own", drafts: {} });
	const box = page.getByRole("dialog", { name: "Make this video" });
	const write = box.getByRole("button", { name: "Write the script" });
	await expect(write).toBeEnabled();
	expect(seen.asked, "nothing is written by itself").toEqual([]);
	await write.click();
	await expect(box.getByLabel("What the voice says")).toHaveCount(2);
	expect(seen.asked).toHaveLength(1);

	await ideaVideo(page, "light", { key: null, drafts: {} });
	await expect(box.getByRole("button", { name: "Write the script" })).toBeDisabled();
	await expect(box.getByRole("button", { name: "Open Settings → Keys" })).toBeVisible();
});

test("the owner saves a key that is not shown again, and switches a use on", async ({ page }) => {
	await gotoHarness(page);
	const apify = { keyHint: null as string | null, on: false, limit: 100, thisMonth: 3, usd: 0.2 };
	const state = { canKeep: true, keyHint: null as string | null, model: null as string | null, models: [] as unknown[], profilesOn: false, accountsOn: false, plansOn: false, freePlansOn: false, monthlyLimit: 200, usedThisMonth: 0, inputTokens: 0, outputTokens: 0, searches: 0, apify };
	const changes: Array<Record<string, unknown>> = [];
	await page.route(`${HARNESS_ORIGIN}/api/site/ai`, (route) => {
		if (route.request().method() === "PUT") {
			const { key, ...rest } = route.request().postDataJSON() as { key?: string; apify?: { key?: string } };
			changes.push({ ...rest, ...(key ? { key } : {}) });
			if (rest.apify) {
				const { key: read, ...change } = rest.apify;
				Object.assign(apify, change, read ? { keyHint: read.slice(-4) } : {});
				return route.fulfill(json(state));
			}
			if (key) Object.assign(state, { keyHint: key.slice(-4), model: "claude-opus-9", models: [{ id: "claude-opus-9", label: "Claude Opus 9" }] });
			Object.assign(state, rest);
		}
		return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) });
	});
	const first = { accounts: [] as Array<Record<string, unknown>>, due: 0, usd: 0, hasApify: true };
	const named: Array<[string, Record<string, unknown>]> = [];
	await page.route(`${HARNESS_ORIGIN}/api/account/business`, (route) => route.fulfill(json({ profile: {}, industries: [{ id: "bakery", label: "Bakery" }, { id: "law", label: "Law" }], canLookUp: false })));
	await page.route(`${HARNESS_ORIGIN}/api/site/picked-accounts*`, (route) => {
		const method = route.request().method();
		const asked = method === "GET" ? Object.fromEntries(new URL(route.request().url()).searchParams) : (route.request().postDataJSON() as Record<string, unknown>);
		named.push([method, asked]);
		if (method === "PUT") Object.assign(first, { accounts: [{ id: "a1", platform: "youtube", name: "Ana", profileUrl: "https://www.youtube.com/@ana", lastPostOn: null, usualViews: null }], due: 1, usd: 0.03 });
		if (method === "POST") Object.assign(first, { accounts: [{ ...first.accounts[0], lastPostOn: "2026-12-29", usualViews: 2400 }], due: 0, usd: 0 });
		if (method === "DELETE") first.accounts = [];
		return route.fulfill(json({ ...first, ...(method === "PUT" ? { refused: ["not a profile"] } : {}), ...(method === "POST" ? { failed: [] } : {}) }));
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(() => window.__onboarding.mountPage("light", "site-ai"));
	await expect(page.getByRole("checkbox")).toHaveCount(0);
	const card = (name: string) => page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });
	await card("Claude API key").getByLabel("Key", { exact: true }).fill("sk-ant-made-up-key-1234");
	await card("Claude API key").getByRole("button", { name: "Check and save" }).click();
	await expect(page.getByText("A key ending in 1234 is saved.")).toBeVisible();
	await expect(page.getByLabel("Replace it with")).toHaveValue("");
	await page.getByRole("checkbox", { name: /Work out a new person/ }).click();
	await expect(page.getByRole("checkbox", { name: /Work out a new person/ })).toBeChecked();
	expect(changes.splice(0)).toEqual([{ key: "sk-ant-made-up-key-1234" }, { profilesOn: true }]);
	// The Apify key pays for one thing, once it is turned on.
	await card("Apify API key").getByLabel("Key", { exact: true }).fill("apify_api_made_up_5678");
	await card("Apify API key").getByRole("button", { name: "Check and save" }).click();
	await expect(page.getByText("A key ending in 5678 is saved.")).toBeVisible();
	const readings = card("First readings");
	await expect(readings).toContainText("costs about $0.20 at most");
	await expect(readings).toContainText("3 of 100 people this month. The limit keeps it under about $20 a month.");
	await readings.getByRole("checkbox").click();
	await expect(readings.getByRole("checkbox")).toBeChecked();
	await readings.getByLabel("Most people in a month").fill("50");
	await readings.getByRole("button", { name: "Save the limit" }).click();
	await expect(readings).toContainText("3 of 50 people this month");
	expect(changes).toEqual([{ apify: { key: "apify_api_made_up_5678" } }, { apify: { on: true } }, { apify: { limit: 50 } }]);
	// The accounts to look at first are named for an industry, read, and taken off again.
	const accounts = card("Accounts to look at first");
	await accounts.getByLabel("Industry").fill("bak");
	await accounts.getByRole("option", { name: "Bakery" }).click();
	await expect(accounts).toContainText("None yet.");
	await accounts.getByLabel("Add accounts").fill("https://www.youtube.com/@ana | Ana\nnot a profile");
	await accounts.getByRole("button", { name: "Add", exact: true }).click();
	await expect(accounts.getByRole("alert")).toHaveText("What is left in the field starts with no profile's address.");
	await expect(accounts.getByLabel("Add accounts")).toHaveValue("not a profile");
	await expect(accounts.getByRole("link", { name: "Ana" })).toHaveAttribute("href", "https://www.youtube.com/@ana");
	await expect(accounts).toContainText("Reads the ten newest posts of one of them with your own Apify key, for about $0.03 at most");
	const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
	expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/site-ai.png`, fullPage: true });
	await accounts.getByRole("button", { name: "Read their newest posts" }).click();
	await expect(accounts.getByRole("status")).toHaveText("Read.");
	await expect(accounts).toContainText("YouTube · newest post 2026-12-29 · usually 2,400 views");
	await accounts.getByRole("button", { name: "Take off Ana on YouTube" }).click();
	await expect(accounts).toContainText("None yet.");
	const where = { industry: "bakery", area: "world" };
	expect(named).toEqual([["GET", where], ["PUT", { ...where, typed: "https://www.youtube.com/@ana | Ana\nnot a profile" }], ["POST", where], ["DELETE", { ...where, id: "a1" }]]);
});

test("the email about plans reads on a phone and past axe, with its pictures or without, and where a mail app turns colours dark", async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 800 });
	await gotoHarness(page);
	await page.route("https://site.example/**", (route) => {
		const url = route.request().url();
		return url.endsWith("?off") ? route.abort() : route.fulfill(url.endsWith("none.png") ? { contentType: "image/png", path: NO_PICTURE } : { contentType: "image/webp", path: PICTURE });
	});
	await page.setContent(previewOf(EMAIL, EMAIL_VALUES), { waitUntil: "networkidle" });
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("Action Editor: new on your plans");
	// Two of three videos wait: the third row is there for nobody to see.
	const heights = await page.locator("img").evaluateAll((all) => all.map((img) => img.getBoundingClientRect().height));
	expect(heights.slice(0, 2).every((h) => h > 50)).toBe(true);
	expect(heights.slice(2).every((h) => h <= 1)).toBe(true);
	// A plan with nothing to tell is its name and its button, one under the other.
	const [first, second] = [page.locator("body > table").nth(0), page.locator("body > table").nth(1)];
	expect((await second.innerText()).split(/\s*\n\s*/).filter(Boolean)).toEqual(["Second <plan>", "Open the plan"]);
	const [name, button] = [await second.getByRole("heading").boundingBox(), await second.getByRole("link", { name: "Open the plan" }).last().boundingBox()];
	expect(button!.y - name!.y - name!.height).toBeLessThan(90);
	const tall = async () => Promise.all([first, second].map(async (part) => Math.round((await part.boundingBox())!.height)));
	const [full, bare] = await tall();
	await reads(page, "email-phone");
	// BeeHiiv's own style, as it was around a test email on December 29, 2026: it changes nothing of ours.
	const theirs = await page.addStyleTag({
		content: "h1,h2{font-family:Georgia;font-size:24px;line-height:36px;padding:16px 0 4px}p{font-family:Georgia;font-size:16px;line-height:24px;padding:12px 0;color:#374151}p a{color:#0c4a6e !important;font-style:italic}",
	});
	expect(await tall()).toEqual([full, bare]);
	expect(await page.locator("body > table *").evaluateAll((all) => all.filter((e) => /Georgia/.test(getComputedStyle(e).fontFamily) || getComputedStyle(e).fontStyle === "italic").length)).toBe(0);
	await theirs.evaluate((style) => (style as HTMLElement).remove());
	await page.setViewportSize({ width: 800, height: 900 });
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/email-wide.png`, fullPage: true });
	// Most mail apps with a dark look turn light boxes and dark words around, and leave pictures as they are.
	await page.addStyleTag({ content: "html { filter: invert(1) hue-rotate(180deg); } img { filter: invert(1) hue-rotate(180deg); }" });
	await page.setViewportSize({ width: 375, height: 800 });
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/email-phone-dark.png`, fullPage: true });
	const off = Object.fromEntries(Object.entries(EMAIL_VALUES).map(([name, value]) => [name, name.endsWith("_picture") ? `${value}?off` : value]));
	await page.setContent(previewOf(EMAIL, off), { waitUntil: "networkidle" });
	// The picture and the title are links of the same name, so either says where it goes.
	await expect(page.getByRole("link", { name: "Tour of the kitchen" })).toHaveCount(2);
	await expect(page.getByRole("link", { name: "Tour of the kitchen" }).last()).toBeVisible();
	await reads(page, "email-no-pictures");
});
