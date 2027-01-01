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
import { clipsOwn, type Published, rankWays, type Recording } from "../lib/business/plan-ways";
import messages from "../lib/i18n/messages/en";
import { clientPlanSeed } from "../lib/pages/client-plan-seed";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const day = (days: number) => new Date(NOW - days * 86_400_000).toISOString().slice(0, 10);
const recording = (n: number, days: number | null): Recording => ({ title: `Episode ${n}`, url: `https://show.example/${n}`, minutes: 40, publishedOn: days === null ? "" : day(days), show: "", about: "" });
const posts = (n: number) => Array.from({ length: n }, (_, i): Published => ({ url: `https://www.instagram.com/p/${i}`, days: 7 * i, episode: false }));

test("a business is told to cut its own recordings only when it has some and still publishes, if only an episode a month", () => {
	const two = [recording(1, 400), recording(2, 500)];
	const guest = (n: number, days: number): Recording => ({ ...recording(n, days), show: "Another Show" });
	assert.equal(clipsOwn([recording(1, 1)], posts(4), NOW), false, "one is not enough");
	assert.equal(clipsOwn(two, posts(4), NOW), true);
	assert.equal(clipsOwn(two, posts(3), NOW), false, "three posts in two months");
	assert.equal(clipsOwn(two, [], NOW), false, "read, and nothing new");
	assert.equal(clipsOwn(two, [...posts(3), { ...posts(1)[0], url: "https://www.instagram.com/p/old", days: 61 }], NOW), false, "the fourth came before them");
	assert.equal(clipsOwn([guest(1, 5), guest(2, 20)], posts(2), NOW), true, "interviews it gave are things it published");
	// A recording that is one of the posts read is one thing, not two.
	assert.equal(clipsOwn([guest(1, 5), guest(2, 200)], [...posts(2), { url: "https://show.example/1", days: 5, episode: false }], NOW), false);
	// A show that goes on: so say the episodes that were found, or the long videos among its posts, where older ones were found.
	assert.equal(clipsOwn([recording(1, 92), recording(2, 29), recording(3, 275)], [], NOW), true, "an episode a month, and quiet accounts");
	const videos = (...days: number[]) => days.map((n): Published => ({ url: `https://www.youtube.com/watch?v=video${n}`, days: n, episode: true }));
	assert.deepEqual([clipsOwn(two, videos(12, 43), NOW), clipsOwn(two, videos(12), NOW)], [true, false]);
	for (const [name, found] of Object.entries({ "one after a long time": [recording(1, 29), recording(2, 400)], "a show that ended": [recording(1, 61), recording(2, 92)], "somebody else's show": [guest(1, 20), guest(2, 50)], "the same episode twice": [recording(1, 29), recording(1, 29)] })) assert.equal(clipsOwn(found, [], NOW), false, name);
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

const part = (name: string, report: Partial<PlanResearch["report"]> = {}, more: Partial<PlanResearch> = {}) => draw("client-plan", { part: name, title: "Title" }, { clientPlan: { ...SAMPLE_PLAN, ...more, report: { ...SAMPLE_PLAN.report, ...report } } });

test("an idea that answers what people ask says what they ask, and leads once to where they do", () => {
	const [idea] = SAMPLE_PLAN.report.ideas.filter((i) => i.asked);
	const html = part("ideas", { ideas: [idea] });
	assert.ok(html.includes(`People ask: “${idea.asked?.question}”`) && html.includes(`“${idea.opening}”`), html);
	const links = html.match(new RegExp(`<a[^>]*href="${idea.sourceUrl}"[^>]*>[^<]*`, "g")) ?? [];
	assert.deepEqual([links.length, links[0]?.endsWith(`>${idea.asked?.where}`)], [1, true]);
	assert.match(links.join(""), /target="_blank"/);
	const plain = part("ideas", { ideas: [{ ...idea, asked: undefined }] });
	assert.ok(!plain.includes("People ask") && plain.includes(`href="${idea.sourceUrl}"`));
});

test("a plan says of kinds of post only what teaches something, and writes no number longer than it is known", () => {
	const kind = (times: number) => ({ name: "Tour", own: { posts: 5, times }, market: null });
	assert.ok(part("kinds").includes("Title"));
	assert.equal(part("kinds", { kinds: [kind(1)] }), "", "about its usual");
	assert.match(part("kinds", { kinds: [kind(12.3)] }), /12×/);
	const [post] = SAMPLE_PLAN.report.ownPosts;
	const own = part("own", { ownPosts: [{ ...post, times: 45.7 }, { ...post, url: `${post.url}2`, times: 3.4 }] });
	assert.ok(own.includes("46×") && own.includes("3.4×"), own);
	// The file a folder opens with is no part of an address to read.
	const top = part("summary", {}, { website: "https://www.bakery.example/index.php" });
	assert.ok(top.includes(">bakery.example<") && !top.includes(">bakery.example/index.php<"), top);
});

test("the calculator says where its numbers come from, and never opens a shop with nobody who buys", () => {
	const start = (change: Partial<PlanResearch> = {}, props: Record<string, unknown> = {}, goals = ["sell-products"]) => draw("estimator", { nowPosts: 2, nowAccounts: 1, views: 500, newViews: 100, click: 0.5, buy: 0, order: 0, currency: "USD", choices: [{ name: "Posting", posts: 5, accounts: 5, pages: 0, ads: 0 }], ...props }, { clientPlan: { ...SAMPLE_PLAN, ...change }, plan: { goals } });
	const value = (html: string, label: string) => html.match(new RegExp(`<label for="([^"]+)">${label.replace(/[()$]/g, "\\$&")}</label><input id="\\1"[^>]*value="([^"]*)"`))?.[2];
	const [report, words] = [SAMPLE_PLAN.report, messages.clientPlans.estimate];
	const shop = start({ report: { ...report, order: { amount: 50, currency: "USD", url: "https://bakery.example" } } });
	assert.deepEqual([value(shop, "Visitors who buy (%)"), value(shop, "Average order (USD)")], ["1", "50"]);
	assert.ok(shop.includes(words.priced) && /From products/.test(shop));
	// A price in other money is not shown as this one, and a share its owner typed stays.
	const euros = start({ report: { ...report, order: { amount: 50, currency: "EUR", url: "https://bakery.example" } } }, { buy: 3, order: 20 });
	assert.deepEqual([value(euros, "Visitors who buy (%)"), value(euros, "Average order (USD)"), euros.includes(words.priced)], ["3", "20", false]);
	const now = (change: Partial<PlanResearch>) => {
		const html = start(change);
		return [value(html, "Posts a week in each place"), value(html, "Your own accounts"), (["counted", "none", "example"] as const).filter((key) => html.includes(words[key])).join()];
	};
	assert.deepEqual(now({ accounts: [], report: { ...report, pace: undefined } }), ["0", "0", "none"]);
	assert.deepEqual(now({ report: { ...report, pace: undefined } }), ["2", "1", "example"]);
	assert.deepEqual(now({ report: { ...report, pace: { posts: 0, accounts: 2 } } }), ["2", "1", "example"], "read, with nothing in those weeks");
	assert.deepEqual(now({ report: { ...report, pace: { posts: 3, accounts: 2 } } }), ["3", "2", "counted"]);
	// What the plan adds, as the sum behind it: how often, in how many places, seen how often.
	const said = (choice: Record<string, unknown>, change: Partial<PlanResearch> = { accounts: [], report: { ...report, pace: undefined } }) => start(change, { cpm: 20, choices: [{ name: "Posting", posts: 5, accounts: 5, pages: 0, ads: 0, ...choice }] }).replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
	assert.ok(said({}).includes("5 posts a week in each of 5 places, at about 100 views a post: about 10,800 more views a month."));
	assert.ok(said({ posts: 7, accounts: 1, ads: 3000 }).includes("1 post a day in 1 place, at about 100 views a post: about 3,030 more views a month. Ads bring about 150,000 more."));
	assert.ok(!/views a post:/.test(said({ posts: 0 })));
	assert.ok(!(["counted", "none", "example", "priced"] as const).some((key) => draw("estimator", { currency: "USD", order: 9 }, {}).includes(words[key])), "a page that is no plan");
});

test("an old post is shown with its month, and a new one without", () => {
	const own = (more: Record<string, unknown>) => part("own", { ownPosts: [{ ...SAMPLE_PLAN.report.ownPosts[0], postedAt: "2025-12-31T23:30:00.000Z", ...more }] });
	assert.ok(own({ older: true, times: null }).includes("December 2025"));
	assert.ok(!own({}).includes("2025"));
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

test("a plan's posts count on no more than a careful number of views, and what somebody gets now stays as it is", () => {
	const words = messages.clientPlans.estimate;
	const [post] = SAMPLE_PLAN.report.ownPosts;
	const shown = (usual: number) =>
		draw("estimator", { views: 250, newViews: 250, click: 0.5, currency: "USD", choices: [{ name: "Posting", posts: 14, accounts: 5, pages: 0, ads: 0 }] }, { clientPlan: { ...SAMPLE_PLAN, report: { ...SAMPLE_PLAN.report, pace: { posts: 7, accounts: 1 }, ownPosts: [{ ...post, views: usual * 2, times: 2 }] } }, plan: { goals: ["get-leads"] } });
	const big = shown(130_000);
	// Now: 7 a week at their own 130,000. With the plan: on top of it 2 a day, once at 1,000 and four times at 250.
	const now = (7 * 52 * 130_000) / 12;
	const added = (14 * 52 * (1000 + 4 * 250)) / 12;
	const count = (n: number) => new Intl.NumberFormat("en", { maximumFractionDigits: 0 }).format(n);
	assert.ok(big.includes(count(now)) && big.includes(count(now + added)), big);
	assert.ok(big.includes(words.rates.planned.replace("'", "&#x27;")) && big.includes("start from 1,000 there"), big);
	const small = shown(1000);
	assert.ok(small.includes(words.known) && !small.includes("Views of a plan") && !small.includes("start from 1,000"), small);
	assert.ok(small.includes(count((7 * 52 * 1000) / 12 + added)), small);
});

test("a plan for leads opens with the opt-in rate, the conversion rate and the value of each sale to fill in", () => {
	const html = draw("estimator", { views: 250, newViews: 250, click: 1, lead: 10, sale: 20, value: 30_000, currency: "USD", choices: [{ name: "Posting", posts: 14, accounts: 5, pages: 0, ads: 0 }] }, { clientPlan: { ...SAMPLE_PLAN, report: { ...SAMPLE_PLAN.report, pace: undefined, ownPosts: [] } }, plan: { goals: ["grow-following", "get-leads"] } });
	for (const label of ["Opt-in rate: visitors who sign up or get in touch (%)", "Conversion rate: leads who buy (%)", "Value of each sale (USD)"]) assert.ok(html.includes(`>${label}</label>`), label);
	assert.ok(html.includes("From services"), html);
});

test("a plan's calculator starts from the numbers its people kept, says nothing untrue of them, and only they may keep some", () => {
	const words = messages.clientPlans.estimate;
	const [post] = SAMPLE_PLAN.report.ownPosts;
	const props = { views: 250, newViews: 250, click: 1, lead: 10, sale: 20, value: 0, currency: "USD", choices: [{ name: "Posting", posts: 14, accounts: 5, pages: 0, ads: 0 }] };
	const context = { clientPlan: { ...SAMPLE_PLAN, report: { ...SAMPLE_PLAN.report, pace: { posts: 7, accounts: 1 }, ownPosts: [{ ...post, views: 800, times: 2 }] } }, plan: { goals: ["get-leads"] } };
	const usual = draw("estimator", props, context);
	assert.ok(usual.includes(words.counted) && usual.includes(words.known) && !usual.includes(words.keep.save));
	const html = draw("estimator", props, { ...context, sums: { rates: { value: 30_000, views: 300 }, now: { posts: 3, accounts: 2 } }, keepSums: async () => undefined });
	assert.ok(html.includes('value="30000"') && html.includes('value="300"'), html);
	assert.ok(!html.includes(words.counted) && !html.includes(words.known), "typed by hand, not counted");
	assert.ok(html.includes(words.keep.save) && html.includes(words.keep.usual));
});
