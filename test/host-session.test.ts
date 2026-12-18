import assert from "node:assert/strict";
import { createHmac, type KeyObject, randomBytes, sign } from "node:crypto";

process.env.GHL_SHARED_SECRET = "test-shared-secret-for-wordpress-site-session";

import { test } from "node:test";
import { readSessionCookie, signState, signSessionCookie, verifyState, SESSION_COOKIE } from "../lib/ghl/sso";
import { handleHostLaunch } from "../integrations/hosts/launch";
import type { LaunchTokenPayload } from "../integrations/hosts/launch-token";
import {
	handleHostSessionRequest,
	issueHostSession,
	requireHostSession,
	summarizeHostSession,
	verifyHostSession,
	verifyHostSessionToken,
	HOST_SESSION_HEADER,
	HOST_SESSION_MAX_AGE_SEC,
	hostMonthStartMs,
} from "../integrations/hosts/session";
import { createMemoryHostStore } from "../integrations/hosts/store";
import { connectAs, fakeWordpress, keyPair } from "./host-test-site";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LINKED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ORIGIN = "https://www.actioneditor.com";
const NOW_MS = Date.parse("2026-11-17T12:00:00Z");
const NOW = Math.floor(NOW_MS / 1000);

function mint(privateKey: KeyObject, over: Partial<LaunchTokenPayload> & { iss: string }): string {
	const p: LaunchTokenPayload = {
		app: "wordpress",
		url: "https://blog.example.com",
		sub: "7",
		role: "author",
		caps: ["actioneditor_use", "actioneditor_use_cloud"],
		tier: "site",
		aud: ORIGIN,
		iat: NOW,
		exp: NOW + 120,
		jti: randomBytes(18).toString("base64url"),
		...over,
	};
	const body = Buffer.from(JSON.stringify(p)).toString("base64url");
	return `${body}.${sign(null, Buffer.from(body, "ascii"), privateKey).toString("base64url")}`;
}

async function connected(accountMode = "site_plus_own") {
	const store = createMemoryHostStore();
	const k = keyPair();
	const res = await connectAs(store, fakeWordpress(), {
		userId: OWNER,
		siteUrl: "https://blog.example.com",
		key: k,
		body: {
			account_mode: accountMode,
			role_policy: { author: { monthlyCredits: 50 }, default: { monthlyCredits: 5 } },
		},
		now: NOW_MS,
	});
	if (!res.ok) throw new Error("connect failed");
	return { store, k, site: res.value.site };
}

function launchRequest(token: string, headers: Record<string, string> = {}): Request {
	return new Request(`${ORIGIN}/api/hosts/launch`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
		body: JSON.stringify({ token }),
	});
}

async function launch(store: ReturnType<typeof createMemoryHostStore>, token: string, nowMs = NOW_MS) {
	const res = await handleHostLaunch(launchRequest(token), { store, audiences: [ORIGIN], origin: ORIGIN, nowMs });
	return { res, body: (await res.json()) as Record<string, unknown> };
}

const withHeader = (token: string) => ({ headers: new Headers({ [HOST_SESSION_HEADER]: token }) });

function siteSessionFor(connectionId: string, publicKey: string, over: Record<string, unknown> = {}) {
	const issued = issueHostSession(
		{
			hostAppId: "wordpress",
			connectionId,
			hostUserId: "7",
			role: "author",
			caps: ["actioneditor_use_cloud"],
			tier: "site",
			billingUserId: OWNER,
			sitePublicKey: publicKey,
			...over,
		},
		{ nowMs: NOW_MS },
	);
	assert.ok(issued);
	return issued.token;
}

test("launch tier site: a site session, no ae_session, no cookie at all", async () => {
	const { store, k, site } = await connected();
	const { res, body } = await launch(store, mint(k.privateKey, { iss: site.id }));
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("set-cookie"), null, "no cookie of any name");
	assert.equal(res.headers.get("cache-control"), "no-store");
	assert.equal(body.tier, "site");
	assert.equal(body.payer, "site_owner");
	assert.equal(body.session, true);
	assert.equal(body.sessionHeader, HOST_SESSION_HEADER);
	assert.equal(body.sessionExpiresAt, (NOW + HOST_SESSION_MAX_AGE_SEC) * 1000);
	assert.equal("linkedUserId" in body || "billingUserId" in body || "sessionUserId" in body, false);

	const session = await requireHostSession(withHeader(body.sessionToken as string), { store, nowMs: NOW_MS });
	assert.deepEqual(session, {
		hostAppId: "wordpress", connectionId: site.id,
		hostUserId: "7",
		role: "author",
		caps: ["actioneditor_use", "actioneditor_use_cloud"],
		billingUserId: OWNER,
		tier: "site",
		expiresAt: (NOW + HOST_SESSION_MAX_AGE_SEC) * 1000,
	});
});

