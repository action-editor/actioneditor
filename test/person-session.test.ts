/**
 * A worker box holds its user's session for an hour, not 30 days; only its own live page
 * keeps it; and nothing turns it into a longer or wider credential.
 *
 *   - lib/auth/box-session.ts: the lifetime, the note `/worker/authorize` sets, the renewal.
 *   - lib/auth/person-session.ts: what a box's session may not ask for.
 *   - lib/fleet/worker-auth.ts: the shared Salad token acts only as a machine with no token
 *     of its own.
 *
 *   pnpm exec tsx --test test/person-session.test.ts
 *
 * Supabase is a fetch stub answering PostgREST by table.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";

process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.SALAD_CONTROL_TOKEN = "shared-operator-token";
process.env.WORKER_TOKEN_SECRET = "person-session-worker-secret";
process.env.GHL_SHARED_SECRET = "person-session-test-secret";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// ─── PostgREST stub ──────────────────────────────────────────────────────────

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
let failReads = false;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
	if (url.host !== "sb.test") throw new Error(`unexpected request to ${url.host}`);
	const method = (init?.method ?? "GET").toUpperCase();
	const json = { "content-type": "application/json" };
	if (method !== "GET" && method !== "HEAD") return new Response("[]", { status: 200, headers: json });
	if (failReads) return new Response(JSON.stringify({ message: "down" }), { status: 500, headers: json });
	const table = url.pathname.replace("/rest/v1/", "");
	const rows = (tables[table] ?? []).filter((row) => {
		for (const [key, raw] of url.searchParams) {
			if (raw.startsWith("eq.") && String(row[key]) !== raw.slice(3)) return false;
		}
		return true;
	});
	return new Response(JSON.stringify(rows), { status: 200, headers: json });
}) as typeof fetch;

const ALICE = "user-alice";
const BOB = "user-bob";

function seed() {
	failReads = false;
	tables.worker_instances = [
		{ instance_id: "gpu-aws-bob", provider: "own_gpu", dedicated_user_id: BOB, control_token: "bob-token", status: "ready" },
		{ instance_id: "clore-1", provider: "clore", dedicated_user_id: null, control_token: "clore-token", status: "ready" },
		{ instance_id: "clore-gone", provider: "clore", dedicated_user_id: null, control_token: "gone-token", status: "terminated" },
		{ instance_id: "clore-alice", provider: "clore", dedicated_user_id: ALICE, control_token: "clore-alice-token", status: "ready" },
		// A Salad replica: made by its first heartbeat, no token of its own.
		{ instance_id: "salad-1", provider: "salad", dedicated_user_id: null, control_token: null, status: "ready" },
		// A box the operator registered by hand with the shared token as its own.
		{ instance_id: "manual-1", provider: "manual", dedicated_user_id: null, control_token: "shared-operator-token", status: "ready" },
		// A HighLevel workflow pool machine on someone's own SaladCloud account.
		{ instance_id: "wf-pool-1", provider: "salad", dedicated_user_id: null, control_token: "wf-token", status: "ready" },
	];
}

function req(url: string, init: { method?: string; cookies?: Record<string, string>; token?: string; body?: unknown } = {}): AppRequest {
	const cookie = Object.entries(init.cookies ?? {})
		.map(([k, v]) => `${k}=${v}`)
		.join("; ");
	return new AppRequest(url, {
		method: init.method ?? "GET",
		headers: {
			...(cookie ? { cookie } : {}),
			...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
			"content-type": "application/json",
		},
		...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
	});
}

/** `name=value` of one Set-Cookie header among a response's. */
function setCookie(response: Response, name: string): { value: string; maxAge: number } | null {
	for (const header of response.headers.getSetCookie()) {
		if (!header.startsWith(`${name}=`)) continue;
		const value = header.slice(name.length + 1).split(";")[0];
		const maxAge = Number(/Max-Age=(\d+)/.exec(header)?.[1] ?? Number.NaN);
		return { value, maxAge };
	}
	return null;
}

