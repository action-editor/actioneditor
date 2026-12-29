/**
 * A person's content plan: made on the site's key when they ask, private to them, with nothing kept
 * that Claude was not given a page for, and used by their pipelines only where they chose it.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fakeTables } from "./helpers/fake-tables";
import { type ContentPlan, planIdeasLine, planMarkdown, planPostsLine, planSteerId } from "../lib/business/plan";
import { changeIdea, listIdeas, makePlan, planState, readPlan, watchList } from "../lib/business/plan-store";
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
	const plan = p_plan as Record<"reviews" | "watch" | "rules" | "ideas", Array<Record<string, unknown>>> & Record<"summary" | "audience", string>;
	const row = db.tables.content_plans.find((x) => x.user_id === p_user && x.started_at === p_started);
	if (!row) return false;
	const made_at = new Date(Date.now() + ++saves * 1000).toISOString();
	Object.assign(row, { summary: plan.summary, audience: plan.audience, made_at, started_at: null });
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
		{ url: "https://homes.com", there: "Listings.", fix: "Add a contact line." },
		{ url: "https://www.instagram.com/janehomes", there: "Weekly tours.", works: "Kitchen tours.", fix: "Post more." },
		{ url: "https://www.tiktok.com/@janehomes", there: "Made up.", fix: "Made up." },
	],
	watch: [{ id: "1", why: "Study the hooks." }, { id: "1", why: "Twice" }, { id: "99", why: "Nobody" }],
	ideas: [
		{ opening: "“What $900k buys here”", style: "Tour", format: "POV", platform: "instagram", why: "Tours lead there.", source_url: "https://list.example/top/" },
		{ opening: "Three things I check", style: "To camera", format: "made-up", platform: "myspace", why: "Shows care", source_url: "https://remembered.example" },
	],
	rules: [{ rule: "Name the brokerage in every ad", source_url: "https://dos.ny.gov/ads" }, { rule: "A rule from memory", source_url: "https://never.example" }],
	posts: [{ account: "https://www.instagram.com/janehomes", url: "", text: "Kitchen tour", posted_on: "", views: "900", likes: "", comments: "", shares: "", source_url: "https://list.example/top" }],
	...over,
});
const answer = (json: unknown, seen = ["https://www.homes.com/about", "https://www.instagram.com/janehomes/reel/1", "https://list.example/top", "https://dos.ny.gov/ads"]) => ({
	stop_reason: "end_turn",
	content: [{ type: "web_search_tool_result", content: seen.map((url) => ({ url })) }, { type: "text", text: JSON.stringify(json) }],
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
	assert.deepEqual([sent[0].max_tokens, sent[0].output_config.effort], [16000, "medium"]);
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
	for (let i = 0; i < 3; i++) await assert.rejects(makePlan(db.client, U, "English"), /Claude/);
	const state = await planState(db.client, U);
	assert.deepEqual([state.blocked, state.running, sent.length], ["unavailable", false, 5]);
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

test("whoever posted what did best is watched, and no page carries more than two ideas", async () => {
	const db = world();
	await on(db);
	db.tables.industry_posts = [1, 1, 1, 9].map((views, i) => ({ account_id: "a3", post_id: `p${i}`, url: `https://www.instagram.com/p/${i}`, text: `Tour ${i}`, posted_at: new Date(Date.now() - 86_400_000).toISOString(), views, likes: null, comments: null, shares: null, via: "apify", read_at: new Date().toISOString() }));
	const page = "https://list.example/top";
	const idea = (opening: string, source_url: string) => ({ opening, style: "", why: "", source_url });
	const own = "https://www.homes.com/about";
	reply = () => answer(said({ watch: [{ id: "2", why: "Hooks." }], ideas: [idea("One", page), idea("Two", `${page}/`), idea("Three", `${page}#more`), idea("Four", ""), idea("Five", ""), idea("Six", ""), ...["A", "B", "C"].map((x) => idea(x, own))] }));
	await makePlan(db.client, U, "English");
	const plan = await planOfRow(db);
	assert.deepEqual(plan.ideas.map((i) => i.opening), ["One", "Two", "Four", "Five", "Six", "A", "B", "C"]);
	assert.deepEqual(plan.watch.map((w) => [w.id, w.why]), [["a1", "Hooks."], ["a3", ""]]);
	const prompt = sent[0].messages[0].content;
	assert.match(prompt, /\n1: lahomes,[\s\S]*- account 1, instagram, 9x: "Tour 3"/);
	assert.match(prompt, /Every account with a post in the list[\s\S]*No more than 2 ideas/);
});

test("a full list to watch makes room for the best, in Claude's order", () => {
	const chosen = Array.from({ length: 16 }, (_, i) => ({ account_id: `c${i}`, why: "w" }));
	const got = watchList(chosen, ["c15", "best"]).map((w) => w.account_id);
	assert.deepEqual([got.length, got.slice(11)], [14, ["c11", "c15", "best"]]);
	assert.deepEqual(watchList(chosen.slice(0, 2), []).length, 2);
});
