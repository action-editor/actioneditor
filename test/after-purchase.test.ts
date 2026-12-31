/**
 * What the first payment for a product sets off, once: the buyer goes on the newsletter and gets the thank-you
 * with the owner's link, from BeeHiiv's automation or from the site itself, and the site's owner hears of it
 * (lib/payments/after-purchase.ts). And what the checkout page says of it, and to whom.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { checkoutPage } from "../lib/access/checkout-page";
import { afterPurchaseInput, afterPurchaseOf, NOTHING_AFTER } from "../lib/access/types";
import { hasNewsletter } from "../lib/marketing";
import { reportOrder, reportSubscription, reportSubscriptionPayment } from "../lib/payments";
import { filledPurchaseEmail, purchaseEmail, purchaseValues } from "../lib/payments/purchase-email";
import { refreshSiteSettings } from "../lib/site/settings";
import type { FakeTables } from "./helpers/fake-tables";
import { CLIENT_PAGE, OTHER, planWorld, useSite, VIEWER } from "./helpers/plan-world";

const [SETUP, SMALL] = ["f1", "f2"].map((end) => `00000000-0000-4000-8000-${end.padStart(12, "0")}`);
const AFTER = { text: "It comes with one call. Pick a time that suits you.", link: "https://calls.example/book?with=us", label: "Book your call" };
const BEEHIIV = "https://api.beehiiv.com/v2/publications/pub_test";

let db: FakeTables;
let restore: () => void;
/** What was asked of BeeHiiv, and the emails the site sent itself. */
let bee: Array<{ call: string; body: Record<string, unknown> }>;
let mails: Array<{ to: string[] | string; subject: string; html: string; text: string }>;
/** How BeeHiiv answers. */
let automation: string;
let subscriber: { id: string; email: string; status: string } | null;

async function answer(request: Request): Promise<Response> {
	const text = await request.text();
	const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
	if (request.url.startsWith("https://api.resend.com/")) {
		mails.push(body as (typeof mails)[number]);
		return Response.json({ id: "sent" });
	}
	const call = `${request.method} ${request.url.slice(BEEHIIV.length)}`;
	bee.push({ call, body });
	if (call.startsWith("GET /automations/")) return Response.json({ data: { id: "aut_thanks", status: automation } });
	if (call === "POST /subscriptions") subscriber ??= { id: "sub_1", email: String(body.email), status: "active" };
	else if (/\/(tags|journeys)$/.test(call)) return Response.json({ data: { id: "one" } });
	return subscriber ? Response.json({ data: subscriber }) : Response.json({}, { status: 404 });
}

const settings = async (newsletter: Record<string, string> | null) => {
	db.tables.site_settings = [{ key: "name", value: "Reel Works" }, { key: "supportEmail", value: "help@site.example" }, ...(newsletter ? [{ key: "newsletter", value: newsletter }] : [])];
	await refreshSiteSettings({ force: true });
};
const LIST = { beehiivPublicationId: "pub_test", purchaseAutomationId: "aut_thanks" };

beforeEach(async () => {
	db = planWorld();
	const product = (id: string, name: string, more = {}) => ({ id, name, summary: "", amount: "97.00", billing: "one_time", unlocks: ["everything"], on_sale: true, position: 0, after_purchase: null, cloud_credits: 0, ...more });
	db.tables.access_products = [product(SETUP, "Set-up", { after_purchase: AFTER }), product(SMALL, "Posting", { amount: "500.00", billing: "monthly", unlocks: [], on_client_plans: true })];
	db.tables.plan_sales = [{ page_id: CLIENT_PAGE, product_id: SETUP, user_id: OTHER, wish: false, asked_at: "2026-12-30T00:00:00Z" }];
	for (const table of ["payment_events", "marketing_subscriptions", "user_social_connections", "access_grants"]) db.tables[table] = [];
	db.unique.payment_events = ["event_id"];
	bee = [];
	mails = [];
	automation = "live";
	subscriber = null;
	restore = useSite(() => db, answer);
	Object.assign(process.env, { BEEHIIV_API_KEY: "bee-test", RESEND_API_KEY: "re_test", AUTH_EMAIL_FROM: "hello@site.example", PUBLIC_APP_URL: "https://site.example", MARKETING_PROVIDERS: "beehiiv" });
	await settings(LIST);
});
afterEach(() => restore());

const buy = async (id = "order-1", productId = `access_${SETUP}`, userId = OTHER) => {
	await reportOrder(db.client, { provider: "paypal", id, userId, productId, status: "paid", amount: 97, currency: "USD", paidAt: "2026-12-31T00:00:00Z" });
	await settled();
};
/** The emails go out after the payment has answered. */
async function settled() {
	for (let quiet = 0, seen = -1; quiet < 5; ) {
		await new Promise((r) => setTimeout(r, 10));
		const now = bee.length + mails.length;
		quiet = now === seen ? quiet + 1 : 0;
		seen = now;
	}
}
const calls = () => bee.map((b) => b.call);
const optIn = (id = OTHER) => db.tables.users.find((u) => u.id === id)?.email_opt_in;
const toBuyer = () => mails.filter((m) => [m.to].flat().includes("other@site.example"));
const toOwner = () => mails.filter((m) => [m.to].flat().includes("owner@site.example"));

