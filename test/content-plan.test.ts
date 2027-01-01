/**
 * A person's content plan: made on the site's key when they ask, private to them, with nothing kept
 * that Claude was not given a page for, and used by their pipelines only where they chose it.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fakeTables } from "./helpers/fake-tables";
import { isListing } from "../lib/business/answers";
import { type ContentPlan, goodIdeas, planIdeasLine, planMarkdown, planPostsLine, planSteerId } from "../lib/business/plan";
import { changeIdea, listIdeas, makePlan, makeStudy, onePerPerson, planState, readPlan, watchList } from "../lib/business/plan-store";
import { accountSteerLine } from "../lib/inspiration/libraries";
import { BROWSER_TOOL_ALLOW_LIST } from "../lib/ai-director/agent-loop";
import { GUIDED_PRIMITIVE_TOOL_NAMES } from "../lib/mcp/guided-names";
import { inspirationTools } from "../lib/mcp/tools/inspiration";
import { saveSiteAi } from "../lib/site-ai";
import { brandWithPlan, planOf } from "../lib/social/pipeline-writing";

process.env.CREDENTIALS_KEY = "test-credentials-key";
const U = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const realFetch = globalThis.fetch;
type Sent = { max_tokens: number; messages: Array<{ content: string }>; output_config: { effort: string } };
let sent: Sent[] = [];
let saves = 0;
let reply: (() => Promise<unknown> | unknown) | null = null;

const account = (id: string, handle: string) => ({ id, platform: "instagram", handle, profile_url: `https://www.instagram.com/${handle}`, name: handle, about: "Tours", source_url: "https://list.example/", industries: ["real-estate"], areas: ["world"], area: null, style: "Walk and talk", last_post_on: "2026-12-01" });
function world() {
	const db = fakeTables({
		site_ai: [{ id: true, sealed_key: null, model: null, profiles_on: false, accounts_on: false, plans_on: false, monthly_limit: 200 }],
		provider_usage: [],
		site_industries: [{ id: "real-estate", label: "Real estate" }],
		places: [],
		business_profiles: [{ user_id: U, website: "https://homes.com", industries: ["real-estate"], reach: "international", places: [], filled_by: "person" }],
		industry_accounts: [account("a1", "nychomes"), account("a2", "janehomes"), account("a3", "lahomes")],
		industry_searches: [],
		user_social_connections: [{ id: "s1", user_id: U, platform: "instagram", display_name: "Jane", publisher: "none", status: "ok", profile_url: "https://www.instagram.com/janehomes" }, { user_id: U, profile_url: "https://www.tiktok.com/@janehomes" }],
		users: [{ id: U, email_opt_in: true, goals: ["sell-services"], email: "jane@private.example" }],
		content_plans: [],
		industry_findings: [{ what: "Price-first tours", format: "pov", source_url: "https://news.example/tours" }],
	});
	Object.assign(db.unique, { content_plans: ["user_id"] });
	db.client.rpc = async (name: string, args: Record<string, unknown>) => {
		if (name === "industry_accounts_in") return { data: db.tables.industry_accounts, error: null };
		if (name === "industry_findings_in") return { data: db.tables.industry_findings, error: null };
		assert.equal(name, "save_content_plan");
		return { data: keep(db, args), error: null };
	};
	return db;
}
type World = ReturnType<typeof world>;

/** What the database's save_content_plan does. */
function keep(db: { tables: Record<string, Array<Record<string, unknown>>> }, { p_user, p_started, p_plan }: Record<string, unknown>): boolean {
	const plan = p_plan as Record<"reviews" | "watch" | "rules" | "ideas", Array<Record<string, unknown>>> & Record<"summary" | "audience", string> & { todo: string[] };
	const row = db.tables.content_plans.find((x) => x.user_id === p_user && x.started_at === p_started);
	if (!row) return false;
	const made_at = new Date(Date.now() + ++saves * 1000).toISOString();
	Object.assign(row, { summary: plan.summary, audience: plan.audience, todo: plan.todo, made_at, started_at: null });
	for (const [table, rows] of [["content_reviews", plan.reviews], ["content_watch", plan.watch], ["content_rules", plan.rules]] as const) db.tables[table] = [...(db.tables[table] ?? []).filter((x) => x.user_id !== p_user), ...rows.map((x) => ({ ...x, user_id: p_user }))];
	db.tables.content_ideas = [...(db.tables.content_ideas ?? []), ...plan.ideas.map((x, i) => ({ ...x, id: `idea-${saves}-${i}`, user_id: p_user, vote: 0, used_at: null, made_at }))];
	return true;
}

