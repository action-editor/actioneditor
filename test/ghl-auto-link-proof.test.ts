/**
 * POST /api/ghl/auto-link adds the signed-in account to a HighLevel connection, which opens every
 * /api/ghl/* route that authorises on `ghl_connection_users`. A company or location id is not a
 * secret, so the subaccount must come from HighLevel's encrypted SSO payload, never from the body.
 * Next to it: locations/activate takes the account from the session, not the body, and
 * page-context tells nobody about a subaccount on its id alone.
 *
 * A location also has one account of its own (`ghl_locations.user_id`), which its workflows run
 * as: the first one HighLevel vouched for there. Being linked to an agency's connection does not
 * make an account that of the agency's other locations, nor let it connect them or use them
 * (./ghl-location-access.test.ts).
 */
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { workflowPoolId } from "../lib/fleet/workflow-stamp";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { callRoute } from "./helpers/route-call";

process.env.GHL_SHARED_SECRET ||= "auto-link-test-secret";
process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_CLIENT_ID = "app123-client";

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

test("auto-link: a location or company in the body links nothing", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/auto-link/route");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const cookie = `ae_session=${signSessionCookie("u1")}`;
	const post = (headers: Record<string, string>, body: unknown = {}) =>
		POST(
			new AppRequest("https://app.test/api/ghl/auto-link", {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify(body),
			}),
		);

	assert.equal((await post({}, { locationId: "loc-1" })).status, 401, "not signed in");
	for (const res of [
		await post({ cookie }, { locationId: "loc-1" }),
		await post({ cookie }, { companyId: "co-1", locationId: "loc-1" }),
		await post({ cookie, "x-ghl-sso": "bG9jLTE=" }, { locationId: "loc-1" }),
		await post({ cookie, "x-ghl-sso": highLevelPayload({ activeLocation: "loc-1" }, "someone-else") }),
		await post({ cookie, "x-ghl-sso": highLevelPayload({ userId: "hl-user" }) }),
	]) {
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: "proof_required" });
	}

	const src = read("app/api/ghl/auto-link/route.ts");
	// Ids come from HighLevel's payload only; the body is never read.
	assert.doesNotMatch(src, /request\.json\(/);
	assert.match(src, /highLevelSubaccount\(request\.headers\.get\(HIGHLEVEL_SSO_HEADER\), request\.headers\)/);
	assert.match(src, /companyId: vouched\.companyId,\s*locationId: vouched\.locationId,/);
	// It is the only caller of linkUserToGhl.
	assert.match(read("lib/ghl/link.ts"), /never ids a client sent/);
});

test("auto-link: the settings page sends HighLevel's payload, not ids from its address", () => {
	const page = read("app/(embeds)/ext/settings/page.tsx");
	const call = page.slice(page.indexOf('fetch("/api/ghl/auto-link"'));
	const options = call.slice(0, call.indexOf("});"));
	assert.match(options, /headers: \{ "x-ghl-sso": ghlSsoPayload \}/);
	assert.doesNotMatch(options, /body:/);
	assert.match(page, /if \(!ghlSsoPayload \|\| !unlinkedUserId\) return;/);
	assert.equal(page.match(/fetch\("\/api\/ghl\/auto-link"/g)?.length, 1);
});

test("locations/activate: the account is the session's, never the body's", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/locations/activate/route");
	const res = await POST(
		new AppRequest("https://app.test/api/ghl/locations/activate", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ userId: "u1", locationId: "loc-1", connectionId: "c1" }),
		}),
	);
	assert.equal(res.status, 401);

	const src = read("app/api/ghl/locations/activate/route.ts");
	assert.match(src, /const userId = readSessionCookie\(request\.cookies\.get\(SESSION_COOKIE\)\?\.value\);/);
	assert.doesNotMatch(src, /body\.userId|\{ userId, locationId, connectionId \} = body/);
	assert.match(src, /\.eq\("connection_id", connectionId\)\s*\.eq\("user_id", userId\)/);
	assert.doesNotMatch(read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"), /JSON\.stringify\(\{\s*userId,\s*locationId: loc\.id/);
});

test("page-context: a location id alone says nothing about the subaccount", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/page-context/route");
	const get = (query: string, headers: Record<string, string> = {}) =>
		GET(new AppRequest(`https://app.test/api/ghl/page-context?${query}`, { headers }));

	for (const res of [
		await get("locationId=loc-1"),
		await get("companyId=co-1"),
		await get("locationId=loc-1", { "x-ghl-sso": "bG9jLTE=" }),
		await get("locationId=loc-1", { "x-ghl-sso": highLevelPayload({ activeLocation: "loc-1" }, "someone-else") }),
	]) {
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: "proof_required" });
	}

	// What it says to somebody signed in: test/ghl-sso-hardening.test.ts.
});

/* ------------------------------------------------------------------ the account of a location */

type Row = Record<string, unknown>;
const inADay = () => new Date(Date.now() + 24 * 3600_000).toISOString();
/** The agency's own install. `user_id` is null after one from HighLevel's marketplace. */
const agencyConnection = (more: Row = {}) => ({ id: "conn-1", company_id: "co-1", user_id: null, user_type: "Company", access_token: "agency-at", refresh_token: "agency-rt", token_expires_at: inADay(), revoked_at: null, ...more });
const locationRow = (location_id: string, user_id: string | null, more: Row = {}) => ({ id: `row-${location_id}`, connection_id: "conn-1", location_id, location_name: location_id, user_id, access_token: "at-before", refresh_token: "rt-before", token_expires_at: inADay(), is_active: true, ...more });
const linked = (...users: string[]) => users.map((user_id) => ({ id: `link-${user_id}`, connection_id: "conn-1", user_id }));
/** Signed in inside this location, or with "" in the agency's own view. */
const signedInAt = (user_id: string, location_id: string) => ({ id: `${user_id}@${location_id}`, company_id: location_id ? "" : "co-1", location_id, user_id, hl_user_id: "" });

const realFetch = globalThis.fetch;
/**
 * Answers the Supabase client from these tables, and HighLevel for an agency with four locations. Returns the paths
 * HighLevel was asked. `unreadable`: a table whose reads fail. `together`: HighLevel gives no token before this many were asked for.
 */