test("a buyer goes on the newsletter, whose automation sends the thank-you with the owner's link, once", async () => {
	await buy();
	assert.equal(optIn(), true);
	const joined = bee.find((b) => b.call === "POST /subscriptions")?.body;
	assert.deepEqual([joined?.email, joined?.send_welcome_email, joined?.reactivate_existing, joined?.utm_source], ["other@site.example", false, false, "purchase"]);
	const fields = bee.findLast((b) => b.call === "PUT /subscriptions/sub_1")?.body.custom_fields as Array<{ name: string; value: string }>;
	assert.deepEqual(Object.fromEntries(fields.map((f) => [f.name, f.value])), { purchase_name: "Set-up", purchase_note: AFTER.text, purchase_link: AFTER.link, purchase_link_label: AFTER.label });
	// Only once its fields are there, or the email would go out without them.
	assert.ok(calls().indexOf("POST /automations/aut_thanks/journeys") > calls().lastIndexOf("PUT /subscriptions/sub_1"));
	assert.deepEqual(toBuyer(), []);
	assert.equal(toOwner().length, 1);
	assert.match(`${toOwner()[0].subject} ${toOwner()[0].text}`, /^Sold: Set-up Someone bought Set-up from the plan for Jane Homes\..*got the thank-you.*https:\/\/site\.example\/plan\/jane-homes$/s);
	assert.ok(!toOwner()[0].text.includes("other@site.example"));

	// The provider tells of the same payment again, and of its refund.
	await buy();
	await reportOrder(db.client, { provider: "paypal", id: "order-1", userId: OTHER, productId: `access_${SETUP}`, status: "paid", reversedAt: "2027-01-02T00:00:00Z" });
	await settled();
	assert.equal(calls().filter((c) => c.endsWith("/journeys")).length, 1);
	assert.equal(mails.length, 1);
});

