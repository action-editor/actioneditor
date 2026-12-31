/**
 * Which HighLevel locations an account may use (lib/ghl/location-access.ts), and that the routes ask that rule. The
 * clients of one agency are all linked to the agency's connection, and its install gives every one of its locations a
 * token that works: without the rule each client could list, delete and post in the others' locations.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import "./helpers/shared-location";
import { locationsOfAccounts, mayUseLocation, mayUseSubaccount, peopleOfLocations, uploadLocations, usableLocation, usableLocations } from "../lib/ghl/location-access";
import { TEMPLATE_THUMBNAIL_KIND } from "../lib/storage/object-ledger";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { callRoute } from "./helpers/route-call";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";

process.env.GHL_SHARED_SECRET ||= "location-access-test-secret";
process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

type Row = Record<string, unknown>;
const inADay = () => new Date(Date.now() + 24 * 3600_000).toISOString();
/** The agency's own install, made by "boss". */
const agency = (more: Row = {}) => ({ id: "conn-1", company_id: "co-1", user_id: "boss", user_type: "Company", access_token: "agency-at", refresh_token: "agency-rt", token_expires_at: inADay(), revoked_at: null, ...more });
let made = 0;
/** A location of the agency, switched on with a token of its own; each is newer than the one before. */
const location = (location_id: string, user_id: string | null, more: Row = {}) => ({ id: `row-${location_id}`, connection_id: "conn-1", location_id, location_name: location_id, user_id, access_token: `at-${location_id}`, refresh_token: "rt", token_expires_at: inADay(), is_active: true, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, made++)).toISOString(), ...more });
const link = (user_id: string, connection_id = "conn-1") => ({ id: `link-${user_id}-${connection_id}`, connection_id, user_id, created_at: "2026-01-01T00:00:00Z" });
/** Signed in inside this location in HighLevel, or with "" in the agency's own view. */
const signedIn = (user_id: string, location_id: string, created_at = "2026-01-02T00:00:00Z") => ({ id: `${user_id}@${location_id}`, company_id: location_id ? "" : "co-1", location_id, user_id, hl_user_id: "", created_at });
/** Connected this location, or installed the app for this agency, with this site's link. */
const connected = (user_id: string, id: string, created_at = "2026-01-02T00:00:00Z") => ({ id: `${user_id}+${id}`, company_id: `install:${id}`, location_id: "", user_id, hl_user_id: "", created_at });

/**
 * An agency with four clients' locations. "staff" was signed in in the agency's own view and "former" installed the app
 * for it before "boss" did. "ana" is the account of loc-a, "carl" was signed in at loc-b and "dora" connected loc-c.
 * "eve" is linked and was seen nowhere. "gone" was signed in at loc-a and is linked no more, nor is the account of loc-d.
 */
const world = (more: Record<string, Row[]> = {}) =>
	fakeTables({
		ghl_connections: [agency()],
		ghl_locations: [location("loc-a", "ana"), location("loc-b", null), location("loc-c", null), location("loc-d", "removed")],
		ghl_connection_users: ["boss", "staff", "former", "ana", "carl", "dora", "eve"].map((id) => link(id)),
		ghl_subaccount_users: [signedIn("staff", ""), connected("former", "co-1"), signedIn("carl", "loc-b"), connected("dora", "loc-c"), signedIn("gone", "loc-a")],
		...more,
	});
const ties = async (db: FakeTables, userId: string) => Object.fromEntries((await usableLocations(db.client, userId)).map((l) => [l.location_id, l.owned ? `${l.tie}, own` : l.tie]));
const everywhere = (tie: string) => ({ "loc-d": tie, "loc-c": tie, "loc-b": tie, "loc-a": tie });

test("an account may use the locations it belongs to, and all of them only when it belongs to the agency", async () => {
	const db = world();
	for (const [who, may] of [
		["boss", everywhere("agency, own")],
		["staff", everywhere("agency")],
		["former", everywhere("agency")],
		["ana", { "loc-a": "account, own" }],
		["carl", { "loc-b": "here" }],
		["dora", { "loc-c": "here, own" }],
		["eve", {}],
		["gone", {}],
		["removed", {}],
		["nobody", {}],
	] as const) {
		assert.deepEqual(await ties(db, who), may, who);
		for (const id of ["loc-a", "loc-b", "loc-c", "loc-d", "loc-none"]) {
			assert.equal(await mayUseLocation(db.client, who, id), id in may, `${who} ${id}`);
			assert.equal((await usableLocation(db.client, who, id))?.id ?? null, id in may ? `row-${id}` : null, `${who} ${id}`);
		}
	}
	// The newest first.
	assert.deepEqual((await usableLocations(db.client, "boss")).map((l) => l.location_id), ["loc-d", "loc-c", "loc-b", "loc-a"]);
	// The same from the other side.
	const all = await peopleOfLocations(db.client, ["loc-a", "loc-b", "loc-c", "loc-d", "loc-none"]);
	const agencys = { boss: "agency", staff: "agency", former: "agency" };
	assert.deepEqual(Object.fromEntries([...all].map(([id, people]) => [id, Object.fromEntries(people)])), {
		"loc-a": { ana: "account", ...agencys },
		"loc-b": { carl: "here", ...agencys },
		"loc-c": { dora: "here", ...agencys },
		"loc-d": agencys,
	});
	const each = await locationsOfAccounts(db.client, ["ana", "staff", "eve"]);
	assert.deepEqual([...each].map(([who, ids]) => [who, [...ids].sort()]), [["ana", ["loc-a"]], ["staff", ["loc-a", "loc-b", "loc-c", "loc-d"]], ["eve", []]]);
});

