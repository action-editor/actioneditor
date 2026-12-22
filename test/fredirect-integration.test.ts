/**
 * integrations/fredirect: the Connect address, the code exchange, the proxy's error answers and
 * what is read from fRedirect's link records. No network and no database: fetch is a fake, and
 * the paths tested here stop before a key is read or saved.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { toFredirectLink } from "../integrations/fredirect/api";
import { FredirectError, FredirectNotConnected } from "../integrations/fredirect/client";
import { fredirectClient, fredirectOrigin, fredirectRedirectUri } from "../integrations/fredirect/config";
import { finishFredirectConnect, fredirectConnectUrl } from "../integrations/fredirect/connection";
import { errorResponse } from "../integrations/fredirect/routes/shared";

function withEnv(vars: Record<string, string | undefined>, run: () => Promise<void> | void) {
	const before: Record<string, string | undefined> = {};
	for (const k of Object.keys(vars)) {
		before[k] = process.env[k];
		if (vars[k] === undefined) delete process.env[k];
		else process.env[k] = vars[k];
	}
	const restore = () => {
		for (const [k, v] of Object.entries(before)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	};
	return Promise.resolve().then(run).finally(restore);
}

test("config: off without the secret; origin defaults to fredirect.com", () => {
	assert.equal(fredirectClient({}), null);
	assert.deepEqual(fredirectClient({ FREDIRECT_CLIENT_SECRET: "s" }), { id: "actioneditor", secret: "s" });
	assert.equal(fredirectOrigin({}), "https://fredirect.com");
	assert.equal(fredirectOrigin({ FREDIRECT_ORIGIN: "https://links.example.com/x" }), "https://links.example.com");
	assert.equal(fredirectRedirectUri("https://actioneditor.com"), "https://actioneditor.com/api/fredirect/callback");
});

test("connect address: fRedirect's /connect with client, return address and state", () =>
	withEnv({ FREDIRECT_CLIENT_SECRET: "secret", FREDIRECT_ORIGIN: undefined, FREDIRECT_CLIENT_ID: undefined }, () => {
		const url = new URL(fredirectConnectUrl({ appOrigin: "https://actioneditor.com", state: "st" }) ?? "");
		assert.equal(url.origin + url.pathname, "https://fredirect.com/connect");
		assert.equal(url.searchParams.get("client_id"), "actioneditor");
		assert.equal(url.searchParams.get("redirect_uri"), "https://actioneditor.com/api/fredirect/callback");
		assert.equal(url.searchParams.get("state"), "st");
	}));

test("connect address: none when the install has no secret", () =>
	withEnv({ FREDIRECT_CLIENT_SECRET: undefined }, () => {
		assert.equal(fredirectConnectUrl({ appOrigin: "https://actioneditor.com", state: "st" }), null);
	}));

test("code exchange: sends the secret and code; a refusal saves nothing", () =>
	withEnv({ FREDIRECT_CLIENT_SECRET: "secret", FREDIRECT_ORIGIN: undefined }, async () => {
		let sent: { url: string; body: Record<string, unknown> } | null = null;
		const fakeFetch = (async (url: URL | string, init?: RequestInit) => {
			sent = { url: String(url), body: JSON.parse(String(init?.body)) };
			return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
		}) as typeof fetch;
		// The refusal returns before the database is touched, so no client is needed.
		const result = await finishFredirectConnect(null as never, { userId: "u1", code: "frc_x", appOrigin: "https://actioneditor.com" }, fakeFetch);
		assert.deepEqual(result, { ok: false, error: "invalid_grant" });
		assert.ok(sent);
		const got = sent as unknown as { url: string; body: Record<string, unknown> };
		assert.equal(got.url, "https://fredirect.com/api/connect/token");
		assert.deepEqual(got.body, {
			client_id: "actioneditor",
			client_secret: "secret",
			code: "frc_x",
			redirect_uri: "https://actioneditor.com/api/fredirect/callback",
		});
	}));

test("code exchange: an answer without an ec_ key is refused", () =>
	withEnv({ FREDIRECT_CLIENT_SECRET: "secret" }, async () => {
		const fakeFetch = (async () => new Response(JSON.stringify({ key: "nope" }), { status: 200 })) as unknown as typeof fetch;
		const result = await finishFredirectConnect(null as never, { userId: "u1", code: "frc_x", appOrigin: "https://a.test" }, fakeFetch);
		assert.equal(result.ok, false);
	}));

test("proxy errors: not connected is 409 not_connected; fRedirect's 4xx passes through; 5xx is 502", async () => {
	const a = errorResponse(new FredirectNotConnected());
	assert.equal(a.status, 409);
	assert.equal(((await a.json()) as { code: string }).code, "not_connected");
	assert.equal(errorResponse(new FredirectError("Slug taken", 409)).status, 409);
	assert.equal(errorResponse(new FredirectError("down", 503)).status, 502);
});

test("link records: only the fields the app reads, with safe defaults", () => {
	const link = toFredirectLink({
		id: "l1",
		domainId: "d1",
		hostname: "go.example.com",
		slug: "sale",
		publicUrl: "https://go.example.com/sale",
		destinationUrl: "https://shop.example.com",
		title: "",
		postbackUrl: "https://fredirect.com/api/v1/postbacks/secret",
		traffic: { clicks: 3 },
	});
	assert.equal(link.publicUrl, "https://go.example.com/sale");
	assert.equal(link.title, null);
	assert.equal(link.enabled, true);
	assert.deepEqual(link.traffic, { clicks: 3, conversions: 0, amount: 0 });
	assert.ok(!("postbackUrl" in link), "the postback address is not passed on");
});

test("own copy: only an https origin with a dotted host name", async () => {
	const { ownFredirectOrigin } = await import("../integrations/fredirect/config");
	assert.equal(ownFredirectOrigin("links.example.com"), "https://links.example.com");
	assert.equal(ownFredirectOrigin("https://Links.Example.com/"), "https://links.example.com");
	assert.equal(ownFredirectOrigin("https://links.example.com/app"), "https://links.example.com");
	for (const bad of [
		"http://links.example.com",
		"https://links.example.com:8443",
		"https://user:pw@links.example.com",
		"https://links.example.com/api/v1",
		"https://links.example.com/?x=1",
		"https://localhost",
		"https://127.0.0.1",
		"ftp://links.example.com",
		"",
		42,
	]) {
		assert.equal(ownFredirectOrigin(bad), null, String(bad));
	}
});

test("own copy: a saved connection name picks where requests go", async () => {
	const { accessOrigin } = await import("../integrations/fredirect/client");
	await withEnv({ FREDIRECT_ORIGIN: undefined }, () => {
		assert.deepEqual(accessOrigin(""), { origin: "https://fredirect.com", own: false });
		assert.deepEqual(accessOrigin("https://links.example.com"), { origin: "https://links.example.com", own: true });
		// A token for this site's own fRedirect, given by hand: plain fetch, not a copy.
		assert.deepEqual(accessOrigin("https://fredirect.com"), { origin: "https://fredirect.com", own: false });
		// A stored address that no longer passes the check is not used at all.
		assert.equal(accessOrigin("http://10.0.0.1"), null);
	});
});

test("own copy: a DELETE is never sent to a copy", async () => {
	const { sendToFredirect } = await import("../integrations/fredirect/client");
	await assert.rejects(
		sendToFredirect({ origin: "https://links.example.com", own: true }, "/api/connect/token", { method: "DELETE", key: "ec_x" }),
		(e: unknown) => e instanceof FredirectError && e.status === 400,
	);
});

test("own copy: bad address or token is refused before anything is sent", async () => {
	const { connectOwnFredirect } = await import("../integrations/fredirect/connection");
	let sent = 0;
	const fakeFetch = (async () => {
		sent++;
		return new Response("{}");
	}) as typeof fetch;
	const supabase = {} as never;
	const badOrigin = await connectOwnFredirect(supabase, { userId: "u", origin: "http://links.example.com", token: "ec_0123456789abcdef0123" }, fakeFetch);
	assert.equal(badOrigin.ok, false);
	const badToken = await connectOwnFredirect(supabase, { userId: "u", origin: "https://links.example.com", token: "not-a-token" }, fakeFetch);
	assert.equal(badToken.ok, false);
	assert.equal(sent, 0);
});

test("own copy: this site's fRedirect with a refused token is not saved", async () => {
	const { connectOwnFredirect } = await import("../integrations/fredirect/connection");
	await withEnv({ FREDIRECT_ORIGIN: undefined }, async () => {
		const seen: string[] = [];
		const fakeFetch = (async (url: URL | string, init?: RequestInit) => {
			seen.push(`${init?.method ?? "GET"} ${String(url)} ${(init?.headers as Record<string, string>)?.Authorization ?? ""}`);
			return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
		}) as typeof fetch;
		const result = await connectOwnFredirect({} as never, { userId: "u", origin: "https://fredirect.com", token: "ec_0123456789abcdef0123" }, fakeFetch);
		assert.equal(result.ok, false);
		assert.deepEqual(seen, ["GET https://fredirect.com/api/v1/domains Bearer ec_0123456789abcdef0123"]);
	});
});

/** Just the query shapes lib/credentials/provider-credentials.ts sends, over one in-memory table. */
function fakeCredentials() {
	const rows: Record<string, unknown>[] = [];
	function from() {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		let op: { kind: "select" | "upsert" | "update" | "delete"; row?: Record<string, unknown> } = { kind: "select" };
		const run = () => {
			if (op.kind === "upsert") {
				const r = op.row as Record<string, unknown>;
				let hit = rows.find((x) => x.user_id === r.user_id && x.provider === r.provider && x.connection === r.connection);
				if (hit) Object.assign(hit, r);
				else {
					hit = { created_at: "2026-12-03T00:00:00.000Z", is_default: false, ...r };
					rows.push(hit);
				}
				return { data: [{ ...hit }], error: null };
			}
			const hit = rows.filter((r) => filters.every((f) => f(r)));
			if (op.kind === "delete") for (const r of hit) rows.splice(rows.indexOf(r), 1);
			if (op.kind === "update") for (const r of hit) Object.assign(r, op.row);
			return { data: hit.map((r) => ({ ...r })), error: null };
		};
		const one = async () => {
			const { data, error } = run();
			return { data: data[0] ?? null, error };
		};
		const q = {
			select: () => q,
			order: () => q,
			eq: (c: string, v: unknown) => {
				filters.push((r) => r[c] === v);
				return q;
			},
			upsert: (row: Record<string, unknown>) => {
				op = { kind: "upsert", row };
				return q;
			},
			update: (row: Record<string, unknown>) => {
				op = { kind: "update", row };
				return q;
			},
			delete: () => {
				op = { kind: "delete" };
				return q;
			},
			single: one,
			maybeSingle: one,
			// biome-ignore lint/suspicious/noThenProperty: stands in for the Supabase query builder
			then: (ok: (v: ReturnType<typeof run>) => unknown, no?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, no),
		};
		return q;
	}
	return { rows, client: { from } as unknown as SupabaseClient };
}

