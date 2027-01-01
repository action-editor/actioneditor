/**
 * Installing the HighLevel app: which permissions the site's install link asks for
 * (app/api/ghl/auth/start), and what the callback writes (app/api/ghl/auth/callback). An agency's own
 * install is one row per company, and its token gives each of the agency's locations a new one: an install
 * on one of those locations must leave that row alone, and an agency's install from the marketplace connects
 * its locations with it. A location's workflows go on in the account they run as, whoever installs next to it.
 * HighLevel and the database are played from memory.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { GET as callback } from "../app/api/ghl/auth/callback/route";
import { GET as start } from "../app/api/ghl/auth/start/route";
import { loadLocationAccounts } from "../integrations/highlevel-workflows/store";
import { oauthBindingCookieName, startOAuthBinding } from "../lib/auth/oauth-browser-binding";
import { getAgencyTokenForLocation } from "../lib/ghl";
import { usableLocations } from "../lib/ghl/location-access";
import { getGhlLocationActivation } from "../lib/ghl/location-activation";
import { signGhlOAuthState } from "../lib/ghl/oauth-state";
import { SESSION_COOKIE, signSessionCookie } from "../lib/ghl/sso";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import type { WorkflowMeter } from "../lib/site/workflow-paid";
import { AppRequest } from "../src/web/http";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";

process.env.GHL_SHARED_SECRET = "test-secret-for-ghl-install";
process.env.GHL_CLIENT_ID = "app123-client";
process.env.GHL_REDIRECT_URI = "https://app.test/api/ghl/auth/callback";
process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

const signedIn = (userId: string) => `${SESSION_COOKIE}=${signSessionCookie(userId)}`;

// ── The install link ────────────────────────────────────────────────────────

/** The permissions the install link asks for on a site with this meter: for everything, for one step alone, or for a workflow run itself. */
async function permissions(meter: WorkflowMeter | null, of: "all" | "step" | "run" = "all"): Promise<string[]> {
	const saved = { all: { workflowPaidMeter: meter }, step: { workflowPaidMeters: meter && { render: meter } }, run: { workflowPaidRunMeter: meter } }[of];
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [], ...saved });
	try {
		const res = await start(new AppRequest("https://app.test/api/ghl/auth/start", { headers: { cookie: signedIn("ana") } }));
		assert.equal(res.status, 302);
		return new URL(res.headers.get("location") as string).searchParams.get("scope")?.split(" ") ?? [];
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [] });
	}
}

const METER: WorkflowMeter = { id: "meter-1", minMicros: 10_000, maxMicros: 5_000_000 };

test("only a site with a meter for paid workflow runs asks to charge a location", async () => {
	const plain = await permissions(null);
	assert.ok(plain.includes("workflows.write") && plain.includes("medias.readonly"));
	assert.deepEqual(plain.filter((p) => p.startsWith("charges.")), [], "HighLevel refuses a link that names a permission the app lacks");
	for (const of of ["all", "step", "run"] as const) assert.deepEqual(await permissions(METER, of), [...plain, "charges.readonly", "charges.write"], of);
});

test("the setup guide names every permission the install link asks for", async () => {
	const guide = readFileSync(join(process.cwd(), "docs/highlevel-app.md"), "utf8");
	for (const permission of await permissions(METER)) assert.ok(guide.includes(`\`${permission}\``), permission);
});

// ── The callback ────────────────────────────────────────────────────────────

const inADay = () => new Date(Date.now() + 24 * 3600_000).toISOString();

/** What an agency's install for its locations left. */
const agencyRow = () => ({
	id: "conn-agency",
	user_id: "agency-owner",
	company_id: "CO1",
	user_type: "Company",
	access_token: "agency-at",
	refresh_token: "agency-rt",
	token_expires_at: inADay(),
	scopes: "medias.readonly oauth.write",
	ghl_user_id: "agency-person",
	revoked_at: null as string | null,
	updated_at: "2026-12-01T00:00:00.000Z",
});

const LOCATION_TOKEN = {
	access_token: "loc-at",
	refresh_token: "loc-rt",
	expires_in: 86_399,
	scope: "medias.readonly charges.write",
	userType: "Location",
	companyId: "CO1",
	locationId: "LOC1",
	userId: "location-person",
};
const COMPANY_TOKEN = { ...LOCATION_TOKEN, access_token: "new-agency-at", refresh_token: "new-agency-rt", scope: "oauth.write", userType: "Company", locationId: undefined, userId: "agency-person-2" };