test("launch tier own: a site session billed to the linked account, never a login", async () => {
	const { store, k, site } = await connected();
	await launch(store, mint(k.privateKey, { iss: site.id, tier: "free" }));
	const row = store.users.get(`${site.id}:7`);
	assert.ok(row);
	if (row) row.userId = LINKED;
	const { res, body } = await launch(store, mint(k.privateKey, { iss: site.id, tier: "own" }));
	assert.equal(res.headers.get("set-cookie"), null);
	assert.equal(body.tier, "own");
	assert.equal(body.payer, "linked_user");
	assert.equal(body.linked, true);
	const session = await requireHostSession(withHeader(body.sessionToken as string), { store, nowMs: NOW_MS });
	assert.equal(session?.billingUserId, LINKED);
	assert.equal(session?.tier, "own");

	// Unlinking ends the "own" session at once (each launch replaces the stored row).
	const current = store.users.get(`${site.id}:7`);
	assert.ok(current);
	if (current) current.userId = null;
	const after = await verifyHostSession(body.sessionToken, { store, nowMs: NOW_MS });
	assert.deepEqual(after, { ok: false, error: "tier_withdrawn" });
});

test("launch tier free: identity only for a signed-in user; visitors get nothing", async () => {
	const { store, k, site } = await connected();
	const user = await launch(store, mint(k.privateKey, { iss: site.id, tier: "free" }));
	assert.equal(user.res.headers.get("set-cookie"), null);
	assert.equal(user.body.payer, null);
	assert.equal(user.body.session, true);
	const session = await requireHostSession(withHeader(user.body.sessionToken as string), {
		store,
		nowMs: NOW_MS,
	});
	assert.equal(session?.tier, "free");
	assert.equal(session?.billingUserId, null);
	assert.equal(session?.hostUserId, "7");

	const visitor = await launch(store, mint(k.privateKey, { iss: site.id, tier: "free", sub: "0", role: "visitor" }));
	assert.equal(visitor.body.session, false);
	assert.equal(visitor.body.sessionToken, undefined);
	assert.equal(visitor.res.headers.get("set-cookie"), null);

	// Free cannot be minted with a payer, even by a careless caller.
	const forcedFree = issueHostSession(
		{
			hostAppId: "wordpress", connectionId: site.id,
			hostUserId: "7",
			role: "author",
			caps: [],
			tier: "free",
			billingUserId: OWNER,
			sitePublicKey: site.publicKey,
		},
		{ nowMs: NOW_MS },
	);
	const v = await verifyHostSession(forcedFree?.token, { store, nowMs: NOW_MS });
	assert.equal(v.ok && v.session.billingUserId, null);
});

test("launch from another origin is refused; no secret means no session but the launch still answers", async () => {
	const { store, k, site } = await connected();
	const cross = await handleHostLaunch(launchRequest(mint(k.privateKey, { iss: site.id }), { origin: "https://evil.example" }), {
		store,
		audiences: [ORIGIN],
		origin: ORIGIN,
		nowMs: NOW_MS,
	});
	assert.equal(cross.status, 403);

	const saved = process.env.GHL_SHARED_SECRET;
	delete process.env.GHL_SHARED_SECRET;
	try {
		const { res, body } = await launch(store, mint(k.privateKey, { iss: site.id }));
		assert.equal(res.status, 200);
		assert.equal(body.session, false);
		assert.equal(res.headers.get("set-cookie"), null);
	} finally {
		process.env.GHL_SHARED_SECRET = saved;
	}
});

