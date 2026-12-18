import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discoveryContact, mppDecision } from "../integrations/agentcash/config";

const SECRET = "a".repeat(64);
const KV = { KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t" };

describe("mppDecision", () => {
	it("is off with no secret (no secret derived from the public payee any more)", () => {
		const d = mppDecision({ EVM_PAYEE_ADDRESS: "0x2222222222222222222222222222222222222222", MPP_OPERATOR_KEY: "0xabc" });
		assert.equal(d.enabled, false);
	});

	it("is off with a short secret", () => {
		assert.equal(mppDecision({ MPP_SECRET_KEY: "short", ...KV }).enabled, false);
	});

	it("is off in production without the KV store", () => {
		assert.equal(mppDecision({ MPP_SECRET_KEY: SECRET, NODE_ENV: "production" }).enabled, false);
	});

	it("is on with a real secret and KV in production, or a real secret in development", () => {
		assert.equal(mppDecision({ MPP_SECRET_KEY: SECRET, NODE_ENV: "production", ...KV }).enabled, true);
		assert.equal(mppDecision({ MPP_SECRET_KEY: SECRET, NODE_ENV: "development" }).enabled, true);
	});
});

describe("discoveryContact", () => {
	it("omits the contact when unset", () => {
		assert.equal(discoveryContact({}), undefined);
	});

	it("prefers AGENTCASH_CONTACT_EMAIL, then SUPPORT_EMAIL, and ignores junk", () => {
		assert.deepEqual(discoveryContact({ AGENTCASH_CONTACT_EMAIL: "a@x.io", SUPPORT_EMAIL: "b@x.io" }), { email: "a@x.io" });
		assert.deepEqual(discoveryContact({ SUPPORT_EMAIL: " b@x.io " }), { email: "b@x.io" });
		assert.equal(discoveryContact({ SUPPORT_EMAIL: "not an email" }), undefined);
	});
});
