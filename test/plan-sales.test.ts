/**
 * Whom a plan page is for and what it still offers: what somebody bought from it, by any method of payment, what
 * its pipeline posted, and what its people set by hand (lib/pages/plan-stage.ts, plan-sales.ts).
 */
import assert from "node:assert/strict";
import { planSums } from "../lib/pages/estimate";
import { afterEach, beforeEach, test } from "node:test";
import { buyNowPath, buyPath, isBuyPath, linkFromPlan } from "../lib/access/types";
import type { PlanPackage } from "../lib/business/client-plan";
import { clientPlanSeed } from "../lib/pages/client-plan-seed";
import { linkedBlocks } from "../lib/pages/links";
import { heldNames, planDeal } from "../lib/pages/plan-deal";
import { keepPlanSale, planSales } from "../lib/pages/plan-sales";
import { NO_TERMS, offerBlocks, offersLeft, planTerms, productOf, stageOf } from "../lib/pages/plan-stage";
import type { PageBlock } from "../lib/pages/types";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, EDITOR, MAKER, OPEN_PAGE, OTHER, OWN_PAGE, OWNER, PIPELINE, planWorld, POSTED, SCHEDULED, SECOND_PIPELINE, useSite, VIEWER } from "./helpers/plan-world";

const [SETUP, SMALL, MIDDLE, LARGE] = ["f1", "f2", "f3", "f4"].map((end) => `00000000-0000-4000-8000-${end.padStart(12, "0")}`);
const NOW = new Date("2027-01-20T12:00:00Z");
const PAID = { product: SMALL, at: "2027-01-08T00:00:00.000Z" };
const product = (id: string, name: string, amount: string, monthly: boolean, more = {}) => ({ id, name, summary: "", description: "", amount, currency: "USD", billing: monthly ? "monthly" : "one_time", unlocks: [], on_sale: true, visible: true, position: [SETUP, SMALL, MIDDLE, LARGE].indexOf(id), service: true, on_client_plans: monthly, setup_fee: null, ...more });
const went = (page_id: string, product_id: string, asked_at: string, more = {}) => ({ id: `${page_id}${product_id}${asked_at}`, page_id, product_id, user_id: OTHER, wish: false, asked_at, ...more });
const paid = (product_id: string, created_at: string, more = {}) => ({ id: `order-${created_at}`, user_id: OTHER, product_id: `access_${product_id}`, status: "completed", reversed_at: null, created_at, ...more });
const monthly = (product_id: string, created_at: string, more = {}) => ({ id: `sub-${created_at}`, user_id: OTHER, product_id: `access_${product_id}`, status: "active", auto_renews: true, current_period_end: "2027-02-10T00:00:00Z", created_at, ...more });

let db: FakeTables;
let restore: () => void;
let mails: Array<{ to: unknown; subject: string; text: string }>;
beforeEach(() => {
	db = planWorld();
	db.tables.access_products = [product(SETUP, "Set-up", "97", false), product(SMALL, "Posting", "500", true), product(MIDDLE, "Fan pages", "1000", true), product(LARGE, "Ads", "2000", true)];
	db.defaults.plan_sales = { asked_at: new Date().toISOString() };
	mails = [];
	restore = useSite(() => db, async (request) => {
		mails.push((await request.json()) as (typeof mails)[number]);
		return Response.json({ id: "sent" });
	});
	Object.assign(process.env, { RESEND_API_KEY: "re_test", AUTH_EMAIL_FROM: "hello@site.example", PUBLIC_APP_URL: "https://site.example" });
});
afterEach(() => restore());

const sold = async (pages: string[]) => [...(await planSales(db.client, pages, NOW))].map(([page, sales]) => [page, sales.map((s) => [s.productId, s.wish])]);

test("a page is for a client once something was bought there, they have something or its pipeline posts, unless its people say otherwise", () => {
	const nothing = { bought: false, posted: false };
	assert.equal(stageOf(NO_TERMS, nothing), "new");
	assert.equal(stageOf(NO_TERMS, { bought: true, posted: false }), "client");
	assert.equal(stageOf(NO_TERMS, { bought: false, posted: true }), "client");
	assert.equal(stageOf({ ...NO_TERMS, paid: PAID }, nothing), "client");
	assert.equal(stageOf({ ...NO_TERMS, stage: "new", paid: PAID }, { bought: true, posted: true }), "new");
	assert.equal(stageOf({ ...NO_TERMS, stage: "client" }, nothing), "client");
});

