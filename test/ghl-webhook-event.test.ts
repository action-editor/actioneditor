import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	GHL_WEBHOOK_MAX_AGE_MS,
	checkGhlWebhookEvent,
	firstSightOfGhlWebhook,
	ghlAppId,
} from "../lib/ghl/webhook-event";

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