const SITE_KEY = "ec_site0000000000000000";
const COPY_A = "ec_copya000000000000000";
const COPY_B = "ec_copyb000000000000000";

async function threeConnections() {
	const { saveProviderConnection } = await import("../lib/credentials/provider-credentials");
	const db = fakeCredentials();
	await saveProviderConnection(db.client, "u1", "fredirect", { apiKey: SITE_KEY }, { label: "me@example.test" }, "");
	await saveProviderConnection(db.client, "u1", "fredirect", { apiKey: COPY_A, source: "token" }, { label: "a.example.com" }, "https://a.example.com");
	await saveProviderConnection(db.client, "u1", "fredirect", { apiKey: COPY_B, source: "token" }, { label: "b.example.com" }, "https://b.example.com");
	return db;
}

test("several fRedirects: each address keeps its own key; the default is this site's until one is picked", () =>
	withEnv({ FREDIRECT_ORIGIN: undefined, CREDENTIALS_KEY: "test-credentials-key" }, async () => {
		const { fredirectAccess, listFredirectConnections } = await import("../integrations/fredirect/client");
		const { setDefaultFredirect } = await import("../integrations/fredirect/connection");
		const db = await threeConnections();
		const rows = await listFredirectConnections(db.client, "u1");
		assert.deepEqual(
			rows.map((r) => [r.origin, r.own, r.isDefault]),
			[
				["https://fredirect.com", false, true],
				["https://a.example.com", true, false],
				["https://b.example.com", true, false],
			],
		);
		assert.equal((await fredirectAccess(db.client, "u1"))?.key, SITE_KEY);
		assert.equal((await fredirectAccess(db.client, "u1", "b.example.com"))?.key, COPY_B);
		assert.equal((await fredirectAccess(db.client, "u1", "https://fredirect.com/app"))?.key, SITE_KEY);
		assert.equal(await fredirectAccess(db.client, "u1", "https://c.example.com"), null);
		await assert.rejects(fredirectAccess(db.client, "u1", "http://a.example.com"), FredirectError);

		assert.equal(await setDefaultFredirect(db.client, "u1", "https://a.example.com"), true);
		assert.equal((await fredirectAccess(db.client, "u1"))?.key, COPY_A);
		assert.equal(await setDefaultFredirect(db.client, "u1", "https://c.example.com"), false);
		assert.equal((await fredirectAccess(db.client, "u1"))?.key, COPY_A, "a refused pick changes nothing");
		assert.equal(db.rows.filter((r) => r.is_default).length, 1);
	}));

