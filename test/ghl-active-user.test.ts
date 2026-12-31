/**
 * POST /api/ghl/set-active-user writes a session cookie, so the account id in its body is
 * never enough (lib/ghl/active-user.ts): the request needs the sign-in popup's grant for that
 * account, a session it already has for it, or HighLevel's own encrypted payload, and with
 * the last the account must be one that was signed in inside the subaccount HighLevel names
 * (test/ghl-sso-hardening.test.ts). An id or a location anyone could type opens nothing.
 */
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";

process.env.GHL_SHARED_SECRET ||= "active-user-test-secret";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** What HighLevel sends its embedded page: OpenSSL "Salted__" AES-256-CBC of the context, in base64. */
function highLevelPayload(context: Record<string, unknown>, secret = process.env.GHL_SHARED_SECRET as string): string {
	const salt = randomBytes(8);
	let material: Buffer = Buffer.alloc(0);
	let last: Buffer = Buffer.alloc(0);
	while (material.length < 48) {
		last = createHash("md5").update(Buffer.concat([last, Buffer.from(secret, "utf8"), salt])).digest();
		material = Buffer.concat([material, last]);
	}
	const cipher = createCipheriv("aes-256-cbc", material.subarray(0, 32), material.subarray(32, 48));
	const body = Buffer.concat([cipher.update(JSON.stringify(context), "utf8"), cipher.final()]);
	return Buffer.concat([Buffer.from("Salted__", "utf8"), salt, body]).toString("base64");
}

test("an account id, with or without a location anyone could type, is not proof", async () => {
	const { activeUserProof } = await import("../lib/ghl/active-user");
	assert.equal(activeUserProof({ userId: "u1" }), null);
	assert.equal(activeUserProof({ userId: "u1", grant: "u1", sso: "loc-1", cookieValue: "u1" }), null);
	assert.equal(activeUserProof({ userId: "u1", grant: 7, sso: { activeLocation: "loc-1" } }), null);
});

test("the popup's grant proves the account it was signed for, for ten minutes, and no other", async () => {
	const { ACTIVE_USER_GRANT_TTL_MS, activeUserProof, signActiveUserGrant } = await import("../lib/ghl/active-user");
	const { readSessionCookie, signSessionCookie, signState } = await import("../lib/ghl/sso");
	const now = Date.now();
	const grant = signActiveUserGrant("u1", { now });
	assert.ok(grant);
	assert.deepEqual(activeUserProof({ userId: "u1", grant, now }), { kind: "grant", fromBox: false });
	assert.equal(activeUserProof({ userId: "u2", grant, now }), null, "another account");
	assert.equal(activeUserProof({ userId: "u1", grant, now: now + ACTIVE_USER_GRANT_TTL_MS + 1 }), null, "stale");
	assert.equal(activeUserProof({ userId: "u1", grant: `${grant.slice(0, -2)}xx`, now }), null, "forged");
	// Neither is the other: a grant is not a session cookie, and a session cookie is not a grant.
	assert.equal(readSessionCookie(grant), null);
	assert.equal(activeUserProof({ userId: "u1", grant: signSessionCookie("u1"), now }), null);
	// Nor is the workspace's own renewal grant.
	assert.equal(activeUserProof({ userId: "u1", grant: signState({ sessionCookieFor: "u1", exp: now + 60_000 }), now }), null);
	assert.equal(signActiveUserGrant(""), null);
});

test("a session the request already has proves that account only", async () => {
	const { activeUserProof } = await import("../lib/ghl/active-user");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	assert.deepEqual(activeUserProof({ userId: "u1", cookieValue: signSessionCookie("u1") }), { kind: "session", fromBox: false });
	assert.equal(activeUserProof({ userId: "u2", cookieValue: signSessionCookie("u1") }), null);
});

test("HighLevel's payload names the subaccount; what the body says about it is never read", async () => {
	const { activeUserProof } = await import("../lib/ghl/active-user");
	assert.deepEqual(activeUserProof({ userId: "u1", sso: highLevelPayload({ companyId: "co-1", activeLocation: "loc-1" }) }), {
		kind: "highlevel",
		companyId: "co-1",
		locationId: "loc-1",
		hlUserId: null,
		fromBox: false,
	});
	assert.deepEqual(activeUserProof({ userId: "u1", sso: highLevelPayload({ companyId: "co-1" }) }), {
		kind: "highlevel",
		companyId: "co-1",
		locationId: null,
		hlUserId: null,
		fromBox: false,
	});
	// The HighLevel user the payload names comes along (kept with the link; see subaccount-links.ts).
	assert.equal(
		(activeUserProof({ userId: "u1", sso: highLevelPayload({ userId: "hl-7", activeLocation: "loc-1" }) }) as { hlUserId?: unknown }).hlUserId,
		"hl-7",
	);
	assert.equal(activeUserProof({ userId: "u1", sso: highLevelPayload({ userName: "x" }) }), null, "names no subaccount");
	// A HighLevel user of one location is never in the agency's own view: a payload of theirs without a location names nothing.
	const place = (context: Record<string, unknown>) => {
		const proof = activeUserProof({ userId: "u1", sso: highLevelPayload({ companyId: "co-1", ...context }) });
		return proof?.kind === "highlevel" ? [proof.companyId, proof.locationId] : proof;
	};
	assert.deepEqual([place({ type: "account" }), place({ type: "agency" }), place({ type: "AGENCY" }), place({ type: "account", activeLocation: "loc-1" })], [null, ["co-1", null], ["co-1", null], ["co-1", "loc-1"]]);
	assert.equal(activeUserProof({ userId: "u1", sso: highLevelPayload({ activeLocation: "loc-1" }, "someone-else") }), null, "not HighLevel's");
	assert.equal(activeUserProof({ userId: "u1", sso: "bG9jLTE=" }), null, "not a payload");
});

