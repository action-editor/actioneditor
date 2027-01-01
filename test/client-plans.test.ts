/**
 * The research of a plan page: on the Claude key of whoever presses the button, on the site's for its owner,
 * and once for free for an account that said yes to the newsletter; what a page shows of it, what it steers,
 * and the calculator beside it.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createTranslator } from "use-intl";
import { GET as getResearch } from "../app/api/plan/[planId]/research/route";
import { askTheWeb } from "../integrations/anthropic/web-research";
import { AccessInputError, checkProductShape } from "../lib/access/types";
import { ResearchRefused } from "../lib/business/client";
import { addressesIn, type ClientReport, type ClientStep, HELPS, helpFor, needsDirection, pageSteerId, planOfPage, type ResearchState, stepsFor, usualViews } from "../lib/business/client-plan";
import { changeResearch, claudeFor, freshenReport, ideasOnPage, keepPosts, planNews, planPackages, researchState, runResearchStep, shownResearch, sortAddresses, startFromProfiles } from "../lib/business/client-plan-store";
import { saysThere } from "../lib/business/answers";
import { mixed } from "../lib/business/questions";
import { addToPlan, makeResearch } from "../lib/business/run-research";
import { planSteerId } from "../lib/business/plan";
import { saveProviderConnection } from "../lib/credentials/provider-credentials";
import { seal } from "../lib/credentials/seal";
import { LOCALES, type Locale } from "../lib/i18n/locales";
import messages from "../lib/i18n/messages/en/clientPlans.json";
import { searchedCost } from "../lib/business/post-numbers";
import { FORMAT_IDS } from "../lib/inspiration/format-taxonomy";
import { accountSteerLine } from "../lib/inspiration/libraries";
import { saveOwnKey } from "../lib/llm/own-keys";
import { clientPlanSeed, fillWords } from "../lib/pages/client-plan-seed";
import { adViews, type EstimateInput, estimateMonth, firstWays, postSum, postsNow, together, WAY_RATES, WAYS } from "../lib/pages/estimate";
import { SITE_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { textParts } from "../lib/pages/links";
import { PLAN_STAGES } from "../lib/pages/plan-stage";
import { layoutStage, openSitePath, PLAN_LAYOUT_PATHS, sampleStage, sitePathProblem } from "../lib/pages/site-paths";
import { publicSite, setPublicSite } from "../lib/site/public-site";
import { apify, MONTH_ENDS } from "./helpers/fake-apify";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, EDITOR, MAKER, OPEN_PAGE, OTHER, OTHERS_PAGE, OWN_PAGE, OWNER, planWorld, useSite, VIEWER } from "./helpers/plan-world";

const SITE_KEY = "sk-ant-site-0123456789abcdefghij";
const KEY = "sk-ant-own-0123456789abcdefghij";
let sent: Array<{ key: string; prompt: string }> = [];
/** What a route's own database client is answered from; nothing else asks for it over the web. */
let served: FakeTables | null = null;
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
	served = null;
	restore = useSite(
		() => {
			if (!served) throw new Error("asked over the web");
			return served;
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
		{ type: "text", text: JSON.stringify({ summary: "Film tours.", audience: "first-time buyers", reviews: [{ url: "https://homes.com", there: "Listings.", works: "", better: "Add a contact line." }], watch: [{ id: "1", why: "Study the openings." }], ideas: [{ opening, style: "Tour", format: "pov", platform: "instagram", why: "Tours lead.", source_url: "" }], rules: [], todo: ["Give the price  of the corner flat.", ""], posts: [] }) },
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
	for (const [change, problem] of [[{ industry: "made-up" }, "industry"], [{ area: "atlantis" }, "area"]] as const) await assert.rejects(changeResearch(db.client, OWN_PAGE, change), new RegExp(problem));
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
	// Other pages typed before the pipeline had a profile stay beside it.
	await changeResearch(db.client, OPEN_PAGE, { accounts: ["https://reviews.example.com/jane?id=7"] });
	await startFromProfiles(db.client, OPEN_PAGE, ["https://www.instagram.com/another"]);
	const { accounts, pages } = await researchState(db.client, MAKER, OPEN_PAGE);
	assert.deepEqual([accounts.map((a) => a.handle), pages], [["another"], ["https://reviews.example.com/jane?id=7"]]);
});

test("addresses are read from a box line by line, and a place on a map stays whole", () => {
	const map = "https://www.google.com/maps/place/Jane+Homes,+LLC/@40.7201,-73.9812,17z/data=!3m1!4b1";
	assert.deepEqual(addressesIn(`${map}\n\n instagram.com/janehomes, tiktok.com/@janehomes,https://homes.com/reviews,youtube.com/@jane,\n`), [map, "instagram.com/janehomes", "tiktok.com/@janehomes", "https://homes.com/reviews", "youtube.com/@jane"]);
	assert.deepEqual(addressesIn(" \n,"), []);
	const { pages, refused } = sortAddresses([map, "https://www.google.com/search?q=jane+homes+reviews", "https://homes.com/search/"]);
	assert.deepEqual([pages, refused], [[map], ["https://www.google.com/search?q=jane+homes+reviews", "https://homes.com/search/"]], "a search is no page of theirs");
});

