/**
 * The pure parts of the Supabase Auth sign-in: the callback query every
 * route carries, the verified-email rule, the error mapping the routes and
 * the login page share, and the tags a fresh sign-up is mirrored with.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LOCALES } from "../lib/i18n/locales";
import { proxy } from "../proxy";
import { AppRequest } from "../src/web/http";

const load = () => import("../lib/auth/app");

test("signInQuery keeps next, updates and site and drops the rest", async () => {
	const { signInQuery } = await load();
	assert.equal(
		signInQuery({ next: "/app?from=guest&project=local_1", updates: true, site: "action-editor" }).toString(),
		"next=%2Fapp%3Ffrom%3Dguest%26project%3Dlocal_1&updates=1&site=action-editor",
	);
	assert.equal(signInQuery({}).toString(), "next=%2Fapp");
	assert.equal(signInQuery({ updates: false, site: null }).toString(), "next=%2Fapp");
});

test("an off-site next falls back to /app", async () => {
	const { signInQuery, signInRedirect, authCallbackUrl } = await load();
	assert.equal(signInQuery({ next: "https://evil.example/x" }).get("next"), "/app");
	assert.equal(signInRedirect("//evil.example"), "/app");
	assert.equal(signInRedirect("/pipelines/1"), "/pipelines/1");
	assert.equal(
		authCallbackUrl("https://actioneditor.com", { next: "/app", site: "action-editor" }),
		"https://actioneditor.com/api/auth/callback?next=%2Fapp&site=action-editor",
	);
});

test("the database's own email leads to the front page of a site that names no address: its code signs in there too", async () => {
	const front = async (query: string) => (await proxy(new AppRequest(`https://video.example.com/${query}`, { headers: { host: "video.example.com" } }))).headers.get("location");
	const code = "?code=3f1c8a52-7c1e-4a63-9d2f-0b6f3a1e7c55";
	assert.equal(await front(code), `https://video.example.com/api/auth/callback${code}`);
	const expired = "?error=access_denied&error_code=otp_expired";
	assert.equal(await front(expired), `https://video.example.com/api/auth/callback${expired}`);
	for (const other of ["", "?code=SPRING", "?ref=ada", `login${code}`]) assert.equal(await front(other), null, other);
});

test("loginErrorPath returns to /login with the context kept", async () => {
	const { loginErrorPath } = await load();
	assert.equal(
		loginErrorPath("auth_failed", { next: "/app", updates: true, site: "action-editor" }),
		"/login?next=%2Fapp&updates=1&site=action-editor&error=auth_failed",
	);
});

test("authEmailVerified: confirmed email, or Google with email_verified", async () => {
	const { authEmailVerified } = await load();
	const base = { email_confirmed_at: undefined, app_metadata: {}, user_metadata: {} };
	assert.equal(authEmailVerified({ ...base, email_confirmed_at: "2026-10-31T00:00:00Z" }), true);
	assert.equal(authEmailVerified(base), false);
	assert.equal(
		authEmailVerified({
			...base,
			app_metadata: { provider: "google" },
			user_metadata: { email_verified: true },
		}),
		true,
	);
	assert.equal(
		authEmailVerified({
			...base,
			app_metadata: { provider: "google" },
			user_metadata: { email_verified: false },
		}),
		false,
	);
	assert.equal(
		authEmailVerified({ ...base, app_metadata: { provider: "github" }, user_metadata: { email_verified: true } }),
		false,
	);
});

test("authDisplayName prefers full_name, then name, else null", async () => {
	const { authDisplayName } = await load();
	assert.equal(authDisplayName({ user_metadata: { full_name: " Jane Doe ", name: "jd" } }), "Jane Doe");
	assert.equal(authDisplayName({ user_metadata: { name: "jd" } }), "jd");
	assert.equal(authDisplayName({ user_metadata: { full_name: "   " } }), null);
	assert.equal(authDisplayName({ user_metadata: {} }), null);
});

test("AuthSignInError maps to a query code and a message; anything else is auth_failed", async () => {
	const { AuthSignInError, authErrorQueryCode, authSignInErrorMessage, AUTH_SIGN_IN_ERROR_COPY } = await load();
	const unverified = new AuthSignInError("unverified_email");
	assert.equal(unverified.name, "AuthSignInError");
	assert.equal(unverified.code, "unverified_email");
	assert.equal(authErrorQueryCode(unverified), "unverified_email");
	assert.equal(authSignInErrorMessage(unverified), AUTH_SIGN_IN_ERROR_COPY.unverified_email);
	assert.equal(authErrorQueryCode(new AuthSignInError("no_email")), "no_email");
	assert.equal(authErrorQueryCode(new Error("boom")), "auth_failed");
	assert.equal(authSignInErrorMessage(new Error("boom")), "Sign-in did not complete. Try again.");
});

test("a fresh sign-up is tagged with where it came from and its newsletter choice", async () => {
	const { signedUpEvent } = await load();
	const { highLevelSignUpTags } = await import("../integrations/highlevel");
	const tags = (ctx: object) => highLevelSignUpTags(signedUpEvent("app-signup", ctx) as never);
	assert.deepEqual(tags({ site: "action-editor", updates: true }), ["app-signup", "site:action-editor", "newsletter:on"]);
	assert.deepEqual(tags({}), ["app-signup", "site:cra", "newsletter:off"]);
});

// ── A teammate added by address becomes a HighLevel contact at sign-in ──────

/** A service client that answers each table with the rows given and notes which tables were asked. */
function fakeService(tables: Record<string, unknown>) {
	const asked: string[] = [];
	const from = (table: string) => {
		asked.push(table);
		const rows = tables[table];
		const chain: Record<string, unknown> = {};
		for (const step of ["select", "eq", "is", "not", "limit"]) chain[step] = () => chain;
		chain.maybeSingle = async () => ({ data: Array.isArray(rows) ? (rows[0] ?? null) : (rows ?? null), error: null });
		// Awaited as a list.
		chain.then = (resolve: (value: unknown) => unknown) =>
			Promise.resolve({ data: Array.isArray(rows) ? rows : [], error: null }).then(resolve);
		return chain;
	};
	return { service: { from } as never, asked };
}