test("forged, tampered, expired, wrong prefix and junk credentials are refused", async () => {
	const { store, site } = await connected();
	const good = siteSessionFor(site.id, site.publicKey);
	assert.equal((await verifyHostSession(good, { store, nowMs: NOW_MS })).ok, true);

	// Another secret (forged).
	const forged = issueHostSession(
		{
			hostAppId: "wordpress", connectionId: site.id,
			hostUserId: "7",
			role: "administrator",
			caps: [],
			tier: "site",
			billingUserId: OWNER,
			sitePublicKey: site.publicKey,
		},
		{ nowMs: NOW_MS, secret: "attacker" },
	);
	assert.deepEqual(verifyHostSessionToken(forged?.token, { nowMs: NOW_MS }), {
		ok: false,
		error: "bad_signature",
	});

	// Edited claims with the original signature (tampered): another payer, another role, longer life.
	const [prefix, body, sig] = good.split(".");
	const claims = JSON.parse(Buffer.from(body, "base64url").toString());
	for (const edit of [{ bill: OTHER }, { role: "administrator" }, { exp: claims.exp + 3600 }, { tier: "own" }]) {
		const edited = Buffer.from(JSON.stringify({ ...claims, ...edit })).toString("base64url");
		assert.deepEqual(verifyHostSessionToken(`${prefix}.${edited}.${sig}`, { nowMs: NOW_MS }), {
			ok: false,
			error: "bad_signature",
		});
	}

	// Expired: at exp, and long after.
	assert.deepEqual(
		verifyHostSessionToken(good, { nowMs: NOW_MS + HOST_SESSION_MAX_AGE_SEC * 1000 }),
		{ ok: false, error: "expired" },
	);
	assert.equal(
		await requireHostSession(withHeader(good), { store, nowMs: NOW_MS + 24 * 3600 * 1000 }),
		null,
	);

	// A correctly signed token can still never outlive the maximum.
	const tooLong = issueHostSession(
		{ hostAppId: "wordpress", connectionId: site.id, hostUserId: "7", role: "a", caps: [], tier: "free", billingUserId: null, sitePublicKey: site.publicKey },
		{ nowMs: NOW_MS, ttlSec: 7 * 24 * 3600 },
	);
	assert.equal(tooLong?.expiresAt, (NOW + HOST_SESSION_MAX_AGE_SEC) * 1000, "ttl is clamped");

	for (const junk of ["", "abc", "aehs1.x", `aehs2.${body}.${sig}`, `${good}.x`, "a".repeat(5000), 42, null]) {
		assert.equal(verifyHostSessionToken(junk, { nowMs: NOW_MS }).ok, false);
	}
	assert.equal(await requireHostSession({ headers: new Headers() }, { store, nowMs: NOW_MS }), null);
});

test("revoked, re-keyed, re-owned and mode-changed sites end the session at once", async () => {
	const { store, site } = await connected();
	const token = siteSessionFor(site.id, site.publicKey);
	const check = () => verifyHostSession(token, { store, nowMs: NOW_MS });

	await store.updateConnection(site.id, { revokedAt: NOW_MS });
	assert.deepEqual(await check(), { ok: false, error: "site_revoked" });
	assert.equal(await requireHostSession(withHeader(token), { store, nowMs: NOW_MS }), null);
	await store.updateConnection(site.id, { revokedAt: null });
	assert.equal((await check()).ok, true);

	await store.updateConnection(site.id, { ownerUserId: OTHER });
	assert.deepEqual(await check(), { ok: false, error: "tier_withdrawn" }, "a new owner is not billed for the old owner's sessions");
	await store.updateConnection(site.id, { ownerUserId: OWNER });

	await store.updateConnection(site.id, { accountMode: "own" });
	assert.deepEqual(await check(), { ok: false, error: "tier_withdrawn" });
	await store.updateConnection(site.id, { accountMode: "site" });

	await store.updateConnection(site.id, { publicKey: keyPair().publicB64 });
	assert.deepEqual(await check(), { ok: false, error: "site_rekeyed" });

	const unknown = siteSessionFor("no-such-site", site.publicKey);
	assert.deepEqual(await verifyHostSession(unknown, { store, nowMs: NOW_MS }), {
		ok: false,
		error: "unknown_site",
	});
});

test("the site session and the login cookie never stand in for each other", async () => {
	const { store, site } = await connected();
	const token = siteSessionFor(site.id, site.publicKey);

	// The general readers refuse the site session.
	assert.equal(readSessionCookie(token), null);
	assert.equal(verifyState(token), null);
	// Even its body, re-signed by nobody, is not a signState string.
	const [, body, sig] = token.split(".");
	assert.equal(verifyState(`${body}.${sig}`), null);
	assert.equal(readSessionCookie(`${body}.${sig}`), null);

	// The site-session reader refuses login cookies and anything else signState makes,
	// whether sent in its header or as a cookie.
	const login = signSessionCookie(OWNER);
	assert.ok(readSessionCookie(login), "the login cookie itself is good");
	const signedClaims = signState(JSON.parse(Buffer.from(body, "base64url").toString()));
	for (const value of [login, signedClaims, `aehs1.${signedClaims}`]) {
		assert.equal(verifyHostSessionToken(value, { nowMs: NOW_MS }).ok, false);
		assert.equal(await requireHostSession(withHeader(value), { store, nowMs: NOW_MS }), null);
	}
	const cookieOnly = { headers: new Headers({ cookie: `${SESSION_COOKIE}=${login}; ec_wp_site=${token}` }) };
	assert.equal(await requireHostSession(cookieOnly, { store, nowMs: NOW_MS }), null, "cookies are never read");
	const bearer = { headers: new Headers({ authorization: `Bearer ${token}` }) };
	assert.equal(await requireHostSession(bearer, { store, nowMs: NOW_MS }), null, "Authorization is never read");

	// The session key is not the signState key: a plain HMAC under the shared secret does not verify.
	const plain = createHmac("sha256", process.env.GHL_SHARED_SECRET as string)
		.update(`aehs1.${body}`)
		.digest("base64url");
	assert.equal(verifyHostSessionToken(`aehs1.${body}.${plain}`, { nowMs: NOW_MS }).ok, false);
});