test("an address that is no page is named, and keeps nothing else from being saved", async () => {
	const [insta, reviews, episodes] = ["https://www.instagram.com/janehomes", "https://reviews.example.com/jane?id=7", "https://www.youtube.com/playlist?list=PL1"];
	const sorted = sortAddresses([` ${insta} `, "", reviews, "https://www.instagram.com/p/9", "janehomes", episodes, insta, "http://localhost:3000/x", reviews]);
	assert.deepEqual([sorted.accounts.map((a) => a.profileUrl), sorted.pages, sorted.refused], [[insta], [reviews, episodes], ["https://www.instagram.com/p/9", "janehomes", "http://localhost:3000/x"]]);
	const many = sortAddresses([...Array.from({ length: 9 }, (_, i) => `https://www.tiktok.com/@jane${i}`), ...Array.from({ length: 6 }, (_, i) => `https://reviews.example.com/${i}`)]);
	assert.deepEqual([many.accounts.length, many.pages.length, many.refused], [8, 4, ["https://www.tiktok.com/@jane8", "https://reviews.example.com/4", "https://reviews.example.com/5"]]);

	const db = world();
	await typed(db);
	const refused = await changeResearch(db.client, OWN_PAGE, { website: "not a site", accounts: [insta, reviews, "janehomes"], goals: ["get-leads"] });
	assert.deepEqual(refused, { website: true, accounts: ["janehomes"] });
	const state = async () => researchState(db.client, MAKER, OWN_PAGE);
	assert.deepEqual([(await state()).website, (await state()).accounts.map((a) => a.handle), (await state()).pages, (await state()).goals], ["https://homes.com", ["janehomes"], [reviews], ["get-leads"]]);
	assert.deepEqual(await changeResearch(db.client, OWN_PAGE, { website: "homes.com" }), { website: false, accounts: [] });
	assert.deepEqual((await state()).pages, [reviews], "what is not in a change stays");
	// The other pages are read for what the business is about and for the plan, and are not taken for its own site.
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	reply = () => found(["Selling homes", "real-estate"]);
	await run(db, MAKER, "business");
	assert.ok(sent.at(-1)?.prompt.includes(reviews));
	reply = () => answer();
	await run(db, MAKER);
	assert.match(sent.at(-1)?.prompt ?? "", /Other pages that tell of it[^"]*\\nhttps:\/\/reviews\.example\.com\/jane\?id=7/);
	const report = (await shownResearch(db.client, OWN_PAGE, "x")).research?.report;
	assert.deepEqual(report?.reviews.map((r) => [r.url, r.read]), [["https://homes.com", true], [insta, false], [reviews, false]]);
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

test("a plan made before shows no number that another page than the post's own gave, in its page or an email, and keeps the rest", async () => {
	const db = world();
	await typed(db);
	reply = () => answer();
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	await run(db, MAKER);
	const stored = plan(db).report as { marketPosts: unknown[]; summary: string };
	const url = (n: number) => `https://www.tiktok.com/@nychomes/video/${n}`;
	const post = (n: number, sourceUrl: string) => ({ accountId: "a1", account: "nychomes", platform: "tiktok", url: url(n), text: `Tour ${n}`, postedAt: null, views: null, likes: 6581, comments: 701, shares: null, times: null, sourceUrl });
	stored.marketPosts = [post(1, "https://www.tiktok.com/discover/homes"), post(2, url(2)), post(3, "")];
	const report = (await shownResearch(db.client, OWN_PAGE, "x")).research?.report;
	assert.deepEqual([report?.marketPosts.map((p) => p.url), report?.summary, report?.ideas.length], [[url(2), url(3)], stored.summary, 1]);
	stored.marketPosts = [post(1, "https://www.tiktok.com/discover/homes")];
	assert.equal((await planNews(db.client, OWN_PAGE, { date: "2026-12-29", week: "2026-12-28", weekday: 2 } as never)).post, null);
	// What is stored stays as it was.
	assert.equal(stored.marketPosts.length, 1);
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

test("whoever works with the business is not shown as others in its market, also when posts are read again", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	// The same person on another network goes too.
	db.tables.industry_accounts = [account("a1", "nychomes"), account("a2", "janehomes"), { ...account("a3", "nychomes"), platform: "tiktok" }, account("a4", "lahomes")];
	db.tables.industry_posts = ["a1", "a3", "a4"].flatMap((id) => [1, 1, 1, 9000].map((views, i) => post(id, i, views)));
	const market = async () => (await shownResearch(db.client, OWN_PAGE, "x")).research?.report.marketPosts.map((p) => p.url);
	reply = () => withUses({ colleagues: ["1"], watch: [{ id: "1", why: "On the team" }, { id: "2", why: "Tours" }] });
	await run(db, MAKER);
	const { report } = (await shownResearch(db.client, OWN_PAGE, "x")).research ?? {};
	assert.deepEqual([report?.colleagues, report?.watch?.map((w) => w.name), await market()], [["a1", "a3"], ["lahomes"], ["https://www.instagram.com/p/a43"]]);
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual(await market(), ["https://www.instagram.com/p/a43"]);
});

test("a plan made before gets the ways to use the app beside what is in it, which stays word for word", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	reply = () => answer();
	await run(db, MAKER);
	// As it was kept before there were any, with a word somebody corrected since.
	const { ways: _, recordings: __, campaigns: ___, pace: ____, ...old } = plan(db).report as ClientReport;
	const before = { ...old, summary: "Corrected by hand." };
	Object.assign(plan(db), { report: before });
	const madeAt = plan(db).made_at;
	const adds = async (who = MAKER) => (await researchState(db.client, who, OWN_PAGE)).adds;
	assert.deepEqual([await adds(), (await researchState(db.client, null, OWN_PAGE)).adds], [["ways", "questions"], []]);
	db.tables.clip_campaigns = [campaign("c1", "Tools for new homes")];
	db.tables.clip_campaign_fits = [];
	reply = () => {
		// The first question looks through the campaigns, the second is about this business alone.
		if (!sent.at(-1)?.prompt.includes("Corrected by hand.")) return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ fits: [{ page: "1", campaigns: ["1"] }] }) }], usage: { input_tokens: 9, output_tokens: 9 } };
		// Corrected again while Claude looks: that is what is kept.
		(plan(db).report as ClientReport).audience = "people who move";
		return withUses({ ways: [{ way: "campaigns", why: "It pays." }], campaigns: [{ number: "1", why: "They furnish." }], recordings: [], summary: "Written again." });
	};
	const steps: string[] = [];
	for (const step of ["campaigns", "ways"] as const) steps.push(...(await run(db, MAKER, step)));
	const now = plan(db).report as ClientReport;
	const { ways, recordings, campaigns, pace, waysAt, ...rest } = now;
	assert.deepEqual([rest, plan(db).made_at, steps], [{ ...before, audience: "people who move" }, madeAt, []]);
	assert.deepEqual([ways?.map((w) => w.way), recordings, campaigns, pace, Boolean(waysAt)], [["campaigns", "create"], [], [{ id: "c1", why: "They furnish." }], null, true]);
	const asked = sent.at(-1)?.prompt ?? "";
	assert.ok(asked.includes("Tools for new homes") && asked.includes("What $900k buys here") && !asked.includes("ideas: ten videos"));
	// There is more to add when newer campaigns come, and for no other reason.
	assert.deepEqual(await adds(), ["questions"]);
	db.tables.clip_campaigns.push(campaign("c2", "Paint", { added_at: new Date(Date.now() + 1000).toISOString() }));
	assert.deepEqual(await adds(), ["ways", "questions"]);
	// Nothing is added to a plan that is not there, nor on the one analysis the site gives.
	Object.assign(plan(db), { report: null, made_at: null });
	for (const step of ["ways", "questions"] as const) await run(db, MAKER, step);
	assert.equal(plan(db).report, null);
	assert.deepEqual(await adds(), []);
});

const FORUM = "https://forum.example/first-homes";
/** A video that answers what people ask on a page, as Claude says it. */
const asks = (question: string, url = FORUM, more: Record<string, unknown> = {}) => ({ url, words: question, question, where: "First Homes Forum", opening: `“${question} Here is how.”`, style: "Talk to camera", format: "pov", platform: "instagram", why: "It comes up again and again.", facts: "A survey takes a week.", ...more });
/** Its answer. `found`: the pages its searches gave, with their titles; `opened`: those it read, with their text. */
const answers = (ideas: unknown[], found: Record<string, string> = { [FORUM]: "What does a survey cost? | First Homes" }, opened: Record<string, string> = {}) => ({
	...says({}),
	content: [
		{ type: "web_search_tool_result", content: Object.entries(found).map(([url, title]) => ({ type: "web_search_result", url, title, encrypted_content: "c2VhbGVk", page_age: "May 2, 2026" })) },
		...Object.entries(opened).map(([url, data]) => ({ type: "web_fetch_tool_result", content: { type: "web_fetch_result", url, content: { type: "document", title: "First Homes", source: { type: "text", media_type: "text/plain", data } } } })),
		...says({ ideas }).content,
	],
});

