import assert from "node:assert/strict";
import { createHmac, type KeyObject, randomBytes, sign, timingSafeEqual } from "node:crypto";
import { test } from "node:test";
import { processLaunch } from "../integrations/hosts/launch";
import type { LaunchTokenPayload } from "../integrations/hosts/launch-token";
import {
	confirmLink,
	exchangeLinkCode,
	LINK_BOUND_TICKET_TTL_MS,
	LINK_CODE_TTL_MS,
	type LinkDeps,
	listMyLinks,
	listSiteLinks,
	prepareLinkConfirm,
	startLink,
	unlinkBySiteOwner,
	unlinkByUser,
} from "../integrations/hosts/link";
import { createMemoryHostLinkStore } from "../integrations/hosts/link-store";
import { disconnectHost } from "../integrations/hosts/connections";
import { createMemoryHostStore } from "../integrations/hosts/store";
import { connectAs, fakeWordpress, keyPair } from "./host-test-site";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ALICE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BOB = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUD = "https://www.actioneditor.com";
const NOW_MS = Date.parse("2026-11-17T12:00:00Z");
const NOW = Math.floor(NOW_MS / 1000);

// Ticket signing as signState/verifyState do it, with a test key.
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

type Mint = Partial<LaunchTokenPayload> & { iss: string; name?: string; purpose?: "launch" | "link" };

function mint(privateKey: KeyObject, over: Mint): string {
	const p = {
		app: "wordpress",
		url: "https://blog.example.com",
		sub: "7",
		role: "author",
		caps: ["actioneditor_use"],
		tier: "own",
		aud: AUD,
		iat: NOW,
		exp: NOW + 120,
		jti: randomBytes(18).toString("base64url"),
		...over,
	};
	const body = Buffer.from(JSON.stringify(p)).toString("base64url");
	return `${body}.${sign(null, Buffer.from(body, "ascii"), privateKey).toString("base64url")}`;
}

async function setup(mode = "site_plus_own") {
	const store = createMemoryHostStore();
	const links = createMemoryHostLinkStore(store);
	const k = keyPair();
	const res = await connectAs(store, fakeWordpress(), {
		userId: OWNER,
		siteUrl: "https://blog.example.com",
		key: k,
		body: { name: "My Blog", account_mode: mode },
		now: NOW_MS,
	});
	if (!res.ok || !res.value.verified) throw new Error("connect failed");
	const deps: LinkDeps = { sites: store, links };
	const site = res.value.site;
	const linkToken = (over: Partial<Mint> = {}) => mint(k.privateKey, { iss: site.id, purpose: "link", name: "Ann Author", ...over });
	const launchToken = (over: Partial<Mint> = {}) => mint(k.privateKey, { iss: site.id, ...over });
	/** wp-admin form: `value.ticket` is what lands in this browser's ae_host_link cookie. */
	const start = async (token: string, nowMs = NOW_MS) => {
		const r = await startLink(deps, { token, audiences: [AUD], nowMs, sign: signT, handoff: "cookie" });
		if (!r.ok) return r;
		assert.equal(r.value.handoff.kind, "cookie");
		return { ok: true as const, value: { ...r.value, ticket: r.value.handoff.kind === "cookie" ? r.value.handoff.cookie : "" } };
	};
	/** Editor JSON: `value.code` is the handoff code. */
	const startCode = async (token: string, nowMs = NOW_MS) => {
		const r = await startLink(deps, { token, audiences: [AUD], nowMs, sign: signT, handoff: "code" });
		if (!r.ok) throw new Error(`startCode: ${r.error}`);
		if (r.value.handoff.kind !== "code") throw new Error("not a code");
		return { ...r.value, code: r.value.handoff.code, codeExpiresAt: r.value.handoff.expiresAt };
	};
	const exchange = (code: unknown, nowMs = NOW_MS) => exchangeLinkCode(deps, { code, nowMs, sign: signT, verify: verifyT });
	const prepare = (cookie: unknown, userId: string, nowMs = NOW_MS) =>
		prepareLinkConfirm(deps, { linkCookie: cookie, userId, nowMs, sign: signT, verify: verifyT });
	const confirm = (
		cookie: unknown,
		confirmTicket: string | null,
		userId: string,
		decision = "approve",
		nowMs = NOW_MS,
		typedSite: unknown = "blog.example.com",
	) => confirmLink(deps, { linkCookie: cookie, confirmTicket, userId, decision, typedSite, nowMs, verify: verifyT });
	const launch = (over: Partial<Mint> = {}) =>
		processLaunch(store, { token: launchToken({ tier: "own", ...over }), audiences: [AUD], nowMs: NOW_MS });
	/** Start → page → approve, for `userId`. */
	async function linkAs(userId: string, over: Partial<Mint> = {}) {
		const s = await start(linkToken(over));
		assert.equal(s.ok, true, JSON.stringify(s));
		if (!s.ok) throw new Error("start");
		const page = await prepare(s.value.ticket, userId);
		if (!page.ok) throw new Error(`prepare: ${page.error}`);
		return { start: s.value, page: page.value, result: await confirm(s.value.ticket, page.value.confirmTicket, userId) };
	}
	return { store, links, deps, site, k, linkToken, launchToken, start, startCode, exchange, prepare, confirm, launch, linkAs };
}

