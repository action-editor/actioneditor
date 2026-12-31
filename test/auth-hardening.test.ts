/**
 * Sign-in hardening (2026-12-08): the `next` path guard, recorder and OBS links that sign
 * nobody in, HighLevel external-auth redirects and secret compares, the client IP rule,
 * the request host rule, the sign-in email limit, and password sessions that must prove the
 * address before they reach an account.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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

test("the layout does not stretch a short cookie into a sign-in", async () => {
	const sso = await import("../lib/ghl/sso");
	const { sessionCookieNeedsWrite } = await import("../lib/auth/first-party-session");
	assert.equal(sessionCookieNeedsWrite(sso.signSessionCookie("u1", { lifetimeSeconds: 3600 }), "u1"), false);
	assert.equal(sessionCookieNeedsWrite(sso.signSessionCookie("u1", { lifetimeSeconds: 3600 }), "u2"), true);
	assert.equal(sessionCookieNeedsWrite(sso.signSessionCookie("u1"), "u1"), false);
	assert.equal(sessionCookieNeedsWrite(undefined, "u1"), true);
});

test("a recorder link and an OBS link sign nobody in, whoever the browser is signed in as", async () => {
	const sso = await import("../lib/ghl/sso");
	const { AppRequest } = await import("../src/web/http");
	const { mintRecorderToken } = await import("../lib/recorder/auth");
	const { mintObsPlayerToken } = await import("../lib/livestream/obs-player-auth");
	const recorder = await import("../app/(embeds)/recorder/authorize/route");
	const obs = await import("../app/(embeds)/live/obs/authorize/route");

	const rt = mintRecorderToken({ userId: "u1", projectId: "library", folderId: "f1", voiceClone: true });
	const ot = mintObsPlayerToken({ userId: "u1", playlistId: "pl1" }).token;
	const links = [
		{ GET: recorder.GET, address: "/recorder/authorize?modes=screen,mic&token=", token: rt, opens: "/recorder", param: "rt", bad: "invalid_recorder_token" },
		{ GET: obs.GET, address: "/live/obs/authorize?token=", token: ot, opens: "/live/obs/player", param: "ot", bad: "invalid_obs_player_token" },
	];
	// Nobody, the link's own account, another account, and a session about to run out.
	const cookies = [null, sso.signSessionCookie("u1"), sso.signSessionCookie("u2"), sso.signSessionCookie("u1", { lifetimeSeconds: 60 })];
	for (const link of links) {
		const open = (token: string, cookie: string | null) =>
			link.GET(
				new AppRequest(`https://app.test${link.address}${encodeURIComponent(token)}`, {
					headers: cookie ? { cookie: `${sso.SESSION_COOKIE}=${cookie}` } : {},
				}),
			);
		for (const cookie of cookies) {
			const res = await open(link.token, cookie);
			assert.equal(res.status, 302, link.opens);
			assert.equal(res.headers.get("set-cookie"), null, `${link.opens}: the answer writes no cookie`);
			assert.equal(res.headers.get("cache-control"), "no-store");
			const to = new URL(res.headers.get("location") ?? "");
			assert.equal(to.pathname, link.opens);
			assert.equal(to.searchParams.get(link.param), link.token, "the page gets the token, its only credential");
		}
		const refused = await open(`${link.token}x`, null);
		assert.equal(refused.status, 401);
		assert.deepEqual(await refused.json(), { error: link.bad });
	}
	// Where a take belongs comes from the signed claims, whatever the address asks for.
	const to = new URL((await recorder.GET(new AppRequest(`https://app.test/recorder/authorize?modes=screen&token=${encodeURIComponent(rt)}`))).headers.get("location") ?? "");
	assert.deepEqual(
		["projectId", "folderId", "purpose", "modes"].map((key) => to.searchParams.get(key)),
		["library", "f1", "voice-clone", "mic"],
	);
});

// A link's token is good only where a route asks for it, so these two lists are all its holder can
// reach. Adding a route to one is a decision: what may a stranger who was handed the link do there?
test("only the routes their pages need take a recorder link or an OBS link", () => {
	const sources = ["app", "integrations", "lib", "packages", "sites", "src"].flatMap((dir) =>
		readdirSync(new URL(`../${dir}`, import.meta.url), { recursive: true, encoding: "utf8" })
			.filter((name) => /\.tsx?$/.test(name) && !name.includes("node_modules"))
			.map((name) => ({ file: `${dir}/${name}`, text: read(`${dir}/${name}`) })),
	);
	const calling = (names: RegExp) => sources.flatMap(({ file, text }) => (names.test(text) ? [file] : [])).sort();

	assert.deepEqual(calling(/\b(resolveRecorderRequestUser|recorderRequestUser|verifyRecorderToken|readRecorderToken)\(/), [
		"app/(embeds)/recorder/authorize/route.ts",
		"app/api/editor/record-direct-upload/route.ts",
		"app/api/editor/shared-ghl-upload-target/route.ts",
		"app/api/external-transcripts/route.ts",
		"app/api/ghl/locations/mine/route.ts",
		"app/api/recorder/complete/route.ts",
		"integrations/highlevel/routes/media/browse-shared.ts",
		"integrations/highlevel/routes/media/browse.ts",
		"integrations/highlevel/routes/media/create-folder.ts",
		"integrations/highlevel/routes/media/upload-target.ts",
		"lib/library-media/items.ts",
		"lib/library-media/route.ts",
		"lib/recorder/auth.ts",
		"lib/recorder/request-user.ts",
	]);
	// One library route files the take; the others pass no `recorderLink` and take the sign-in alone.
	assert.deepEqual(calling(/recorderLink: true/), ["app/api/library/media/route.ts"]);
	assert.deepEqual(calling(/\b(obsContextFromToken|verifyObsPlayerToken)\(/), [
		"app/(embeds)/live/obs/authorize/route.ts",
		"app/api/live/obs/state/route.ts",
		"app/api/live/obs/template/route.ts",
		"lib/livestream/obs-ctx.ts",
		"lib/livestream/obs-player-auth.ts",
	]);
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
	const { requestPublicHost, requestPublicHref, requestPublicOrigin } = await import("../lib/auth/request-host");
	const req = (url: string, headers: Record<string, string>) => ({ url, headers: new Headers(headers) });
	assert.equal(requestPublicHost(req("https://actioneditor.com/x", { host: "actioneditor.com", "x-forwarded-host": "evil.example" })), "actioneditor.com");
	assert.equal(requestPublicHost(req("http://localhost:3000/x", { host: "localhost:3000", "x-forwarded-host": "abc.trycloudflare.com" })), "abc.trycloudflare.com");
	assert.equal(requestPublicOrigin(req("https://actioneditor.com/x", { host: "actioneditor.com", "x-forwarded-host": "evil.example" })), "https://actioneditor.com");
	assert.equal(requestPublicOrigin(req("http://localhost:3000/x", { host: "localhost:3000", "x-forwarded-proto": "https", "x-forwarded-host": "t.example" })), "https://t.example");
	assert.equal(requestPublicOrigin(req("https://a.example/x", { host: "a.example", "x-forwarded-proto": "javascript" })), "https://a.example");
	// A proxy says the browser came by https; nobody's header takes https away.
	assert.equal(requestPublicOrigin(req("http://a.example/x", { host: "a.example", "x-forwarded-proto": "https" })), "https://a.example");
	assert.equal(requestPublicOrigin(req("https://a.example/x", { host: "a.example", "x-forwarded-proto": "http" })), "https://a.example");

	// The same as a whole address: what src/server.ts gives every request.
	const href = (url: string, headers: Record<string, string>) => requestPublicHref(req(url, headers));
	assert.equal(href("http://a.example/x/y?z=%2F1", { host: "a.example", "x-forwarded-proto": "https" }), "https://a.example/x/y?z=%2F1");
	assert.equal(href("http://a.example/x", { host: "a.example" }), "http://a.example/x");
	assert.equal(href("http://127.0.0.1:3000/x", { host: "127.0.0.1:3000", "x-forwarded-host": "t.example", "x-forwarded-proto": "https" }), "https://t.example/x");
	assert.equal(href("http://a.example/x", { host: "a.example", "x-forwarded-host": "evil.example" }), "http://a.example/x");
	// A Host that is more than a host names nothing.
	for (const host of ["evil.example/x?y=", "me@evil.example", "a b"]) assert.equal(href("http://_invalid_/x", { host, "x-forwarded-proto": "https" }), "http://_invalid_/x", host);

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

	const sendError = await startEmailProof({ supabase: client, service: client, err: thrown, callbackUrl: "https://a.example/api/auth/callback" });
	assert.equal(sendError, null);
	assert.deepEqual(calls, ["password:auth-new:true", "revoke:auth_user_id:auth-new", "signOut", "otp:owner@x.com:false"]);

	const quiet = fakeSupabase(user, []);
	await startEmailProof({ supabase: quiet.client, service: quiet.client, err: thrown, callbackUrl: null, sendEmail: false });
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
