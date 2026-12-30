/**
 * The research of a plan page: on the Claude key of whoever presses the button, on the site's for its owner,
 * and once for free for an account that said yes to the newsletter; what a page shows of it, what it steers,
 * and the calculator beside it.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { AccessInputError, checkProductShape } from "../lib/access/types";
import { type ClientStep, HELPS, helpFor, needsDirection, pageSteerId, planOfPage, stepsFor, usualViews } from "../lib/business/client-plan";
import { changeResearch, claudeFor, freshenReport, ideasOnPage, keepPosts, planNews, planPackages, researchState, runResearchStep, shownResearch, startFromProfiles } from "../lib/business/client-plan-store";
import { planSteerId } from "../lib/business/plan";
import { saveProviderConnection } from "../lib/credentials/provider-credentials";
import { seal } from "../lib/credentials/seal";
import messages from "../lib/i18n/messages/en/clientPlans.json";
import { FORMAT_IDS } from "../lib/inspiration/format-taxonomy";
import { accountSteerLine } from "../lib/inspiration/libraries";
import { saveOwnKey } from "../lib/llm/own-keys";
import { clientPlanSeed, fillWords } from "../lib/pages/client-plan-seed";
import { type EstimateInput, estimateMonth, firstWays, WAY_RATES, WAYS } from "../lib/pages/estimate";
import { SITE_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { CLIENT_PLAN_PATH, CLIENT_PLAN_SAMPLE_TOKEN, openSitePath, sitePathProblem } from "../lib/pages/site-paths";
import { publicSite, setPublicSite } from "../lib/site/public-site";
import { apify } from "./helpers/fake-apify";
import type { FakeTables } from "./helpers/fake-tables";
import { CLIENT_PAGE, EDITOR, MAKER, OPEN_PAGE, OTHER, OTHERS_PAGE, OWN_PAGE, OWNER, planWorld, useSite, VIEWER } from "./helpers/plan-world";

const SITE_KEY = "sk-ant-site-0123456789abcdefghij";
const KEY = "sk-ant-own-0123456789abcdefghij";
let sent: Array<{ key: string; prompt: string }> = [];
let reply: (() => unknown) | null = null;
let restore: () => void;

const account = (id: string, handle: string) => ({ id, platform: "instagram", handle, profile_url: `https://www.instagram.com/${handle}`, name: handle, about: "Tours", source_url: "https://list.example/", industries: ["real-estate"], areas: ["world"], area: null, style: "", last_post_on: "2026-12-01" });
const post = (account_id: string, i: number, views: number) => ({ account_id, post_id: `p${i}`, url: `https://www.instagram.com/p/${account_id.slice(-2)}${i}`, text: `Tour ${i}`, posted_at: new Date(Date.now() - 86_400_000).toISOString(), views, likes: null, comments: null, shares: null, via: "apify", read_at: new Date().toISOString() });
const posts = (id: string) => [1, 1, 1, 9].map((views, i) => post(id, i, views));

/** `site`: what /admin → Site AI holds, a key and a model unless it says otherwise. */
function world(site: Record<string, unknown> = {}): FakeTables {
	const db = planWorld();
	Object.assign(db.tables, {
		site_ai: [{ id: true, sealed_key: seal("site-ai", "anthropic", SITE_KEY), model: "claude-opus-9", profiles_on: false, accounts_on: false, plans_on: false, free_plans_on: false, monthly_limit: 200, ...site }],
		provider_usage: [],
		site_industries: [{ id: "real-estate", label: "Real estate" }],
		places: [],
		industry_accounts: [account("a1", "nychomes"), account("a2", "janehomes")],
		industry_posts: [...posts("a1"), ...posts("a2")],
		industry_searches: [],
		industry_findings: [],
		content_watch: [],
	});
	db.client.rpc = async (name: string) => ({ data: name === "industry_accounts_in" ? db.tables.industry_accounts : db.tables.industry_findings, error: null });
	return db;
}

beforeEach(() => {
	sent = [];
	reply = null;
	restore = useSite(
		() => {
			throw new Error("asked over the web");
		},
		async (request) => {
			if (request.url.includes("/v1/models")) return Response.json({ data: [{ id: "claude-opus-9", type: "model" }] });
			assert.equal(request.url, "https://api.anthropic.com/v1/messages");
			sent.push({ key: request.headers.get("x-api-key") ?? "", prompt: await request.text() });
			const body = reply?.();
			return new Response(JSON.stringify(body ?? { error: { message: "down" } }), { status: body ? 200 : 500 });
		},
	);
});
afterEach(() => restore());

