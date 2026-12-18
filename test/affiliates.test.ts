/**
 * Affiliates: the referral
 * cookie, codes, commissions, where a ledger row stands, and that the hooks
 * sit where a referral is made (checkout start, a paid order).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { refCodeFromCookieHeader } from "@/lib/affiliates/store";
import {
	commissionFor,
	newRefCode,
	normalizeRefCode,
	parsePayoutEmail,
	payableFrom,
	REF_COOKIE,
	refCookieForVisit,
	referralLink,
	referralStatus,
	totalsOf,
} from "@/lib/affiliates/types";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "@/lib/site/settings";

let n = 0;
function test(name: string, fn: () => void) {
	fn();
	n++;
	void name;
}

test("codes are lower-case letters, digits and dashes, 3 to 32 long", () => {
	assert.equal(normalizeRefCode(" K7M2p9QA "), "k7m2p9qa");
	assert.equal(normalizeRefCode("john-smith"), "john-smith");
	assert.equal(normalizeRefCode("ab"), null);
	assert.equal(normalizeRefCode("-abc"), null);
	assert.equal(normalizeRefCode("a b c"), null);
	assert.equal(normalizeRefCode("x".repeat(33)), null);
	assert.equal(normalizeRefCode(42), null);
	const code = newRefCode();
	assert.equal(normalizeRefCode(code), code);
	assert.equal(code.length, 8);
	assert.equal(newRefCode(() => new Uint8Array(8)), "aaaaaaaa");
});

test("the first referral link a visitor opens is kept; later ones are not", () => {
	const first = refCookieForVisit({ method: "GET", ref: "Alice1", existing: undefined, secure: true });
	assert.ok(first?.startsWith(`${REF_COOKIE}=alice1;`));
	assert.match(first ?? "", /Max-Age=5184000/);
	assert.match(first ?? "", /HttpOnly/);
	assert.match(first ?? "", /SameSite=Lax/);
	assert.match(first ?? "", /Secure/);
	assert.equal(refCookieForVisit({ method: "GET", ref: "bob22", existing: "alice1", secure: true }), null);
	// A broken cookie does not hold the place.
	assert.ok(refCookieForVisit({ method: "GET", ref: "bob22", existing: "!!", secure: false })?.startsWith(`${REF_COOKIE}=bob22;`));
	assert.doesNotMatch(refCookieForVisit({ method: "GET", ref: "bob22", existing: undefined, secure: false }) ?? "", /Secure/);
	assert.equal(refCookieForVisit({ method: "POST", ref: "bob22", existing: undefined, secure: true }), null);
	assert.equal(refCookieForVisit({ method: "GET", ref: null, existing: undefined, secure: true }), null);
	assert.equal(refCookieForVisit({ method: "GET", ref: "<script>", existing: undefined, secure: true }), null);
});

test("the cookie is read back from a Cookie header", () => {
	assert.equal(refCodeFromCookieHeader(`a=1; ${REF_COOKIE}=alice1; b=2`), "alice1");
	assert.equal(refCodeFromCookieHeader(`${REF_COOKIE}=BAD CODE`), null);
	assert.equal(refCodeFromCookieHeader("a=1"), null);
	assert.equal(refCodeFromCookieHeader(null), null);
});

test("commission is a percent of the price, to the cent", () => {
	assert.equal(commissionFor(97, 30), 29.1);
	assert.equal(commissionFor(19.99, 33), 6.6);
	assert.equal(commissionFor(97, 0), 0);
	assert.equal(commissionFor(-5, 30), 0);
	assert.equal(commissionFor(Number.NaN, 30), 0);
});

test("a row is pending through the hold, then payable, paid once marked, and reversed by a refund", () => {
	const paidAt = "2026-12-01T00:00:00.000Z";
	const order = { status: "paid", paid_at: paidAt, reversed_at: null };
	const open = { paid_out_at: null };
	assert.equal(referralStatus(open, order, 30, new Date("2026-12-30T23:59:59Z")), "pending");
	assert.equal(referralStatus(open, order, 30, new Date("2026-12-31T00:00:00Z")), "payable");
	assert.equal(referralStatus(open, order, 0, new Date(paidAt)), "payable");
	assert.equal(referralStatus(open, { ...order, reversed_at: "2026-12-05T00:00:00Z" }, 30, new Date("2027-02-01")), "reversed");
	assert.equal(referralStatus(open, { ...order, status: "voided" }, 30, new Date("2027-02-01")), "reversed");
	assert.equal(referralStatus(open, null, 30), "reversed");
	assert.equal(referralStatus({ paid_out_at: "2027-01-02T00:00:00Z" }, order, 30), "paid");
	assert.equal(referralStatus(open, { ...order, paid_at: null }, 30), "pending");
	assert.equal(payableFrom(paidAt, 30), "2026-12-31T00:00:00.000Z");
	assert.equal(payableFrom(null, 30), null);
});

test("totals leave reversed rows out", () => {
	const t = totalsOf([
		{ status: "pending", commission: 29.1 },
		{ status: "payable", commission: 29.1 },
		{ status: "payable", commission: 0.2 },
		{ status: "paid", commission: 10 },
		{ status: "reversed", commission: 99 },
	]);
	assert.deepEqual(t, { pending: 29.1, payable: 29.3, paid: 10, count: 4 });
});

test("payout emails", () => {
	assert.equal(parsePayoutEmail(" pay@example.com "), "pay@example.com");
	assert.equal(parsePayoutEmail(""), null);
	assert.equal(parsePayoutEmail(null), null);
	assert.equal(parsePayoutEmail("not an email"), undefined);
	assert.equal(parsePayoutEmail(5), undefined);
});

test("the link is this site's front page with ?ref=", () => {
	assert.equal(referralLink("https://www.actioneditor.com/", "alice1"), "https://www.actioneditor.com/?ref=alice1");
});

test("settings: the program is off by default, 30 days' hold; the owner's Action Editor code is a code", () => {
	assert.equal(SITE_SETTING_DEFAULTS.affiliatePercent, 0);
	assert.equal(SITE_SETTING_DEFAULTS.affiliateHoldDays, 30);
	assert.equal(SITE_SETTING_DEFAULTS.actionEditorReferralCode, null);
	assert.equal(parseSiteSetting("affiliatePercent", 30), 30);
	assert.equal(parseSiteSetting("affiliatePercent", 91), undefined);
	assert.equal(parseSiteSetting("affiliatePercent", 12.5), undefined);
	assert.equal(parseSiteSetting("affiliateHoldDays", 366), undefined);
	assert.equal(parseSiteSetting("actionEditorReferralCode", "ABC123"), "abc123");
	assert.equal(parseSiteSetting("actionEditorReferralCode", ""), null);
	assert.equal(parseSiteSetting("actionEditorReferralCode", "no spaces"), undefined);
});

test("the hooks: checkout start remembers the referrer, a paid order records the referral, proxy sets the cookie", () => {
	const paypal = readFileSync("integrations/paypal/routes/orders-create.ts", "utf8");
	const stripe = readFileSync("integrations/stripe/routes/checkout-create.ts", "utf8");
	for (const src of [paypal, stripe]) {
		assert.match(src, /if \(entry\.key === "ACCESS"\) await rememberReferrer\(userId, request\.headers\.get\("cookie"\)\)/);
	}
	const payments = readFileSync("lib/payments/index.ts", "utf8");
	assert.match(payments, /if \(nowPaid\) \{\n\t\tawait recordReferralForOrder\(/);
	const proxy = readFileSync("proxy.ts", "utf8");
	assert.match(proxy, /refCookieForVisit\(/);
	assert.match(proxy, /startsWith\("\/api\/"\)/);
	// A new account keeps its referrer; an existing one signing in does not get one.
	assert.match(readFileSync("lib/auth/app.ts", "utf8"), /if \(created\) await rememberReferrer\(internalUserId, opts\.cookieHeader \?\? null\)/);
	for (const route of ["otp/verify", "google/callback", "callback"]) {
		assert.match(readFileSync(`app/api/auth/${route}/route.ts`, "utf8"), /completeSignIn\(\{[^}]*cookieHeader: request\.headers\.get\("cookie"\)/);
	}
	// A site owner's code rides to Action Editor's checkout from the popup.
	const link = readFileSync("lib/learn/link.ts", "utf8");
	assert.match(link, /actionEditorReferralCode/);
	for (const route of ["app/api/ae/link/start/route.ts", "app/api/ae/link/callback/route.ts"]) {
		assert.match(readFileSync(route, "utf8"), /remoteUnlockUrl\(/);
	}
});

console.log(`ok (${n})`);