test("the people of a location come in the order in which they were first signed in there", async () => {
	const db = world({ ghl_subaccount_users: [signedIn("carl", "loc-a", "2026-01-05T00:00:00Z"), connected("dora", "loc-a", "2026-01-04T00:00:00Z"), signedIn("eve", "loc-a", "2026-01-03T00:00:00Z")] });
	assert.deepEqual([...((await peopleOfLocations(db.client, ["loc-a"])).get("loc-a") ?? [])].filter(([, tie]) => tie === "here").map(([who]) => who), ["eve", "dora", "carl"]);
});

test("the account on a connection that one client's install or visit made is not the agency's", async () => {
	for (const connection of [{ user_type: "Location" }, { access_token: "pending" }, { access_token: "pending-link" }]) {
		const db = world({ ghl_connections: [agency({ user_id: "ana", ...connection })] });
		assert.deepEqual(await ties(db, "ana"), { "loc-a": "account, own" }, JSON.stringify(connection));
		assert.deepEqual(await ties(db, "carl"), { "loc-b": "here" });
		// Somebody signed in in the agency's own view belongs to it all the same.
		assert.deepEqual(await ties(db, "staff"), everywhere("agency"));
	}
});

test("a link to the connection a location had of its own is enough for that location, also once it is on its agency's", async () => {
	const own = agency({ id: "conn-own", company_id: "loc:loc-b", user_id: "carl", access_token: "pending-link" });
	for (const connection_id of ["conn-own", "conn-1"]) {
		const db = world({
			ghl_connections: [agency(), own],
			ghl_locations: [location("loc-a", "ana"), location("loc-b", null, { connection_id })],
			ghl_connection_users: [link("ana"), link("zoe"), link("ben", "conn-own")],
			ghl_subaccount_users: [],
		});
		assert.deepEqual([await ties(db, "ben"), await ties(db, "zoe"), await ties(db, "ana")], [{ "loc-b": "here" }, {}, { "loc-a": "account, own" }], connection_id);
		assert.deepEqual([...((await peopleOfLocations(db.client, ["loc-b"])).get("loc-b") ?? [])], [["ben", "here"]], connection_id);
		assert.equal((await usableLocation(db.client, "ben", "loc-b"))?.company_id, connection_id === "conn-own" ? "loc:loc-b" : "co-1");
	}
});

test("a location that is off is nobody's to reach, and one without a token of its own takes no uploads", async () => {
	const db = world({
		ghl_locations: [location("loc-a", "ana", { is_active: false }), location("loc-b", "ana", { access_token: "pending-link" }), location("loc-c", "ana"), location("loc-d", "ana", { access_token: "pending" })],
	});
	const ids = async (state?: "on" | "connected") => (await usableLocations(db.client, "ana", { state })).map((l) => l.location_id);
	assert.deepEqual([await ids(), await ids("on"), await ids("connected")], [["loc-d", "loc-c", "loc-b", "loc-a"], ["loc-d", "loc-c", "loc-b"], ["loc-c"]]);
	assert.equal(await usableLocation(db.client, "ana", "loc-a"), null);
	assert.equal(await mayUseLocation(db.client, "ana", "loc-a"), true, "her posts there are still hers");
	assert.deepEqual((await uploadLocations(db.client, "ana")).map((l) => l.location_id), ["loc-c"]);
});

test("a person's files go where their own row or sign-in is, never to a location they reach only for the agency", async () => {
	const uploads = async (db: FakeTables, who: string) => (await uploadLocations(db.client, who)).map((l) => l.location_id);
	const db = world({
		ghl_locations: [location("loc-a", "ana"), location("loc-b", null), location("loc-c", "ana"), location("loc-d", null), location(SHARED_GHL_LOCATION_ID, "ana")],
		ghl_subaccount_users: [signedIn("staff", ""), signedIn("staff", "loc-b"), signedIn("ana", "loc-d"), signedIn("carl", "loc-b"), signedIn("carl", "loc-d")],
	});
	assert.deepEqual(await uploads(db, "ana"), ["loc-c", "loc-a"], "the locations that are hers before one she was signed in at; the shared one is nobody's own");
	assert.deepEqual(await uploads(db, "carl"), ["loc-d", "loc-b"]);
	assert.deepEqual(await uploads(db, "staff"), ["loc-b"]);
	assert.deepEqual([await uploads(db, "boss"), await uploads(db, "eve")], [[], []]);
});

