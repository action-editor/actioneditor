/**
 * HighLevel External Authentication asks before it links an account (2026-12-08).
 *
 * GET /api/ext-auth/authorize used to mint a code for whoever was signed in and send it to
 * HighLevel at once, so a person who opened a link someone else started in their own HighLevel
 * location linked their account to that location without a word on screen. Now the GET makes
 * nothing and opens the consent page (/oauth/highlevel); Allow posts to /api/ext-auth/consent,
 * which needs a full sign-in, a post from this site, the signed request (10 minutes, answered
 * once) and the page's ticket for the same account. Cancel answers access_denied. The code is
 * bound to its redirect_uri at the token exchange whenever the exchange names one.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET ||= "ext-auth-consent-test-secret";
process.env.GHL_EXT_AUTH_CLIENT_ID = "client-id-1";
process.env.GHL_EXT_AUTH_CLIENT_SECRET = "client-secret-1";
delete process.env.GHL_EXT_AUTH_REDIRECT_HOSTS;

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const CALLBACK = "https://services.leadconnectorhq.com/oauth/clients/abc/authentication/oauth2/callback";
const ORIGIN = "https://app.test";

type Row = { code: string; user_id: string; redirect_uri: string; expires_at: string; used: boolean };

async function setup() {
	const ext = await import("../lib/ghl/external-auth");
	const rows = new Map<string, Row>();
	ext.setExtAuthCodeStoreForTests({
		async insert(row) {
			if (rows.has(row.code)) return "duplicate";
			rows.set(row.code, { ...row, used: false });
			return "ok";
		},
		async claim(code) {
			const row = rows.get(code);
			if (!row || row.used) return null;
			row.used = true;
			return { user_id: row.user_id, redirect_uri: row.redirect_uri, expires_at: row.expires_at };
		},
	});
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/external-auth/authorize/route");
	const { POST } = await import("../app/api/ghl/external-auth/consent/route");
	const consent = await import("../lib/ghl/external-auth-consent");
	const sso = await import("../lib/ghl/sso");
	const cookieFor = (userId: string, options?: Parameters<typeof sso.signSessionCookie>[1]) =>
		`ae_session=${sso.signSessionCookie(userId, options)}`;

	const authorize = (query: string, headers: Record<string, string> = {}) =>
		GET(new AppRequest(`${ORIGIN}/api/ghl/external-auth/authorize?${query}`, { headers }));

	/** The request token the authorize step put in the consent page's address. */
	const requestFrom = (res: Response): string => {
		const location = res.headers.get("location") ?? "";
		const url = new URL(location, ORIGIN);
		assert.equal(url.pathname, "/oauth/highlevel");
		const token = url.searchParams.get("request");
		assert.ok(token);
		return token;
	};

	const post = (form: Record<string, string>, headers: Record<string, string> = {}) =>
		POST(
			new AppRequest(`${ORIGIN}/api/ghl/external-auth/consent`, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					origin: ORIGIN,
					"sec-fetch-site": "same-origin",
					...headers,
				},
				body: new URLSearchParams(form).toString(),
			}),
		);

	return { ext, rows, authorize, requestFrom, post, consent, sso, cookieFor };
}

test("the authorize GET mints nothing: it opens the consent page with a signed request", async () => {
	const { rows, authorize, requestFrom, consent, cookieFor } = await setup();
	const q = new URLSearchParams({ redirect_uri: CALLBACK, state: "hl-state-1", response_type: "code" }).toString();

	for (const headers of [{}, { cookie: cookieFor("victim") }] as Record<string, string>[]) {
		const res = await authorize(q, headers);
		assert.equal(res.status, 302);
		assert.equal(res.headers.get("cache-control"), "no-store");
		const token = requestFrom(res);
		const req = consent.readExtAuthRequest(token);
		assert.ok(req);
		assert.equal(req.redirectUri, CALLBACK);
		assert.equal(req.state, "hl-state-1");
		// The address is relative (the page opens on the host HighLevel called) and has no `//`
		// outside the scheme, so it survives safeNextPath as a sign-in `next`.
		assert.ok((res.headers.get("location") ?? "").startsWith("/oauth/highlevel?request="));
	}
	assert.equal(rows.size, 0, "no code stored by GET");

	assert.equal((await authorize(new URLSearchParams({ redirect_uri: CALLBACK }).toString())).status, 400);
	assert.equal(
		(await authorize(new URLSearchParams({ redirect_uri: "https://evil.example/cb", state: "s" }).toString())).status,
		400,
	);

	const src = read("app/api/ghl/external-auth/authorize/route.ts");
	assert.doesNotMatch(src, /createAuthCode|storeConsentedAuthCode|readSessionCookie/);
});