const answer = (opening = "What $900k buys here") => ({
	stop_reason: "end_turn",
	content: [
		{ type: "web_search_tool_result", content: [{ url: "https://homes.com" }] },
		{ type: "text", text: JSON.stringify({ summary: "Film tours.", audience: "first-time buyers", reviews: [{ url: "https://homes.com", there: "Listings.", works: "", fix: "Add a contact line." }], watch: [{ id: "1", why: "Study the openings." }], ideas: [{ opening, style: "Tour", format: "pov", platform: "instagram", why: "Tours lead.", source_url: "" }], rules: [], todo: ["Give the price  of the corner flat.", ""], posts: [] }) },
	],
	usage: { input_tokens: 9, output_tokens: 9 },
});

/** A plan with what is typed about its business, as the database keeps it: what is not given has its starting value. */
async function typed(db: FakeTables, pageId = OWN_PAGE): Promise<void> {
	await changeResearch(db.client, pageId, { website: "homes.com", accounts: ["https://www.instagram.com/janehomes"], goals: ["sell-services", "nonsense"], industry: "real-estate", area: "world" });
	const row = db.tables.plan_research.find((r) => r.page_id === pageId);
	Object.assign(row ?? {}, { posts: [], report: null, made_at: null, started_at: null, offered: [], chosen: [], words: "", made_for: null });
}
const run = (db: FakeTables, who: string, step: ClientStep = "plan", language = "English", pageId = OWN_PAGE) => runResearchStep(db.client, who, pageId, step, language);
const user = (db: FakeTables, id: string) => db.tables.users.find((u) => u.id === id) as Record<string, unknown>;

test("what is typed about a business is checked and kept, a part at a time", async () => {
	const db = world();
	for (const [change, problem] of [[{ website: "not a site" }, "website"], [{ accounts: ["janehomes"] }, "accounts"], [{ industry: "made-up" }, "industry"], [{ area: "atlantis" }, "area"]] as const) await assert.rejects(changeResearch(db.client, OWN_PAGE, change), new RegExp(problem));
	assert.equal(db.tables.plan_research.length, 0);
	await typed(db);
	await changeResearch(db.client, OWN_PAGE, { goals: ["get-leads"] });
	const state = await researchState(db.client, MAKER, OWN_PAGE);
	assert.deepEqual([state.website, state.accounts[0].handle, state.goals, state.words, state.madeAt, state.signedIn], ["https://homes.com", "janehomes", ["get-leads"], "", null, true]);
	assert.equal(db.tables.plan_research.length, 1);
	// A pipeline's profiles start a plan nobody gave any, and never replace what was typed.
	await startFromProfiles(db.client, OWN_PAGE, ["https://www.instagram.com/another"]);
	await startFromProfiles(db.client, OPEN_PAGE, ["https://www.instagram.com/another", "not a profile"]);
	assert.deepEqual(db.tables.plan_research.map((r) => (r.accounts as Array<{ handle: string }>).map((a) => a.handle)), [["janehomes"], ["another"]]);
	await assert.rejects(run(db, MAKER, "plan", "English", OTHERS_PAGE), /pages/);
});

test("a plan says which keys are shared ones, whose owners pay", async () => {
	const db = world();
	const shared = async () => (await researchState(db.client, MAKER, OWN_PAGE)).shared;
	assert.deepEqual((await researchState(db.client, null, OWN_PAGE)).shared, { claude: false, apify: false });
	const share = (provider: string) => ({ id: `share-${provider}`, owner_id: OTHER, user_id: MAKER, provider, in_use: true });
	db.tables.user_key_shares = [share("anthropic"), share("apify")];
	assert.deepEqual(await shared(), { claude: false, apify: false }, "a share without its key pays for nothing");
	await saveOwnKey(db.client, OTHER, "anthropic", KEY);
	await saveProviderConnection(db.client, OTHER, "apify", { apiKey: "apify_api_0123456789abcdefghij" }, { accountId: "z" });
	assert.deepEqual(await shared(), { claude: true, apify: true });
	for (const row of db.tables.user_key_shares) row.in_use = false;
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	assert.deepEqual(await shared(), { claude: false, apify: false });
});

