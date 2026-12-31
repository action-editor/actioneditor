/**
 * HighLevel's SSO payload is AES-256-CBC with no integrity check (its format, not ours), so it
 * can be altered and still decrypt. What stands between that and "become any account":
 *
 *  - the payload is read strictly, and every way of being wrong gets one answer
 *    (lib/ghl/sso.ts): no padding oracle, no decryption read back, no second `companyId`;
 *  - bad payloads are limited per caller (lib/ghl/sso-attempts.ts);
 *  - the payload alone opens only accounts that were signed in inside the very location it
 *    names, not the whole agency's (lib/ghl/subaccount-links.ts), and the session it makes is
 *    a short one.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaHasRls, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";

const SECRET = "sso-hardening-test-secret";
process.env.GHL_SHARED_SECRET = SECRET;
process.env.PUBLIC_SUPABASE_URL = "https://fake-db.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
delete process.env.AE_SUPABASE_SERVICE_ROLE_KEY;
delete process.env.CLIENT_IP_HEADER;
delete process.env.VERCEL;

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function keyAndIv(salt: Buffer, secret = SECRET): { key: Buffer; iv: Buffer } {
	let material: Buffer = Buffer.alloc(0);
	let last: Buffer = Buffer.alloc(0);
	while (material.length < 48) {
		last = createHash("md5").update(Buffer.concat([last, Buffer.from(secret, "utf8"), salt])).digest();
		material = Buffer.concat([material, last]);
	}
	return { key: material.subarray(0, 32), iv: material.subarray(32, 48) };
}

/** OpenSSL "Salted__" AES-256-CBC of these bytes, in base64: HighLevel's format. */
function encryptBytes(plain: Buffer | string, secret = SECRET): string {
	const salt = randomBytes(8);
	const { key, iv } = keyAndIv(salt, secret);
	const cipher = createCipheriv("aes-256-cbc", key, iv);
	const body = Buffer.concat([cipher.update(plain), cipher.final()]);
	return Buffer.concat([Buffer.from("Salted__", "utf8"), salt, body]).toString("base64");
}

const highLevelPayload = (context: Record<string, unknown>, secret = SECRET) => encryptBytes(JSON.stringify(context), secret);

/** How the payload used to be read: whatever decrypts and parses. Shows a forgery is a real one. */
function lenientRead(payload: string): Record<string, unknown> | null {
	try {
		const raw = Buffer.from(payload, "base64");
		const { key, iv } = keyAndIv(raw.subarray(8, 16));
		const decipher = createDecipheriv("aes-256-cbc", key, iv);
		return JSON.parse(Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8"));
	} catch {
		return null;
	}
}

const REAL = {
	userId: "MKQJ7wOVVmNOMvrnKKKK",
	companyId: "GNb7aIv4rQFVb9iwNl5K",
	role: "admin",
	type: "agency",
	activeLocation: "yLKVZpNppIdYpah4RjNE",
	userName: "Zoë Ångström",
	email: "zoe@example.com",
};

/* ------------------------------------------------------------------ the fake database */

type Row = Record<string, unknown>;
const db: Record<string, Row[]> = {};
/** Tables the test did not set up read as empty, not as missing (for a route that reads many). */
let otherTablesEmpty = false;
function resetDb(tables: Record<string, Row[]> = {}) {
	for (const k of Object.keys(db)) delete db[k];
	Object.assign(db, tables);
}

/** Enough of PostgREST for these routes: eq / in filters, select, insert, upsert, delete. */
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
	if (url.host !== "fake-db.test") return realFetch(input, init);
	const table = url.pathname.replace("/rest/v1/", "");
	const rows = db[table] ?? (otherTablesEmpty ? [] : undefined);
	if (!rows) {
		return new Response(JSON.stringify({ code: "42P01", message: `relation "${table}" does not exist` }), { status: 404 });
	}
	const matches = (row: Row) =>
		[...url.searchParams].every(([column, filter]) => {
			if (filter.startsWith("eq.")) return String(row[column]) === filter.slice(3);
			if (filter.startsWith("in.(")) {
				const wanted = filter.slice(4, -1).split(",").map((v) => v.replace(/^"|"$/g, ""));
				return wanted.includes(String(row[column]));
			}
			return true;
		});
	const method = (init?.method ?? "GET").toUpperCase();
	if (method === "POST") {
		const body = JSON.parse(String(init?.body)) as Row | Row[];
		const unique = url.searchParams.get("on_conflict")?.split(",");
		const keep = new Headers(init?.headers).get("prefer")?.includes("ignore-duplicates");
		for (const row of Array.isArray(body) ? body : [body]) {
			const there = rows.find((r) => (unique ?? Object.keys(row)).every((k) => r[k] === row[k]));
			if (!there) rows.push({ id: `row-${rows.length}`, ...row });
			else if (!keep) Object.assign(there, row);
		}
		return new Response(null, { status: 201 });
	}
	if (method === "DELETE") {
		db[table] = rows.filter((r) => !matches(r));
		return new Response(null, { status: 204 });
	}
	const found = rows.filter(matches);
	const headers = { "content-type": "application/json", "content-range": `0-${found.length}/${found.length}` };
	if (method === "HEAD") return new Response(null, { status: 200, headers });
	return new Response(JSON.stringify(found), { status: 200, headers });
}) as typeof fetch;