/** `unreadable`: a table whose reads fail. `highLevel`: what HighLevel answers to anything but the code. */
type Played = { unreadable?: string; highLevel?: (path: string, body: string) => Response | Promise<Response> | undefined };

/** The Supabase client answered from these tables, and HighLevel giving this token for the code. */
const playing = (db: FakeTables, token: (code: string | null) => Record<string, unknown>, opts: Played = {}) =>
	(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const asked = new URL(request.url);
		if (asked.host === "sb.test") {
			if (request.method === "GET" && asked.pathname === `/rest/v1/${opts.unreadable}`) return Response.json({ code: "42501", message: "permission denied" }, { status: 403 });
			return fakeRest(db, request);
		}
		const body = await request.text();
		if (asked.pathname === "/oauth/token") return Response.json(token(new URLSearchParams(body).get("code")));
		return opts.highLevel?.(asked.pathname, body) ?? Response.json({ accounts: [] });
	}) as typeof fetch;

/** HighLevel sends the browser back with this code: from this site's own link (`userId`), or from its marketplace. */
function comesBack(code: string, userId?: string): Promise<Response> {
	const url = new URL(`https://app.test/api/ghl/auth/callback?code=${code}`);
	const headers: Record<string, string> = {};
	if (userId) {
		const binding = startOAuthBinding("ghl", 3600, "nonce");
		url.searchParams.set("state", signGhlOAuthState(userId, Date.now(), binding.stateValue));
		headers.cookie = `${signedIn(userId)}; ${oauthBindingCookieName("ghl", binding.stateValue)}=nonce`;
	}
	return callback(new AppRequest(url.href, { headers }));
}

/** One install, from this site's own link (`userId`) or from HighLevel's marketplace. */
async function install(db: FakeTables, token: Record<string, unknown>, { userId, ...opts }: Played & { userId?: string } = {}): Promise<Response> {
	const real = globalThis.fetch;
	globalThis.fetch = playing(db, () => token, opts);
	try {
		return await comesBack("the-code", userId);
	} finally {
		globalThis.fetch = real;
	}
}

/** Run this with the Supabase client answered from these tables. */
async function over<T>(db: FakeTables, run: () => Promise<T>): Promise<T> {
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => fakeRest(db, new Request(input, init))) as typeof fetch;
	try {
		return await run();
	} finally {
		globalThis.fetch = real;
	}
}

function endsOnSuccessPage(res: Response, label?: string): void {
	assert.equal(res.status, 302, label);
	assert.equal(new URL(res.headers.get("location") as string).pathname, "/api/ghl/auth/success", label);
}

for (const userId of ["ana", undefined]) {
	test(`installing on one location leaves the agency's own install as it is (${userId ? "from this site's link" : "from the marketplace"})`, async () => {
		const before = agencyRow();
		const db = fakeTables({ ghl_connections: [before] });
		endsOnSuccessPage(await install(db, LOCATION_TOKEN, { userId }));
		assert.deepEqual(db.tables.ghl_connections, [before]);

		const [location, ...others] = db.tables.ghl_locations;
		assert.equal(others.length, 0);
		const { location_id, connection_id, access_token, refresh_token, is_active, user_id } = location;
		assert.deepEqual(
			{ location_id, connection_id, access_token, refresh_token, is_active, user_id },
			{ location_id: "LOC1", connection_id: "conn-agency", access_token: "loc-at", refresh_token: "loc-rt", is_active: true, user_id: userId ?? null },
		);
		assert.deepEqual((db.tables.ghl_connection_users ?? []).map((r) => [r.connection_id, r.user_id]), userId ? [["conn-agency", userId]] : []);
	});
}

test("the location still gets its agency's token after it was installed on its own", async () => {
	const db = fakeTables({ ghl_connections: [agencyRow()] });
	await install(db, LOCATION_TOKEN, { userId: "ana" });
	assert.equal(await over(db, () => getAgencyTokenForLocation(db.tables.ghl_locations[0].id as string)), "agency-at");
});

