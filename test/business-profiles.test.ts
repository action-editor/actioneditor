/**
 * A person's industry and area, and the public accounts kept for an industry: Claude is asked on
 * the site's key once, within its limits, and what a web page says is checked before it is kept.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fakeTables } from "./helpers/fake-tables";
import { placeRows } from "../lib/business/place-rows";
import { areasOf, readWebsite, slugOf } from "../lib/business/profile";
import { findIndustryAccounts, industryAccounts, lookUpBusiness } from "../lib/business/lookup";
import { findPlace, addIndustry, businessState, saveProfile, searchPlaces } from "../lib/business/store";
import { saveSiteAi, siteAiSettings } from "../lib/site-ai";

process.env.CREDENTIALS_KEY = "test-credentials-key";

const U = "00000000-0000-4000-8000-000000000001";
const KEY = "sk-ant-test-0123456789abcdefghij";
const HOBOKEN = "united-states/new-jersey/hoboken";
const MANHATTAN = "united-states/new-york/new-york";
const realFetch = globalThis.fetch;

type Sent = { model: string; messages: Array<{ role: string; content: unknown }>; tools: Array<Record<string, unknown>> };
let sent: Sent[] = [];
let replies: unknown[] = [];

const place = (id: string, label: string, kind: number, more = {}) => ({ id, label, kind, population: 0, lat: null, lon: null, ...more });
function world(over: Record<string, Record<string, unknown>[]> = {}) {
	const db = fakeTables({
		// The row's own defaults, which the database gives.
		site_ai: [{ id: true, sealed_key: null, model: null, profiles_on: false, accounts_on: false, monthly_limit: 200 }],
		provider_usage: [],
		site_industries: [
			{ id: "real-estate", label: "Real estate" },
			{ id: "gaming", label: "Gaming" },
		],
		places: [
			place("united-states", "United States", 0),
			place("united-states/new-jersey", "New Jersey, United States", 1),
			place(HOBOKEN, "Hoboken, New Jersey, United States", 2, { lat: 40.745, lon: -74.03 }),
			place(MANHATTAN, "New York, New York, United States", 2, { lat: 40.7484, lon: -73.9967 }),
			place("france/versailles", "Versailles, France", 2, { lat: 48.8, lon: 2.13, population: 85000 }),
			place("france/paris", "Paris, France", 2, { lat: 48.86, lon: 2.35, population: 11000000 }),
		],
		business_profiles: [],
		industry_accounts: [],
		industry_searches: [],
		user_social_connections: [],
		users: [{ id: U, email_opt_in: true }],
		...over,
	});
	Object.assign(db.unique, { business_profiles: ["user_id"], industry_searches: ["industry", "area"] });
	// supabase/migrations/20261228200000_business_profiles.sql, industry_accounts_in: tried on a real Postgres; here by hand.
	db.client.rpc = async (name: string, a: { p_industry: string; p_area: string; p_box: number }) => {
		assert.equal(name, "industry_accounts_in");
		const here = db.tables.places.find((p) => p.id === a.p_area && p.lat !== null) as { lat: number; lon: number } | undefined;
		const near = new Set([a.p_area, ...db.tables.places.filter((p) => here && p.lat !== null && Math.abs(Number(p.lat) - here.lat) <= a.p_box && Math.abs(Number(p.lon) - here.lon) <= a.p_box).map((p) => p.id as string)]);
		return { data: db.tables.industry_accounts.filter((r) => (r.industries as string[]).includes(a.p_industry) && (r.areas as string[]).some((x) => near.has(x))), error: null };
	};
	return db;
}
type World = ReturnType<typeof world>;

beforeEach(() => {
	sent = [];
	replies = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
		if (url.startsWith("https://api.anthropic.com/v1/models")) return reply({ data: [{ id: "claude-sonnet-9", type: "model" }, { id: "claude-opus-9", type: "model" }] });
		assert.equal(url, "https://api.anthropic.com/v1/messages");
		assert.equal(new Headers(init?.headers).get("x-api-key"), KEY);
		sent.push(JSON.parse(String(init?.body)) as Sent);
		const next = replies.shift();
		if (next && typeof next === "object" && "refuse" in next) return reply({ error: { type: "invalid_request_error", message: next.refuse } }, 400);
		return next ? reply(next) : reply({ error: { type: "api_error", message: "down" } }, 500);
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const answer = (json: unknown, seen: string[] = []) => ({
	stop_reason: "end_turn",
	content: [{ type: "text", text: "Let me look." }, { type: "web_search_tool_result", content: seen.map((url) => ({ url })) }, { type: "text", text: JSON.stringify(json) }],
	usage: { input_tokens: 1000, output_tokens: 50, server_tool_use: { web_search_requests: 2 } },
});
async function on(db: World, more = {}) {
	await saveSiteAi(db.client, U, { key: KEY });
	await saveSiteAi(db.client, U, { profilesOn: true, accountsOn: true, ...more });
}
const profile = (db: World) => db.tables.business_profiles[0];

test("the site's key is sealed, never answered back, and off until it is switched on", async () => {
	const db = world();
	await saveSiteAi(db.client, U, { key: KEY });
	assert.ok(!JSON.stringify(db.tables).includes(KEY));
	const settings = await siteAiSettings(db.client);
	assert.ok(!JSON.stringify(settings).includes(KEY));
	assert.deepEqual([settings.keyHint, settings.model, settings.profilesOn], ["ghij", "claude-opus-9", false]);
	assert.equal((await businessState(db.client, U)).canLookUp, false);
	await saveSiteAi(db.client, U, { profilesOn: true });
	assert.equal((await businessState(db.client, U)).canLookUp, true);
	await saveSiteAi(db.client, U, { key: null });
	assert.equal((await siteAiSettings(db.client)).keyHint, null);
	assert.equal((await businessState(db.client, U)).canLookUp, false);
	await assert.rejects(saveSiteAi(db.client, U, { key: "hello" }), /sk-ant/);
});

test("Claude is asked only about someone who said yes to the newsletter", async () => {
	const db = world({ users: [{ id: U, email_opt_in: false }] });
	await on(db);
	assert.equal((await businessState(db.client, U)).canLookUp, false);
});

test("a lookup keeps known industries and places, sends only public addresses, and is counted", async () => {
	const db = world();
	await on(db);
	await saveProfile(db.client, U, { website: "https://homes.com" });
	replies = [answer({ industries: ["real-estate", "made-up"], new_industry: "", reach: "local", places: [{ city: "Hoboken", state: "New Jersey", country: "United States" }, { city: "Nowhere", state: "New Jersey", country: "United States" }, { city: "", state: "", country: "Atlantis" }] })];
	await lookUpBusiness(db.client, U, ["https://www.instagram.com/jane"]);
	assert.deepEqual([profile(db).industries, profile(db).reach, profile(db).places, profile(db).filled_by], [["real-estate"], "local", [HOBOKEN, "united-states/new-jersey"], "claude"]);
	assert.equal(profile(db).lookup_started_at, null);
	const prompt = JSON.stringify(sent[0]);
	assert.ok(prompt.includes("https://homes.com") && prompt.includes("https://www.instagram.com/jane") && !prompt.includes(U));
	// A page Anthropic kept a copy of will do here.
	assert.deepEqual(sent[0].tools.map((t) => [t.name, typeof t.max_uses, t.use_cache]), [["web_fetch", "number", undefined], ["web_search", "number", undefined]]);
	const [used] = db.tables.provider_usage;
	assert.deepEqual([used.billed_to, used.input_units, used.output_units, used.cost_cents], ["site_key", 1000, 50, 2]);
});

test("what the person says during a lookup stands", async () => {
	const db = world();
	await on(db);
	await saveProfile(db.client, U, { website: "https://homes.com" });
	const play = globalThis.fetch;
	globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
		await saveProfile(db.client, U, { industries: ["gaming"] });
		return play(...args);
	}) as typeof fetch;
	replies = [answer({ industries: ["real-estate"], new_industry: "", reach: "local", places: [] })];
	await lookUpBusiness(db.client, U, []);
	assert.deepEqual([profile(db).industries, profile(db).filled_by], [["gaming"], "person"]);
});

test("a failed lookup frees the profile, still counts, and stops at the limits", async () => {
	const db = world();
	await on(db);
	await saveProfile(db.client, U, { website: "https://homes.com" });
	for (let i = 0; i < 3; i++) await assert.rejects(lookUpBusiness(db.client, U, []), /Claude/);
	assert.equal(profile(db).lookup_started_at, null);
	await assert.rejects(lookUpBusiness(db.client, U, []), /not available/);
	assert.equal(sent.length, 3);
	await saveSiteAi(db.client, U, { monthlyLimit: 3 });
	assert.equal((await businessState(db.client, U)).canFindAccounts, false);
});

test("a paused turn is sent back whole and goes on", async () => {
	const db = world();
	await on(db);
	await saveProfile(db.client, U, { website: "https://homes.com" });
	replies = [{ stop_reason: "pause_turn", content: [{ type: "server_tool_use", id: "x" }], usage: { input_tokens: 5 } }, answer({ industries: ["gaming"], new_industry: "", reach: "unknown", places: [] })];
	await lookUpBusiness(db.client, U, []);
	assert.deepEqual(sent[1].messages[1], { role: "assistant", content: [{ type: "server_tool_use", id: "x" }] });
	assert.deepEqual([profile(db).industries, profile(db).reach, db.tables.provider_usage[0].input_units], [["gaming"], null, 1005]);
});

test("a new industry joins the list only as a short plain name", async () => {
	const db = world();
	assert.equal(await addIndustry(db.client, "Drone  services"), "drone-services");
	for (const bad of ["Visit https://spam.example now", "<b>x</b>", "a b c d e f", "x".repeat(60), ""]) assert.equal(await addIndustry(db.client, bad), null, bad);
	assert.equal(db.tables.site_industries.length, 3);
});

const TOPIC = "https://www.tiktok.com/discover/homes-for-sale";
const listed = (over = {}) => ({ name: "NYC Homes", profile_url: "https://www.instagram.com/nychomes", about: "Tours", source_url: "https://list.example/top/", city: "New York", state: "New York", country: "United States", ...over });

const postOf = (handle: string) => `https://www.instagram.com/${handle}/reel/1`;
const post = (handle: string) => ({ account: `https://www.instagram.com/${handle}`, url: postOf(handle), text: `By ${handle}`, posted_on: "2026-12-01", views: "5000", likes: "", comments: "", shares: "" });

test("accounts are searched once for an area and its neighbours, and kept under their own city", async () => {
	const db = world();
	await on(db);
	replies = [answer({ accounts: [listed(), listed({ profile_url: "https://www.instagram.com/remembered", source_url: "https://never-seen.example" }), listed({ profile_url: "https://evil.example/x" })], posts: [post("nychomes"), post("remembered"), post("someone")] }, ["https://list.example/top", ...["nychomes", "remembered", "someone"].map(postOf)]), answer({ working: [{ what: "Price-first tours", format: "pov", source_url: "https://news.example/a" }, { what: "Made up", format: "", source_url: "https://never-seen.example" }, { what: "Tours with 24K likes", format: "", source_url: TOPIC }] }, ["https://news.example/a", TOPIC])];
	await findIndustryAccounts(db.client, U, "real-estate", HOBOKEN);
	// Accounts are looked for on the platforms only; what works is said by articles, so that question is open.
	const searches = sent.map((s) => s.tools.find((t) => t.name === "web_search")?.allowed_domains as string[] | undefined);
	assert.deepEqual([searches.length, searches[0]?.includes("instagram.com"), searches[1]], [2, true, undefined]);
	// A page about many posts puts one post's numbers beside another: it is asked for none, and is no source.
	assert.deepEqual(db.tables.industry_findings.map((f) => f.what), ["Price-first tours"]);
	for (const s of sent) assert.match(String(s.messages[0].content), /take no number of a post from it/);
	assert.deepEqual(db.tables.industry_accounts.map((a) => [a.handle, a.areas]), [["nychomes", [MANHATTAN]]]);
	// Numbers a page gave are kept for the accounts that were, and do not say who asked.
	assert.deepEqual(db.tables.industry_posts.map((p) => [p.account_id, p.views, p.via]), [[db.tables.industry_accounts[0].id, 5000, "web"]]);
	assert.ok(!JSON.stringify(db.tables.industry_posts).includes(U));
	// No population for the United States: Claude picks the largest cities near it.
	assert.match(String(sent[0].messages[0].content), /two or three cities with the most people within about 35 miles/);
	assert.equal((await industryAccounts(db.client, "real-estate", HOBOKEN)).accounts.length, 1);
	await findIndustryAccounts(db.client, U, "real-estate", MANHATTAN);
	await findIndustryAccounts(db.client, U, "real-estate", HOBOKEN);
	assert.equal(sent.length, 2);
	// Another industry is another search, and names the largest cities where they are known.
	replies = [answer({ accounts: [] })];
	await findIndustryAccounts(db.client, U, "gaming", "france/versailles");
	assert.match(String(sent[2].messages[0].content), /these cities near it: Paris, France/);
	await findIndustryAccounts(db.client, U, "gaming", "france/versailles");
	// What works could not be asked; the accounts stand and are not searched again.
	assert.equal(sent.length, 4);
	assert.deepEqual(await industryAccounts(db.client, "gaming", "france/versailles"), { accounts: [], searched: true });
});

test("a search for more adds to what is kept, names what is known, and a failed one takes nothing away", async () => {
	const db = world();
	await on(db);
	const page = "https://list.example/top";
	const working = answer({ working: [] });
	replies = [answer({ accounts: [listed()], posts: [] }, [page]), working];
	await findIndustryAccounts(db.client, U, "real-estate", HOBOKEN);
	replies = [answer({ accounts: [listed({ profile_url: "https://www.instagram.com/newagent" }), listed({ last_post_on: "2026-12-01" })], posts: [] }, [page]), working];
	await findIndustryAccounts(db.client, U, "real-estate", HOBOKEN, true);
	assert.match(String(sent[2].messages[0].content), /known already[\s\S]*instagram\.com\/nychomes/);
	assert.deepEqual(db.tables.industry_accounts.map((a) => [a.handle, a.last_post_on]), [["nychomes", "2026-12-01"], ["newagent", db.tables.industry_accounts[1].last_post_on]]);
	const finished = db.tables.industry_searches[0].finished_at;
	await assert.rejects(findIndustryAccounts(db.client, U, "real-estate", HOBOKEN, true));
	assert.deepEqual([db.tables.industry_accounts.length, db.tables.industry_searches[0].finished_at], [2, finished]);
	// Not while one is running.
	db.tables.industry_searches[0].finished_at = null;
	await assert.rejects(findIndustryAccounts(db.client, U, "real-estate", HOBOKEN, true), /already being searched/);
});

test("sites that may not be searched are left out, and the question is asked again", async () => {
	const db = world();
	await on(db);
	const found = answer({ accounts: [listed()], posts: [] }, ["https://list.example/top"]);
	const asked = (n: number) => sent.slice(0, n).map((s) => s.tools.find((t) => t.name === "web_search")?.allowed_domains as string[] | undefined);
	replies = [{ refuse: "domains not accessible: ['x.com']" }, found];
	await findIndustryAccounts(db.client, U, "real-estate", HOBOKEN);
	assert.deepEqual([asked(2).map((sites) => [sites?.includes("x.com"), sites?.includes("instagram.com")]), db.tables.industry_accounts.length], [[[true, true], [false, true]], 1]);
	// A refusal that names none of them ends the limit.
	sent = [];
	replies = [{ refuse: "domains not accessible" }, found];
	await findIndustryAccounts(db.client, U, "real-estate", HOBOKEN, true);
	assert.deepEqual(asked(2).map((sites) => sites === undefined), [false, true]);
});

test("a search that fails can be tried again", async () => {
	const db = world();
	await on(db);
	await assert.rejects(findIndustryAccounts(db.client, U, "real-estate", "world"));
	assert.equal(db.tables.industry_searches.length, 0);
	await assert.rejects(findIndustryAccounts(db.client, U, "real-estate", "atlantis"), /Pick/);
});

test("nothing of this site's people is in what an industry is shown", async () => {
	const { readFileSync } = await import("node:fs");
	const sql = readFileSync(new URL("../supabase/migrations/20261228200000_business_profiles.sql", import.meta.url), "utf8");
	const body = sql.slice(sql.indexOf("function public.industry_accounts_in"), sql.indexOf("$$;"));
	assert.doesNotMatch(body, /business_profiles|user_social|public\.users/);
});

test("a website is a public address, kept without its query", () => {
	assert.equal(readWebsite(" Example.com/shop?token=1#x "), "https://example.com/shop");
	for (const bad of ["", "hello", "http://127.0.0.1", "http://localhost", "https://a:b@example.com", "ftp://example.com", "javascript:alert(1)", "https://x.internal", "https://example.com:8080"]) assert.equal(readWebsite(bad), null, bad);
});

test("a cities file becomes countries, states and cities, the largest of a shared name", () => {
	const rows = placeRows("id\tcity\tstate\tstate_abbr\tcounty\tlatitude\tlongitude\tcountry\tpopulation\n1\tAustin\tTexas\tTX\tTravis\t30.2\t-97.7\tUnited States\t\n2\tDumri\t\t\t\t1\t2\tIndia\t5\n3\tDumri\t\t\t\t3\t4\tIndia\t9\n4\tBanjul\t\t\t\t13\t-16\tGambia, The\t7\n");
	assert.deepEqual(rows.map((r) => r.id), ["united-states", "united-states/texas", "united-states/texas/austin", "india", "india/dumri", "the-gambia", "the-gambia/banjul"]);
	assert.deepEqual([rows[4].lat, rows[4].population, rows[2].search], [3, 9, " austin texas united states tx usa us"]);
	assert.equal(slugOf("São Paulo & Co"), "sao-paulo-and-co");
	assert.deepEqual(areasOf([{ id: HOBOKEN, label: "Hoboken, New Jersey, United States" }]).map((a) => [a.id, a.label]), [[HOBOKEN, "Hoboken, New Jersey, United States"], ["united-states", "United States"], ["world", ""]]);
});

test("the picker's place search has an address of its own: /api/places is the filming places people keep", async () => {
	const { readFileSync } = await import("node:fs");
	const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
	assert.match(read("../app/api/places/route.ts"), /listPlaces[\s\S]*export async function POST[\s\S]*createPlace/);
	assert.match(read("../lib/business/client.ts"), /\/api\/account\/business\/places\?q=/);
});

test("a city called City is found under its own name, and Kansas City stays itself", async () => {
	const db = world();
	db.tables.places.push(place("united-states/new-york", "New York, United States", 1), place("united-states/missouri/kansas-city", "Kansas City, Missouri, United States", 2), place("united-states/missouri/kansas", "Kansas, Missouri, United States", 2));
	const at = (city: string, state: string) => findPlace(db.client, { city, state, country: "United States" });
	assert.deepEqual([await at("New York City", "New York"), await at("New York", "New York"), await at("Kansas City", "Missouri"), await at("", "New York")], [MANHATTAN, MANHATTAN, "united-states/missouri/kansas-city", "united-states/new-york"]);
});

test("a place is found by what people call it: New York is the city first, also as NYC or a part of it, and a state typed after a name counts", async () => {
	const db = world();
	const cities = ["New York, New York, NY", "New City, New York, NY", "Brooklyn, Alabama, AL", "Brooklyn, New York, NY", "Bronx, New York, NY", "Manhattan, Kansas, KS", "Kansas City, Missouri, MO", "Kansas, Illinois, IL", "Austin, Texas, TX"];
	db.tables.places = placeRows(["city\tstate\tstate_abbr\tcountry\tpopulation\tlatitude\tlongitude", ...cities.map((c) => `${c.split(", ").join("\t")}\tUnited States\t\t\t`), "Usa\t\t\tJapan\t50000\t\t"].join("\n")) as never;
	const found = async (typed: string) => (await searchPlaces(db.client, typed)).map((p) => p.label.replace(", United States", ""));
	assert.deepEqual((await found("New York")).slice(0, 2), ["New York, New York", "New York"]);
	assert.deepEqual(await found("New York City"), ["New York, New York", "New City, New York"]);
	assert.equal((await found("new york, ny"))[0], "New York, New York");
	for (const typed of ["NYC", "Manhattan NY", "Queens", "queens, new york"]) assert.deepEqual(await found(typed), ["New York, New York"], typed);
	assert.deepEqual(await found("manhattan"), ["New York, New York", "Manhattan, Kansas"]);
	assert.deepEqual(await found("Manhattan, KS"), ["Manhattan, Kansas"]);
	assert.deepEqual([await found("brooklyn"), await found("Brooklyn NY"), await found("Brooklyn, AL"), await found("the Bronx")], [["Brooklyn, New York", "Brooklyn, Alabama"], ["Brooklyn, New York"], ["Brooklyn, Alabama"], ["Bronx, New York"]]);
	assert.deepEqual([(await found("kansas city"))[0], await found("austin texas")], ["Kansas City, Missouri", ["Austin, Texas"]]);
	assert.deepEqual([await found("USA"), await found("constructor"), await found("the"), await found("a")], [["United States", "Usa, Japan"], [], [], []]);
	const at = (city: string, state: string) => findPlace(db.client, { city, state, country: "United States" });
	assert.deepEqual([await at("Queens", "New York"), await at("New York", ""), await at("Manhattan", "Kansas"), await at("Brooklyn", "New York")], [MANHATTAN, MANHATTAN, "united-states/kansas/manhattan", "united-states/new-york/brooklyn"]);
});