/** One agency, two locations. u-a was signed in inside loc-a, u-b inside loc-b, u-co in the agency's view. */
function agency() {
	resetDb({
		ghl_connections: [{ id: "conn-1", company_id: "co-1" }],
		ghl_locations: [
			{ connection_id: "conn-1", location_id: "loc-a", location_name: "A" },
			{ connection_id: "conn-1", location_id: "loc-b", location_name: "B" },
		],
		ghl_connection_users: [
			{ id: "l1", connection_id: "conn-1", user_id: "u-a", created_at: "2026-01-01" },
			{ id: "l2", connection_id: "conn-1", user_id: "u-b", created_at: "2026-01-02" },
			{ id: "l3", connection_id: "conn-1", user_id: "u-co", created_at: "2026-01-03" },
		],
		ghl_subaccount_users: [
			{ id: "s1", company_id: "", location_id: "loc-a", user_id: "u-a", hl_user_id: "hl-1" },
			{ id: "s2", company_id: "", location_id: "loc-b", user_id: "u-b", hl_user_id: "hl-2" },
			{ id: "s3", company_id: "co-1", location_id: "", user_id: "u-co", hl_user_id: "hl-3" },
		],
		users: [
			{ id: "u-a", name: "A", email: "a@x.test" },
			{ id: "u-b", name: "B", email: "b@x.test" },
			{ id: "u-co", name: "Co", email: "co@x.test" },
		],
		ghl_workflow_backends: [],
	});
}

/* ------------------------------------------------------------------ reading the payload */

test("a real payload reads, and only the fields we use come back", async () => {
	const { decryptSsoPayload, verifyGhlSso } = await import("../lib/ghl/sso");
	assert.deepEqual(decryptSsoPayload(highLevelPayload(REAL), SECRET), REAL);
	// Whatever else HighLevel adds is accepted and dropped; null and "" are "not there".
	assert.deepEqual(
		verifyGhlSso(highLevelPayload({ ...REAL, activeLocation: null, email: "", isAgencyOwner: true, whitelabel: { domain: "x" } })),
		{ userId: REAL.userId, companyId: REAL.companyId, role: "admin", type: "agency", userName: REAL.userName },
	);
	assert.deepEqual(verifyGhlSso(highLevelPayload({ companyId: "co-1" })), { companyId: "co-1" });
});

test("every bad payload fails the same way: nothing tells padding from JSON from a bad field", async () => {
	const { decryptSsoPayload, verifyGhlSso } = await import("../lib/ghl/sso");
	const good = highLevelPayload(REAL);
	const raw = Buffer.from(good, "base64");
	const flipped = Buffer.from(raw);
	flipped[flipped.length - 1] ^= 0x01;
	const bad: Record<string, string> = {
		"wrong key": highLevelPayload(REAL, "someone-else"),
		"bad padding": flipped.toString("base64"),
		"not base64": "not base64!",
		"no header": Buffer.alloc(48, 7).toString("base64"),
		"too short": raw.subarray(0, 16).toString("base64"),
		"not whole blocks": raw.subarray(0, raw.length - 3).toString("base64"),
		"too long": "A".repeat(9000),
		"not JSON": encryptBytes("hello there, not json at all"),
		"an array": encryptBytes(JSON.stringify([REAL])),
		"a string": encryptBytes(JSON.stringify("co-1")),
		"company twice": encryptBytes(`{"companyId":"co-1","userName":"x","companyId":"co-2"}`),
		"company twice, one escaped": encryptBytes(`{"companyId":"co-1","comp\\u0061nyId":"co-2"}`),
		"location twice": encryptBytes(`{"activeLocation":"loc-1","activeLocation":"loc-2"}`),
		"id with other characters": highLevelPayload({ ...REAL, companyId: "co 1é" }),
		"id too long": highLevelPayload({ ...REAL, activeLocation: "a".repeat(65) }),
		"id not a string": highLevelPayload({ ...REAL, userId: 7 }),
		"id an object": highLevelPayload({ ...REAL, companyId: { $ne: "" } }),
		"role not a word": highLevelPayload({ ...REAL, role: "admin\u0000" }),
		"type not a string": highLevelPayload({ ...REAL, type: ["agency"] }),
		"name not a string": highLevelPayload({ ...REAL, userName: { a: 1 } }),
		"name too long": highLevelPayload({ ...REAL, userName: "n".repeat(321) }),
		// Bytes that are not UTF-8, inside a string: what an altered block decrypts to.
		"not UTF-8": encryptBytes(
			Buffer.concat([Buffer.from(`{"companyId":"co-1","userName":"`), Buffer.from([0xff, 0xfe, 0xc0, 0x80]), Buffer.from(`"}`)]),
		),
	};
	const messages = new Set<string>();
	for (const [what, payload] of Object.entries(bad)) {
		assert.equal(verifyGhlSso(payload), null, what);
		try {
			decryptSsoPayload(payload, SECRET);
			assert.fail(`${what}: read`);
		} catch (err) {
			messages.add((err as Error).message);
		}
	}
	assert.deepEqual([...messages], ["Invalid SSO payload"]);
	// A key twice inside something nested is HighLevel's business, not a second companyId.
	assert.deepEqual(verifyGhlSso(encryptBytes(`{"companyId":"co-1","extra":[{"companyId":"a"},{"companyId":"b"}]}`)), {
		companyId: "co-1",
	});
	// A name may hold anything a name holds.
	assert.equal(verifyGhlSso(highLevelPayload({ companyId: "co-1", userName: 'Ann "Q" \\ {,} 李' }))?.userName, 'Ann "Q" \\ {,} 李');
});

