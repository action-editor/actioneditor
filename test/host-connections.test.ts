import assert from "node:assert/strict";
import { type KeyObject, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import { resolveHostBillingUser, roleMonthlyCap } from "../integrations/hosts/billing";
import { effectiveLaunchTier, processLaunch } from "../integrations/hosts/launch";
import type { LaunchTokenPayload } from "../integrations/hosts/launch-token";
import { normalizeSiteUrl } from "../integrations/hosts/external-id";
import { connectHost, disconnectHost, parseRolePolicy } from "../integrations/hosts/connections";
import { createMemoryHostStore, type HostConnection } from "../integrations/hosts/store";
import { connectAs, fakeWordpress, keyPair } from "./host-test-site";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LINKED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUD = "https://www.actioneditor.com";
const NOW_MS = Date.parse("2026-11-17T12:00:00Z");
const NOW = Math.floor(NOW_MS / 1000);
const SITE_URL = "https://Blog.Example.com/wp/";
const HOME = "https://blog.example.com/wp";

function mint(privateKey: KeyObject, over: Partial<LaunchTokenPayload> & { iss: string }): string {
	const p: LaunchTokenPayload = {
		app: "wordpress",
		url: HOME,
		sub: "7",
		role: "author",
		caps: ["actioneditor_use"],
		tier: "site",
		aud: AUD,
		iat: NOW,
		exp: NOW + 120,
		jti: randomBytes(18).toString("base64url"),
		...over,
	};
	const body = Buffer.from(JSON.stringify(p)).toString("base64url");
	return `${body}.${sign(null, Buffer.from(body, "ascii"), privateKey).toString("base64url")}`;
}

async function connected(mode?: string) {
	const store = createMemoryHostStore();
	const wp = fakeWordpress();
	const k = keyPair();
	const res = await connectAs(store, wp, {
		userId: OWNER,
		siteUrl: SITE_URL,
		key: k,
		body: {
			name: "My Blog",
			...(mode ? { account_mode: mode } : {}),
			role_policy: { author: { monthlyCredits: 50 }, default: { monthlyCredits: 5 } },
		},
		now: NOW_MS,
	});
	assert.equal(res.ok, true);
	if (!res.ok) throw new Error("unreachable");
	assert.equal(res.value.verified, true);
	return { store, wp, k, site: res.value.site };
}

test("site URLs normalise to one spelling", () => {
	assert.equal(normalizeSiteUrl("https://Blog.Example.com/wp/"), "https://blog.example.com/wp");
	assert.equal(normalizeSiteUrl("https://blog.example.com:443/?x=1#y"), "https://blog.example.com");
	assert.equal(normalizeSiteUrl("http://127.0.0.1:9400/"), "http://127.0.0.1:9400");
	assert.equal(normalizeSiteUrl("http://blog.example.com"), null);
	assert.equal(normalizeSiteUrl("ftp://blog.example.com"), null);
	assert.equal(normalizeSiteUrl("https://u:p@blog.example.com"), null);
	assert.equal(normalizeSiteUrl(""), null);
});

test("connect: the site's own proof verifies it; without one it is only unverified", async () => {
	const { site } = await connected();
	assert.notEqual(site.verifiedAt, null);
	const store = createMemoryHostStore();
	const wp = fakeWordpress();
	const k = keyPair();
	// The site never answers (no pending connect of its own): unverified.
	const res = await connectAs(store, wp, { userId: OWNER, siteUrl: SITE_URL, key: k, prove: false, now: NOW_MS });
	assert.equal(res.ok && res.value.verified, false);
	assert.equal(res.ok && res.value.proofError, "http_status");
	assert.equal(res.ok && res.value.site.verifiedAt, null);
	// No proof_nonce at all: no request to the site.
	const store2 = createMemoryHostStore();
	const quiet = await connectHost(store2, {
		userId: OWNER,
		body: { host_app: "wordpress", site_url: SITE_URL, public_key: k.publicB64 },
		now: NOW_MS,
		proof: wp.deps,
	});
	assert.equal(quiet.ok && quiet.value.proofError, "no_nonce");
	assert.equal(wp.requests.length, 1, "only the first connect asked the site");
});

test("connect: validates input, creates once, re-keys on reconnect", async () => {
	const { store, site } = await connected();
	assert.equal(site.externalId, "https://blog.example.com/wp");
	assert.equal(site.accountMode, "site_plus_own");
	assert.equal(site.ownerUserId, OWNER);

	const wp = fakeWordpress();
	const bad = (body: Record<string, unknown>) => connectHost(store, { userId: OWNER, body, now: NOW_MS, proof: wp.deps });
	const k2 = keyPair();
	assert.equal((await bad({ host_app: "wordpress", site_url: "http://blog.example.com", public_key: k2.publicB64 })).ok, false);
	assert.equal((await bad({ host_app: "wordpress", site_url: SITE_URL, public_key: "nope" })).ok, false);
	assert.equal((await bad({ host_app: "wordpress", site_url: SITE_URL, public_key: k2.publicB64, account_mode: "all" })).ok, false);
	assert.equal(
		(await bad({ host_app: "wordpress", site_url: SITE_URL, public_key: k2.publicB64, role_policy: { Admin: { monthlyCredits: 1 } } })).ok,
		false,
	);
	assert.equal(
		(await bad({ host_app: "wordpress", site_url: SITE_URL, public_key: k2.publicB64, role_policy: { author: { monthlyCredits: -1 } } })).ok,
		false,
	);

	// A new key needs the site's proof (a different spelling of the URL is the same site).
	const nonce = wp.begin(HOME, k2);
	const again = await bad({ host_app: "wordpress", site_url: "https://blog.example.com/wp", public_key: k2.publicB64, account_mode: "own", proof_nonce: nonce });
	assert.equal(again.ok, true);
	if (!again.ok) return;
	assert.equal(again.value.created, false);
	assert.equal(again.value.site.id, site.id);
	assert.equal(again.value.site.publicKey, k2.publicB64);
	assert.equal(again.value.site.accountMode, "own");
	assert.equal(again.value.site.name, "My Blog");
	assert.equal(store.connections.size, 1);
	assert.deepEqual(parseRolePolicy({ editor: {} }), { editor: {} });
});

test("disconnect: owner only; a revoked site refuses launches; reconnecting restores it", async () => {
	const { store, k, site } = await connected();
	const notMine = await disconnectHost(store, { userId: OTHER, connectionId: site.id, now: NOW_MS });
	assert.deepEqual(!notMine.ok && notMine.status, 404);
	assert.equal((await disconnectHost(store, { userId: OWNER, connectionId: site.id, now: NOW_MS })).ok, true);

	const token = mint(k.privateKey, { iss: site.id });
	const res = await processLaunch(store, { token, audiences: [AUD], nowMs: NOW_MS });
	assert.deepEqual(res, { ok: false, status: 401, error: "site_revoked" });

	// Reconnecting a verified site needs its proof again, even with the same key.
	const wp = fakeWordpress();
	const noProof = await connectAs(store, wp, { userId: OWNER, siteUrl: SITE_URL, key: k, prove: false, now: NOW_MS });
	assert.equal(!noProof.ok && noProof.error, "proof_required");
	const back = await connectAs(store, wp, { userId: OWNER, siteUrl: SITE_URL, key: k, now: NOW_MS });
	assert.equal(back.ok && back.value.site.revokedAt, null);
	assert.equal(back.ok && back.value.site.id, site.id);
});

test("launch: site tier bills the owner and records the WordPress user", async () => {
	const { store, k, site } = await connected();
	const res = await processLaunch(store, { token: mint(k.privateKey, { iss: site.id }), audiences: [AUD], nowMs: NOW_MS });
	assert.equal(res.ok, true);
	if (!res.ok) return;
	assert.deepEqual(res.value, {
		hostAppId: "wordpress",
		connectionId: site.id,
		externalId: "https://blog.example.com/wp",
		label: "blog.example.com/wp",
		tier: "site",
		requestedTier: "site",
		hostUser: { id: "7", role: "author", caps: ["actioneditor_use"] },
		linkedUserId: null,
		billingUserId: OWNER,
		accountMode: "site_plus_own",
		sitePublicKey: k.publicB64,
		verified: true,
	});
	assert.equal(store.users.get(`${site.id}:7`)?.role, "author");
});

test("launch: replayed, forged, expired, wrong audience, unknown site", async () => {
	const { store, k, site } = await connected();
	const token = mint(k.privateKey, { iss: site.id });
	assert.equal((await processLaunch(store, { token, audiences: [AUD], nowMs: NOW_MS })).ok, true);
	assert.deepEqual(await processLaunch(store, { token, audiences: [AUD], nowMs: NOW_MS }), {
		ok: false,
		status: 401,
		error: "replayed",
	});

	const attacker = keyPair();
	const forged = await processLaunch(store, {
		token: mint(attacker.privateKey, { iss: site.id }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.deepEqual(forged, { ok: false, status: 401, error: "bad_signature" });

	const late = await processLaunch(store, {
		token: mint(k.privateKey, { iss: site.id }),
		audiences: [AUD],
		nowMs: NOW_MS + 10 * 60 * 1000,
	});
	assert.deepEqual(late, { ok: false, status: 401, error: "expired" });

	const aud = await processLaunch(store, {
		token: mint(k.privateKey, { iss: site.id, aud: "https://evil.example" }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.deepEqual(aud, { ok: false, status: 401, error: "wrong_audience" });

	const unknown = await processLaunch(store, {
		token: mint(k.privateKey, { iss: "no-such-site" }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.deepEqual(unknown, { ok: false, status: 401, error: "unknown_site" });
	assert.deepEqual(await processLaunch(store, { token: "garbage", audiences: [AUD], nowMs: NOW_MS }), {
		ok: false,
		status: 400,
		error: "malformed",
	});
	// A rejected token never burns a jti, and only the good one was recorded.
	assert.equal(store.nonces.size, 1);
});

test("launch tiers: free bills nobody; own needs a link; modes cap what applies", async () => {
	const { store, k, site } = await connected();
	const free = await processLaunch(store, {
		token: mint(k.privateKey, { iss: site.id, tier: "free", sub: "0", role: "visitor" }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.equal(free.ok && free.value.tier, "free");
	assert.equal(free.ok && free.value.billingUserId, null);
	assert.equal(store.users.size, 0, "visitors are not recorded");

	const ownUnlinked = await processLaunch(store, {
		token: mint(k.privateKey, { iss: site.id, tier: "own" }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.equal(ownUnlinked.ok && ownUnlinked.value.tier, "free");

	const row = store.users.get(`${site.id}:7`);
	assert.ok(row);
	if (row) row.userId = LINKED;
	const ownLinked = await processLaunch(store, {
		token: mint(k.privateKey, { iss: site.id, tier: "own", role: "editor" }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.equal(ownLinked.ok && ownLinked.value.tier, "own");
	assert.equal(ownLinked.ok && ownLinked.value.billingUserId, LINKED);
	assert.equal(ownLinked.ok && ownLinked.value.linkedUserId, LINKED);
	assert.equal(store.users.get(`${site.id}:7`)?.userId, LINKED, "a launch keeps the link");

	const s = (accountMode: HostConnection["accountMode"], verifiedAt: number | null = NOW_MS) => ({
		accountMode,
		ownerUserId: OWNER,
		siteBilling: true,
		verifiedAt,
	});
	assert.deepEqual(effectiveLaunchTier(s("own"), "site", null), { tier: "free", billingUserId: null });
	assert.deepEqual(effectiveLaunchTier(s("site"), "own", { userId: LINKED }), { tier: "free", billingUserId: null });
	assert.deepEqual(effectiveLaunchTier(s("site_plus_own"), "own", { userId: LINKED }), {
		tier: "own",
		billingUserId: LINKED,
	});
	assert.deepEqual(effectiveLaunchTier(s("site"), "site", null), { tier: "site", billingUserId: OWNER });
	// An unverified site never gives tier own, even with a link row.
	assert.deepEqual(effectiveLaunchTier(s("site_plus_own", null), "own", { userId: LINKED }), {
		tier: "free",
		billingUserId: null,
	});
	assert.deepEqual(effectiveLaunchTier(s("site_plus_own", null), "site", null), { tier: "site", billingUserId: OWNER });
});

test("billing: site owner pays within the role cap; own account pays itself", async () => {
	const { site } = await connected();
	assert.equal(roleMonthlyCap(site, "author"), 50);
	assert.equal(roleMonthlyCap(site, "subscriber"), 5, "default entry");
	assert.equal(roleMonthlyCap({ rolePolicy: {} }, "author"), null, "no policy: no site cap");
	assert.equal(roleMonthlyCap(site, "constructor"), 5, "prototype keys are not roles");

	const author = { userId: null, role: "author" };
	const under = resolveHostBillingUser(site, author, { tier: "site", creditsUsedThisMonth: 10 });
	assert.deepEqual(under, {
		billingUserId: OWNER,
		payer: "site_owner",
		monthlyCap: 50,
		creditsUsedThisMonth: 10,
		capExceeded: false,
	});
	assert.equal(resolveHostBillingUser(site, author, { tier: "site", creditsUsedThisMonth: 50 }).capExceeded, true);
	assert.equal(
		resolveHostBillingUser(site, author, { tier: "site", creditsUsedThisMonth: 45, creditsNeeded: 6 }).capExceeded,
		true,
	);
	assert.equal(
		resolveHostBillingUser({ ...site, rolePolicy: {} }, author, { tier: "site" }).capExceeded,
		false,
		"no limit set: the owner's plan alone decides",
	);

	const own = resolveHostBillingUser(site, { userId: LINKED, role: "author" }, { tier: "own", creditsUsedThisMonth: 999 });
	assert.deepEqual([own.billingUserId, own.payer, own.capExceeded, own.monthlyCap], [LINKED, "linked_user", false, null]);
	assert.equal(resolveHostBillingUser(site, author, { tier: "own" }).billingUserId, null, "own without a link");
	assert.equal(resolveHostBillingUser(site, author, { tier: "free" }).billingUserId, null);
	assert.equal(
		resolveHostBillingUser({ ...site, revokedAt: NOW_MS }, author, { tier: "site" }).billingUserId,
		null,
		"revoked site bills nobody",
	);
	assert.equal(
		resolveHostBillingUser({ ...site, accountMode: "own" }, author, { tier: "site" }).billingUserId,
		null,
	);
});
