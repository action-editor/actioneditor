import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
	beehiivEventEmail,
	beehiivEventId,
	beehiivEventType,
	tokenMatches,
} from "../integrations/beehiiv/webhook";

test("beehiivEventId prefers the delivery's id, then uid, then a hash of the raw body", () => {
	assert.equal(beehiivEventId({ id: "evt_1", uid: "uid_1" }, "{}"), "evt_1");
	assert.equal(beehiivEventId({ uid: " uid_2 " }, "{}"), "uid_2");

	const raw = '{"event_type":"subscription.created","data":{"email":"a@b.c"}}';
	const expected = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
	assert.equal(beehiivEventId(JSON.parse(raw), raw), expected);
	assert.equal(beehiivEventId(null, raw), expected);
	assert.equal(beehiivEventId({ id: "" }, raw), expected);
	assert.equal(beehiivEventId({ id: 123 }, raw), expected, "non-string ids are ignored");
	assert.notEqual(beehiivEventId(null, raw), beehiivEventId(null, `${raw} `));
});

test("beehiivEventEmail reads data.email or data.subscription.email, lower-cased", () => {
	assert.equal(beehiivEventEmail({ data: { email: " Person@Example.com " } }), "person@example.com");
	assert.equal(
		beehiivEventEmail({ data: { subscription: { email: "Nested@Example.com" } } }),
		"nested@example.com",
	);
	assert.equal(
		beehiivEventEmail({ data: { email: "top@example.com", subscription: { email: "nested@example.com" } } }),
		"top@example.com",
	);
	assert.equal(beehiivEventEmail({ data: {} }), "");
	assert.equal(beehiivEventEmail({}), "");
	assert.equal(beehiivEventEmail(null), "");
	assert.equal(beehiivEventEmail({ data: { email: 7 } }), "");
});

test("beehiivEventType reads event_type, falls back to type, else unknown", () => {
	assert.equal(beehiivEventType({ event_type: "subscription.confirmed" }), "subscription.confirmed");
	assert.equal(beehiivEventType({ type: "subscription.deleted" }), "subscription.deleted");
	assert.equal(beehiivEventType({}), "unknown");
	assert.equal(beehiivEventType(null), "unknown");
});

test("tokenMatches compares in constant time and is false on a length mismatch", () => {
	assert.equal(tokenMatches("secret-token", "secret-token"), true);
	assert.equal(tokenMatches("secret-tokeN", "secret-token"), false);
	assert.equal(tokenMatches("secret", "secret-token"), false, "shorter never throws");
	assert.equal(tokenMatches("secret-token-longer", "secret-token"), false, "longer never throws");
	assert.equal(tokenMatches("", "secret-token"), false);
	assert.equal(tokenMatches(null, "secret-token"), false);
	assert.equal(tokenMatches(undefined, "secret-token"), false);
	assert.equal(tokenMatches("secret-token", ""), false, "an unset expected token matches nothing");
	assert.equal(tokenMatches("", ""), false);
});