function play(t: TestContext, db: FakeTables, { unreadable, together = 1 }: { unreadable?: string; together?: number } = {}): string[] {
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	const asked: string[] = [];
	const waiting: Array<() => void> = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname === `/rest/v1/${unreadable}`) return Response.json({ code: "42501", message: "permission denied" }, { status: 403 });
		if (url.host === "sb.test") return fakeRest(db, request);
		asked.push(url.pathname);
		if (url.pathname === "/locations/search") return Response.json({ locations: ["loc-1", "loc-2", "loc-3", "loc-4"].map((id) => ({ id, name: id })) });
		if (url.pathname === "/oauth/installedLocations") return Response.json({ locations: ["loc-1", "loc-2", "loc-4"].map((_id) => ({ _id, isInstalled: true })) });
		if (url.pathname === "/medias/files") return Response.json({ files: [{ id: `file-${url.searchParams.get("altId")}`, name: "clip.mp4", type: "file" }] });
		if (url.pathname !== "/oauth/locationToken") return Response.json({ accounts: [] });
		const { locationId } = (await request.json()) as { locationId: string };
		await new Promise<void>((answer) => {
			waiting.push(answer);
			if (waiting.length >= together) for (const go of waiting) go();
		});
		return Response.json({ access_token: `at-${locationId}`, refresh_token: `rt-${locationId}`, expires_in: 86_399 });
	}) as typeof fetch;
	return asked;
}

/** This account opens the app inside the location in HighLevel: linked by auto-link, or read by page-context when it was linked before. */
async function openAt(userId: string, locationId: string, route: "auto-link" | "page-context" = "auto-link"): Promise<void> {
	const headers = { "x-ghl-sso": highLevelPayload({ userId: "hl", companyId: "co-1", activeLocation: locationId }) };
	const { status } = route === "auto-link"
		? await callRoute((await import("../app/api/ghl/auto-link/route")).POST, "/api/ghl/auto-link", { userId, headers, method: "POST" })
		: await callRoute((await import("../app/api/ghl/page-context/route")).GET, `/api/ghl/page-context?userId=${userId}&locationId=${locationId}`, { userId, headers });
	assert.equal(status, 200);
}

/** The location as its workflows have it: the account they run as, and whose videos start them. */
async function workflowsOf(db: FakeTables, locationId: string) {
	const { loadLocationAccounts } = await import("../integrations/highlevel-workflows/store");
	return (await loadLocationAccounts(db.client, [locationId], { people: true })).get(locationId);
}
const runsAs = async (db: FakeTables, locationId: string) => (await workflowsOf(db, locationId))?.primaryUserId;

test("after an install from HighLevel's marketplace a location's workflows run as the first account signed in there", async (t) => {
	for (const connection of [agencyConnection(), agencyConnection({ user_type: "Location" })]) {
		const db = fakeTables({ ghl_connections: [connection], ghl_locations: [locationRow("loc-1", null), locationRow("loc-2", null), locationRow("loc-3", null)] });
		play(t, db);
		assert.equal(await runsAs(db, "loc-1"), null);
		await openAt("ana", "loc-1");
		await openAt("bob", "loc-1");
		// Linked to the agency by now, so the page does not call auto-link again.
		await openAt("ana", "loc-2", "page-context");
		assert.deepEqual([await runsAs(db, "loc-1"), await runsAs(db, "loc-2"), await runsAs(db, "loc-3")], ["ana", "ana", null], connection.user_type);
	}
});

