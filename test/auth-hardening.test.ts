/**
 * Sign-in hardening (2026-12-08): the `next` path guard, link cookies that last no longer
 * than their link, HighLevel external-auth redirects and secret compares, the client IP rule,
 * the request host rule, the sign-in email limit, and password sessions that must prove the
 * address before they reach an account.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET ||= "auth-hardening-test-secret";
process.env.GHL_EXT_AUTH_CLIENT_ID = "client-id-1";
process.env.GHL_EXT_AUTH_CLIENT_SECRET = "client-secret-1";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("safeNextPath keeps same-site paths and refuses what a URL parser turns into another site", async () => {
	const { safeNextPath } = await import("../lib/site/account-pages");
	for (const ok of ["/app", "/workspace/media/editor/abc", "/app?from=guest&project=local_1", "/team/invite/x#top", "/a/b?q=1#h"]) {
		assert.equal(safeNextPath(ok), ok, ok);
	}
	for (const bad of [
		"/\t/evil.com",
		"/\n/evil.com",
		"/\r/evil.com",
		"/ /evil.com",
		"/ /evil.com",
		"/ /evil.com",
		"/\\evil.com",
		"/\\/evil.com",
		"//evil.com",
		"/x//evil.com",
		"https://evil.com",
		"/x?u=https://evil.com",
		"evil.com",
		"",
		"/\u0000",
		"/\u007f/evil.com",
	]) {
		assert.equal(safeNextPath(bad), "/app", JSON.stringify(bad));
	}
	assert.equal(safeNextPath(null, "/"), "/");
	// What is returned is what the parser made of it.
	assert.equal(safeNextPath("/a/../b"), "/b");
	assert.equal(new URL(safeNextPath("/\t/evil.com"), "https://actioneditor.com").origin, "https://actioneditor.com");
});

test("a session cookie can be made shorter, never longer, and its Max-Age follows", async () => {
	const sso = await import("../lib/ghl/sso");
	const full = sso.readSessionCookiePayload(sso.signSessionCookie("u1"));
	assert.ok(full && typeof full.iat === "number");
	assert.equal(full.exp - (full.iat ?? 0), sso.SESSION_COOKIE_MAX_AGE * 1000);
	assert.equal(sso.sessionCookieIsShortLived(full), false);

	const short = sso.signSessionCookie("u1", { lifetimeSeconds: 7200 });
	const sp = sso.readSessionCookiePayload(short);
	assert.ok(sp);
	assert.equal(sp.exp - (sp.iat ?? 0), 7200 * 1000);
	assert.equal(sso.sessionCookieIsShortLived(sp), true);
	assert.match(sso.serializeSessionCookie(short), /Max-Age=(7200|7199)(;|$)/);
	assert.match(sso.serializeSessionCookie(sso.signSessionCookie("u1")), new RegExp(`Max-Age=${sso.SESSION_COOKIE_MAX_AGE}(;|$)`));
	assert.match(sso.serializeSessionCookie(""), new RegExp(`Max-Age=${sso.SESSION_COOKIE_MAX_AGE}(;|$)`));
	assert.match(sso.clearSessionCookieHeader(), /Max-Age=0(;|$)/);

	// Capped at the default; junk means the default.
	const long = sso.readSessionCookiePayload(sso.signSessionCookie("u1", { lifetimeSeconds: 10 ** 9 }));
	assert.equal(long && long.exp - (long.iat ?? 0), sso.SESSION_COOKIE_MAX_AGE * 1000);
	assert.equal(sso.sessionCookieLifetimeSeconds(Number.NaN), sso.SESSION_COOKIE_MAX_AGE);
	assert.equal(sso.sessionCookieLifetimeSeconds(0), 1);

	// The reader takes `iat` only as a sane number.
	const now = Date.now();
	const base = { k: "session", userId: "u1", exp: now + 60_000 };
	assert.equal(sso.readSessionCookie(sso.signState({ ...base, iat: now })), "u1");
	assert.equal(sso.readSessionCookie(sso.signState(base)), "u1", "a cookie from before iat");
	assert.equal(sso.readSessionCookie(sso.signState({ ...base, iat: "x" })), null);
	assert.equal(sso.readSessionCookie(sso.signState({ ...base, iat: now + 60 * 60_000 })), null, "issued in the future");
	assert.equal(sso.readSessionCookie(sso.signState({ ...base, iat: base.exp })), null);
	assert.equal(sso.readSessionCookie(sso.signState({ userId: "u1", exp: now + 60_000, iat: now })), null, "legacy shape has no iat");
});

test("the layout does not stretch a link's cookie into a sign-in", async () => {
	const sso = await import("../lib/ghl/sso");
	const { sessionCookieNeedsWrite } = await import("../lib/auth/first-party-session");
	assert.equal(sessionCookieNeedsWrite(sso.signSessionCookie("u1", { lifetimeSeconds: 3600 }), "u1"), false);
	assert.equal(sessionCookieNeedsWrite(sso.signSessionCookie("u1", { lifetimeSeconds: 3600 }), "u2"), true);
	assert.equal(sessionCookieNeedsWrite(sso.signSessionCookie("u1"), "u1"), false);
	assert.equal(sessionCookieNeedsWrite(undefined, "u1"), true);
});

test("a recorder or OBS link opens a box-marked cookie no longer than the link, and leaves a sign-in alone", async () => {
	const sso = await import("../lib/ghl/sso");
	const { linkSessionSetCookie } = await import("../lib/auth/link-session");
	const now = Date.now();
	const header = linkSessionSetCookie({ userId: "u1", linkExpiresAt: now + 2 * 60 * 60_000, now });
	// The cookie is signed with the clock, which may have moved on since `now`.
	const signedBy = Date.now();
	assert.ok(header);
	const value = header.slice(`${sso.SESSION_COOKIE}=`.length, header.indexOf(";"));
	const payload = sso.readSessionCookiePayload(value, now);
	assert.ok(payload);
	assert.equal(payload.userId, "u1");
	assert.equal(payload.from, "box");
	assert.ok(payload.exp <= signedBy + 2 * 60 * 60_000);
	assert.match(header, /Max-Age=7200(;|$)/);
	// A 7-day OBS link: 7 days, not 30.
	const obs = linkSessionSetCookie({ userId: "u1", linkExpiresAt: now + 7 * 86_400_000, now });
	assert.match(obs ?? "", /Max-Age=604800(;|$)/);

	// The person's own cookie for the same account outlives the link: kept as it is.
	assert.equal(linkSessionSetCookie({ userId: "u1", linkExpiresAt: now + 60_000, currentCookie: sso.signSessionCookie("u1"), now }), null);
	// Another account's cookie, or one that runs out first, is replaced.
	assert.ok(linkSessionSetCookie({ userId: "u1", linkExpiresAt: now + 60_000, currentCookie: sso.signSessionCookie("u2"), now }));
	assert.ok(
		linkSessionSetCookie({
			userId: "u1",
			linkExpiresAt: now + 2 * 60 * 60_000,
			currentCookie: sso.signSessionCookie("u1", { lifetimeSeconds: 60 }),
			now,
		}),
	);
	// An expired link opens nothing.
	assert.equal(linkSessionSetCookie({ userId: "u1", linkExpiresAt: now - 1, now }), null);
});

test("the recorder page posts only to an editor on its own origin and drops its token from the address", () => {
	const page = read("app/(embeds)/recorder/page.tsx");
	assert.doesNotMatch(page, /postMessage\([^)]*"\*"\)/);
	assert.match(page, /opener\.location\.origin === window\.location\.origin/);
	assert.match(page, /postMessage\(message, window\.location\.origin\)/);
	assert.match(page, /clean\.searchParams\.delete\("rt"\);\s*window\.history\.replaceState/);
	const panel = read("packages/actioneditor-editor/editor/MediaRecordPanel.tsx");
	assert.match(panel, /event\.source !== popupWinRef\.current\) return;\s*if \(event\.origin !== window\.location\.origin\) return;/);
	assert.match(read("packages/actioneditor-editor/editor/ScreenRecorder.tsx"), /evt\.source !== popup \|\| evt\.origin !== window\.location\.origin/);
	const settings = read("app/(embeds)/ext/settings/page.tsx");
	assert.match(settings, /if \(!targets\.some\(\(w\) => w === event\.source\)\) return;/);
	// No origin list: agencies run HighLevel on their own domains.
	assert.match(settings, /if \(event\.origin === window\.location\.origin\) return;/);
});

test("HighLevel external auth sends codes only to HighLevel's callback and compares secrets in constant time", async () => {
	const ext = await import("../lib/ghl/external-auth");
	const cb = "https://services.leadconnectorhq.com/oauth/clients/abc/authentication/oauth2/callback";
	assert.equal(ext.isAllowedExtAuthRedirect(cb), true);
	for (const bad of [
		"https://evil.example/cb",
		"http://services.leadconnectorhq.com/oauth/cb",
		"https://services.leadconnectorhq.com.evil.example/cb",
		"https://user:pw@services.leadconnectorhq.com/cb",
		"https://sites.leadconnectorhq.com/cb",
		"not a url",
		"",
		null,
	]) {
		assert.equal(ext.isAllowedExtAuthRedirect(bad), false, String(bad));
	}
	const hosts = ext.extAuthRedirectHosts({ GHL_EXT_AUTH_REDIRECT_HOSTS: "auth.agency.example, .white.example" });
	assert.deepEqual(hosts, ["auth.agency.example", ".white.example"]);
	assert.equal(ext.isAllowedExtAuthRedirect("https://auth.agency.example/cb", hosts), true);
	assert.equal(ext.isAllowedExtAuthRedirect("https://a.white.example/cb", hosts), true);
	assert.equal(ext.isAllowedExtAuthRedirect("https://white.example/cb", hosts), false);
	assert.equal(ext.isAllowedExtAuthRedirect(cb, hosts), false, "the env list replaces the default");
	assert.deepEqual(ext.extAuthRedirectHosts({}), ["services.leadconnectorhq.com"]);

	assert.equal(ext.validateClientCredentials("client-id-1", "client-secret-1"), true);
	assert.equal(ext.validateClientCredentials("client-id-1", "wrong"), false);
	assert.equal(ext.validateClientCredentials("wrong", "client-secret-1"), false);
	assert.equal(ext.validateClientCredentials("", ""), false);

	const jwt = await ext.createJwt("u1", 60);
	assert.deepEqual(await ext.verifyJwt(jwt), { sub: "u1" });
	assert.equal(await ext.verifyJwt(`${jwt.slice(0, -2)}xx`), null);
	assert.equal(await ext.verifyJwt(`${jwt}x`), null);

	assert.match(read("app/api/ghl/external-auth/authorize/route.ts"), /if \(!isAllowedExtAuthRedirect\(ghlRedirectUri\)\)/);
});

test("the client IP comes from the header the platform writes", async () => {
	const { clientIp } = await import("../lib/util/client-ip");
	const h = (init: Record<string, string>) => new Headers(init);
	const spoofed = { "x-forwarded-for": "6.6.6.6, 1.1.1.1", "cf-connecting-ip": "6.6.6.6", "x-real-ip": "2.2.2.2" };
	// Workers: Cloudflare's own header.
	assert.equal(clientIp(h({ ...spoofed, "cf-connecting-ip": "3.3.3.3" }), "workers"), "3.3.3.3");
	assert.equal(clientIp(h({ "x-forwarded-for": "6.6.6.6, 1.1.1.1" }), "workers"), "1.1.1.1");
	// Vercel: never cf-connecting-ip, which Vercel passes through as sent.
	assert.equal(clientIp(h({ ...spoofed, "x-vercel-forwarded-for": "4.4.4.4" }), "vercel"), "4.4.4.4");
	assert.equal(clientIp(h(spoofed), "vercel"), "2.2.2.2");
	assert.equal(clientIp(h({ "x-forwarded-for": "5.5.5.5" }), "vercel"), "5.5.5.5");
	// Elsewhere: the hop the nearest proxy added, or the header the operator names.
	assert.equal(clientIp(h(spoofed), "other", {}), "1.1.1.1");
	assert.equal(clientIp(h(spoofed), "other", { CLIENT_IP_HEADER: "X-Real-IP" }), "2.2.2.2");
	assert.equal(clientIp(h(spoofed), "other", { CLIENT_IP_HEADER: "x-forwarded-for" }), "1.1.1.1");
	assert.equal(clientIp(h({}), "other", {}), null);

	for (const path of ["lib/payments/guest-checkout.ts", "lib/plan/trial-credits.ts"]) {
		assert.doesNotMatch(read(path), /x-forwarded-for/, path);
		assert.match(read(path), /clientIp\(/, path);
	}
});

test("the public host is the request's own; a forwarded host counts only behind a local proxy", async () => {
	const { requestPublicHost, requestPublicOrigin } = await import("../lib/auth/request-host");
	const req = (url: string, headers: Record<string, string>) => ({ url, headers: new Headers(headers) });
	assert.equal(requestPublicHost(req("https://actioneditor.com/x", { host: "actioneditor.com", "x-forwarded-host": "evil.example" })), "actioneditor.com");
	assert.equal(requestPublicHost(req("http://localhost:3000/x", { host: "localhost:3000", "x-forwarded-host": "abc.trycloudflare.com" })), "abc.trycloudflare.com");
	assert.equal(requestPublicOrigin(req("https://actioneditor.com/x", { host: "actioneditor.com", "x-forwarded-host": "evil.example" })), "https://actioneditor.com");
	assert.equal(requestPublicOrigin(req("http://localhost:3000/x", { host: "localhost:3000", "x-forwarded-proto": "https", "x-forwarded-host": "t.example" })), "https://t.example");
	assert.equal(requestPublicOrigin(req("https://a.example/x", { host: "a.example", "x-forwarded-proto": "javascript" })), "https://a.example");

	const { requestOrigin } = await import("../lib/oauth/metadata");
	assert.equal(requestOrigin(req("https://actioneditor.com/x", { host: "actioneditor.com", "x-forwarded-host": "evil.example" })), "https://actioneditor.com");

	const action = read("src/routes/api/server-action.ts");
	assert.doesNotMatch(action, /if \(!origin\) return true;/);
	assert.doesNotMatch(action, /x-forwarded-host/);
	assert.match(action, /if \(site\) return site === "same-origin";\s*return false;/);
});

test("sign-in emails are limited per address and per IP", async () => {
	const { signInEmailRateLimited, SIGN_IN_EMAILS_PER_ADDRESS, SIGN_IN_EMAILS_PER_IP } = await import("../lib/auth/app-route");
	const { resetGuestCheckoutRateLimits } = await import("../lib/payments/guest-checkout");
	resetGuestCheckoutRateLimits();
	const t0 = 5_000_000;
	const from = (ip: string) => new Headers({ "x-forwarded-for": ip });
	for (let i = 0; i < SIGN_IN_EMAILS_PER_ADDRESS; i++) {
		assert.equal(signInEmailRateLimited("a@x.com", from(`10.0.0.${i}`), t0 + i), false);
	}
	assert.equal(signInEmailRateLimited("A@x.com", from("10.0.1.1"), t0 + 10), true, "per address, any case");
	resetGuestCheckoutRateLimits();
	for (let i = 0; i < SIGN_IN_EMAILS_PER_IP; i++) {
		assert.equal(signInEmailRateLimited(`p${i}@x.com`, from("9.9.9.9"), t0 + i), false);
	}
	assert.equal(signInEmailRateLimited("new@x.com", from("9.9.9.9"), t0 + 20), true, "per IP");
	assert.equal(signInEmailRateLimited("new@x.com", from("9.9.9.9"), t0 + 10 * 60_000 + 30), false, "the window passes");
	resetGuestCheckoutRateLimits();
	assert.match(read("app/api/auth/otp/send/route.ts"), /if \(signInEmailRateLimited\(email, request\.headers\)\)/);
});

/** Just enough of a Supabase client for completeSignIn and startEmailProof. */
function fakeSupabase(user: Record<string, unknown>, rows: { id: string; auth_user_id: string | null; email: string }[]) {
	const calls: string[] = [];
	const query = (filter: (r: (typeof rows)[number]) => boolean) => ({
		maybeSingle: async () => ({ data: rows.find(filter) ?? null, error: null }),
		limit: async () => ({ data: rows.filter(filter), error: null }),
	});
	const client = {
		auth: {
			getUser: async () => ({ data: { user }, error: null }),
			signOut: async () => {
				calls.push("signOut");
				return { error: null };
			},
			signInWithOtp: async (args: { email: string; options: { shouldCreateUser: boolean } }) => {
				calls.push(`otp:${args.email}:${args.options.shouldCreateUser}`);
				return { error: null };
			},
			admin: {
				updateUserById: async (id: string, attrs: { password?: string }) => {
					calls.push(`password:${id}:${typeof attrs.password === "string" && attrs.password.length >= 32}`);
					return { error: null };
				},
			},
		},
		from: () => ({
			select: () => ({
				eq: (_col: string, v: string) => query((r) => r.auth_user_id === v || r.id === v),
				ilike: () => query((r) => r.email === user.email),
			}),
			update: (values: Record<string, unknown>) => ({
				eq: async (col: string, v: string) => {
					// A replaced password ends the account's sessions (lib/auth/session-revocation.ts).
					calls.push("sessions_valid_after" in values ? `revoke:${col}:${v}` : "link");
					return { error: null };
				},
			}),
		}),
	};
	return { client: client as never, calls };
}

