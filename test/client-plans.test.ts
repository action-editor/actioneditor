/**
 * Plans made for clients: on the keys of whoever makes them and never the site's, theirs alone until
 * a link is turned on, and a page that says nothing of who made it.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { AccessInputError, checkProductShape } from "../lib/access/types";
import { clientSteerId, HELPS, helpFor, usualViews } from "../lib/business/client-plan";
import { addClient, changeClient, isSiteOwner, listClients, planOfSteer, removeClient, runClientStep, sharedPlan } from "../lib/business/client-plan-store";
import { planSteerId } from "../lib/business/plan";
import { seal } from "../lib/credentials/seal";
import { FORMAT_IDS } from "../lib/inspiration/format-taxonomy";
import { accountSteerLine } from "../lib/inspiration/libraries";
import messages from "../lib/i18n/messages/en/clientPlans.json";
import { saveOwnKey } from "../lib/llm/own-keys";
import { clientPlanSeed, fillWords } from "../lib/pages/client-plan-seed";
import { estimateMonth } from "../lib/pages/estimate";
import { SITE_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { CLIENT_PLAN_PATH, CLIENT_PLAN_SAMPLE_TOKEN, isClientPlanToken, openSitePath, sitePathProblem } from "../lib/pages/site-paths";
import { fakeTables } from "./helpers/fake-tables";

process.env.CREDENTIALS_KEY = "test-credentials-key";
process.env.ADMIN_EMAILS = "owner@site.example";
const U = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const TOKEN = "0123456789abcdef0123456789abcdef";
const SITE_KEY = "sk-ant-site-0123456789abcdefghij";
const KEY = "sk-ant-own-0123456789abcdefghij";
const realFetch = globalThis.fetch;
type Sent = { key: string; prompt: string };
let sent: Sent[] = [];
let reply: (() => unknown) | null = null;

const account = (id: string, handle: string) => ({ id, platform: "instagram", handle, profile_url: `https://www.instagram.com/${handle}`, name: handle, about: "Tours", source_url: "https://list.example/", industries: ["real-estate"], areas: ["world"], area: null, style: "", last_post_on: "2026-12-01" });
const post = (account_id: string, i: number, views: number) => ({ account_id, post_id: `p${i}`, url: `https://www.instagram.com/p/${account_id.slice(-2)}${i}`, text: `Tour ${i}`, posted_at: new Date(Date.now() - 86_400_000).toISOString(), views, likes: null, comments: null, shares: null, via: "apify", read_at: new Date().toISOString() });
const posts = (id: string) => [1, 1, 1, 9].map((views, i) => post(id, i, views));

function world() {
	const db = fakeTables({
		users: [{ id: U, email: "owner@site.example", name: "Owner" }, { id: OTHER, email: "someone@else.example" }],
		client_plans: [],
		site_ai: [{ id: true, sealed_key: null, model: null, profiles_on: false, accounts_on: false, plans_on: false, monthly_limit: 200 }],
		provider_usage: [],
		site_industries: [{ id: "real-estate", label: "Real estate" }],
		places: [],
		industry_accounts: [account("a1", "nychomes"), account("a2", "janehomes")],
		industry_posts: [...posts("a1"), ...posts("a2")],
		industry_searches: [],
		industry_findings: [],
		content_watch: [],
		access_products: [],
	});
	db.client.rpc = async (name: string) => ({ data: name === "industry_accounts_in" ? db.tables.industry_accounts : db.tables.industry_findings, error: null });
	return db;
}
type World = ReturnType<typeof world>;

beforeEach(() => {
	sent = [];
	reply = null;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).includes("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "claude-opus-9", type: "model" }] }));
		assert.equal(String(input), "https://api.anthropic.com/v1/messages");
		sent.push({ key: new Headers(init?.headers).get("x-api-key") ?? "", prompt: String(init?.body) });
		const body = reply?.();
		return new Response(JSON.stringify(body ?? { error: { message: "down" } }), { status: body ? 200 : 500 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const answer = (opening = "What $900k buys here") => ({
	stop_reason: "end_turn",
	content: [
		{ type: "web_search_tool_result", content: [{ url: "https://homes.com" }] },
		{ type: "text", text: JSON.stringify({ summary: "Film tours.", audience: "first-time buyers", reviews: [{ url: "https://homes.com", there: "Listings.", works: "", fix: "Add a contact line." }], watch: [{ id: "1", why: "Study the openings." }], ideas: [{ opening, style: "Tour", format: "pov", platform: "instagram", why: "Tours lead.", source_url: "" }], rules: [], posts: [] }) },
	],
	usage: { input_tokens: 9, output_tokens: 9 },
});
const FIELDS = { name: "Jane Homes", website: "homes.com", accounts: ["https://www.instagram.com/janehomes"], industry: "real-estate", area: "world" };
async function withClient(db: World): Promise<string> {
	const id = await addClient(db.client, U, FIELDS);
	Object.assign(db.tables.client_plans[0], { token: TOKEN, report: null, made_at: null, started_at: null });
	return id;
}

test("everyone has their own, and what is typed is checked", async () => {
	const db = world();
	assert.deepEqual([await isSiteOwner(db.client, U), await isSiteOwner(db.client, OTHER)], [true, false]);
	for (const [change, problem] of [[{ name: " " }, "name"], [{ website: "not a site" }, "website"], [{ accounts: ["janehomes"] }, "accounts"], [{ industry: "made-up" }, "industry"], [{ area: "atlantis" }, "area"], [{ website: "", accounts: [] }, "pages"]] as const) {
		await assert.rejects(addClient(db.client, U, { ...FIELDS, ...change }), new RegExp(`^SiteAiError: ${problem}$|${problem}`));
	}
	assert.equal(db.tables.client_plans.length, 0);
	const id = await withClient(db);
	const { clients } = await listClients(db.client, U);
	assert.deepEqual([clients[0].website, clients[0].accounts[0].handle, clients[0].shared], ["https://homes.com", "janehomes", false]);
	assert.equal(await changeClient(db.client, OTHER, id, { shared: true }), false);
	assert.equal(await removeClient(db.client, OTHER, id), false);
	assert.equal((await listClients(db.client, OTHER)).clients.length, 0);
	assert.ok(await addClient(db.client, OTHER, FIELDS));
	assert.deepEqual([(await listClients(db.client, OTHER)).clients.length, (await listClients(db.client, U)).clients.length], [1, 1]);
	assert.equal(await removeClient(db.client, U, id), true);
});

test("a plan runs on the maker's own Claude key, and not at all without one", async () => {
	const db = world();
	const id = await withClient(db);
	reply = () => answer();
	await assert.rejects(runClientStep(db.client, U, id, "plan", "English"), /Add your .* key/);
	assert.equal(sent.length, 0);
	await saveOwnKey(db.client, U, "anthropic", KEY);
	assert.equal((await listClients(db.client, U)).hasClaude, true);
	await assert.rejects(runClientStep(db.client, OTHER, id, "plan", "English"));
	await runClientStep(db.client, U, id, "plan", "Spanish");
	assert.deepEqual([sent.length, sent[0].key], [1, KEY]);
	assert.ok(sent[0].prompt.includes("Write in Spanish") && !sent[0].prompt.includes("site.example") && !sent[0].prompt.includes(U) && !sent[0].prompt.includes("Jane Homes"));
	assert.deepEqual(db.tables.provider_usage.map((r) => [r.billed_to, r.capability, r.output_units]), [["user_key", "client_plan", 9]]);
	const [client] = (await listClients(db.client, U)).clients;
	assert.deepEqual([client.report?.ideas[0].opening, client.running, Boolean(client.madeAt)], ["What $900k buys here", false, true]);
	// The client's own account is in the industry's list: its posts are not a competitor's.
	assert.deepEqual([...new Set(client.report?.marketPosts.map((p) => p.account))], ["nychomes"]);
	assert.deepEqual(client.report?.watch?.map((w) => [w.name, w.profileUrl]), [["nychomes", "https://www.instagram.com/nychomes"]]);
});

test("without a key of their own the site's owner uses the site's, and nobody else does", async () => {
	const db = world();
	const id = await withClient(db);
	Object.assign(db.tables.site_ai[0], { sealed_key: seal("site-ai", "anthropic", SITE_KEY), model: "claude-opus-9" });
	reply = () => answer();
	assert.deepEqual([(await listClients(db.client, U)).siteKey, (await listClients(db.client, OTHER)).siteKey], [true, false]);
	await runClientStep(db.client, U, id, "plan", "English");
	assert.deepEqual(sent.map((s) => s.key), [SITE_KEY]);
	const others = await addClient(db.client, OTHER, FIELDS);
	await assert.rejects(runClientStep(db.client, OTHER, others, "plan", "English"), /Add your .* key/);
	assert.equal(sent.length, 1);
	await saveOwnKey(db.client, U, "anthropic", KEY);
	assert.equal((await listClients(db.client, U)).siteKey, false);
});

test("a plan that fails leaves the last one, and the next does not repeat it", async () => {
	const db = world();
	const id = await withClient(db);
	await saveOwnKey(db.client, U, "anthropic", KEY);
	reply = () => answer();
	await runClientStep(db.client, U, id, "plan", "English");
	reply = null;
	await assert.rejects(runClientStep(db.client, U, id, "plan", "English"));
	const [client] = (await listClients(db.client, U)).clients;
	assert.deepEqual([client.running, client.report?.ideas.length], [false, 1]);
	reply = () => answer("Another");
	await runClientStep(db.client, U, id, "plan", "English");
	assert.match(sent.at(-1)?.prompt ?? "", /already given:\\n- What \$900k buys here/);
});

test("the page opens for its maker, for others once its link is on, and says nothing of who made it", async () => {
	const db = world();
	const id = await withClient(db);
	assert.equal(await sharedPlan(db.client, TOKEN, U), null);
	await saveOwnKey(db.client, U, "anthropic", KEY);
	reply = () => answer();
	await runClientStep(db.client, U, id, "plan", "English");
	assert.equal((await sharedPlan(db.client, TOKEN, U))?.plan.shared, false);
	assert.deepEqual([await sharedPlan(db.client, TOKEN, OTHER), await sharedPlan(db.client, TOKEN, null), await sharedPlan(db.client, "%", null)], [null, null, null]);
	await changeClient(db.client, U, id, { shared: true });
	db.tables.access_products = [
		{ id: OTHER, name: "Posting", summary: "We post.", amount: 500, setup_fee: 500, billing: "monthly", unlocks: [], on_sale: true, on_client_plans: true, position: 0, link_name: null },
		{ id: U, name: "Hidden", summary: "", amount: 9, billing: "monthly", unlocks: [], on_sale: false, on_client_plans: true, position: 1, link_name: null },
	];
	const page = (await sharedPlan(db.client, TOKEN, null))?.plan;
	assert.equal(page?.report.summary, "Film tours.");
	assert.equal(page?.packages[0].setupFee, "500.00");
	assert.ok(!JSON.stringify(page).includes(U) && !JSON.stringify(page).includes("site.example") && !JSON.stringify(page).includes(TOKEN));
	await changeClient(db.client, U, id, { shared: false });
	assert.equal(await sharedPlan(db.client, TOKEN, null), null);
});

test("a client's plan steers only its maker's pipelines", async () => {
	const db = world();
	const id = await withClient(db);
	db.tables.client_plans[0].id = "00000000-0000-4000-8000-0000000000aa";
	const steer = clientSteerId(String(db.tables.client_plans[0].id));
	assert.ok(id);
	await saveOwnKey(db.client, U, "anthropic", KEY);
	reply = () => answer();
	await runClientStep(db.client, U, String(db.tables.client_plans[0].id), "plan", "English");
	const choice = { where: "account", listId: steer };
	assert.equal(await accountSteerLine(db.client, U, choice), 'For first-time buyers. Openings to look for: "What $900k buys here".');
	assert.equal(await accountSteerLine(db.client, OTHER, choice), "");
	assert.equal(await planOfSteer(db.client, U, planSteerId(OTHER)), null);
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
	assert.equal(sitePathProblem(CLIENT_PLAN_PATH), null);
	assert.ok(isClientPlanToken(CLIENT_PLAN_SAMPLE_TOKEN) && !isClientPlanToken("spring-launch") && !isClientPlanToken("0".repeat(31)));
	assert.deepEqual([openSitePath("press"), openSitePath(CLIENT_PLAN_PATH)], ["/press", `/plan/${CLIENT_PLAN_SAMPLE_TOKEN}`]);
	assert.ok(sitePathProblem("plan/more") && sitePathProblem("guest"));
});

test("the estimate: posts in each place, then a share at each step", () => {
	const base = { posts: 3, accounts: 2, newPlaces: 10, views: 1000, newViews: 100, ads: 600, cpm: 20, click: 1, lead: 10, sale: 50, value: 200 };
	const e = estimateMonth(base);
	assert.deepEqual(Object.values(e).map((n) => Math.round(n * 1000) / 1000), [156, 69_000, 690, 69, 34.5, 6900]);
	assert.equal(estimateMonth({ ...base, cpm: 0 }).views, 39_000);
	assert.equal(estimateMonth({ ...base, posts: Number.NaN, ads: -5 }).views, 0);
	const post = (views: number | null, times: number | null) => ({ accountId: "", account: "", platform: "", url: "", text: "", postedAt: null, views, likes: null, comments: null, shares: null, times, sourceUrl: "" });
	assert.equal(usualViews([post(3000, 3), post(900, 1.5), post(null, 4), post(50, null)]), 600);
	assert.equal(usualViews([]), null);
});