test("the known forgery: a second companyId spliced into one's own payload is refused every time", async () => {
	const { verifyGhlSso } = await import("../lib/ghl/sso");
	const victim = "VictimCompanyId00000";
	// The forger is a real HighLevel user of their own agency, with a name they chose: padding,
	// then all but the first letter of the victim's id, lined up on a cipher block.
	const own = (pad: number) => ({
		userId: "AttackerUserId000000",
		companyId: "AttackerCompany00000",
		role: "admin",
		type: "agency",
		userName: "P".repeat(pad) + victim.slice(1),
		email: "a@b.co",
	});
	let pad = 32;
	while (JSON.stringify(own(pad)).indexOf(victim.slice(1)) % 16 !== 0) pad++;
	const plain = Buffer.from(JSON.stringify(own(pad)));
	const block = plain.indexOf(victim.slice(1)) / 16;
	// Rewrite the block before it to close the name and open a companyId, by altering the
	// ciphertext block before that one (which then decrypts to 16 random bytes inside the name).
	const wanted = Buffer.from(`","companyId":"${victim[0]}`);
	assert.equal(wanted.length, 16);

	let lenientHits = 0;
	for (let i = 0; i < 300; i++) {
		const raw = Buffer.from(encryptBytes(plain), "base64");
		const at = 16 + (block - 2) * 16; // ciphertext block `block - 2`, after the 16-byte header
		for (let b = 0; b < 16; b++) raw[at + b] ^= plain[(block - 1) * 16 + b] ^ wanted[b];
		const forged = raw.toString("base64");
		if (lenientRead(forged)?.companyId === victim) lenientHits++;
		assert.equal(verifyGhlSso(forged), null);
	}
	// About one try in ten used to pass as the victim's company.
	assert.ok(lenientHits > 5, `the forgery is a real one (${lenientHits} of 300 read as the victim's)`);
});

test("an altered block almost never survives: random bytes are not UTF-8", async () => {
	const { verifyGhlSso } = await import("../lib/ghl/sso");
	// Alter one ciphertext block that sits inside the name; the block after it changes in a
	// way the forger controls, the block itself becomes random bytes.
	const plain = Buffer.from(JSON.stringify({ companyId: "co-1", userName: "N".repeat(80), email: "a@b.co" }));
	let lenient = 0;
	let strict = 0;
	for (let i = 0; i < 400; i++) {
		const raw = Buffer.from(encryptBytes(plain), "base64");
		raw[16 + 3 * 16 + 5] ^= 0x01;
		const altered = raw.toString("base64");
		if (lenientRead(altered)) lenient++;
		if (verifyGhlSso(altered)) strict++;
	}
	assert.ok(lenient > 10, `read loosely, an altered payload passes often (${lenient} of 400)`);
	// Measured at about 3 in a million; 400 tries passing even once would be a bug.
	assert.equal(strict, 0);
});

/* ------------------------------------------------------------------ the decrypt route */