test("a request that names a place: a location we hold decides by itself, a company beside another place opens no location", async (t) => {
	const db = world();
	db.tables.ghl_connections.push(agency({ id: "conn-2", company_id: "co-2", user_id: "zed" }), agency({ id: "conn-own", company_id: "loc:loc-own", user_id: "ben" }));
	db.tables.ghl_connection_users.push(link("zed", "conn-2"), link("ben", "conn-own"));
	play(t, db);
	for (const [who, companyId, locationId, may] of [
		["ana", "co-1", "loc-a", true],
		["ana", null, "loc-a", true],
		["ana", "co-1", "loc-b", false],
		["ana", null, "loc-b", false],
		["staff", "co-1", "loc-b", true],
		["zed", "co-2", "loc-b", false],
		// No location, or one nobody has connected here: it reaches the account's own things only.
		["ana", "co-1", null, true],
		["ana", "co-1", "loc-new", true],
		["zed", "co-1", null, false],
		["zed", "co-1", "loc-new", false],
		// We hold the location's own connection and no more of it: that one decides.
		["ana", "co-1", "loc-own", false],
		["ben", "co-1", "loc-own", true],
		// We hold nothing of the place.
		["ana", null, "loc-new", null],
		["ana", "co-9", "loc-new", null],
		["ana", null, null, null],
	] as const) {
		assert.equal(await mayUseSubaccount(db.client, who, companyId, locationId), may, `${who} ${companyId} ${locationId}`);
	}
});

test("what cannot be read opens nothing", async (t) => {
	const unread = { data: null, error: { message: "canceling statement due to statement timeout" } };
	for (const table of ["ghl_connection_users", "ghl_locations", "ghl_connections", "ghl_subaccount_users"]) {
		const db = world();
		play(t, db);
		const failed: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve(unread).then(ok) };
		for (const step of ["select", "in", "eq", "neq", "order", "range"]) failed[step] = () => failed;
		const client = { from: (name: string) => (name === table ? failed : db.client.from(name)) } as unknown as typeof db.client;
		for (const read of [
			() => usableLocations(client, "ana"),
			() => usableLocation(client, "ana", "loc-a"),
			() => mayUseLocation(client, "ana", "loc-a"),
			() => uploadLocations(client, "ana"),
			() => locationsOfAccounts(client, ["ana"]),
			() => peopleOfLocations(client, ["loc-a"]),
			() => mayUseSubaccount(client, "ana", "co-1", "loc-a"),
		]) {
			await assert.rejects(read(), /could not be read: canceling statement/, `${table} ${read}`);
		}
		// The page says that it failed, and does not show that the account has no locations.
		const answer = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
			new URL(new Request(input, init).url).pathname === `/rest/v1/${table}` ? Response.json(unread.error, { status: 500 }) : answer(input, init)) as typeof fetch;
		const { GET } = await import("../app/api/ghl/locations/mine/route");
		assert.equal((await callRoute(GET, "/api/ghl/locations/mine", { userId: "ana" })).status, 500, table);
	}
});

test("everybody is found where the database answers a read in parts", async () => {
	const many = Array.from({ length: 1_500 }, (_, i) => `person-${i}`);
	const places = Array.from({ length: 250 }, (_, i) => `loc-${i}`);
	const db = fakeTables({
		ghl_connections: [agency()],
		ghl_locations: places.map((id) => location(id, null)),
		ghl_connection_users: ["boss", ...many].map((id) => link(id)),
		ghl_subaccount_users: [...many.map((id) => signedIn(id, "loc-0")), ...places.map((id) => signedIn("person-0", id)).slice(1)],
	});
	// PostgREST gives a thousand rows at most, whatever is asked for.
	const capped = {
		from: (table: string) => {
			const query = db.client.from(table);
			const range = query.range.bind(query);
			query.range = (first: number, last: number) => range(first, Math.min(last, first + 999));
			return query;
		},
	} as unknown as typeof db.client;
	assert.equal((await peopleOfLocations(capped, ["loc-0"])).get("loc-0")?.size, 1_501, "and the agency's own account");
	assert.equal((await usableLocations(capped, "person-0")).length, 250);
	assert.equal((await usableLocations(capped, "person-0", { only: places })).length, 250);
});

/* ------------------------------------------------------------------ the routes */