test("a location whose workflows run already keeps the account they run as", async (t) => {
	const agencys = fakeTables({ ghl_connections: [agencyConnection({ user_id: "boss" })], ghl_locations: [locationRow("loc-1", null)] });
	play(t, agencys);
	await openAt("ana", "loc-1");
	// Its row goes on naming nobody, so that it follows the agency's own install.
	assert.deepEqual([await runsAs(agencys, "loc-1"), agencys.tables.ghl_locations[0].user_id], ["boss", null]);

	// The connection names the client whose install or visit made it: hers is loc-1, and no other location's workflows are hers.
	for (const connection of [agencyConnection({ user_id: "ana", access_token: "pending-link" }), agencyConnection({ user_id: "ana", user_type: "Location" })]) {
		const db = fakeTables({ ghl_connections: [connection], ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", null)] });
		play(t, db);
		const { primaryUserId, userIds } = (await workflowsOf(db, "loc-2")) ?? {};
		assert.deepEqual([primaryUserId, [...(userIds ?? [])]], [null, []], connection.user_type);
		await openAt("bob", "loc-1");
		await openAt("bob", "loc-2");
		assert.deepEqual([await runsAs(db, "loc-1"), await runsAs(db, "loc-2")], ["ana", "bob"], connection.user_type);
	}
});

test("before the database update has run, a location that names no account keeps the one its workflows ran as", async (t) => {
	const { giveLocationAccount } = await import("../lib/ghl/subaccount-links");
	const world = (links: Row[], connection: Row = {}) =>
		fakeTables({
			ghl_connections: [agencyConnection({ user_id: "ana", user_type: "Location", ...connection })],
			ghl_locations: ["loc-1", "loc-2", "loc-3"].map((id) => locationRow(id, null)),
			ghl_connection_users: links,
			ghl_subaccount_users: [signedInAt("ana", "loc-1")],
			ghl_workflow_runs: [{ id: "r1", location_id: "loc-2", user_id: "ana", kind: "action", status: "done" }, { id: "r2", location_id: "loc-3", user_id: "ana", kind: "action", status: "failed" }],
		});
	const accounts = async (db: FakeTables) => [await runsAs(db, "loc-1"), await runsAs(db, "loc-2"), await runsAs(db, "loc-3")];
	for (const connection of [{}, { user_type: "Company", access_token: "pending" }]) {
		const db = world(linked("ana"), connection);
		play(t, db);
		assert.deepEqual(await accounts(db), ["ana", "ana", null], "she was signed in at one, and steps of the other ran as her");
		for (const at of ["loc-1", "loc-2", "loc-3"]) await openAt("bob", at);
		assert.deepEqual(await accounts(db), ["ana", "ana", "bob"], "whoever opens the app there first does not take it from her");
		assert.deepEqual(db.tables.ghl_locations.map((l) => l.user_id), ["ana", "ana", "bob"]);
	}
	// Disconnected since: her steps from before do not make the location hers again.
	const left = world([]);
	play(t, left);
	assert.deepEqual(await accounts(left), [null, null, null]);
	// What cannot be read is not guessed, by a step or by a visit.
	const unread = world(linked("ana"));
	play(t, unread, { unreadable: "ghl_workflow_runs" });
	const { loadLocationAccounts } = await import("../integrations/highlevel-workflows/store");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	await assert.rejects(loadLocationAccounts(getServiceSupabase(), ["loc-2"]), /could not be read/);
	await giveLocationAccount("bob", "loc-2");
	assert.equal(unread.tables.ghl_locations[1].user_id, null);
});

test("a location that lost its account runs as the first of those signed in there who is still linked", async (t) => {
	// Its account was deleted, or it went to another company and came back. "bob" stands first in the table, and "ana" was
	// signed in before him. "gone" was there first and is linked no more, and "staff" was in the agency's own view.
	const world = (install: string | null = null) =>
		fakeTables({
			ghl_connections: [agencyConnection({ user_id: install })],
			ghl_locations: [locationRow("loc-1", null), locationRow("loc-2", null)],
			ghl_connection_users: linked("bob", "ana", "staff"),
			ghl_subaccount_users: [
				{ ...signedInAt("bob", "loc-1"), created_at: "2026-01-03T00:00:00Z" },
				{ ...signedInAt("ana", "loc-1"), created_at: "2026-01-02T00:00:00Z" },
				{ ...signedInAt("gone", "loc-1"), created_at: "2026-01-01T00:00:00Z" },
				{ ...signedInAt("staff", ""), created_at: "2026-01-01T00:00:00Z" },
			],
		});
	const db = world();
	play(t, db);
	assert.deepEqual([await runsAs(db, "loc-1"), await runsAs(db, "loc-2")], ["ana", null]);
	await openAt("bob", "loc-1", "page-context");
	assert.equal(db.tables.ghl_locations[0].user_id, "ana", "a visit writes down the one it runs as, and takes it from nobody");
	const agencys = world("boss");
	play(t, agencys);
	assert.equal(await runsAs(agencys, "loc-1"), "boss");
	const { loadLocationAccounts } = await import("../integrations/highlevel-workflows/store");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	for (const unreadable of ["ghl_subaccount_users", "ghl_connection_users"]) {
		play(t, world(), { unreadable });
		await assert.rejects(loadLocationAccounts(getServiceSupabase(), ["loc-1"]), /could not be read/, unreadable);
	}
});

test("two people open a location that is nobody's yet at the same moment: it goes to one of them, and stays theirs", async (t) => {
	const { giveLocationAccount } = await import("../lib/ghl/subaccount-links");
	const db = fakeTables({ ghl_connections: [agencyConnection()], ghl_locations: [locationRow("loc-1", null)] });
	play(t, db);
	const answer = globalThis.fetch;
	const waiting: Array<() => void> = [];
	const after: unknown[] = [];
	let written: Promise<unknown> = Promise.resolve();
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.method === "PATCH") {
			// One write after the other, as the database does them.
			const mine = written.then(async () => {
				const res = await answer(request);
				after.push(db.tables.ghl_locations[0].user_id);
				return res;
			});
			written = mine;
			return mine;
		}
		const res = await answer(request.clone());
		// Both have read that it is nobody's before either of them writes.
		if (new URL(request.url).pathname === "/rest/v1/ghl_connections") await new Promise<void>((go) => {
				if (waiting.push(go) === 2) for (const each of waiting) each();
			});
		return res;
	}) as typeof fetch;
	await Promise.all([giveLocationAccount("ana", "loc-1"), giveLocationAccount("bob", "loc-1")]);
	assert.equal(after.length, 2);
	assert.ok(after[0] && after[0] === after[1], String(after));
});

test("who a location's workflows run as is not guessed while its people or its connection cannot be read", async () => {
	const { loadLocationAccounts } = await import("../integrations/highlevel-workflows/store");
	const db = fakeTables({ ghl_connections: [agencyConnection({ user_id: "boss" })], ghl_locations: [locationRow("loc-1", null)], ghl_connection_users: linked("ana") });
	const unread = { data: null, error: { message: "canceling statement due to statement timeout" } };
	const failing: Record<string, unknown> = { then: (ok: (answer: unknown) => unknown) => Promise.resolve(unread).then(ok) };
	for (const step of ["select", "in", "order", "range"]) failing[step] = () => failing;
	for (const broken of ["ghl_connections", "ghl_connection_users", "ghl_subaccount_users"]) {
		const client = { from: (table: string) => (table === broken ? failing : db.client.from(table)) } as unknown as typeof db.client;
		await assert.rejects(loadLocationAccounts(client, ["loc-1"], { people: true }), /statement timeout/, broken);
	}
	assert.equal(await runsAs(db, "loc-1"), "boss");
});

/** `by` presses Disconnect beside `userId`. */
async function disconnects(by: string, userId: string, at: { locationId?: string; companyId?: string }): Promise<number> {
	const { POST } = await import("../app/api/ghl/disconnect-user/route");
	return (await callRoute(POST, "/api/ghl/disconnect-user", { userId: by, method: "POST", body: { userId, ...at } })).status;
}

