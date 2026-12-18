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

function fakeBackend(tables: Record<string, Row[]>, mint: { status: number; body: string }) {
	const calls: string[] = [];
	const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (url.pathname === "/oauth/token") {
			calls.push("refresh");
			return new Response('{"error":"invalid_grant","error_description":"Invalid refresh token"}', { status: 400 });
		}
		if (url.pathname === "/oauth/locationToken") {
			calls.push("mint");
			return new Response(mint.body, { status: mint.status });
		}
		const table = url.pathname.replace("/rest/v1/", "");
		const filters = [...url.searchParams].filter(([k, v]) => k !== "select" && k !== "or" && v.startsWith("eq."));
		const rows = (tables[table] ?? []).filter((r) => filters.every(([k, v]) => String(r[k]) === v.slice(3)));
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

async function runRefresh(tables: Record<string, Row[]>, mint: { status: number; body: string }) {
	process.env.PUBLIC_SUPABASE_URL = "http://supabase.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
	const { getValidLocationToken } = await import("../lib/ghl");
	const { calls, fetchFake } = fakeBackend(tables, mint);
	const real = globalThis.fetch;
	globalThis.fetch = fetchFake;
	try {
		const result = await getValidLocationToken("loc-row").catch((e: unknown) => e);
		return { result, calls, loc: tables.ghl_locations[0] };
	} finally {
		globalThis.fetch = real;
	}
}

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
