import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, it } from "node:test";
import { POST } from "../app/api/ghl/webhooks/route";
import { loadLocationAccounts } from "../integrations/highlevel-workflows/store";
import {
	GHL_WEBHOOK_MAX_AGE_MS,
	checkGhlWebhookEvent,
	firstSightOfGhlWebhook,
	ghlAppId,
} from "../lib/ghl/webhook-event";
import { GHL_SIGNATURE_HEADER } from "../lib/ghl/webhook-signature";
import { AppRequest } from "../src/web/http";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const APP = "ve9EPM428h8vShlRW1KT";

describe("ghlAppId", () => {
	it("is the part of GHL_CLIENT_ID before the first dash", () => {
		assert.equal(ghlAppId({ GHL_CLIENT_ID: `${APP}-lmw8wk4y` }), APP);
		assert.equal(ghlAppId({}), null);
	});
});

describe("checkGhlWebhookEvent", () => {
	it("passes our app's fresh event", () => {
		assert.deepEqual(
			checkGhlWebhookEvent({ appId: APP, timestamp: "2026-12-08T11:58:00.000Z" }, { appId: APP, now: NOW }),
			{ ok: true },
		);
	});

	it("passes an event with no timestamp", () => {
		assert.equal(checkGhlWebhookEvent({ appId: APP }, { appId: APP, now: NOW }).ok, true);
	});

	it("refuses another marketplace app's signed UNINSTALL", () => {
		const r = checkGhlWebhookEvent({ appId: "someOtherApp", timestamp: new Date(NOW).toISOString() }, { appId: APP, now: NOW });
		assert.equal(r.ok, false);
		assert.equal(!r.ok && r.status, 403);
		assert.equal(checkGhlWebhookEvent({}, { appId: APP, now: NOW }).ok, false);
	});

	it("refuses a replayed old event and one far in the future", () => {
		const old = new Date(NOW - GHL_WEBHOOK_MAX_AGE_MS - 1000).toISOString();
		assert.equal(checkGhlWebhookEvent({ appId: APP, timestamp: old }, { appId: APP, now: NOW }).ok, false);
		const future = new Date(NOW + 60 * 60 * 1000).toISOString();
		assert.equal(checkGhlWebhookEvent({ appId: APP, timestamp: future }, { appId: APP, now: NOW }).ok, false);
		assert.equal(checkGhlWebhookEvent({ appId: APP, timestamp: "yesterday" }, { appId: APP, now: NOW }).ok, false);
	});

	it("refuses everything when GHL_CLIENT_ID is not set", () => {
		assert.equal(checkGhlWebhookEvent({ appId: APP }, { appId: null, now: NOW }).ok, false);
	});
});

describe("firstSightOfGhlWebhook", () => {
	it("says false for a repeated webhookId", () => {
		assert.equal(firstSightOfGhlWebhook("wh-1", NOW), true);
		assert.equal(firstSightOfGhlWebhook("wh-1", NOW + 1000), false);
		assert.equal(firstSightOfGhlWebhook(undefined, NOW), true);
	});
});

describe("the webhook route", () => {
	it("checks the app and freshness after the signature", () => {
		const src = readFileSync("app/api/ghl/webhooks/route.ts", "utf8");
		const sig = src.indexOf("verifyGhlWebhook(raw");
		const check = src.indexOf("checkGhlWebhookEvent(payload");
		const firstWrite = src.indexOf('.from("ghl_locations")');
		assert.ok(sig > 0 && check > sig && firstWrite > check);
	});
});

