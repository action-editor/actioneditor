/**
 * plan-page.test.ts: who may change what on a plan at /plan/<name>, through its real routes: an open
 * plan by anyone, a client's plan and one its maker keeps by the maker alone while everyone with the
 * link comments and answers; blocks are checked and never written over someone else's; research goes
 * on a plan only by whoever made it.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { SESSION_COOKIE, signSessionCookie } from "../lib/ghl/sso";
import { LOCALES } from "../lib/i18n/locales";
import { PROMOTION_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { AppRequest } from "../src/web/http";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";

const MAKER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const OWNER = "00000000-0000-4000-8000-000000000003";
const CLIENT = "00000000-0000-4000-8000-0000000000aa";
const POST = "00000000-0000-4000-8000-0000000000bb";
const TOKEN = "0123456789abcdef0123456789abcdef";
const saved = { fetch: globalThis.fetch, env: { ...process.env } };
let db: FakeTables;

const plan = (id: string, slug: string, created_by: string | null, data: Record<string, unknown> = {}) => ({ id, kind: "promotion", slug, language: "en", blocks: [], status: "published", data: { title: slug, ...data }, created_by, created_at: "2026-12-29T00:00:00Z", updated_at: "2026-12-29T00:00:00Z" });
const entry = (id: string, page_id: string, page_key: string, entry_type: string, parent_id: string | null, block: Record<string, unknown>) => ({ id, page_kind: "promotion", page_id, page_key, entry_type, parent_id, block, position: 0, status: "shown", author_user_id: null, author_name: "", created_at: "2026-12-29T00:00:00Z" });

beforeEach(() => {
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: "https://db.example", SUPABASE_SERVICE_ROLE_KEY: "x", GHL_SHARED_SECRET: "test-secret", ADMIN_EMAILS: "owner@site.example" });
	db = fakeTables({
		users: [{ id: MAKER, email: "maker@site.example" }, { id: OTHER, email: "other@site.example" }, { id: OWNER, email: "owner@site.example" }],
		pages: [plan("p-open", "spring-launch", null), plan("p-kept", "kept", MAKER, { locked: true }), plan("p-client", TOKEN, MAKER, { locked: true })],
		page_entries: [
			entry("00000000-0000-4000-8000-0000000000b1", "p-kept", "kept", "platform", null, { name: "TikTok" }),
			entry(POST, "p-kept", "kept", "content", "00000000-0000-4000-8000-0000000000b1", { is_post: true, title: "Tour" }),
		],
		client_plans: [{ id: CLIENT, user_id: MAKER, token: TOKEN, shared: false, name: "Jane Homes", website: "", accounts: [], industry: null, area: "world", report: { summary: "Film tours." }, made_at: "2026-12-28T00:00:00Z", started_at: null }],
	});
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		assert.ok(request.url.startsWith("https://db.example/"), request.url);
		return fakeRest(db, request);
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = saved.fetch;
	process.env = { ...saved.env };
});

function send(method: string, body: unknown, viewer: string | null) {
	return new AppRequest("https://site.example/api/plan/x", { method, headers: { "content-type": "application/json", ...(viewer ? { cookie: `${SESSION_COOKIE}=${signSessionCookie(viewer)}` } : {}) }, body: JSON.stringify(body) });
}
async function page(planId: string, body: unknown, viewer: string | null) {
	const { PUT } = await import("../app/api/plan/[planId]/page/route");
	const res = await PUT(send("PUT", body, viewer), { params: Promise.resolve({ planId }) });
	return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function content(planId: string, body: unknown, viewer: string | null) {
	const { PATCH } = await import("../app/api/plan/[planId]/content/[contentId]/route");
	return (await PATCH(send("PATCH", body, viewer), { params: Promise.resolve({ planId, contentId: POST }) })).status;
}
const row = (slug: string) => db.tables.pages.find((p) => p.slug === slug) as { blocks: unknown[]; data: Record<string, unknown> };
const BLOCKS = [{ id: "a", type: "heading", props: { text: "Hello", sub: "" } }, { id: "b", type: "plan-platforms", props: {} }];

test("anyone lays out an open plan; one its maker keeps, only the maker and the site's owner", async () => {
	assert.equal((await page("spring-launch", { blocks: BLOCKS, before: null }, null)).status, 200);
	assert.deepEqual(row("spring-launch").blocks, sanitizePageBlocks(PROMOTION_KIND, BLOCKS));
	for (const [viewer, status] of [[null, 403], [OTHER, 403], [MAKER, 200]] as const) assert.equal((await page("kept", { blocks: BLOCKS, before: null }, viewer)).status, status);
	assert.equal((await page("kept", { blocks: null, before: row("kept").blocks }, OWNER)).status, 200);
	assert.deepEqual(row("kept").blocks, []);
	assert.equal((await page("nothing-here", { blocks: BLOCKS, before: null }, MAKER)).status, 404);
});

test("the site's owner may leave laying plans out to people who are signed in", async () => {
	db.tables.page_kinds = [];
	const { sanitizeKindSettings } = await import("../lib/pages/kind-settings");
	assert.equal(sanitizeKindSettings(PROMOTION_KIND, { layout: [], permissions: { visitors: { build: false } } }).permissions.visitors.build, false);
	assert.equal("build" in sanitizeKindSettings(PROMOTION_KIND, { layout: [], permissions: { visitors: {} } }).permissions.visitors, false);
});

test("a page changed by someone else meanwhile is not written over, whatever order its keys come back in", async () => {
	await page("spring-launch", { blocks: BLOCKS, before: null }, null);
	const stale = await page("spring-launch", { blocks: [BLOCKS[1]], before: null }, null);
	assert.deepEqual([stale.status, stale.body.conflict, row("spring-launch").blocks.length], [409, true, 2]);
	const turned = row("spring-launch").blocks.map((b) => Object.fromEntries(Object.entries(b as object).reverse()));
	assert.equal((await page("spring-launch", { blocks: [BLOCKS[1]], before: turned }, null)).status, 200);
});

test("blocks are checked as every page's are", async () => {
	for (const bad of [[{ id: "a", type: "editor", props: {} }], [{ id: "a", type: "button", props: { label: "x", href: "javascript:alert(1)" } }], "no", [BLOCKS[0], BLOCKS[0]]]) {
		const res = await page("spring-launch", { blocks: bad, before: null }, null);
		assert.equal(res.status, 400, JSON.stringify(bad));
	}
	assert.deepEqual(row("spring-launch").blocks, []);
});

test("with the link, people answer a kept plan's posts and change nothing else", async () => {
	assert.equal(await content("kept", { post_status: "approved" }, null), 200);
	assert.equal((db.tables.page_entries.find((e) => e.id === POST)?.block as { post_status: string }).post_status, "approved");
	assert.equal(await content("kept", { title: "Mine now" }, OTHER), 403);
	assert.equal(await content("kept", { post_status: "rejected", title: "Mine now" }, null), 403);
	assert.equal(await content("kept", { title: "Better" }, MAKER), 200);
});

test("only its maker keeps a plan to themselves", async () => {
	assert.equal((await page("spring-launch", { locked: true }, OTHER)).status, 403);
	assert.equal((await page("kept", { locked: false }, OWNER)).status, 403);
	assert.equal((await page("kept", { locked: false }, MAKER)).status, 200);
	assert.equal((await page("kept", { blocks: BLOCKS, before: null }, null)).status, 200);
});

test("a client's plan is its maker's alone, the site's owner included, and nobody else's while its link is off", async () => {
	for (const viewer of [null, OTHER, OWNER]) assert.equal((await page(TOKEN, { blocks: BLOCKS, before: null }, viewer)).status, 404);
	db.tables.client_plans[0].shared = true;
	for (const viewer of [null, OTHER, OWNER]) assert.equal((await page(TOKEN, { blocks: BLOCKS, before: null }, viewer)).status, 403);
	assert.equal((await page(TOKEN, { blocks: BLOCKS, before: null }, MAKER)).status, 200);
	const { PUT } = await import("../app/api/plan/[planId]/route");
	assert.equal((await PUT(send("PUT", {}, OTHER), { params: Promise.resolve({ planId: "f".repeat(32) }) })).status, 400);
});

test("research goes on a plan by whoever made it, and says nothing of who that is", async () => {
	for (const viewer of [null, OTHER, OWNER]) assert.equal((await page("spring-launch", { research: CLIENT }, viewer)).status, 403);
	const on = await page("spring-launch", { research: CLIENT }, MAKER);
	assert.equal(on.status, 200);
	assert.equal((on.body.plan as { report: { summary: string } }).report.summary, "Film tours.");
	assert.ok(!JSON.stringify(on.body).includes(MAKER) && !JSON.stringify(on.body).includes(TOKEN));
	assert.equal(row("spring-launch").data.research, CLIENT);
	assert.equal((await page("spring-launch", { research: null }, null)).status, 200);
	assert.equal(row("spring-launch").data.research, null);
});

test("the plan page's words, and a name for every block it can hold, are there in every language", async () => {
	const { readFileSync } = await import("node:fs");
	const read = (locale: string, file: string) => JSON.parse(readFileSync(`lib/i18n/messages/${locale}/${file}.json`, "utf8"));
	const words = Object.keys(read("en", "publicPages").planClient.page);
	for (const locale of LOCALES) {
		for (const k of words) assert.ok(read(locale, "publicPages").planClient.page[k], `${locale} planClient.page.${k}`);
		for (const type of PROMOTION_KIND.blockTypes) assert.ok(read(locale, "editorSettings").myPage.blocks[type]?._name, `${locale} block ${type}`);
	}
});