// ─── the box's session lasts an hour ─────────────────────────────────────────

test("/worker/authorize signs a one-hour box session and a note of the machine, never 30 days", async () => {
	seed();
	const { mintWorkerToken } = await import("../lib/mcp/worker-auth");
	const { GET } = await import("../app/(embeds)/worker/authorize/route");
	const { readSessionCookiePayload, sessionCookieIsShortLived, SESSION_COOKIE, SESSION_COOKIE_MAX_AGE } = await import("../lib/ghl/sso");
	const { BOX_PAGE_COOKIE, BOX_PAGE_MAX_AGE_MS, BOX_SESSION_LIFETIME_SECONDS, readBoxPageNote } = await import("../lib/auth/box-session");

	assert.equal(BOX_SESSION_LIFETIME_SECONDS, 60 * 60);
	assert.ok(BOX_SESSION_LIFETIME_SECONDS * 24 * 30 === SESSION_COOKIE_MAX_AGE, "an hour, where a sign-in gets 30 days");

	const before = Date.now();
	const res = await GET(req(`https://app.test/worker/authorize?token=${encodeURIComponent(mintWorkerToken({ userId: ALICE, instanceId: "clore-1" }))}`));
	assert.equal(res.status, 302);
	const session = setCookie(res, SESSION_COOKIE);
	assert.ok(session);
	assert.equal(session.maxAge, BOX_SESSION_LIFETIME_SECONDS);
	const payload = readSessionCookiePayload(session.value);
	assert.ok(payload);
	assert.equal(payload.userId, ALICE);
	assert.equal(payload.from, "box");
	assert.ok(sessionCookieIsShortLived(payload));
	assert.ok(payload.exp <= Date.now() + BOX_SESSION_LIFETIME_SECONDS * 1000);
	assert.ok(payload.exp >= before + BOX_SESSION_LIFETIME_SECONDS * 1000);
	// An hour later it is no session at all.
	assert.equal(readSessionCookiePayload(session.value, Date.now() + BOX_SESSION_LIFETIME_SECONDS * 1000 + 1), null);

	const note = setCookie(res, BOX_PAGE_COOKIE);
	assert.ok(note);
	assert.equal(note.maxAge, BOX_PAGE_MAX_AGE_MS / 1000);
	const page = readBoxPageNote(note.value);
	assert.deepEqual({ userId: page?.userId, instanceId: page?.instanceId }, { userId: ALICE, instanceId: "clore-1" });
	assert.equal(readBoxPageNote(note.value, Date.now() + BOX_PAGE_MAX_AGE_MS + 1), null, "the note ends 24 hours after the token was checked");
	// The note is not a session, and a session is not a note.
	assert.equal(readSessionCookiePayload(note.value), null);
	assert.equal(readBoxPageNote(session.value), null);

	// A machine that may not serve the user still gets nothing.
	const refused = await GET(req(`https://app.test/worker/authorize?token=${encodeURIComponent(mintWorkerToken({ userId: ALICE, instanceId: "gpu-aws-bob" }))}`));
	assert.equal(refused.status, 401);
	assert.deepEqual(refused.headers.getSetCookie(), []);
});