test("POST /api/ghl/sso: one answer for every failure, and only the two ids for a real payload", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/sso/route");
	const { resetSsoAttempts } = await import("../lib/ghl/sso-attempts");
	resetSsoAttempts();
	const post = (body: string) =>
		POST(new AppRequest("https://app.test/api/ghl/sso", { method: "POST", headers: { "content-type": "application/json" }, body }));

	const good = highLevelPayload(REAL);
	const flipped = Buffer.from(good, "base64");
	flipped[flipped.length - 1] ^= 0x01;
	const answers = new Set<string>();
	for (const body of [
		"not json",
		"{}",
		JSON.stringify({ payload: "" }),
		JSON.stringify({ payload: 7 }),
		JSON.stringify({ payload: "bG9jLTE=" }),
		JSON.stringify({ payload: flipped.toString("base64") }),
		JSON.stringify({ payload: highLevelPayload(REAL, "someone-else") }),
		JSON.stringify({ payload: encryptBytes("not json") }),
		JSON.stringify({ payload: encryptBytes(`{"companyId":"co-1","companyId":"co-2"}`) }),
		JSON.stringify({ payload: highLevelPayload({ ...REAL, companyId: "né" }) }),
	]) {
		const res = await post(body);
		answers.add(`${res.status} ${await res.text()}`);
	}
	assert.deepEqual([...answers], ['400 {"error":"invalid_payload"}']);

	const res = await post(JSON.stringify({ payload: good }));
	assert.equal(res.status, 200);
	// Never the name, the email, the role or the HighLevel user: text from the payload read
	// back is how an altered block's decryption used to leak.
	assert.deepEqual(await res.json(), { companyId: REAL.companyId, activeLocation: REAL.activeLocation });
	assert.deepEqual(await (await post(JSON.stringify({ payload: highLevelPayload({ companyId: "co-1", userName: "x" }) }))).json(), {
		companyId: "co-1",
	});

	const src = read("app/api/ghl/sso/route.ts");
	assert.doesNotMatch(src, /decryptSsoPayload\(|Response\.json\((decrypted|context)\)|console\./);
	// The settings page reads only those two from the answer.
	const page = read("app/(embeds)/ext/settings/page.tsx");
	assert.match(page, /if \(sso\.companyId\) setGhlCompanyId/);
	assert.match(page, /if \(sso\.activeLocation\) \{/);
	assert.doesNotMatch(page, /sso\.(userId|userName|email|role|type)\b/);
	// The payload never runs out, so it is never put in an address (the sign-in popup's).
	assert.doesNotMatch(page, /params\.set\("sso"/);
});

test("bad payloads are limited per address; a real page is never the one refused", async () => {
	const { SSO_FAILURES_MAX, SSO_FAILURES_WINDOW_MS, resetSsoAttempts, verifyGhlSsoFrom } = await import("../lib/ghl/sso-attempts");
	resetSsoAttempts();
	const from = (ip: string | null) => new Headers(ip ? { "x-forwarded-for": ip } : {});
	const good = highLevelPayload(REAL);
	const now = 1_800_000_000_000;

	for (let i = 0; i < SSO_FAILURES_MAX; i++) {
		assert.deepEqual(verifyGhlSsoFrom(good, from("203.0.113.9"), now)?.companyId, REAL.companyId, "good payloads never count");
		assert.equal(verifyGhlSsoFrom("bG9jLTE=", from("203.0.113.9"), now + i), null);
	}
	// Now even a real payload from that address is refused, with the same null.
	assert.equal(verifyGhlSsoFrom(good, from("203.0.113.9"), now + 60_000), null);
	// Refused tries are not counted, so it ends with the window.
	for (let i = 0; i < 50; i++) verifyGhlSsoFrom("bG9jLTE=", from("203.0.113.9"), now + 120_000);
	assert.equal(verifyGhlSsoFrom(good, from("203.0.113.9"), now + SSO_FAILURES_WINDOW_MS - 1), null);
	assert.equal(verifyGhlSsoFrom(good, from("203.0.113.9"), now + SSO_FAILURES_WINDOW_MS + 20)?.companyId, REAL.companyId);
	// Someone else is untouched, and a caller with no address is not counted at all.
	assert.equal(verifyGhlSsoFrom(good, from("203.0.113.10"), now + 60_000)?.companyId, REAL.companyId);
	for (let i = 0; i < 50; i++) verifyGhlSsoFrom("bG9jLTE=", from(null), now);
	assert.equal(verifyGhlSsoFrom(good, from(null), now)?.companyId, REAL.companyId);
	assert.equal(verifyGhlSsoFrom(null, from("203.0.113.11"), now), null);
	resetSsoAttempts();

	// Every route that takes the payload from a request reads it through the limit.
	for (const path of [
		"app/api/ghl/sso/route.ts",
		"app/api/keys/route.ts",
		"integrations/highlevel-workflows/routes/settings.ts",
		"app/api/ghl/auto-link/route.ts",
		"app/api/ghl/connected-users/route.ts",
		"app/api/ghl/page-context/route.ts",
		"app/api/ghl/set-active-user/route.ts",
	]) {
		const src = read(path);
		assert.doesNotMatch(src, /verifyGhlSso\(|decryptSsoPayload\(/, path);
		assert.doesNotMatch(src, /highLevelSubaccount\(request\.headers\.get\(HIGHLEVEL_SSO_HEADER\)\)/, path);
		assert.match(src, /verifyGhlSsoFrom\([^\n]*request\.headers\)|highLevelSubaccount\([^\n]*, request\.headers\)|headers: request\.headers,/, path);
	}
	assert.match(read("lib/ghl/active-user.ts"), /verifyGhlSsoFrom\(sso, headers\)/);
});

/* ------------------------------------------------------------------ what the payload opens */

test("a payload opens the accounts of the location it names, not the agency's", async () => {
	const { linkedToSubaccount, pickableFromSubaccount } = await import("../lib/ghl/subaccount-links");
	agency();
	// All three are linked to the company, which used to be enough from any of its locations.
	for (const user of ["u-a", "u-b", "u-co"]) assert.equal(await linkedToSubaccount(user, "co-1", "loc-a", "highlevel"), true);

	assert.equal(await pickableFromSubaccount("u-a", "co-1", "loc-a"), true);
	assert.equal(await pickableFromSubaccount("u-b", "co-1", "loc-a"), false, "another location's account");
	assert.equal(await pickableFromSubaccount("u-co", "co-1", "loc-a"), false, "the agency view's account");
	assert.equal(await pickableFromSubaccount("u-b", "co-1", "loc-b"), true);
	// The agency's own view (no location) opens only what was signed in from that view.
	assert.equal(await pickableFromSubaccount("u-co", "co-1", null), true);
	assert.equal(await pickableFromSubaccount("u-a", "co-1", null), false);
	assert.equal(await pickableFromSubaccount("u-a", null, null), false);
	assert.equal(await pickableFromSubaccount("", "co-1", "loc-a"), false);
	// Signed in there once, but disconnected since: no.
	db.ghl_connection_users = db.ghl_connection_users.filter((r) => r.user_id !== "u-a");
	assert.equal(await pickableFromSubaccount("u-a", "co-1", "loc-a"), false);
	// Before the table exists (the migration not applied yet), nothing is pickable: closed, not open.
	agency();
	delete db.ghl_subaccount_users;
	assert.equal(await pickableFromSubaccount("u-a", "co-1", "loc-a"), false);
});

test("set-active-user: HighLevel's word alone signs a short session, for that location's accounts only", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/set-active-user/route");
	const { HIGHLEVEL_SESSION_SECONDS, sessionExpToKeep, signActiveUserGrant } = await import("../lib/ghl/active-user");
	const { SESSION_COOKIE_MAX_AGE, readSessionCookiePayload, sessionCookieIsShortLived } = await import("../lib/ghl/sso");
	const { sessionCookieNeedsWrite } = await import("../lib/auth/first-party-session");
	agency();
	const post = (body: unknown) =>
		POST(
			new AppRequest("https://app.test/api/ghl/set-active-user", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
	const inLocA = highLevelPayload({ userId: "hl-9", companyId: "co-1", activeLocation: "loc-a", role: "user", type: "account" });
	const inAgency = highLevelPayload({ userId: "hl-9", companyId: "co-1", role: "admin", type: "agency" });

	for (const [userId, sso] of [
		["u-b", inLocA],
		["u-co", inLocA],
		["u-a", inAgency],
		["u-b", inAgency],
		["u-a", highLevelPayload({ companyId: "co-other", activeLocation: "loc-other" })],
	] as const) {
		const res = await post({ userId, sso });
		assert.equal(res.status, 403, `${userId}`);
		assert.deepEqual(await res.json(), { error: "Not linked" });
		assert.equal(res.headers.get("set-cookie"), null);
	}

	assert.ok(HIGHLEVEL_SESSION_SECONDS < SESSION_COOKIE_MAX_AGE);
	const res = await post({ userId: "u-a", sso: inLocA });
	assert.equal(res.status, 200);
	const setCookie = res.headers.get("set-cookie") ?? "";
	assert.match(setCookie, new RegExp(`Max-Age=${HIGHLEVEL_SESSION_SECONDS}\\b`));
	const value = /ae_session=([^;]+)/.exec(setCookie)?.[1];
	const session = readSessionCookiePayload(value);
	assert.equal(session?.userId, "u-a");
	assert.ok(session && sessionCookieIsShortLived(session));
	assert.ok(session && Math.abs(session.exp - Date.now() - HIGHLEVEL_SESSION_SECONDS * 1000) < 5000);
	// It is not renewed in the workspace, and trading it (a grant, this route again) keeps its end.
	assert.equal(sessionCookieNeedsWrite(value, "u-a", session.exp - 60_000), false);
	assert.equal(sessionExpToKeep(session), session.exp);
	const again = await POST(
		new AppRequest("https://app.test/api/ghl/set-active-user", {
			method: "POST",
			headers: { "content-type": "application/json", cookie: `ae_session=${value}` },
			body: JSON.stringify({ userId: "u-a" }),
		}),
	);
	const kept = readSessionCookiePayload(/ae_session=([^;]+)/.exec(again.headers.get("set-cookie") ?? "")?.[1]);
	assert.ok(kept && kept.exp <= session.exp);
	assert.equal((await post({ userId: "u-co", sso: inAgency })).status, 200);

	// A sign-in (the popup's grant) still writes a full session, wherever the account is linked.
	const full = await post({ userId: "u-b", grant: signActiveUserGrant("u-b"), sso: inLocA });
	assert.equal(full.status, 200);
	assert.match(full.headers.get("set-cookie") ?? "", new RegExp(`Max-Age=${SESSION_COOKIE_MAX_AGE}\\b`));

	const src = read("app/api/ghl/set-active-user/route.ts");
	assert.match(src, /await pickableFromSubaccount\(userId, proof\.companyId, proof\.locationId\)/);
	assert.doesNotMatch(src, /linkedToSubaccount/);
});

/** What the settings page's account list answers: the accounts in it, or the status of a refusal. */
async function connectedUsers(headers: Record<string, string>, query = "locationId=loc-a") {
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/connected-users/route");
	const res = await GET(new AppRequest(`https://app.test/api/ghl/connected-users?${query}`, { headers }));
	return res.status === 200 ? ((await res.json()) as { users: Array<{ userId: string; linkedAt: string; pickable: boolean }> }).users : res.status;
}

test("the picker lists for HighLevel's word only what that word could open", async () => {
	agency();
	const list = async (...asked: Parameters<typeof connectedUsers>) => {
		const users = await connectedUsers(...asked);
		return typeof users === "number" ? users : users.map((u) => u.userId);
	};
	assert.deepEqual(await list({ "x-ghl-sso": highLevelPayload({ companyId: "co-1", activeLocation: "loc-a" }) }), ["u-a"]);
	// The address's location is not what counts: HighLevel's is.
	assert.deepEqual(await list({ "x-ghl-sso": highLevelPayload({ companyId: "co-1", activeLocation: "loc-b" }) }), ["u-b"]);
	assert.deepEqual(await list({ "x-ghl-sso": highLevelPayload({ companyId: "co-1" }) }, "companyId=co-1"), ["u-co"]);
	// A location's own user has no agency view: a payload of theirs that names no location opens nothing.
	assert.equal(await list({ "x-ghl-sso": highLevelPayload({ companyId: "co-1", type: "account" }) }, "companyId=co-1"), 403);
});

test("the account list shows a location's own people and the agency's, never the agency's other clients", async () => {
	const { signSessionCookie } = await import("../lib/ghl/sso");
	agency();
	// "u-c" was linked at loc-b before the agency installed the app: on the connection that location had of its own.
	db.ghl_connections.push({ id: "conn-own", company_id: "loc:loc-b" });
	db.ghl_connection_users.push({ id: "l4", connection_id: "conn-own", user_id: "u-c", created_at: "2026-01-04" });
	db.users.push({ id: "u-c", name: "C", email: "c@x.test" });
	const seenBy = async (user: string, query: string, sso?: string) => {
		const users = await connectedUsers({ cookie: `ae_session=${signSessionCookie(user)}`, ...(sso ? { "x-ghl-sso": sso } : {}) }, query);
		return typeof users === "number" ? users : users.map((u) => (u.pickable ? `${u.userId} pickable` : u.userId));
	};
	for (const [user, query, seen] of [
		["u-a", "locationId=loc-a", ["u-a pickable", "u-co"]],
		["u-co", "locationId=loc-a", ["u-a pickable", "u-co"]],
		["u-b", "locationId=loc-a", 403],
		["u-c", "locationId=loc-a", 403],
		["u-b", "locationId=loc-b&companyId=co-1", ["u-b pickable", "u-co", "u-c"]],
		["u-c", "locationId=loc-b", ["u-b pickable", "u-co", "u-c"]],
		// The agency's own view: everybody, for the agency's people.
		["u-co", "companyId=co-1", ["u-a", "u-b", "u-co pickable", "u-c"]],
		["u-a", "companyId=co-1", 403],
		["u-c", "companyId=co-1", 403],
		// Nowhere: a place we hold nothing of, also beside one's own agency.
		["u-a", "locationId=loc-new", 403],
		["u-co", "locationId=loc-new&companyId=co-1", 403],
		["u-a", "companyId=co-other", 403],
	] as const) {
		assert.deepEqual(await seenBy(user, query), seen, `${user} ${query}`);
	}
	// Signed in, and HighLevel says where the page is: that place counts, and there the list is what its word opens unless the account belongs to it.
	const inLocB = highLevelPayload({ companyId: "co-1", activeLocation: "loc-b" });
	assert.deepEqual(await seenBy("u-a", "locationId=loc-a", inLocB), ["u-b pickable"]);
	assert.deepEqual(await seenBy("u-b", "locationId=loc-a", inLocB), ["u-b pickable", "u-co", "u-c"]);
	// Disconnected since: seen nowhere, and sees nothing.
	db.ghl_connection_users = db.ghl_connection_users.filter((l) => l.user_id !== "u-a");
	assert.deepEqual(await seenBy("u-co", "locationId=loc-a"), ["u-co"]);
	assert.equal(await seenBy("u-a", "locationId=loc-a"), 403);
	// The same for somebody of the agency, also when it is still noted that they were signed in in its view.
	db.ghl_connection_users = db.ghl_connection_users.filter((l) => l.user_id !== "u-co");
	for (const query of ["locationId=loc-b", "companyId=co-1"]) assert.equal(await seenBy("u-co", query), 403, query);
});

test("auto-link: an account that could not be noted as signed in there is not said to be linked", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/auto-link/route");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	agency();
	const post = () => POST(new AppRequest("https://app.test/api/ghl/auto-link", { method: "POST", headers: { cookie: `ae_session=${signSessionCookie("u-b")}`, "x-ghl-sso": highLevelPayload({ companyId: "co-1", activeLocation: "loc-a" }) } }));
	const notes = db.ghl_subaccount_users;
	delete db.ghl_subaccount_users;
	const refused = await post();
	assert.deepEqual([refused.status, await refused.json()], [500, { error: "link_failed" }]);
	db.ghl_subaccount_users = notes;
	assert.equal((await post()).status, 200);
});

test("being signed in inside a place is what makes an account pickable there", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST: autoLink } = await import("../app/api/ghl/auto-link/route");
	const { POST: disconnect } = await import("../app/api/ghl/disconnect-user/route");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const { pickableFromSubaccount, recordSubaccountUser } = await import("../lib/ghl/subaccount-links");
	agency();
	assert.equal(await pickableFromSubaccount("u-b", "co-1", "loc-a"), false);
	// u-b's own session, inside loc-a's frame (HighLevel's payload): linked there from now on.
	const res = await autoLink(
		new AppRequest("https://app.test/api/ghl/auto-link", {
			method: "POST",
			headers: {
				cookie: `ae_session=${signSessionCookie("u-b")}`,
				"x-ghl-sso": highLevelPayload({ userId: "hl-2", companyId: "co-1", activeLocation: "loc-a" }),
			},
		}),
	);
	assert.equal(res.status, 200);
	assert.deepEqual(
		db.ghl_subaccount_users.filter((r) => r.user_id === "u-b" && r.location_id === "loc-a").map((r) => [r.company_id, r.hl_user_id]),
		[["", "hl-2"]],
	);
	assert.equal(await pickableFromSubaccount("u-b", "co-1", "loc-a"), true);
	assert.equal(await pickableFromSubaccount("u-b", "co-1", null), false, "a location is not the agency view");
	// Recording twice adds nothing; a payload without a place records nothing.
	const before = db.ghl_subaccount_users.length;
	await recordSubaccountUser({ userId: "u-b", companyId: "co-1", locationId: "loc-a", hlUserId: "hl-2" });
	await recordSubaccountUser({ userId: "u-b", companyId: null, locationId: null });
	assert.equal(db.ghl_subaccount_users.length, before);

	// page-context does the same for an account that is already linked (auto-link is not called then).
	const page = read("app/api/ghl/page-context/route.ts");
	assert.match(
		page,
		/if \(proof && proof\.kind !== "highlevel" && !proof\.fromBox\) \{\s*const here = highLevelSubaccount\(request\.headers\.get\(HIGHLEVEL_SSO_HEADER\), request\.headers\);\s*if \(here && \(await linkedToSubaccount\(userId, here\.companyId, here\.locationId, "highlevel"\)\)\) \{\s*await recordSubaccountUser\(\{ userId, \.\.\.here \}\);/,
	);

	// Disconnecting takes the account off that location, and off no other (test/ghl-auto-link-proof.test.ts).
	const gone = await disconnect(
		new AppRequest("https://app.test/api/ghl/disconnect-user", {
			method: "POST",
			headers: { "content-type": "application/json", cookie: `ae_session=${signSessionCookie("u-a")}` },
			body: JSON.stringify({ userId: "u-b", locationId: "loc-a" }),
		}),
	);
	assert.equal(gone.status, 200);
	assert.deepEqual(db.ghl_subaccount_users.filter((r) => r.user_id === "u-b").map((r) => r.location_id), ["loc-b"]);
	assert.equal(db.ghl_subaccount_users.filter((r) => r.user_id === "u-a").length, 1);
	assert.deepEqual([await pickableFromSubaccount("u-b", "co-1", "loc-a"), await pickableFromSubaccount("u-b", "co-1", "loc-b")], [false, true]);
});

test("page-context: HighLevel's word alone does not show another location's account", async (t) => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/page-context/route");
	agency();
	db.ghl_location_activations = [];
	otherTablesEmpty = true;
	t.after(() => {
		otherTablesEmpty = false;
	});
	// Nor the agency's own account, which may use loc-a and was never signed in inside it.
	for (const user of ["u-b", "u-co"]) {
		const res = await GET(
			new AppRequest(`https://app.test/api/ghl/page-context?userId=${user}&locationId=loc-a`, {
				headers: { "x-ghl-sso": highLevelPayload({ companyId: "co-1", activeLocation: "loc-a" }) },
			}),
		);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { accountLinked: boolean; user?: unknown; templates?: unknown };
		assert.deepEqual([body.accountLinked, body.user, body.templates], [false, undefined, undefined], user);
	}
	// The account that was signed in inside loc-a is shown there.
	const own = await GET(
		new AppRequest("https://app.test/api/ghl/page-context?userId=u-a&locationId=loc-a", {
			headers: { "x-ghl-sso": highLevelPayload({ companyId: "co-1", activeLocation: "loc-a" }) },
		}),
	);
	assert.equal(((await own.json()) as { accountLinked: boolean }).accountLinked, true);
});

test("page-context: a client of an agency learns nothing about another client's location, unless HighLevel says they are in it", async (t) => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/page-context/route");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const { signActiveUserGrant } = await import("../lib/ghl/active-user");
	agency();
	otherTablesEmpty = true;
	t.after(() => {
		otherTablesEmpty = false;
	});
	const ask = async (query: string, headers: Record<string, string>) => {
		const res = await GET(new AppRequest(`https://app.test/api/ghl/page-context?${query}`, { headers }));
		return { status: res.status, ...((await res.json()) as { accountLinked?: boolean; locationName?: string | null; activation?: unknown; user?: unknown }) };
	};
	const as = (user: string) => ({ cookie: `ae_session=${signSessionCookie(user)}` });
	for (const user of ["u-a", "u-co"]) {
		const { status, locationName } = await ask("locationId=loc-a", as(user));
		assert.deepEqual([status, locationName], [200, "A"], user);
		assert.equal((await ask(`userId=${user}&locationId=loc-a`, as(user))).accountLinked, true, user);
	}
	assert.equal((await ask("locationId=loc-a", as("u-b"))).status, 403);
	// Their own data, asked for from there: signed in as themselves, or with what the sign-in window handed the page.
	for (const headers of [as("u-b"), { "x-ae-active-user-grant": String(signActiveUserGrant("u-b")) }]) {
		const { accountLinked, locationName, activation, user } = await ask("userId=u-b&locationId=loc-a&companyId=co-1", headers);
		assert.deepEqual([accountLinked, locationName, activation, user], [false, null, null, undefined]);
	}
	assert.deepEqual(db.ghl_subaccount_users.filter((r) => r.user_id === "u-b").map((r) => r.location_id), ["loc-b"], "an address is not a visit");
	// Signed in there inside HighLevel, they may use it from then on.
	const inside = { ...as("u-b"), "x-ghl-sso": highLevelPayload({ companyId: "co-1", activeLocation: "loc-a" }) };
	assert.equal((await ask("userId=u-b", inside)).accountLinked, true);
	assert.equal((await ask("locationId=loc-a", as("u-b"))).status, 200);
	// At a place nobody has connected here yet there is nothing to keep from them.
	assert.equal((await ask("userId=u-b&locationId=loc-new", as("u-b"))).accountLinked, true);
});

/* ------------------------------------------------- two ids side by side in an address */

/** The agency above beside another one. u-z is linked to that other one only. */
function twoAgencies() {
	agency();
	db.ghl_connections.push({ id: "conn-2", company_id: "co-2" });
	db.ghl_locations.push({ connection_id: "conn-2", location_id: "loc-z", location_name: "Z" });
	db.ghl_connection_users.push({ id: "l4", connection_id: "conn-2", user_id: "u-z", created_at: "2026-01-04" });
	db.users.push({ id: "u-z", name: "Z", email: "z@x.test" });
}

test("naming one's own company beside another agency's location, or one's own agency's, opens nothing there", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET: pageContext } = await import("../app/api/ghl/page-context/route");
	const { POST: disconnect } = await import("../app/api/ghl/disconnect-user/route");
	const { getInternalUserForGhl } = await import("../lib/ghl/shotstack-auth");
	const { requireGhlEditorSession } = await import("../lib/ghl/editor-session");
	const { createServerEntry } = await import("@tanstack/react-start/server");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	twoAgencies();
	const as = (user: string) => ({ cookie: `ae_session=${signSessionCookie(user)}` });
	const ask = (user: string, path: string) => new AppRequest(`https://app.test${path}`, { headers: as(user) });
	const mayUse = async (user: string, place: { locationId?: string; companyId?: string }) => (await getInternalUserForGhl(ask(user, "/"), place)).ok;

	const beside = "locationId=loc-a&companyId=co-2";
	assert.equal(await mayUse("u-z", { locationId: "loc-a", companyId: "co-2" }), false);
	assert.equal(await connectedUsers(as("u-z"), beside), 403);
	// Somebody of both agencies is shown with their link to the location's own.
	db.ghl_connection_users.push({ id: "l5", connection_id: "conn-2", user_id: "u-a", created_at: "2025-01-01" });
	const [shown] = (await connectedUsers(as("u-a"), beside)) as Array<{ userId: string; linkedAt: string }>;
	assert.deepEqual([shown.userId, shown.linkedAt], ["u-a", "2026-01-01"]);
	db.ghl_connection_users.pop();
	assert.equal((await pageContext(ask("u-z", `/api/ghl/page-context?${beside}`))).status, 403);
	/** What the pages with the editor in HighLevel say to somebody who opens them there. */
	const editor = async (user: string, place: { locationId?: string; companyId?: string }) => {
		const page = createServerEntry({ fetch: async () => Response.json(await requireGhlEditorSession(place)) });
		const session = await (await page.fetch(ask(user, "/ext/media"))).json();
		return session.ok ? session.internalUserId : session.reason;
	};
	assert.equal(await editor("u-z", { locationId: "loc-a", companyId: "co-2" }), "forbidden_location");
	assert.equal(await editor("u-b", { locationId: "loc-a", companyId: "co-1" }), "forbidden_location", "another client of the same agency");
	for (const user of ["u-a", "u-co"]) assert.notEqual(await editor(user, { locationId: "loc-a", companyId: "co-1" }), "forbidden_location");
	for (const companyId of ["co-1", undefined]) assert.notEqual(await editor("u-b", { locationId: "loc-new", companyId }), "forbidden_location", "nobody has connected it here");
	// Nor is anybody of that agency taken out of it.
	const out = (user: string, body: Row) =>
		disconnect(new AppRequest("https://app.test/api/ghl/disconnect-user", { method: "POST", headers: { "content-type": "application/json", ...as(user) }, body: JSON.stringify(body) }));
	for (const user of ["u-z", "u-b"]) for (const companyId of ["co-1", "co-2", undefined]) assert.equal((await out(user, { userId: "u-a", locationId: "loc-a", companyId })).status, 404, `${user} ${companyId}`);
	assert.equal(db.ghl_connection_users.length, 4);

	// The location's own people, with its company beside it, another one, or none; and not another client of its agency.
	for (const companyId of ["co-1", "co-2", undefined]) {
		assert.deepEqual([await mayUse("u-a", { locationId: "loc-a", companyId }), await mayUse("u-co", { locationId: "loc-a", companyId }), await mayUse("u-b", { locationId: "loc-a", companyId })], [true, true, false], String(companyId));
	}
	assert.equal(await mayUse("u-z", { companyId: "co-2" }), true);
	assert.equal(await mayUse("u-z", { companyId: "co-1" }), false);
	// A location we hold nothing for yet (just made in the agency): its company's people may open it.
	assert.equal(await mayUse("u-b", { locationId: "loc-new", companyId: "co-1" }), true);
	assert.equal(await mayUse("u-z", { locationId: "loc-new", companyId: "co-1" }), false);
	assert.equal(await mayUse("u-b", { locationId: "loc-new" }), false);
	assert.equal((await out("u-co", { userId: "u-a", locationId: "loc-a", companyId: "co-1" })).status, 200);
	assert.deepEqual(db.ghl_connection_users.map((r) => r.user_id), ["u-b", "u-co", "u-z"]);
});