test("a password session for an auth user with no tied account proves the address first", async () => {
	const { completeSignIn, EmailProofRequiredError, startEmailProof } = await import("../lib/auth/app");
	const user = {
		id: "auth-new",
		email: "owner@x.com",
		email_confirmed_at: new Date().toISOString(),
		app_metadata: { provider: "email" },
		user_metadata: {},
	};
	// An existing account with that address, not yet tied to a sign-in (a stub, a seat, an owner).
	const { client, calls } = fakeSupabase(user, [{ id: "row-1", auth_user_id: null, email: "owner@x.com" }]);
	let thrown: unknown;
	try {
		await completeSignIn({ supabase: client, service: client, origin: "https://a.example", requireLinkedAccount: true });
	} catch (err) {
		thrown = err;
	}
	assert.ok(thrown instanceof EmailProofRequiredError);
	assert.equal(thrown.authUserId, "auth-new");
	assert.ok(!calls.includes("link"), "the stub was not claimed");

	const sendError = await startEmailProof({ supabase: client, service: client, err: thrown, origin: "https://a.example", ctx: {} });
	assert.equal(sendError, null);
	assert.deepEqual(calls, ["password:auth-new:true", "revoke:auth_user_id:auth-new", "signOut", "otp:owner@x.com:false"]);

	const quiet = fakeSupabase(user, []);
	await startEmailProof({ supabase: quiet.client, service: quiet.client, err: thrown, origin: "https://a.example", ctx: {}, sendEmail: false });
	assert.deepEqual(quiet.calls, ["password:auth-new:true", "revoke:auth_user_id:auth-new", "signOut"]);

	const route = read("app/api/auth/password/route.ts");
	assert.match(route, /completeSignIn\(\{ supabase, origin, \.\.\.ctx, requireLinkedAccount: true \}\)/);
	assert.match(route, /return json\(200, \{ pending: "confirm_email" \}\);\s*\}\s*\}\s*$/);
	// The other sign-ins prove the address themselves and are unchanged.
	for (const path of ["app/api/auth/callback/route.ts", "app/api/auth/otp/verify/route.ts"]) {
		assert.doesNotMatch(read(path), /requireLinkedAccount/, path);
	}
});

test("a box or link session cannot set the account's password", () => {
	assert.match(read("app/api/auth/password/set/route.ts"), /if \(sessionCookieIsFromBox\(request\.cookies\.get\(SESSION_COOKIE\)\?\.value\)\) \{/);
});
