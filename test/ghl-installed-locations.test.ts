/**
 * After an agency install, the sub-accounts HighLevel lists as installed are
 * connected without anyone typing a location id (lib/ghl/installed-locations.ts).
 * A location's workflows run as its account (`ghl_locations.user_id`), so one that
 * has an account keeps it, whoever connects the location again. Only an account of
 * another agency stays behind when the location comes from there.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { connectAgencyLocations, listInstalledLocations, notConnectedHere } from "@/lib/ghl/installed-locations";
import { fakeTables } from "./helpers/fake-tables";

test("the sub-accounts that have the app are read with the agency's token, page by page", async () => {
	// Asks with the agency token, our app id, isInstalled=true; pages; skips false rows.
	const calls: Array<{ url: URL; headers: Record<string, string> }> = [];
	const pages = [
		{
			locations: [
				...Array.from({ length: 100 }, (_, i) => ({ _id: `loc${i}`, name: `Sub ${i}`, isInstalled: true })),
			],
			count: 102,
		},
		{ locations: [{ _id: "locX", name: " Shared ", isInstalled: true }, { _id: "locOff", isInstalled: false }], count: 102 },
	];
	const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({ url, headers: init?.headers as Record<string, string> });
		const page = Number(url.searchParams.get("skip")) / 100;
		return new Response(JSON.stringify(pages[page] ?? { locations: [] }), { status: 200 });
	}) as typeof fetch;
	const listed = await listInstalledLocations("agency-tok", "comp1", { appId: "app1", fetchImpl: fakeFetch });
	assert.equal(calls.length, 2, "second page fetched, then stopped at count");
	assert.equal(calls[0].url.pathname, "/oauth/installedLocations");
	assert.equal(calls[0].url.searchParams.get("companyId"), "comp1");
	assert.equal(calls[0].url.searchParams.get("appId"), "app1");
	assert.equal(calls[0].url.searchParams.get("isInstalled"), "true");
	assert.equal(calls[0].headers.Authorization, "Bearer agency-tok");
	assert.equal(calls[0].headers.Version, "2021-07-28");
	assert.equal(listed.length, 101);
	assert.deepEqual(listed.at(-1), { id: "locX", name: "Shared" });
	assert.ok(!listed.some((l) => l.id === "locOff"), "a row marked not installed is left out");

	// Listing: an error answer throws (the page falls back to typing).
	const failing = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
	await assert.rejects(listInstalledLocations("t", "c", { appId: "a", fetchImpl: failing }), /401/);
	await assert.rejects(listInstalledLocations("t", "c", { appId: null, fetchImpl: failing }), /GHL_CLIENT_ID/);
});

/** A location that is on here, with a token of its own, for the account "ana". */
const location = (location_id: string, more: Record<string, unknown> = {}) => ({
	id: `row-${location_id}`,
	location_id,
	location_name: "As before",
	connection_id: "conn1",
	user_id: "ana" as string | null,
	access_token: "at-before",
	refresh_token: "rt-before",
	is_active: true,
	...more,
});
const agency = (user_id: string | null) => ({ id: "conn1", user_id, company_id: "comp1", access_token: "agency-tok" });
const link = (user_id: string, connection_id: string) => ({ id: `link-${user_id}-${connection_id}`, connection_id, user_id });
/** HighLevel gives the agency a token for each of its locations but "bad". */
const mintToken = async (token: string, company: string, id: string) => {
	assert.deepEqual([token, company], ["agency-tok", "comp1"]);
	if (id === "bad") throw new Error("GHL location token failed: 400");
	return { access_token: `at-${id}`, refresh_token: `rt-${id}`, expires_in: 3600 } as never;
};

test("each sub-account gets its own token; one that HighLevel refuses is reported and the others go on", async () => {
	const db = fakeTables();
	const results = await connectAgencyLocations(db.client, agency("user1"), [{ id: "good", name: "Shared" }, { id: "bad" }, { id: "next" }], { mintToken });
	assert.deepEqual(results, [
		{ locationId: "good", ok: true },
		{ locationId: "bad", ok: false, error: "GHL location token failed: 400" },
		{ locationId: "next", ok: true },
	]);
	assert.deepEqual(
		db.tables.ghl_locations.map((l) => [l.location_id, l.location_name, l.connection_id, l.user_id, l.access_token, l.refresh_token, l.is_active]),
		[
			["good", "Shared", "conn1", "user1", "at-good", "rt-good", true],
			["next", undefined, "conn1", "user1", "at-next", "rt-next", true],
		],
	);
});

test("a location keeps the account it has, and gets the one that picks it only where it has none", async () => {
	for (const picker of ["boss", null]) {
		const db = fakeTables({ ghl_locations: [location("on"), location("off", { is_active: false }), location("nobody", { user_id: null })], ghl_connection_users: [link("ana", "conn1")] });
		const results = await connectAgencyLocations(db.client, agency(picker), [{ id: "on" }, { id: "off" }, { id: "nobody" }], { mintToken });
		assert.ok(results.every((r) => r.ok));
		assert.deepEqual(
			db.tables.ghl_locations.map((l) => [l.location_id, l.user_id, l.connection_id, l.access_token, l.is_active]),
			[
				["on", "ana", "conn1", "at-on", true],
				["off", "ana", "conn1", "at-off", true],
				["nobody", picker, "conn1", "at-nobody", true],
			],
		);
	}
});