describe("INSTALL on a location", () => {
	process.env.GHL_CLIENT_ID = `${APP}-lmw8wk4y`;
	process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";

	const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
	const inADay = () => new Date(Date.now() + 24 * 3600_000).toISOString();
	const agencyRow = (more: Record<string, unknown> = {}) => ({ id: "conn-agency", company_id: "CO1", user_id: "agency-owner", user_type: "Company", access_token: "agency-at", token_expires_at: inADay(), revoked_at: null, ...more });
	const locationRow = (more: Record<string, unknown> = {}) => ({ id: "row-1", connection_id: "conn-agency", location_id: "LOC1", user_id: "ana", access_token: "at-before", is_active: true, ...more });

	/**
	 * HighLevel's signed event, with this test's key in the place of HighLevel's. `token` is what it answers when asked
	 * for the location's token, or null for a HighLevel that never answers; `meanwhile` happens before that. Returns what
	 * HighLevel gets back, and which tokens it was asked for once the work behind that answer has ended.
	 */
	async function installed(db: FakeTables, { event = {}, token = Response.json({ access_token: "at-new", refresh_token: "rt-new", expires_in: 86_399 }), meanwhile }: { event?: Record<string, unknown>; token?: Response | null; meanwhile?: () => void } = {}) {
		const asked: unknown[] = [];
		const work: Array<Promise<unknown>> = [];
		let isSilent = () => {};
		const silent = new Promise<void>((resolve) => {
			isSilent = resolve;
		});
		const real = { fetch: globalThis.fetch, createPublicKey: crypto.createPublicKey };
		const host = globalThis as Record<symbol, unknown>;
		const context = Symbol.for("@vercel/request-context");
		host[context] = { get: () => ({ waitUntil: (promise: Promise<unknown>) => work.push(promise) }) };
		crypto.createPublicKey = (() => publicKey) as typeof crypto.createPublicKey;
		syncBuiltinESMExports();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const url = new URL(request.url);
			if (url.host === "sb.test") return fakeRest(db, request);
			assert.equal(url.pathname, "/oauth/locationToken");
			assert.equal(request.headers.get("authorization"), "Bearer agency-at");
			asked.push(await request.json());
			meanwhile?.();
			if (token) return token;
			isSilent();
			return new Promise<Response>(() => {});
		}) as typeof fetch;
		try {
			const body = JSON.stringify({ type: "INSTALL", appId: APP, timestamp: new Date().toISOString(), companyId: "CO1", locationId: "LOC1", companyName: "The agency", ...event });
			const signature = crypto.sign(null, Buffer.from(body), privateKey).toString("base64");
			const res = await POST(new AppRequest("https://app.test/api/ghl/webhooks", { method: "POST", headers: { [GHL_SIGNATURE_HEADER]: signature }, body }));
			assert.equal(res.status, 200);
			await Promise.race([Promise.all(work), silent]);
			return { answer: await res.json(), asked };
		} finally {
			globalThis.fetch = real.fetch;
			crypto.createPublicKey = real.createPublicKey;
			syncBuiltinESMExports();
			delete host[context];
		}
	}
	const recorded = { received: true, action: "install_recorded" };

	it("connects the location with its agency's token when it is off or new, and keeps the account it has there", async () => {
		// One that names no account runs as the agency's own.
		for (const [label, rows, account, runsAs] of [
			["switched off by an uninstall", [locationRow({ is_active: false })], "ana", "ana"],
			["opened before the install", [locationRow({ access_token: "pending-link", user_id: null })], null, "agency-owner"],
			["new", [], null, "agency-owner"],
			["another agency's before", [locationRow({ is_active: false, connection_id: "conn-before" })], null, "agency-owner"],
		] as const) {
			const db = fakeTables({ ghl_connections: [agencyRow(), agencyRow({ id: "conn-before", company_id: "CO0", user_id: "ana" })], ghl_locations: [...rows] });
			assert.deepEqual(await installed(db), { answer: recorded, asked: [{ companyId: "CO1", locationId: "LOC1" }] }, label);
			const [{ connection_id, user_id, access_token, refresh_token, is_active }, ...others] = db.tables.ghl_locations;
			assert.deepEqual({ connection_id, user_id, access_token, refresh_token, is_active }, { connection_id: "conn-agency", user_id: account, access_token: "at-new", refresh_token: "rt-new", is_active: true }, label);
			assert.equal(others.length, 0, label);
			assert.equal((await loadLocationAccounts(db.client, ["LOC1"])).get("LOC1")?.primaryUserId, runsAs, label);
		}
	});

	it("leaves the token that the location's own install brings in the same moment", async () => {
		const db = fakeTables({ ghl_connections: [agencyRow()], ghl_locations: [locationRow({ is_active: false })] });
		const { asked } = await installed(db, { meanwhile: () => Object.assign(db.tables.ghl_locations[0], { access_token: "at-own", is_active: true }) });
		assert.equal(asked.length, 1);
		assert.deepEqual(db.tables.ghl_locations, [locationRow({ access_token: "at-own" })]);
	});

	it("writes nothing for a location that is connected, or whose agency has no token that works", async () => {
		const on = locationRow();
		const off = locationRow({ is_active: false });
		for (const [label, connections, row] of [
			["connected", [agencyRow()], on],
			["no connection", [], off],
			["another company's", [agencyRow({ company_id: "CO2" })], off],
			["one location's own install", [agencyRow({ user_type: "Location" })], off],
			["opened before any install", [agencyRow({ access_token: "pending-link" })], off],
			["revoked", [agencyRow({ revoked_at: "2026-12-20T00:00:00.000Z" })], off],
			["run out", [agencyRow({ token_expires_at: "2026-12-20T00:00:00.000Z" })], off],
		] as const) {
			const db = fakeTables({ ghl_connections: [...connections], ghl_locations: [row] });
			assert.deepEqual(await installed(db), { answer: recorded, asked: [] }, label);
			assert.deepEqual(db.tables, { ghl_connections: connections, ghl_locations: [row] }, label);
		}
	});

	it("answers HighLevel the same when the token is refused or does not come", async () => {
		for (const token of [Response.json({ message: "no" }, { status: 400 }), null]) {
			const db = fakeTables({ ghl_connections: [agencyRow()] });
			const { answer, asked } = await installed(db, { token });
			assert.deepEqual(answer, recorded);
			assert.equal(asked.length, 1);
			assert.deepEqual(db.tables.ghl_locations, []);
		}
	});

	it("leaves an event alone that does not name both the company and the location", async () => {
		for (const event of [{ locationId: undefined }, { companyId: undefined }]) {
			const db = fakeTables({ ghl_connections: [agencyRow()] });
			assert.deepEqual(await installed(db, { event }), { answer: { received: true, action: "skipped" }, asked: [] });
			assert.equal(db.tables.ghl_locations, undefined);
		}
	});
});