test("a location's install writes the connection where no agency's install stands", async () => {
	for (const [label, rows] of [
		["no row", []],
		["a row made before any install", [{ ...agencyRow(), access_token: "pending-link", refresh_token: "pending-link", scopes: null, ghl_user_id: null }]],
		["an agency's install HighLevel has revoked", [{ ...agencyRow(), revoked_at: "2026-12-20T00:00:00.000Z" }]],
		["another location's install", [{ ...agencyRow(), user_type: "Location" }]],
	] as const) {
		const db = fakeTables({ ghl_connections: [...rows] });
		assert.equal((await install(db, LOCATION_TOKEN, { userId: "ana" })).status, 302, label);
		const [row, ...others] = db.tables.ghl_connections;
		assert.equal(others.length, 0, label);
		const { user_id, company_id, user_type, access_token, refresh_token, scopes, ghl_user_id, revoked_at } = row;
		assert.deepEqual(
			{ user_id, company_id, user_type, access_token, refresh_token, scopes, ghl_user_id, revoked_at },
			{ user_id: "ana", company_id: "CO1", user_type: "Location", access_token: "loc-at", refresh_token: "loc-rt", scopes: LOCATION_TOKEN.scope, ghl_user_id: "location-person", revoked_at: null },
			label,
		);
		assert.equal(db.tables.ghl_locations[0].connection_id, row.id, label);
	}
});

test("an agency's install is written over whatever was there", async () => {
	for (const rows of [[agencyRow()], [{ ...agencyRow(), user_type: "Location" }]]) {
		const db = fakeTables({ ghl_connections: rows });
		const res = await install(db, COMPANY_TOKEN, { userId: "ana" });
		assert.equal(new URL(res.headers.get("location") as string).pathname, "/api/ghl/auth/select-locations");
		const [row] = db.tables.ghl_connections;
		assert.deepEqual([row.id, row.user_type, row.access_token, row.scopes], ["conn-agency", "Company", "new-agency-at", "oauth.write"]);
		assert.deepEqual(db.tables.ghl_locations ?? [], []);
	}
});

test("a connection that cannot be read is not written over", async () => {
	const before = agencyRow();
	const db = fakeTables({ ghl_connections: [before] });
	const res = await install(db, LOCATION_TOKEN, { userId: "ana", unreadable: "ghl_connections" });
	assert.equal(res.status, 500);
	assert.deepEqual(db.tables, { ghl_connections: [before] });
	// Nor is one whose account may be the agency's, when it cannot be read whether it was signed in in the agency's own view.
	const visited = { ...agencyRow(), access_token: "pending-link" };
	const ofAccount = fakeTables({ ghl_connections: [visited] });
	assert.equal((await install(ofAccount, COMPANY_TOKEN, { unreadable: "ghl_subaccount_users" })).status, 500);
	assert.deepEqual(ofAccount.tables, { ghl_connections: [visited] });
});

// ── An agency's install from the marketplace ────────────────────────────────

/** A location's row: on here, with a token of its own, for the account "ana". */
const locationRow = (location_id: string, more: Record<string, unknown> = {}) => ({
	id: `row-${location_id}`,
	connection_id: "conn-agency",
	location_id,
	location_name: "As before",
	user_id: "ana" as string | null,
	access_token: "at-before",
	refresh_token: "rt-before",
	token_expires_at: inADay(),
	is_active: true,
	...more,
});

/** The agency installs the app on these locations. Answers also which ones HighLevel was asked a token for; it gives none for the `refused`. `meanwhile` happens before each of its answers. */
async function installForAgency(db: FakeTables, installed: string[], refused: string[] = [], meanwhile?: (locationId: string) => Promise<unknown>): Promise<{ res: Response; asked: string[] }> {
	const asked: string[] = [];
	const res = await install(db, COMPANY_TOKEN, {
		highLevel: (path, body) => {
			if (path === "/oauth/installedLocations") return Response.json({ locations: installed.map((id) => ({ _id: id, name: `Client ${id}`, isInstalled: true })), count: installed.length });
			if (path !== "/oauth/locationToken") return undefined;
			const { locationId } = JSON.parse(body) as { locationId: string };
			asked.push(locationId);
			if (refused.includes(locationId)) return Response.json({ message: "Location not found" }, { status: 400 });
			const answer = Response.json({ ...LOCATION_TOKEN, access_token: `at-${locationId}`, refresh_token: `rt-${locationId}`, locationId });
			return meanwhile ? meanwhile(locationId).then(() => answer) : answer;
		},
	});
	return { res, asked };
}

