/**
 * The three ways a business can use the app, as a plan orders and shows them, and the offers under a plan:
 * nothing is shown that has nothing behind it, or that nobody could buy.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { BLOCK_VIEWS } from "../components/pages/block-views";
import { packageCards } from "../components/pages/packages";
import type { PlanPackage, PlanResearch } from "../lib/business/client-plan";
import { SAMPLE_PLAN } from "../lib/business/client-plan-sample";
import { clipsOwn, rankWays, type Recording } from "../lib/business/plan-ways";
import messages from "../lib/i18n/messages/en";
import { clientPlanSeed } from "../lib/pages/client-plan-seed";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const day = (days: number) => new Date(NOW - days * 86_400_000).toISOString().slice(0, 10);
const recording = (n: number, days: number | null): Recording => ({ title: `Episode ${n}`, url: `https://show.example/${n}`, minutes: 40, publishedOn: days === null ? "" : day(days), show: "", about: "" });
const posts = (n: number) => Array.from({ length: n }, (_, i) => `https://www.instagram.com/p/${i}`);

test("a business is told to cut its own recordings only when it has some and still publishes", () => {
	const two = [recording(1, 400), recording(2, 500)];
	assert.equal(clipsOwn([recording(1, 1)], posts(4), NOW), false, "one is not enough");
	assert.equal(clipsOwn(two, posts(4), NOW), true);
	assert.equal(clipsOwn(two, posts(3), NOW), false, "three posts in two months");
	assert.equal(clipsOwn(two, [], NOW), false, "read, and nothing new");
	assert.equal(clipsOwn([recording(1, 5), recording(2, 20)], posts(2), NOW), true, "its recordings are things it published");
	// A recording that is one of the posts read is one thing, not two.
	assert.equal(clipsOwn([recording(1, 5), recording(2, 200)], [...posts(2), "https://show.example/1"], NOW), false);
	// Where no post could be read, the recordings say it.
	assert.deepEqual([clipsOwn([recording(1, 179), recording(2, 900)], null, NOW), clipsOwn([recording(1, 181), recording(2, null)], null, NOW)], [true, false]);
});

test("the ways come in the order they were given, those left out after them, and none without something to show", () => {
	const names = (...args: Parameters<typeof rankWays>) => rankWays(...args).map((w) => w.way);
	const all = { own: true, campaigns: true };
	assert.deepEqual(names([], all, ["sell-products"]), ["own", "create", "campaigns"]);
	assert.deepEqual(names([], all, ["monetize-social"]), ["campaigns", "own", "create"], "who wants to be paid for posts");
	assert.deepEqual(names([], all, ["monetize-social", "sell-products"]), ["own", "create", "campaigns"]);
	assert.deepEqual(names([{ way: "create", why: "a" }], all, []), ["create", "own", "campaigns"]);
	assert.deepEqual(rankWays([{ way: "campaigns", why: "Pays" }, { way: "own", why: "Shows" }], { own: false, campaigns: true }, []), [{ way: "campaigns", why: "Pays" }, { way: "create", why: "" }]);
	assert.deepEqual(names([{ way: "own", why: "" }], { own: false, campaigns: false }, ["monetize-social"]), ["create"]);
});

const draw = (type: string, props: Record<string, unknown>, context: Record<string, unknown>) =>
	renderToStaticMarkup(createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages } as never, createElement(() => BLOCK_VIEWS[type]({ id: "b", props, context } as never) as ReactNode)));
const ways = (change: (plan: PlanResearch) => PlanResearch = (plan) => plan, props: Record<string, unknown> = {}) => draw("client-plan", { part: "ways", title: "Three ways", ...props }, { clientPlan: change(SAMPLE_PLAN) });

test("a plan shows each way with what it stands on: recordings with their length, campaigns with their pay and where the link leads", () => {
	const html = ways();
	const [recorded] = SAMPLE_PLAN.report.recordings ?? [];
	const [campaign] = SAMPLE_PLAN.campaigns;
	for (const words of [recorded.title, campaign.title, new URL(campaign.url).hostname.replace(/^www\./, "")]) assert.ok(html.includes(words), words);
	// What leads out of the plan opens on its own and tells nobody who sent it.
	const link = html.match(new RegExp(`<a[^>]*href="${campaign.url.replace(/[.?]/g, "\\$&")}"[^>]*>`))?.[0] ?? "";
	assert.match(link, /target="_blank"/);
	assert.match(link, /rel="[^"]*noopener/);
	// Somebody else's content is only spoken of when one of the campaigns takes clips of it, and each says what it wants.
	assert.ok(html.includes("Clip other people&#x27;s content and get paid") && html.includes("takes clips ·"));
	const made = ways((plan) => ({ ...plan, campaigns: [{ ...campaign, takes: ["new"] }] }));
	assert.ok(made.includes("Make videos for campaigns that pay") && made.includes("takes new videos ·") && !made.includes("Clip other people"));
	// Without campaigns, or once all of them ended, nothing is said of campaigns.
	const none = ways((plan) => ({ ...plan, campaigns: [] }));
	assert.ok(!none.includes(campaign.title) && none.includes(recorded.title));
	// A plan made before there were ways, and one of a page nobody reads as a plan, show no such part.
	assert.equal(ways((plan) => ({ ...plan, report: { ...plan.report, ways: undefined } })), "");
});

test("an offer whose product is not on sale is not shown on a plan, and an empty block of offers is none", () => {
	const product = (name: string, more: Partial<PlanPackage> = {}): PlanPackage => ({ name, summary: `What ${name} is`, id: `0000000${name.length}-0000-4000-8000-000000000000`, linkName: name.toLowerCase(), path: `/buy/${name.toLowerCase()}`, amount: "97", currency: "USD", monthly: false, listed: true, ...more }) as PlanPackage;
	const card = (name: string, link: string) => ({ name, badge: "", price: "$1", period: "", line: "", points: [], note: "", button: "", link });
	const cards = [card("Setup", "/buy/setup"), card("Call us", "https://elsewhere.example"), card("Gone", "/buy/gone")];
	const names = (...args: Parameters<typeof packageCards>) => packageCards(...args).map((c) => c.name);
	assert.deepEqual(names(cards, [product("Setup", { listed: false })]), ["Setup", "Call us"]);
	const setup = product("Setup");
	const ways = [`/buy/${setup.id.toUpperCase()}`, `/buy/access_${setup.id}`, "/buy/Setup/", "/buy/setup?pay=1", "/buy/setup#top"];
	assert.deepEqual(names(ways.map((link) => card(link, link)), [setup]), ways, "its id or its link name, however it is written");
	assert.deepEqual(names([card("Setup", "/buy/"), card("Setup", `/buy/${product("Gone").id}`)], [setup]), []);
	assert.deepEqual(names(cards, undefined), ["Setup", "Call us", "Gone"], "a page that is no plan shows what it says");
	assert.deepEqual(names([], [product("Setup", { listed: false }), product("Posting")]), ["Posting"], "by itself only what is meant for plans");
	const shown = (packages: PlanPackage[]) => draw("packages", { title: "Start with help", items: [cards[0]] }, { clientPlan: SAMPLE_PLAN, packages });
	assert.equal(shown([]), "");
	const html = shown([product("Setup", { listed: false, amount: "97" })]);
	assert.ok(html.includes("$97") && !html.includes("$1<"), "the price is the product's");
});

test("a new plan tells what more posts bring before it says what to make, and the offer for a start waits hidden above the paid plans", () => {
	const blocks = clientPlanSeed((key) => key);
	const at = (find: (b: (typeof blocks)[number]) => boolean) => blocks.findIndex(find);
	const part = (name: string) => at((b) => b.type === "client-plan" && b.props.part === name);
	const order = [part("accounts"), at((b) => b.type === "estimator"), part("ways"), part("ideas"), at((b) => b.id === "setup"), at((b) => b.type === "packages" && b.id !== "setup")];
	assert.ok(order.every((n) => n >= 0), String(order));
	assert.deepEqual(order, order.toSorted((a, b) => a - b));
	assert.deepEqual(blocks.filter((b) => b.hidden).map((b) => b.id), ["setup"]);
});
