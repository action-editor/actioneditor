/**
 * The first-visit question: goals are kept on the account, the question is asked once, and the
 * marketing lists hear only what they may.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { beehiivMarketingProvider } from "../integrations/beehiiv/provider";
import { setNewsletterOptIn } from "../lib/marketing";
import type { MarketingEvent, MarketingProvider } from "../lib/marketing/types";
import { GOALS, goalsIn } from "../lib/onboarding/goals";
import { callRoute, type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";
import { fakeTables } from "./helpers/fake-tables";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
process.env.GHL_SHARED_SECRET ||= "test-secret";
process.env.MARKETING_PROVIDERS = "none";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

const U = "00000000-0000-4000-8000-000000000001";
const PATH = "/api/account/onboarding";
const user = (over: DbRow = {}): DbRow => ({ id: U, email: "jane@example.com", name: null, goals: [], onboarded_at: null, email_opt_in: null, ...over });
const route = () => import("../app/api/account/onboarding/route");

test("a stored list is read back in order, once each, without anything unknown", () => {
	assert.deepEqual(goalsIn(["monetize-social", "x", "grow-following", "grow-following"]), ["grow-following", "monetize-social"]);
	assert.deepEqual(goalsIn(null), []);
	assert.deepEqual(goalsIn("sell-products"), []);
});

test("a guest is never asked and may not save", async () => {
	const asked = restDatabase({ users: [user()] });
	const { GET, PUT } = await route();
	assert.deepEqual((await callRoute(GET, PATH, {})).json, { signedIn: false, goals: [], onboarded: true });
	assert.equal((await callRoute(PUT, PATH, { method: "PUT", body: { done: true } })).status, 401);
	assert.equal(asked.length, 0);
});

test("answering keeps the goals and ends the question; changing them later keeps the first date", async () => {
	const row = user();
	restDatabase({ users: [row] });
	const { GET, PUT } = await route();
	assert.deepEqual((await callRoute(GET, PATH, { userId: U })).json, { signedIn: true, goals: [], onboarded: false, askNewsletter: false });
	const saved = await callRoute(PUT, PATH, { userId: U, method: "PUT", body: { goals: ["sell-services", "nope", "grow-following"], done: true } });
	assert.deepEqual([saved.status, saved.json], [200, { goals: ["grow-following", "sell-services"] }]);
	assert.deepEqual(row.goals, ["grow-following", "sell-services"]);
	const first = row.onboarded_at;
	assert.ok(first);
	assert.equal((await callRoute(GET, PATH, { userId: U })).json.onboarded, true);
	await callRoute(PUT, PATH, { userId: U, method: "PUT", body: { goals: [], done: true } });
	assert.deepEqual([row.goals, row.onboarded_at], [[], first]);
});

test("skipping ends the question and leaves the goals alone; a Settings change does not end it", async () => {
	const skipped = user({ goals: ["sell-products"] });
	restDatabase({ users: [skipped] });
	const { PUT } = await route();
	await callRoute(PUT, PATH, { userId: U, method: "PUT", body: { done: true } });
	assert.deepEqual(skipped.goals, ["sell-products"]);
	assert.ok(skipped.onboarded_at);
	const settings = user();
	restDatabase({ users: [settings] });
	await callRoute(PUT, PATH, { userId: U, method: "PUT", body: { goals: ["sell-products"] } });
	assert.equal(settings.onboarded_at, null);
	for (const body of [{}, { goals: "sell-products" }]) {
		assert.equal((await callRoute(PUT, PATH, { userId: U, method: "PUT", body })).status, 400);
	}
});

test("the newsletter is asked only where the site has one, and not of someone who said yes", async () => {
	const { GET } = await route();
	const ask = async (row: DbRow) => {
		restDatabase({ users: [row] });
		return (await callRoute(GET, PATH, { userId: U })).json.askNewsletter;
	};
	assert.equal(await ask(user()), false);
	process.env.MARKETING_PROVIDERS = "beehiiv";
	process.env.BEEHIIV_API_KEY = "k";
	try {
		assert.equal(await ask(user()), true);
		assert.equal(await ask(user({ email_opt_in: false })), true);
		assert.equal(await ask(user({ email_opt_in: true })), false);
		assert.equal(await ask(user({ email: null })), false);
	} finally {
		process.env.MARKETING_PROVIDERS = "none";
	}
});

test("BeeHiiv tags someone who said yes to the newsletter, and hears nothing about anyone else", async () => {
	process.env.BEEHIIV_API_KEY = "k";
	process.env.BEEHIIV_PUBLICATION_ID = "pub_1";
	const calls: { method: string; path: string; body: unknown }[] = [];
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		calls.push({ method: init?.method ?? "GET", path: new URL(url).pathname, body: JSON.parse(String(init?.body ?? "null")) });
		return new Response("{}", { status: 200 });
	}) as typeof fetch;
	const event = { type: "goals", goals: ["sell-products"], removed: ["sell-services"] } as const;
	const ctx = { supabase: null as never, stored: { user_id: U, provider: "beehiiv", external_id: "sub_1", status: "active", status_at: null } };
	const contact = { userId: U, email: "jane@example.com" };
	await beehiivMarketingProvider.handle(contact, { ...event, newsletter: false }, ctx);
	assert.equal(calls.length, 0);
	await beehiivMarketingProvider.handle(contact, { ...event, newsletter: true }, ctx);
	assert.deepEqual(
		calls.map((c) => [c.method, c.body]),
		[
			["POST", { tags: ["goal:sell-products"] }],
			["DELETE", { tags: ["goal:sell-services"] }],
		],
	);
	assert.ok(calls.every((c) => c.path.endsWith("/publications/pub_1/subscriptions/sub_1/tags")));
});

test("goals and social accounts said before the newsletter yes are told with it", async () => {
	const heard: MarketingEvent[] = [];
	const list: MarketingProvider = {
		id: "list",
		label: "List",
		configured: () => true,
		recordsSignUps: false,
		handle: async (_c, event) => {
			heard.push(event);
			return null;
		},
	};
	const db = fakeTables({ users: [user({ goals: ["sell-products"] })], marketing_subscriptions: [] }).client;
	await setNewsletterOptIn(db, { id: U, email: "jane@example.com" }, true, { source: "settings" }, [list]);
	assert.deepEqual(heard.map((e) => e.type), ["newsletter", "social_accounts", "goals"]);
	assert.deepEqual(heard[2], { type: "goals", goals: ["sell-products"], removed: GOALS.filter((g) => g !== "sell-products"), newsletter: true });
	heard.length = 0;
	await setNewsletterOptIn(db, { id: U, email: "jane@example.com" }, false, { source: "settings" }, [list]);
	assert.deepEqual(heard.map((e) => e.type), ["newsletter"]);
});