const accountsAndTokens = (db: FakeTables) => (db.tables.ghl_locations ?? []).map((l) => [l.location_id, l.user_id ?? null, l.access_token, l.is_active]);
/** The account a location's workflows run as. */
const runsAs = async (db: FakeTables, locationId: string) => (await loadLocationAccounts(db.client, [locationId])).get(locationId)?.primaryUserId;
const link = (user_id: string, connection_id = "conn-agency") => ({ id: `link-${user_id}-${connection_id}`, connection_id, user_id });
/** Signed in inside this location in HighLevel, or with "" in the agency's own view. */
const signedInAt = (user_id: string, location_id: string) => ({ id: `${user_id}@${location_id}`, company_id: location_id ? "" : "CO1", location_id, user_id, hl_user_id: "" });

test("an agency's install from the marketplace connects its locations that are off, new or without a token, and no other", async () => {
	const on = locationRow("ON", { user_id: "bob" });
	const db = fakeTables({
		ghl_connections: [{ ...agencyRow(), revoked_at: "2026-12-20T00:00:00.000Z" }],
		ghl_locations: [on, locationRow("OFF", { is_active: false }), locationRow("VISITED", { user_id: null, access_token: "pending-link" })],
	});
	const { res, asked } = await installForAgency(db, ["NEW", "ON", "OFF", "VISITED"]);
	endsOnSuccessPage(res);
	assert.deepEqual(asked, ["OFF", "VISITED", "NEW"]);
	assert.deepEqual(db.tables.ghl_locations[0], on);
	assert.deepEqual(accountsAndTokens(db).slice(1), [
		["OFF", "ana", "at-OFF", true],
		["VISITED", null, "at-VISITED", true],
		["NEW", null, "at-NEW", true],
	]);
	// Nobody chose these two: they run as the agency's account, and are not its account's own.
	assert.deepEqual([await runsAs(db, "VISITED"), await runsAs(db, "NEW")], ["agency-owner", "agency-owner"]);
	const { user_id, access_token, revoked_at } = db.tables.ghl_connections[0];
	assert.deepEqual({ user_id, access_token, revoked_at }, { user_id: "agency-owner", access_token: "new-agency-at", revoked_at: null });
});

test("a location that is installed on its own while its agency's install connects the others keeps its own token", async () => {
	const db = fakeTables({ ghl_connections: [agencyRow()], ghl_locations: [locationRow("OFF", { is_active: false }), locationRow("LOC1", { is_active: false })] });
	// What installing on LOC1 writes (the test above of a location's install), while HighLevel is asked for the agency's token for OFF.
	const { asked } = await installForAgency(db, ["OFF", "LOC1"], [], async (id) => {
		if (id === "OFF") Object.assign(db.tables.ghl_locations[1], { access_token: "at-own", refresh_token: "rt-own", is_active: true });
	});
	assert.deepEqual(asked, ["OFF", "LOC1"]);
	assert.deepEqual(accountsAndTokens(db), [["OFF", "ana", "at-OFF", true], ["LOC1", "ana", "at-own", true]]);
});

test("one install connects fifty locations at most, and those that had been connected before first", async () => {
	const db = fakeTables({ ghl_locations: [locationRow("OFF", { is_active: false })] });
	const { res, asked } = await installForAgency(db, [...Array.from({ length: 60 }, (_, i) => `NEW${i}`), "OFF"]);
	endsOnSuccessPage(res);
	assert.equal(asked.length, 50);
	assert.equal(asked[0], "OFF");
});

test("whatever HighLevel answers about the locations, the install is kept and the person reaches the success page", async () => {
	const some = fakeTables();
	endsOnSuccessPage((await installForAgency(some, ["LOC1", "LOC2", "LOC3"], ["LOC2"])).res);
	assert.deepEqual(accountsAndTokens(some), [["LOC1", null, "at-LOC1", true], ["LOC3", null, "at-LOC3", true]]);

	const none = fakeTables();
	endsOnSuccessPage(await install(none, COMPANY_TOKEN, { highLevel: () => Response.json({ message: "Internal error" }, { status: 500 }) }));
	assert.deepEqual(accountsAndTokens(none), []);
	assert.deepEqual([some, none].map((db) => db.tables.ghl_connections.map((c) => c.access_token)), [["new-agency-at"], ["new-agency-at"]]);
});

/** Answers with these tables and this HighLevel until the test ends: also what goes on after an answer. */
function played(t: TestContext, ...how: Parameters<typeof playing>): void {
	const real = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = real;
	});
	globalThis.fetch = playing(...how);
}