test("a location's workflows run at once as the next account when theirs is disconnected there; the agency's other locations stay as they were", async (t) => {
	for (const [label, connection, after] of [
		["nobody's install", {}, "bob"],
		["her own", { user_type: "Location", user_id: "ana" }, "bob"],
		["another client's", { user_type: "Location", user_id: "cleo" }, "bob"],
		["the agency's", { user_id: "boss" }, "boss"],
	] as const) {
		const db = fakeTables({
			ghl_connections: [agencyConnection(connection)],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", "cleo"), locationRow("loc-3", "ana")],
			ghl_connection_users: linked("ana", "bob"),
			ghl_subaccount_users: [signedInAt("bob", "loc-1"), signedInAt("ana", "loc-1"), signedInAt("ana", "loc-3")],
		});
		play(t, db);
		assert.equal(await disconnects("bob", "ana", { locationId: "loc-1", companyId: "co-1" }), 200);
		// She keeps her link, which loc-3 needs, and was signed in there only.
		assert.deepEqual(db.tables.ghl_connection_users.map((l) => l.user_id), ["ana", "bob"], label);
		assert.deepEqual(db.tables.ghl_subaccount_users.map((s) => s.id), ["bob@loc-1", "ana@loc-3"], label);
		assert.deepEqual([await runsAs(db, "loc-1"), await runsAs(db, "loc-2"), await runsAs(db, "loc-3")], [after, "cleo", "ana"], label);
		// Her videos start the workflows of the location that is still hers, and no longer this one's.
		assert.deepEqual([(await workflowsOf(db, "loc-1"))?.userIds.has("ana"), (await workflowsOf(db, "loc-3"))?.userIds.has("ana")], [false, true], label);
	}
	// The next one signed in there gets it, and whoever disconnected themselves gets it back when they are the next.
	for (const next of ["bob", "ana"]) {
		const db = fakeTables({ ghl_connections: [agencyConnection()], ghl_locations: [locationRow("loc-1", "ana")], ghl_connection_users: linked("ana") });
		play(t, db);
		assert.equal(await disconnects("ana", "ana", { locationId: "loc-1" }), 200);
		assert.equal(await runsAs(db, "loc-1"), null);
		assert.deepEqual(db.tables.ghl_connection_users, [], "nothing of hers is left on the connection");
		await openAt(next, "loc-1");
		assert.equal(await runsAs(db, "loc-1"), next);
	}
});

test("somebody of the location or of its agency disconnects an account there, and nobody else but itself", async (t) => {
	for (const [by, at, does] of [
		["ana", { locationId: "loc-1" }, true],
		["bob", { locationId: "loc-1" }, true],
		["boss", { locationId: "loc-1" }, true],
		["staff", { locationId: "loc-1" }, true],
		["ana", { companyId: "co-1" }, true],
		["staff", { companyId: "co-1" }, true],
		["boss", { companyId: "co-1" }, true],
		// A client of the same agency, who is on its connection too, by either address; and somebody signed in here only.
		["cleo", { locationId: "loc-1" }, false],
		["cleo", { locationId: "loc-1", companyId: "co-1" }, false],
		["cleo", { locationId: "loc-new", companyId: "co-1" }, false],
		["cleo", { companyId: "co-1" }, false],
		["bob", { companyId: "co-1" }, false],
		["zoe", { locationId: "loc-1", companyId: "co-1" }, false],
		["zoe", { companyId: "co-1" }, false],
	] as const) {
		const db = fakeTables({
			ghl_connections: [agencyConnection({ user_id: "boss" })],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", "cleo")],
			ghl_connection_users: linked("ana", "bob", "boss", "staff", "cleo"),
			ghl_subaccount_users: [signedInAt("ana", "loc-1"), signedInAt("bob", "loc-1"), signedInAt("staff", ""), signedInAt("cleo", "loc-2")],
		});
		play(t, db);
		const label = `${by} ${JSON.stringify(at)}`;
		const before = structuredClone(db.tables);
		assert.equal(await disconnects(by, "ana", at), does ? 200 : 404, label);
		if (!does) {
			for (const [table, rows] of Object.entries(before)) assert.deepEqual(db.tables[table], rows, `${label} ${table}`);
			continue;
		}
		assert.ok(![...db.tables.ghl_connection_users, ...db.tables.ghl_subaccount_users].some((l) => l.user_id === "ana"), label);
		// It runs as the agency's own account from now on, so its row names nobody.
		assert.deepEqual(db.tables.ghl_locations.map((l) => l.user_id), [null, "cleo"], label);
		assert.equal(await runsAs(db, "loc-1"), "boss", label);
	}
});

test("who a location runs as after its account was disconnected: whoever did it, if they belong there, else the first of the others signed in there", async (t) => {
	for (const [label, by, people, after] of [
		["she did it herself, and two others were signed in there", "ana", ["ana", "cy", "bob"], "cy"],
		["one of its people did it", "bob", ["ana", "cy", "bob"], "bob"],
		["somebody of the agency did it", "staff", ["ana", "cy", "bob"], "staff"],
		["she did it herself, and nobody else was signed in there", "ana", ["ana"], null],
	] as const) {
		const db = fakeTables({
			ghl_connections: [agencyConnection()],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", null)],
			ghl_connection_users: linked("ana", "bob", "cy", "staff", "cleo"),
			// "bob" is found first in the table, and "cy" was signed in before him. "gone" was there first and is linked no more.
			ghl_subaccount_users: [
				...[...people].sort().map((who) => ({ ...signedInAt(who, "loc-1"), created_at: `2026-01-0${(people as readonly string[]).indexOf(who) + 2}T00:00:00Z` })),
				{ ...signedInAt("gone", "loc-1"), created_at: "2026-01-01T00:00:00Z" },
				signedInAt("cleo", "loc-2"),
				signedInAt("staff", ""),
			],
		});
		play(t, db);
		assert.equal(await disconnects(by, "ana", { locationId: "loc-1" }), 200, label);
		assert.deepEqual([await runsAs(db, "loc-1"), await runsAs(db, "loc-2")], [after, "cleo"], label);
	}
});