test("a launch token cannot start a link, and a link token cannot launch", async () => {
	const t = await setup();
	const s = await t.start(t.launchToken());
	assert.equal(s.ok, false);
	if (!s.ok) assert.equal(s.error, "wrong_purpose");
	const explicitLaunch = await t.start(t.launchToken({ purpose: "launch" }));
	assert.equal(!explicitLaunch.ok && explicitLaunch.error, "wrong_purpose");

	const l = await processLaunch(t.store, { token: t.linkToken(), audiences: [AUD], nowMs: NOW_MS });
	assert.equal(l.ok, false);
	if (!l.ok) assert.equal(l.error, "wrong_purpose");
	// An unknown purpose is not a token at all.
	const odd = await t.start(t.linkToken({ purpose: "admin" as "link" }));
	assert.equal(!odd.ok && odd.error, "malformed");
});

test("replayed, expired and forged link tokens are refused", async () => {
	const t = await setup();
	const token = t.linkToken();
	assert.equal((await t.start(token)).ok, true);
	const again = await t.start(token);
	assert.equal(!again.ok && again.error, "replayed");

	const old = await t.start(t.linkToken({ iat: NOW - 400, exp: NOW - 200 }));
	assert.equal(!old.ok && old.error, "expired");

	const attacker = keyPair();
	const forged = await t.start(mint(attacker.privateKey, { iss: t.site.id, purpose: "link" }));
	assert.equal(!forged.ok && forged.error, "bad_signature");

	// Edited payload under a real signature (sub swapped to another WordPress user).
	const [, sig] = t.linkToken().split(".");
	const edited = `${Buffer.from(JSON.stringify({ app: "wordpress", iss: t.site.id, url: "https://blog.example.com", sub: "1", role: "administrator", caps: [], tier: "own", purpose: "link", aud: AUD, iat: NOW, exp: NOW + 60, jti: "x".repeat(20) })).toString("base64url")}.${sig}`;
	const e = await t.start(edited);
	assert.equal(!e.ok && e.error, "bad_signature");

	const visitor = await t.start(t.linkToken({ sub: "0" }));
	assert.equal(!visitor.ok && visitor.error, "visitor_cannot_link");
});

test("a confirmed link makes the next launch tier own; nothing links before confirm", async () => {
	const t = await setup();
	const s = await t.start(t.linkToken());
	if (!s.ok) throw new Error("start");
	assert.equal(s.value.hostUser.name, "Ann Author");
	assert.equal(s.value.site.url, "https://blog.example.com");
	// Not linked by start, nor by showing the page.
	const page = await t.prepare(s.value.ticket, ALICE);
	if (!page.ok) throw new Error("prepare");
	assert.equal(page.value.alreadyLinked, false);
	assert.equal(page.value.replacesOtherAccount, false);
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId ?? null, null);

	const cancelled = await t.confirm(s.value.ticket, page.value.confirmTicket, ALICE, "cancel");
	assert.equal(cancelled.ok && cancelled.value.status, "cancelled");
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId ?? null, null);

	const done = await t.confirm(s.value.ticket, page.value.confirmTicket, ALICE);
	assert.equal(done.ok && done.value.status, "linked");
	const row = await t.links.getHostUser(t.site.id, "7");
	assert.equal(row?.userId, ALICE);
	assert.equal(row?.linkedAt, NOW_MS);

	const l = await t.launch();
	assert.equal(l.ok && l.value.tier, "own");
	assert.equal(l.ok && l.value.linkedUserId, ALICE);

	// The same request cannot be confirmed twice.
	const twice = await t.confirm(s.value.ticket, page.value.confirmTicket, ALICE);
	assert.equal(!twice.ok && twice.error, "already_used");

	// Seen from the account: one link.
	const mine = await listMyLinks(t.deps, ALICE);
	assert.equal(mine.length, 1);
	assert.equal(mine[0].externalId, "https://blog.example.com");
	assert.equal(mine[0].hostUserName, "Ann Author");
	assert.equal(mine[0].ownAllowed, true);
});