test("research runs on the Claude key of whoever presses the button, and not at all without one", async () => {
	const db = world();
	await typed(db);
	reply = () => answer();
	assert.deepEqual(await claudeFor(db.client, MAKER), { claude: null, free: null });
	await assert.rejects(run(db, MAKER), /Add your .* key/);
	assert.equal(sent.length, 0);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	assert.deepEqual(await claudeFor(db.client, MAKER), { claude: "own", free: null });
	await run(db, MAKER, "plan", "Spanish");
	assert.deepEqual([sent.length, sent[0].key], [1, KEY]);
	assert.ok(sent[0].prompt.includes("Write in Spanish") && sent[0].prompt.includes("sell"));
	for (const inside of ["site.example", MAKER, OWN_PAGE, "own-plan"]) assert.ok(!sent[0].prompt.includes(inside), inside);
	assert.deepEqual(db.tables.provider_usage.map((r) => [r.billed_to, r.capability, r.output_units]), [["user_key", "client_plan", 9]]);
	const { research, goals } = await shownResearch(db.client, OWN_PAGE, "Jane Homes");
	assert.deepEqual([research?.name, research?.report.ideas[0].opening, goals], ["Jane Homes", "What $900k buys here", ["sell-services"]]);
	// The business's own account is in the industry's list: its posts are not a competitor's.
	assert.deepEqual([...new Set(research?.report.marketPosts.map((p) => p.account))], ["nychomes"]);
	assert.deepEqual(research?.report.watch?.map((w) => [w.name, w.profileUrl]), [["nychomes", "https://www.instagram.com/nychomes"]]);
	assert.ok(!JSON.stringify(research).includes(MAKER));
	assert.equal((await shownResearch(db.client, OPEN_PAGE, "x")).research, null);
});

test("the site's owner may use the site's key, and nobody else by that", async () => {
	const db = world();
	await typed(db);
	reply = () => answer();
	assert.deepEqual([(await claudeFor(db.client, OWNER)).claude, (await claudeFor(db.client, MAKER)).claude], ["site", null]);
	await run(db, OWNER);
	assert.deepEqual(sent.map((s) => s.key), [SITE_KEY]);
	assert.equal(user(db, OWNER).free_plan_at, null);
	await saveOwnKey(db.client, OWNER, "anthropic", KEY);
	assert.equal((await claudeFor(db.client, OWNER)).claude, "own");
});

test("one analysis is free for an account that said yes to the newsletter, once, while the site gives it", async () => {
	const off = world();
	for (const who of [null, MAKER, OTHER]) assert.equal((await claudeFor(off.client, who)).free, null);
	const db = world({ free_plans_on: true });
	await typed(db);
	assert.deepEqual([await claudeFor(db.client, null), await claudeFor(db.client, OTHER), await claudeFor(db.client, VIEWER), await claudeFor(db.client, MAKER)], [
		{ claude: null, free: "account" },
		{ claude: null, free: "newsletter" },
		{ claude: null, free: "newsletter" },
		{ claude: "free", free: null },
	]);
	await assert.rejects(run(db, OTHER), /Add your .* key/);
	// One that fails is given back.
	await assert.rejects(run(db, MAKER));
	assert.deepEqual([user(db, MAKER).free_plan_at, (await claudeFor(db.client, MAKER)).claude], [null, "free"]);
	reply = () => answer();
	sent = [];
	// Pressed twice at once, one is made.
	const both = await Promise.allSettled([run(db, MAKER), run(db, MAKER)]);
	assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
	assert.deepEqual(sent.map((s) => s.key), [SITE_KEY]);
	assert.deepEqual([...new Set(db.tables.provider_usage.map((r) => `${r.billed_to} ${r.capability}`))], ["site_key free_plan"]);
	assert.deepEqual(await claudeFor(db.client, MAKER), { claude: null, free: "used" });
	// Their own key makes the next, and another plan does not bring the free one back.
	await typed(db, OTHERS_PAGE);
	await assert.rejects(run(db, MAKER, "plan", "English", OTHERS_PAGE), /Add your .* key/);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	await run(db, MAKER, "plan", "English", OTHERS_PAGE);
	assert.equal(sent.at(-1)?.key, KEY);
});

test("nothing is free once the site's month is used up, or without a key of the site's", async () => {
	for (const site of [{ monthly_limit: 0 }, { sealed_key: null }]) {
		const db = world({ free_plans_on: true, ...site });
		assert.deepEqual([(await claudeFor(db.client, null)).free, await claudeFor(db.client, MAKER)], [null, { claude: null, free: null }]);
	}
});

test("a plan that fails leaves the last one, and the next does not repeat it", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	reply = () => answer();
	await run(db, MAKER);
	reply = null;
	await assert.rejects(run(db, MAKER));
	const state = await researchState(db.client, MAKER, OWN_PAGE);
	assert.deepEqual([state.running, (await shownResearch(db.client, OWN_PAGE, "x")).research?.report.ideas.length], [false, 1]);
	reply = () => answer("Another");
	await run(db, MAKER);
	assert.match(sent.at(-1)?.prompt ?? "", /already given:\\n- What \$900k buys here/);
});