test("taking an account off one location leaves it what else it has with the agency, and the link goes when that is nothing", async (t) => {
	const world = () =>
		fakeTables({
			ghl_connections: [agencyConnection({ user_id: "boss" }), agencyConnection({ id: "conn-2", company_id: "co-2" })],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", "cleo"), locationRow("loc-9", null, { connection_id: "conn-2" })],
			ghl_connection_users: [...linked("ana", "staff", "both", "eve"), { id: "both-2", connection_id: "conn-2", user_id: "both" }],
			// "eve" was seen nowhere. "former" was of the agency, and its link was taken before these notes were kept.
			ghl_subaccount_users: [signedInAt("ana", "loc-1"), signedInAt("staff", ""), signedInAt("staff", "loc-1"), signedInAt("both", "loc-1"), signedInAt("both", "loc-9"), signedInAt("former", "")],
		});
	for (const [by, who, at, status, links, notes] of [
		["ana", "staff", { locationId: "loc-1" }, 200, ["conn-1"], ["staff@"]],
		["ana", "both", { locationId: "loc-1" }, 200, ["conn-2"], ["both@loc-9"]],
		// She was not of that location, and has her link still.
		["ana", "eve", { locationId: "loc-1" }, 200, ["conn-1"], []],
		["staff", "eve", { locationId: "loc-new", companyId: "co-1" }, 404, ["conn-1"], []],
		["eve", "eve", { locationId: "loc-new", companyId: "co-1" }, 200, [], []],
		["former", "ana", { companyId: "co-1" }, 404, ["conn-1"], ["ana@loc-1"]],
	] as const) {
		const db = world();
		play(t, db);
		const label = `${by} takes ${who} off ${JSON.stringify(at)}`;
		assert.equal(await disconnects(by, who, at), status, label);
		assert.deepEqual(db.tables.ghl_connection_users.filter((l) => l.user_id === who).map((l) => l.connection_id), links, label);
		assert.deepEqual(db.tables.ghl_subaccount_users.filter((s) => s.user_id === who).map((s) => s.id), notes, label);
	}
	// Somebody of an agency that has no location here yet.
	const empty = fakeTables({ ghl_connections: [agencyConnection()], ghl_connection_users: linked("staff"), ghl_subaccount_users: [signedInAt("staff", "")] });
	play(t, empty);
	assert.equal(await disconnects("staff", "staff", { locationId: "loc-new", companyId: "co-1" }), 200);
	assert.equal(empty.tables.ghl_connection_users.length, 1);
});

test("a disconnected account's own keys are taken out of the workflows there, and no other connection", async (t) => {
	/** A connection of a location's or an agency's: on this person's key, or with a key pasted there. */
	const key = (id: string, at: { company_id?: string; location_id?: string }, provider: string, linkedUser?: string) => ({ id, company_id: null, location_id: null, key_id: "", provider, details: linkedUser ? { linkedUser } : {}, status: "ok", updated_at: "2026-12-01T00:00:00Z", ...at });
	const world = () =>
		fakeTables({
			ghl_connections: [agencyConnection({ user_id: "boss" })],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", "ana")],
			// "admin" is of the agency in HighLevel, chose his key for all of it, and opened the app inside loc-1 alone.
			ghl_connection_users: linked("ana", "bob", "staff", "admin"),
			ghl_subaccount_users: [signedInAt("ana", "loc-1"), signedInAt("ana", "loc-2"), signedInAt("bob", "loc-1"), signedInAt("staff", ""), signedInAt("admin", "loc-1")],
			ghl_workflow_backends: [
				key("hers", { location_id: "loc-1" }, "anthropic", "ana"),
				key("her-machines", { location_id: "loc-1" }, "clore", "ana"),
				key("hers-elsewhere", { location_id: "loc-2" }, "anthropic", "ana"),
				key("agencys", { company_id: "co-1" }, "anthropic", "admin"),
				key("his", { location_id: "loc-1" }, "huggingface", "admin"),
				key("bobs", { location_id: "loc-1" }, "openai", "bob"),
				key("staffs", { location_id: "loc-1" }, "gemini", "staff"),
				key("pasted", { location_id: "loc-2" }, "openai"),
				key("of one who left before", { location_id: "loc-2" }, "gemini", "gone"),
			],
			worker_instances: [{ id: "m1", instance_id: `${workflowPoolId("clore", "editor", "location", "loc-1")}-a`, status: "ready", provider_order_id: 7 }],
		});
	const keys = (db: FakeTables) => db.tables.ghl_workflow_backends.filter((k) => k.status === "ok").map((k) => k.id);
	for (const [by, who, at, left] of [
		["bob", "ana", { locationId: "loc-1" }, ["hers-elsewhere", "agencys", "his", "bobs", "staffs", "pasted", "of one who left before"]],
		// They belong to the agency, and may use the location still.
		["ana", "staff", { locationId: "loc-1" }, ["hers", "her-machines", "hers-elsewhere", "agencys", "his", "bobs", "staffs", "pasted", "of one who left before"]],
		// What the whole agency runs on is not for the people of one location to end.
		["bob", "admin", { locationId: "loc-1" }, ["hers", "her-machines", "hers-elsewhere", "agencys", "bobs", "staffs", "pasted", "of one who left before"]],
		["staff", "admin", { companyId: "co-1" }, ["hers", "her-machines", "hers-elsewhere", "bobs", "staffs", "pasted", "of one who left before"]],
		["staff", "ana", { companyId: "co-1" }, ["agencys", "his", "bobs", "staffs", "pasted", "of one who left before"]],
	] as const) {
		const db = world();
		play(t, db);
		const label = `${by} takes ${who} off ${JSON.stringify(at)}`;
		assert.equal(await disconnects(by, who, at), 200, label);
		assert.deepEqual(keys(db), left, label);
		// A machine is rented with it, whose end nobody has confirmed: the connection is turned off and kept until then.
		assert.equal((db.tables.ghl_workflow_backends.find((k) => k.id === "her-machines")?.details as Row).closing, who === "ana" ? "1" : undefined, label);
	}
	const db = world();
	play(t, db, { unreadable: "ghl_workflow_backends" });
	assert.equal(await disconnects("bob", "ana", { locationId: "loc-1" }), 500);
	play(t, db);
	assert.equal(await disconnects("bob", "ana", { locationId: "loc-1" }), 200, "pressing again does the rest");
	assert.ok(!keys(db).includes("hers"));

	// Who takes themselves off is not there any more at the second try.
	const own = world();
	play(t, own, { unreadable: "ghl_workflow_backends" });
	const off = { locationId: "loc-1", companyId: "co-1" };
	assert.equal(await disconnects("ana", "ana", { companyId: "co-1" }), 500);
	assert.deepEqual([own.tables.ghl_connection_users.some((l) => l.user_id === "ana"), keys(own).includes("hers")], [false, true]);
	play(t, own);
	assert.equal(await disconnects("eve", "ana", off), 404, "nobody else gets further than before");
	assert.ok(keys(own).includes("hers"));
	assert.equal(await disconnects("ana", "ana", off), 200);
	assert.deepEqual(["hers", "hers-elsewhere"].filter((id) => keys(own).includes(id)), []);

	// Taken out is taken out, though Hugging Face did not confirm that the Space there is paused.
	const paused = world();
	(paused.tables.ghl_workflow_backends.find((k) => k.id === "his") as Row).details = { linkedUser: "admin", space: "his-account/action-editor-workflows" };
	play(t, paused);
	assert.equal(await disconnects("bob", "admin", { locationId: "loc-1" }), 200);
	assert.ok(!keys(paused).includes("his"));

	// One that could not be taken out goes on: pressing again is needed, whichever provider's it is, also when it cannot be read whether it does.
	for (const [who, id, unread] of [["ana", "hers"], ["admin", "his"], ["ana", "her-machines"], ["ana", "hers", true]] as const) {
		const stuck = world();
		stuck.tables.ghl_workflow_backends = stuck.tables.ghl_workflow_backends.filter((k) => k.id === id);
		play(t, stuck);
		const answer = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const { pathname, searchParams } = new URL(request.url);
			const fails = pathname.endsWith("/ghl_workflow_backends") && (request.method !== "GET" || (unread && searchParams.get("id") === `eq.${id}`));
			return fails ? Response.json({ message: "canceling statement due to statement timeout" }, { status: 500 }) : answer(request);
		}) as typeof fetch;
		assert.equal(await disconnects("bob", who, { locationId: "loc-1" }), 500, id);
		assert.deepEqual(keys(stuck), [id]);
		globalThis.fetch = answer;
		assert.equal(await disconnects("bob", who, { locationId: "loc-1" }), 200, id);
		assert.deepEqual(keys(stuck), [], id);
	}
});