test("while the automation is not live, the site sends the same email itself", async () => {
	automation = "draft";
	await buy();
	assert.ok(!calls().some((c) => c.endsWith("/journeys")));
	const [mail, ...more] = toBuyer();
	assert.equal(more.length, 0);
	assert.equal(mail.subject, "Thank you for your purchase: Set-up");
	for (const part of [AFTER.text, "Book your call", "https://calls.example/book?with=us", "help@site.example"]) assert.ok(mail.html.includes(part), part);
	assert.ok(mail.html.includes("Reel Works's emails") && mail.text.includes(AFTER.link) && !/\{\{/.test(mail.html + mail.text + mail.subject));
	assert.match(toOwner()[0].text, /got the thank-you/);
});

test("somebody who had left the newsletter stays off it, and still gets the thank-you", async () => {
	db.tables.users.find((u) => u.id === OTHER)!.email_opt_in = false;
	db.tables.marketing_subscriptions = [{ user_id: OTHER, provider: "beehiiv", external_id: "sub_1", status: "inactive", status_at: null }];
	subscriber = { id: "sub_1", email: "other@site.example", status: "inactive" };
	await buy();
	assert.equal(optIn(), false);
	assert.deepEqual(calls().filter((c) => c !== "PUT /subscriptions/sub_1/tags" && !c.endsWith("/tags")), []);
	assert.equal(toBuyer().length, 1);
	assert.ok(!toBuyer()[0].html.includes("Reel Works's emails"));

	// They left a minute ago, at BeeHiiv, which this site has not heard yet.
	Object.assign(db.tables.users.find((u) => u.id === VIEWER)!, { email_opt_in: true });
	subscriber = { id: "sub_2", email: "viewer@site.example", status: "inactive" };
	await buy("order-2", `access_${SETUP}`, VIEWER);
	assert.ok(!calls().some((c) => c === "POST /subscriptions" || c.endsWith("/journeys")));
	assert.equal(mails.filter((m) => [m.to].flat().includes("viewer@site.example")).length, 1);
});

test("a site without a newsletter thanks its buyers itself and puts them on nothing", async () => {
	delete process.env.BEEHIIV_API_KEY;
	await settings(null);
	await buy();
	assert.deepEqual([bee, optIn(), toBuyer().length], [[], null, 1]);
	assert.ok(!toBuyer()[0].html.includes("Reel Works's emails"));
});

test("the owner hears when a buyer could not be written to", async () => {
	db.tables.users.find((u) => u.id === OTHER)!.email = null;
	await buy();
	assert.deepEqual([toBuyer(), toOwner().length], [[], 1]);
	assert.match(toOwner()[0].text, /could not be sent, so write to them yourself/);
});

test("a monthly product is thanked for when it is first paid, however often that is told, and the site's own plans are not", async () => {
	const sub = await reportSubscription(db.client, { provider: "paypal", id: "I-1", userId: OTHER, productId: `access_${SMALL}`, status: "active" }, { opened: true });
	await reportSubscriptionPayment(db.client, sub, { kind: "paid", opening: true, paidAt: "2026-12-31T00:00:00Z" });
	await reportSubscriptionPayment(db.client, sub, { kind: "paid", opening: false, paidAt: "2027-01-31T00:00:00Z" });
	await settled();
	assert.equal(calls().filter((c) => c.endsWith("/journeys")).length, 1);
	// Nothing was written for it: they are led to their account.
	const fields = bee.findLast((b) => b.call === "PUT /subscriptions/sub_1")?.body.custom_fields as Array<{ name: string; value: string }>;
	assert.deepEqual(fields.map((f) => f.value), ["Posting", "It is on your account now.", "https://site.example/app", "Open your account"]);
	assert.match(toOwner()[0].text, /^Someone bought Posting\./);

	[bee, mails] = [[], []];
	await buy("order-9", "P-NONE-OF-OURS");
	assert.ok(!calls().some((c) => c.endsWith("/journeys")));
	assert.equal(mails.length, 0);
});

test("the checkout page tells everybody that an email follows, and its buyers alone what it says", async () => {
	const page = async (userId: string | null, id = SETUP) => {
		const { next, after, held } = (await checkoutPage(id, userId)) as NonNullable<Awaited<ReturnType<typeof checkoutPage>>>;
		return { next, after, held };
	};
	assert.deepEqual(await page(null), { next: true, after: null, held: false });
	assert.deepEqual(await page(OTHER), { next: true, after: null, held: false });
	await buy();
	assert.deepEqual(await page(OTHER), { next: true, after: AFTER, held: true });
	assert.deepEqual(await page(VIEWER), { next: true, after: null, held: false });
	// Work paid by the month opens nothing, and is not sold to the same person twice while it runs.
	assert.deepEqual(await page(OTHER, SMALL), { next: false, after: null, held: false });
	await reportSubscription(db.client, { provider: "paypal", id: "I-2", userId: OTHER, productId: `access_${SMALL}`, status: "active", currentPeriodEnd: "2099-01-01T00:00:00Z" });
	assert.deepEqual(await page(OTHER, SMALL), { next: false, after: null, held: true });

	// What the payment sheet says of the newsletter, it says only where there is one.
	assert.equal(hasNewsletter(), true);
	delete process.env.BEEHIIV_API_KEY;
	assert.equal(hasNewsletter(), false);
});

test("the owner writes it for each product in Admin, takes it off again, and sees who sends the email", async () => {
	const { adminAccess, updateProduct } = await import("../lib/access/admin");
	const kept = () => db.tables.access_products.find((p) => p.id === SMALL)?.after_purchase;
	db.rpc.access_code_counts = () => [];
	await updateProduct(SMALL, { after_purchase: { ...AFTER, label: ` ${AFTER.label}` } });
	assert.deepEqual(kept(), AFTER);
	await assert.rejects(updateProduct(SMALL, { after_purchase: { ...AFTER, link: "http://calls.example" } }), /https:\/\//);
	// Another change leaves it as it is.
	await updateProduct(SMALL, { summary: "We post for you." });
	assert.deepEqual(kept(), AFTER);
	const shown = (await adminAccess()) as { products: Array<{ id: string; after_purchase: unknown }>; thanks: { automation: boolean; support: string; email: { html: string } } };
	assert.deepEqual(shown.products.map((p) => p.after_purchase), [AFTER, AFTER]);
	assert.deepEqual([shown.thanks.automation, shown.thanks.support, shown.thanks.email.html.includes("{{")], [true, "help@site.example", true]);
	await updateProduct(SMALL, { after_purchase: NOTHING_AFTER });
	assert.equal(kept(), null);
	await settings({ beehiivPublicationId: "pub_test" });
	assert.equal(((await adminAccess()) as typeof shown).thanks.automation, false);
});

test("what the owner writes for buyers is checked and kept short", () => {
	assert.equal(afterPurchaseInput({ text: " ", link: "", label: "Book" }), null);
	assert.deepEqual(afterPurchaseInput({ ...AFTER, text: ` ${AFTER.text} ` }), AFTER);
	for (const link of ["calls.example/book", "http://calls.example", "javascript:alert(1)", "/plan"]) assert.throws(() => afterPurchaseInput({ ...AFTER, link }), /https:\/\//);
	assert.deepEqual([afterPurchaseOf(null), afterPurchaseOf({ text: 5, link: ["x"] })], [NOTHING_AFTER, NOTHING_AFTER]);
	const long = afterPurchaseOf({ text: "a".repeat(900), link: "", label: "b".repeat(90) });
	assert.deepEqual([long.text.length, long.label.length], [400, 40]);
	const mail = filledPurchaseEmail(purchaseEmail({ site: "Reel & Works", support: null, design: null }), purchaseValues('Set-up "<b>"', { ...AFTER, text: "<script>1</script>" }, "https://site.example/app"), { support: null });
	assert.ok(!/<script>|<b>/.test(mail.html) && mail.html.includes("Reel &amp; Works") && mail.subject.includes('"<b>"'));
});