const realFetch = globalThis.fetch;
/**
 * Answers the Supabase client from these tables, and HighLevel for any location: with one file, or with what `folders`
 * has in a folder. Returns what HighLevel was asked, with whose token.
 */
function play(t: TestContext, db: FakeTables, folders?: Record<string, Row[]>): string[] {
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	const asked: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.host === "sb.test") return fakeRest(db, request);
		assert.equal(url.host, "services.leadconnectorhq.com");
		asked.push(`${request.method} ${url.pathname} ${request.headers.get("authorization")}`);
		if (url.pathname.endsWith("/accounts")) return Response.json({ success: true, results: { accounts: [{ id: `page-${url.pathname.split("/")[2]}`, name: "Page", platform: "facebook", type: "page" }] } });
		if (url.pathname === "/medias/files") return Response.json({ files: folders ? (folders[url.searchParams.get("parentId") ?? ""] ?? []).filter((f) => f.type === url.searchParams.get("type")) : [{ _id: "file-1", name: "contract.pdf", type: "file" }] });
		if (url.pathname === "/medias/folder") return Response.json({ _id: "folder-1" });
		return Response.json({});
	}) as typeof fetch;
	return asked;
}

/** What each route of the site does with a location that a request names. */
const ROUTES: Record<string, (userId: string, locationId: string) => Promise<{ status: number; json: Row }>> = {
	browse: async (userId, id) => callRoute((await import("../app/api/ghl/media/browse/route")).GET, `/api/ghl/media/browse?location_id=${id}&refresh=1`, { userId }),
	"create-folder": async (userId, id) => callRoute((await import("../app/api/ghl/media/create-folder/route")).POST, "/api/ghl/media/create-folder", { userId, method: "POST", body: { location_id: id, name: "New" } }),
	delete: async (userId, id) => callRoute((await import("../app/api/ghl/media/delete/route")).POST, "/api/ghl/media/delete", { userId, method: "POST", body: { location_id: id, media_id: "file-1" } }),
	move: async (userId, id) => callRoute((await import("../app/api/ghl/media/move/route")).POST, "/api/ghl/media/move", { userId, method: "POST", body: { location_id: id, media_id: "file-1", name: "contract.pdf" } }),
	"upload-target": async (userId, id) => callRoute((await import("../app/api/ghl/media/upload-target/route")).POST, "/api/ghl/media/upload-target", { userId, method: "POST", body: { location_id: id } }),
};

test("a client of an agency gets the same answer about another client's location as about one that is not there", async (t) => {
	const db = world();
	const asked = play(t, db);
	for (const [name, ask] of Object.entries(ROUTES)) {
		const nowhere = await ask("ana", "loc-none");
		assert.deepEqual(nowhere, { status: 404, json: { error: "Location not found or not accessible" } }, name);
		for (const [who, theirs] of [["ana", "loc-b"], ["carl", "loc-a"], ["dora", "loc-b"], ["eve", "loc-a"], ["gone", "loc-a"]]) assert.deepEqual(await ask(who, theirs), nowhere, `${name}: ${who} at ${theirs}`);
	}
	assert.deepEqual([...asked], [], "HighLevel is asked nothing");
	// Each of them reaches their own, and the agency's people all of them.
	for (const [name, ask] of Object.entries(ROUTES)) {
		for (const [who, id] of [["ana", "loc-a"], ["carl", "loc-b"], ["dora", "loc-c"], ["staff", "loc-a"], ["boss", "loc-d"]]) {
			asked.length = 0;
			assert.equal((await ask(who, id)).status, 200, `${name}: ${who} at ${id}`);
			assert.ok(asked.every((a) => a.endsWith(`Bearer at-${id}`)), `${name}: ${asked.join(", ")}`);
			assert.equal(asked.length > 0, !["upload-target", "move"].includes(name), name);
		}
	}
});