test("the first visitor of an agency's connection is taken off one location, whose steps ran as them: it does not go back to them, and their other one stays theirs", async (t) => {
	const db = fakeTables({
		ghl_connections: [agencyConnection({ user_id: "ana", access_token: "pending-link" })],
		ghl_locations: [locationRow("loc-1", null), locationRow("loc-2", null), locationRow("loc-3", null)],
		// "bob" was signed in at loc-2 before her, and it runs as her all the same.
		ghl_connection_users: linked("ana", "bob"),
		ghl_subaccount_users: [
			{ ...signedInAt("bob", "loc-2"), created_at: "2026-01-01T00:00:00Z" },
			...["loc-1", "loc-2"].map((at) => ({ ...signedInAt("ana", at), created_at: "2026-01-02T00:00:00Z" })),
		],
		ghl_workflow_runs: ["loc-1", "loc-2"].map((location_id) => ({ id: location_id, location_id, user_id: "ana", kind: "action", status: "done" })),
	});
	play(t, db);
	const accounts = async () => Promise.all(["loc-1", "loc-2", "loc-3"].map((id) => runsAs(db, id)));
	assert.deepEqual(await accounts(), ["ana", "ana", null]);
	assert.equal(await disconnects("ana", "ana", { locationId: "loc-1" }), 200);
	assert.deepEqual(await accounts(), [null, "ana", null]);
});

test("an account that a location or the agency's install gets while another is disconnected stays", async (t) => {
	for (const [label, by, who, at, table, change, after] of [
		["the location had one of its own", "bob", "ana", { locationId: "loc-1" }, "ghl_locations", (db: FakeTables) => (db.tables.ghl_locations[0].user_id = "cy"), ["cy", "boss", "boss"]],
		["the location ran as the agency's", "bob", "boss", { locationId: "loc-2" }, "ghl_locations", (db: FakeTables) => (db.tables.ghl_locations[1].user_id = "cy"), ["ana", "cy", "boss"]],
		["somebody else installs the app for the agency", "staff", "boss", { companyId: "co-1" }, "ghl_connections", (db: FakeTables) => (db.tables.ghl_connections[0].user_id = "next"), ["ana", "next", "next"]],
	] as const) {
		const db = fakeTables({
			ghl_connections: [agencyConnection({ user_id: "boss" })],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", null)],
			ghl_connection_users: linked("boss", "staff", "ana", "bob", "cy"),
			ghl_subaccount_users: [signedInAt("staff", ""), ...["ana", "bob", "cy"].map((id) => signedInAt(id, "loc-1")), signedInAt("bob", "loc-2")],
		});
		play(t, db);
		const answer = globalThis.fetch;
		let changed = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			// After everything was read, and before the first write.
			if (!changed && request.method === "PATCH" && new URL(request.url).pathname === `/rest/v1/${table}`) {
				changed = true;
				change(db);
			}
			return answer(request);
		}) as typeof fetch;
		assert.equal(await disconnects(by, who, at), 200, label);
		assert.ok(changed, label);
		assert.deepEqual([await runsAs(db, "loc-1"), await runsAs(db, "loc-2"), db.tables.ghl_connections[0].user_id], after, label);
	}
});

test("an account that has more of an agency's locations than one request names is taken off all of them", async (t) => {
	const ids = Array.from({ length: 230 }, (_, i) => `loc-${i}`);
	for (const [install, by, after] of [["boss", "staff", null], [null, "staff", "staff"], [null, "ana", null]] as const) {
		const db = fakeTables({
			ghl_connections: [agencyConnection({ user_id: install })],
			ghl_locations: ids.map((id) => locationRow(id, "ana")),
			ghl_connection_users: linked("ana", "staff"),
			ghl_subaccount_users: [signedInAt("staff", ""), ...ids.map((id) => signedInAt("ana", id))],
		});
		play(t, db);
		assert.equal(await disconnects(by, "ana", { companyId: "co-1" }), 200);
		assert.deepEqual([...new Set(db.tables.ghl_locations.map((l) => l.user_id))], [after], `${install} ${by}`);
		assert.deepEqual([db.tables.ghl_connection_users.map((l) => l.user_id), db.tables.ghl_subaccount_users.map((s) => s.id)], [["staff"], ["staff@"]]);
	}
});

