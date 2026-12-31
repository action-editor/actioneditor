/**
 * HighLevel answers a dead refresh_token with 400 invalid_grant ("Location is
 * not active", "Invalid refresh token"). That must surface as
 * GhlGrantRevokedError, which getValidLocationToken uses to mark the location
 * inactive. The shared upload location sat in exactly that state from
 * 2026-10-20, and every upload, browse and thumbnail retried it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { GhlGrantRevokedError, refreshAccessToken } from "../lib/ghl";

async function withFetch<T>(status: number, body: string, run: () => Promise<T>) {
	const real = globalThis.fetch;
	globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch;
	try {
		return await run();
	} finally {
		globalThis.fetch = real;
	}
}

test("invalid_grant is a revoked grant, with HighLevel's reason", async () => {
	const err = await withFetch(
		400,
		'{"error":"invalid_grant","error_description":"Location is not active"}',
		() => refreshAccessToken("rt", "Location").catch((e: unknown) => e),
	);
	assert.ok(err instanceof GhlGrantRevokedError);
	assert.equal(err.description, "Location is not active");
	// Callers and logs keep the message they had before.
	assert.match(err.message, /^GHL token refresh failed: 400 /);
});

test("other failures stay ordinary errors, so nothing gets deactivated", async () => {
	for (const [status, body] of [
		[500, '{"error":"invalid_grant"}'],
		[400, '{"error":"invalid_request"}'],
		[401, "<!doctype html>"],
	] as const) {
		const err = await withFetch(status, body, () =>
			refreshAccessToken("rt", "Location").catch((e: unknown) => e),
		);
		assert.ok(err instanceof Error);
		assert.ok(!(err instanceof GhlGrantRevokedError), `${status} ${body}`);
	}
});

// ---------------------------------------------------------------------------
// getValidLocationToken: a refused location refresh_token is replaced from the
// agency connection before the location is given up on. Supabase (PostgREST)
// and HighLevel are both served from memory through one fake fetch.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

type Mint = { status: number; body: string; afterMs?: number };

/** `live`: the refresh tokens HighLevel still takes, each of them once. `unreadable`: the database answers no read. */
function fakeBackend(tables: Record<string, Row[]>, mint: Mint, live = new Set<string>(), unreadable = false) {
	const calls: string[] = [];
	const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (url.pathname === "/oauth/token") {
			calls.push("refresh");
			const sent = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
			if (live.delete(sent)) {
				live.add(`${sent}+`);
				return Response.json({ access_token: `at of ${sent}`, refresh_token: `${sent}+`, expires_in: 86399 });
			}
			return new Response('{"error":"invalid_grant","error_description":"Invalid refresh token"}', { status: 400 });
		}
		if (url.pathname === "/oauth/locationToken") {
			calls.push("mint");
			await new Promise((done) => setTimeout(done, mint.afterMs ?? 0));
			return new Response(mint.body, { status: mint.status });
		}
		const table = url.pathname.replace("/rest/v1/", "");
		const filters = [...url.searchParams].filter(([k, v]) => k !== "select" && k !== "or" && v.startsWith("eq."));
		if (unreadable && method === "GET") return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });
		// A row that a refresh holds is taken by no other until this moment.
		const free = url.searchParams.get("or")?.match(/token_refreshing_until\.lt\.([^,)]+)/)?.[1];
		const rows = (tables[table] ?? []).filter((r) => filters.every(([k, v]) => String(r[k]) === v.slice(3)) && (!free || !r.token_refreshing_until || String(r.token_refreshing_until) < free));
		if (method === "PATCH") {
			const patch = JSON.parse(String(init?.body)) as Row;
			for (const r of rows) Object.assign(r, patch);
		}
		const headers = new Headers(init?.headers);
		if (headers.get("Accept") === "application/vnd.pgrst.object+json") {
			if (rows.length === 1) return Response.json(rows[0]);
			return Response.json({ code: "PGRST116", details: `The result contains ${rows.length} rows`, message: "" }, { status: 406 });
		}
		return Response.json(rows);
	};
	return { calls, fetchFake: fetchFake as typeof fetch };
}

function seed(conn: Row) {
	return {
		ghl_locations: [
			{
				id: "loc-row",
				connection_id: "conn-row",
				location_id: "LOC1",
				access_token: "old-at",
				refresh_token: "dead-rt",
				token_expires_at: new Date(Date.now() - 3600_000).toISOString(),
				token_refreshing_until: null,
				is_active: true,
			},
		],
		ghl_connections: [
			{
				id: "conn-row",
				company_id: "CO1",
				user_type: "Company",
				access_token: "agency-at",
				token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
				revoked_at: null,
				...conn,
			},
		],
	};
}

async function runWith<T>(tables: Record<string, Row[]>, mint: Mint, run: (ghl: typeof import("../lib/ghl")) => Promise<T>, unreadable = false) {
	process.env.PUBLIC_SUPABASE_URL = "http://supabase.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
	const ghl = await import("../lib/ghl");
	const { calls, fetchFake } = fakeBackend(tables, mint, undefined, unreadable);
	const real = globalThis.fetch;
	globalThis.fetch = fetchFake;
	try {
		const result = await run(ghl).catch((e: unknown) => e);
		return { result, calls, loc: tables.ghl_locations[0] };
	} finally {
		globalThis.fetch = real;
	}
}

const runRefresh = (tables: Record<string, Row[]>, mint: Mint) => runWith(tables, mint, (ghl) => ghl.getValidLocationToken("loc-row"));