test("a person's uploads and renders go to a location of their own, else to the shared one, and never to another client's", async (t) => {
	const { highLevelAccountStore } = await import("../integrations/highlevel/storage");
	// The newest of the agency's locations is a client's whom none of the others is.
	const db = world({
		ghl_locations: [location(SHARED_GHL_LOCATION_ID, null, { connection_id: "conn-shared" }), location("loc-a", "ana"), location("loc-b", null), location("loc-c", null), location("loc-d", "zoe")],
		users: ["ana", "carl", "staff", "boss", "eve"].map((id) => ({ id, preferred_ghl_location_id: null })),
	});
	play(t, db);
	const [warn, error] = [console.warn, console.error];
	t.after(() => {
		[console.warn, console.error] = [warn, error];
	});
	const goes = async (userId: string, page?: string, area?: "my-files") => {
		const to = await highLevelAccountStore.place({ userId, area, where: "test", pathPrefix: "", activeGhlContext: page ? { locationId: page } : null });
		return "skip" in to ? to.skip : to.place.data.shared ? "shared" : to.place.data.locationId;
	};
	const uploadAndRender = async (userId: string) => [await goes(userId, undefined, "my-files"), await goes(userId)];
	for (const [who, where] of [["ana", "loc-a"], ["carl", "loc-b"], ["dora", "loc-c"], ["staff", "shared"], ["boss", "shared"], ["eve", "shared"]]) assert.deepEqual(await uploadAndRender(who), [where, where], who);
	// Where an agency has one client only, that client's location is still not its people's.
	const all = db.tables.ghl_locations;
	db.tables.ghl_locations = all.slice(0, 2);
	assert.deepEqual([await uploadAndRender("staff"), await uploadAndRender("boss"), await uploadAndRender("ana")], [["shared", "shared"], ["shared", "shared"], ["loc-a", "loc-a"]]);
	db.tables.ghl_locations = all;
	// Of several, the newest for uploads and none of them for renders.
	db.tables.ghl_subaccount_users.push(signedIn("carl", "loc-c"));
	assert.deepEqual(await uploadAndRender("carl"), ["loc-c", "shared"]);
	// The location of the page, then the one the person has saved, each only if it is one they may use.
	assert.deepEqual([await goes("ana", "loc-a"), await goes("ana", "loc-b"), await goes("staff", "loc-d")], ["loc-a", "shared", "loc-d"]);
	const saved = (id: string) => {
		for (const user of db.tables.users) user.preferred_ghl_location_id = id;
	};
	saved("loc-b");
	assert.deepEqual([await goes("ana"), await goes("ana", "loc-a"), await goes("carl"), await goes("carl", "loc-c"), await goes("carl", "loc-d")], ["shared", "loc-a", "loc-b", "loc-c", "loc-b"]);
	// Who may use what cannot be read: nobody's location is taken.
	console.warn = console.error = () => undefined;
	const answer = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
		new URL(new Request(input, init).url).pathname.endsWith("/ghl_connection_users") ? Response.json({ message: "the read broke off" }, { status: 500 }) : answer(input, init)) as typeof fetch;
	assert.deepEqual(await uploadAndRender("ana"), ["shared", "shared"]);
});

test("a location's token, its files and its posting accounts go to its own people", async (t) => {
	const { getValidTokenForLocation } = await import("../lib/ghl");
	const { importOwnHighLevelAccounts } = await import("../lib/ghl/own-accounts");
	const { listProviderFolder } = await import("../lib/mcp/provider-list");
	const { GET: mine } = await import("../app/api/ghl/locations/mine/route");
	const { GET: posts } = await import("../app/api/ghl/scheduled-posts/route");
	const { listLinkedGhlLocationsForUser } = await import("../lib/storage/destination");
	const receipt = (user_id: string, external_workspace_id: string) => ({ id: `${user_id}-${external_workspace_id}`, user_id, publisher: "highlevel", source: "direct", status: "scheduled", external_workspace_id, external_post_id: "p", platforms: [], created_at: inADay() });
	const db = world({ publish_receipts: [receipt("ana", "loc-a"), receipt("ana", "loc-b")] });
	const asked = play(t, db);
	for (const [who, theirs] of [["ana", ["loc-a"]], ["carl", ["loc-b"]], ["dora", ["loc-c"]], ["eve", []], ["staff", ["loc-a", "loc-b", "loc-c", "loc-d"]]] as const) {
		for (const id of ["loc-a", "loc-b", "loc-c", "loc-d", "loc-none"]) {
			const token = getValidTokenForLocation(who, id);
			const files = listProviderFolder({ supabase: db.client, userId: who, provider: "HighLevel", sourceId: id, fresh: true });
			if ((theirs as readonly string[]).includes(id)) {
				assert.equal((await token).token, `at-${id}`);
				assert.equal((await files).length, 1);
			} else {
				await assert.rejects(token, /^Error: GHL location not found$/, `${who} ${id}`);
				await assert.rejects(files, /Location not found or not accessible/, `${who} ${id}`);
			}
		}
		asked.length = 0;
		db.tables.user_social_connections = [];
		assert.deepEqual((await importOwnHighLevelAccounts(db.client, who)).map((r) => [r.locationId, r.imported]).sort(), theirs.map((id) => [id, 1]), who);
		assert.deepEqual(db.tables.user_social_connections.map((c) => c.ghl_account_id).sort(), theirs.map((id) => `page-${id}`), who);
		assert.equal(asked.length, theirs.length);
		assert.deepEqual(await importOwnHighLevelAccounts(db.client, who, { locationIds: ["loc-none"] }), []);
		const listed = (await callRoute(mine, "/api/ghl/locations/mine", { userId: who })).json.locations as Row[];
		assert.deepEqual(listed.map((l) => l.location_id), theirs, who);
		assert.deepEqual((await listLinkedGhlLocationsForUser(who)).map((l) => l.locationId).sort(), theirs, who);
	}
	// None of the shared location's accounts, nor of one without a token of its own: HighLevel is not asked for them.
	db.tables.ghl_locations.push(location(SHARED_GHL_LOCATION_ID, "ana"), location("loc-e", "ana", { access_token: "pending-link" }), location("loc-f", "ana", { is_active: false }));
	asked.length = 0;
	assert.deepEqual((await importOwnHighLevelAccounts(db.client, "ana")).map((r) => r.locationId), ["loc-a"]);
	assert.equal(asked.length, 1);
	const postsAt = async (id: string) => ((await callRoute(posts, `/api/ghl/scheduled-posts?locationId=${id}`, { userId: "ana" })).json.posts as Row[]).length;
	assert.deepEqual([await postsAt("loc-a"), await postsAt("loc-b"), await postsAt("loc-none")], [1, 0, 0]);
});

