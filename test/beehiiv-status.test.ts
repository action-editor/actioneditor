import assert from "node:assert/strict";
import { test } from "node:test";
import {
	beehiivOptedIn,
	mapBeehiivStatus,
	newsletterSubscribeBody,
} from "../integrations/beehiiv/api";

test("mapBeehiivStatus keeps the known statuses and normalizes case and whitespace", () => {
	for (const s of [
		"validating",
		"invalid",
		"pending",
		"active",
		"inactive",
		"needs_attention",
		"paused",
	]) {
		assert.equal(mapBeehiivStatus(s), s);
	}
	assert.equal(mapBeehiivStatus(" Active "), "active");
	assert.equal(mapBeehiivStatus("PENDING"), "pending");
});

test("mapBeehiivStatus returns unknown for anything else", () => {
	assert.equal(mapBeehiivStatus("deleted"), "unknown");
	assert.equal(mapBeehiivStatus(""), "unknown");
	assert.equal(mapBeehiivStatus(null), "unknown");
	assert.equal(mapBeehiivStatus(undefined), "unknown");
	assert.equal(mapBeehiivStatus(42), "unknown");
	assert.equal(mapBeehiivStatus({ status: "active" }), "unknown");
});

test("beehiivOptedIn is true only while emails are (about to be) sent", () => {
	assert.equal(beehiivOptedIn("active"), true);
	assert.equal(beehiivOptedIn("pending"), true);
	assert.equal(beehiivOptedIn("validating"), true);
	assert.equal(beehiivOptedIn("inactive"), false);
	assert.equal(beehiivOptedIn("paused"), false);
	assert.equal(beehiivOptedIn("invalid"), false);
	assert.equal(beehiivOptedIn("needs_attention"), false);
	assert.equal(beehiivOptedIn("unknown"), false);
});

test("newsletterSubscribeBody reactivates, sends the welcome email and tags the source", () => {
	const body = newsletterSubscribeBody("Person@Example.com", "settings");
	assert.deepEqual(body, {
		email: "Person@Example.com",
		reactivate_existing: true,
		send_welcome_email: true,
		double_opt_override: "off",
		utm_source: "settings",
		utm_medium: "signup",
	});
	assert.equal(newsletterSubscribeBody("a@b.c", "whop").utm_source, "whop");
});