test("a HighLevel that is slow to answer about the locations keeps nobody waiting, and they are connected after the answer", async (t) => {
	const host = globalThis as Record<symbol, unknown>;
	const context = Symbol.for("@vercel/request-context");
	const work: Array<Promise<unknown>> = [];
	host[context] = { get: () => ({ waitUntil: (promise: Promise<unknown>) => work.push(promise) }) };
	t.after(() => {
		delete host[context];
	});
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const db = fakeTables();
	let isAsked = () => {};
	let answers = (_: Response) => {};
	const asked = new Promise<void>((resolve) => {
		isAsked = resolve;
	});
	played(t, db, () => COMPANY_TOKEN, {
		highLevel: (path) => {
			if (path === "/oauth/locationToken") return Response.json({ ...LOCATION_TOKEN, access_token: "at-LOC1" });
			isAsked();
			return new Promise<Response>((resolve) => {
				answers = resolve;
			});
		},
	});
	const answer = comesBack("the-code");
	await asked;
	t.mock.timers.tick(20_000);
	endsOnSuccessPage(await answer);
	assert.deepEqual(accountsAndTokens(db), []);
	// The host ends what it was not handed: what is still to be done is in its hands.
	assert.equal(work.length, 1);
	answers(Response.json({ locations: [{ _id: "LOC1", isInstalled: true }], count: 1 }));
	await Promise.all(work);
	assert.deepEqual(accountsAndTokens(db), [["LOC1", null, "at-LOC1", true]]);
});

test("the account of one client is not the agency's when the agency then installs the app from the marketplace", async () => {
	const visited = { access_token: "pending-link", refresh_token: "pending-link" };
	for (const [label, standing, signedInAt, agencys] of [
		["installed on one location", { user_type: "Location" }, "ANAS", null],
		["opened there before any install", visited, "ANAS", null],
		["opened in the agency's own view before any install", visited, "", "ana"],
	] as const) {
		const theirs = locationRow("ANAS");
		const db = fakeTables({
			ghl_connections: [{ ...agencyRow(), ...standing, user_id: "ana" }],
			ghl_locations: [theirs],
			ghl_subaccount_users: [{ id: "seen", company_id: signedInAt ? "" : "CO1", location_id: signedInAt, user_id: "ana", hl_user_id: "" }],
		});
		endsOnSuccessPage((await installForAgency(db, ["ANAS", "OTHER"])).res, label);
		const { user_type, user_id, access_token } = db.tables.ghl_connections[0];
		assert.deepEqual({ user_type, user_id, access_token }, { user_type: "Company", user_id: agencys, access_token: "new-agency-at" }, label);
		assert.deepEqual(db.tables.ghl_locations[0], theirs, label);
		assert.deepEqual(accountsAndTokens(db)[1], ["OTHER", null, "at-OTHER", true], label);
		assert.equal(await runsAs(db, "OTHER"), agencys, label);
	}
});

// ── Whose account the workflows go on in ────────────────────────────────────

test("an install that gives the connection another account, or none, leaves each location the account it ran as", async () => {
	const nobodys = (id: string, more: Record<string, unknown> = {}) => locationRow(id, { user_id: null, ...more });
	const byAgency = async (db: FakeTables) => (await installForAgency(db, [])).res;
	const visited = { access_token: "pending-link", refresh_token: "pending-link" };
	for (const [label, connection, install_, after] of [
		// LOC3 is on the connection too, and nothing says that it was hers.
		["a client's own install, then the agency's from the marketplace", { user_type: "Location", user_id: "ana" }, byAgency, { LOC1: "ana", LOC2: "ana", LOC3: null }],
		["a client's first visit, then the agency's from the marketplace", { ...visited, user_id: "ana" }, byAgency, { LOC1: "ana", LOC2: "ana", LOC3: null }],
		["a client's own install, then the agency's from this site's link", { user_type: "Location", user_id: "ana" }, (db: FakeTables) => install(db, COMPANY_TOKEN, { userId: "boss" }), { LOC1: "ana", LOC2: "ana", LOC3: "boss" }],
		["the agency's own, then again by somebody else of it", { user_id: "ana" }, (db: FakeTables) => install(db, COMPANY_TOKEN, { userId: "boss" }), { LOC1: "ana", LOC2: "ana", LOC3: "ana" }],
	] as const) {
		const db = fakeTables({
			ghl_connections: [{ ...agencyRow(), ...connection }],
			ghl_locations: [nobodys("LOC1"), nobodys("LOC2"), nobodys("LOC3")],
			ghl_connection_users: [link("ana")],
			ghl_subaccount_users: [signedInAt("ana", "LOC1")],
			ghl_workflow_runs: [{ id: "r1", location_id: "LOC2", user_id: "ana", kind: "action", status: "done" }],
		});
		const before = await runsAs(db, "LOC1");
		assert.equal((await install_(db)).status, 302, label);
		assert.deepEqual([before, Object.fromEntries(await Promise.all(["LOC1", "LOC2", "LOC3"].map(async (id) => [id, await runsAs(db, id)])))], ["ana", after], label);
	}
});