test("what a browser reports of its own upload names no other file, and a replaced thumbnail's delete reaches the file at its own address alone", async (t) => {
	const { POST: report } = await import("../app/api/editor/record-direct-upload/route");
	const { removeReplacedThumbnail } = await import("../lib/template/thumbnail-cleanup");
	const [warn, error] = [console.warn, console.error];
	t.after(() => {
		[console.warn, console.error] = [warn, error];
	});
	console.warn = console.error = () => undefined;
	const [own, theirs] = ["a".repeat(24), "b".repeat(24)];
	const address = `https://files.leadconnectorhq.com/file/${own}/thumb.png`;
	const older = "https://assets.cdn.filesafe.space/loc-a/media/thumb.png";
	/** Eve's ledger row for the thumbnail of her template "t". */
	const row = (url: string, ghl_media_id: string | null, ghl_location_id: string, created_at = "2026-12-01T00:00:00Z", kind = TEMPLATE_THUMBNAIL_KIND) => ({ id: "row", user_id: "eve", provider: "ghl", store: "highlevel", url, ghl_media_id, ghl_location_id, filename: "thumb_t.png", created_at, deleted_at: null, ref: { media_id: ghl_media_id, location_id: ghl_location_id }, kind });
	for (const [what, record, deleted] of [
		["the file at the address", row(address, own, "loc-a"), true],
		["another file", row(address, theirs, "loc-b"), false],
		["an address from before they named the file", row(older, theirs, "loc-a", "2026-11-01T00:00:00Z"), true],
		["the same, for another location", row(older, theirs, "loc-b", "2026-11-01T00:00:00Z"), false],
		["the same, reported since", row(older, theirs, "loc-a"), false],
		["an address elsewhere", row("https://mine.example/loc-a/thumb.png", theirs, "loc-a", "2026-11-01T00:00:00Z"), false],
	] as const) {
		const db = world({ storage_objects: [record], shotstack_templates: [] });
		const asked = play(t, db);
		assert.equal(await removeReplacedThumbnail({ userId: "eve", templateId: "t", previousUrl: record.url, newUrl: "new" }, { supabase: db.client as never }), deleted ? "removed" : "failed", what);
		assert.deepEqual(asked, deleted ? [`DELETE /medias/${record.ghl_media_id} Bearer at-loc-a`] : [], what);
	}
	// What a browser reported is never a thumbnail that this server saved, though it names its file truthfully: an imported
	// template can have anybody's file for its thumbnail.
	for (const kind of ["asset", "thumbnail"]) {
		const db = world({ storage_objects: [row(address, own, "loc-a", undefined, kind)], shotstack_templates: [] });
		const asked = play(t, db);
		assert.equal(await removeReplacedThumbnail({ userId: "eve", templateId: "t", previousUrl: address, newUrl: "new" }, { supabase: db.client as never }), "not-ours", kind);
		assert.deepEqual(asked, [], kind);
	}
	const db = world({ storage_objects: [row(address, own, "loc-a")] });
	play(t, db);
	const says = async (body: Row) => (await callRoute(report, "/api/editor/record-direct-upload", { userId: "eve", method: "POST", body })).status;
	assert.equal(await says({ url: address, mediaId: theirs, locationId: "loc-b", filename: "thumb_t.png" }), 403);
	assert.equal(await says({ url: address, mediaId: own, locationId: "loc-a", filename: "again.png" }), 200);
	assert.equal(await says({ url: "https://files.leadconnectorhq.com/file/c/new.mp4", mediaId: "c", locationId: "loc-a" }), 200);
	assert.deepEqual(db.tables.storage_objects.map((r) => [r.ghl_media_id, r.ghl_location_id, r.filename]), [[own, "loc-a", "again.png"], ["c", "loc-a", null]]);
	// Whose the address or the file is cannot be read: the report is not taken.
	const answer = globalThis.fetch;
	for (const asksBy of ["url", "ghl_media_id"]) {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			return request.method === "GET" && new URL(request.url).searchParams.has(asksBy) ? Response.json({ message: "the read broke off" }, { status: 500 }) : answer(request);
		}) as typeof fetch;
		assert.equal(await says({ url: address, mediaId: own, locationId: "loc-a" }), 403, asksBy);
	}
});