test("an account that began as a seat is tagged as one, with the site and newsletter choice of its sign-in", async () => {
	const { signedUpEvent } = await load();
	const { highLevelSignUpTags } = await import("../integrations/highlevel");
	const tags = (ctx: object) => highLevelSignUpTags(signedUpEvent("team-seat", ctx) as never);
	assert.deepEqual(tags({ site: "action-editor", updates: true }), ["team-seat", "site:action-editor", "newsletter:on"]);
	assert.deepEqual(tags({}), ["team-seat", "site:cra", "newsletter:off"]);
});

test("a teammate added by address becomes a HighLevel contact when they sign in", async () => {
	const { mirrorSeatAccountOnSignIn } = await load();
	const row = { id: "u1", email: "mate@example.com", name: "Mate" };
	const ctx = { site: "action-editor", updates: false };
	const sent: { user: unknown; tags: readonly string[] }[] = [];
	const { highLevelSignUpTags } = await import("../integrations/highlevel");
	const mirror = (async (_service: unknown, contact: { userId: string; email: string; name?: string }, event: never) => {
		sent.push({ user: { id: contact.userId, email: contact.email, name: contact.name }, tags: highLevelSignUpTags(event) });
		return { providers: ["highlevel"], enrolled: false };
	}) as never;

	// Holding a seat its owner gave by address, and no contact yet: mirrored.
	const seat = fakeService({ users: { ghl_contact_id: null }, team_members: [{ team_id: "t1" }], team_invites: [] });
	assert.equal(await mirrorSeatAccountOnSignIn(seat.service, row, ctx, mirror), true);
	assert.deepEqual(sent, [{ user: row, tags: ["team-seat", "site:action-editor", "newsletter:off"] }]);

	// The seat was removed before the first sign-in: the team's record of giving it still counts.
	const removed = fakeService({ users: { ghl_contact_id: null }, team_members: [], team_invites: [{ id: "i1" }] });
	assert.equal(await mirrorSeatAccountOnSignIn(removed.service, row, { updates: true }, mirror), true);
	assert.deepEqual(sent[1].tags, ["team-seat", "site:cra", "newsletter:on"]);

	// Already a contact: one question, nothing else asked, nothing sent.
	const known = fakeService({ users: { ghl_contact_id: "contact_0" }, team_members: [{ team_id: "t1" }] });
	assert.equal(await mirrorSeatAccountOnSignIn(known.service, row, ctx, mirror), false);
	assert.deepEqual(known.asked, ["users"]);

	// Not a seat by address (a sign-up, a link's seat, an older account): left as it is.
	const other = fakeService({ users: { ghl_contact_id: null }, team_members: [], team_invites: [] });
	assert.equal(await mirrorSeatAccountOnSignIn(other.service, row, ctx, mirror), false);
	// No row to read: nothing sent.
	assert.equal(await mirrorSeatAccountOnSignIn(fakeService({}).service, row, ctx, mirror), false);
	assert.equal(sent.length, 2);

	// HighLevel unreachable: still no ghl_contact_id, so the next sign-in asks again.
});

