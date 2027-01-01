/**
 * The accounts the site's owner names as the first to learn from in an industry and area (/admin → Site AI),
 * through their route: kept in the list everyone in the industry shares, read with the owner's own Apify
 * key, and first in what Claude is told for a plan.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { WebQuestion } from "../integrations/anthropic";
import { findIndustryAccounts } from "../lib/business/lookup";
import { type Ask, askForPlan } from "../lib/business/plan-store";
import { saveProviderConnection } from "../lib/credentials/provider-credentials";
import { apify } from "./helpers/fake-apify";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, OTHER, OWNER, planWorld, useSite } from "./helpers/plan-world";

const [ANA, CAL] = ["f1", "f2"].map((end) => `00000000-0000-4000-8000-${end.padStart(12, "0")}`);
const BAKERY = { industry: "bakery", area: "world" };
const TOWN = "narnia/cair";
const account = (id: string, platform: string, handle: string, more = {}) => ({ id, platform, handle, profile_url: `https://www.${platform}.com/@${handle}`, name: handle, about: "Cakes", style: "", source_url: "", industries: ["bakery"], areas: ["world"], last_post_on: null, usual_views: null, found_at: "2026-12-01T00:00:00Z", posts_read_at: null, picked_at: null, ...more });

let db: FakeTables;
let restore: () => void;
let read: string[] = [];
beforeEach(() => {
	read = [];
	db = planWorld();
	db.tables.site_industries = [{ id: "bakery", label: "Bakery" }];
	db.tables.places = [{ id: TOWN, label: "Cair, Narnia", kind: 2, population: 5, lat: 1, lon: 1 }];
	db.tables.industry_accounts = [account(CAL, "tiktok", "cal"), account(ANA, "youtube", "Ana")];
	// supabase/migrations/20270102400000_picked_accounts.sql, industry_accounts_in: tried on a real Postgres; here by hand.
	db.client.rpc = async (name: string, { p_industry, p_area }: Record<string, string>) => {
		if (name !== "industry_accounts_in") return { data: [], error: null };
		const there = db.tables.industry_accounts.filter((a) => (a.industries as string[]).includes(p_industry) && (a.areas as string[]).includes(p_area));
		return { data: there.map((a) => ({ ...a, area: null, picked: a.picked_at != null })).sort((a, b) => Number(b.picked) - Number(a.picked)), error: null };
	};
	const runs = apify((input, url) => {
		const videos = (n: number, more: (i: number) => object) => Array.from({ length: 4 }, (_, i) => ({ id: `${n}${i}`, ...more(i) }));
		const at = (i: number) => new Date(Date.now() - (i + 1) * 86_400_000).toISOString();
		const asked = JSON.stringify(input);
		read.push(asked);
		return url.includes("youtube")
			? videos(1, (i) => ({ url: `https://www.youtube.com/watch?v=1${i}`, title: `Cake ${i}`, date: at(i), viewCount: i ? 100 : 5000, input: "https://www.youtube.com/@Ana" }))
			: videos(2, (i) => ({ webVideoUrl: `https://www.tiktok.com/@ben/video/2${i}`, text: `Loaf ${i}`, createTimeISO: at(i), playCount: i ? 100 : 3000, authorMeta: { name: "ben" } }));
	});
	restore = useSite(
		() => db,
		async (request) => runs(request.url, { method: request.method, headers: request.headers, ...(request.method === "POST" ? { body: await request.text() } : {}) }),
	);
});
afterEach(() => restore());

type Method = "GET" | "PUT" | "POST" | "DELETE";
const site = async (method: Method, viewer: string | null, given: Record<string, unknown> = BAKERY) => {
	const route = await import("../app/api/site/picked-accounts/route");
	return ask(route[method], method, {}, viewer, method === "GET" ? undefined : given, method === "GET" ? { query: `?${new URLSearchParams(given as Record<string, string>)}` } : {});
};
const names = (body: Record<string, unknown>) => (body.accounts as Array<{ name: string }>).map((a) => a.name);
const row = (id: string) => db.tables.industry_accounts.find((a) => a.id === id);

test("only the site's owner names accounts, for an industry and place of the lists", async () => {
	const before = JSON.stringify(db.tables.industry_accounts);
	for (const method of ["GET", "PUT", "POST", "DELETE"] as const) for (const [viewer, status] of [[null, 401], [OTHER, 403]] as const) assert.equal((await site(method, viewer, { ...BAKERY, typed: "https://www.tiktok.com/@ben", id: ANA })).status, status, `${method} ${viewer}`);
	assert.equal(JSON.stringify(db.tables.industry_accounts), before);
	assert.deepEqual((await site("GET", OWNER)).body, { accounts: [], due: 0, usd: 0, hasApify: false });
	for (const given of [{ industry: "", area: "world" }, { industry: "bakery", area: "Cair Paravel" }, { industry: "bakery" }]) assert.equal((await site("PUT", OWNER, { ...given, typed: "x" })).status, 400, JSON.stringify(given));
	const unknown = await site("PUT", OWNER, { industry: "smithy", area: "world", typed: "https://www.tiktok.com/@ben" });
	assert.deepEqual([unknown.status, unknown.body.error], [400, "Pick an industry and a place from the lists."]);
	assert.equal((await site("DELETE", OWNER, { ...BAKERY, id: "x" })).status, 400);
});

test("a named account joins the list everyone shares once, in the owner's words, and loses only its mark when it is taken off", async () => {
	const typed = " https://www.youtube.com/@ana | Ana's cakes | Says the price of a cake first \n\nhttps://www.tiktok.com/@ben\nnot a profile | x\nhttps://www.instagram.com/p/abc";
	const { status, body } = await site("PUT", OWNER, { industry: "bakery", area: TOWN, typed });
	assert.deepEqual([status, names(body).sort(), body.refused, body.due], [200, ["Ana's cakes", "ben"], ["not a profile | x", "https://www.instagram.com/p/abc"], 2]);
	// The one that was there is the same account, whatever the capitals of its handle.
	assert.deepEqual(db.tables.industry_accounts.map((a) => [a.handle, a.name, a.about, a.areas, a.picked_at !== null]), [["cal", "cal", "Cakes", ["world"], false], ["Ana", "Ana's cakes", "Says the price of a cake first", ["world", TOWN], true], ["ben", "ben", "", [TOWN], true]]);
	assert.ok(!JSON.stringify(db.tables.industry_accounts).includes(OWNER), "who named them is not kept");
	const off = await site("DELETE", OWNER, { industry: "bakery", area: TOWN, id: ANA });
	assert.deepEqual([names(off.body), db.tables.industry_accounts.length, row(ANA)?.picked_at, row(ANA)?.areas], [["ben"], 3, null, ["world", TOWN]]);
});

test("their newest posts are read with the owner's own key, and only theirs", async () => {
	await site("PUT", OWNER, { ...BAKERY, typed: "https://www.youtube.com/@Ana\nhttps://www.tiktok.com/@ben" });
	const without = (await site("POST", OWNER)).body;
	assert.deepEqual([without.hasApify, without.due, read.length], [false, 2, 0]);
	await saveProviderConnection(db.client, OWNER, "apify", { apiKey: "apify_api_0123456789abcdefghij" }, { accountId: "z" });
	const offered = (await site("GET", OWNER)).body;
	assert.deepEqual([offered.hasApify, offered.due, Number(offered.usd) > 0 && Number(offered.usd) < 0.2], [true, 2, true]);
	const got = (await site("POST", OWNER)).body;
	assert.deepEqual([got.failed, got.due, got.usd, read.length], [[], 0, 0, 2]);
	assert.ok(!read.join().includes("cal"));
	assert.deepEqual([row(CAL)?.posts_read_at, typeof row(ANA)?.posts_read_at, db.tables.industry_posts.length], [null, "string", 8]);
	assert.deepEqual((got.accounts as Array<{ usualViews: number }>).map((a) => a.usualViews), [100, 100]);
});

test("a database that is not updated yet says so", async () => {
	const from = db.client.from;
	db.client.from = (table: string) => {
		const q = from(table);
		const update = q.update.bind(q);
		q.update = (change: Record<string, unknown>) => ("picked_at" in change ? { eq: async () => ({ error: { code: "PGRST204", message: "Could not find the 'picked_at' column" } }) } : update(change));
		return q;
	};
	const { pickAccounts } = await import("../lib/business/picked-accounts");
	await assert.rejects(pickAccounts(db.client, BAKERY, "https://www.youtube.com/@Ana"), /Update database/);
});

test("where only named accounts are known, others are still searched for", async () => {
	const asked: string[] = [];
	const claude = async ({ prompt }: WebQuestion) => {
		asked.push(prompt);
		return { json: { accounts: [], posts: [], working: [] }, seen: [], opened: [], said: new Map() };
	};
	await findIndustryAccounts(db.client, OWNER, "bakery", "world", false, claude);
	assert.equal(asked.length, 0, "some are known already");
	db.tables.industry_accounts = [account(ANA, "youtube", "Ana", { picked_at: "2026-12-30T00:00:00Z" })];
	await findIndustryAccounts(db.client, OWNER, "bakery", "world", false, claude);
	assert.match(asked[0], /do not list them again:\nhttps:\/\/www\.youtube\.com\/@Ana/);
});

test("Claude is told of the named ones first, and to start with them", async () => {
	let prompt = "";
	const claude = async (q: WebQuestion) => {
		prompt = q.prompt;
		return { json: { summary: "Film.", ideas: [{ opening: "Hello" }] }, seen: [], opened: [], said: new Map() };
	};
	const about: Ask = { pages: ["https://cakes.example"], industries: ["bakery"], area: "world", places: [], goals: [], language: "English", ownPosts: [], marketPosts: [], market: [], before: [], study: null };
	await askForPlan(db.client, claude, about);
	assert.ok(prompt.includes("\n1: cal, ") && !prompt.includes("picked"), "nothing is said of picked ones where there are none");
	await site("PUT", OWNER, { ...BAKERY, typed: "https://www.youtube.com/@Ana" });
	await askForPlan(db.client, claude, about);
	assert.match(prompt, /picked: chosen by hand as the best to learn from\):\n1: Ana, .*, picked\n2: cal, /);
	assert.match(prompt, /Start with those marked picked\./);
});