test("a ticket made for account A cannot be confirmed by account B", async () => {
	const t = await setup();
	const s = await t.start(t.linkToken());
	if (!s.ok) throw new Error("start");
	const pageA = await t.prepare(s.value.ticket, ALICE);
	if (!pageA.ok) throw new Error("prepare");
	const asBob = await t.confirm(s.value.ticket, pageA.value.confirmTicket, BOB);
	assert.equal(!asBob.ok && asBob.error, "wrong_account");
	// Without any confirm ticket, or with one made for another start ticket.
	assert.equal((await t.confirm(s.value.ticket, null, ALICE)).ok, false);
	const s2 = await t.start(t.linkToken({ sub: "8" }));
	if (!s2.ok) throw new Error("start2");
	const mixed = await t.confirm(s2.value.ticket, pageA.value.confirmTicket, ALICE);
	assert.equal(!mixed.ok && mixed.error, "invalid_ticket");
	// A tampered start ticket.
	const tampered = `${s.value.ticket.slice(0, -2)}xx`;
	assert.equal((await t.prepare(tampered, ALICE)).ok, false);
	// Expired tickets.
	const late = await t.confirm(s.value.ticket, pageA.value.confirmTicket, ALICE, "approve", NOW_MS + 11 * 60 * 1000);
	assert.equal(!late.ok && late.error, "invalid_ticket");
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId ?? null, null);
});

test("account mode site refuses linking; site_plus_own and own allow it", async () => {
	const t = await setup("site");
	const s = await t.start(t.linkToken());
	assert.equal(!s.ok && s.error, "linking_disabled");
	for (const mode of ["site_plus_own", "own"]) {
		const u = await setup(mode);
		const r = await u.linkAs(ALICE);
		assert.equal(r.result.ok, true, mode);
	}
	// Mode switched to "site" between start and confirm.
	const u = await setup("own");
	const st = await u.start(u.linkToken());
	if (!st.ok) throw new Error("start");
	const page = await u.prepare(st.value.ticket, ALICE);
	if (!page.ok) throw new Error("prepare");
	await u.store.updateConnection(u.site.id, { accountMode: "site" });
	const c = await u.confirm(st.value.ticket, page.value.confirmTicket, ALICE);
	assert.equal(!c.ok && c.error, "linking_disabled");
});

test("relinking to another account replaces the link only after an explicit confirm", async () => {
	const t = await setup();
	await t.linkAs(ALICE);
	const s = await t.start(t.linkToken());
	if (!s.ok) throw new Error("start");
	const page = await t.prepare(s.value.ticket, BOB);
	if (!page.ok) throw new Error("prepare");
	assert.equal(page.value.replacesOtherAccount, true);
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId, ALICE);
	const no = await t.confirm(s.value.ticket, page.value.confirmTicket, BOB, "cancel");
	assert.equal(no.ok && no.value.status, "cancelled");
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId, ALICE);
	const yes = await t.confirm(s.value.ticket, page.value.confirmTicket, BOB);
	assert.equal(yes.ok && yes.value.replaced, true);
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId, BOB);

	// A page shown while ALICE was linked cannot overwrite a link that changed since.
	const s2 = await t.start(t.linkToken());
	if (!s2.ok) throw new Error("start2");
	const stale = await t.prepare(s2.value.ticket, ALICE);
	if (!stale.ok) throw new Error("prepare2");
	await unlinkByUser(t.deps, { userId: BOB, connectionId: t.site.id, hostUserId: "7" });
	const c = await t.confirm(s2.value.ticket, stale.value.confirmTicket, ALICE);
	assert.equal(!c.ok && c.error, "link_changed");

	// Already linked to this account: nothing to confirm.
	await t.linkAs(ALICE);
	const s3 = await t.start(t.linkToken());
	if (!s3.ok) throw new Error("start3");
	const same = await t.prepare(s3.value.ticket, ALICE);
	assert.equal(same.ok && same.value.alreadyLinked, true);
	assert.equal(same.ok && same.value.confirmTicket, null);
});