test("what a page keeps of it is checked when it is read", () => {
	assert.deepEqual(planTerms(null), NO_TERMS);
	for (const paid of ["x", SMALL, { product: SMALL }, { product: "x", at: PAID.at }, { product: SMALL, at: "soon" }]) assert.deepEqual(planTerms({ stage: "gone", paid, hide: "setup" }), NO_TERMS);
	assert.deepEqual(planTerms({ stage: "client", paid: { ...PAID, product: SMALL.toUpperCase() }, hide: ["setup", "setup", 3, "No Id"] }), { stage: "client", paid: PAID, hide: ["setup"] });
});

const packaged = (id: string, amount: string, monthly: boolean, linkName: string | null = null): PlanPackage => ({ id, name: id, summary: "", amount, currency: "USD", monthly, setupFee: null, linkName, path: `/buy/${linkName ?? id}`, listed: monthly });
const SOLD = [packaged(SETUP, "97.00", false, "set-up"), packaged(SMALL, "500.00", true), packaged(MIDDLE, "1000.00", true), packaged(LARGE, "2000.00", true)];

test("what they have is not offered again, nor a monthly plan that costs no more, and a dearer one is asked for", () => {
	const left = (...held: string[]) => offersLeft(SOLD, SOLD.filter((p) => held.includes(p.id))).map((p) => [p.id, p.move === true]);
	assert.deepEqual(left(), SOLD.map((p) => [p.id, false]));
	assert.deepEqual(left(SETUP), [[SMALL, false], [MIDDLE, false], [LARGE, false]]);
	assert.deepEqual(left(MIDDLE), [[SETUP, false], [LARGE, true]]);
	assert.deepEqual(left(SETUP, LARGE), []);
});

test("a button's product is found by its id or its link name, and its link carries the plan's name", () => {
	assert.equal(productOf(`/buy/${SMALL}?pay=1`, SOLD)?.id, SMALL);
	assert.equal(productOf("/buy/set-up", SOLD)?.id, SETUP);
	assert.deepEqual([productOf("/contact", SOLD), productOf("/buy/", SOLD)], [undefined, undefined]);
	assert.equal(linkFromPlan("/buy/set-up", "jane-homes"), "/buy/set-up?plan=jane-homes");
	assert.equal(linkFromPlan("/buy/set-up?pay=1", "jane-homes"), "/buy/set-up?pay=1&plan=jane-homes");
	assert.deepEqual([linkFromPlan("/buy/set-up", undefined), linkFromPlan("https://other.example/buy/set-up", "jane-homes"), linkFromPlan("#packages", "jane-homes")], ["/buy/set-up", "https://other.example/buy/set-up", "#packages"]);
	assert.equal(buyPath({ id: SETUP, link_name: "set-up" }, { now: true, plan: "jane-homes" }), "/buy/set-up?pay=1&plan=jane-homes");
	assert.equal(buyNowPath(`access_${SETUP}`), `/buy/${SETUP}?pay=1`);
	assert.deepEqual(["/buy/set-up?pay=1", "/buyers", "/plan/buy"].map(isBuyPath), [true, false, false]);
});