test("what people ask becomes ideas among the plan's own, once, each from a page Claude saw, and nothing else in it changes", async () => {
	const db = world({ free_plans_on: true });
	await typed(db);
	reply = () => answer();
	await run(db, MAKER);
	const before = plan(db).report as ClientReport;
	const said = [
		// Its page was opened, so what it counts may be said. They are not on TikTok.
		asks("What does a survey cost?", FORUM, { why: "214 people answered.", platform: "tiktok" }),
		asks("Can I buy with 5% down?", `${FORUM}/2`, { why: "90 people answered." }),
		asks("Never seen", "https://unseen.example"),
		asks("On their own page", "https://www.homes.com/club"),
		asks(""),
		asks("Had already", FORUM, { opening: "What $900k buys here" }),
		asks("What does a survey cost?", `${FORUM}/2`),
		asks("Is a fixer worth it?", FORUM, { where: "", facts: "" }),
		asks("A third from one page"),
		// Asked on the second page, and said to be on the third.
		asks("Is a fixer worth it at all?", `${FORUM}/3`, { opening: "Fixers, honestly.", why: "Many on this forum ask it.", words: "can i buy with 5% down" }),
	];
	sent = [];
	reply = () => {
		// Corrected while Claude looks: that is what is kept.
		(plan(db).report as ClientReport).audience = "people who move";
		return answers(said, { [FORUM]: "First Homes", [`${FORUM}/2`]: "Can I buy with 5% down?", [`${FORUM}/3`]: "Hello from a new member", "https://www.homes.com/club": "On their own page" }, { [FORUM]: "Welcome.\n\nWhat does a survey cost? We have no idea.\nIs a fixer **worth it**?" });
	};
	const offered = async (who = MAKER) => {
		const { adds, addsFree } = await researchState(db.client, who, OWN_PAGE);
		return { adds, addsFree };
	};
	assert.deepEqual([await offered(), await offered(EDITOR)], [{ adds: ["questions"], addsFree: true }, { adds: [], addsFree: false }], "to whom the site gave the plan, and to nobody without a key");
	// What was called free stays free, also for somebody with a key of their own. The ways would be on that key.
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const { ways: _, ...older } = before;
	Object.assign(plan(db), { report: older });
	assert.deepEqual(await offered(), { adds: ["ways", "questions"], addsFree: false });
	Object.assign(plan(db), { report: before });
	assert.deepEqual(await offered(), { adds: ["questions"], addsFree: true });
	await run(db, MAKER, "questions");
	assert.deepEqual([sent.map((s) => s.key), db.tables.provider_usage.map((r) => r.capability)], [[SITE_KEY], ["free_plan", "free_plan"]]);
	assert.ok(sent[0].prompt.includes("Film tours.") && sent[0].prompt.includes("What $900k buys here"));
	const { ideas, questionsAt, ...rest } = plan(db).report as ClientReport;
	const { ideas: own, ...others } = before;
	assert.deepEqual([Boolean(questionsAt), rest], [true, { ...others, audience: "people who move" }]);
	const idea = { style: "Talk to camera", format: "pov", platform: "instagram", facts: "A survey takes a week." };
	const { facts: __, ...bare } = idea;
	assert.deepEqual(ideas, [
		own[0],
		{ ...idea, opening: "What does a survey cost? Here is how.", platform: "", why: "214 people answered.", sourceUrl: FORUM, asked: { question: "What does a survey cost?", where: "First Homes Forum" } },
		{ ...idea, opening: "Can I buy with 5% down? Here is how.", why: "", sourceUrl: `${FORUM}/2`, asked: { question: "Can I buy with 5% down?", where: "First Homes Forum" } },
		{ ...bare, opening: "Is a fixer worth it? Here is how.", why: "It comes up again and again.", sourceUrl: FORUM, asked: { question: "Is a fixer worth it?", where: "forum.example" } },
		{ ...idea, opening: "Fixers, honestly.", why: "", sourceUrl: "" },
	]);
	// They are ideas like the others, on the page and for whoever votes on them or makes their videos.
	assert.deepEqual((await ideasOnPage(db.client, OWN_PAGE)).map((i) => i.opening), ideas.map((i) => i.opening));
	// Looked for once, so a free plan cannot ask again and again. None found is an answer too.
	await run(db, MAKER, "questions");
	assert.equal(sent.length, 1);
	Object.assign(plan(db), { report: before });
	reply = () => answers([]);
	await run(db, MAKER, "questions");
	assert.deepEqual([sent.length, (plan(db).report as ClientReport).ideas, (await offered()).adds], [2, own, []]);
	await run(db, MAKER, "questions");
	assert.equal(sent.length, 2);
	// No idea is for a network their profile is gone from.
	const { prompt } = sent[1];
	assert.ok(prompt.includes("one of instagram: the networks they are on"));
	const { url: profile } = before.reviews.find((r) => r.url.includes("instagram.com")) ?? { url: "" };
	assert.notEqual(profile, "");
	Object.assign(plan(db), { report: { ...before, reviews: before.reviews.map((r) => (r.url === profile ? { ...r, state: "gone" } : r)) } });
	await run(db, MAKER, "questions");
	assert.ok(!sent[2].prompt.includes("one of instagram: the networks they are on"));
	// A plan they made themselves since is on their own key.
	Object.assign(plan(db), { report: before, made_at: new Date(Date.now() + 3_600_000).toISOString() });
	await run(db, MAKER, "questions");
	assert.equal(sent.at(-1)?.key, KEY);
	sent = [];
	// Somebody the site gave no plan needs a key of their own.
	await typed(db, OTHERS_PAGE);
	Object.assign(plan(db, OTHERS_PAGE), { report: before, made_at: new Date().toISOString() });
	await assert.rejects(run(db, OTHER, "questions", "English", OTHERS_PAGE));
	await saveOwnKey(db.client, OTHER, "anthropic", KEY);
	await run(db, OTHER, "questions", "English", OTHERS_PAGE);
	assert.deepEqual(sent.map((s) => s.key), [KEY]);
});