test("in the agency's own view an account is taken off all of the agency's locations, and off no other agency's", async (t) => {
	const world = (boss: string | null) =>
		fakeTables({
			ghl_connections: [agencyConnection({ user_id: boss }), agencyConnection({ id: "conn-2", company_id: "co-2" }), agencyConnection({ id: "conn-own", company_id: "loc:loc-3", access_token: "pending-link" })],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", null), locationRow("loc-3", "ana"), locationRow("loc-9", "ana", { connection_id: "conn-2" })],
			ghl_connection_users: [...linked("ana", "bob", "boss", "staff"), { id: "ana-2", connection_id: "conn-2", user_id: "ana" }, { id: "ana-own", connection_id: "conn-own", user_id: "ana" }],
			ghl_subaccount_users: [signedInAt("ana", "loc-1"), signedInAt("ana", "loc-3"), signedInAt("bob", "loc-3"), signedInAt("ana", ""), signedInAt("staff", ""), signedInAt("ana", "loc-9"), { ...signedInAt("ana", ""), id: "ana+", company_id: "install:co-1" }, { ...signedInAt("ana", ""), id: "ana+1", company_id: "install:loc-1" }],
		});
	const accounts = async (db: FakeTables) => Promise.all(["loc-1", "loc-2", "loc-3", "loc-9"].map((id) => runsAs(db, id)));
	const hers = (db: FakeTables) => [db.tables.ghl_connection_users, db.tables.ghl_subaccount_users].map((rows) => rows.filter((r) => r.user_id === "ana").map((r) => r.id));

	const withInstaller = world("boss");
	play(t, withInstaller);
	assert.equal(await disconnects("staff", "ana", { companyId: "co-1" }), 200);
	assert.deepEqual(await accounts(withInstaller), ["boss", "boss", "boss", "ana"]);
	assert.deepEqual(hers(withInstaller), [["ana-2"], ["ana@loc-9"]]);

	// With no account behind the agency's install: whoever did it.
	const without = world(null);
	play(t, without);
	assert.equal(await disconnects("staff", "ana", { companyId: "co-1" }), 200);
	assert.deepEqual(await accounts(without), ["staff", null, "staff", "ana"]);

	// She leaves by herself: each location goes to somebody signed in there.
	const left = world(null);
	play(t, left);
	assert.equal(await disconnects("ana", "ana", { companyId: "co-1" }), 200);
	assert.deepEqual(await accounts(left), [null, null, "bob", "ana"]);
	assert.deepEqual(hers(left), [["ana-2"], ["ana@loc-9"]]);
});

test("disconnecting the account that installed the app for the agency", async (t) => {
	const world = () =>
		fakeTables({
			ghl_connections: [agencyConnection({ user_id: "boss" })],
			ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", null), locationRow("loc-3", "boss"), locationRow("loc-4", null)],
			ghl_connection_users: linked("boss", "staff", "ana", "bob"),
			ghl_subaccount_users: [signedInAt("staff", ""), signedInAt("ana", "loc-1"), signedInAt("bob", "loc-2"), signedInAt("bob", "loc-3")],
		});
	const accounts = async (db: FakeTables) => Promise.all(["loc-1", "loc-2", "loc-3", "loc-4"].map((id) => runsAs(db, id)));
	const link = (db: FakeTables) => db.tables.ghl_connection_users.some((l) => l.user_id === "boss");
	for (const [label, by, at, after, install, linkedStill] of [
		["at one location by one of its people: only there, and the agency's install stays theirs", "bob", { locationId: "loc-2" }, ["ana", "bob", "boss", "boss"], "boss", true],
		["at one location by themselves: whoever is signed in there", "boss", { locationId: "loc-2" }, ["ana", "bob", "boss", "boss"], "boss", true],
		["at a location where nobody else was: it runs as the agency's account still", "boss", { locationId: "loc-4" }, ["ana", "boss", "boss", "boss"], "boss", true],
		["in the agency's view by somebody of the agency: the install is theirs from now on", "staff", { companyId: "co-1" }, ["ana", "staff", "staff", "staff"], "staff", false],
		["in the agency's view by themselves: the install names nobody", "boss", { companyId: "co-1" }, ["ana", "bob", "bob", null], null, false],
	] as const) {
		const db = world();
		play(t, db);
		assert.equal(await disconnects(by, "boss", at), 200, label);
		assert.deepEqual(await accounts(db), after, label);
		assert.deepEqual([db.tables.ghl_connections[0].user_id, link(db)], [install, linkedStill], label);
	}
});

test("a write that fails while an account is disconnected is said, and pressing again does the rest", async (t) => {
	for (const table of ["ghl_locations", "ghl_subaccount_users", "ghl_connection_users"]) {
		const db = fakeTables({
			ghl_connections: [agencyConnection()],
			ghl_locations: [locationRow("loc-1", "ana")],
			ghl_connection_users: linked("ana", "bob"),
			ghl_subaccount_users: [signedInAt("ana", "loc-1"), signedInAt("bob", "loc-1")],
		});
		play(t, db);
		const answer = globalThis.fetch;
		let fail = true;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if (fail && ["PATCH", "DELETE"].includes(request.method) && new URL(request.url).pathname === `/rest/v1/${table}`) return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });
			return answer(request);
		}) as typeof fetch;
		assert.equal(await disconnects("bob", "ana", { locationId: "loc-1" }), 500, table);
		fail = false;
		assert.equal(await disconnects("bob", "ana", { locationId: "loc-1" }), 200, table);
		assert.equal(await runsAs(db, "loc-1"), "bob", table);
		const { usableLocations } = await import("../lib/ghl/location-access");
		assert.deepEqual(await usableLocations(db.client, "ana"), [], table);
	}
});

/* ------------------------------------------------------------------ an agency's other locations */

/** An agency whose install names "boss". "staff" was signed in in its own view, "ana" is a client at loc-1, and "cleo" one whose location is off. */
const agencyWithClients = () =>
	fakeTables({
		ghl_connections: [agencyConnection({ user_id: "boss" })],
		ghl_connection_users: linked("boss", "staff", "ana", "cleo"),
		ghl_subaccount_users: [signedInAt("staff", ""), signedInAt("ana", "loc-1"), signedInAt("cleo", "loc-2")],
		ghl_locations: [locationRow("loc-1", "ana"), locationRow("loc-2", "cleo", { is_active: false }), locationRow("loc-3", null)],
	});