test("a location that comes from another connection brings its account along only when that one is linked here, or the connection was the location's own", async () => {
	/** `former`: the connection the location was on. `people`: who is linked to which connection. */
	const world = (former: Record<string, unknown>, account: string | null, people: Array<ReturnType<typeof link>>) =>
		fakeTables({
			ghl_connections: [{ id: "conn-former", user_type: "Location", access_token: "former-tok", ...former }, { id: "conn1", company_id: "comp1", user_id: "boss", user_type: "Company", access_token: "agency-tok" }],
			ghl_locations: [location("loc", { connection_id: "conn-former", user_id: account, is_active: false })],
			ghl_connection_users: people,
			ghl_subaccount_users: [{ id: "seen", company_id: "", location_id: "loc", user_id: "ana", hl_user_id: "" }],
		});
	const agencyA = { company_id: "comp-former", user_id: "ana" };
	const itsOwn = { company_id: "loc:loc", user_id: "ana", user_type: "Company", access_token: "pending-link" };
	for (const [label, former, account, people, after] of [
		["another agency's account", agencyA, "ana", [link("ana", "conn-former")], null],
		["an account of both agencies", agencyA, "ana", [link("ana", "conn-former"), link("ana", "conn1")], "ana"],
		["the account of its own connection, in its row", itsOwn, "ana", [link("ana", "conn-former")], "ana"],
		["the account of its own connection, which its row does not name", itsOwn, null, [link("ana", "conn-former")], "ana"],
		["nobody's", agencyA, null, [], null],
	] as const) {
		// Connected by itself, nobody else gets it; whoever picks it gets it where it would be nobody's.
		for (const [keep, others] of [["all", null], [undefined, "picker"]] as const) {
			const db = world(former, account, [...people]);
			assert.deepEqual(await connectAgencyLocations(db.client, agency("picker"), [{ id: "loc" }], { mintToken, keep }), [{ locationId: "loc", ok: true }], label);
			const [{ connection_id, user_id, access_token, is_active }] = db.tables.ghl_locations;
			assert.deepEqual([connection_id, user_id, access_token, is_active], ["conn1", after ?? others, "at-loc", true], label);
		}
	}
	// Who is linked, or which connection it comes from, cannot be read: the location is not written.
	const broken: unknown = new Proxy({}, { get: (_, name) => (name === "then" ? (answer: (a: unknown) => void) => answer({ data: null, error: { message: "statement timeout" } }) : () => broken) });
	for (const unreadable of ["ghl_connection_users", "ghl_connections"]) {
		const unread = world(itsOwn, "ana", [link("ana", "conn-former")]);
		const before = structuredClone(unread.tables.ghl_locations);
		const client = { from: (table: string) => (table === unreadable ? broken : unread.client.from(table)) } as unknown as typeof unread.client;
		const [result] = await connectAgencyLocations(client, agency("boss"), [{ id: "loc" }], { mintToken });
		assert.deepEqual([result.ok, result.error], [false, "statement timeout"], unreadable);
		assert.deepEqual(unread.tables.ghl_locations, before, unreadable);
	}
});

test("an account that is deleted takes neither the agency's connection nor a location away with it", () => {
	const dir = join(import.meta.dirname, "../supabase");
	const newer = readdirSync(join(dir, "migrations")).filter((f) => f.endsWith(".sql")).sort();
	const sql = ["schema.sql", ...newer.map((f) => `migrations/${f}`)].map((f) => readFileSync(join(dir, f), "utf8")).join("\n").toLowerCase().replaceAll('"', "");
	for (const name of ["ghl_connections_user_id_fkey", "ghl_locations_user_id_fkey"]) {
		const [newest] = [...sql.matchAll(new RegExp(`add constraint ${name}\\b[^;]*;`, "g"))].at(-1) ?? [];
		assert.match(newest ?? "", /references public\.users ?\(id\) on delete set null;$/, name);
	}
});

test("a location that is on and somebody else's is left alone when the caller asks for that", async () => {
	const theirs = location("theirs");
	const db = fakeTables({
		ghl_locations: [theirs, location("mine", { user_id: "bob" }), location("off", { is_active: false }), location("no token", { access_token: "pending-link" })],
		ghl_connection_users: [link("ana", "conn1"), link("bob", "conn1")],
	});
	const results = await connectAgencyLocations(db.client, agency("bob"), [{ id: "theirs" }, { id: "mine" }, { id: "off" }, { id: "no token" }], { mintToken, keep: "others" });
	assert.deepEqual(results.map((r) => [r.locationId, r.ok, r.taken]), [["theirs", false, true], ["mine", true, undefined], ["off", true, undefined], ["no token", true, undefined]]);
	assert.deepEqual(db.tables.ghl_locations[0], theirs);
	assert.deepEqual(db.tables.ghl_locations.slice(1).map((l) => [l.user_id, l.access_token]), [["bob", "at-mine"], ["ana", "at-off"], ["ana", "at-no token"]]);
});