test("a box session is written again only for a live page with its note, and never past the note", async () => {
	const { signSessionCookie, readSessionCookiePayload } = await import("../lib/ghl/sso");
	const {
		BOX_PAGE_MAX_AGE_MS,
		BOX_SESSION_LIFETIME_SECONDS,
		BOX_SESSION_RENEW_AFTER_MS,
		boxSessionRenewalDue,
		renewedBoxSessionCookie,
		signBoxPageNote,
	} = await import("../lib/auth/box-session");
	const t0 = Date.now();
	const box = signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });
	const note = signBoxPageNote({ userId: ALICE, instanceId: "clore-1", now: t0 });
	const due = (over: Partial<Parameters<typeof boxSessionRenewalDue>[0]> = {}) =>
		boxSessionRenewalDue({ sessionCookie: box, boxPageCookie: note, now: t0 + BOX_SESSION_RENEW_AFTER_MS + 1000, ...over });

	// Fresh: nothing to write. Ten minutes old: another hour, for the same machine.
	assert.equal(due({ now: t0 + 60_000 }), null);
	assert.deepEqual(due(), { userId: ALICE, instanceId: "clore-1", lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });

	// Without the note, or with another account's: never.
	assert.equal(due({ boxPageCookie: undefined }), null);
	assert.equal(due({ boxPageCookie: signBoxPageNote({ userId: BOB, instanceId: "clore-1", now: t0 }) }), null);
	assert.equal(due({ boxPageCookie: box }), null, "a session cookie is not a note");
	// A person's sign-in is not renewed here, with or without a note.
	assert.equal(due({ sessionCookie: signSessionCookie(ALICE) }), null);
	// A 30-day box cookie from before the rule is left to run out.
	assert.equal(due({ sessionCookie: signSessionCookie(ALICE, { fromBox: true }) }), null);
	// An expired session is no session: the box needs a fresh worker token.
	assert.equal(due({ now: t0 + BOX_SESSION_LIFETIME_SECONDS * 1000 + 1 }), null);

	// The renewed cookie is still a box's, and an hour long.
	const renewal = due();
	assert.ok(renewal);
	const renewed = renewedBoxSessionCookie(renewal);
	assert.match(renewed, /Max-Age=3600/);
	const payload = readSessionCookiePayload(renewed.split(";")[0].split("=").slice(1).join("="));
	assert.equal(payload?.from, "box");
	assert.equal(payload?.userId, ALICE);

	// Kept alive every ten minutes, the chain still ends with the note: the last cookie
	// lasts only as long as the note has left, and after that nothing is written.
	const late = t0 + BOX_PAGE_MAX_AGE_MS - 20 * 60 * 1000;
	const realNow = Date.now;
	try {
		// Written 50 minutes before, for an hour: 10 minutes left, the note has 20.
		Date.now = () => late - 50 * 60 * 1000;
		const kept = signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });
		const last = boxSessionRenewalDue({ sessionCookie: kept, boxPageCookie: note, now: late });
		assert.deepEqual(last, { userId: ALICE, instanceId: "clore-1", lifetimeSeconds: 20 * 60 });
		Date.now = () => t0 + BOX_PAGE_MAX_AGE_MS - 5 * 60 * 1000;
		const final = signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: 5 * 60 });
		assert.equal(
			boxSessionRenewalDue({ sessionCookie: final, boxPageCookie: note, now: t0 + BOX_PAGE_MAX_AGE_MS + 1 }),
			null,
			"24 hours after the worker token, the page needs a new one",
		);
	} finally {
		Date.now = realNow;
	}
});