/** What Claude says a business's videos can be about. */
const found = (...directions: Array<[name: string, industry: string, add?: string]>) => ({
	stop_reason: "end_turn",
	content: [{ type: "text", text: JSON.stringify({ industries: ["real-estate"], new_industry: "", reach: "unknown", places: [], directions: directions.map(([name, industry, new_industry = ""]) => ({ name, industry, new_industry })) }) }],
	usage: { input_tokens: 9, output_tokens: 9 },
});
const plan = (db: FakeTables, pageId = OWN_PAGE) => db.tables.plan_research.find((r) => r.page_id === pageId) as Record<string, unknown>;
const industries = (db: FakeTables) => db.tables.site_industries.map((i) => i.id);

test("the person picks what the plan is about, two things at most, and only what they pick becomes an industry", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	reply = () => found(["Selling homes", "real-estate"], ["Growing food", "", "Home food growing"], ["Cooking", "", "Home cooking"], ["No industry", ""]);
	await run(db, MAKER, "business");
	const state = async () => researchState(db.client, MAKER, OWN_PAGE);
	assert.deepEqual([(await state()).offered, needsDirection(await state())], [["Selling homes", "Growing food", "Cooking"], true]);
	assert.ok(!industries(db).includes("home-food-growing"));
	// Asked once.
	const asked = sent.length;
	await run(db, MAKER, "business");
	assert.equal(sent.length, asked);
	await changeResearch(db.client, OWN_PAGE, { chosen: ["Growing food", "made up", "Selling homes", "Cooking"], words: " Not  lawns " });
	assert.deepEqual([(await state()).chosen, (await state()).words, needsDirection(await state())], [["Selling homes", "Growing food"], "Not lawns", false]);
	await changeResearch(db.client, OWN_PAGE, { chosen: ["Growing food"] });
	assert.deepEqual([plan(db).industry, industries(db).includes("home-food-growing"), industries(db).includes("home-cooking")], ["home-food-growing", true, false]);
	reply = () => answer();
	await run(db, MAKER);
	const prompt = sent.at(-1)?.prompt ?? "";
	assert.match(prompt, /what their videos are to be about: \\"Growing food\\" and \\"Not lawns\\"/);
	assert.match(prompt, /Industry: Home food growing\./);
});

test("their own words alone are looked up again, and other pages start over", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	reply = () => found(["Selling homes", "real-estate"], ["Renting", "real-estate"]);
	await run(db, MAKER, "business");
	await changeResearch(db.client, OWN_PAGE, { chosen: [], words: "Growing food" });
	assert.deepEqual(plan(db).offered, []);
	reply = () => found(["Growing food", "", "Home food growing"], ["Selling homes", "real-estate"]);
	await run(db, MAKER, "business");
	assert.match(sent.at(-1)?.prompt ?? "", /to be about: \\"Growing food\\"/);
	assert.deepEqual([plan(db).industry, needsDirection(await researchState(db.client, MAKER, OWN_PAGE))], ["home-food-growing", false]);
	// Saving the same again changes nothing.
	await changeResearch(db.client, OWN_PAGE, { website: "homes.com", accounts: ["https://www.instagram.com/janehomes"], chosen: [], words: "Growing food" });
	assert.equal((plan(db).offered as unknown[]).length, 2);
	await changeResearch(db.client, OWN_PAGE, { website: "other.com" });
	assert.deepEqual([plan(db).offered, plan(db).words], [[], "Growing food"]);
	// One subject needs no choice.
	await changeResearch(db.client, OWN_PAGE, { words: "" });
	reply = () => found(["Selling homes", "real-estate"]);
	await run(db, MAKER, "business");
	assert.deepEqual([plan(db).chosen, plan(db).industry], [["Selling homes"], "real-estate"]);
});

test("the free analysis can be made once more, for another direction", async () => {
	const db = world({ free_plans_on: true });
	await typed(db);
	reply = () => found(["Selling homes", "real-estate"], ["Renting", "real-estate"]);
	await run(db, MAKER, "business");
	await changeResearch(db.client, OWN_PAGE, { chosen: ["Selling homes"] });
	reply = () => answer();
	await run(db, MAKER);
	const key = async () => {
		const { claude, free } = await researchState(db.client, MAKER, OWN_PAGE);
		return { claude, free };
	};
	assert.deepEqual(await key(), { claude: null, free: "change" });
	await assert.rejects(run(db, MAKER), /same/);
	// Not for somebody else's plan, nor for another of their own.
	assert.deepEqual(await claudeFor(db.client, MAKER), { claude: null, free: "used" });
	await changeResearch(db.client, OWN_PAGE, { chosen: ["Renting"] });
	assert.deepEqual(await key(), { claude: "free", free: "change" });
	// One that fails is given back.
	reply = null;
	await assert.rejects(run(db, MAKER));
	assert.deepEqual(await key(), { claude: "free", free: "change" });
	reply = () => answer("Rent it out");
	await run(db, MAKER);
	assert.deepEqual([sent.at(-1)?.key, await key()], [SITE_KEY, { claude: null, free: "used" }]);
	await changeResearch(db.client, OWN_PAGE, { chosen: ["Selling homes"] });
	await assert.rejects(run(db, MAKER), /Add your .* key/);
});