test("a payment belongs to the page its buyer came from last, and counts only while it holds", async () => {
	db.tables.plan_sales = [went(CLIENT_PAGE, SMALL, "2027-01-02T10:00:00Z"), went(OWN_PAGE, SMALL, "2027-01-05T10:00:00Z"), went(CLIENT_PAGE, SETUP, "2027-01-02T09:00:00Z"), went(OPEN_PAGE, LARGE, "2027-01-02T10:00:00Z")];
	db.tables.payment_subscriptions = [monthly(SMALL, "2027-01-03T10:00:00Z"), monthly(SMALL, "2027-01-06T10:00:00Z")];
	// Bought before they ever came from the page, so not from it; and nobody paid for the large one.
	db.tables.payment_orders = [paid(SETUP, "2027-01-01T10:00:00Z")];
	assert.deepEqual(await sold([CLIENT_PAGE, OWN_PAGE, OPEN_PAGE]), [[CLIENT_PAGE, [[SMALL, false]]], [OWN_PAGE, [[SMALL, false]]]]);
	assert.deepEqual(await sold([OWN_PAGE]), [[OWN_PAGE, [[SMALL, false]]]]);

	db.tables.payment_orders.push(paid(SETUP, "2027-01-02T09:05:00Z"));
	assert.deepEqual(await sold([CLIENT_PAGE]), [[CLIENT_PAGE, [[SETUP, false], [SMALL, false]]]]);
	// Given back, unpaid, or over: they do not have it.
	Object.assign(db.tables.payment_orders[1], { reversed_at: "2027-01-10T00:00:00Z" });
	Object.assign(db.tables.payment_subscriptions[0], { status: "cancelled", auto_renews: false, current_period_end: "2027-01-19T00:00:00Z" });
	Object.assign(db.tables.payment_subscriptions[1], { status: "pending" });
	assert.deepEqual(await sold([CLIENT_PAGE, OWN_PAGE]), []);
});

test("somebody who opens a payment is kept once with the page they came from, and again only after another page", async () => {
	const go = (pageId: string) => keepPlanSale(db.client, { pageId, productId: SMALL, userId: OTHER, wish: false });
	db.defaults.plan_sales = {};
	const kept: boolean[] = [];
	for (const [i, page] of [CLIENT_PAGE, CLIENT_PAGE, OWN_PAGE, CLIENT_PAGE].entries()) {
		kept.push(await go(page));
		const row = db.tables.plan_sales.at(-1) as { asked_at?: string };
		row.asked_at ??= `2027-01-0${i + 1}T00:00:00Z`;
	}
	assert.deepEqual(kept, [true, false, true, true]);
	assert.equal(db.tables.plan_sales.length, 3);
});

test("a database that is not updated yet has no sales, and its pages are drawn", async () => {
	db.missing.add("plan_sales");
	assert.deepEqual(await sold([CLIENT_PAGE]), []);
	const { stage, offers } = await planDeal(db.client, { id: OPEN_PAGE, pipelineId: null, terms: NO_TERMS }, { sells: true });
	assert.deepEqual([stage, offers.length], ["new", 4]);
});

test("a page's people are told what was bought and asked for, by name even when it is no longer sold", async () => {
	const deal = (terms = NO_TERMS, pipelineId: string | null = null, who = { sells: true, admin: true }) => planDeal(db.client, { id: CLIENT_PAGE, pipelineId, terms }, who);
	assert.deepEqual([(await deal()).stage, (await deal(NO_TERMS, SECOND_PIPELINE)).stage, (await deal(NO_TERMS, PIPELINE)).stage], ["new", "new", "client"]);
	// What only waits in the pipeline does not make them a client.
	db.tables.pipeline_queue = db.tables.pipeline_queue.filter((q) => ![SCHEDULED, POSTED].includes(q.id as string));
	assert.equal((await deal(NO_TERMS, PIPELINE)).stage, "new");

	db.tables.plan_sales = [went(CLIENT_PAGE, SMALL, "2026-12-01T00:00:00Z"), went(CLIENT_PAGE, LARGE, "2027-01-07T00:00:00Z", { wish: true, user_id: null })];
	db.tables.payment_subscriptions = [monthly(SMALL, "2026-12-01T00:01:00Z", { current_period_end: "2099-01-01T00:00:00Z" })];
	Object.assign(db.tables.access_products[1], { on_sale: false });
	const { stage, offers, deal: told } = await deal();
	assert.equal(stage, "client");
	assert.deepEqual(offers.map((p) => [p.name, p.move === true]), [["Set-up", false], ["Fan pages", true], ["Ads", true]]);
	assert.deepEqual(told.facts.map((f) => [f.what, f.name]), [["bought", "Posting"], ["asked", "Ads"]]);
	assert.deepEqual([told.usual, told.products?.map((p) => p.name)], ["client", ["Set-up", "Fan pages", "Ads"]]);
	assert.deepEqual([...(await heldNames(db.client, [{ pageId: CLIENT_PAGE, terms: NO_TERMS }, { pageId: OWN_PAGE, terms: { ...NO_TERMS, paid: { ...PAID, product: SETUP } } }, { pageId: OPEN_PAGE, terms: NO_TERMS }]))], [[CLIENT_PAGE, ["Posting"]], [OWN_PAGE, ["Set-up"]]]);

	// Paid for elsewhere, and no longer sold: the site's owner can still take the mark away.
	const marked = await deal({ ...NO_TERMS, paid: PAID });
	assert.deepEqual([marked.deal.facts[0], marked.deal.products?.some((p) => p.id === SMALL)], [{ what: "paid", name: "Posting", at: PAID.at }, true]);

	// A plan of somebody else than the site's owner offers none of the owner's products, which only they mark.
	for (const [admin, products] of [[false, undefined], [true, 3]] as const) {
		const theirs = await deal(NO_TERMS, null, { sells: false, admin });
		assert.deepEqual([theirs.offers, theirs.deal.products?.length], [[], products]);
	}
});