test("signed out, the consent page sends to sign-in with a safe next back to itself", async () => {
	const { authorize, requestFrom } = await setup();
	const { highLevelConsentView } = await import("../lib/ghl/external-auth-consent-page");
	const { safeNextPath } = await import("../lib/site/account-pages");
	const token = requestFrom(await authorize(new URLSearchParams({ redirect_uri: CALLBACK, state: "s" }).toString()));

	const view = await highLevelConsentView({ query: `?request=${token}`, cookie: null, postTo: "/api/ext-auth/consent" });
	assert.equal(view.view, "signIn");
	assert.ok(view.view === "signIn");
	const href = new URL(view.href, ORIGIN);
	assert.equal(href.pathname, "/login");
	const next = href.searchParams.get("next");
	assert.equal(safeNextPath(next), `/oauth/highlevel?request=${token}`, "next passes the guard unchanged");

	for (const query of ["", "?request=nope", `?request=${token}x`, `?request=${token}&request=${token}`]) {
		assert.equal((await highLevelConsentView({ query, cookie: null, postTo: "/x" })).view, "expired", query);
	}
});

test("a box's or a link's short cookie is not offered Allow", async () => {
	const { authorize, requestFrom, cookieFor } = await setup();
	const { highLevelConsentView } = await import("../lib/ghl/external-auth-consent-page");
	const token = requestFrom(await authorize(new URLSearchParams({ redirect_uri: CALLBACK, state: "s" }).toString()));
	for (const options of [{ fromBox: true }, { lifetimeSeconds: 7200 }]) {
		const cookie = cookieFor("u1", options).slice("ae_session=".length);
		const view = await highLevelConsentView({ query: `?request=${token}`, cookie, postTo: "/x" });
		assert.equal(view.view, "signInAgain", JSON.stringify(options));
	}
});

test("Allow needs a full session, the page's ticket for that account, and a post from this site", async () => {
	const { rows, authorize, requestFrom, post, consent, cookieFor } = await setup();
	const token = requestFrom(await authorize(new URLSearchParams({ redirect_uri: CALLBACK, state: "hl-state-2" }).toString()));
	const req = consent.readExtAuthRequest(token);
	assert.ok(req);
	const ticket = consent.signConsentTicket("u1", req);
	const good = { request: token, ticket, decision: "approve" };
	const cookie = cookieFor("u1");

	// No session.
	assert.equal((await post(good)).status, 401);
	// A worker box's cookie, and a 2-hour link cookie.
	assert.equal((await post(good, { cookie: cookieFor("u1", { fromBox: true }) })).status, 403);
	assert.equal((await post(good, { cookie: cookieFor("u1", { lifetimeSeconds: 7200 }) })).status, 403);
	// Another site's post, by Sec-Fetch-Site and by Origin.
	assert.equal((await post(good, { cookie, "sec-fetch-site": "cross-site" })).status, 403);
	assert.equal((await post(good, { cookie, origin: "https://evil.example" })).status, 403);
	assert.equal((await post(good, { cookie, origin: "null", "sec-fetch-site": "" })).status, 403);
	// No ticket, another account's ticket, another request's ticket.
	assert.equal((await post({ request: token, decision: "approve" }, { cookie })).status, 400);
	assert.equal((await post({ ...good, ticket: consent.signConsentTicket("attacker", req) }, { cookie })).status, 400);
	const other = consent.readExtAuthRequest(consent.signExtAuthRequest({ redirectUri: CALLBACK, state: "x" }));
	assert.ok(other);
	assert.equal((await post({ ...good, ticket: consent.signConsentTicket("u1", other) }, { cookie })).status, 400);
	// A changed request token.
	assert.equal((await post({ ...good, request: `${token.slice(0, -2)}xx` }, { cookie })).status, 400);
	assert.equal(rows.size, 0, "nothing stored on a refusal");

	const res = await post(good, { cookie });
	assert.equal(res.status, 303);
	const location = new URL(res.headers.get("location") ?? "");
	assert.equal(`${location.origin}${location.pathname}`, CALLBACK);
	assert.equal(location.searchParams.get("state"), "hl-state-2");
	const code = location.searchParams.get("code");
	assert.ok(code);
	assert.equal(rows.get(code)?.user_id, "u1");
	assert.equal(rows.get(code)?.redirect_uri, CALLBACK);

	// The same request answered again: refused, no second code.
	const again = await post(good, { cookie });
	assert.equal(again.status, 400);
	assert.equal(rows.size, 1);
});

test("Cancel returns access_denied with HighLevel's state and stores nothing", async () => {
	const { rows, authorize, requestFrom, post } = await setup();
	const token = requestFrom(await authorize(new URLSearchParams({ redirect_uri: CALLBACK, state: "hl-state-3" }).toString()));
	const res = await post({ request: token, decision: "deny" });
	assert.equal(res.status, 303);
	const location = new URL(res.headers.get("location") ?? "");
	assert.equal(`${location.origin}${location.pathname}`, CALLBACK);
	assert.equal(location.searchParams.get("error"), "access_denied");
	assert.equal(location.searchParams.get("state"), "hl-state-3");
	assert.equal(location.searchParams.get("code"), null);
	assert.equal(rows.size, 0);
	// Cancel from another site is refused too.
	assert.equal((await post({ request: token, decision: "deny" }, { "sec-fetch-site": "cross-site" })).status, 403);
});