test("the box page's heartbeat renews its session while its machine may still serve the user", async () => {
	seed();
	const { POST } = await import("../app/api/presence/route");
	const { signSessionCookie, readSessionCookiePayload, SESSION_COOKIE } = await import("../lib/ghl/sso");
	const { BOX_PAGE_COOKIE, BOX_SESSION_LIFETIME_SECONDS, BOX_SESSION_RENEW_AFTER_MS, signBoxPageNote } = await import("../lib/auth/box-session");

	// A box cookie signed 11 minutes ago, and its note.
	const realNow = Date.now;
	const signedAt = realNow() - BOX_SESSION_RENEW_AFTER_MS - 60_000;
	Date.now = () => signedAt;
	const old = signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });
	const fresh = (() => {
		Date.now = realNow;
		return signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });
	})();
	const note = (instanceId: string | null, userId = ALICE) => signBoxPageNote({ userId, instanceId, now: signedAt });
	const beat = (cookies: Record<string, string>, action = "heartbeat") =>
		POST(req("https://app.test/api/presence", { method: "POST", cookies, body: { action, deviceId: "dev_box" } }));

	// Due, machine in the fleet: written again, for an hour, still a box's.
	const renewed = await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note("clore-1") });
	assert.equal(renewed.status, 200);
	const cookie = setCookie(renewed, SESSION_COOKIE);
	assert.ok(cookie);
	assert.equal(cookie.maxAge, BOX_SESSION_LIFETIME_SECONDS);
	const payload = readSessionCookiePayload(cookie.value);
	assert.equal(payload?.from, "box");
	assert.ok((payload?.exp ?? 0) > (readSessionCookiePayload(old)?.exp ?? 0));
	// The first call of a page (connect) counts too.
	assert.ok(setCookie(await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note("clore-1") }, "connect"), SESSION_COOKIE));

	// Not due yet: nothing.
	assert.equal(setCookie(await beat({ [SESSION_COOKIE]: fresh, [BOX_PAGE_COOKIE]: note("clore-1") }), SESSION_COOKIE), null);
	// No note: nothing (a copied session without its note).
	assert.equal(setCookie(await beat({ [SESSION_COOKIE]: old }), SESSION_COOKIE), null);
	// A page saying goodbye is not kept.
	assert.equal(setCookie(await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note("clore-1") }, "disconnect"), SESSION_COOKIE), null);
	// The machine was given back, or is someone else's own: nothing.
	assert.equal(setCookie(await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note("clore-gone") }), SESSION_COOKIE), null);
	assert.equal(setCookie(await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note("gpu-aws-bob") }), SESSION_COOKIE), null);
	// A machine dedicated to this very user, and a token that named no machine: renewed.
	assert.ok(setCookie(await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note("clore-alice") }), SESSION_COOKIE));
	assert.ok(setCookie(await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note(null) }), SESSION_COOKIE));
	// A person's own sign-in is never touched by this route.
	assert.equal(setCookie(await beat({ [SESSION_COOKIE]: signSessionCookie(ALICE), [BOX_PAGE_COOKIE]: note("clore-1") }), SESSION_COOKIE), null);
	// The fleet table cannot be read: the presence write fails too, and nothing is written
	// (the page asks again in a minute, with most of its hour left).
	failReads = true;
	const down = await beat({ [SESSION_COOKIE]: old, [BOX_PAGE_COOKIE]: note("clore-1") });
	assert.equal(setCookie(down, SESSION_COOKIE), null);
	failReads = false;
});

test("the signed-in app never writes a box's cookie again", async () => {
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const { sessionCookieNeedsWrite, SESSION_COOKIE_RENEW_WITHIN_MS } = await import("../lib/auth/first-party-session");
	const { BOX_SESSION_LIFETIME_SECONDS } = await import("../lib/auth/box-session");
	assert.equal(sessionCookieNeedsWrite(signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS }), ALICE), false);
	// A 30-day box cookie from before the rule, in its last week: it was renewed for 30 more days.
	const old = signSessionCookie(ALICE, { fromBox: true });
	assert.equal(sessionCookieNeedsWrite(old, ALICE, Date.now() + 30 * 86_400_000 - SESSION_COOKIE_RENEW_WITHIN_MS + 60_000), false);
	// A person's sign-in in its last week is still renewed.
	assert.equal(
		sessionCookieNeedsWrite(signSessionCookie(ALICE), ALICE, Date.now() + 30 * 86_400_000 - SESSION_COOKIE_RENEW_WITHIN_MS + 60_000),
		true,
	);
	const action = read("app/(workspace)/workspace/set-cookie-action.ts");
	assert.match(action, /if \(sessionCookieGrantIsFromBox\(grant\)\) return;/);
	assert.match(action, /signSessionCookie\(internalUserId\)/);
	assert.doesNotMatch(action, /fromBox:/, "the action signs no box cookie at all");
});