const buy = async (body: unknown, viewer: string | null, planId = "jane-homes") => ask((await import("../app/api/plan/[planId]/buy/route")).POST, "POST", { planId }, viewer, body);

test("a purchase is tied to the plan only for somebody signed in, for something that is sold", async () => {
	assert.equal((await buy({ product: SMALL }, null)).status, 401);
	for (const wrong of [{}, { product: "x" }, { product: OWNER }]) assert.equal((await buy(wrong, OTHER)).status, 400);
	assert.equal((await buy({ product: SMALL }, OTHER, "nothing-here")).status, 404);
	assert.equal(db.tables.plan_sales.length, 0);
	assert.equal((await buy({ product: SMALL }, OTHER)).status, 204);
	assert.deepEqual(db.tables.plan_sales.map((r) => [r.page_id, r.product_id, r.user_id, r.wish]), [[CLIENT_PAGE, SMALL, OTHER, false]]);
	assert.equal(mails.length, 0);
});

test("the site's owner hears once a day that somebody wants a bigger plan, and nothing is bought", async () => {
	// The plan is the owner's now, and they pay another way.
	(db.tables.pipeline_configs.find((p) => p.id === PIPELINE) as { user_id: string }).user_id = OWNER;
	(db.tables.pages.find((p) => p.id === CLIENT_PAGE) as { data: Record<string, unknown> }).data.paid = PAID;
	assert.equal((await buy({ product: SMALL, move: true }, null)).status, 400, "what they have is no step up");
	assert.equal((await buy({ product: SETUP, move: true }, null)).status, 400, "what is bought once is bought, not asked for");
	for (const viewer of [null, VIEWER]) assert.equal((await buy({ product: LARGE, move: true }, viewer)).status, 204);
	assert.deepEqual(db.tables.plan_sales.map((r) => [r.product_id, r.user_id, r.wish]), [[LARGE, null, true]]);
	assert.equal(mails.length, 1);
	assert.match(`${mails[0].subject} ${mails[0].text}`, /Jane Homes asks for Ads.*Nothing was charged.*https:\/\/site\.example\/plan\/jane-homes/s);
	assert.deepEqual([db.tables.payment_orders.length, db.tables.payment_subscriptions.length], [0, 0]);
});

test("a plan's people say whom it is for and what it leaves out; only the site's owner marks what was paid elsewhere", async () => {
	const put = async (body: unknown, viewer: string | null) => ask((await import("../app/api/plan/[planId]/page/route")).PUT, "PUT", { planId: "jane-homes" }, viewer, body);
	const data = () => planTerms((db.tables.pages.find((p) => p.id === CLIENT_PAGE) as { data: Record<string, unknown> }).data);
	for (const change of [{ stage: "client" }, { hide: ["setup"] }]) for (const viewer of [null, OTHER, VIEWER]) assert.equal((await put(change, viewer)).status, 403);
	for (const viewer of [null, OTHER, VIEWER, EDITOR, MAKER]) assert.equal((await put({ paid: SMALL }, viewer)).status, 403);
	assert.deepEqual(data(), NO_TERMS);
	assert.equal((await put({ stage: "friend" }, MAKER)).status, 400);
	for (const wrong of ["posting", OWNER, 5]) assert.equal((await put({ paid: wrong }, OWNER)).status, 400);

	assert.deepEqual((await put({ stage: "client", hide: ["setup", "?"] }, EDITOR)).body, { stage: "client", hide: ["setup"] });
	assert.equal((await put({ paid: SMALL, stage: null }, OWNER)).status, 200);
	const { paid: marked, ...others } = data();
	assert.deepEqual([marked?.product, others], [SMALL, { stage: null, hide: ["setup"] }]);
	assert.ok(Date.now() - Date.parse(marked?.at ?? "") < 60_000);
	assert.equal((await put({ paid: null }, OWNER)).status, 200);
	assert.deepEqual(data(), { stage: null, paid: null, hide: ["setup"] });
});