test("a post of family news is neither shown nor a reason to watch its account, also when posts are read again", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const baby = "https://www.instagram.com/p/a13";
	reply = () => {
		const said = answer();
		const text = said.content[1] as { text: string };
		text.text = JSON.stringify({ ...JSON.parse(text.text), watch: [], off_subject: [baby, "https://elsewhere.example/"] });
		return said;
	};
	await run(db, MAKER);
	const report = async () => (await shownResearch(db.client, OWN_PAGE, "x")).research?.report;
	assert.deepEqual([(await report())?.marketPosts, (await report())?.watch, (await report())?.offSubject], [[], [], [baby]]);
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual((await report())?.marketPosts, []);
});

test("a plan is told of the profiles that do not exist, keeps the older posts, and shows the ones its ideas rest on", async () => {
	const db = world();
	await typed(db);
	await changeResearch(db.client, OWN_PAGE, { accounts: ["https://www.instagram.com/janehomes", "https://www.instagram.com/janehomez"] });
	// A day to film by needs a page Claude opened or was given; a post it was told of names none.
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const own = (i: number, days: number) => ({ ...post("instagram:janehomes", i, 5), url: `https://www.instagram.com/p/own${i}`, posted_at: new Date(Date.now() - days * 86_400_000).toISOString() });
	await keepPosts(db.client, OWN_PAGE, "2026-12-21", [own(1, 40)], []);
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", [own(2, 1), own(3, 2), own(4, 3), own(5, 4)], ["instagram:janehomez"]);
	assert.deepEqual((plan(db).posts as Array<{ post_id: string }>).map((p) => p.post_id), ["p2", "p3", "p4", "p5", "p1"]);
	assert.deepEqual((plan(db).accounts as Array<{ gone?: true }>).map((a) => a.gone), [undefined, true]);
	db.tables.industry_accounts = Array.from({ length: 12 }, (_, i) => account(`b${i}`, `other${i}`));
	db.tables.industry_posts = db.tables.industry_accounts.flatMap(({ id }, n) => [1, 1, 1, 9000 - n].map((views, i) => ({ ...post(id as string, i, views), url: `https://www.instagram.com/p/${id}-${i}` })));
	const last = "https://www.instagram.com/p/b11-3";
	const film_by = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
	reply = () => {
		const said = answer();
		const text = said.content[1] as { text: string };
		const was = JSON.parse(text.text);
		text.text = JSON.stringify({ ...was, ideas: [{ ...was.ideas[0], source_url: "https://homes.com", film_by }, { ...was.ideas[0], opening: "Any day", source_url: last, film_by }] });
		return said;
	};
	await run(db, MAKER);
	const prompt = sent.at(-1)?.prompt ?? "";
	assert.match(prompt, /lead to no profile[^"]*\\nhttps:\/\/www\.instagram\.com\/janehomez\\n/);
	assert.ok(prompt.includes("/p/own1") && prompt.includes("/p/b11-3"));
	const { research } = await shownResearch(db.client, OWN_PAGE, "x");
	assert.deepEqual([research?.report.marketPosts.length, research?.report.marketPosts[0]?.url, research?.report.ideas.map((i) => i.filmBy)], [8, last, [film_by, undefined]]);
	assert.ok(research?.report.watch?.some((w) => w.name === "other11"));
	assert.deepEqual((await ideasOnPage(db.client, OWN_PAGE)).map((i) => i.filmBy), [film_by, undefined]);
	// Posts read again leave the ones the ideas rest on in place; an idea it is too late for stays on the page, not in the email.
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.equal((await shownResearch(db.client, OWN_PAGE, "x")).research?.report.marketPosts[0]?.url, last);
	const news = async () => new Set((await Promise.all([1, 2, 3, 4, 5].map((weekday) => planNews(db.client, OWN_PAGE, { date: `2026-12-2${weekday}`, week: "2026-12-21", weekday } as never)))).map((n) => n.idea));
	assert.deepEqual([...(await news())].sort(), ["Any day", "What $900k buys here"]);
	(plan(db).report as { ideas: Array<{ filmBy?: string }> }).ideas[0].filmBy = "2026-12-01";
	assert.deepEqual([[...(await news())], (await ideasOnPage(db.client, OWN_PAGE)).length], [["Any day"], 2]);
	// Addresses put right are no longer known to lead nowhere.
	await changeResearch(db.client, OWN_PAGE, { accounts: ["https://www.instagram.com/janehomez"] });
	assert.equal((plan(db).accounts as Array<{ gone?: true }>)[0].gone, undefined);
});

test("only the steps that are left to do are asked for", () => {
	assert.deepEqual(stepsFor({ offered: [], hasApify: true, firstReading: false }), ["business", "accounts", "search", "posts", "market", "study", "plan"]);
	assert.deepEqual(stepsFor({ offered: ["Homes"], hasApify: false, firstReading: false }), ["accounts", "study", "plan"]);
	assert.deepEqual(stepsFor({ offered: ["Homes"], hasApify: false, firstReading: true }), ["accounts", "posts", "study", "plan"]);
});

const APIFY_KEY = "apify_api_0123456789abcdefghij";
/** Apify beside Claude; `read`: what a run finds. */
function withApify(read: Parameters<typeof apify>[0]): void {
	const [claude, runs] = [globalThis.fetch, apify(read)];
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => (String(input).startsWith("https://api.apify.com/") ? runs : claude)(input, init)) as typeof fetch;
}
const says = (json: unknown) => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(json) }], usage: { input_tokens: 9, output_tokens: 9 } });

