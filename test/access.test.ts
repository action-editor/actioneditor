/**
 * Access products:
 * unlocks, who holds what from payment rows, and how checkout sells one.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { productReferralLink } from "../lib/affiliates/types";
import { safeNextPath } from "../lib/site/account-pages";
import { schemaColumn, schemaHasRls, schemaPrivileges } from "./helpers/schema-sql";
import {
	ACCESS_PRODUCT_PREFIX,
	AccessInputError,
	checkProductShape,
	setupFeeInput,
	accessProductId,
	accessProductUuid,
	addUnlocks,
	amountInput,
	billingInput,
	catalogEntryForProduct,
	coversBoard,
	coversCourse,
	NO_ACCESS,
	nameInput,
	orderGrants,
	parseTarget,
	parseUnlock,
	productCovers,
	subscriptionGrants,
	buyNowPath,
	buyPath,
	holdsAll,
	linkNameInput,
	parseBuyKey,
	suggestLinkName,
	toggleUnlock,
	unlocksInput,
} from "@/lib/access/types";
import {
	claimPath,
	claimProofInput,
	ClaimRefusedError,
	claimSettingsInput,
	codesInput,
	looksLikeAmazonOrder,
	NO_CLAIMS,
	newAccessCode,
	normalizeCode,
	orderKey,
	printedCode,
	purchaseDay,
	receiptType,
} from "@/lib/access/claim-rules";
import { buildClaimEmail, buildClaimNotice } from "@/lib/access/claim-email";
import { planKeyForProduct } from "@/lib/payments/catalog";
import { agentCashPaymentMethod } from "@/integrations/agentcash";
import { stripePaymentMethod } from "@/integrations/stripe";
import { paypalPaymentMethod } from "@/integrations/paypal";

const C1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const B1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const P = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

// Product ids: access_<uuid> round-trips; anything else is not an access product.
{
	assert.equal(accessProductId(P), `${ACCESS_PRODUCT_PREFIX}${P}`);
	assert.equal(accessProductUuid(accessProductId(P)), P);
	assert.equal(accessProductUuid(`access_${P.toUpperCase()}`), P);
	assert.equal(accessProductUuid("prod_STARTER"), null);
	assert.equal(accessProductUuid("access_not-a-uuid"), null);
	assert.equal(accessProductUuid(null), null);
}

// Unlocks: the five kinds, cleaned; everything swallows the rest; nothing else passes.
{
	assert.equal(parseUnlock("everything"), "everything");
	assert.equal(parseUnlock(` course:${C1.toUpperCase()} `), `course:${C1}`);
	assert.equal(parseUnlock("course:nope"), null);
	assert.equal(parseUnlock("lesson:x"), null);
	// Any number of courses and boards together; a wide choice and what it covers replace each other.
	let picked = toggleUnlock(["everything"], "board:a", true);
	picked = toggleUnlock(picked, "board:b", true);
	picked = toggleUnlock(picked, "course:c", true);
	picked = toggleUnlock(picked, "course:d", true);
	assert.deepEqual(picked, ["board:a", "board:b", "course:c", "course:d"]);
	assert.deepEqual(toggleUnlock(picked, "community:all", true), ["course:c", "course:d", "community:all"]);
	assert.deepEqual(toggleUnlock(["community:all", "training:all"], "course:c", true), ["community:all", "course:c"]);
	assert.deepEqual(toggleUnlock(picked, "board:a", false), ["board:b", "course:c", "course:d"]);
	assert.deepEqual(toggleUnlock(picked, "everything", true), ["everything"]);
	assert.deepEqual(unlocksInput(["training:all", "training:all", `board:${B1}`]), ["training:all", `board:${B1}`]);
	assert.deepEqual(unlocksInput(["training:all", "everything"]), ["everything"]);
	assert.throws(() => unlocksInput([]), AccessInputError);
	assert.throws(() => unlocksInput(["bogus"]), AccessInputError);
	assert.throws(() => unlocksInput("everything"), AccessInputError);
}

// What a set opens.
{
	const one = addUnlocks(NO_ACCESS, [`course:${C1}`, `board:${B1}`]);
	assert.equal(coversCourse(one, C1), true);
	assert.equal(coversCourse(one, C2), false);
	assert.equal(coversBoard(one, B1), true);
	assert.equal(coversBoard(one, C1), false);
	const training = addUnlocks(one, ["training:all"]);
	assert.equal(coversCourse(training, C2), true);
	assert.equal(coversBoard(training, C2), false);
	const all = addUnlocks(NO_ACCESS, ["everything"]);
	assert.equal(coversCourse(all, C2) && coversBoard(all, B1), true);
	// NO_ACCESS is never changed by folding into it.
	assert.equal(NO_ACCESS.courses.length, 0);
	assert.equal(productCovers(["community:all"], { kind: "board", id: B1 }), true);
	assert.equal(productCovers(["community:all"], { kind: "course", id: C1 }), false);
	assert.deepEqual(parseTarget(`board:${B1}`), { kind: "board", id: B1 });
	assert.equal(parseTarget("everything"), null);
	assert.equal(parseTarget(null), null);
}

// Payment rows: a paid order grants until refunded; a subscription while paid or in its paid month.
{
	assert.equal(orderGrants({ status: "paid", reversed_at: null }), true);
	assert.equal(orderGrants({ status: "COMPLETED", reversed_at: null }), true);
	assert.equal(orderGrants({ status: "paid", reversed_at: "2026-12-01T00:00:00Z" }), false);
	assert.equal(orderGrants({ status: "pending", reversed_at: null }), false);
	const now = new Date("2026-12-11T00:00:00Z");
	const later = "2026-12-20T00:00:00Z";
	const earlier = "2026-12-01T00:00:00Z";
	assert.equal(subscriptionGrants({ status: "active", current_period_end: later }, now), true);
	assert.equal(subscriptionGrants({ status: "cancelled", current_period_end: later }, now), true);
	assert.equal(subscriptionGrants({ status: "cancelled", current_period_end: earlier }, now), false);
	assert.equal(subscriptionGrants({ status: "past_due", current_period_end: later }, now), true);
	assert.equal(subscriptionGrants({ status: "past_due", current_period_end: earlier }, now), false);
	assert.equal(subscriptionGrants({ status: "expired", current_period_end: later }, now), false);
	assert.equal(subscriptionGrants({ status: "pending", current_period_end: later }, now), false);
}

// Inputs.
{
	assert.equal(amountInput("97"), "97.00");
	assert.equal(amountInput("$19.5"), "19.50");
	assert.equal(amountInput(29), "29.00");
	assert.throws(() => amountInput("0.5"), AccessInputError);
	assert.throws(() => amountInput("abc"), AccessInputError);
	assert.throws(() => amountInput("20000"), AccessInputError);
	assert.equal(nameInput("  Action Editor unlock "), "Action Editor unlock");
	assert.throws(() => nameInput(" "), AccessInputError);
	assert.equal(billingInput("monthly"), "monthly");
	assert.throws(() => billingInput("yearly"), AccessInputError);
}

// Checkout: an access product sells as a catalog entry; card and PayPal sell both kinds, USDC neither.
{
	const once = catalogEntryForProduct({ id: P, name: "Everything", amount: "97.00", billing: "one_time" });
	assert.deepEqual(once, { productId: `access_${P}`, key: "ACCESS", name: "Everything", amount: "97.00", currency: "USD", kind: "one_time" });
	const fee = catalogEntryForProduct({ id: P, name: "Monthly", amount: "500.00", billing: "monthly", setup_fee: "500.00" });
	assert.equal(fee.setupFee, "500.00");
	assert.equal(stripePaymentMethod.sells(fee), null);
	assert.equal(paypalPaymentMethod.sells(fee), "subscription");
	assert.equal("setupFee" in catalogEntryForProduct({ id: P, name: "Monthly", amount: "500.00", billing: "monthly", setup_fee: "0.00" }), false);
	assert.deepEqual(["", "0", 0, "$500"].map(setupFeeInput), ["0.00", "0.00", "0.00", "500.00"]);
	const service = { unlocks: [], cloud_credits: 0, billing: "monthly", service: true, setupFee: "500.00" } as const;
	checkProductShape(service);
	for (const wrong of [{ billing: "one_time" }, { service: false }, { unlocks: ["everything"] }] as const) assert.throws(() => checkProductShape({ ...service, ...wrong }), AccessInputError);
	const monthly = catalogEntryForProduct({ id: P, name: "Monthly", amount: "19.00", billing: "monthly" });
	assert.equal(monthly.kind, "subscription");
	assert.equal(stripePaymentMethod.sells(once), "one_time");
	assert.equal(stripePaymentMethod.sells(monthly), "subscription");
	assert.equal(paypalPaymentMethod.sells(once), "one_time");
	assert.equal(paypalPaymentMethod.sells(monthly), "subscription");
	assert.equal(agentCashPaymentMethod.sells(once), null);
	assert.equal(planKeyForProduct(`access_${P}`), "ACCESS");
}

// Checkout links: /buy/<link name or id>, from anywhere, with an affiliate's code.
{
	assert.equal(buyPath({ id: P }), `/buy/${P}`);
	assert.equal(buyPath({ id: P, link_name: "ads-course" }, { now: true }), "/buy/ads-course?pay=1");
	assert.equal(buyNowPath(`access_${P}`), `/buy/${P}?pay=1`);
	assert.equal(buyNowPath("prod_old"), null);
	// Where sign-in sends a buyer back: a path it accepts as it is.
	assert.equal(safeNextPath(buyNowPath(`access_${P}`)), `/buy/${P}?pay=1`);
	assert.deepEqual(parseBuyKey(P.toUpperCase()), { id: P });
	assert.deepEqual(parseBuyKey(`access_${P}`), { id: P });
	assert.deepEqual(parseBuyKey("Ads-Course"), { linkName: "ads-course" });
	for (const bad of ["", "a", "-ads", "ads-", "ads course", "../admin", "ads_course", "a".repeat(61), null]) assert.equal(parseBuyKey(bad), null, String(bad));
	assert.equal(linkNameInput(" Ads-Course "), "ads-course");
	assert.equal(linkNameInput(""), null);
	assert.throws(() => linkNameInput("ads course"), AccessInputError);
	assert.throws(() => linkNameInput(P), AccessInputError);
	assert.equal(suggestLinkName("Action Editor unlock"), "action-editor-unlock");
	assert.equal(suggestLinkName("Café & Crème!"), "cafe-creme");
	assert.equal(suggestLinkName("日本"), "");
	assert.equal(productReferralLink("https://site.test/", buyPath({ id: P, link_name: "ads-course" }), "abc23xyz"), "https://site.test/buy/ads-course?ref=abc23xyz");
	// "You already have this" only when every part is open to them.
	const some = addUnlocks(NO_ACCESS, ["training:all", `board:${B1}`]);
	assert.equal(holdsAll(some, [`course:${P}`, `board:${B1}`]), true);
	assert.equal(holdsAll(some, ["community:all"]), false);
	assert.equal(holdsAll(some, ["everything"]), false);
	assert.equal(holdsAll(some, []), false);
	assert.equal(holdsAll(addUnlocks(NO_ACCESS, ["everything"]), ["everything", `board:${B1}`]), true);
	// The route serves the page, and a signed-out buyer comes back to it.
	assert.match(readFileSync("src/routes/buy.$product.tsx", "utf8"), /checkoutPage\(/);
	assert.match(readFileSync("components/checkout-host.tsx", "utf8"), /buyNowPath\(productId, planBoughtFor\(window\.location\.search\)\)/);
	assert.equal(schemaColumn("access_products", "link_name"), '"link_name" "text"');
}

// Wiring: every checkout route prices access products from the database, and the viewers read access.
{
	for (const f of [
		"app/api/payments/methods/route.ts",
		"integrations/stripe/routes/checkout-create.ts",
		"integrations/paypal/routes/orders-create.ts",
		"integrations/paypal/routes/subscriptions-create.ts",
		// The capture route's checks live in orders.ts (test/paypal-paid-checks.test.ts).
		"integrations/paypal/orders.ts",
	]) {
		assert.match(readFileSync(f, "utf8"), /saleEntry\(/, f);
	}
	assert.match(readFileSync("integrations/paypal/orders.ts", "utf8"), /evenOffSale: true/);
	for (const f of ["lib/training/store.ts", "lib/community/store.ts"]) {
		assert.match(readFileSync(f, "utf8"), /accessForUser\(caller\.userId\)/, f);
	}
	for (const table of ["access_products", "access_grants"]) {
		assert.ok(schemaHasRls(table), `${table}: row level security`);
		assert.doesNotMatch(schemaPrivileges(table), /anon|authenticated|PUBLIC/, `${table}: nothing for the browser's roles`);
	}
}

console.log("access: ok");

// Claims: what counts as proof, and why one is refused.
{
	const settings = { ...NO_CLAIMS, mode: "instant" as const };
	const now = new Date("2026-12-13T12:00:00Z");
	const refusal = (form: Record<string, unknown>, s = settings) => {
		try {
			claimProofInput(form, s, now);
			return null;
		} catch (e) {
			assert.ok(e instanceof ClaimRefusedError);
			return e.refusal;
		}
	};
	const order = claimProofInput({ kind: "order", store: " Amazon ", order: "111-2223334-4445556" }, settings, now);
	assert.equal(order.store, "Amazon");
	assert.equal(order.order_key, orderKey("1112223334 4445556"), "one order is one order however it is typed");
	const store = claimProofInput({ kind: "store", store: "Corner Books", date: "2026-12-01", order: "0042-17" }, settings, now);
	assert.equal(store.order_key, null, "till receipt numbers repeat between stores");
	assert.equal(refusal({ kind: "order", store: "Amazon", order: "12" }), "orderMissing");
	assert.equal(refusal({ kind: "order", order: "111-2223334-4445556" }), "storeMissing");
	assert.equal(refusal({ kind: "store", store: "X", date: "2027-01-01" }), "dateMissing");
	assert.equal(refusal({ kind: "order", store: "Amazon", order: "111-2223334-4445556" }, NO_CLAIMS as typeof settings), "closed");
	assert.equal(refusal({ kind: "store", store: "X", date: "2026-12-01" }, { ...settings, accepts: ["order"] }), "closed");
	assert.equal(purchaseDay("2026-02-30", now), null);
	assert.equal(purchaseDay("2026-12-14", now), "2026-12-14", "a buyer a day ahead of the server");
	assert.ok(looksLikeAmazonOrder("111-2223334-4445556") && looksLikeAmazonOrder("D01-2223334-4445556") && !looksLikeAmazonOrder("12345"));
	assert.equal(claimPath({ id: P, link_name: "ads-book" }), "/claim/ads-book");
	assert.equal(claimPath({ id: P }), `/claim/${P}`);
	assert.throws(() => claimSettingsInput({ claim_accepts: [] }), AccessInputError);
	assert.throws(() => claimSettingsInput({ claim_mode: "sometimes" }), AccessInputError);
	assert.deepEqual(claimSettingsInput({ name: "x" }), {});
}

// A receipt is known by its bytes, never by its name.
{
	const bytes = (s: string) => new TextEncoder().encode(s);
	assert.equal(receiptType(bytes("%PDF-1.7"))?.mime, "application/pdf");
	assert.equal(receiptType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))?.ext, "jpg");
	assert.equal(receiptType(bytes("<svg onload=alert(1)>")), null);
	assert.equal(receiptType(new Uint8Array()), null);
}

// Access codes: random, readable in print, the same however they are typed.
{
	const code = newAccessCode();
	assert.match(code, /^[A-HJKMNP-Z2-9]{10}$/);
	assert.equal(normalizeCode(printedCode(code).toLowerCase()), code);
	assert.equal(normalizeCode("book 2026"), "BOOK2026");
	assert.equal(normalizeCode("short"), null);
	assert.throws(() => codesInput({ count: 5 }), AccessInputError, "many codes need a use limit");
	assert.throws(() => codesInput({ count: 1001, max_uses: 1 }), AccessInputError);
	assert.deepEqual(codesInput({ code: "book-2026", count: 50 }), { label: "", count: 1, maxUses: null, code: "BOOK2026" });
}

// The claim emails escape what came from people.
{
	const no = buildClaimEmail({ productName: "Ads <b>", approved: false, reason: "<script>", url: "https://x.test/claim/a" });
	assert.ok(no.html.includes("Ads &lt;b&gt;") && no.html.includes("&lt;script&gt;") && !no.html.includes("<script>"));
	assert.ok(buildClaimNotice({ productName: "A", open: true, reviewUrl: "https://x.test/admin" }).text.includes("have access already"));
	// No address is surely the site's: it links nowhere and says where to look.
	const noLink = buildClaimNotice({ productName: "A", open: false, reviewUrl: null });
	assert.ok(noLink.text.includes("open Admin on your site, then Access") && !/href|null/.test(noLink.html + noLink.text));
}