test("a worker box's session stays a box's through every proof", async () => {
	const { activeUserProof, signActiveUserGrant } = await import("../lib/ghl/active-user");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const box = signSessionCookie("u1", { fromBox: true });
	assert.equal(activeUserProof({ userId: "u1", cookieValue: box })?.fromBox, true);
	assert.equal(activeUserProof({ userId: "u1", grant: signActiveUserGrant("u1", { fromBox: true }) })?.fromBox, true);
	assert.equal(activeUserProof({ userId: "u1", grant: signActiveUserGrant("u1"), cookieValue: box })?.fromBox, true);
	assert.equal(
		activeUserProof({ userId: "u2", sso: highLevelPayload({ activeLocation: "loc-1" }), cookieValue: box })?.fromBox,
		true,
	);
});

test("the route: no proof is a 403 before the database is asked, and the body's subaccount is not read", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/set-active-user/route");
	const post = (body: unknown) =>
		POST(
			new AppRequest("https://app.test/api/ghl/set-active-user", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);

	// What used to sign a session for any account: an id and a location that matches nothing.
	const open = await post({ userId: "u1", locationId: "made-up" });
	assert.equal(open.status, 403);
	assert.deepEqual(await open.json(), { error: "proof_required" });
	assert.equal(open.headers.get("set-cookie"), null);
	assert.equal((await post({ userId: "u1", companyId: "made-up" })).status, 403);
	assert.equal((await post({ userId: "u1" })).status, 403);
	assert.equal((await post({})).status, 400);
	assert.equal((await post({ userId: 7 })).status, 400);

	const src = read("app/api/ghl/set-active-user/route.ts");
	assert.doesNotMatch(src, /body\.(locationId|companyId)/);
	assert.match(src, /if \(!proof\) \{\s*return Response\.json\(\{ error: "proof_required" \}, \{ status: 403 \}\);/);
});

test("the route: the popup's grant writes the cookie for that account", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/set-active-user/route");
	const { signActiveUserGrant } = await import("../lib/ghl/active-user");
	const { readSessionCookie, sessionCookieIsFromBox } = await import("../lib/ghl/sso");
	const res = await POST(
		new AppRequest("https://app.test/api/ghl/set-active-user", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ userId: "u1", grant: signActiveUserGrant("u1") }),
		}),
	);
	assert.equal(res.status, 200);
	const setCookie = res.headers.get("set-cookie") ?? "";
	assert.match(setCookie, /Partitioned/);
	const value = /ae_session=([^;]+)/.exec(setCookie)?.[1];
	assert.equal(readSessionCookie(value), "u1");
	assert.equal(sessionCookieIsFromBox(value), false);
});

test("the popup hands its grant only to a window of this site, and the page only listens to one", () => {
	const popup = read("app/(embeds)/ext/signed-in/route.ts");
	// A box's session, or another short one, keeps its mark and its end through the grant.
	assert.match(popup, /signActiveUserGrant\(session\.userId, \{ fromBox: session\.from === "box", sessionExp: sessionExpToKeep\(session\) \}\)/);
	assert.match(popup, /window\.opener\.postMessage\([^\n]*, window\.location\.origin\);/);
	assert.doesNotMatch(popup, /postMessage\([^\n]*"\*"\)/);

	const page = read("app/(embeds)/ext/settings/page.tsx");
	assert.match(page, /if \(event\.origin !== window\.location\.origin\) return;\s*if \(event\.data\?\.type !== "account-link-result"\) return;/);
	assert.match(page, /\.\.\.\(grant \? \{ grant \} : \{\}\)/);
	assert.equal(page.match(/\.\.\.\(ghlSsoPayload \? \{ sso: ghlSsoPayload \} : \{\}\)/g)?.length, 2);
	assert.match(page, /refusal = body\?\.error === "proof_required" \? "proof" : "unlinked";/);
});