test("a client installs on their own location after HighLevel revoked the agency's install: the others run as before, and its account still belongs to the agency", async () => {
	// With this site's link, or from the marketplace, where nobody says who it is.
	for (const [userId, agencys] of [["ana", null], [undefined, "agency-owner"]] as const) {
		const db = fakeTables({
			ghl_connections: [{ ...agencyRow(), revoked_at: "2026-12-20T00:00:00.000Z" }],
			ghl_locations: [locationRow("LOC1"), locationRow("LOC2", { user_id: null })],
			ghl_connection_users: [link("agency-owner"), link("ana")],
		});
		endsOnSuccessPage(await install(db, LOCATION_TOKEN, { userId }));
		const usable = async (who: string) => (await usableLocations(db.client, who)).map((l) => l.location_id).sort();
		for (const what of ["the client's install", "the agency's, once more"]) {
			assert.deepEqual([await runsAs(db, "LOC1"), await runsAs(db, "LOC2")], ["ana", "agency-owner"], `${userId} ${what}`);
			assert.deepEqual([await usable("agency-owner"), await usable("ana")], [["LOC1", "LOC2"], ["LOC1"]], `${userId} ${what}`);
			endsOnSuccessPage((await installForAgency(db, ["LOC1", "LOC2"])).res);
		}
		assert.equal(db.tables.ghl_connections[0].user_id, agencys, "ana's account is not the agency's");
	}
});

test("whoever installs again on a location with this site's link gets its workflows only where no account of its people has them", async () => {
	for (const [label, account, people, connection, row, after] of [
		["another account's", "ana", ["ana"], {}, "ana", "ana"],
		["of an account that was disconnected", "ana", [], {}, "bob", "bob"],
		["nobody's", null, [], { user_id: null }, "bob", "bob"],
		["run as the agency's account", null, [], {}, null, "agency-owner"],
	] as const) {
		const db = fakeTables({ ghl_connections: [{ ...agencyRow(), ...connection }], ghl_locations: [locationRow("LOC1", { user_id: account })], ghl_connection_users: people.map((id) => link(id)) });
		endsOnSuccessPage(await install(db, LOCATION_TOKEN, { userId: "bob" }), label);
		assert.deepEqual([db.tables.ghl_locations[0].user_id, await runsAs(db, "LOC1")], [row, after], label);
		// He connected it, so he can use it either way.
		assert.deepEqual((await usableLocations(db.client, "bob")).map((l) => [l.location_id, l.tie]), [["LOC1", row === "bob" ? "account" : "here"]], label);
	}
});

test("a location that is installed under another agency does not run as an account of the former one", async () => {
	const world = (people: string[] = []) =>
		fakeTables({
			ghl_connections: [{ ...agencyRow(), id: "conn-former", company_id: "CO-FORMER", user_id: "mallory" }, agencyRow()],
			ghl_locations: [locationRow("LOC1", { connection_id: "conn-former", user_id: "mallory", is_active: false })],
			ghl_connection_users: [link("mallory", "conn-former"), ...people.map((id) => link(id))],
		});
	for (const [label, again, people, after] of [
		["by its agency", (db: FakeTables) => installForAgency(db, ["LOC1"]).then(({ res }) => res), [], "agency-owner"],
		["on the location, from the marketplace", (db: FakeTables) => install(db, LOCATION_TOKEN), [], "agency-owner"],
		["on the location, with this site's link", (db: FakeTables) => install(db, LOCATION_TOKEN, { userId: "carl" }), [], "carl"],
		["an account that belongs to both", (db: FakeTables) => install(db, LOCATION_TOKEN), ["mallory"], "mallory"],
	] as const) {
		const db = world([...people]);
		endsOnSuccessPage(await again(db), label);
		assert.equal(db.tables.ghl_locations[0].connection_id, "conn-agency", label);
		assert.equal(await runsAs(db, "LOC1"), after, label);
	}
});