test("what people ask is told with its page only where that page's title, address or opened text says it, word for word", async () => {
	// As Anthropic gives pages: a search's own text of one is sealed, and a PDF comes as its file.
	const found = [
		{ type: "web_search_result", url: "https://forum.example/t/1", title: "Mes semis s’étiolent : pourquoi ? - Le forum", encrypted_content: "V2h5IGFyZSBteSBzZWVkbGluZ3MgbGVnZ3k" },
		{ type: "web_search_result", url: "http://www.forum.example/t/2/", title: "LVL 1 member" },
		{ type: "web_search_result", url: "https://forum.example/t/4", title: "苗が徒長するのはなぜですか？" },
		// A search often gives the site's name alone for a title, and the thread's own in the address.
		{ type: "web_search_result", url: "https://forum.example/t/5-how-much-light-do-seedlings-need", title: "forum.example" },
	];
	const file = { type: "web_fetch_result", url: "https://forum.example/t/3", content: { type: "document", source: { type: "base64", media_type: "application/pdf", data: "why are my seedlings leggy" } } };
	const page = { type: "web_fetch_result", url: "https://forum.example/t/2", content: { type: "document", title: "LVL 1 member", source: { type: "text", media_type: "text/plain", data: "Hi all!\n\nWhy are my seed-\nlings *so* leggy??  Can’t find out." } } };
	reply = () => ({ ...says({}), content: [{ type: "web_search_tool_result", content: found }, ...[file, page].map((content) => ({ type: "web_fetch_tool_result", content })), { type: "web_fetch_tool_result", content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" } }, ...says({}).content] });
	const { said } = await askTheWeb(KEY, "claude-opus-9", { system: "", prompt: "", schema: {}, maxFetches: 3, maxSearches: 1 }, () => {});
	const at = (n: number | string, words: string) => saysThere(said, `https://forum.example/t/${n}`, words);
	assert.deepEqual([at(1, "mes semis s'étiolent: pourquoi"), at(2, "WHY are my seed-lings so leggy?"), at(2, "leggy? Can't find out"), at(4, "徒長するのはなぜですか"), ...["How much light do seedlings need?", "how-much-light-do-seedlings-need"].map((words) => at("5-how-much-light-do-seedlings-need", words))], [true, true, true, true, true, true]);
	assert.deepEqual(
		// Of another page, sealed, a file's, in other words, and too few to say anything.
		[at(4, "Why are my seed-lings so leggy?"), at(1, "Why are my seedlings leggy"), at(3, "why are my seedlings leggy"), at(2, "Why do my seedlings get leggy?"), at(2, "LVL 1 member"), at(2, ""), at(9, "why are my seed-lings")],
		[false, false, false, false, false, false, false],
	);
});

test("the ideas from what people ask stand between the plan's own, so the first few on a page hold one", () => {
	const own = Array.from({ length: 10 }, (_, i) => String(i + 1));
	assert.equal(mixed(own, [..."abcde"]).join(" "), "1 a 2 3 b 4 5 c 6 7 d 8 9 e 10");
	assert.deepEqual([mixed(own, []), mixed([], ["a", "b"]), mixed(["1"], ["a", "b"])], [own, ["a", "b"], ["1", "a", "b"]]);
});

test("what is added to a plan is asked for by one at a time, about what the plan is about, and takes nothing away that came meanwhile", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	reply = () => found(["Selling homes", "real-estate"], ["Renting", "real-estate"]);
	await run(db, MAKER, "business");
	await changeResearch(db.client, OWN_PAGE, { chosen: ["Selling homes"] });
	reply = () => answer();
	await run(db, MAKER);
	// Picked since, and the plan not made again.
	await changeResearch(db.client, OWN_PAGE, { chosen: ["Renting"] });
	const answered = () => answers([asks("What does a survey cost?")]);
	const report = () => plan(db).report as ClientReport;
	const openings = () => report().ideas.map((i) => i.opening);
	const [empty, had, both] = [report(), openings(), [...openings(), "What does a survey cost? Here is how."]];

	// One that fails keeps nobody from asking again.
	reply = null;
	await assert.rejects(run(db, MAKER, "questions"));
	sent = [];
	reply = answered;
	const pressed = await Promise.allSettled([run(db, MAKER, "questions"), run(db, MAKER, "questions")]);
	assert.deepEqual([pressed.map((r) => r.status).sort(), sent.length, openings()], [["fulfilled", "rejected"], 1, both]);
	assert.match(String((pressed.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /running/);
	assert.ok(sent[0].prompt.includes("Selling homes") && !sent[0].prompt.includes("Renting"));

	// Its posts are read again while the questions are looked for, and they are found while its posts are read.
	const asked = report();
	Object.assign(plan(db), { report: empty });
	const accountsIn = db.client.rpc;
	reply = () => {
		Object.assign(plan(db), { report: { ...report(), postsAt: "2027-01-01T00:00:00Z" } });
		return answered();
	};
	await run(db, MAKER, "questions");
	assert.deepEqual([report().postsAt, openings()], ["2027-01-01T00:00:00Z", both]);
	Object.assign(plan(db), { report: empty });
	db.client.rpc = async (...args: Parameters<typeof accountsIn>) => {
		Object.assign(plan(db), { report: asked });
		return accountsIn(...args);
	};
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual([Boolean(report().postsAt), openings(), report().questionsAt], [true, both, asked.questionsAt]);

	// The plan was made again meanwhile: nothing is put into the new one, and it is not said to be there.
	Object.assign(plan(db), { report: empty });
	reply = () => {
		plan(db).made_at = new Date(Date.now() + 1000).toISOString();
		return answered();
	};
	await assert.rejects(run(db, MAKER, "questions"), /running/);
	assert.deepEqual([openings(), report().questionsAt, plan(db).started_at], [had, undefined, null]);
});

test("a plan is told of the profiles that do not exist, keeps the older posts, and shows the ones its ideas rest on", async () => {
	const db = world();
	await typed(db);
	await changeResearch(db.client, OWN_PAGE, { accounts: ["https://www.instagram.com/janehomes", "https://www.instagram.com/janehomez"] });
	// A day to film by needs a page Claude opened or was given; a post it was told of names none.
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const own = (i: number, days: number) => ({ ...post("instagram:janehomes", i, 5), url: `https://www.instagram.com/p/own${i}`, posted_at: new Date(Date.now() - days * 86_400_000).toISOString() });
	await keepPosts(db.client, OWN_PAGE, "2026-12-21", [own(1, 40)]);
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", [own(2, 1), own(3, 2), own(4, 3), own(5, 4)], { gone: ["instagram:janehomez"], empty: [] });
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
	assert.match(prompt, /- https:\/\/www\.instagram\.com\/janehomez leads to no profile/);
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
	// Saved again it is still known to lead nowhere; an address put right is not.
	await changeResearch(db.client, OWN_PAGE, { accounts: ["https://www.instagram.com/janehomez", "https://www.instagram.com/janehomes2"] });
	assert.deepEqual((plan(db).accounts as Array<{ gone?: true }>).map((a) => a.gone), [true, undefined]);
});

test("only the steps that are left to do are asked for", () => {
	const state = { offered: ["Homes"], hasApify: false, firstReading: false, credit: null, campaigns: false };
	assert.deepEqual(stepsFor({ ...state, offered: [], hasApify: true, campaigns: true }), ["business", "accounts", "posts", "search", "market", "study", "campaigns", "plan", "questions"], "their own posts before the credit goes to others");
	assert.deepEqual(stepsFor(state), ["accounts", "study", "plan", "questions"]);
	assert.deepEqual(stepsFor({ ...state, firstReading: true }), ["accounts", "posts", "study", "plan", "questions"]);
	// Nothing is read with Apify where the person wants none of it, or while there is no credit.
	const credit = { left: 0, enough: false, over: true, until: MONTH_ENDS };
	for (const steps of [stepsFor({ ...state, hasApify: true }, false), stepsFor({ ...state, hasApify: true, credit })]) assert.deepEqual(steps, ["accounts", "study", "plan", "questions"]);
	assert.ok(stepsFor({ ...state, hasApify: true, credit: { ...credit, left: 0.3, over: false } }).includes("posts"), "what is left reads some");
});

test("a plan is made though its campaigns or what people ask could not be looked through, and a key that does not work is told before anything is read with it", async () => {
	const state = { offered: ["Homes"], chosen: [], words: "", hasApify: true, firstReading: false, credit: null, campaigns: true } as unknown as ResearchState;
	const steps: string[] = [];
	const failing = (...bad: ClientStep[]) => {
		steps.length = 0;
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			const { step } = JSON.parse(String(init?.body)) as { step?: ClientStep };
			steps.push(step ?? String(url).split("/").at(-1) ?? "");
			return step && bad.includes(step) ? Response.json({ error: "Claude is busy.", key: true }, { status: 429 }) : Response.json({ ...state, failed: [], drafts: {} });
		}) as typeof fetch;
	};
	failing("study", "campaigns", "questions");
	const on = { made: () => void steps.push("made") };
	const made = await makeResearch("jane-homes", state, "en", on);
	assert.deepEqual([made.skipped, steps.slice(-6)], [["study", "campaigns", "questions"], ["study", "campaigns", "plan", "scripts", "made", "questions"]], "neither the plan nor its scripts wait for what people ask");
	// What they ask added ideas: their scripts are written once the first are, so that none is written twice.
	failing();
	const whole = await makeResearch("jane-homes", state, "en", on);
	assert.deepEqual([await whole.scripts, steps.slice(-5)], [true, ["plan", "scripts", "made", "questions", "scripts"]]);
	failing("campaigns", "plan");
	await assert.rejects(makeResearch("jane-homes", state, "en", on), (err) => err instanceof ResearchRefused && err.key, "the plan's own question says it");
	assert.equal(steps.at(-1), "plan");
	failing("accounts");
	await assert.rejects(makeResearch("jane-homes", state, "en"), (err) => err instanceof ResearchRefused && err.key);
	assert.deepEqual(steps, ["accounts"]);
	// What a plan that is there can be given: the ways are picked from the campaigns, and what was added stays when the next fails.
	const add = (adds: ResearchState["adds"], campaigns = true) => addToPlan("jane-homes", { ...state, adds, campaigns }, "en");
	failing("questions");
	assert.deepEqual([await add(["ways", "questions"]), steps], [{ skipped: ["questions"] }, ["campaigns", "ways", "questions"]]);
	await assert.rejects(add(["questions"]));
	failing("ways");
	await assert.rejects(add(["ways", "questions"], false));
	assert.deepEqual(steps, ["ways"]);
	failing();
	const { skipped, scripts } = await add(["questions"]);
	assert.deepEqual([skipped, await scripts, steps], [[], true, ["questions", "scripts"]]);
});

const APIFY_KEY = "apify_api_0123456789abcdefghij";
/** Apify beside Claude; `read`: what a run finds. `used`: how much of the month's $5 is gone. */
function withApify(read: Parameters<typeof apify>[0], used: number | null = null): void {
	const [claude, runs] = [globalThis.fetch, apify(read, undefined, undefined, used)];
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => (String(input).startsWith("https://api.apify.com/") ? runs : claude)(input, init)) as typeof fetch;
}
const says = (json: unknown) => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(json) }], usage: { input_tokens: 9, output_tokens: 9 } });