test("an expired or forged request is refused", async () => {
	const { post, consent, cookieFor, rows } = await setup();
	const old = Date.now() - consent.EXT_AUTH_REQUEST_TTL_MS - 1000;
	const expired = consent.signExtAuthRequest({ redirectUri: CALLBACK, state: "s" }, old);
	assert.equal(consent.readExtAuthRequest(expired), null);
	const live = consent.readExtAuthRequest(expired, old + 1000);
	assert.ok(live);
	const cookie = cookieFor("u1");
	const res = await post({ request: expired, ticket: consent.signConsentTicket("u1", live), decision: "approve" }, { cookie });
	assert.equal(res.status, 400);
	assert.equal((await post({ request: expired, decision: "deny" })).status, 400);
	// A session cookie or another signed thing is not a request token, nor a ticket.
	const session = cookie.slice("ae_session=".length);
	assert.equal(consent.readExtAuthRequest(session), null);
	const sso = await import("../lib/ghl/sso");
	assert.equal(consent.readExtAuthRequest(sso.signState({ k: "ghl_ext_auth_request", ru: CALLBACK, st: "s", n: "x".repeat(22), exp: Date.now() + 1000 })), null);
	// A request whose redirect_uri is not HighLevel's is refused even when signed.
	const evil = consent.signExtAuthRequest({ redirectUri: "https://evil.example/cb", state: "s" });
	assert.equal((await post({ request: evil, decision: "deny" })).status, 400);
	assert.equal(rows.size, 0);
});

test("the token exchange binds the code to its redirect_uri", async () => {
	const { ext, rows } = await setup();
	const { POST } = await import("../app/api/ghl/external-auth/token/route");
	const { AppRequest } = await import("@/src/web/http");
	const put = (code: string, expiresIn = 60_000) =>
		rows.set(code, { code, user_id: "u1", redirect_uri: CALLBACK, expires_at: new Date(Date.now() + expiresIn).toISOString(), used: false });

	put("c1");
	assert.equal(await ext.consumeAuthCode("c1", "https://services.leadconnectorhq.com/other"), null, "another redirect_uri");
	assert.equal(await ext.consumeAuthCode("c1", CALLBACK), null, "spent by the failed try");
	put("c2");
	assert.equal(await ext.consumeAuthCode("c2", CALLBACK), "u1");
	assert.equal(await ext.consumeAuthCode("c2", CALLBACK), null, "once");
	put("c3");
	assert.equal(await ext.consumeAuthCode("c3"), "u1", "no redirect_uri in the request: not checked");
	put("c4", -1000);
	assert.equal(await ext.consumeAuthCode("c4", CALLBACK), null, "expired");
	assert.equal(await ext.consumeAuthCode("", CALLBACK), null);

	const exchange = (body: Record<string, string>) =>
		POST(
			new AppRequest(`${ORIGIN}/api/ghl/external-auth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(body).toString(),
			}),
		);
	const base = { grant_type: "authorization_code", client_id: "client-id-1", client_secret: "client-secret-1" };
	put("c5");
	const wrong = await exchange({ ...base, code: "c5", redirect_uri: "https://services.leadconnectorhq.com/x" });
	assert.equal(wrong.status, 400);
	assert.equal(((await wrong.json()) as { error: string }).error, "invalid_grant");
	assert.equal(rows.get("c5")?.used, true, "a wrong try spends the code");
	// (A good exchange goes on to store a refresh token in the database, not run here.)
	assert.match(read("app/api/ghl/external-auth/token/route.ts"), /consumeAuthCode\(code, redirect_uri\)/);
});

test("the consent page is never framed and its form may answer to HighLevel", async () => {
	const { securityHeadersFor } = await import("../lib/site/security-headers");
	const { CONSENT_PAGE_PATH, CONSENT_POST_PATH } = await import("../lib/ghl/external-auth-consent");
	const headers = securityHeadersFor(CONSENT_PAGE_PATH);
	assert.equal(headers["X-Frame-Options"], "DENY");
	assert.match(headers["Content-Security-Policy"] ?? "", /frame-ancestors 'none'/);
	assert.doesNotMatch(headers["Content-Security-Policy"] ?? "", /form-action/);
	// The form posts to the public alias the /api/ext-auth/* rewrites already cover.
	assert.match(CONSENT_POST_PATH, /^\/api\/ext-auth\//);
	assert.match(read("src/site-rules.ts"), /\/\^\\\/api\\\/ext-auth\\\/\(\.\+\)\$\//);

	// The page renders the consent view and posts these fields.
	for (const file of ["src/routes/oauth/highlevel.tsx"]) {
		const src = read(file);
		assert.match(src, /highLevelConsentView\(/, file);
		assert.match(src, /name="request"/, file);
		assert.match(src, /name="ticket"/, file);
		assert.match(src, /value="approve"/, file);
		assert.match(src, /value="deny"/, file);
		assert.match(src, /publicPages\.ghlExtAuthConsent/, file);
	}
});