test("an account may be linked from many WordPress users; each WordPress user has one account", async () => {
	const t = await setup();
	await t.linkAs(ALICE, { sub: "7" });
	await t.linkAs(ALICE, { sub: "9", name: "Second" });
	assert.equal((await listMyLinks(t.deps, ALICE)).length, 2);
	await t.linkAs(BOB, { sub: "9" });
	assert.equal((await listMyLinks(t.deps, ALICE)).length, 1);
	assert.equal((await listMyLinks(t.deps, BOB)).length, 1);
});

test("linking to the site owner's account needs actioneditor_manage", async () => {
	const t = await setup();
	const s = await t.start(t.linkToken());
	if (!s.ok) throw new Error("start");
	const page = await t.prepare(s.value.ticket, OWNER);
	assert.equal(!page.ok && page.error, "owner_account_needs_manage");
	const admin = await t.linkAs(OWNER, { sub: "1", role: "administrator", caps: ["actioneditor_use", "actioneditor_manage"] });
	assert.equal(admin.result.ok, true);
});

test("unlink by the account and by the site owner drop the next launch to free", async () => {
	const t = await setup();
	await t.linkAs(ALICE);
	// Someone else cannot remove ALICE's link.
	const notMine = await unlinkByUser(t.deps, { userId: BOB, connectionId: t.site.id, hostUserId: "7" });
	assert.equal(!notMine.ok && notMine.status, 404);
	const bad = await unlinkByUser(t.deps, { userId: ALICE, connectionId: t.site.id, hostUserId: "a b" });
	assert.equal(!bad.ok && bad.status, 400);
	const mine = await unlinkByUser(t.deps, { userId: ALICE, connectionId: t.site.id, hostUserId: "7" });
	assert.equal(mine.ok, true);
	const l1 = await t.launch();
	assert.equal(l1.ok && l1.value.tier, "free");
	assert.equal(l1.ok && l1.value.linkedUserId, null);

	await t.linkAs(ALICE);
	const listed = await listSiteLinks(t.deps, { ownerUserId: OWNER, connectionId: t.site.id });
	assert.equal(listed.ok && listed.value.links.length, 1);
	if (listed.ok) {
		assert.equal(listed.value.links[0].hostUserId, "7");
		assert.equal("userId" in listed.value.links[0], false);
	}
	const byOwner = await unlinkBySiteOwner(t.deps, { ownerUserId: OWNER, connectionId: t.site.id, hostUserId: "7" });
	assert.equal(byOwner.ok, true);
	const l2 = await t.launch();
	assert.equal(l2.ok && l2.value.tier, "free");
	const empty = await listSiteLinks(t.deps, { ownerUserId: OWNER, connectionId: t.site.id });
	assert.equal(empty.ok && empty.value.links.length, 0);
});

test("a non-owner cannot list or remove a site's links", async () => {
	const t = await setup();
	await t.linkAs(ALICE);
	const list = await listSiteLinks(t.deps, { ownerUserId: ALICE, connectionId: t.site.id });
	assert.equal(!list.ok && list.status, 404);
	const del = await unlinkBySiteOwner(t.deps, { ownerUserId: BOB, connectionId: t.site.id, hostUserId: "7" });
	assert.equal(!del.ok && del.status, 404);
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId, ALICE);
});

test("site revocation stops linking and tier own at the next launch", async () => {
	const t = await setup();
	await t.linkAs(ALICE);
	const s = await t.start(t.linkToken({ sub: "8" }));
	if (!s.ok) throw new Error("start");
	const page = await t.prepare(s.value.ticket, BOB);
	if (!page.ok) throw new Error("prepare");
	await disconnectHost(t.store, { userId: OWNER, connectionId: t.site.id, now: NOW_MS });
	const c = await t.confirm(s.value.ticket, page.value.confirmTicket, BOB);
	assert.equal(!c.ok && c.error, "site_revoked");
	const again = await t.start(t.linkToken());
	assert.equal(!again.ok && again.error, "site_revoked");
	const l = await t.launch();
	assert.equal(!l.ok && l.error, "site_revoked");
	const mine = await listMyLinks(t.deps, ALICE);
	assert.equal(mine[0].siteRevoked, true);
});

// ── Browser binding (2026-11-17): nothing that can confirm a link sits in a URL. ──