// ─── what a box's session may not ask for ────────────────────────────────────

test("a box's session is refused on every route that makes a credential or changes the account", async () => {
	const { signSessionCookie, SESSION_COOKIE } = await import("../lib/ghl/sso");
	const { boxSessionVerdict, isPersonOnlyRoute } = await import("../lib/auth/person-session");
	const { BOX_SESSION_LIFETIME_SECONDS } = await import("../lib/auth/box-session");
	const box = signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });
	const oldBox = signSessionCookie(ALICE, { fromBox: true });
	// A recorder or OBS link used to open one of these: refused until the last of them runs out.
	const link = signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: 7200 });
	const person = signSessionCookie(ALICE);
	const refuse = (cookie: string | null, method: string, path: string) =>
		boxSessionVerdict(req(`https://app.test${path}`, { method, cookies: cookie ? { [SESSION_COOKIE]: cookie } : {} })).refuse;

	const closed: Array<[string, string]> = [
		["POST", "/api/api-keys"],
		["GET", "/api/api-keys"],
		["DELETE", "/api/api-keys?id=1"],
		["GET", "/api/auth/desktop/handoff?challenge=abc"],
		["POST", "/api/auth/password/set"],
		["POST", "/api/auth/sessions/revoke"],
		["GET", "/api/account/export"],
		["POST", "/api/oauth/authorize"],
		["GET", "/api/ext-auth/authorize"],
		["POST", "/api/ghl/external-auth/consent"],
		["POST", "/api/recorder/token"],
		["GET", "/api/user/gpu-machine"],
		["PUT", "/api/user/gpu-machine"],
		["GET", "/api/user/ai-keys"],
		["POST", "/api/llm/own-key/complete"],
		["PUT", "/api/user/provider-credentials"],
		["PUT", "/api/user/compute-connections"],
		["DELETE", "/api/user/compute-connections?provider=huggingface"],
		["PUT", "/api/user/own-cloud"],
		["POST", "/api/user/tool-servers"],
		["GET", "/api/user/tool-servers/oauth/callback"],
		["POST", "/api/keys"],
		["POST", "/api/storage/connections"],
		["PUT", "/api/storage/output-destination"],
		["GET", "/api/dropbox/auth/start"],
		["GET", "/api/google-drive/callback"],
		["POST", "/api/social-connections"],
		["DELETE", "/api/social-connections/shares"],
		["GET", "/api/social-connections/oauth-proxy/tiktok"],
		["POST", "/api/posting/connections"],
		["GET", "/api/fredirect/connect"],
		["GET", "/api/ae/link/start"],
		["DELETE", "/api/ae/link"],
		["DELETE", "/api/hosts/link"],
		["POST", "/api/hosts/link/confirm"],
		["GET", "/api/ghl/auth/start"],
		["GET", "/api/ext-connect/start"],
		["DELETE", "/api/ghl/me"],
		["POST", "/api/ghl/disconnect-user"],
		["GET", "/api/payments/billing"],
		["POST", "/api/payments/billing/cancel"],
		["POST", "/api/paypal/orders/create"],
		["POST", "/api/paypal/subscriptions/create"],
		["POST", "/api/stripe/checkout/create"],
		["POST", "/api/highlevel-payments/checkout/create"],
		["POST", "/api/access/claim"],
		["PATCH", "/api/affiliates"],
		["POST", "/api/team/invites"],
		["DELETE", "/api/team/members/u2"],
		["POST", "/api/objects/shares"],
		["GET", "/admin"],
		["POST", "/api/admin/session"],
		["GET", "/api/setup/keys"],
		["PUT", "/api/site/settings"],
		["POST", "/api/site/dev-key"],
		["POST", "/api/access/admin"],
		["PUT", "/api/highlevel-workflows/paid-admin"],
	];
	for (const [method, path] of closed) {
		assert.equal(refuse(box, method, path), true, `box ${method} ${path}`);
		assert.equal(refuse(oldBox, method, path), true, `a 30-day box cookie from before: ${method} ${path}`);
		assert.equal(refuse(link, method, path), true, `a link's cookie from before: ${method} ${path}`);
		assert.equal(refuse(person, method, path), false, `the person ${method} ${path}`);
		assert.equal(refuse(null, method, path), false, `no cookie is the route's own 401: ${method} ${path}`);
	}

	// What a box does for its user stays open.
	const open: Array<[string, string]> = [
		["POST", "/api/presence"],
		["GET", "/api/mcp/jobs"],
		["PATCH", "/api/mcp/jobs"],
		["POST", "/api/mcp/invoke"],
		// A queued job's pass is the credential here, not the cookie: a box page must reach it.
		["POST", "/api/llm/own-key/job-complete"],
		["PATCH", "/api/editor/shotstack-templates/t1"],
		["POST", "/api/editor/shotstack-templates/upload-video"],
		["POST", "/api/storage/included/upload-target"],
		["POST", "/api/compute/huggingface/studio"],
		["GET", "/api/ghl/me"],
		["GET", "/api/social-connections"],
		["GET", "/api/storage/connections"],
		["GET", "/api/user/compute-connections"],
		["GET", "/api/user/provider-credentials"],
		["GET", "/api/user/tool-servers"],
		["GET", "/api/team"],
		["GET", "/api/account/theme"],
		["POST", "/api/hosts/launch"],
		["POST", "/api/hosts/link/start"],
		["GET", "/worker"],
		["GET", "/worker/authorize"],
		// Signing in replaces a box's cookie: never closed.
		["POST", "/api/auth/otp/verify"],
		["POST", "/api/auth/password"],
		["GET", "/api/auth/google"],
		["GET", "/api/auth/callback"],
		["GET", "/api/auth/logout"],
		["POST", "/api/auth/desktop/exchange"],
	];
	for (const [method, path] of open) assert.equal(refuse(box, method, path), false, `open to a box: ${method} ${path}`);

	// An address written another way is the same address.
	for (const path of ["/API/Api-Keys", "/api/api-keys/", "//api//api-keys", "/api/api%2Dkeys", "/api/api-keys/anything"]) {
		assert.equal(refuse(box, "POST", path), true, path);
	}
	assert.equal(isPersonOnlyRoute("/api/api-keys-other", "POST"), false, "a rule is a whole path segment");
	assert.equal(isPersonOnlyRoute("/api/hosts/links", "DELETE"), false);
	assert.equal(refuse(box, "OPTIONS", "/api/api-keys"), false);
});