test("several fRedirects: a key saved for one address does not open as another", () =>
	withEnv({ CREDENTIALS_KEY: "test-credentials-key" }, async () => {
		const { getProviderSecrets } = await import("../lib/credentials/provider-credentials");
		const db = await threeConnections();
		const a = db.rows.find((r) => r.connection === "https://a.example.com");
		const b = db.rows.find((r) => r.connection === "https://b.example.com");
		assert.ok(a && b);
		b.ciphertext = a.ciphertext;
		assert.equal(await getProviderSecrets(db.client, "u1", "fredirect", "https://b.example.com"), null);
		assert.deepEqual(await getProviderSecrets(db.client, "u1", "fredirect", "https://a.example.com"), { apiKey: COPY_A, source: "token" });
	}));

test("several fRedirects: Disconnect removes only that one; a copy's token is never sent anywhere", () =>
	withEnv({ FREDIRECT_ORIGIN: undefined, CREDENTIALS_KEY: "test-credentials-key" }, async () => {
		const { listFredirectConnections } = await import("../integrations/fredirect/client");
		const { disconnectFredirect } = await import("../integrations/fredirect/connection");
		const db = await threeConnections();
		const sent: string[] = [];
		const fakeFetch = (async (url: URL | string, init?: RequestInit) => {
			sent.push(`${init?.method} ${String(url)} ${(init?.headers as Record<string, string>)?.Authorization}`);
			return new Response("{}");
		}) as typeof fetch;
		await disconnectFredirect(db.client, "u1", "https://a.example.com", fakeFetch);
		assert.deepEqual(sent, []);
		assert.deepEqual(
			(await listFredirectConnections(db.client, "u1")).map((r) => r.origin),
			["https://fredirect.com", "https://b.example.com"],
		);
		// This site's key came from Connect: it is revoked there, and the copy left becomes the default.
		await disconnectFredirect(db.client, "u1", "https://fredirect.com", fakeFetch);
		assert.deepEqual(sent, [`DELETE https://fredirect.com/api/connect/token Bearer ${SITE_KEY}`]);
		const left = await listFredirectConnections(db.client, "u1");
		assert.deepEqual(left.map((r) => [r.origin, r.isDefault]), [["https://b.example.com", true]]);
	}));

test("several fRedirects: a refused key marks only its own connection", () =>
	withEnv({ FREDIRECT_ORIGIN: undefined, CREDENTIALS_KEY: "test-credentials-key" }, async () => {
		const { fredirectRequest, listFredirectConnections } = await import("../integrations/fredirect/client");
		const db = await threeConnections();
		const fakeFetch = (async () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })) as unknown as typeof fetch;
		await assert.rejects(fredirectRequest(db.client, "u1", "/api/v1/links", { fredirect: "fredirect.com" }, fakeFetch), FredirectNotConnected);
		const rows = await listFredirectConnections(db.client, "u1");
		assert.deepEqual(rows.map((r) => [r.origin, r.ok]), [
			["https://fredirect.com", false],
			["https://a.example.com", true],
			["https://b.example.com", true],
		]);
		assert.equal(rows.find((r) => r.isDefault)?.origin, "https://a.example.com", "the default moves to one that still works");
	}));