test("a person's own key does not go along when a location goes over to another agency", async () => {
	const key = (id: string, at: Record<string, string>, provider: string, linkedUser?: string) => ({ id, company_id: null, location_id: null, key_id: "", provider, details: linkedUser ? { linkedUser } : {}, status: "ok", ...at });
	const world = (former = "CO-FORMER") =>
		fakeTables({
			ghl_connections: [{ ...agencyRow(), id: "conn-former", company_id: former }, agencyRow()],
			ghl_locations: [locationRow("LOC1", { connection_id: "conn-former", user_id: "mallory", is_active: false })],
			ghl_connection_users: [link("mallory", "conn-former"), link("vera", "conn-former"), link("vera")],
			ghl_subaccount_users: ["mallory", "vera"].map((user_id) => ({ id: user_id, company_id: "", location_id: "LOC1", user_id, hl_user_id: "" })),
			ghl_workflow_backends: [
				key("hers", { location_id: "LOC1" }, "anthropic", "mallory"),
				key("of somebody who belongs to both", { location_id: "LOC1" }, "openai", "vera"),
				key("pasted for the location", { location_id: "LOC1" }, "gemini"),
				key("the former agency's", { company_id: "CO-FORMER" }, "anthropic", "mallory"),
			],
		});
	const keys = (db: FakeTables) => db.tables.ghl_workflow_backends.map((k) => k.id);
	const all = keys(world());
	const [byItsAgency, onItsOwn, unread] = [world(), world(), world()];
	endsOnSuccessPage((await installForAgency(byItsAgency, ["LOC1"])).res);
	endsOnSuccessPage(await install(onItsOwn, LOCATION_TOKEN));
	for (const db of [byItsAgency, onItsOwn]) assert.deepEqual(keys(db), all.filter((id) => id !== "hers"));
	// An agency that takes over what a location had connected for itself: its people are there still.
	const itsOwn = world("loc:LOC1");
	endsOnSuccessPage((await installForAgency(itsOwn, ["LOC1"])).res);
	assert.deepEqual([itsOwn.tables.ghl_locations[0].connection_id, keys(itsOwn)], ["conn-agency", all]);
	// When they cannot be looked at, the location is connected all the same.
	endsOnSuccessPage(await install(unread, LOCATION_TOKEN, { unreadable: "ghl_workflow_backends" }));
	assert.deepEqual([unread.tables.ghl_locations[0].connection_id, keys(unread)], ["conn-agency", all]);
});

/** One install where `first` sees every call to the database, and may answer it. */
async function installSeen(db: FakeTables, token: Record<string, unknown>, userId: string | undefined, first: (method: string, table: string) => Response | undefined): Promise<Response> {
	const real = globalThis.fetch;
	const answer = playing(db, () => token, { highLevel: (path) => (path === "/oauth/installedLocations" ? Response.json({ locations: [], count: 0 }) : undefined) });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const { host, pathname } = new URL(request.url);
		return (host === "sb.test" && first(request.method, pathname.split("/").pop() ?? "")) || answer(request);
	}) as typeof fetch;
	try {
		return await comesBack("the-code", userId);
	} finally {
		globalThis.fetch = real;
	}
}

test("a connection that changes between the read and the write is read again, and what is decided then is written", async () => {
	for (const [label, before, meanwhile, token, after] of [
		["the agency installs while one of its clients does", { user_type: "Location", user_id: null }, { user_type: "Company", access_token: "agency-at" }, LOCATION_TOKEN, ["Company", null, "agency-at"]],
		["the revoked install of the agency is made again", { revoked_at: "2026-12-20T00:00:00.000Z" }, { revoked_at: null }, LOCATION_TOKEN, ["Company", "agency-owner", "agency-at"]],
		["somebody of the agency installs with this site's link", { user_id: null }, { user_id: "boss" }, COMPANY_TOKEN, ["Company", "boss", "new-agency-at"]],
	] as const) {
		const db = fakeTables({ ghl_connections: [{ ...agencyRow(), ...before }] });
		let changed = false;
		const res = await installSeen(db, token, undefined, (method, table) => {
			if (!changed && method === "PATCH" && table === "ghl_connections") {
				changed = true;
				Object.assign(db.tables.ghl_connections[0], meanwhile);
			}
			return undefined;
		});
		endsOnSuccessPage(res, label);
		assert.deepEqual(db.tables.ghl_connections.map((c) => [c.user_type, c.user_id, c.access_token]), [after], label);
	}
});