test("every person-only rule names a route that exists", async () => {
	const { PERSON_ONLY_ROUTES } = await import("../lib/auth/person-session");
	// Public addresses src/site-rules.ts sends to another route.
	const alias: Record<string, string> = { "/api/ext-auth/": "/api/ghl/external-auth/", "/api/ext-connect/": "/api/ghl/auth/" };
	for (const rule of PERSON_ONLY_ROUTES) {
		let path = rule.path;
		for (const [from, to] of Object.entries(alias)) if (path.startsWith(from)) path = to + path.slice(from.length);
		const found =
			existsSync(new URL(`../app${path}`, import.meta.url)) ||
			existsSync(new URL(`../src/routes${path}`, import.meta.url)) ||
			existsSync(new URL(`../src/routes${path}.ts`, import.meta.url)) ||
			existsSync(new URL(`../src/routes${path}.tsx`, import.meta.url));
		assert.ok(found, `${rule.path}: no such route (renamed? update PERSON_ONLY_ROUTES)`);
	}
});

test("the guard runs before any route, and the routes worth checking twice check", async () => {
	seed();
	const { updateSession } = await import("../lib/supabase/middleware");
	const { signSessionCookie, SESSION_COOKIE } = await import("../lib/ghl/sso");
	const { readPersonSession, isBoxSession, personSessionRefusal, PERSON_ONLY_TOOLS } = await import("../lib/auth/person-session");
	const { BOX_SESSION_LIFETIME_SECONDS } = await import("../lib/auth/box-session");
	const box = signSessionCookie(ALICE, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });
	const person = signSessionCookie(ALICE);

	const refused = await updateSession(req("https://app.test/api/api-keys", { method: "POST", cookies: { [SESSION_COOKIE]: box } }));
	assert.equal(refused.status, 403);
	assert.deepEqual(await refused.json(), { error: "box_session" });

	assert.equal(readPersonSession(person), ALICE);
	assert.equal(readPersonSession(box), null);
	assert.equal(readPersonSession(undefined), null);
	assert.equal(isBoxSession(box), true);
	assert.equal(isBoxSession(person), false);
	assert.equal(isBoxSession("garbage"), false);
	assert.equal(personSessionRefusal(person), null);
	assert.equal(personSessionRefusal(undefined), null);
	assert.equal(personSessionRefusal(box)?.status, 403);

	// The desktop hand-off answers a box 403 before it makes a code.
	const { GET: handoff } = await import("../app/api/auth/desktop/handoff/route");
	const challenge = "A".repeat(43);
	const { isSignInChallenge } = await import("../lib/desktop/sign-in-link");
	assert.ok(isSignInChallenge(challenge));
	const asBox = await handoff(req(`https://app.test/api/auth/desktop/handoff?challenge=${challenge}`, { cookies: { [SESSION_COOKIE]: box } }));
	assert.equal(asBox.status, 403);
	assert.deepEqual(await asBox.json(), { error: "box_session" });

	// In the routes themselves, whatever the proxy did.
	const keys = read("app/api/api-keys/route.ts");
	assert.equal(keys.match(/const refused = await boxRefusal\(\);\n\tif \(refused\) return refused;/g)?.length, 3, "GET, POST and DELETE");
	assert.match(read("app/api/user/gpu-machine/route.ts"), /return readPersonSession\(cookieStore\.get\(SESSION_COOKIE\)\?\.value\);/);
	assert.match(read("app/api/oauth/authorize/route.ts"), /const userId = readPersonSession\(request\.cookies\.get\(SESSION_COOKIE\)\?\.value\);/);
	assert.match(read("lib/auth/session.ts"), /getSessionOwner[\s\S]{0,120}readPersonSession\(/);
	assert.match(read("lib/admin/session.ts"), /readPersonSession\(cookieValue\(request\.headers\.get\("cookie"\), SESSION_COOKIE\)\)/);
	assert.doesNotMatch(read("src/routes/admin.tsx"), /readSessionCookie\(/);
	assert.doesNotMatch(read("src/routes/api/admin/session.ts"), /readSessionCookie\(/);

	// Tools that hand back a link which works without a sign-in.
	assert.deepEqual([...PERSON_ONLY_TOOLS].sort(), ["account_record_link", "livestream_obs_link"]);
	const { getTool } = await import("../lib/mcp/registry");
	for (const name of PERSON_ONLY_TOOLS) assert.ok(getTool(name), `${name} is a tool`);
	assert.match(read("app/api/mcp/invoke/route.ts"), /PERSON_ONLY_TOOLS\.has\(body\.tool\) && isBoxSession\(raw\)/);
});

// ─── the shared Salad token ──────────────────────────────────────────────────

test("the shared Salad token acts only as a machine with no token of its own", async () => {
	seed();
	const { authenticateWorker, authorizedWorkerRequest, sharedTokenMayActAs } = await import("../lib/fleet/worker-auth");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const sb = getServiceSupabase();
	const shared = "shared-operator-token";
	const as = (instanceId: string | null, token = shared) =>
		authenticateWorker(req(`https://app.test/api/worker/pending${instanceId ? `?instanceId=${instanceId}` : ""}`, { token }), sb);

	// A Salad replica, a box registered by hand, a new replica with no row yet: as before.
	assert.deepEqual(await as("salad-1"), { instanceId: "salad-1", shared: true, machine: { instanceId: "salad-1", provider: "salad", dedicatedUserId: null } });
	assert.equal((await as("manual-1"))?.shared, true);
	assert.equal((await as("salad-new-replica"))?.shared, true);
	assert.equal((await as(null))?.shared, true);

	// A rented box, a dedicated one, a person's own machine, a workflow machine: refused.
	for (const id of ["clore-1", "clore-alice", "gpu-aws-bob", "wf-pool-1"]) assert.equal(await as(id), null, id);
	// A person's own machine or a workflow machine that has no row at all.
	for (const id of ["gpu-aws-ghost", "gpu-desktop-ghost", "wf-ghost"]) assert.equal(await as(id), null, id);
	// Their own tokens still work, each for its own machine only.
	assert.equal((await as("clore-1", "clore-token"))?.shared, false);
	assert.equal((await as("gpu-aws-bob", "bob-token"))?.shared, false);
	assert.equal(await as("salad-1", "clore-token"), null);

	// The body's instance counts like the query's.
	const body = (instanceId: string) =>
		authenticateWorker(req("https://app.test/api/worker/jobs", { method: "PATCH", token: shared, body: {} }), sb, { bodyInstanceId: instanceId });
	assert.equal(await body("clore-1"), null);
	assert.equal((await body("salad-1"))?.instanceId, "salad-1");

	// The yes/no check the pending, claim, heartbeat, runtime and probe routes use is the same rule.
	const yes = (instanceId: string, token: string) => authorizedWorkerRequest(req(`https://app.test/x?instanceId=${instanceId}`, { token }), sb);
	assert.equal(await yes("salad-1", shared), true);
	assert.equal(await yes("clore-1", shared), false);
	assert.equal(await yes("clore-1", "clore-token"), true);
	assert.equal(await yes("clore-1", "clore-tokeN"), false);
	assert.equal(await yes("clore-1", ""), false);
	assert.equal(await authorizedWorkerRequest(req("https://app.test/x", { token: shared }), sb, { bodyInstanceId: "gpu-aws-bob" }), false);

	assert.equal(sharedTokenMayActAs("salad-1", { provider: "salad", control_token: null }, shared), true);
	assert.equal(sharedTokenMayActAs("x", { provider: "hf_space", control_token: null }, shared), false, "an own-cloud machine, token or not");
	assert.equal(sharedTokenMayActAs("x", { provider: "clore", control_token: "" }, shared), true, "a box run by hand with no token");

	// No worker route compares a token with === any more.
	const auth = read("lib/fleet/worker-auth.ts");
	assert.doesNotMatch(auth, /presented === |=== presented/);
	for (const path of ["app/api/worker/runtime/route.ts", "app/api/fleet/probe/route.ts"]) {
		const src = read(path);
		assert.match(src, /authorizedWorkerRequest\(req, getServiceSupabase\(\)/, path);
		assert.doesNotMatch(src, /SALAD_CONTROL_TOKEN/, path);
	}
});

test("the probe and runtime routes refuse the shared token for another provider's machine", async () => {
	seed();
	const { POST: probe } = await import("../app/api/fleet/probe/route");
	const post = (instanceId: string, token: string) =>
		probe(req("https://app.test/api/fleet/probe", { method: "POST", token, body: { instanceId, feature: "comfy", status: "pass" } }));
	assert.equal((await post("clore-1", "shared-operator-token")).status, 401);
	assert.equal((await post("gpu-aws-bob", "shared-operator-token")).status, 401);
	assert.equal((await post("clore-1", "clore-token")).status, 200);
	assert.equal((await post("salad-1", "shared-operator-token")).status, 200);
});