test("a plan's people keep the numbers its calculator starts from, and take them back; nobody else does", async () => {
	const put = async (sums: unknown, viewer: string | null) => ask((await import("../app/api/plan/[planId]/page/route")).PUT, "PUT", { planId: "jane-homes" }, viewer, { sums });
	const kept = () => planSums((db.tables.pages.find((p) => p.id === CLIENT_PAGE) as { data: Record<string, unknown> }).data.sums);
	for (const viewer of [null, OTHER, VIEWER]) assert.equal((await put({ rates: { value: 9 } }, viewer)).status, 403);
	assert.equal(kept(), null);
	const sums = { rates: { lead: 4, sale: 12.5, value: 30_000 }, now: { posts: 2, accounts: 3 }, ways: ["services"] };
	assert.deepEqual((await put({ ...sums, rates: { ...sums.rates, other: 1, click: "5", buy: Number.NaN } }, EDITOR)).body, { sums });
	assert.deepEqual(kept(), sums);
	// Another change of the page leaves them.
	assert.equal((await ask((await import("../app/api/plan/[planId]/page/route")).PUT, "PUT", { planId: "jane-homes" }, EDITOR, { hide: ["setup"] })).status, 200);
	assert.deepEqual(kept(), sums);
	assert.equal((await put({ rates: { lead: 900, value: -3 } }, OWNER)).status, 200);
	assert.deepEqual(kept(), { rates: { lead: 100, value: 0 } }, "within what may be typed");
	assert.deepEqual((await put(null, MAKER)).body, { sums: null });
	assert.equal(kept(), null);
	for (const nothing of [{}, [], "x", { rates: {} }, { rates: [], now: { posts: 1 } }]) assert.equal(planSums(nothing), null);
});

const order = (blocks: PageBlock[], ...ids: string[]) => {
	const at = ids.map((id) => blocks.findIndex((b) => b.id === id));
	assert.ok(at.every((n) => n >= 0), `${ids} ${at}`);
	assert.deepEqual(at, at.toSorted((a, b) => a - b), String(ids));
};

test("a page for somebody new tells its story before it offers anything, and one for a client starts with what waits for them", () => {
	const pitch = clientPlanSeed((key) => key);
	order(pitch, "top", "look", "clips", "posts", "summary", "accounts", "own", "estimate", "ways", "ideas", "setup", "packages", "links", "kinds", "market", "watch", "rules", "comments", "note");
	assert.ok(!pitch.some((b) => b.type === "plan-calendar"));
	const client = clientPlanSeed((key) => key, { stage: "client" });
	order(client, "top", "clips", "posts", "calendar", "numbers", "todo", "links", "ideas", "comments", "ways", "accounts", "estimate", "packages", "note");
	assert.deepEqual([offerBlocks(pitch).map((b) => b.id), offerBlocks(client).map((b) => b.id)], [["packages"], ["packages"]]);
});

test("a button leads to the first block of a kind on its page, or to none when there is none", () => {
	const block = (id: string, type: string, props = {}): PageBlock => ({ id, type, props });
	const page = [block("a", "button", { href: "#packages" }), block("b", "cards", { items: [{ link: "#faq" }, { link: "#top" }] }), block("top", "hero"), block("setup", "packages"), block("packages", "packages")];
	assert.deepEqual([...linkedBlocks(page)], [["packages", "setup"], ["top", "top"]]);
	assert.deepEqual([...linkedBlocks([block("a", "button", { href: "/faq#x" })])], []);
});