test("a take or an export that a browser reports takes over no other account's upload record", async (t) => {
	const { POST: complete } = await import("../app/api/recorder/complete/route");
	const { POST: confirm } = await import("../app/api/editor/shotstack/confirm-upload/route");
	const { mintRecorderToken } = await import("../lib/recorder/auth");
	const at = (id: string) => `https://files.leadconnectorhq.com/file/${id}/x.mp4`;
	const theirs = { id: "row", user_id: "ana", provider: "ghl", store: "highlevel", url: at("hers"), ghl_media_id: "hers", ghl_location_id: "loc-a", filename: "hers.mp4", kind: "source" };
	const db = world({ users: [{ id: "eve", library_id: "library" }], storage_objects: [theirs], shotstack_renders: [] });
	play(t, db);
	const doors: Record<string, (url: string, fileId: string) => Promise<{ status: number }>> = {
		take: (url, fileId) => callRoute(complete, "/api/recorder/complete", { method: "POST", body: { token: mintRecorderToken({ userId: "eve" }), url, name: "eves.mp4", fileId } }),
		export: (url, fileId) => callRoute(confirm, "/api/editor/shotstack/confirm-upload", { userId: "eve", method: "POST", body: { file_url: url, ghl_direct: true, ghl_url: url, ghl_media_id: fileId, ghl_location_id: "loc-b", template_id: "t", render_id: `r-${fileId}` } }),
	};
	for (const [what, says] of Object.entries(doors)) {
		const before = JSON.stringify(db.tables.storage_objects);
		// Her address, with her file, with another one or with none, and her file at an address that is on no record.
		for (const [url, fileId] of [[at("hers"), "hers"], [at("hers"), "eves"], [at("hers"), ""], [at("elsewhere"), "hers"]]) {
			assert.equal((await says(url, fileId)).status, 200, `${what} ${url} ${fileId}`);
			assert.equal(JSON.stringify(db.tables.storage_objects), before, `${what} ${url} ${fileId}`);
		}
		// Their own is recorded, and once more on the same record.
		for (let i = 0; i < 2; i++) assert.equal((await says(at(what), what)).status, 200);
		assert.deepEqual(db.tables.storage_objects.filter((r) => r.url === at(what)).map((r) => [r.user_id, r.ghl_media_id, r.kind]), [["eve", what, what === "take" ? "recording" : "render"]]);
	}
});