/** The old URL start ticket, as start used to sign it (kind wp_link_start). */
function oldUrlTicket(connectionId: string) {
	return signT({ k: "wp_link_start", s: connectionId, w: "7", r: "author", n: "Ann", m: false, j: "old-jti", exp: NOW_MS + 15 * 60 * 1000 });
}

test("the old /host/link?t= start ticket no longer opens or confirms anything", async () => {
	const t = await setup();
	const old = oldUrlTicket(t.site.id);
	const page = await t.prepare(old, ALICE);
	assert.equal(!page.ok && page.error, "invalid_ticket");
	// Even with a confirm ticket made for it.
	const forgedConfirm = signT({ k: "wp_link_confirm", u: ALICE, t: "x", p: null, exp: NOW_MS + 60_000 });
	const c = await t.confirm(old, forgedConfirm, ALICE);
	assert.equal(!c.ok && c.error, "invalid_ticket");
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId ?? null, null);
});

test("without this browser's cookie nothing can be shown or confirmed", async () => {
	const t = await setup();
	const s = await t.start(t.linkToken());
	if (!s.ok) throw new Error("start");
	const pageA = await t.prepare(s.value.ticket, ALICE);
	if (!pageA.ok) throw new Error("prepare");
	// Browser B has no cookie: the page refuses, and the confirm ticket alone (say,
	// copied out of A's page) does nothing.
	for (const none of [null, undefined, ""]) {
		assert.equal((await t.prepare(none, BOB)).ok, false);
		const c = await t.confirm(none, pageA.value.confirmTicket, ALICE);
		assert.equal(!c.ok && c.error, "invalid_ticket");
	}
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId ?? null, null);
});

test("a page and confirm ticket from browser A fail with browser B's own cookie", async () => {
	const t = await setup();
	const a = await t.start(t.linkToken());
	const b = await t.start(t.linkToken());
	if (!a.ok || !b.ok) throw new Error("start");
	const pageA = await t.prepare(a.value.ticket, ALICE);
	if (!pageA.ok) throw new Error("prepare");
	// B is signed in as the same account and holds a cookie for the same WordPress user.
	const crossed = await t.confirm(b.value.ticket, pageA.value.confirmTicket, ALICE);
	assert.equal(!crossed.ok && crossed.error, "invalid_ticket");
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId ?? null, null);
	// A itself still can.
	const ok = await t.confirm(a.value.ticket, pageA.value.confirmTicket, ALICE);
	assert.equal(ok.ok && ok.value.status, "linked");
});

test("the editor's handoff code: once, within 60 s, and never usable as the cookie", async () => {
	const t = await setup();
	const s = await t.startCode(t.linkToken());
	assert.equal(s.codeExpiresAt, NOW_MS + LINK_CODE_TTL_MS);
	assert.equal(s.hostUser.name, "Ann Author");
	// The code is not a cookie: the page and confirm refuse it.
	assert.equal((await t.prepare(s.code, ALICE)).ok, false);
	const asCookie = await t.confirm(s.code, null, ALICE);
	assert.equal(!asCookie.ok && asCookie.error, "invalid_ticket");

	const ex = await t.exchange(s.code, NOW_MS + 5_000);
	if (!ex.ok) throw new Error(`exchange: ${ex.error}`);
	assert.equal(ex.value.expiresAt, NOW_MS + 5_000 + LINK_BOUND_TICKET_TTL_MS);
	// Reuse is refused, even right away.
	const again = await t.exchange(s.code, NOW_MS + 6_000);
	assert.equal(!again.ok && again.error, "code_used");

	// The cookie it gave links as usual.
	const page = await t.prepare(ex.value.cookie, ALICE);
	if (!page.ok) throw new Error("prepare");
	const done = await t.confirm(ex.value.cookie, page.value.confirmTicket, ALICE);
	assert.equal(done.ok && done.value.status, "linked");

	// Expired code; tampered code; a cookie or an old ticket offered as a code.
	const late = await t.startCode(t.linkToken());
	const lateEx = await t.exchange(late.code, NOW_MS + LINK_CODE_TTL_MS + 1);
	assert.equal(!lateEx.ok && lateEx.error, "invalid_code");
	const fresh = await t.startCode(t.linkToken());
	assert.equal(!(await t.exchange(`${fresh.code.slice(0, -2)}xx`)).ok, true);
	assert.equal(!(await t.exchange(ex.value.cookie)).ok, true);
	assert.equal(!(await t.exchange(oldUrlTicket(t.site.id))).ok, true);
	assert.equal(!(await t.exchange(null)).ok, true);
});