test("a plan is told which kinds of post work, and its page shows them, in its own language alone", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const own = (i: number) => ({ ...post("instagram:janehomes", i, i < 5 ? 40 : 10), url: `https://www.instagram.com/p/own${i}`, posted_at: new Date(Date.now() - (i + 1) * 86_400_000).toISOString() });
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", Array.from({ length: 10 }, (_, i) => own(i)));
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

test("a business that stopped posting has its best posts from before on its plan, and newer ones take their place", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const own = (n: number, days: number, views: number) => ({ ...post("instagram:janehomes", n, views), url: `https://www.instagram.com/p/old${n}`, posted_at: new Date(Date.now() - days * 86_400_000).toISOString() });
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", [own(1, 300, 21929), own(2, 400, 10180), own(3, 500, 249)]);
	reply = () => answer();
	await run(db, MAKER);
	const shown = async () => (await shownResearch(db.client, OWN_PAGE, "x")).research?.report.ownPosts.map((p) => [p.views, p.older, p.times]);
	assert.deepEqual(await shown(), [[21929, true, null], [10180, true, null]]);
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual(await shown(), [[21929, true, null], [10180, true, null]]);
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", [own(4, 1, 5000)]);
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual(await shown(), [[5000, undefined, null]]);
});

test("posts read while Claude writes are not lost to the ones it saw on the web, and one failed reading says nothing of a page that had posts", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const read = (n: number) => ({ ...post("instagram:janehomes", n, 9000 * n), url: `https://www.instagram.com/p/read${n}` });
	const seen = "https://www.instagram.com/p/seen1";
	reply = () => {
		Object.assign(plan(db), { posts: [read(1), read(2)] });
		return withUses({ posts: [{ account: "https://www.instagram.com/janehomes", url: seen, text: "Seen", posted_on: "", views: "900", likes: "", comments: "", shares: "" }] }, [seen]);
	};
	await run(db, MAKER);
	assert.deepEqual((plan(db).posts as Array<{ url: string }>).map((p) => p.url), [read(1).url, read(2).url, seen]);
	assert.ok((await shownResearch(db.client, OWN_PAGE, "x")).research?.report.ownPosts.some((p) => p.url === read(2).url), "its page has them too");
	const closed = async () => (plan(db).accounts as Array<{ empty?: true }>).map((a) => a.empty);
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", [], { gone: [], empty: ["instagram:janehomes"] });
	assert.deepEqual(await closed(), [undefined]);
	Object.assign(plan(db), { posts: [] });
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", [], { gone: [], empty: ["instagram:janehomes"] });
	assert.deepEqual(await closed(), [true]);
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

test("what is ticked has its price before it is saved: two subjects can be two markets to search", async () => {
	const db = world();
	db.tables.industry_post_searches = [];
	db.tables.site_industries.push({ id: "moving", label: "Moving services" });
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	await saveProviderConnection(db.client, MAKER, "apify", { apiKey: APIFY_KEY }, { accountId: "z" });
	withApify(() => []);
	const offered = [{ name: "Selling homes", industry: "real-estate", add: null }, { name: "Moving house", industry: "moving", add: null }, { name: "Baking", industry: "", add: "Bakeries" }];
	Object.assign(plan(db), { offered });
	const usd = async (picked?: number[]) => (await researchState(db.client, MAKER, OWN_PAGE, picked)).usd;
	const [none, one, two] = [await usd([]), await usd([0]), await usd([0, 1])];
	near(two - one, searchedCost(2) - searchedCost(1));
	near(one, none);
	// An industry nobody put on the list yet has to be searched too; a number that offers nothing counts for nothing.
	assert.deepEqual([await usd([0, 2]), await usd([2]), await usd([0, 7])], [two, one, one]);
	assert.deepEqual([plan(db).chosen, await usd()], [[], one], "nothing is saved by asking");
	// The page asks for it by the numbers of what is ticked.
	served = db;
	const asked = async (query: string) => ((await ask(getResearch, "GET", { planId: "own-plan" }, MAKER, undefined, { query })).body as { usd?: number }).usd;
	assert.deepEqual([await asked("?chosen=0,1"), await asked("?chosen=0"), await asked("?chosen="), await asked(""), await asked("?chosen=a,-1,0.5")], [two, one, one, one, one]);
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

const campaign = (id: string, title: string, more: Record<string, unknown> = {}) => ({ id, url: `https://clips.example.com/${id}`, title, brand: "Sample Tools", about: `Clips about ${title}`, image_url: "", kinds: ["clipping"], platforms: ["instagram"], topics: ["Business"], pay_model: "views", pay_min: 1, pay_max: 1, budget: 900, budget_left: 500, currency: "USD", apply: false, open: true, ends_on: null, read_at: new Date().toISOString(), added_at: new Date(Date.now() - 86_400_000).toISOString(), hidden: false, ...more });
/** A plan's answer with what a plan page asks for besides. */
const withUses = (uses: Record<string, unknown>, seen: string[] = []) => {
	const said = answer();
	const [pages, text] = said.content as unknown as [{ content: Array<{ url: string }> }, { text: string }];
	pages.content.push(...seen.map((url) => ({ url })));
	text.text = JSON.stringify({ ...JSON.parse(text.text), ...uses });
	return said;
};
const episode = (n: number, more: Record<string, string> = {}) => ({ title: `Episode ${n}`, url: `https://show.example.com/${n}`, minutes: "48", published_on: new Date(Date.now() - n * 7 * 86_400_000).toISOString().slice(0, 10), show: "", about: "What a first flat costs.", ...more });

test("a plan ranks the ways to use the app that there is something to show for, with recordings and campaigns that are there", async () => {
	const db = world();
	db.tables.clip_campaigns = [campaign("c1", "Tools for new homes"), campaign("c2", "A song")];
	db.tables.clip_campaign_fits = [{ industry: "real-estate", area: "world", campaign_ids: ["c1"], started_at: null, finished_at: new Date().toISOString() }];
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	assert.equal((await researchState(db.client, MAKER, OWN_PAGE)).campaigns, false);
	const ways = [{ way: "campaigns", why: "It pays." }, { way: "own", why: "The show is there." }, { way: "made-up", why: "" }];
	const episodes = [1, 2, 3, 4].map((n) => episode(n));
	reply = () => withUses({ ways, campaigns: [{ number: "1", why: "They furnish." }, { number: "7", why: "" }], recordings: [...episodes, episode(1), episode(8), episode(5, { minutes: "3" })] }, [...episodes, episode(5)].map((e) => e.url));
	await run(db, MAKER);
	assert.ok(sent.at(-1)?.prompt.includes("Tools for new homes") && !sent.at(-1)?.prompt.includes("A song"));
	const shown = async () => (await shownResearch(db.client, OWN_PAGE, "x")).research;
	const first = await shown();
	assert.deepEqual(first?.report.ways, [{ way: "campaigns", why: "It pays." }, { way: "own", why: "The show is there." }, { way: "create", why: "" }]);
	// One it was not given a page of, one twice and a short one are left out.
	assert.deepEqual(first?.report.recordings?.map((r) => [r.title, r.minutes]), [1, 2, 3, 4].map((n) => [`Episode ${n}`, 48]));
	assert.deepEqual(first?.campaigns.map((c) => [c.title, c.why, c.payMax, c.takes]), [["Tools for new homes", "They furnish.", 1, ["clips"]]]);
	// Taken off, over, or not read again for two months: it goes from every plan.
	for (const change of [{ hidden: true }, { open: false }, { ends_on: "2026-01-01" }, { read_at: "2026-01-01T00:00:00Z" }]) {
		db.tables.clip_campaigns = [campaign("c1", "Tools for new homes", change)];
		assert.deepEqual((await shown())?.campaigns, [], JSON.stringify(change));
	}
	// Two recordings of last year of somebody who posts nothing are no reason to cut them.
	db.tables.clip_campaign_fits = [];
	reply = () => withUses({ ways, campaigns: [{ number: "1", why: "Nothing was offered." }], recordings: [episode(60), episode(61)] }, [episode(60).url, episode(61).url]);
	await run(db, MAKER);
	const { ways: left, recordings, campaigns } = (await shown())?.report ?? {};
	assert.deepEqual([left?.map((w) => w.way), recordings, campaigns], [["create"], [], []]);
	// A database without the lists makes plans too.
	for (const table of ["clip_campaigns", "clip_campaign_fits"]) db.missing.add(table);
	assert.equal((await researchState(db.client, MAKER, OWN_PAGE)).campaigns, false);
	await run(db, MAKER);
	assert.deepEqual((await shown())?.campaigns, []);
});

test("a plan knows what an order comes to where a page of theirs that was opened now says it, and keeps what it knew", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const made = async (order: Record<string, string>, opened = ["https://www.homes.com/index.php"], step: ClientStep = "plan") => {
		reply = () => {
			const said = withUses({ order });
			return { ...said, content: [...opened.map((url) => ({ type: "web_fetch_tool_result", content: { url } })), ...said.content] };
		};
		await run(db, MAKER, step);
		return (plan(db).report as ClientReport).order;
	};
	const order = { amount: "50.00", currency: "USD", url: "https://homes.com" };
	assert.deepEqual(await made(order), { amount: 50, currency: "USD", url: "https://homes.com" });
	assert.match(sent.at(-1)?.prompt ?? "", /order: what one sale usually brings/);
	// A page a search alone gave, one of somebody else, and what is no price.
	assert.equal(await made(order, ["https://homes.com/about"]), undefined);
	assert.equal(await made({ ...order, url: "https://shop.example/a" }, ["https://shop.example/a"]), undefined);
	for (const wrong of [{ amount: "$50" }, { amount: "1,299" }, { amount: "0" }, { amount: "" }, { currency: "dollars" }, { currency: "" }, { url: "" }, { url: "homes.com" }]) assert.equal(await made({ ...order, ...wrong }), undefined, JSON.stringify(wrong));
	// Another item than the one that was opened, and somebody else's on the marketplace the business sells on.
	const item = (n: number) => `https://homes.com/index.php?item=${n}`;
	assert.equal(await made({ ...order, url: item(2) }, [item(1)]), undefined);
	plan(db).website = "https://market.example/shops/jane/";
	assert.equal(await made({ ...order, url: "https://market.example/items/5" }, ["https://market.example/items/5"]), undefined);
	assert.equal((await made({ ...order, url: "https://market.example/shops/jane/shirts" }, ["https://market.example/shops/jane/shirts"]))?.amount, 50);
	plan(db).website = "https://homes.com";
	// Adding the ways to a plan finds one too, and one that finds none leaves what is there.
	const added = (said: Record<string, string>) => {
		delete (plan(db).report as ClientReport).ways;
		return made(said, undefined, "ways");
	};
	assert.equal((await added({ ...order, amount: "49.9" }))?.amount, 49.9);
	assert.equal((await added({ amount: "", currency: "", url: "" }))?.amount, 49.9);
});

test("an idea is for a network the business is on, and what its video may state is kept with it", async () => {
	const db = world();
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const idea = { opening: "What does a first home cost here?", style: "Tour", format: "pov", platform: "tiktok", why: "", source_url: "", facts: "Two bedrooms, on offer at $410,000." };
	reply = () => withUses({ ideas: [idea, { ...idea, opening: "Same street, two prices", platform: "instagram", facts: "" }] });
	await run(db, MAKER);
	assert.ok(sent.at(-1)?.prompt.includes("where it fits best, one of instagram: the networks they are on"));
	const ideas = (await shownResearch(db.client, OWN_PAGE, "x")).research?.report.ideas;
	assert.deepEqual(ideas?.map((i) => [i.platform, i.facts]), [["", idea.facts], ["instagram", undefined]]);
});

test("a plan says of its pages which a visitor finds nothing on, or nothing new, and stops when they are put right", async () => {
	const db = world();
	await typed(db);
	const pages = ["janehomes", "locked", "nobody"].map((handle) => `https://www.instagram.com/${handle}`);
	await changeResearch(db.client, OWN_PAGE, { accounts: [...pages, "https://www.linkedin.com/in/jane"] });
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", [{ ...post("instagram:janehomes", 1, 5), posted_at: old }], { gone: ["instagram:nobody"], empty: ["instagram:locked"] });
	reply = () => answer();
	await run(db, MAKER);
	const prompt = sent.at(-1)?.prompt ?? "";
	for (const said of [`janehomes has nothing newer than ${old.slice(0, 10)}`, "nobody leads to no profile", "locked showed nothing"]) assert.ok(prompt.includes(said), said);
	const states = async () => (await shownResearch(db.client, OWN_PAGE, "x")).research?.report.reviews.map((r) => [r.url.split("/").pop(), r.state, r.lastPostOn]);
	assert.deepEqual(await states(), [["homes.com", undefined, undefined], ["janehomes", "quiet", old.slice(0, 10)], ["locked", "closed", undefined], ["nobody", "gone", undefined], ["jane", undefined, undefined]]);
	// Open again, and posting: the plan that is there says so without being made again.
	await keepPosts(db.client, OWN_PAGE, "2026-12-28", ["janehomes", "locked"].map((handle, i) => ({ ...post(`instagram:${handle}`, i + 2, 5), url: `https://www.instagram.com/p/${handle}` })));
	await freshenReport(db.client, MAKER, OWN_PAGE);
	assert.deepEqual((await states())?.map(([, state]) => state), [undefined, undefined, undefined, "gone", undefined]);
	assert.deepEqual((await shownResearch(db.client, OWN_PAGE, "x")).research?.report.pace, { posts: 1, accounts: 2 });
});

test("a plan is made without Apify where the person says so or the credit is used up, and who was not read is said", async () => {
	const db = world();
	db.tables.industry_post_searches = [];
	await typed(db);
	await saveOwnKey(db.client, MAKER, "anthropic", KEY);
	await saveProviderConnection(db.client, MAKER, "apify", { apiKey: APIFY_KEY }, { accountId: "z" });
	let runs = 0;
	const before = globalThis.fetch;
	const spent = (used: number | null) => {
		globalThis.fetch = before;
		withApify(() => {
			runs++;
			return new Response("{}", { status: 402 });
		}, used);
	};
	const credit = async () => (await researchState(db.client, MAKER, OWN_PAGE)).credit;
	const until = "2027-01-25T00:00:00.999Z";
	spent(5.09);
	assert.deepEqual(await credit(), { left: 0, enough: false, over: true, until });
	spent(4.9);
	assert.deepEqual([(await credit())?.enough, (await credit())?.over, Math.round(((await credit())?.left ?? 0) * 10)], [false, false, 1]);
	spent(0);
	assert.deepEqual([(await credit())?.enough, (await credit())?.over], [true, false]);
	// Of a key somebody shared, only its owner is told how much is left.
	db.tables.user_key_shares = [{ id: "share", owner_id: MAKER, user_id: EDITOR, provider: "apify", in_use: true }];
	assert.deepEqual([(await researchState(db.client, EDITOR, OWN_PAGE)).credit, runs], [{ left: null, enough: true, over: false, until }, 0]);
	// The videos of the market are listened to with Apify too: not where it is not wanted.
	db.tables.industry_posts = [10, 10, 10, 9000].map((views, i) => ({ ...post("a1", i, views), url: `https://www.instagram.com/reel/${i}` }));
	reply = () => says({ kinds: [], built: [] });
	await runResearchStep(db.client, MAKER, OWN_PAGE, "study", "English", false);
	assert.equal(runs, 0);
	reply = () => answer();
	await run(db, MAKER);
	assert.equal(runs, 0);
	assert.ok((await shownResearch(db.client, OWN_PAGE, "x")).research);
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
	assert.deepEqual(packages.map((p) => [p.name, p.monthly, p.setupFee, p.listed]), [["Posting", true, "500.00", true], ["Elsewhere", true, null, false]]);
});

test("every kind of video has fixed words for how the app helps, and a package may open nothing", () => {
	for (const format of ["", ...FORMAT_IDS] as const) assert.ok(HELPS.includes(helpFor(format)));
	checkProductShape({ unlocks: [], cloud_credits: 0, billing: "monthly", service: true });
	assert.throws(() => checkProductShape({ unlocks: [], cloud_credits: 0, billing: "monthly" }), AccessInputError);
});

test("the starter pages are valid, sell nobody's plans, and take the client's name", () => {
	const t = (key: string, values?: Record<string, string>) => String(key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], messages.page)).replace(/\{(\w+)\}/g, (all, k: string) => values?.[k] ?? all);
	for (const stage of PLAN_STAGES) {
		const seed = clientPlanSeed(t, { stage });
		const saved = sanitizePageBlocks(SITE_KIND, seed);
		assert.deepEqual(saved.map((b) => b.type), seed.map((b) => b.type));
		assert.equal(new Set(saved.map((b) => b.id)).size, saved.length);
		// What a set-up call is sold with waits for an owner who sells one, and is for somebody new.
		assert.deepEqual(saved.filter((b) => b.type === "packages").map((b) => [b.id, b.hidden === true, (b.props.items as unknown[]).length]), [...(stage === "new" ? [["setup", true, 1]] : []), ["packages", false, 0]]);
		assert.ok(!/\$\d|\/buy\//.test(JSON.stringify(saved)));
		assert.equal(fillWords(saved, { name: "Jane Homes", date: "today" })[0].props.headline, "Jane Homes");
	}
	const was = publicSite();
	setPublicSite({ ...was, name: "Reel Works" });
	assert.ok(JSON.stringify(clientPlanSeed(t)).includes("how Reel Works helps") && !JSON.stringify(clientPlanSeed(t)).includes("Action Editor"));
	setPublicSite(was);
	for (const stage of PLAN_STAGES) {
		const path = PLAN_LAYOUT_PATHS[stage];
		assert.deepEqual([sitePathProblem(path), layoutStage(path), sampleStage(openSitePath(path).slice("/plan/".length))], [null, stage, stage]);
	}
	assert.deepEqual([openSitePath("press"), layoutStage("press"), sampleStage("jane-homes")], ["/press", null, null]);
	assert.ok(sitePathProblem("plan/more") && sitePathProblem("plan/client/more") && sitePathProblem("guest"));
});

test("a plan says in every language that AI made it, and how to tell of a mistake: only what is open to the reader", async () => {
	const was = publicSite();
	const noteOf = async (locale: Locale, supportEmail: string | null, comments: boolean) => {
		const { default: words } = await import(`../lib/i18n/messages/${locale}/clientPlans.json`);
		const t = createTranslator({ locale, messages: words.page as never });
		setPublicSite({ ...was, supportEmail });
		const text = String(fillWords(clientPlanSeed((key, values) => t(key as never, values as never), { comments }), { name: "Jane Homes", date: "today" }).find((b) => b.id === "note")?.props.sub);
		assert.ok(text.includes("today") && !/[{}]/.test(text), text);
		return { parts: text.split("\n\n"), links: textParts(text).flatMap((p) => p.href ?? []) };
	};
	try {
		for (const locale of LOCALES) {
			const [both, comment, email, none] = [await noteOf(locale, "help@reelworks.example", true), await noteOf(locale, null, true), await noteOf(locale, "help@reelworks.example", false), await noteOf(locale, null, false)];
			assert.match(both.parts[0], /AI|\bIA\b/);
			assert.ok(!/Claude|Anthropic/.test(both.parts.join()), locale);
			assert.deepEqual([both, comment, email, none].map((n) => [n.parts.length, n.links]), [[2, ["mailto:help@reelworks.example"]], [2, []], [2, ["mailto:help@reelworks.example"]], [1, []]], locale);
			assert.equal(new Set([both, comment, email].map((n) => n.parts[1])).size, 3, locale);
		}
		assert.equal((await noteOf("en", "help@reelworks.example", true)).parts[1], "If you notice something, comment on the plan or email us at help@reelworks.example.");
	} finally {
		setPublicSite(was);
	}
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
	// A plan comes on top of what there is, in every number: it never shows less than now.
	const both = together(e, estimateMonth({ ...INPUT, posts: 1, ads: 0 }));
	near(both.posts, 13 * 12 + 52);
	near(both.views, 69_000 + 13_000);
	near(both.income.services, 6900 + 1300);
	assert.deepEqual(together(e, none), e);
});

test("the sum behind the estimate is told in posts a day or a week, places, and views of a post", () => {
	const rates = { views: 1000, newViews: 100 };
	const sum = postSum({ ...rates, posts: 5, accounts: 1, newPlaces: 4 });
	assert.deepEqual([sum?.posts, sum?.every, sum?.places, sum?.each], [5, "week", 5, 280]);
	near(sum?.views ?? 0, estimateMonth({ ...INPUT, ...rates, posts: 5, accounts: 1, newPlaces: 4, ads: 0 }).views);
	const daily = (posts: number) => postSum({ ...rates, posts, accounts: 0, newPlaces: 1 });
	assert.deepEqual([7, 14, 10].map((n) => [daily(n)?.posts, daily(n)?.every]), [[1, "day"], [2, "day"], [10, "week"]]);
	assert.deepEqual([daily(0), postSum({ ...rates, posts: 5, accounts: 0, newPlaces: 0 })], [null, null]);
	assert.deepEqual([adViews({ ads: 600, cpm: 20 }), adViews({ ads: 600, cpm: 0 })], [30_000, 0]);
});

test("the calculator opens with the ways of the plan's goals, else those with a price", () => {
	const free = Object.fromEntries(WAYS.flatMap((w) => WAY_RATES[w].rates.map((r) => [r, 0]))) as unknown as EstimateInput;
	assert.deepEqual(firstWays(["sell-products", "monetize-social"], free), ["products", "views", "newsletter"]);
	assert.deepEqual(firstWays(["grow-following", "get-leads"], { ...free, perLead: 20 }), ["services"], "who wants leads sells to them");
	assert.deepEqual(firstWays(["grow-following"], { ...free, perLead: 20 }), ["leads"]);
	assert.deepEqual([firstWays([], free), firstWays([], INPUT)], [["services"], [...WAYS]]);
});

test("the calculator starts from what is posted now: counted, none where no profile was given, else an example that is called one", () => {
	const usual = { posts: 2, accounts: 1 };
	const from = (accounts: number, pace?: ClientReport["pace"]) => postsNow({ accounts: Array(accounts).fill({}), report: { pace } } as never, usual);
	assert.deepEqual(postsNow(undefined, usual), { now: usual, from: null }, "a page that is no plan says what its owner typed");
	assert.deepEqual([from(0), from(2), from(2, null)], [{ now: { posts: 0, accounts: 0 }, from: "none" }, { now: usual, from: "example" }, { now: usual, from: "example" }]);
	// Nobody is shown a 0 about their own work: read, with nothing in those weeks, is an example too.
	assert.deepEqual([from(3, { posts: 0, accounts: 2 }), from(3, { posts: 0.5, accounts: 2 })], [{ now: usual, from: "example" }, { now: { posts: 0.5, accounts: 2 }, from: "counted" }]);
});

test("a business's usual views are the middle of what its ranked posts are compared with", () => {
	const p = (views: number | null, times: number | null) => ({ platform: "", account: "", url: "", text: "", postedAt: "", views, times }) as never;
	assert.equal(usualViews([p(100, 2), p(900, 3), p(80, 1), p(null, null)]), 80);
	assert.equal(usualViews([]), null);
});