test("no browser can report a file as a kind that only this server gives", async (t) => {
	const { POST: report } = await import("../app/api/editor/record-direct-upload/route");
	const { POST: confirm } = await import("../app/api/editor/shotstack/confirm-upload/route");
	const { workflowSaveArgs, WORKFLOW_SAVE_ARG } = await import("../lib/fleet/workflow-stamp");
	const { signGhlUploadReceipt } = await import("../integrations/highlevel/upload-relay");
	process.env.GHL_WORKFLOW_ACTION_SECRET ||= "workflow-test-secret";
	const db = world({ users: [{ id: "eve", library_id: "library" }], storage_objects: [], shotstack_renders: [] });
	play(t, db);
	const stamp = (workflowSaveArgs({ target: "highlevel", scope: "location", id: "loc-a", location: "loc-a" }, "eve") as Row)[WORKFLOW_SAVE_ARG];
	const at = (id: string) => `https://files.leadconnectorhq.com/file/${id}/x.png`;
	for (const [i, [said, recorded]] of [[TEMPLATE_THUMBNAIL_KIND, "asset"], ["trial-output", "asset"], ["thumbnail", "thumbnail"], [undefined, "asset"]].entries()) {
		assert.equal((await callRoute(report, "/api/editor/record-direct-upload", { userId: "eve", method: "POST", body: { url: at(`report-${i}`), mediaId: `report-${i}`, locationId: "loc-a", kind: said } })).status, 200);
		const ghl_receipt = signGhlUploadReceipt({ userId: "eve", locationId: "loc-a", mediaId: `step-${i}`, url: at(`step-${i}`), name: "x.png", sizeBytes: 7 });
		assert.equal((await callRoute(confirm, "/api/editor/shotstack/confirm-upload", { userId: "eve", method: "POST", body: { workflow_save: stamp, ghl_receipt, template_id: "t", render_id: `r-${i}`, kind: said } })).status, 200);
		const kinds = Object.fromEntries(db.tables.storage_objects.map((r) => [r.ghl_media_id, r.kind]));
		assert.deepEqual([kinds[`report-${i}`], kinds[`step-${i}`]], [recorded, said ? recorded : "render"], said);
	}
	// An upload to another store, which the same route records.
	assert.doesNotMatch(readFileSync("app/api/editor/record-direct-upload/route.ts", "utf8"), /\bkind: (?!reportedKind\()/);
});

test("a file that a browser named is deleted only for an account that could delete it by hand", async (t) => {
	const { highLevelAccountStore } = await import("../integrations/highlevel/storage");
	const { POST: file } = await import("../app/api/ai-content/file-generated/route");
	const [warn, error] = [console.warn, console.error];
	t.after(() => {
		[console.warn, console.error] = [warn, error];
	});
	console.warn = console.error = () => undefined;
	const [own, theirs] = ["a".repeat(24), "b".repeat(24)];
	const address = (id: string) => `https://files.leadconnectorhq.com/file/${id}/x.png`;
	const db = world({
		users: [{ id: "eve", ghl_shared_folder_id: "folder-eve", ghl_shared_folder_checked_at: new Date().toISOString(), ghl_shared_folder_copies: [] }],
		mcp_jobs: [own, theirs].map((id) => ({ id: `job-${id}`, user_id: "eve", tool: "editor_generate_image", status: "done", args: {}, result: { kept: [{ url: address(id), ghlMediaId: id, ghlLocationId: SHARED_GHL_LOCATION_ID }] } })),
	});
	db.tables.ghl_locations.push(location(SHARED_GHL_LOCATION_ID, null));
	const asked = play(t, db, { "folder-eve": [{ _id: own, name: "x.png", type: "file", parentId: "folder-eve" }], "folder-carl": [{ _id: theirs, name: "x.png", type: "file", parentId: "folder-carl" }] });
	const deleted = () => asked.splice(0).filter((a) => a.startsWith("DELETE"));
	// A row of the upload ledger whose address names its file, as scripts/reconcile-storage-orphans.ts finds it.
	const byRow = (userId: string, id: string, location_id: string) => highLevelAccountStore.deleteObject?.({ media_id: id, location_id }, { userId, url: address(id), kind: "asset", createdAt: "2026-12-01T00:00:00Z" });
	for (const [who, id, at, may] of [
		["ana", own, "loc-a", true],
		["ana", own, "loc-b", false],
		["eve", own, "loc-a", false],
		["eve", own, SHARED_GHL_LOCATION_ID, true],
		["eve", theirs, SHARED_GHL_LOCATION_ID, false],
	] as const) {
		if (may) await byRow(who, id, at);
		else await assert.rejects(byRow(who, id, at) ?? Promise.resolve(), /may not delete this file/, `${who} ${id} ${at}`);
		assert.deepEqual(deleted(), may ? [`DELETE /medias/${id} Bearer at-${at}`] : [], `${who} ${id} ${at}`);
	}
	// A made picture that a job's result names, which the tab that ran the job wrote: filing it deletes the file it is copied from.
	const files = async (id: string) => ((await callRoute(file, "/api/ai-content/file-generated", { userId: "eve", method: "POST", body: { jobId: `job-${id}`, folderId: "folder-new" } })).json.savedTo as Row).error;
	assert.equal(await files(theirs), "This picture is not in your My Files");
	assert.equal(await files(own), "That folder is not in your My Files");
	assert.deepEqual(deleted(), []);
	// One that this server uploaded a moment ago is not looked for: HighLevel may not list it yet.
	const { fileGeneratedIntoMyFiles } = await import("../lib/storage/generated-save-to");
	const fresh = { userId: "eve", saveTo: { provider: "SharedStorage", folderId: "folder-new" }, url: address(theirs), ghlMediaId: theirs, locationId: SHARED_GHL_LOCATION_ID, name: "x.jpg", contentType: "image/jpeg", ledgerKind: "generated", justUploaded: true } as const;
	assert.deepEqual(await fileGeneratedIntoMyFiles(fresh), { status: "failed", folderId: "folder-new", error: "That folder is not in your My Files" });
	assert.match(readFileSync("lib/mcp/persist-generated.ts", "utf8"), /ghlMediaId: copied\.mediaId,[^}]*justUploaded: true,/);
	// Whose it is cannot be read: it stays.
	const answer = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(new Request(input, init).url);
		return url.pathname === "/medias/files" || url.pathname.endsWith("/ghl_connection_users") ? Response.json({ message: "the read broke off" }, { status: 500 }) : answer(input, init);
	}) as typeof fetch;
	for (const [who, at] of [["ana", "loc-a"], ["eve", SHARED_GHL_LOCATION_ID]]) await assert.rejects(byRow(who, own, at) ?? Promise.resolve(), who);
	assert.equal(await files(own), "This picture is not in your My Files");
	assert.deepEqual(deleted(), []);
});