test("the end of a sign-in mirrors a new account as a sign-up and a seat's account as a seat", () => {
	const auth = readFileSync("lib/auth/app.ts", "utf8");
	assert.match(
		auth,
		/if \(created\) await announceMarketingEvent\(service, \{ userId: row\.id, email: row\.email, name \}, signedUpEvent\("app-signup", ctx\)\);\s+\/\/[^\n]*\n\s+else await mirrorSeatAccountOnSignIn\(service, row, ctx\);/,
	);
	// What counts as a seat by address: held now with the owner's id on it, or on a team's record with no expiry.
	const seats = readFileSync("lib/team/seats.ts", "utf8");
	const lookup = seats.slice(seats.indexOf("export async function wasGivenSeatByAddress"), seats.indexOf("export type CreateTeamInviteResult"));
	assert.ok(lookup.includes('.from("team_members").select("team_id").eq("user_id", userId).not("invited_by", "is", null)'));
	assert.ok(lookup.includes('.from("team_invites").select("id").eq("used_by", userId).is("expires_at", null)'));
	// A link always has an expiry; the record of a seat by address never does.
	const record = seats.slice(seats.indexOf("export async function recordTeamSeatByAddress"), seats.indexOf("export async function wasGivenSeatByAddress"));
	assert.ok(!record.includes("expires_at"));
	assert.match(seats, /expires_at: expiresAt,/);
});

test("the email field says what is wrong, and suggests the domain that was probably meant", async () => {
	const { emailFieldProblem, suggestEmailDomain, suggestEmailFix } = await import("../lib/email/hints");
	assert.equal(emailFieldProblem(""), null);
	assert.equal(emailFieldProblem("jane@gmail.com"), null);
	assert.match(emailFieldProblem("jane.gmail.com") ?? "", /missing @/);
	assert.match(emailFieldProblem("jane@") ?? "", /after the @/);
	assert.match(emailFieldProblem("@gmail.com") ?? "", /before the @/);
	assert.match(emailFieldProblem("jane@gmail") ?? "", /incomplete/);
	assert.match(emailFieldProblem("jane@@gmail.com") ?? "", /only one @/);
	assert.match(emailFieldProblem("ja ne@gmail.com") ?? "", /spaces/);

	const fixes: Record<string, string> = {
		"gmial.com": "gmail.com", "gmai.com": "gmail.com", "gamil.com": "gmail.com", "gnail.com": "gmail.com",
		"gmail.co": "gmail.com", "gmail.con": "gmail.com", "gmail.cmo": "gmail.com", "gmail.net": "gmail.com",
		"gmil.con": "gmail.com", "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "yhaoo.com": "yahoo.com",
		"yahoo.con": "yahoo.com", "yahoo.co": "yahoo.com", "yaho.co.uk": "yahoo.co.uk", "yaho.ca": "yahoo.ca",
		"aoll.com": "aol.com", "alo.com": "aol.com", "aol.con": "aol.com", "hotmial.com": "hotmail.com",
		"hotmal.com": "hotmail.com", "hotnail.com": "hotmail.com", "hotmai.co.uk": "hotmail.co.uk",
		"outlok.com": "outlook.com", "otlook.com": "outlook.com", "iclod.com": "icloud.com", "icloud.co": "icloud.com",
		"lve.com": "live.com", "mns.com": "msn.com", "comcast.com": "comcast.net", "comcst.net": "comcast.net",
		"verizon.ney": "verizon.net", "sbcglobal.com": "sbcglobal.net", "protonmai.com": "protonmail.com",
		"mycompany.con": "mycompany.com", "acme.ney": "acme.net",
	};
	for (const [typed, meant] of Object.entries(fixes)) assert.equal(suggestEmailDomain(typed), meant, typed);

	// Real domains are left alone, including ones a letter away from a big provider.
	for (const fine of [
		"gmail.com", "yahoo.com", "yahoo.ca", "yahoo.co.uk", "aol.com", "hotmail.co.uk", "outlook.de", "live.nl",
		"icloud.com", "me.com", "mail.com", "mail.ru", "email.com", "ymail.com", "gmx.com", "proton.me",
		"contentrewardsai.com", "actioneditor.com", "example.co", "company.cm", "aon.com", "ao.com", "love.com",
		"olive.com", "man.com", "msu.edu", "mit.edu", "att.net", "cox.net",
	]) {
		assert.equal(suggestEmailDomain(fine), null, fine);
	}

	assert.equal(suggestEmailFix("Jane.Doe@gmial.com"), "Jane.Doe@gmail.com");
	assert.equal(suggestEmailFix(" jane@yahoo.con "), "jane@yahoo.com");
	assert.equal(suggestEmailFix("jane@gmail.com"), null);
	assert.equal(suggestEmailFix("jane"), null);
});

test("after a sign-up with a password the page takes the code of that email: it may have no link", () => {
	const form = readFileSync("components/app-login-form.tsx", "utf8");
	assert.match(form, /\{stage === "code" \|\| stage === "confirm" \? \(\s*<form onSubmit=\{verifyCode\}>/);
	for (const locale of LOCALES) {
		const text = JSON.parse(readFileSync(`lib/i18n/messages/${locale}/login.json`, "utf8")).form as Record<string, string>;
		assert.ok(text.confirmBody && text.alreadyConfirmed, locale);
	}
});