beforeEach(() => {
	sent = [];
	reply = null;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).includes("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "claude-opus-9", type: "model" }] }));
		assert.equal(String(input), "https://api.anthropic.com/v1/messages");
		sent.push(JSON.parse(String(init?.body)) as Sent);
		const body = await reply?.();
		return new Response(JSON.stringify(body ?? { error: { message: "down" } }), { status: body ? 200 : 500 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const said = (over = {}) => ({
	summary: "Name the brokerage.  Then film tours.",
	audience: "first-time buyers.",
	reviews: [
		{ url: "https://homes.com", there: "Listings.", better: "Add a contact line." },
		{ url: "https://www.instagram.com/janehomes", there: "Weekly tours.", works: "Kitchen tours.", better: "Post more." },
		{ url: "https://www.tiktok.com/@janehomes", there: "Made up.", better: "Made up." },
	],
	watch: [{ id: "1", why: "Study the hooks." }, { id: "1", why: "Twice" }, { id: "99", why: "Nobody" }],
	ideas: [
		{ opening: "“What $900k buys here”", style: "Tour", format: "POV", platform: "instagram", why: "Tours lead there.", source_url: "https://list.example/top/" },
		{ opening: "Three things I check", style: "To camera", format: "made-up", platform: "myspace", why: "Shows care", source_url: "https://remembered.example" },
	],
	rules: [{ rule: "Name the brokerage in every ad", source_url: "https://dos.ny.gov/ads" }, { rule: "A rule from memory", source_url: "https://never.example" }],
	posts: [{ account: "https://www.instagram.com/janehomes", url: "https://www.instagram.com/janehomes/reel/1", text: "Kitchen tour", posted_on: "", views: "900", likes: "", comments: "", shares: "" }],
	...over,
});
const answer = (json: unknown, seen = ["https://www.homes.com/about", "https://www.instagram.com/janehomes/reel/1", "https://list.example/top", "https://dos.ny.gov/ads"], opened: string[] = []) => ({
	stop_reason: "end_turn",
	content: [{ type: "web_search_tool_result", content: seen.map((url) => ({ url })) }, ...opened.map((url) => ({ type: "web_fetch_tool_result", content: { url } })), { type: "text", text: JSON.stringify(json) }],
	usage: { input_tokens: 9, output_tokens: 9 },
});
async function on(db: World) {
	await saveSiteAi(db.client, U, { key: "sk-ant-test-0123456789abcdefghij" });
	await saveSiteAi(db.client, U, { plansOn: true });
}
const planOfRow = async (db: World) => (await readPlan(db.client, U)) as ContentPlan;

test("a plan is offered only with the switch on, a yes to the newsletter, an industry and a page to read", async () => {
	const db = world();
	const blocked = async () => (await planState(db.client, U)).blocked;
	assert.equal(await blocked(), "unavailable");
	await on(db);
	assert.equal(await blocked(), null);
	db.tables.users[0].email_opt_in = false;
	assert.equal(await blocked(), "newsletter");
	await assert.rejects(makePlan(db.client, U, "English"), /cannot be made/);
	db.tables.users[0].email_opt_in = true;
	db.tables.business_profiles[0].website = null;
	db.tables.user_social_connections.length = 0;
	assert.equal(await blocked(), "pages");
	db.tables.business_profiles[0].industries = [];
	assert.equal(await blocked(), "industry");
	assert.equal(sent.length, 0);
});

test("a plan keeps what Claude was given a page for, and says which page it could not read", async () => {
	const db = world();
	await on(db);
	reply = () => answer(said());
	await makePlan(db.client, U, "Spanish");
	const plan = await planOfRow(db);
	assert.deepEqual([plan.summary, plan.audience], ["Name the brokerage. Then film tours.", "first-time buyers"]);
	assert.deepEqual(plan.reviews.map((r) => [r.url, r.read, r.there]), [["https://homes.com", true, "Listings."], ["https://www.instagram.com/janehomes", true, "Weekly tours."], ["https://www.tiktok.com/@janehomes", false, ""]]);
	assert.deepEqual(plan.watch.map((w) => [w.id, w.why, w.style]), [["a1", "Study the hooks.", "Walk and talk"]]);
	assert.deepEqual(plan.ideas.map((i) => [i.opening, i.sourceUrl]), [["What $900k buys here", "https://list.example/top/"], ["Three things I check", ""]]);
	assert.deepEqual(plan.ideas.map((i) => [i.format, i.platform]), [["pov", "instagram"], ["", ""]]);
	assert.deepEqual([plan.reviews[1].works, (await planState(db.client, U)).market[0].what], ["Kitchen tours.", "Price-first tours"]);
	assert.deepEqual(plan.rules.map((r) => r.rule), ["Name the brokerage in every ad"]);
	assert.deepEqual(db.tables.own_posts.map((p) => [p.account_id, p.views, p.via]), [["s1", 900, "web"]]);
	const state = await planState(db.client, U);
	assert.deepEqual([state.running, Boolean(state.madeAt), state.area], [false, true, "world"]);
	assert.deepEqual([sent[0].max_tokens, sent[0].output_config.effort], [32000, "medium"]);
	const prompt = sent[0].messages[0].content;
	assert.ok(prompt.includes("Write in Spanish") && prompt.includes("sell services") && prompt.includes("2: lahomes"));
	// Their own account is not one to watch, and nothing private is sent.
	assert.ok(!prompt.includes("janehomes, https") && !JSON.stringify(sent[0]).includes("private.example") && !JSON.stringify(sent[0]).includes(U));
});

test("nothing of a plan reaches what is kept for everyone", async () => {
	const db = world();
	await on(db);
	const before = JSON.stringify([db.tables.industry_accounts, db.tables.site_industries, db.tables.industry_searches]);
	reply = () => answer(said());
	await makePlan(db.client, U, "English");
	assert.equal(JSON.stringify([db.tables.industry_accounts, db.tables.site_industries, db.tables.industry_searches]), before);
	assert.equal((await planState(db.client, OTHER)).plan, null);
});

test("one plan at a time; a failed one leaves the last, is counted, and the next does not repeat its openings", async () => {
	const db = world();
	await on(db);
	reply = async () => {
		assert.equal((await planState(db.client, U)).running, true);
		await assert.rejects(makePlan(db.client, U, "English"), /already/);
		return answer(said());
	};
	await makePlan(db.client, U, "English");
	const first = JSON.stringify(await planOfRow(db));
	reply = () => answer(said({ ideas: [] }));
	await assert.rejects(makePlan(db.client, U, "English"), /empty/);
	assert.equal(JSON.stringify(await planOfRow(db)), first);
	assert.match(sent[1].messages[0].content, /already given:\n- What \$900k buys here/);
	reply = null;
	for (let i = 0; i < 8; i++) await assert.rejects(makePlan(db.client, U, "English"), /Claude/);
	const state = await planState(db.client, U);
	assert.deepEqual([state.blocked, state.running, sent.length], ["unavailable", false, 10]);
});

test("a pipeline is steered by a plan only where it was chosen, and only by its owner's", async () => {
	const db = world();
	await on(db);
	reply = () => answer(said());
	await makePlan(db.client, U, "English");
	const plan = await planOfRow(db);
	const choice = { where: "account", listId: planSteerId(U) };
	assert.equal(await accountSteerLine(db.client, U, choice), 'For first-time buyers. Openings to look for: "What $900k buys here", "Three things I check".');
	assert.equal(await accountSteerLine(db.client, OTHER, choice), "");
	assert.ok(planIdeasLine({ ...plan, ideas: Array(6).fill({ ...plan.ideas[0], opening: "x".repeat(200) }) }).length <= 400);
	const read = async () => planPostsLine(plan);
	assert.equal(await brandWithPlan("Voice: calm", { agent: { steerList: choice } }, read), "Voice: calm\nWritten for first-time buyers. Name the brokerage in every ad.");
	assert.equal(await brandWithPlan("Voice: calm", { agent: { steerList: { where: "account", listId: "a-list" } } }, read), "Voice: calm");
	assert.equal(planOf({}), null);
});

test("an AI app reads the person's plan and business, and nobody else's", async () => {
	const db = world();
	await on(db);
	reply = () => answer(said());
	await makePlan(db.client, U, "English");
	const tool = inspirationTools.find((t) => t.name === "content_plan_get");
	const read = (userId: string) => tool?.handler?.({}, { userId, supabase: db.client } as never) as Promise<{ plan: ContentPlan | null; business: { industries: string[] } }>;
	const mine = await read(U);
	assert.deepEqual([mine.plan?.ideas.length, mine.business.industries], [2, ["Real estate"]]);
	assert.ok([BROWSER_TOOL_ALLOW_LIST, GUIDED_PRIMITIVE_TOOL_NAMES].every((names) => (names as readonly string[]).includes("content_plan_get")));
	assert.deepEqual([(await read(OTHER)).plan, (await read(OTHER)).business.industries], [null, []]);
});

test("the plan as a document: text from a web page stays text", () => {
	const words = { title: "Plan", accounts: "Pages", unread: "Not read.", watch: "Watch", ideas: "Ideas", rules: "Rules", source: "Source" };
	const plan: ContentPlan = { summary: "See [this](javascript:x) <b>", audience: "", reviews: [{ url: "https://a.com", read: false, there: "", works: "", fix: "" }], watch: [], ideas: [{ id: "1", opening: "Hi", style: "Tour", format: "", platform: "", why: "", sourceUrl: "https://a.com/x(1)", vote: 0, usedAt: null, madeAt: "2026-12-28" }], rules: [] };
	assert.equal(planMarkdown(plan, words), "# Plan\n\nSee \\[this\\](javascript:x) \\<b\\>\n\n## Pages\n\n- https://a.com: Not read.\n\n## Ideas\n\n1. “Hi” Tour. ([Source](https://a.com/x%281%29))\n");
});

test("only marks around a whole opening are taken off", async () => {
	const db = world();
	await on(db);
	const idea = (opening: string) => ({ opening, style: "", why: "" });
	reply = () => answer(said({ ideas: [idea("“We love it. Let's offer half.” My face"), idea("\"What $900k buys\""), idea("He said “no”")] }));
	await makePlan(db.client, U, "English");
	assert.deepEqual((await planOfRow(db)).ideas.map((i) => i.opening), ["“We love it. Let's offer half.” My face", "What $900k buys", "He said “no”"]);
});

test("votes steer the next ideas and the pipelines, and are the person's own", async () => {
	const db = world();
	await on(db);
	reply = () => answer(said());
	await makePlan(db.client, U, "English");
	const [tour, check] = await listIdeas(db.client, U);
	assert.equal(await changeIdea(db.client, OTHER, tour.id, { vote: 1 }), false);
	assert.ok(await changeIdea(db.client, U, tour.id, { vote: -1 }));
	assert.ok(await changeIdea(db.client, U, check.id, { vote: 1, used: true }));
	const plan = await planOfRow(db);
	assert.equal(planIdeasLine(plan), 'For first-time buyers. Openings to look for: "Three things I check".');
	assert.ok(!planMarkdown(plan, { title: "", accounts: "", unread: "", watch: "", ideas: "", rules: "", source: "" }).includes("900k"));
	assert.deepEqual((await listIdeas(db.client, U, { vote: 1 })).map((i) => [i.opening, Boolean(i.usedAt)]), [["Three things I check", true]]);
	assert.deepEqual((await listIdeas(db.client, U, { format: "pov" })).map((i) => i.vote), [-1]);
	reply = () => answer(said({ ideas: [{ opening: "New one", style: "Tour", why: "" }] }));
	await makePlan(db.client, U, "English");
	const prompt = sent[1].messages[0].content;
	assert.match(prompt, /They liked these ideas[\s\S]*- Three things I check \(To camera\)[\s\S]*turned these down[\s\S]*- What \$900k buys here \(Tour\)/);
	// The older ideas stay, and the liked one still steers beside the new.
	assert.equal((await planOfRow(db)).ideas.length, 3);
	assert.match(planIdeasLine(await planOfRow(db)), /"Three things I check", "New one"/);
});

test("a network's page about many posts is no source: what was found there is not told, and an idea from it says no number", async () => {
	for (const url of ["https://www.tiktok.com/discover/homes", "https://m.tiktok.com/tag/homes?lang=en", "https://www.instagram.com/explore/tags/homes/", "https://www.youtube.com/results?search_query=homes", "https://www.reddit.com/r/RealEstate/", "https://x.com/search?q=homes"]) assert.ok(isListing(url), url);
	for (const url of ["", "not an address", "https://www.tiktok.com/@janehomes/video/1", "https://www.instagram.com/music", "https://www.linkedin.com/feed/update/urn:li:activity:1", "https://www.reddit.com/r/RealEstate/comments/1/tour", "https://www.tiktok.com/business/en/blog/homes", "https://news.example/discover/homes"]) assert.ok(!isListing(url), url);
	const db = world();
	await on(db);
	const topic = "https://www.tiktok.com/discover/homes";
	db.tables.industry_findings.push({ what: "Roof tours with 24.2K likes", format: "", source_url: topic });
	const idea = (opening: string, why: string) => ({ opening, style: "Tour", why, source_url: topic });
	reply = () => answer(said({ ideas: [idea("One", "A tour there got 24.2K likes."), idea("Two", "It shows the view first.")] }), ["https://www.homes.com/about", topic]);
	await makePlan(db.client, U, "English");
	assert.deepEqual((await planOfRow(db)).ideas.map((i) => [i.opening, i.why, i.sourceUrl]), [["One", "", ""], ["Two", "It shows the view first.", ""]]);
	const prompt = sent[0].messages[0].content;
	assert.ok(prompt.includes("Price-first tours") && !prompt.includes("Roof tours"));
});

test("whoever made a post an idea rests on is watched, and no page carries more than two ideas", async () => {
	const db = world();
	await on(db);
	db.tables.industry_posts = [1, 1, 1, 9].map((views, i) => ({ account_id: "a3", post_id: `p${i}`, url: `https://www.instagram.com/p/${i}`, text: `Tour ${i}`, posted_at: new Date(Date.now() - 86_400_000).toISOString(), views, likes: null, comments: null, shares: null, via: "apify", read_at: new Date().toISOString() }));
	const page = "https://list.example/top";
	const idea = (opening: string, source_url: string) => ({ opening, style: "", why: "", source_url });
	const own = "https://www.homes.com/about";
	const ideas = [idea("One", page), idea("Two", `${page}/`), idea("Three", `${page}#more`), idea("Four", ""), idea("Five", ""), idea("Six", ""), ...["A", "B", "C"].map((x) => idea(x, own))];
	reply = () => answer(said({ watch: [{ id: "2", why: "Hooks." }], ideas: [...ideas, idea("Tour", "https://www.instagram.com/p/3")] }));
	await makePlan(db.client, U, "English");
	const plan = await planOfRow(db);
	assert.deepEqual(plan.ideas.map((i) => i.opening), ["One", "Two", "Four", "Five", "Six", "A", "B", "C", "Tour"]);
	assert.deepEqual(plan.watch.map((w) => [w.id, w.why]), [["a1", "Hooks."], ["a3", ""]]);
	const prompt = sent[0].messages[0].content;
	assert.match(prompt, /\n1: lahomes,[\s\S]*- account 1, instagram, \d{4}-\d\d-\d\d, 9 views, 9x: "Tour 3" https:\/\/www\.instagram\.com\/p\/3\n/);
	assert.match(prompt, /Those whose posts you use in an idea are among them[\s\S]*No more than 2 ideas/);
	reply = () => answer(said({ watch: [{ id: "2", why: "Hooks." }], ideas }));
	await makePlan(db.client, U, "English");
	assert.deepEqual((await planOfRow(db)).watch.map((w) => w.id), ["a1"], "one Claude left out, and took nothing from, stays out");
});

const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

test("the question has today's date and all their newest posts, and Claude opens pages as they are now", async () => {
	const db = world();
	await on(db);
	db.tables.own_posts = [3, 3, 3, 30].map((views, i) => ({ user_id: U, account_id: "s1", platform: "instagram", post_id: `o${i}`, url: `https://www.instagram.com/p/o${i}`, text: `12 Main Street ${i}`, posted_at: `${day(-i)}T09:00:00Z`, views, likes: 1, comments: null, shares: null, via: "highlevel", read_at: `${day(0)}T10:00:00Z` }));
	reply = () => answer(said());
	await makePlan(db.client, U, "English");
	const prompt = sent[0].messages[0].content;
	assert.ok(prompt.includes(`Today is ${day(0)}.`));
	assert.ok(prompt.includes(`https://www.instagram.com/janehomes (read ${day(0)}):\n- ${day(0)}, 3 views, 1 likes, 1x: "12 Main Street 0" https://www.instagram.com/p/o0\n`) && prompt.includes("30 views, 1 likes, 10x"));
	const asked = sent[0] as unknown as { tools: Array<Record<string, unknown>>; cache_control: unknown };
	assert.deepEqual([asked.tools[0].use_cache, asked.cache_control], [false, { type: "ephemeral" }]);
});

test("a plan goes by which kinds of post work for them, and says what only they can do", async () => {
	const db = world();
	await makeStudy(db.client, U, "English");
	await on(db);
	db.tables.own_posts = Array.from({ length: 10 }, (_, i) => ({ user_id: U, account_id: "s1", platform: "instagram", post_id: `o${i}`, url: `https://www.instagram.com/p/o${i}`, text: `Post ${i}`, posted_at: `${day(-i)}T09:00:00Z`, views: i < 5 ? 300 : 100, likes: null, comments: null, shares: null, via: "highlevel", read_at: `${day(0)}T10:00:00Z` }));
	const kinds = [["Tour", 1], ["Quote card", 6]].map(([name, from]) => ({ name, posts: Array.from({ length: 5 }, (_, i) => String(Number(from) + i)) }));
	reply = () => answer({ kinds, built: [] });
	await makeStudy(db.client, U, "English");
	assert.deepEqual([sent.length, db.tables.provider_usage.map((r) => r.capability), (await planState(db.client, U)).plan], [1, ["content_plan"], null]);
	reply = () => answer(said({ todo: ["Say what the corner flat costs."] }));
	await makePlan(db.client, U, "English");
	const plan = await planOfRow(db);
	assert.deepEqual([plan.kinds, plan.todo], [[{ name: "Tour", own: { posts: 5, times: 1.5 }, market: null, next: "more" }, { name: "Quote card", own: { posts: 5, times: 0.5 }, market: null, next: "less" }], ["Say what the corner flat costs."]]);
	assert.match(sent[1].messages[0].content, /- Tour: theirs 1\.5x, 5 posts \(their best\)\n- Quote card: theirs 0\.5x, 5 posts \(their weakest\)/);
	const words = { title: "Plan", accounts: "", unread: "", watch: "", ideas: "", rules: "", source: "", todo: "Yours to do" };
	assert.ok(planMarkdown(plan, words).includes("## Yours to do\n\n- Say what the corner flat costs.\n"));
	// Its words are English: a plan in Spanish is made without.
	await makePlan(db.client, U, "Spanish");
	assert.ok(!sent[2].messages[0].content.includes("Quote card"));
});

test("a number is said only of a page opened now or read with its posts", async () => {
	const db = world();
	await on(db);
	const words = { there: "It has 14.2K followers.", works: "Tours got 900 views.", better: "Post 3 times a week." };
	reply = () => answer(said({ reviews: [{ url: "https://homes.com", ...words, there: "26 homes from $729,000." }, { url: "https://www.instagram.com/janehomes", ...words }, { url: "https://www.tiktok.com/@janehomes", ...words, there: "One video a week." }] }), ["https://www.instagram.com/janehomes", "https://www.tiktok.com/@janehomes"], ["https://homes.com/listings"]);
	await makePlan(db.client, U, "English");
	const reviews = async () => (await planOfRow(db)).reviews.map((r) => [r.there, r.works, r.fix]);
	assert.deepEqual(await reviews(), [["26 homes from $729,000.", words.works, words.better], ["", "", words.better], ["One video a week.", "", words.better]]);
	db.tables.own_posts = [{ user_id: U, account_id: "s1", platform: "instagram", post_id: "o1", url: "https://www.instagram.com/p/o1", text: "Tour", posted_at: `${day(-2)}T09:00:00Z`, views: 900, likes: 1, comments: null, shares: null, via: "highlevel", read_at: `${day(0)}T10:00:00Z` }];
	await makePlan(db.client, U, "English");
	assert.deepEqual((await reviews())[1], [words.there, words.works, words.better]);
});

test("a home or product is in an idea only when its page was opened, and whoever works with the business is no example", async () => {
	const db = world();
	await on(db);
	db.tables.industry_posts = ["a1", "a3"].flatMap((id) => [1, 1, 1, 9000].map((views, i) => ({ account_id: id, post_id: `p${i}`, url: `https://www.instagram.com/p/${id}${i}`, text: `Tour ${i}`, posted_at: `${day(-1)}T09:00:00Z`, views, likes: null, comments: null, shares: null, via: "apify", read_at: `${day(0)}T09:00:00Z` })));
	const idea = (opening: string, thing_urls: unknown, source_url = "") => ({ opening, style: "", why: "", source_url, thing_urls });
	const flat = "https://homes.com/flat-9";
	const ideas = [idea("Opened", [`${flat}/`]), idea("Of a search", [flat, "https://homes.com/office-2"]), idea("Of none", []), idea("Not an address", ["the corner flat"]), idea("A colleague's", [], "https://www.instagram.com/p/a33"), idea("A competitor's", [], "https://www.instagram.com/p/a13")];
	reply = () => answer(said({ ideas, watch: [{ id: "1", why: "Study the hooks." }, { id: "2", why: "On the team" }], colleagues: ["2", "77"] }), [flat, "https://homes.com/office-2"], [flat]);
	await makePlan(db.client, U, "English");
	const plan = await planOfRow(db);
	assert.deepEqual([plan.ideas.map((i) => i.opening), plan.watch.map((w) => w.name)], [["Opened", "Of none", "Not an address", "A competitor's"], ["nychomes"]]);
	// What they do well comes first, and nobody is told off.
	const [asked] = sent.at(-1)?.messages ?? [];
	assert.match(asked.content, /summary: two to four sentences\. The first says what this business does well/);
	assert.doesNotMatch(asked.content, /what to fix|to be put right|tell a stranger/);
});

test("a street address without a page that was opened takes its idea out, also when Claude names no page for it", async () => {
	const db = world();
	await on(db);
	const home = "https://homes.com/home-37";
	const idea = (opening: string, style: string, thing_urls: string[] = [], source_url = "") => ({ opening, style, why: "", source_url, thing_urls });
	const ideas = [
		idea("Three homes", "Tour 37 Tamarack Circle in Montgomery"),
		idea("Would you live at 199 S Harrison St?", ""),
		idea("Seen in a search", "Tour 37 Tamarack Circle", [], "https://homes.com/office-2"),
		idea("Opened as its thing", "Tour 37 Tamarack Circle", [home]),
		idea("Opened as its source", "Tour 37 Tamarack Circle", [], home),
		idea("3 Ways to Save on Your Way Home", "Show 2 Street views and 5 kitchens in Princeton"),
	];
	reply = () => answer(said({ ideas }), [home, "https://homes.com/office-2"], [home]);
	await makePlan(db.client, U, "English");
	assert.deepEqual((await planOfRow(db)).ideas.map((i) => i.opening), ["Opened as its thing", "Opened as its source", "3 Ways to Save on Your Way Home"]);
});

test("an idea about something that passes has a last day, and is not used after it", async () => {
	const db = world();
	await on(db);
	const law = "https://dos.ny.gov/ads";
	const idea = (opening: string, film_by: string, source_url = law) => ({ opening, style: "", why: "", source_url, film_by });
	reply = () => answer(said({ ideas: [idea("New rule", day(9)), idea("Season", day(60), "https://list.example/top"), idea("Too far", day(400), ""), idea("Gone by", day(-1), ""), idea("No page", day(9), "https://remembered.example")] }));
	await makePlan(db.client, U, "English");
	const { ideas } = await planOfRow(db);
	assert.deepEqual(ideas.map((i) => i.filmBy), [day(9), day(60), undefined, undefined, undefined]);
	const words = { title: "Plan", accounts: "", unread: "", watch: "", ideas: "Ideas", rules: "", source: "Source", filmBy: (d: string) => `Film by ${d}` };
	assert.ok(planMarkdown(await planOfRow(db), words).includes(`1. “New rule” Film by ${day(9)}. ([Source](${law}))`));
	db.tables.content_ideas[0].film_by = day(-1);
	db.tables.content_ideas[1].film_by = day(0);
	const now = (await planOfRow(db)).ideas;
	assert.deepEqual([now.length, goodIdeas(now).map((i) => i.opening)], [5, ["Season", "Too far", "Gone by", "No page"]]);
	assert.ok(!planIdeasLine(await planOfRow(db)).includes("New rule"));
});

test("an account nothing could be read of is not offered to learn from", async () => {
	const db = world();
	await on(db);
	const asked = (id: string, posts_read_at: string | null, last_post_on: string | null) => Object.assign(db.tables.industry_accounts.find((a) => a.id === id) ?? {}, { posts_read_at, last_post_on });
	asked("a1", `${day(-1)}T00:00:00Z`, null);
	asked("a3", null, null);
	reply = () => answer(said());
	await makePlan(db.client, U, "English");
	assert.ok(sent[0].messages[0].content.includes("\n1: lahomes,") && !sent[0].messages[0].content.includes("nychomes"));
});

test("somebody with several accounts is named once, by the first of them", () => {
	const of = (id: string, handle: string, name: string) => ({ id, handle, name });
	const { accounts, same } = onePerPerson([of("a", "jane.homes", "Jane Sample | First homes"), of("b", "samplebakery", "Bakery"), of("c", "janehomes", ""), of("d", "jane_on_video", "JANE SAMPLE"), of("e", "otherbakery", "Bakery"), of("f", "janehomestv", "Jané Sample - tours")]);
	// One word alone is what many are called; the same handle or the same full name is one of them.
	assert.deepEqual([accounts.map((a) => a.id), [...same]], [["a", "b", "e"], [["c", "a"], ["d", "a"], ["f", "a"]]]);
});

test("a full list to watch makes room for the best, in Claude's order", () => {
	const chosen = Array.from({ length: 16 }, (_, i) => ({ account_id: `c${i}`, why: "w" }));
	const got = watchList(chosen, ["c15", "best"]).map((w) => w.account_id);
	assert.deepEqual([got.length, got.slice(11)], [14, ["c11", "c15", "best"]]);
	assert.deepEqual(watchList(chosen.slice(0, 2), []).length, 2);
});
