/**
 * "Sign out everywhere" (lib/auth/session-revocation.ts): a session cookie signed before its
 * account's `users.sessions_valid_after` is taken off the request in proxy.ts (updateSession),
 * for both builds, so none of the routes that read the cookie directly sees it. One cached
 * read per account per instance per minute; fails open when the database cannot answer,
 * closed on a definite "signed before".
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaColumn, schemaPrivileges } from "./helpers/schema-sql";
import { AppRequest } from "@/src/web/http";

/** A request header proxy.ts asked to be passed on to the route (src/server.ts hands it over), or null. */
const passedOn = (res: Response, name: string): string | null => (res as { requestHeaders?: Headers }).requestHeaders?.get(name) ?? null;


process.env.GHL_SHARED_SECRET ||= "session-revocation-test-secret";
// No Supabase session refresh in updateSession: these tests only look at the cookie.
delete process.env.PUBLIC_SUPABASE_URL;
delete process.env.PUBLIC_SUPABASE_ANON_KEY;

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const DAY = 24 * 60 * 60 * 1000;

const req = (method: string, path: string, cookie?: string, host = "www.actioneditor.com") =>
	new AppRequest(`https://${host}${path}`, {
		method,
		headers: { "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
	});

test("issue time: iat, or exp less 30 days for a cookie from before iat", async () => {
	const { sessionIssuedAt } = await import("../lib/auth/session-revocation");
	const { SESSION_COOKIE_MAX_AGE } = await import("../lib/ghl/sso");
	assert.equal(sessionIssuedAt({ exp: 5_000_000_000_000, iat: 4_000_000_000_000 }), 4_000_000_000_000);
	assert.equal(sessionIssuedAt({ exp: 5_000_000_000_000 }), 5_000_000_000_000 - SESSION_COOKIE_MAX_AGE * 1000);
});

test("revoked only on a definite earlier issue time", async () => {
	const { sessionIsRevoked, parseSessionsValidAfter, isMissingColumnError } = await import("../lib/auth/session-revocation");
	assert.equal(sessionIsRevoked(100, null), false, "never revoked");
	assert.equal(sessionIsRevoked(100, undefined), false, "unknown: fail open");
	assert.equal(sessionIsRevoked(100, Number.NaN), false);
	assert.equal(sessionIsRevoked(99, 100), true);
	assert.equal(sessionIsRevoked(100, 100), false, "the same millisecond: the revoking request's own fresh cookie");
	assert.equal(sessionIsRevoked(101, 100), false);
	assert.equal(parseSessionsValidAfter("2026-12-08T10:00:00.123+00:00"), Date.parse("2026-12-08T10:00:00.123Z"));
	assert.equal(parseSessionsValidAfter(null), null);
	assert.equal(parseSessionsValidAfter("not a date"), null);
	for (const code of ["42703", "PGRST204", "42P01", "PGRST205"]) assert.equal(isMissingColumnError(code), true, code);
	assert.equal(isMissingColumnError("57014"), false);
});

test("the cache: one read per account per minute, misses remembered briefly, in-flight reads shared", async () => {
	const { createSessionsValidAfterCache, SESSIONS_VALID_AFTER_TTL_MS, SESSIONS_VALID_AFTER_ERROR_TTL_MS } = await import(
		"../lib/auth/session-revocation"
	);
	assert.equal(SESSIONS_VALID_AFTER_TTL_MS, 60_000);
	let clock = 1_000;
	let reads = 0;
	let fail = false;
	let release: (() => void) | null = null;
	let hold = false;
	const cache = createSessionsValidAfterCache({
		now: () => clock,
		maxEntries: 3,
		load: async (userId) => {
			reads++;
			if (hold) await new Promise<void>((r) => (release = r));
			if (fail) throw new Error("db down");
			return userId === "revoked" ? 500 : null;
		},
	});
	assert.equal(await cache.get("revoked"), 500);
	assert.equal(await cache.get("revoked"), 500);
	assert.equal(reads, 1, "cached");
	clock += SESSIONS_VALID_AFTER_TTL_MS - 1;
	await cache.get("revoked");
	assert.equal(reads, 1, "still fresh just inside the minute");
	clock += 1;
	await cache.get("revoked");
	assert.equal(reads, 2, "read again after the minute");

	fail = true;
	assert.equal(await cache.get("other"), undefined, "the database did not answer: unknown");
	assert.equal(await cache.get("other"), undefined);
	assert.equal(reads, 3, "the miss is remembered");
	fail = false;
	clock += SESSIONS_VALID_AFTER_ERROR_TTL_MS;
	assert.equal(await cache.get("other"), null);
	assert.equal(reads, 4, "asked again after the short miss window");

	hold = true;
	const a = cache.get("burst");
	const b = cache.get("burst");
	await new Promise((r) => setImmediate(r));
	(release as unknown as () => void)();
	assert.deepEqual(await Promise.all([a, b]), [null, null]);
	assert.equal(reads, 5, "one read for concurrent requests");
	hold = false;

	cache.set("revoked", 900);
	assert.equal(await cache.get("revoked"), 900, "this instance's own write is used at once");
	cache.set("x1", null);
	cache.set("x2", null);
	assert.ok(cache.size() <= 3, "bounded");
});

test("the database read: one PostgREST GET; a missing column reads as never revoked; errors throw", async () => {
	const { loadSessionsValidAfterFromDatabase } = await import("../lib/auth/session-revocation");
	const env = { PUBLIC_SUPABASE_URL: "https://db.example/", SUPABASE_SERVICE_ROLE_KEY: "service-key" };
	const seen: { url: string; headers: Record<string, string> }[] = [];
	const answer = (status: number, body: unknown) =>
		(async (url: string, init: RequestInit) => {
			seen.push({ url, headers: init.headers as Record<string, string> });
			assert.ok(init.signal, "has a deadline");
			return new Response(JSON.stringify(body), { status });
		}) as unknown as typeof fetch;

	assert.equal(
		await loadSessionsValidAfterFromDatabase("u 1", { env, fetchImpl: answer(200, [{ sessions_valid_after: "2026-12-08T00:00:00Z" }]) }),
		Date.parse("2026-12-08T00:00:00Z"),
	);
	assert.equal(seen[0].url, "https://db.example/rest/v1/users?select=sessions_valid_after&id=eq.u%201&limit=1");
	assert.equal(seen[0].headers.apikey, "service-key");
	assert.equal(seen[0].headers.Authorization, "Bearer service-key");
	assert.equal(await loadSessionsValidAfterFromDatabase("u1", { env, fetchImpl: answer(200, [{ sessions_valid_after: null }]) }), null);
	assert.equal(await loadSessionsValidAfterFromDatabase("u1", { env, fetchImpl: answer(200, []) }), null, "no such account");
	assert.equal(
		await loadSessionsValidAfterFromDatabase("u1", { env, fetchImpl: answer(400, { code: "42703", message: "column does not exist" }) }),
		null,
		"migration not applied yet",
	);
	await assert.rejects(loadSessionsValidAfterFromDatabase("u1", { env, fetchImpl: answer(503, { message: "down" }) }));
	await assert.rejects(loadSessionsValidAfterFromDatabase("u1", { env: {}, fetchImpl: answer(200, []) }), /not configured/);
	await assert.rejects(
		loadSessionsValidAfterFromDatabase("u1", {
			env,
			fetchImpl: (async () => {
				throw new Error("timeout");
			}) as unknown as typeof fetch,
		}),
	);
});

test("updateSession takes a revoked cookie off the request and clears it; others go on untouched", async () => {
	const { setSessionsValidAfterLoaderForTests } = await import("../lib/auth/session-revocation");
	const { signSessionCookie, signState, SESSION_COOKIE } = await import("../lib/ghl/sso");
	const { updateSession } = await import("../lib/supabase/middleware");
	const now = Date.now();
	const validAfter: Record<string, number | null> = { revoked: now - 60_000, fine: null };
	let reads = 0;
	const previous = setSessionsValidAfterLoaderForTests(async (userId) => {
		reads++;
		if (userId === "broken") throw new Error("db down");
		return validAfter[userId] ?? null;
	});
	try {
		const old = signSessionCookie("revoked");
		// The account's sessions were ended after this cookie was signed.
		validAfter.revoked = now + 60_000;
		for (const path of ["/api/team/members", "/app/media", "/ext/media/editor/x", "/api/ghl/locations", "/login"]) {
			const request = req("GET", path, `${SESSION_COOKIE}=${old}; other=1`);
			const res = await updateSession(request);
			assert.notEqual(res.status, 403, path);
			assert.equal(request.cookies.get(SESSION_COOKIE), undefined, `${path}: nothing after the proxy sees it`);
			assert.equal(request.cookies.get("other")?.value, "1", `${path}: other cookies stay`);
			const forwarded = passedOn(res, "cookie") ?? "";
			assert.doesNotMatch(forwarded, new RegExp(`${SESSION_COOKIE}=`), `${path}: the route gets the request without it`);
			const cleared = res.headers.getSetCookie().filter((c: string) => c.startsWith(`${SESSION_COOKIE}=`));
			assert.ok(cleared.some((c: string) => /Max-Age=0/i.test(c) && !/Partitioned/i.test(c)), `${path}: first-party copy cleared`);
			assert.ok(cleared.some((c: string) => /Max-Age=0/i.test(c) && /Partitioned/i.test(c)), `${path}: Partitioned copy cleared`);
		}

		// A good cookie: untouched, nothing cleared.
		const good = signSessionCookie("fine");
		const ok = req("POST", "/api/team/members", `${SESSION_COOKIE}=${good}`);
		const okRes = await updateSession(ok);
		assert.equal(okRes.headers.get("x-middleware-next"), "1");
		assert.equal(ok.cookies.get(SESSION_COOKIE)?.value, good);
		assert.match(passedOn(okRes, "cookie") ?? "", new RegExp(`${SESSION_COOKIE}=`), "control: forwarded when good");
		assert.ok(!okRes.headers.getSetCookie().some((c: string) => c.startsWith(`${SESSION_COOKIE}=`)));

		// The database cannot answer: fail open.
		const broken = req("GET", "/api/team/members", `${SESSION_COOKIE}=${signSessionCookie("broken")}`);
		await updateSession(broken);
		assert.ok(broken.cookies.get(SESSION_COOKIE), "a database blip signs nobody out");

		// No cookie, or one that does not verify: no lookup at all.
		const before = reads;
		await updateSession(req("GET", "/api/team/members"));
		await updateSession(req("GET", "/api/team/members", `${SESSION_COOKIE}=forged.value`));
		assert.equal(reads, before, "nothing to look up");

		// A legacy cookie (no iat) counts as signed 30 days before it ends.
		validAfter.legacy = now - DAY;
		const legacyRecent = signState({ userId: "legacy", exp: now + 29.5 * DAY });
		const legacyOld = signState({ userId: "legacy", exp: now + 10 * DAY });
		const l1 = req("GET", "/api/team/members", `${SESSION_COOKIE}=${legacyRecent}`);
		await updateSession(l1);
		assert.ok(l1.cookies.get(SESSION_COOKIE), "signed half a day ago: after the revocation");
		const l2 = req("GET", "/api/team/members", `${SESSION_COOKIE}=${legacyOld}`);
		await updateSession(l2);
		assert.equal(l2.cookies.get(SESSION_COOKIE), undefined, "signed 20 days ago: before it");

		// A cross-site write is still refused first, revoked cookie or not.
		const evil = new AppRequest("https://www.actioneditor.com/api/team/members", {
			method: "POST",
			headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example", cookie: `${SESSION_COOKIE}=${old}` },
		});
		assert.equal((await updateSession(evil)).status, 403);
	} finally {
		setSessionsValidAfterLoaderForTests(previous);
	}
});

test("proxy.ts: an /app page with a revoked cookie renders signed out and the browser drops it", async () => {
	const { setSessionsValidAfterLoaderForTests } = await import("../lib/auth/session-revocation");
	const { signSessionCookie, SESSION_COOKIE } = await import("../lib/ghl/sso");
	const { proxy } = await import("../proxy");
	const previous = setSessionsValidAfterLoaderForTests(async () => Date.now() + 60_000);
	try {
		const res = await proxy(req("GET", "/app/media", `${SESSION_COOKIE}=${signSessionCookie("revoked")}`));
		assert.ok(res.headers.get("x-middleware-rewrite"), "still the app page");
		assert.doesNotMatch(passedOn(res, "cookie") ?? "", new RegExp(`${SESSION_COOKIE}=`));
		assert.ok(res.headers.getSetCookie().some((c: string) => c.startsWith(`${SESSION_COOKIE}=`) && /Max-Age=0/i.test(c)));
		const api = await proxy(req("GET", "/api/team/members", `${SESSION_COOKIE}=${signSessionCookie("revoked")}`));
		assert.doesNotMatch(passedOn(api, "cookie") ?? "", new RegExp(`${SESSION_COOKIE}=`));
	} finally {
		setSessionsValidAfterLoaderForTests(previous);
	}
});

test("the TanStack build's request and response (src/web/http.ts) drop and clear the same way", async () => {
	const compat = await import("../src/web/http");
	const { dropRevokedSessionCookie, clearRevokedSessionCookie, setSessionsValidAfterLoaderForTests } = await import(
		"../lib/auth/session-revocation"
	);
	const { signSessionCookie, SESSION_COOKIE } = await import("../lib/ghl/sso");
	const previous = setSessionsValidAfterLoaderForTests(async () => Date.now() + 60_000);
	try {
		const request = new compat.AppRequest("https://www.actioneditor.com/app/media", {
			headers: { cookie: `${SESSION_COOKIE}=${signSessionCookie("revoked")}; other=1` },
		});
		assert.equal(await dropRevokedSessionCookie(request), true);
		const response = clearRevokedSessionCookie(compat.AppResponse.next({ request }));
		assert.doesNotMatch(response.requestHeaders?.get("cookie") ?? "", new RegExp(`${SESSION_COOKIE}=`), "src/server.ts forwards these");
		assert.match(response.requestHeaders?.get("cookie") ?? "", /other=1/);
		const setCookies = response.headers.getSetCookie();
		assert.equal(setCookies.filter((c: string) => c.startsWith(`${SESSION_COOKIE}=`) && /Max-Age=0/.test(c)).length, 2);
		assert.equal(response.cookies.getAll().length, 1, "the first-party clear is in the list proxy.ts carries onto rewrites");
	} finally {
		setSessionsValidAfterLoaderForTests(previous);
	}
});

test("revoking: the time is written, this instance knows at once, and the fresh cookie is good", async () => {
	const { revokeSessions, sessionCookieIsRevoked, freshSessionCookieValue, setSessionsValidAfterLoaderForTests } = await import(
		"../lib/auth/session-revocation"
	);
	const { readSessionCookiePayload, signSessionCookie, sessionCookieIsShortLived } = await import("../lib/ghl/sso");
	// The database would still say "never": only the local note can make the old cookie revoked.
	const previous = setSessionsValidAfterLoaderForTests(async () => null);
	try {
		const old = signSessionCookie("acct");
		await new Promise((r) => setTimeout(r, 5));
		const writes: { values: Record<string, unknown>; col: string; v: string }[] = [];
		const service = {
			from: () => ({
				update: (values: Record<string, unknown>) => ({
					eq: async (col: string, v: string) => {
						writes.push({ values, col, v });
						return { error: null };
					},
				}),
			}),
		};
		const result = await revokeSessions(service, { column: "id", value: "acct" });
		assert.equal(result.ok, true);
		assert.equal(writes.length, 1);
		assert.equal(writes[0].col, "id");
		assert.equal(writes[0].v, "acct");
		assert.equal(typeof writes[0].values.sessions_valid_after, "string");
		assert.equal(await sessionCookieIsRevoked(old), true, "the cookie from before is refused on this instance at once");

		const payload = readSessionCookiePayload(old);
		assert.ok(payload);
		const fresh = freshSessionCookieValue(payload);
		assert.equal(await sessionCookieIsRevoked(fresh), false, "this device stays signed in");
		assert.equal(sessionCookieIsShortLived(readSessionCookiePayload(fresh) as never), false, "a full cookie stays full");

		// A box's cookie stays a box's; a link's short cookie keeps its end (never a 30-day sign-in).
		const box = readSessionCookiePayload(signSessionCookie("acct", { fromBox: true }));
		assert.equal(readSessionCookiePayload(freshSessionCookieValue(box as never))?.from, "box");
		const short = readSessionCookiePayload(signSessionCookie("acct", { lifetimeSeconds: 7200 }));
		const shortFresh = readSessionCookiePayload(freshSessionCookieValue(short as never));
		assert.ok(shortFresh && short);
		assert.ok(Math.abs(shortFresh.exp - short.exp) < 2000, "same end");

		// Migration not applied: reported, not thrown.
		const missing = await revokeSessions(
			{ from: () => ({ update: () => ({ eq: async () => ({ error: { code: "42703", message: "no column" } }) }) }) },
			{ column: "id", value: "acct" },
		);
		assert.deepEqual(missing, { ok: false, reason: "unavailable" });
		const failed = await revokeSessions(
			{ from: () => ({ update: () => ({ eq: async () => ({ error: { code: "57014", message: "timeout" } }) }) }) },
			{ column: "id", value: "acct" },
		);
		assert.equal(failed.ok, false);
	} finally {
		setSessionsValidAfterLoaderForTests(previous);
	}
});

test("a cookie grant cannot outlive a revocation: the action asks afresh, as if the grant were older", async () => {
	const { sessionCookieGrantIssuedAt, signSessionCookieGrant, SESSION_COOKIE_GRANT_TTL_MS } = await import(
		"../lib/auth/first-party-session"
	);
	const { sessionIssuedAtIsRevoked, setSessionsValidAfterLoaderForTests, SESSION_REVOCATION_MAX_DELAY_MS } = await import(
		"../lib/auth/session-revocation"
	);
	const now = Date.now();
	const grant = signSessionCookieGrant("acct", now);
	assert.equal(sessionCookieGrantIssuedAt(grant), now);
	assert.equal(sessionCookieGrantIssuedAt("forged"), 0);
	assert.equal(SESSION_COOKIE_GRANT_TTL_MS, 15 * 60 * 1000);

	// Revoked 30 s after the grant was signed: a lagging instance could have signed it.
	let validAfter: number | null = now + 30_000;
	let fail = false;
	const previous = setSessionsValidAfterLoaderForTests(async () => {
		if (fail) throw new Error("down");
		return validAfter;
	});
	try {
		assert.equal(await sessionIssuedAtIsRevoked("acct", now - SESSION_REVOCATION_MAX_DELAY_MS), true);
		validAfter = now - 1;
		assert.equal(await sessionIssuedAtIsRevoked("acct", now), false);
		fail = true;
		assert.equal(await sessionIssuedAtIsRevoked("acct", 0), false, "fails open");
	} finally {
		setSessionsValidAfterLoaderForTests(previous);
	}

	const action = read("app/(workspace)/workspace/set-cookie-action.ts");
	assert.match(
		action,
		/if \(!internalUserId\) return;\n[\s\S]*?if \(await sessionIssuedAtIsRevoked\(internalUserId, sessionCookieGrantIssuedAt\(grant\) - SESSION_REVOCATION_MAX_DELAY_MS\)\) \{\n\t\treturn;\n\t\}\n\tconst jar = await cookies\(\);/,
	);
});

test("wiring: the proxy check sits after the cross-site guard and before every early return", () => {
	const mw = read("lib/supabase/middleware.ts");
	const guard = mw.indexOf("crossSiteVerdict(request).refuse");
	const drop = mw.indexOf("await dropRevokedSessionCookie(request)");
	const firstEarly = mw.indexOf('"/api/paypal/webhook"');
	assert.ok(guard > 0 && drop > guard && firstEarly > drop);
	assert.match(mw, /if \(await dropRevokedSessionCookie\(request\)\) \{\n\t\treturn clearRevokedSessionCookie\(await updateSession\(request\)\);\n\t\}/);
	assert.match(mw, /applySecurityHeaders\(response\.headers, path\);/, "page headers untouched");

	const revoke = read("app/api/auth/sessions/revoke/route.ts");
	assert.match(revoke, /export async function POST\(/);
	assert.doesNotMatch(revoke, /export async function GET\(/, "a write, never a link");
	assert.match(revoke, /payload\.from === "box" \|\| sessionCookieIsShortLived\(payload\)/);
	assert.match(revoke, /revokeSessions\(service, \{ column: "id", value: payload\.userId \}\)/);
	assert.match(revoke, /serializeSessionCookie\(fresh\)\);\n\theaders\.append\("Set-Cookie", serializeSessionCookie\(fresh, \{ partitioned: true \}\)\)/);

	const setPassword = read("app/api/auth/password/set/route.ts");
	assert.match(setPassword, /revokeSessions\(service, \{ column: "id", value: userId \}\)/);
	assert.ok(setPassword.indexOf("updateUserById") < setPassword.indexOf("revokeSessions(service"), "after the password is set");
	const app = read("lib/auth/app.ts");
	assert.match(app, /revokeSessions\(service, \{ column: "auth_user_id", value: opts\.err\.authUserId \}\)/);

	// Normal sign-out still ends only this device's session.
	assert.doesNotMatch(read("app/api/auth/logout/route.ts"), /revokeSessions|sessions_valid_after/);

	assert.equal(schemaColumn("users", "sessions_valid_after"), '"sessions_valid_after" timestamp with time zone');
	assert.doesNotMatch(schemaPrivileges("users"), /TO "(anon|authenticated)"/, "no client reads or writes the column");
});