test("an account's settings data: an id in the address is not enough, and another account's session is not either", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/page-context/route");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const get = (query: string, headers: Record<string, string> = {}) =>
		GET(new AppRequest(`https://app.test/api/ghl/page-context?${query}`, { headers }));

	for (const res of [
		await get("userId=u1"),
		await get("userId=u1&locationId=made-up"),
		await get("userId=u1&companyId=made-up"),
		await get("userId=u1", { cookie: `ae_session=${signSessionCookie("u2")}` }),
		await get("userId=u1", { "x-ghl-sso": "bG9jLTE=", "x-ae-active-user-grant": "u1" }),
	]) {
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: "proof_required" });
	}

	const src = read("app/api/ghl/page-context/route.ts");
	// The refusal comes before the database is opened or anything about the account is read.
	assert.ok(src.indexOf('{ error: "proof_required" }') < src.indexOf("getServiceSupabase()"));
	// HighLevel's proof names the subaccount, and then a subaccount with no connection is "not linked" (test/ghl-sso-hardening.test.ts).
	assert.match(src, /if \(proof\?\.kind === "highlevel"\) \{\s*companyId = proof\.companyId;\s*locationId = proof\.locationId;/);
});

test("the linked-accounts list: a location id anyone could type gets nothing", async (t) => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/connected-users/route");
	const get = (query: string, headers: Record<string, string> = {}) =>
		GET(new AppRequest(`https://app.test/api/ghl/connected-users?${query}`, { headers }));
	// What is asked is there; who sees which accounts of it is in test/ghl-sso-hardening.test.ts.
	process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
	const db = fakeTables({
		ghl_connections: [{ id: "conn-1", company_id: "co-1", user_id: null, user_type: "Company", access_token: "at" }],
		ghl_locations: [{ id: "row-1", connection_id: "conn-1", location_id: "loc-1", user_id: "u1", is_active: true, created_at: "2026-01-01" }],
		ghl_connection_users: [{ id: "l1", connection_id: "conn-1", user_id: "u1", created_at: "2026-01-01" }],
		users: [{ id: "u1", name: "One", email: "one@x.test" }],
	});
	const real = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = real;
	});
	let asked = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		asked++;
		return fakeRest(db, new Request(input, init));
	}) as typeof fetch;

	for (const res of [
		await get("locationId=loc-1"),
		await get("companyId=co-1&userId=u1"),
		await get("locationId=loc-1", { "x-ghl-sso": "bG9jLTE=" }),
		await get("locationId=loc-1", { "x-ghl-sso": highLevelPayload({ activeLocation: "loc-1" }, "someone-else") }),
	]) {
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: "proof_required" });
	}
	assert.equal((await get("")).status, 400);
	// The account id in the address marks a row; it is never what lets the list out.
	assert.equal((await get("locationId=loc-1&userId=u1")).status, 403);
	assert.equal(asked, 0, "refused before the database is asked");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const res = await get("locationId=loc-1&userId=someone", { cookie: `ae_session=${signSessionCookie("u1")}` });
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { users: [{ userId: "u1", name: "One", email: "one@x.test", linkedAt: "2026-01-01", isSelf: false, pickable: false }] });
});

test("a subaccount we hold no connection for has no linked accounts", () => {
	const src = read("lib/ghl/subaccount-links.ts");
	assert.match(src, /if \(connectionIds\.length === 0\) return false;/);
	// HighLevel's word alone needs more than a link to the company (test/ghl-sso-hardening.test.ts).
	assert.match(read("app/api/ghl/set-active-user/route.ts"), /await pickableFromSubaccount\(userId, proof\.companyId, proof\.locationId\)/);
	assert.match(src, /if \(!here \|\| here\.length === 0\) return false;/);
});

test("the settings page sends its proof in headers, and reloads the list when HighLevel answers", () => {
	const page = read("app/(embeds)/ext/settings/page.tsx");
	assert.match(page, /if \(ghlSsoPayloadRef\.current\) headers\["x-ghl-sso"\] = ghlSsoPayloadRef\.current;/);
	assert.match(page, /if \(params\.grant\) headers\["x-ae-active-user-grant"\] = params\.grant;/);
	assert.match(page, /headers: ghlSsoPayload \? \{ "x-ghl-sso": ghlSsoPayload \} : \{\},/);
	assert.match(page, /\}, \[currentUserId, ghlCompanyId, ghlLocationId, ghlSsoPayload\]\);/);
	const { HIGHLEVEL_SSO_HEADER, ACTIVE_USER_GRANT_HEADER } = { HIGHLEVEL_SSO_HEADER: "x-ghl-sso", ACTIVE_USER_GRANT_HEADER: "x-ae-active-user-grant" };
	const lib = read("lib/ghl/active-user.ts");
	assert.ok(lib.includes(`HIGHLEVEL_SSO_HEADER = "${HIGHLEVEL_SSO_HEADER}"`) && lib.includes(`ACTIVE_USER_GRANT_HEADER = "${ACTIVE_USER_GRANT_HEADER}"`));
});