test("a plan is told which kinds of post work, and its page shows them, in its own language alone", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const own = (i: number) => ({ ...post("instagram:janehomes", i, i < 5 ? 40 : 10), url: `https://www.instagram.com/p/own${i}`, posted_at: new Date(Date.now() - (i + 1) * 86_400_000).toISOString() });
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", Array.from({ length: 10 }, (_, i) => own(i)), []);
	reply = () => says({ kinds: [{ name: "Tour with its price", posts: ["1", "2", "3", "4", "5"] }, { name: "Quote card", posts: ["6", "7", "8", "9", "10"] }], built: [] });
	await run(db, MAKER, "study");
	assert.deepEqual([sent.length, sent[0].key, /40 views|\dx/.test(sent[0].prompt)], [1, KEY, false]);
	assert.equal((await shownResearch(db.client, OWN_PAGE, "x")).research, null, "nothing is shown before the plan is made");
	reply = () => answer();
	await run(db, MAKER);
	const prompt = sent.at(-1)?.prompt ?? "";
	assert.match(prompt, /- Tour with its price: theirs 1\.6x, 5 posts, few people saw most of them \(their best\)\\n- Quote card: theirs 0\.4x, 5 posts, few people saw most of them \(their weakest\)/);
	assert.match(prompt, /40 views, 1\.6x, Tour with its price: \\"Tour 0\\"/);
	const report = async () => (await shownResearch(db.client, OWN_PAGE, "x")).research?.report;
	assert.deepEqual([(await report())?.kinds?.map((k) => [k.name, k.next]), (await report())?.todo], [[["Tour with its price", "more"], ["Quote card", "less"]], ["Give the price of the corner flat."]]);
	assert.deepEqual([...new Set((await report())?.ownPosts.map((p) => p.kind))], ["Tour with its price"]);
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual([...new Set((await report())?.ownPosts.map((p) => p.kind))], ["Tour with its price"]);
	// Its words are English: a plan in Spanish is made without.
	await run(db, MAKER, "plan", "Spanish");
	const said = async () => [(await report())?.language, (await report())?.kinds, (await report())?.ownPosts.some((p) => p.kind)];
	assert.deepEqual([await said(), sent.at(-1)?.prompt.includes("Tour with its price")], [["Spanish", [], false], false]);
	// Newer posts do not bring the English names back.
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual(await said(), ["Spanish", [], false]);
});