test("a read that fails is not taken for a location nobody has connected", async () => {
	const { linkedToSubaccount } = await import("../lib/ghl/subaccount-links");
	twoAgencies();
	delete db.ghl_locations;
	await assert.rejects(linkedToSubaccount("u-z", "co-2", "loc-a", "address"), /could not be read/);
});

test("a location connected on its own before its agency was: HighLevel's word links its people there too", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST: autoLink } = await import("../app/api/ghl/auto-link/route");
	const { linkedToSubaccount } = await import("../lib/ghl/subaccount-links");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	twoAgencies();
	db.ghl_connections.push({ id: "conn-own", company_id: "loc:loc-c" });
	db.ghl_locations.push({ connection_id: "conn-own", location_id: "loc-c", location_name: "C" });
	const link = async (user: string, companyId: string, activeLocation: string) => {
		const res = await autoLink(new AppRequest("https://app.test/api/ghl/auto-link", {
			method: "POST",
			headers: { cookie: `ae_session=${signSessionCookie(user)}`, "x-ghl-sso": highLevelPayload({ userId: "hl", companyId, activeLocation }) },
		}));
		assert.equal(res.status, 200);
	};
	assert.equal(await linkedToSubaccount("u-a", "co-1", "loc-c", "address"), false, "an address alone does not say whose location it is");
	await link("u-a", "co-1", "loc-c");
	assert.equal(await linkedToSubaccount("u-a", "co-1", "loc-c", "address"), true);
	// Never to another company's connection, which holds that company's other locations as well.
	await link("u-b", "co-1", "loc-z");
	assert.deepEqual(db.ghl_connection_users.filter((r) => r.connection_id === "conn-2").map((r) => r.user_id), ["u-z"]);
});

test("the table keeps a location's rows apart from an agency view's, for the server only", () => {
	const sql = schemaTableStatements("ghl_subaccount_users");
	assert.match(sql, /CHECK \(\(\("company_id" = ''::"text"\) <> \("location_id" = ''::"text"\)\)\)/);
	assert.match(sql, /UNIQUE \("company_id", "location_id", "user_id", "hl_user_id"\)/);
	assert.ok(schemaHasRls("ghl_subaccount_users"));
	assert.doesNotMatch(sql, /CREATE POLICY/);
	assert.equal(schemaPrivileges("ghl_subaccount_users"), 'GRANT ALL ON TABLE "public"."ghl_subaccount_users" TO "service_role";');
});