test("cap arithmetic: remaining role credit on the site account", async () => {
	const { store, site } = await connected();
	const session = await requireHostSession(withHeader(siteSessionFor(site.id, site.publicKey)), {
		store,
		nowMs: NOW_MS,
	});
	assert.ok(session);
	if (!session) return;
	const seen: unknown[] = [];
	const usage = (n: number) => async (args: unknown) => {
		seen.push(args);
		return n;
	};
	const s = (n: number) => summarizeHostSession(session, { store, readUsage: usage(n), nowMs: NOW_MS });
	const fresh = await s(0);
	assert.deepEqual([fresh?.monthlyCap, fresh?.creditsUsedThisMonth, fresh?.creditsRemaining, fresh?.payer], [50, 0, 50, "site_owner"]);
	assert.equal((await s(12))?.creditsRemaining, 38);
	assert.equal((await s(50))?.creditsRemaining, 0);
	assert.equal((await s(80))?.creditsRemaining, 0, "never negative");
	assert.equal((await s(-5))?.creditsRemaining, 50, "negative usage reads as 0");
	assert.deepEqual(seen[0], {
		connectionId: site.id,
		hostUserId: "7",
		billingUserId: OWNER,
		monthStartMs: Date.parse("2026-11-01T00:00:00Z"),
	});
	assert.equal(hostMonthStartMs(Date.parse("2026-12-31T23:59:59Z")), Date.parse("2026-12-01T00:00:00Z"));

	// A role without its own entry uses "default"; no policy at all means no site cap.
	const sub = { ...session, role: "subscriber" };
	assert.equal((await summarizeHostSession(sub, { store, readUsage: usage(2), nowMs: NOW_MS }))?.creditsRemaining, 3);
	await store.updateConnection(site.id, { rolePolicy: {} });
	assert.deepEqual([(await s(0))?.monthlyCap, (await s(0))?.creditsRemaining], [null, null]);

	// Own and free: no site cap, and the usage source is not asked.
	seen.length = 0;
	const own = await summarizeHostSession(
		{ ...session, tier: "own", billingUserId: LINKED },
		{ store, readUsage: usage(999), nowMs: NOW_MS },
	);
	assert.deepEqual([own?.payer, own?.monthlyCap, own?.creditsRemaining], ["linked_user", null, null]);
	const free = await summarizeHostSession(
		{ ...session, tier: "free", billingUserId: null },
		{ store, readUsage: usage(999), nowMs: NOW_MS },
	);
	assert.deepEqual([free?.payer, free?.monthlyCap, free?.creditsRemaining], [null, null, null]);
	assert.equal(seen.length, 0);
});

test("GET /api/hosts/session handler: claims and remaining credit, 401 otherwise", async () => {
	const { store, site } = await connected();
	const token = siteSessionFor(site.id, site.publicKey);
	const deps = { store, readUsage: async () => 20, usageSource: "stub", nowMs: NOW_MS };
	const ok = await handleHostSessionRequest(withHeader(token), deps);
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get("cache-control"), "no-store");
	const body = (await ok.json()) as Record<string, unknown>;
	assert.equal(body.connectionId, site.id);
	assert.equal(body.hostUserId, "7");
	assert.equal(body.creditsRemaining, 30);
	assert.equal(body.usageSource, "stub");

	const login = { headers: new Headers({ cookie: `${SESSION_COOKIE}=${signSessionCookie(OWNER)}` }) };
	assert.equal((await handleHostSessionRequest(login, deps)).status, 401);
	await store.updateConnection(site.id, { revokedAt: NOW_MS });
	assert.equal((await handleHostSessionRequest(withHeader(token), deps)).status, 401);
});