test("two accounts connect the same location at the same moment: one gets it, and the other is told", async () => {
	for (const rows of [[], [location("loc", { user_id: null, is_active: false })]]) {
		const db = fakeTables({ ghl_locations: rows });
		const both = await Promise.all(["ana", "bob"].map((user) => connectAgencyLocations(db.client, agency(user), [{ id: "loc" }], { mintToken, keep: "others" })));
		assert.deepEqual(both.map(([r]) => [r.ok, r.taken]), [[true, undefined], [false, true]]);
		assert.deepEqual(db.tables.ghl_locations.map((l) => [l.location_id, l.user_id, l.is_active]), [["loc", "ana", true]]);
	}
});

test("a location that changes between the read and the write is read again, and what is decided then is written", async () => {
	const taken = { locationId: "loc", ok: false, taken: true, error: "It changed while it was being connected. Try again." };
	for (const [label, before, meanwhile, picker, keep, result, after] of [
		["another company's install moves it here", { user_id: "gone" }, { connection_id: "conn2" }, null, undefined, { locationId: "loc", ok: true }, [null, "at-loc"]],
		["it gets an account", { user_id: null }, { user_id: "ana" }, "boss", undefined, { locationId: "loc", ok: true }, ["ana", "at-loc"]],
		["its own install brings a token", { access_token: "pending-link" }, { access_token: "at-own" }, "boss", "all", { locationId: "loc", ok: true }, ["ana", "at-own"]],
		["its own install switches it on", { is_active: false }, { is_active: true, access_token: "at-own" }, "boss", "others", taken, ["ana", "at-own"]],
	] as const) {
		const db = fakeTables({ ghl_connections: [{ id: "conn2", company_id: "comp2" }], ghl_locations: [location("loc", before)], ghl_connection_users: [link("ana", "conn1")] });
		let asked = 0;
		const client = {
			from: (table: string) => {
				// It was read the first time, and is written the second.
				if (table === "ghl_locations" && ++asked === 2) Object.assign(db.tables.ghl_locations[0], meanwhile);
				return db.client.from(table);
			},
		} as unknown as typeof db.client;
		assert.deepEqual(await connectAgencyLocations(client, agency(picker), [{ id: "loc" }], { mintToken, keep }), [result], label);
		const [{ user_id, access_token, connection_id }] = db.tables.ghl_locations;
		assert.deepEqual([[user_id, access_token], connection_id], [after, "conn1"], label);
	}
});

test("a location that is installed on its own while the agency's others are connected keeps the token that install brought", async () => {
	for (const [label, before, installer] of [
		["new", [], null],
		["new, with this site's link", [], "ana"],
		["had been switched off", [location("loc", { is_active: false })], "ana"],
		["visited, and nobody's", [location("loc", { user_id: null, access_token: "pending-link" })], null],
	] as const) {
		const db = fakeTables({ ghl_locations: before.map((row) => ({ ...row })) });
		// Its own install comes back while HighLevel is asked for the agency's token for it.
		const slowly: typeof mintToken = async (...asked) => {
			const token = await mintToken(...asked);
			await db.client.from("ghl_locations").upsert({ location_id: "loc", connection_id: "conn1", ...(installer ? { user_id: installer } : {}), access_token: "at-own", refresh_token: "rt-own", is_active: true }, { onConflict: "location_id" });
			return token;
		};
		assert.deepEqual(await connectAgencyLocations(db.client, agency("boss"), [{ id: "loc" }], { mintToken: slowly, keep: "all" }), [{ locationId: "loc", ok: true }], label);
		assert.deepEqual(db.tables.ghl_locations.map((l) => [l.access_token, l.refresh_token, l.user_id ?? null, l.is_active]), [["at-own", "rt-own", installer, true]], label);
		// One that nothing else connects gets the agency's token.
		const alone = fakeTables({ ghl_locations: before.map((row) => ({ ...row })) });
		await connectAgencyLocations(alone.client, agency("boss"), [{ id: "loc" }], { mintToken, keep: "all" });
		assert.deepEqual(alone.tables.ghl_locations.map((l) => [l.access_token, l.is_active]), [["at-loc", true]], label);
	}
});

test("only a location that is on with a token of its own counts as connected; those known here come first", async () => {
	const db = fakeTables({ ghl_locations: [location("on"), location("off", { is_active: false }), location("visited", { access_token: "pending-link" })] });
	const missing = await notConnectedHere(db.client, [{ id: "new" }, { id: "on" }, { id: "visited" }, { id: "off" }]);
	assert.deepEqual(missing.map((l) => l.id), ["visited", "off", "new"]);
});