test("the agency's sub-accounts are listed for its own people only", async (t) => {
	const { GET } = await import("../app/api/ghl/locations/list/route");
	const list = (userId: string) => callRoute(GET, "/api/ghl/locations/list", { userId });
	const db = agencyWithClients();
	let asked = play(t, db);
	// With no connection to pick from, the page opens the install link instead.
	for (const client of ["ana", "cleo"]) assert.deepEqual((await list(client)).json, { connections: [], locations: [] }, client);
	assert.deepEqual(asked, []);
	for (const own of ["boss", "staff"]) {
		const { json } = await list(own);
		assert.deepEqual((json.connections as Row[]).map((c) => c.id), ["conn-1"], own);
		// "Activate" stands where there is no token in use: also for the one that is off.
		assert.deepEqual((json.locations as Row[]).map((l) => [l.id, l.hasRealToken]), [["loc-1", true], ["loc-2", false], ["loc-3", true], ["loc-4", false]], own);
	}
	asked = play(t, db, { unreadable: "ghl_subaccount_users" });
	assert.deepEqual((await list("staff")).json, { connections: [], locations: [] }, "what cannot be read is a no");
	assert.deepEqual(asked, []);
});

test("connecting one of the agency's sub-accounts is for its own people, and takes none from another account", async (t) => {
	const { POST } = await import("../app/api/ghl/locations/activate/route");
	const activate = (userId: string, locationId: string) => callRoute(POST, "/api/ghl/locations/activate", { userId, method: "POST", body: { locationId, connectionId: "conn-1" } });
	const db = agencyWithClients();
	const before = structuredClone(db.tables.ghl_locations);
	let asked = play(t, db, { unreadable: "ghl_locations" });
	assert.equal((await activate("staff", "loc-3")).status, 500, "whose it is cannot be read");
	assert.deepEqual(db.tables.ghl_locations, before);
	assert.deepEqual(asked, []);

	asked = play(t, db);
	for (const [who, locationId, status, says] of [
		["ana", "loc-4", 403, /agency's own view in HighLevel.*install Action Editor on it in HighLevel/],
		["ana", "loc-1", 403, /agency's own view/],
		["staff", "loc-1", 409, /belongs to another Action Editor account/],
		// Its workflows run as the agency's account.
		["staff", "loc-3", 409, /belongs to another Action Editor account/],
	] as const) {
		const { status: got, json } = await activate(who, locationId);
		assert.equal(got, status, `${who} ${locationId}`);
		assert.match(json.error as string, says);
	}
	assert.deepEqual(db.tables.ghl_locations, before);
	assert.deepEqual(asked, []);

	// One that is off, a new one, and one's own again.
	for (const [who, locationId] of [["staff", "loc-2"], ["staff", "loc-4"], ["staff", "loc-4"], ["boss", "loc-3"]] as const) {
		assert.deepEqual(await activate(who, locationId), { status: 200, json: { activated: true, locationId } });
	}
	assert.deepEqual(db.tables.ghl_locations.map((l) => [l.location_id, l.user_id, l.access_token, l.is_active]), [
		["loc-1", "ana", "at-before", true],
		["loc-2", "cleo", "at-loc-2", true],
		["loc-3", "boss", "at-loc-3", true],
		["loc-4", "staff", "at-loc-4", true],
	]);
});

test("two of the agency's people connect the same sub-account at once: it goes to one, and the other is told", async (t) => {
	const { POST } = await import("../app/api/ghl/locations/activate/route");
	const db = agencyWithClients();
	play(t, db, { together: 2 });
	const answers = await Promise.all(["boss", "staff"].map((userId) => callRoute(POST, "/api/ghl/locations/activate", { userId, method: "POST", body: { locationId: "loc-4", connectionId: "conn-1" } })));
	assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
	const winner = answers[0].status === 200 ? "boss" : "staff";
	assert.equal(db.tables.ghl_locations.find((l) => l.location_id === "loc-4")?.user_id, winner);
});

test("the page an agency's install ends on connects sub-accounts for its own people only", async (t) => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET, POST } = await import("../app/api/ghl/auth/select-locations/route");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const db = agencyWithClients();
	db.tables.ghl_locations.push(locationRow("loc-4", null, { access_token: "pending-link" }));
	const asked = play(t, db);
	const headers = (userId: string) => ({ cookie: `ae_session=${signSessionCookie(userId)}` });
	const open = (userId: string) => GET(new AppRequest("https://app.test/api/ghl/auth/select-locations?connectionId=conn-1", { headers: headers(userId) }));
	const save = (userId: string) => POST(new AppRequest("https://app.test/api/ghl/auth/select-locations", { method: "POST", headers: headers(userId), body: new URLSearchParams({ connectionId: "conn-1", locationIds: "loc-1" }) }));
	const before = structuredClone(db.tables.ghl_locations);
	assert.deepEqual([(await open("ana")).status, (await save("ana")).status], [403, 403]);
	assert.deepEqual(db.tables.ghl_locations, before);
	assert.deepEqual(asked, []);
	const rows = () => db.tables.ghl_locations.map((l) => [l.location_id, l.user_id, l.access_token, l.is_active]);
	assert.equal((await open("staff")).status, 200);
	const connected = [["loc-2", "cleo", "at-loc-2", true], ["loc-3", null, "at-before", true], ["loc-4", "boss", "at-loc-4", true]];
	assert.deepEqual(rows(), [["loc-1", "ana", "at-before", true], ...connected]);
	// Ticked by hand it is connected again, and it is still its client's.
	assert.equal((await save("boss")).status, 200);
	assert.deepEqual(rows(), [["loc-1", "ana", "at-loc-1", true], ...connected]);
});

test("a location is somebody's own when its row names them, or when the agency's install does", async (t) => {
	const { GET: mine } = await import("../app/api/ghl/locations/mine/route");
	const { GET: search } = await import("../app/api/media/search/route");
	const db = agencyWithClients();
	play(t, db);
	for (const [userId, owned] of [
		["ana", { "loc-1": true }],
		["boss", { "loc-1": true, "loc-3": true }],
		["staff", { "loc-1": false, "loc-3": false }],
		// Hers is off, and another client's is nothing to her.
		["cleo", {}],
	] as const) {
		const locations = (await callRoute(mine, "/api/ghl/locations/mine", { userId })).json.locations as Row[];
		assert.deepEqual(Object.fromEntries(locations.map((l) => [l.location_id, l.owned])), owned, userId);
		const found = (await callRoute(search, "/api/media/search?q=clip&moments=0&refresh=1", { userId })).json.results as Row[];
		assert.deepEqual(Object.fromEntries(found.map((f) => [f.accountId, f.owned])), owned, userId);
	}
});