test("a market is searched on the keys of whoever presses the button, and what is found is there for the plan", async () => {
	const db = world();
	db.tables.industry_post_searches = [];
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	await saveProviderConnection(db.client, MAKER, "apify", { apiKey: APIFY_KEY }, { accountId: "z" });
	const keys: string[] = [];
	withApify((_, url, key) => (keys.push(key), url.includes("youtube") ? [{ id: "v", url: "https://www.youtube.com/watch?v=v", title: "What $1M buys", date: new Date().toISOString(), viewCount: 50_000, channelName: "Jo Homes", channelUrl: "https://www.youtube.com/@johomes", input: "homes for sale" }] : []));
	const answers = [{ phrases: ["homes for sale"] }, { sellers: [{ id: "1", about: "Tours", style: "", city: "", state: "", country: "" }], kinds: [] }];
	reply = () => says(answers.shift());
	await run(db, MAKER, "search");
	assert.deepEqual([[...new Set(keys)], [...new Set(sent.map((s) => s.key))], sent.length], [[APIFY_KEY], [KEY], 2]);
	assert.deepEqual(db.tables.industry_accounts.map((a) => a.handle), ["nychomes", "janehomes", "johomes"]);
	assert.ok(!sent.some((s) => [MAKER, OWN_PAGE, "homes.com", "janehomes"].some((inside) => s.prompt.includes(inside))));
	assert.ok(db.tables.industry_post_searches[0].finished_at);
});

test("the site reads a plan's posts once for somebody without an Apify key, where its owner turned that on", async () => {
	const db = world({ free_plans_on: true, sealed_apify_key: seal("site-ai", "apify", "apify_api_site_0123456789abcdefghij"), first_readings_on: true, first_readings_limit: 100 });
	await typed(db);
	const state = (who: string | null) => researchState(db.client, who, OWN_PAGE);
	assert.deepEqual(await Promise.all([MAKER, EDITOR, null].map(async (who) => (await state(who)).firstReading)), [true, false, false]);
	assert.deepEqual([(await state(MAKER)).usd, (await state(MAKER)).hasApify], [0, false]);
	const keys: string[] = [];
	withApify((_, __, key) => (keys.push(key), [5, 5, 5, 40].map((likesCount, i) => ({ id: `${i}`, ownerUsername: "janehomes", url: `https://www.instagram.com/p/${i}`, timestamp: new Date().toISOString(), likesCount }))));
	assert.deepEqual(await run(db, MAKER, "posts"), []);
	assert.deepEqual([keys, (plan(db).posts as unknown[]).length, (await state(MAKER)).firstReading], [["apify_api_site_0123456789abcdefghij"], 4, false]);
	await run(db, MAKER, "market");
	assert.equal(keys.length, 1, "it reads nobody else's");
	// Not for a plan with no profile Apify reads.
	db.tables.provider_usage = [];
	await changeResearch(db.client, OWN_PAGE, { accounts: ["https://www.linkedin.com/in/jane"] });
	assert.equal((await state(MAKER)).firstReading, false);
});

test("a plan steers the pipelines of its own people, what the client approved first and never what they turned down", async () => {
	const db = world();
	await typed(db, CLIENT_PAGE);
	await saveOwnKey(db.client, EDITOR, "anthropic", KEY);
	reply = () => answer();
	await run(db, EDITOR, "plan", "English", CLIENT_PAGE);
	const entry = (id: string, title: string, post_status: string) => ({ id, page_kind: "promotion", page_id: CLIENT_PAGE, page_key: "jane-homes", entry_type: "content", parent_id: null, position: 0, status: "shown", author_user_id: null, author_name: "", created_at: "2026-12-29T00:00:00Z", block: { is_post: true, title, body: "", post_status } });
	db.tables.page_entries = [entry("e1", "Turned down", "rejected"), entry("e2", "Said yes to", "approved"), entry("e3", "Waiting", "pending")];
	assert.deepEqual((await ideasOnPage(db.client, CLIENT_PAGE)).map((i) => [i.opening, i.vote]), [["Said yes to", 1], ["Waiting", 0], ["What $900k buys here", 0], ["Turned down", -1]]);
	const choice = { where: "account", listId: pageSteerId(CLIENT_PAGE) };
	const line = await accountSteerLine(db.client, MAKER, choice);
	assert.match(line, /^For first-time buyers\. Openings to look for: "Said yes to"/);
	assert.ok(!line.includes("Turned down"));
	assert.equal(await accountSteerLine(db.client, VIEWER, choice), line);
	assert.equal(await accountSteerLine(db.client, OTHER, choice), "");
	assert.equal(await accountSteerLine(db.client, MAKER, { where: "account", listId: planSteerId(OTHER) }), "");
	assert.equal(planOfPage(null, []), null);
});

test("the packages at the foot are what the site's owner shows there and sells now", async () => {
	const db = world();
	const product = (id: string, name: string, more: Record<string, unknown>) => ({ id, name, summary: "", amount: 500, setup_fee: null, billing: "monthly", unlocks: [], on_sale: true, on_client_plans: true, position: 0, link_name: null, ...more });
	db.tables.access_products = [product(OTHER, "Posting", { setup_fee: 500 }), product(MAKER, "Hidden", { on_sale: false }), product(EDITOR, "Elsewhere", { on_client_plans: false })];
	const packages = await planPackages(db.client);
	assert.deepEqual(packages.map((p) => [p.name, p.monthly, p.setupFee]), [["Posting", true, "500.00"]]);
});