test("a code exchange re-checks the site", async () => {
	const t = await setup();
	const s = await t.startCode(t.linkToken());
	await t.store.updateConnection(t.site.id, { accountMode: "site" });
	const ex = await t.exchange(s.code);
	assert.equal(!ex.ok && ex.error, "linking_disabled");
});

test("the cookie expires after 10 minutes; the confirm ticket after 5", async () => {
	const t = await setup();
	const s = await t.start(t.linkToken());
	if (!s.ok) throw new Error("start");
	assert.equal(s.value.handoff.expiresAt, NOW_MS + LINK_BOUND_TICKET_TTL_MS);
	const late = await t.prepare(s.value.ticket, ALICE, NOW_MS + LINK_BOUND_TICKET_TTL_MS + 1);
	assert.equal(!late.ok && late.error, "invalid_ticket");
	const page = await t.prepare(s.value.ticket, ALICE);
	if (!page.ok) throw new Error("prepare");
	const slow = await t.confirm(s.value.ticket, page.value.confirmTicket, ALICE, "approve", NOW_MS + 5 * 60 * 1000 + 1);
	assert.equal(!slow.ok && slow.error, "invalid_ticket");
	// A page shown near the end never outlives the cookie.
	const nearEnd = await t.prepare(s.value.ticket, ALICE, NOW_MS + LINK_BOUND_TICKET_TTL_MS - 1000);
	if (!nearEnd.ok) throw new Error("prepare near end");
	const after = await t.confirm(s.value.ticket, nearEnd.value.confirmTicket, ALICE, "approve", NOW_MS + LINK_BOUND_TICKET_TTL_MS + 1);
	assert.equal(!after.ok && after.error, "invalid_ticket");
});

test("approving needs the site's host typed; cancel does not", async () => {
	const t = await setup();
	const s = await t.start(t.linkToken());
	if (!s.ok) throw new Error("start");
	const page = await t.prepare(s.value.ticket, ALICE);
	if (!page.ok) throw new Error("prepare");
	assert.equal(page.value.typeToConfirm, "blog.example.com");
	for (const typed of [null, "", "example.com", "blog.example.com.evil.test", "Link", "x".repeat(400)]) {
		const r = await t.confirm(s.value.ticket, page.value.confirmTicket, ALICE, "approve", NOW_MS, typed);
		assert.equal(!r.ok && r.error, "site_not_typed", String(typed));
	}
	assert.equal((await t.links.getHostUser(t.site.id, "7"))?.userId ?? null, null);
	const cancel = await t.confirm(s.value.ticket, page.value.confirmTicket, ALICE, "cancel", NOW_MS, "");
	assert.equal(cancel.ok && cancel.value.status, "cancelled");
	// A wrong guess does not use the request up: typing it right still links.
	const ok = await t.confirm(s.value.ticket, page.value.confirmTicket, ALICE, "approve", NOW_MS, " https://WWW.Blog.Example.com/ ");
	assert.equal(ok.ok && ok.value.status, "linked");
});

test("the cookie is HttpOnly, Lax, scoped to the two paths that read it; frames and fetches cannot start", async () => {
	const { linkCookieHeaders, clearLinkCookieHeaders, isTopLevelNavigation, LINK_COOKIE } = await import(
		"../integrations/hosts/link-http"
	);
	const set = linkCookieHeaders("abc.def", 600, true);
	assert.deepEqual(set, [
		`${LINK_COOKIE}=abc.def; Path=/host/link; Max-Age=600; HttpOnly; SameSite=Lax; Secure`,
		`${LINK_COOKIE}=abc.def; Path=/api/hosts/link/confirm; Max-Age=600; HttpOnly; SameSite=Lax; Secure`,
	]);
	assert.equal(linkCookieHeaders("abc", 600, false)[0].includes("Secure"), false);
	// Anything that is not a signed ticket is not written.
	assert.equal(linkCookieHeaders("a;b=c", 600, true)[0].startsWith(`${LINK_COOKIE}=;`), true);
	assert.equal(clearLinkCookieHeaders(true).every((c) => c.includes("Max-Age=0")), true);

	const h = (o: Record<string, string>) => new Headers(o);
	assert.equal(isTopLevelNavigation(h({})), true);
	assert.equal(isTopLevelNavigation(h({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" })), true);
	assert.equal(isTopLevelNavigation(h({ "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" })), false);
	assert.equal(isTopLevelNavigation(h({ "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" })), false);
});