test("an install that could not link the account, or note that it connected the location, says that it failed", async () => {
	for (const refused of ["ghl_connection_users", "ghl_subaccount_users"]) {
		const db = fakeTables({ ghl_connections: [agencyRow()] });
		const res = await installSeen(db, LOCATION_TOKEN, "ana", (method, table) => (method === "POST" && table === refused ? Response.json({ message: "permission denied" }, { status: 403 }) : undefined));
		assert.deepEqual([res.status, await res.text()], [500, "Failed to store connection"], refused);
		assert.deepEqual(db.tables.ghl_locations ?? [], [], refused);
	}
});

test("the agency and a client install at the same moment: the agency's token stands, for nobody's account, and each location gets its own", async (t) => {
	for (const first of ["agency", "client"]) {
		for (const standing of [[], [{ ...agencyRow(), user_id: null, access_token: "pending-link", refresh_token: "pending-link" }]]) {
			const db = fakeTables({ ghl_connections: standing }, { ghl_connections: ["company_id"] });
			// Both read the connection before either writes it; then the first one is done before the other goes on.
			let read = 0;
			let bothHaveRead = () => {};
			let firstIsDone = () => {};
			const reads = new Promise<void>((resolve) => {
				bothHaveRead = resolve;
			});
			const done = new Promise<void>((resolve) => {
				firstIsDone = resolve;
			});
			const answer = playing(db, (code) => (code === "agency" ? COMPANY_TOKEN : LOCATION_TOKEN), {
				highLevel: (path) => (path === "/oauth/installedLocations" ? Response.json({ locations: [], count: 0 }) : undefined),
			});
			const real = globalThis.fetch;
			t.after(() => {
				globalThis.fetch = real;
			});
			let turn = Promise.resolve();
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const atConnection = new URL(request.url).pathname === "/rest/v1/ghl_connections";
				if (!atConnection || request.method !== "GET" || read === 2) return answer(request);
				const mine = ++read;
				const seen = await answer(request);
				if (read === 2) bothHaveRead();
				await reads;
				if (mine === 2) await done;
				return seen;
			}) as typeof fetch;
			const [one, two] = first === "agency" ? ["agency", "client"] : ["client", "agency"];
			const comes = (who: string) => comesBack(who, who === "client" ? "ana" : undefined);
			const firstBack = comes(one);
			// The other's read comes second.
			while (read === 0) await new Promise((resolve) => setImmediate(resolve));
			turn = turn.then(async () => {
				await firstBack;
				firstIsDone();
			});
			const secondBack = comes(two);
			await turn;
			for (const res of [await firstBack, await secondBack]) endsOnSuccessPage(res);
			const label = `${first} first, ${standing.length ? "over a visitor's row" : "no row yet"}`;
			assert.deepEqual(db.tables.ghl_connections.map((c) => [c.company_id, c.user_type, c.access_token, c.user_id]), [["CO1", "Company", "new-agency-at", null]], label);
			assert.deepEqual(accountsAndTokens(db), [["LOC1", "ana", "loc-at", true]], label);
			globalThis.fetch = real;
		}
	}
});

test("a location the app was removed from: the settings page asks for an install until there is one, and its workflows run as before", async () => {
	for (const [label, connection, again] of [
		["installed by its agency", agencyRow(), async (db: FakeTables) => (await installForAgency(db, ["LOC1"])).res],
		["installed on the location, which has an agency's install", agencyRow(), (db: FakeTables) => install(db, LOCATION_TOKEN)],
		["installed on the location, which has none", { ...agencyRow(), user_type: "Location", user_id: "ana" }, (db: FakeTables) => install(db, LOCATION_TOKEN)],
	] as const) {
		const db = fakeTables({ ghl_connections: [connection], ghl_locations: [locationRow("LOC1", { is_active: false })] });
		const notice = await over(db, () => getGhlLocationActivation("LOC1"));
		assert.equal(notice?.needed, true, label);
		assert.match(notice?.installUrl ?? "", /\/location\/LOC1\/integration\/app123\//, label);
		endsOnSuccessPage(await again(db), label);
		assert.deepEqual(await over(db, () => getGhlLocationActivation("LOC1")), { needed: false, installUrl: null }, label);
		assert.equal((await loadLocationAccounts(db.client, ["LOC1"])).get("LOC1")?.primaryUserId, "ana", label);
	}
});