const MINTED = JSON.stringify({ access_token: "new-at", refresh_token: "new-rt", expires_in: 86399 });

test("a refused location token is re-minted from a healthy agency connection", async () => {
	const { result, calls, loc } = await runRefresh(seed({}), { status: 201, body: MINTED });
	assert.equal(result, "new-at");
	assert.deepEqual(calls, ["refresh", "mint"]);
	assert.equal(loc.refresh_token, "new-rt");
	assert.equal(loc.is_active, true);
	assert.ok(new Date(String(loc.token_expires_at)).getTime() > Date.now());
});

test("the location is deactivated when the agency cannot mint it either", async () => {
	const { result, loc } = await runRefresh(seed({}), { status: 400, body: '{"message":"Location not found"}' });
	assert.ok(result instanceof GhlGrantRevokedError);
	assert.equal(loc.is_active, false);
	assert.equal(loc.refresh_token, "dead-rt");
});

test("a revoked or expired agency connection is not asked to mint", async () => {
	for (const conn of [
		{ revoked_at: new Date().toISOString() },
		{ token_expires_at: new Date(Date.now() - 1000).toISOString() },
		{ user_type: "Location" },
	]) {
		const { result, calls, loc } = await runRefresh(seed(conn), { status: 201, body: MINTED });
		assert.ok(result instanceof GhlGrantRevokedError, JSON.stringify(conn));
		assert.deepEqual(calls, ["refresh"], JSON.stringify(conn));
		assert.equal(loc.is_active, false);
	}
});

test("a location that cannot be read is not said to be gone", async () => {
	const token = (id: string, unreadable: boolean) => runWith(seed({}), { status: 201, body: MINTED }, (ghl) => ghl.getValidLocationToken(id), unreadable);
	assert.match(String((await token("loc-row", true)).result), /could not be read: canceling statement/);
	assert.match(String((await token("another", false)).result), /GHL location not found/);
});

/** The location's token still works; the agency has since installed the app again, with these permissions. */
function renewable(scopes: string, loc: Row = {}) {
	const tables = seed({ scopes });
	Object.assign(tables.ghl_locations[0], { refresh_token: "old-rt", token_expires_at: new Date(Date.now() + 3600_000).toISOString(), ...loc });
	return tables;
}

test("a location gets a new token for a permission its agency allowed since", async () => {
	const renew = (tables: Record<string, Row[]>, mint: Mint = { status: 201, body: MINTED }) => runWith(tables, mint, (ghl) => ghl.renewLocationToken("loc-row", "charges.write"));
	const { result, calls, loc } = await renew(renewable("medias.readonly charges.write"));
	assert.deepEqual([result, calls, loc.access_token, loc.refresh_token, loc.token_refreshing_until], ["new-at", ["mint"], "new-at", "new-rt", null]);
	// The agency has not allowed it either, or only one whose name begins the same; the app is off at this location.
	for (const tables of [renewable("medias.readonly"), renewable("charges.write.all"), renewable("charges.write", { is_active: false })]) {
		const none = await renew(tables);
		assert.deepEqual([none.result, none.calls, none.loc.access_token], [null, [], "old-at"]);
	}
	// HighLevel gives none: the old one stays, and the row is free for the next.
	const refused = await renew(renewable("charges.write"), { status: 400, body: '{"message":"Location not found"}' });
	assert.deepEqual([refused.result, refused.loc.access_token, refused.loc.is_active, refused.loc.token_refreshing_until], [null, "old-at", true, null]);
});

test("two steps that need the new permission at once: one asks for the token, and both get the new one", async () => {
	const tables = renewable("charges.write");
	const { result, calls } = await runWith(tables, { status: 201, body: MINTED, afterMs: 1_200 }, (ghl) => Promise.all([ghl.renewLocationToken("loc-row", "charges.write"), ghl.renewLocationToken("loc-row", "charges.write")]));
	assert.deepEqual([result, calls], [["new-at", "new-at"], ["mint"]]);
});

test("the sweep uses a refresh token once: after an install on one location, that location's row alone refreshes it", async () => {
	process.env.PUBLIC_SUPABASE_URL = "http://supabase.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
	const { createClient } = await import("@supabase/supabase-js");
	const { refreshExpiringGhlTokens } = await import("../lib/ghl/token-refresh-sweep");
	const sweep = async (tables: Record<string, Row[]>, live: string[]) => {
		const { fetchFake } = fakeBackend(tables, { status: 400, body: "{}" }, new Set(live));
		const real = globalThis.fetch;
		globalThis.fetch = fetchFake;
		try {
			return await refreshExpiringGhlTokens(createClient("http://supabase.test", "service-key"));
		} finally {
			globalThis.fetch = real;
		}
	};
	// Both rows were written with the one token the install gave.
	const single = seed({ user_type: "Location", access_token: "old-at", refresh_token: "dead-rt" });
	const run = await sweep(single, ["dead-rt"]);
	assert.deepEqual([run.connections.refreshed, run.locations.refreshed, run.locations.errors], [0, 1, []]);
	assert.deepEqual([single.ghl_locations[0].is_active, single.ghl_locations[0].access_token], [true, "at of dead-rt"]);
	// An agency's own install has a token of its own, and both are refreshed.
	const agency = seed({ refresh_token: "agency-rt" });
	await sweep(agency, ["dead-rt", "agency-rt"]);
	assert.deepEqual([agency.ghl_connections[0].access_token, agency.ghl_locations[0].access_token], ["at of agency-rt", "at of dead-rt"]);
});
