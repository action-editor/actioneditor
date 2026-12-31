import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCALES } from "../lib/i18n/locales";
import { updatesBoxStartsTicked, visitorCountry, wantsContentRewardsUpdates } from "../lib/marketing/copy";

test("updates box is on only when the form sends it", () => {
	assert.equal(wantsContentRewardsUpdates("1"), true);
	assert.equal(wantsContentRewardsUpdates("on"), true);
	assert.equal(wantsContentRewardsUpdates(null), false);
	assert.equal(wantsContentRewardsUpdates(""), false);
});

test("the updates box starts ticked in the United States only, unless the link says", async () => {
	assert.equal(updatesBoxStartsTicked(undefined, "US"), true);
	assert.equal(updatesBoxStartsTicked(undefined, "us"), true);
	for (const elsewhere of ["DE", "GB", "CA", "FR", "AU", "", null, undefined, "XX"]) {
		assert.equal(updatesBoxStartsTicked(undefined, elsewhere), false, String(elsewhere));
	}
	// A link that sets it wins, either way, wherever the visitor is.
	assert.equal(updatesBoxStartsTicked("1", "DE"), true);
	assert.equal(updatesBoxStartsTicked("0", "US"), false);
	assert.equal(updatesBoxStartsTicked("", "US"), false);
	const { readFileSync } = await import("node:fs");
	// The login screen reads the visitor's country from the request's headers.
	const startPage = readFileSync("src/screens/login.tsx", "utf8");
	assert.ok(startPage.includes("updatesBoxStartsTicked(sp.updates, visitorCountry((name) => getRequestHeader(name)))"));
});

test("the sign-in form asks about the newsletter once, and never puts someone back on a list they left", async () => {
	const { looksLikeAnEmailSoFar, newsletterChoiceAtSignIn } = await import("../lib/marketing/copy");
	// Never asked: the box decides.
	assert.equal(newsletterChoiceAtSignIn({ updates: true, recorded: null, created: true }), "subscribe");
	assert.equal(newsletterChoiceAtSignIn({ updates: true, recorded: undefined, created: false }), "subscribe");
	assert.equal(newsletterChoiceAtSignIn({ updates: false, recorded: null, created: true }), "record_no");
	// An older account signing in where no box was shown is not taken to have said no.
	assert.equal(newsletterChoiceAtSignIn({ updates: false, recorded: null, created: false }), "leave");
	// A choice on record stands, whatever the box says.
	for (const recorded of [true, false]) {
		for (const updates of [true, false]) {
			assert.equal(newsletterChoiceAtSignIn({ updates, recorded, created: false }), "leave");
		}
	}
	// The box shows once an address is typed.
	assert.equal(looksLikeAnEmailSoFar(" jane@example.com "), true);
	for (const partial of ["", "jane", "jane@", "jane@example", "jane@example.c", "a b@example.com"]) {
		assert.equal(looksLikeAnEmailSoFar(partial), false, partial);
	}
	const { readFileSync } = await import("node:fs");
	// Whoever agrees is told whose newsletter it is, on each site its own.
	for (const locale of LOCALES) {
		const said = ["login", "workspace"].map((file) => JSON.parse(readFileSync(`lib/i18n/messages/${locale}/${file}.json`, "utf8")));
		for (const label of [said[0].form.updatesLabel, said[1].newsletter.contentRewardsUpdatesLabel]) assert.ok(label.includes("{site} Newsletter"), `${locale}: ${label}`);
	}
	const form = readFileSync("components/app-login-form.tsx", "utf8");
	assert.ok(form.includes("const updatesBox = !updatesShown ? null : ("));
	assert.ok(form.includes("updates: updatesShown && updates"));
	assert.ok(form.includes('if (updatesShown && updates) googleParams.set("updates", "1");'));
	const auth = readFileSync("lib/auth/app.ts", "utf8");
	// Somebody on their way to buy something is shown no box (the payment sheet tells them), so nothing is recorded for them yet.
	assert.ok(form.includes("const buying = isBuyPath(next);") && form.includes("if (buying || !looksLikeAnEmailSoFar(email)) return;"));
	assert.ok(auth.includes("applyNewsletterChoiceAtSignIn(service, row, { updates: opts.updates === true, created: created && !isBuyPath(signInRedirect(opts.next)) })"));
	assert.ok(auth.includes('if (choice === "subscribe") await setNewsletterOptIn(service, row, true, { source: "app" });'));
});

test("the newsletter box shows only for an address the lookup said to ask", async () => {
	const { asksAboutNewsletter, updatesBoxShown, newsletterEmailKey } = await import("../lib/marketing/copy");
	// No account, or an account never asked: ask. A recorded yes or no: do not.
	assert.equal(asksAboutNewsletter([]), true);
	assert.equal(asksAboutNewsletter([null]), true);
	assert.equal(asksAboutNewsletter([undefined, null]), true);
	assert.equal(asksAboutNewsletter([true]), false);
	assert.equal(asksAboutNewsletter([false]), false);
	assert.equal(asksAboutNewsletter([null, false]), false);

	assert.equal(newsletterEmailKey("  Jane@Example.com "), "jane@example.com");
	// Hidden until the answer for this exact address is in.
	assert.equal(updatesBoxShown("jane@example.com", null), false);
	assert.equal(updatesBoxShown("Jane@Example.com", { email: "jane@example.com", ask: true }), true);
	assert.equal(updatesBoxShown("jane@example.com", { email: "jane@example.com", ask: false }), false);
	// An answer for another address (the person kept typing) does not count.
	assert.equal(updatesBoxShown("jane@example.co", { email: "jane@example.com", ask: true }), false);
	assert.equal(updatesBoxShown("jane@", { email: "jane@", ask: true }), false);
});

test("visitorCountry: Vercel's header, else Cloudflare's; XX and T1 are unknown", () => {
	const from = (h: Record<string, string>) => (name: string) => h[name] ?? null;
	assert.equal(visitorCountry(from({ "x-vercel-ip-country": "us" })), "US");
	assert.equal(visitorCountry(from({ "cf-ipcountry": "US" })), "US");
	assert.equal(visitorCountry(from({ "x-vercel-ip-country": "DE", "cf-ipcountry": "US" })), "DE");
	assert.equal(visitorCountry(from({ "cf-ipcountry": "XX" })), null);
	assert.equal(visitorCountry(from({ "cf-ipcountry": "T1" })), null);
	assert.equal(visitorCountry(from({})), null);
	assert.equal(updatesBoxStartsTicked(undefined, visitorCountry(from({ "cf-ipcountry": "US" }))), true);
});