test("every kind of video has fixed words for how the app helps, and a package may open nothing", () => {
	for (const format of ["", ...FORMAT_IDS] as const) assert.ok(HELPS.includes(helpFor(format)));
	checkProductShape({ unlocks: [], cloud_credits: 0, billing: "monthly", service: true });
	assert.throws(() => checkProductShape({ unlocks: [], cloud_credits: 0, billing: "monthly" }), AccessInputError);
});

test("the starter page is valid, sells nobody's plans, and takes the client's name", () => {
	const t = (key: string, values?: Record<string, string>) => String(key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], messages.page)).replace(/\{(\w+)\}/g, (all, k: string) => values?.[k] ?? all);
	const seed = clientPlanSeed(t);
	const saved = sanitizePageBlocks(SITE_KIND, seed);
	assert.deepEqual(saved.map((b) => b.type), seed.map((b) => b.type));
	assert.deepEqual(saved.find((b) => b.type === "packages")?.props.items, []);
	assert.ok(!/\$\d|\/buy\//.test(JSON.stringify(saved)));
	assert.equal(fillWords(saved, { name: "Jane Homes", date: "today" })[0].props.headline, "Content plan for Jane Homes");
	const was = publicSite();
	setPublicSite({ ...was, name: "Reel Works" });
	assert.ok(JSON.stringify(clientPlanSeed(t)).includes("how Reel Works helps") && !JSON.stringify(clientPlanSeed(t)).includes("Action Editor"));
	setPublicSite(was);
	assert.equal(sitePathProblem(CLIENT_PLAN_PATH), null);
	assert.deepEqual([openSitePath("press"), openSitePath(CLIENT_PLAN_PATH)], ["/press", `/plan/${CLIENT_PLAN_SAMPLE_TOKEN}`]);
	assert.ok(sitePathProblem("plan/more") && sitePathProblem("guest"));
});

const near = (value: number, expected: number) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} is not ${expected}`);
const INPUT: EstimateInput = { posts: 3, accounts: 2, newPlaces: 10, views: 1000, newViews: 100, ads: 600, cpm: 20, click: 1, buy: 2, order: 40, lead: 10, sale: 50, value: 200, perLead: 15, perThousand: 1.5, join: 5, emails: 8, perEmail: 0.02 };

test("the estimate: posts in each place, a share at each step, and what each way of earning brings in", () => {
	const e = estimateMonth(INPUT);
	near(e.posts, 13 * 12);
	// 13 posts a month on 2 accounts at 1,000 views and 10 new places at 100, and $600 of ads at $20 a thousand.
	near(e.views, 39_000 + 30_000);
	near(e.visits, 690);
	near(e.orders, 13.8);
	near(e.leads, 69);
	near(e.sales, 34.5);
	near(e.subscribers, 34.5);
	near(e.income.products, 552);
	near(e.income.services, 6900);
	near(e.income.leads, 1035);
	near(e.income.views, 58.5);
	near(e.income.newsletter, 5.52);
	// Views that were bought pay nothing.
	near(estimateMonth({ ...INPUT, posts: 0 }).income.views, 0);
	const none = estimateMonth({ ...INPUT, ads: 100, cpm: 0, posts: Number.NaN, click: 400 });
	assert.deepEqual([none.posts, none.views, none.visits, Object.values(none.income).every((v) => v === 0)], [0, 0, 0, true]);
});

test("the calculator opens with the ways of the plan's goals, else those with a price", () => {
	const free = Object.fromEntries(WAYS.flatMap((w) => WAY_RATES[w].rates.map((r) => [r, 0]))) as unknown as EstimateInput;
	assert.deepEqual(firstWays(["sell-products", "monetize-social"], free), ["products", "views", "newsletter"]);
	assert.deepEqual(firstWays(["grow-following"], { ...free, perLead: 20 }), ["leads"]);
	assert.deepEqual([firstWays([], free), firstWays([], INPUT)], [["services"], [...WAYS]]);
});

test("a business's usual views are the middle of what its ranked posts are compared with", () => {
	const p = (views: number | null, times: number | null) => ({ platform: "", account: "", url: "", text: "", postedAt: "", views, times }) as never;
	assert.equal(usualViews([p(100, 2), p(900, 3), p(80, 1), p(null, null)]), 80);
	assert.equal(usualViews([]), null);
});
