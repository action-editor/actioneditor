import assert from "node:assert/strict";
import { createHmac, type KeyObject, randomBytes, sign, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.GHL_SHARED_SECRET = "test-shared-secret-for-wordpress-site-proof";

import { test } from "node:test";
import { handleHostLaunch, processLaunch } from "../integrations/hosts/launch";
import { WORDPRESS_HOST_APP } from "../integrations/hosts/apps";
import { siteLabel } from "../integrations/hosts/external-id";
import { confirmLink, type LinkDeps, prepareLinkConfirm, startLink, typedSiteMatches } from "../integrations/hosts/link";
import { createMemoryHostLinkStore } from "../integrations/hosts/link-store";
import {
	isPublicAddress,
	nodeProofTransport,
	PROOF_MAX_BYTES,
	PROOF_TIMEOUT_MS,
	type ProofFetchRequest,
	type ProofFetchResponse,
	proofMessage,
	rotationMessage,
	runSiteProof,
	type SiteProofDeps,
} from "../integrations/hosts/proof";
import { issueHostSession, verifyHostSession } from "../integrations/hosts/session";
import { connectHost } from "../integrations/hosts/connections";
import { createMemoryHostStore } from "../integrations/hosts/store";
import { connectAs, fakeWordpress, keyPair, newNonce, signB64url, type TestKey } from "./host-test-site";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ALICE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LINKED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ATTACKER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const AUD = "https://www.actioneditor.com";
const NOW_MS = Date.parse("2026-11-17T12:00:00Z");
const NOW = Math.floor(NOW_MS / 1000);
const VICTIM = "https://victim.example";

const SECRET = "test-secret";
const signT = (data: unknown) => {
	const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
	return `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
};
const verifyT = (signed: string | null | undefined): unknown => {
	if (!signed) return null;
	const [payload, sig] = signed.split(".");
	if (!payload || !sig) return null;
	const want = Buffer.from(createHmac("sha256", SECRET).update(payload).digest("base64url"));
	const got = Buffer.from(sig);
	if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
	return JSON.parse(Buffer.from(payload, "base64url").toString());
};

function mint(privateKey: KeyObject, p: Record<string, unknown> & { iss: string; url: string }): string {
	const body = Buffer.from(
		JSON.stringify({
			app: "wordpress",
			sub: "7",
			role: "author",
			caps: ["actioneditor_use"],
			tier: "own",
			aud: AUD,
			iat: NOW,
			exp: NOW + 120,
			jti: randomBytes(18).toString("base64url"),
			...p,
		}),
	).toString("base64url");
	return `${body}.${sign(null, Buffer.from(body, "ascii"), privateKey).toString("base64url")}`;
}

/** The victim's site, connected and verified by OWNER, with WordPress user 7 linked to LINKED's own account. */
async function victimSite(siteUrl = VICTIM) {
	const store = createMemoryHostStore();
	const links = createMemoryHostLinkStore(store);
	const wp = fakeWordpress();
	const key = keyPair();
	const res = await connectAs(store, wp, { userId: OWNER, siteUrl, key, now: NOW_MS });
	if (!res.ok || !res.value.verified) throw new Error("victim connect failed");
	const site = res.value.site;
	await store.touchHostUser(site.id, "7", "author", NOW_MS);
	assert.equal(
		await links.setLink({ connectionId: site.id, hostUserId: "7", userId: LINKED, expectedUserId: null, linkedAt: NOW_MS, displayName: null }),
		true,
	);
	wp.pending.clear(); // the site's own connect is over
	return { store, links, wp, key, site };
}

const ownLaunch = (store: ReturnType<typeof createMemoryHostStore>, key: TestKey, connectionId: string, url = VICTIM) =>
	processLaunch(store, { token: mint(key.privateKey, { iss: connectionId, url }), audiences: [AUD], nowMs: NOW_MS });

// ── The reported attack ─────────────────────────────────────────────────────

test("ATTACK: an outsider cannot re-key or re-own a connected site (self-registered OAuth client, own PKCE)", async () => {
	const v = await victimSite();
	const evil = keyPair();
	// What the attacker has: an OAuth token for their OWN account (any client,
	// any redirect URI: the route no longer looks at it) and a key pair.
	const attempts: Array<Record<string, unknown>> = [
		{ host_app: "wordpress", site_url: VICTIM, public_key: evil.publicB64 },
		{ host_app: "wordpress", site_url: VICTIM, public_key: evil.publicB64, proof_nonce: newNonce() },
		{ host_app: "wordpress", site_url: `${VICTIM}/`, public_key: evil.publicB64, proof_nonce: newNonce(), rotation_signature: "A".repeat(86) },
		// Re-own with the site's real (public) key, hoping the key alone moves it.
		{ host_app: "wordpress", site_url: VICTIM, public_key: v.key.publicB64, proof_nonce: newNonce() },
	];
	for (const body of attempts) {
		const res = await connectHost(v.store, { userId: ATTACKER, body, now: NOW_MS, proof: v.wp.deps });
		assert.equal(!res.ok && res.error, "site_verified_elsewhere", JSON.stringify(body));
	}
	// While the real admin is mid-connect with a new key, the attacker cannot
	// borrow that pending key: the site answers only its own nonce.
	const pendingKey = keyPair();
	v.wp.begin(VICTIM, pendingKey);
	const race = await connectHost(v.store, {
		userId: ATTACKER,
		body: { host_app: "wordpress", site_url: VICTIM, public_key: pendingKey.publicB64, proof_nonce: newNonce() },
		now: NOW_MS,
		proof: v.wp.deps,
	});
	assert.equal(!race.ok && race.error, "site_verified_elsewhere");

	const row = v.store.connections.get(v.site.id);
	assert.equal(row?.publicKey, v.key.publicB64, "key unchanged");
	assert.equal(row?.ownerUserId, OWNER, "owner unchanged");
	assert.equal(row?.revokedAt, null);
	assert.equal(v.store.connections.size, 1, "no second row for the URL");
	// The attacker's tokens are not the site's.
	const forged = await ownLaunch(v.store, evil, v.site.id);
	assert.deepEqual(forged, { ok: false, status: 401, error: "bad_signature" });
	// The real site still launches, on the linked user's own plan.
	const real = await ownLaunch(v.store, v.key, v.site.id);
	assert.equal(real.ok && real.value.billingUserId, LINKED);
});

test("ATTACK: a sibling site on the same origin cannot claim the other path", async () => {
	const v = await victimSite("https://example.com/b");
	// Site A's admin owns a genuine, verified site at example.com/a.
	const a = keyPair();
	const own = await connectAs(v.store, v.wp, { userId: ATTACKER, siteUrl: "https://example.com/a", key: a, now: NOW_MS });
	assert.equal(own.ok && own.value.verified, true);
	v.wp.pending.clear();
	// Now claims /b with A's key. The proof request goes to /b, which only blog B answers.
	const before = v.wp.requests.length;
	const res = await connectHost(v.store, {
		userId: ATTACKER,
		body: { host_app: "wordpress", site_url: "https://example.com/b", public_key: a.publicB64, proof_nonce: newNonce() },
		now: NOW_MS,
		proof: v.wp.deps,
	});
	assert.equal(!res.ok && res.error, "site_verified_elsewhere");
	const asked = v.wp.requests[before].url;
	assert.equal(`${asked.origin}${asked.pathname}`, "https://example.com/b/");
	assert.equal(asked.searchParams.get("rest_route"), "/action-editor/v1/proof");
	// An install that answers for any path signs its own home URL: refused too.
	const nonce = v.wp.begin("https://example.com/b", a, { homeUrl: "https://example.com/a" });
	const lying = await connectHost(v.store, {
		userId: ATTACKER,
		body: { host_app: "wordpress", site_url: "https://example.com/b", public_key: a.publicB64, proof_nonce: nonce },
		now: NOW_MS,
		proof: v.wp.deps,
	});
	assert.equal(!lying.ok && lying.error, "site_verified_elsewhere");
	assert.match(!lying.ok ? lying.message : "", /site_url_mismatch/);
	assert.equal(v.store.connections.get(v.site.id)?.publicKey, v.key.publicB64);
});

// ── Connect rules ───────────────────────────────────────────────────────────

test("legitimate first connect: one proof request, verified, blog id kept", async () => {
	const store = createMemoryHostStore();
	const wp = fakeWordpress();
	const key = keyPair();
	const nonce = wp.begin("https://net.example.com/team", key, { blogId: 3 });
	const res = await connectHost(store, {
		userId: OWNER,
		body: { host_app: "wordpress", site_url: "https://NET.example.com/team/", public_key: key.publicB64, proof_nonce: nonce },
		now: NOW_MS,
		proof: wp.deps,
	});
	assert.equal(res.ok, true);
	if (!res.ok) return;
	assert.deepEqual(
		[res.value.created, res.value.verified, res.value.proofError, res.value.site.verifiedAt, res.value.site.meta.blogId],
		[true, true, null, NOW_MS, 3],
	);
	assert.equal(wp.requests.length, 1);
	const req = wp.requests[0];
	assert.equal(req.url.href.startsWith("https://net.example.com/team/?rest_route=%2Faction-editor%2Fv1%2Fproof&c="), true);
	assert.match(req.url.searchParams.get("c") ?? "", /^[A-Za-z0-9_-]{43}$/);
	assert.equal(req.url.searchParams.get("n"), nonce);
	assert.deepEqual([req.address, req.family, req.maxBytes], ["93.184.216.34", 4, PROOF_MAX_BYTES]);
	// A settings change with the same key asks nobody.
	const again = await connectHost(store, {
		userId: OWNER,
		body: { host_app: "wordpress", site_url: "https://net.example.com/team", public_key: key.publicB64, name: "Team", proof_nonce: newNonce() },
		now: NOW_MS + 1,
		proof: wp.deps,
	});
	assert.equal(again.ok && again.value.site.name, "Team");
	assert.equal(again.ok && again.value.verified, true);
	assert.equal(wp.requests.length, 1);
});

test("an unreachable site connects unverified: free and site tiers work, linking is refused", async () => {
	const store = createMemoryHostStore();
	const links = createMemoryHostLinkStore(store);
	const key = keyPair();
	const down: SiteProofDeps = {
		resolve: async () => [{ address: "93.184.216.34", family: 4 }],
		transport: async () => {
			throw new Error("ECONNREFUSED");
		},
	};
	const res = await connectHost(store, {
		userId: OWNER,
		body: { host_app: "wordpress", site_url: "https://staging.example.com", public_key: key.publicB64, proof_nonce: newNonce(), site_billing: true },
		now: NOW_MS,
		proof: down,
	});
	assert.equal(res.ok, true);
	if (!res.ok) return;
	assert.deepEqual([res.value.verified, res.value.proofError, res.value.site.verifiedAt], [false, "unreachable", null]);
	const site = res.value.site;
	const url = "https://staging.example.com";

	// Launch: site tier bills the owner; the answer says verified: false and no linking.
	const launchRes = await handleHostLaunch(
		new Request(`${AUD}/api/hosts/launch`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: AUD },
			body: JSON.stringify({ token: mint(key.privateKey, { iss: site.id, url, tier: "site" }) }),
		}),
		{ store, audiences: [AUD], origin: AUD, nowMs: NOW_MS },
	);
	const body = (await launchRes.json()) as Record<string, unknown>;
	assert.deepEqual([body.tier, body.payer, body.verified, body.linkAllowed], ["site", "site_owner", false, false]);

	// Linking: refused at every step, with a clear code.
	const deps: LinkDeps = { sites: store, links };
	const start = await startLink(deps, {
		token: mint(key.privateKey, { iss: site.id, url, purpose: "link" }),
		audiences: [AUD],
		nowMs: NOW_MS,
		sign: signT,
		handoff: "cookie",
	});
	assert.deepEqual(!start.ok && [start.status, start.error], [403, "site_unverified"]);
	// Even a link row written behind the rules' back gives no tier own, and an own session dies.
	await store.touchHostUser(site.id, "7", "author", NOW_MS);
	await links.setLink({ connectionId: site.id, hostUserId: "7", userId: LINKED, expectedUserId: null, linkedAt: NOW_MS, displayName: null });
	const own = await processLaunch(store, { token: mint(key.privateKey, { iss: site.id, url }), audiences: [AUD], nowMs: NOW_MS });
	assert.equal(own.ok && own.value.tier, "free");
	const s = issueHostSession(
		{ hostAppId: "wordpress", connectionId: site.id, hostUserId: "7", role: "author", caps: [], tier: "own", billingUserId: LINKED, sitePublicKey: key.publicB64 },
		{ nowMs: NOW_MS },
	);
	assert.ok(s);
	assert.deepEqual(await verifyHostSession(s.token, { store, nowMs: NOW_MS }), { ok: false, error: "tier_withdrawn" });

	// A later successful proof verifies the same row.
	const wp = fakeWordpress();
	const later = await connectAs(store, wp, { userId: OWNER, siteUrl: url, key, now: NOW_MS + 1000 });
	assert.equal(later.ok && later.value.verified, true);
	assert.equal(later.ok && later.value.site.id, site.id);
	assert.equal(later.ok && later.value.created, false);
});

test("a verified claim supersedes an unverified squatter; a squatter cannot join a verified URL", async () => {
	const store = createMemoryHostStore();
	const wp = fakeWordpress();
	const squat = keyPair();
	const first = await connectAs(store, wp, { userId: ATTACKER, siteUrl: VICTIM, key: squat, prove: false, now: NOW_MS });
	assert.equal(first.ok && first.value.verified, false);
	if (!first.ok) return;
	// The real site connects with its proof: it is not blocked, and wins.
	const real = keyPair();
	const res = await connectAs(store, wp, { userId: OWNER, siteUrl: VICTIM, key: real, now: NOW_MS + 1 });
	assert.equal(res.ok && res.value.verified, true);
	assert.equal(res.ok && res.value.created, true);
	assert.equal(res.ok && res.value.ownerChanged, false, "an unverified row never owned the site");
	assert.equal(store.connections.get(first.value.site.id)?.revokedAt, NOW_MS + 1, "the squatter's row is revoked");
	const squatLaunch = await ownLaunch(store, squat, first.value.site.id);
	assert.deepEqual(squatLaunch, { ok: false, status: 401, error: "site_revoked" });
	// The squatter cannot come back unverified beside the verified row.
	const back = await connectAs(store, wp, { userId: ATTACKER, siteUrl: VICTIM, key: squat, prove: false, now: NOW_MS + 2 });
	assert.equal(!back.ok && back.error, "site_verified_elsewhere");
});

test("rotation: the current key signs the new one; no request to the site; links cleared; old sessions die", async () => {
	const v = await victimSite();
	const session = issueHostSession(
		{ hostAppId: "wordpress", connectionId: v.site.id, hostUserId: "7", role: "author", caps: [], tier: "own", billingUserId: LINKED, sitePublicKey: v.key.publicB64 },
		{ nowMs: NOW_MS },
	);
	assert.ok(session);
	assert.equal((await verifyHostSession(session.token, { store: v.store, nowMs: NOW_MS })).ok, true);
	const next = keyPair();
	const rotate = (sig: string, publicKey = next.publicB64) =>
		connectHost(v.store, {
			userId: OWNER,
			body: { host_app: "wordpress", site_url: VICTIM, public_key: publicKey, rotation_signature: sig },
			now: NOW_MS + 5,
			proof: v.wp.deps,
		});
	const asked = v.wp.requests.length;
	// Signed by the wrong key, for another site id, or over another new key: refused, nothing changes.
	for (const bad of [
		signB64url(next.privateKey, rotationMessage(v.site.id, VICTIM, next.publicB64)),
		signB64url(v.key.privateKey, rotationMessage("other-site", VICTIM, next.publicB64)),
		signB64url(v.key.privateKey, rotationMessage(v.site.id, VICTIM, keyPair().publicB64)),
		"junk",
	]) {
		const r = await rotate(bad);
		assert.deepEqual(!r.ok && [r.status, r.error], [403, "invalid_rotation_signature"]);
	}
	assert.equal(v.store.connections.get(v.site.id)?.publicKey, v.key.publicB64);
	assert.equal(v.store.users.get(`${v.site.id}:7`)?.userId, LINKED);

	const ok = await rotate(signB64url(v.key.privateKey, rotationMessage(v.site.id, VICTIM, next.publicB64)));
	assert.equal(ok.ok, true);
	if (!ok.ok) return;
	assert.deepEqual([ok.value.rekeyed, ok.value.verified, ok.value.linksCleared], [true, true, 1]);
	assert.equal(ok.value.site.verifiedAt, NOW_MS, "verification carries over: same key holder");
	assert.equal(v.wp.requests.length, asked, "rotation asks nobody");
	assert.equal(v.store.users.get(`${v.site.id}:7`)?.userId, null, "links cleared");
	assert.deepEqual(await verifyHostSession(session.token, { store: v.store, nowMs: NOW_MS }), {
		ok: false,
		error: "site_rekeyed",
	});
	assert.equal((await ownLaunch(v.store, next, v.site.id)).ok, true);
	assert.deepEqual(await ownLaunch(v.store, v.key, v.site.id), { ok: false, status: 401, error: "bad_signature" });
});

test("same owner without proof: settings only, never a new key (a stolen session cannot swap it)", async () => {
	const v = await victimSite();
	const evil = keyPair();
	const res = await connectHost(v.store, {
		userId: OWNER,
		body: { host_app: "wordpress", site_url: VICTIM, public_key: evil.publicB64, name: "Renamed", account_mode: "site" },
		now: NOW_MS + 5,
		proof: v.wp.deps,
	});
	assert.deepEqual(!res.ok && [res.status, res.error], [409, "proof_required"]);
	const row = v.store.connections.get(v.site.id);
	assert.deepEqual([row?.publicKey, row?.name, row?.accountMode], [v.key.publicB64, null, "site_plus_own"]);
	assert.equal(v.store.users.get(`${v.site.id}:7`)?.userId, LINKED);
	// The same key changes settings freely.
	const settings = await connectHost(v.store, {
		userId: OWNER,
		body: { host_app: "wordpress", site_url: VICTIM, public_key: v.key.publicB64, name: "Renamed" },
		now: NOW_MS + 6,
		proof: v.wp.deps,
	});
	assert.equal(settings.ok && settings.value.site.name, "Renamed");
	assert.equal(settings.ok && settings.value.rekeyed, false);
	assert.equal(v.store.users.get(`${v.site.id}:7`)?.userId, LINKED);
});

test("a re-key by proof clears the site's links; a real move to another account revokes the old row", async () => {
	const v = await victimSite();
	// The plugin was reinstalled (key lost): a fresh proof re-keys.
	const fresh = keyPair();
	const res = await connectAs(v.store, v.wp, { userId: OWNER, siteUrl: VICTIM, key: fresh, now: NOW_MS + 10 });
	assert.equal(res.ok, true);
	if (!res.ok) return;
	assert.deepEqual([res.value.rekeyed, res.value.linksCleared, res.value.site.id], [true, 1, v.site.id]);
	assert.equal(v.store.users.get(`${v.site.id}:7`)?.userId, null);
	assert.equal((await ownLaunch(v.store, fresh, v.site.id)).ok && true, true);

	// The site's admin connects it to another account, from the site itself.
	await v.store.touchHostUser(v.site.id, "8", "editor", NOW_MS);
	await v.links.setLink({ connectionId: v.site.id, hostUserId: "8", userId: LINKED, expectedUserId: null, linkedAt: NOW_MS, displayName: null });
	const moved = await connectAs(v.store, v.wp, { userId: ALICE, siteUrl: VICTIM, key: keyPair(), now: NOW_MS + 20 });
	assert.equal(moved.ok, true);
	if (!moved.ok) return;
	assert.deepEqual([moved.value.created, moved.value.ownerChanged, moved.value.linksCleared], [true, true, 1]);
	assert.equal(v.store.connections.get(v.site.id)?.revokedAt, NOW_MS + 20, "the old owner's row is revoked");
	assert.equal(v.store.users.get(`${v.site.id}:8`)?.userId, null);
	// The old owner cannot take it back on their word alone.
	const back = await connectAs(v.store, v.wp, { userId: OWNER, siteUrl: VICTIM, key: fresh, prove: false, now: NOW_MS + 30 });
	assert.equal(!back.ok && back.error, "proof_required");
});

// ── The url claim ───────────────────────────────────────────────────────────

test("launch and link tokens must name the connected URL (a staging clone signing with the key is refused)", async () => {
	const v = await victimSite();
	const clone = "https://staging.victim.example";
	const launch = await processLaunch(v.store, {
		token: mint(v.key.privateKey, { iss: v.site.id, url: clone }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.deepEqual(launch, { ok: false, status: 401, error: "wrong_site_url" });
	const deps: LinkDeps = { sites: v.store, links: v.links };
	const link = await startLink(deps, {
		token: mint(v.key.privateKey, { iss: v.site.id, url: clone, purpose: "link" }),
		audiences: [AUD],
		nowMs: NOW_MS,
		sign: signT,
		handoff: "cookie",
	});
	assert.deepEqual(!link.ok && [link.status, link.error], [401, "wrong_site_url"]);
	assert.equal(v.store.nonces.size, 0, "a refused token burns no jti");
	const right = await processLaunch(v.store, {
		token: mint(v.key.privateKey, { iss: v.site.id, url: `${VICTIM}/` }),
		audiences: [AUD],
		nowMs: NOW_MS,
	});
	assert.equal(right.ok, true);
});

// ── Typing the site to approve a link: host and path ────────────────────────

test("approving a link needs the site's host and path; siblings on one origin differ", async () => {
	assert.equal(siteLabel("https://www.Example.com/Blog2"), "example.com/blog2");
	assert.equal(siteLabel("http://127.0.0.1:9400"), "127.0.0.1:9400");
	assert.equal(typedSiteMatches("example.com/blog2", "https://example.com/blog2"), true);
	assert.equal(typedSiteMatches(" https://WWW.example.com/blog2/ ", "https://example.com/blog2"), true);
	assert.equal(typedSiteMatches("example.com", "https://example.com/blog2"), false);
	assert.equal(typedSiteMatches("example.com/blog1", "https://example.com/blog2"), false);
	assert.equal(typedSiteMatches("example.com/blog2", "https://example.com"), false);

	const v = await victimSite("https://example.com/blog2");
	const deps: LinkDeps = { sites: v.store, links: v.links };
	const s = await startLink(deps, {
		token: mint(v.key.privateKey, { iss: v.site.id, url: "https://example.com/blog2", sub: "9", purpose: "link" }),
		audiences: [AUD],
		nowMs: NOW_MS,
		sign: signT,
		handoff: "cookie",
	});
	if (!s.ok || s.value.handoff.kind !== "cookie") throw new Error("start");
	const cookie = s.value.handoff.cookie;
	const page = await prepareLinkConfirm(deps, { linkCookie: cookie, userId: ALICE, nowMs: NOW_MS, sign: signT, verify: verifyT });
	if (!page.ok) throw new Error(`prepare: ${page.error}`);
	assert.equal(page.value.typeToConfirm, "example.com/blog2");
	assert.equal(page.value.site.url, "https://example.com/blog2", "the page shows the full URL");
	const confirm = (typedSite: string) =>
		confirmLink(deps, {
			linkCookie: cookie,
			confirmTicket: page.value.confirmTicket,
			userId: ALICE,
			decision: "approve",
			typedSite,
			nowMs: NOW_MS,
			verify: verifyT,
		});
	const hostOnly = await confirm("example.com");
	assert.equal(!hostOnly.ok && hostOnly.error, "site_not_typed");
	const done = await confirm("example.com/blog2");
	assert.equal(done.ok && done.value.status, "linked");
});

// ── The SSRF guard and the proof answer ─────────────────────────────────────

test("addresses: only public unicast passes", () => {
	const blocked = [
		"10.0.0.1",
		"172.16.5.4",
		"172.31.255.255",
		"192.168.1.1",
		"127.0.0.1",
		"127.255.0.9",
		"169.254.169.254",
		"100.64.0.1",
		"100.127.255.254",
		"0.0.0.0",
		"192.0.0.8",
		"192.0.2.1",
		"198.18.0.1",
		"198.51.100.7",
		"203.0.113.9",
		"224.0.0.1",
		"240.0.0.1",
		"255.255.255.255",
		"::",
		"::1",
		"fc00::1",
		"fd12:3456::1",
		"fe80::1",
		"fec0::1",
		"ff02::1",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.1",
		"::ffff:169.254.169.254",
		"::127.0.0.1",
		"64:ff9b::a00:1",
		"64:ff9b:1::1",
		"100::1",
		"2001:db8::1",
		"2001::1",
		"2002:a00:1::1",
		"3fff::1",
		"fe80::1%eth0",
		"not-an-ip",
		"",
	];
	for (const a of blocked) assert.equal(isPublicAddress(a), false, a);
	for (const a of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001::8a", "::ffff:8.8.8.8"]) {
		assert.equal(isPublicAddress(a), true, a);
	}
});

/** A site answering the proof correctly unless `over` changes the answer. */
function siteDeps(
	key: TestKey,
	opts: {
		resolve?: SiteProofDeps["resolve"];
		answer?: (req: ProofFetchRequest) => Promise<ProofFetchResponse> | ProofFetchResponse;
		signWith?: KeyObject;
		challenge?: (c: string) => string;
		siteUrl?: string;
		publicKey?: string;
		allowLoopback?: boolean;
		timeoutMs?: number;
	} = {},
) {
	const calls: ProofFetchRequest[] = [];
	const deps: SiteProofDeps = {
		resolve: opts.resolve ?? (async () => [{ address: "93.184.216.34", family: 4 }]),
		allowLoopback: opts.allowLoopback,
		timeoutMs: opts.timeoutMs,
		transport: async (req) => {
			calls.push(req);
			if (opts.answer) return opts.answer(req);
			const c = req.url.searchParams.get("c") ?? "";
			const home = opts.siteUrl ?? "https://blog.example.com";
			const pk = opts.publicKey ?? key.publicB64;
			const sig = signB64url(opts.signWith ?? key.privateKey, proofMessage(opts.challenge?.(c) ?? c, home, pk));
			return { status: 200, body: Buffer.from(JSON.stringify({ sig, public_key: pk, site_url: home })) };
		},
	};
	return { deps, calls };
}

test("proof: the guard refuses private targets before any request", async () => {
	const key = keyPair();
	const run = (siteUrl: string, deps: SiteProofDeps) => runSiteProof(deps, { app: WORDPRESS_HOST_APP, siteUrl, publicKey: key.publicB64, nonce: newNonce() });
	const priv = siteDeps(key, { resolve: async () => [{ address: "10.1.2.3", family: 4 }] });
	assert.deepEqual(await run("https://blog.example.com", priv.deps), { ok: false, error: "private_address" });
	const v6 = siteDeps(key, { resolve: async () => [{ address: "fd00::5", family: 6 }] });
	assert.deepEqual(await run("https://blog.example.com", v6.deps), { ok: false, error: "private_address" });
	const mixed = siteDeps(key, {
		resolve: async () => [
			{ address: "93.184.216.34", family: 4 },
			{ address: "127.0.0.1", family: 4 },
		],
	});
	assert.deepEqual(await run("https://blog.example.com", mixed.deps), { ok: false, error: "private_address" });
	const literal = siteDeps(key, {
		resolve: async () => {
			throw new Error("a literal IP is never resolved");
		},
	});
	for (const u of ["https://10.0.0.1", "https://169.254.169.254", "https://[::1]", "https://[fc00::1]", "https://127.0.0.1"]) {
		assert.deepEqual(await run(u, literal.deps), { ok: false, error: "private_address" }, u);
	}
	const loopbackName = siteDeps(key, { resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
	assert.deepEqual(await run("https://localhost", loopbackName.deps), { ok: false, error: "private_address" });
	assert.deepEqual(await run("http://localhost:8080", loopbackName.deps), { ok: false, error: "not_https" });
	assert.deepEqual(await run("http://blog.example.com", priv.deps), { ok: false, error: "not_https" });
	assert.deepEqual(await run("https://blog.example.com:8080", priv.deps), { ok: false, error: "port_not_allowed" });
	assert.deepEqual(await run("https://user:pass@blog.example.com", priv.deps), { ok: false, error: "credentials_in_url" });
	const noDns = siteDeps(key, {
		resolve: async () => {
			throw new Error("ENOTFOUND");
		},
	});
	assert.deepEqual(await run("https://blog.example.com", noDns.deps), { ok: false, error: "dns_failed" });
	const empty = siteDeps(key, { resolve: async () => [] });
	assert.deepEqual(await run("https://blog.example.com", empty.deps), { ok: false, error: "dns_failed" });
	for (const d of [priv, v6, mixed, literal, loopbackName, noDns, empty]) assert.equal(d.calls.length, 0);
	// Without a nonce from the plugin, nobody is asked at all.
	const ok = siteDeps(key);
	for (const nonce of [undefined, "", "short", "x".repeat(200), "bad nonce with spaces!!"]) {
		assert.deepEqual(await runSiteProof(ok.deps, { app: WORDPRESS_HOST_APP, siteUrl: "https://blog.example.com", publicKey: key.publicB64, nonce }), {
			ok: false,
			error: "no_nonce",
		});
	}
	assert.equal(ok.calls.length, 0);
	// 8443 and local development loopback are allowed.
	assert.deepEqual(await run("https://blog.example.com:8443", siteDeps(key, { siteUrl: "https://blog.example.com:8443" }).deps), {
		ok: true,
		meta: {},
	});
	const dev = siteDeps(key, { siteUrl: "http://127.0.0.1:9400", allowLoopback: true });
	assert.deepEqual(await run("http://127.0.0.1:9400", dev.deps), { ok: true, meta: {} });
	assert.deepEqual([dev.calls[0].address, dev.calls[0].family], ["127.0.0.1", 4]);
});

test("proof: redirects, errors, oversized and slow answers fail", async () => {
	const key = keyPair();
	const run = (deps: SiteProofDeps) =>
		runSiteProof(deps, { app: WORDPRESS_HOST_APP, siteUrl: "https://blog.example.com", publicKey: key.publicB64, nonce: newNonce() });
	const status = (n: number) => siteDeps(key, { answer: () => ({ status: n, body: Buffer.from("{}") }) }).deps;
	for (const n of [301, 302, 307, 308]) assert.deepEqual(await run(status(n)), { ok: false, error: "redirect" });
	for (const n of [204, 401, 404, 500]) assert.deepEqual(await run(status(n)), { ok: false, error: "http_status" });
	const big = siteDeps(key, { answer: () => ({ status: 200, body: Buffer.alloc(PROOF_MAX_BYTES + 1, 0x20) }) });
	assert.deepEqual(await run(big.deps), { ok: false, error: "too_large" });
	const cut = siteDeps(key, { answer: () => ({ status: 200, body: Buffer.from("{}"), truncated: true }) });
	assert.deepEqual(await run(cut.deps), { ok: false, error: "too_large" });
	const throws = siteDeps(key, {
		answer: () => {
			throw new Error("ECONNRESET");
		},
	});
	assert.deepEqual(await run(throws.deps), { ok: false, error: "unreachable" });
	assert.deepEqual(await run(siteDeps(key, { answer: () => ({ status: 200, body: Buffer.from("<html>") }) }).deps), {
		ok: false,
		error: "bad_json",
	});

	assert.equal(PROOF_TIMEOUT_MS, 5000);
	let aborted = false;
	const slow = siteDeps(key, {
		timeoutMs: 50,
		answer: (req) =>
			new Promise<ProofFetchResponse>(() => {
				req.signal.addEventListener("abort", () => {
					aborted = true;
				});
			}),
	});
	const t0 = Date.now();
	assert.deepEqual(await run(slow.deps), { ok: false, error: "timeout" });
	assert.ok(Date.now() - t0 < 2000);
	assert.equal(aborted, true, "the transport is told to stop");
	const slowDns = siteDeps(key, { timeoutMs: 50, resolve: () => new Promise(() => {}) });
	assert.deepEqual(await run(slowDns.deps), { ok: false, error: "timeout" });
});

test("proof: wrong challenge, another key, another URL or another public key fail", async () => {
	const key = keyPair();
	const run = (deps: SiteProofDeps) =>
		runSiteProof(deps, { app: WORDPRESS_HOST_APP, siteUrl: "https://blog.example.com", publicKey: key.publicB64, nonce: newNonce() });
	assert.deepEqual(await run(siteDeps(key).deps), { ok: true, meta: {} });
	assert.deepEqual(await run(siteDeps(key, { challenge: () => "an-older-challenge-replayed" }).deps), {
		ok: false,
		error: "bad_signature",
	});
	assert.deepEqual(await run(siteDeps(key, { signWith: keyPair().privateKey }).deps), { ok: false, error: "bad_signature" });
	assert.deepEqual(await run(siteDeps(key, { siteUrl: "https://blog.example.com/other" }).deps), {
		ok: false,
		error: "site_url_mismatch",
	});
	const other = keyPair();
	assert.deepEqual(await run(siteDeps(key, { publicKey: other.publicB64, signWith: other.privateKey }).deps), {
		ok: false,
		error: "public_key_mismatch",
	});
	// Another spelling of the home URL is fine; the signature is over the normalised one.
	assert.deepEqual(
		await run(
			siteDeps(key, {
				answer: (req) => {
					const c = req.url.searchParams.get("c") ?? "";
					const sig = signB64url(key.privateKey, proofMessage(c, "https://blog.example.com", key.publicB64));
					return {
						status: 200,
						body: Buffer.from(JSON.stringify({ sig, public_key: key.publicB64, site_url: "https://Blog.Example.com/", blog_id: 2 })),
					};
				},
			}).deps,
		),
		{ ok: true, meta: { blogId: 2 } },
	);
});

test("the node transport connects to the vetted address only, follows no redirect and stops at the cap", async () => {
	const hits: string[] = [];
	const server = http.createServer((req, res) => {
		hits.push(`${req.headers.host} ${req.url}`);
		if (req.url?.startsWith("/redirect")) {
			res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
			res.end();
		} else if (req.url?.startsWith("/big")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(Buffer.alloc(64 * 1024, 0x20));
		} else {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	try {
		const call = (path: string) =>
			nodeProofTransport({
				// The name does not resolve anywhere: only the pinned address can be reached.
				url: new URL(`http://pinned-host.invalid:${port}${path}`),
				address: "127.0.0.1",
				family: 4,
				signal: new AbortController().signal,
				maxBytes: 1024,
			});
		const ok = await call("/?rest_route=%2Faction-editor%2Fv1%2Fproof&c=x&n=y");
		assert.equal(ok.status, 200);
		assert.equal(Buffer.from(ok.body).toString(), '{"ok":true}');
		assert.equal(hits[0], `pinned-host.invalid:${port} /?rest_route=%2Faction-editor%2Fv1%2Fproof&c=x&n=y`);
		const redirect = await call("/redirect");
		assert.equal(redirect.status, 302);
		assert.equal(hits.length, 2, "the redirect was not followed");
		const big = await call("/big");
		assert.equal(big.truncated, true);
	} finally {
		server.close();
	}
});
