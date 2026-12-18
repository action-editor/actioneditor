/**
 * The /setup page's key checks (lib/setup/keys.ts): every key is listed once,
 * the states say only set / default / missing (never a value), and the
 * integrations' "where to get it" links are https pages.
 *
 * Run: npx tsx test/setup-keys.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setupKeySections, setupKeyStates } from "../lib/setup/keys";

test("every key is listed once, core first, with the keys the site cannot work without", () => {
	const sections = setupKeySections();
	assert.equal(sections[0].id, "core");
	const names = sections.flatMap((s) => s.keys.map((k) => k.name));
	assert.equal(new Set(names).size, names.length, `listed twice: ${names.filter((n, i) => names.indexOf(n) !== i).join(", ")}`);
	const required = sections.flatMap((s) => s.keys).filter((k) => k.need === "required").map((k) => k.name);
	for (const name of ["SETUP_TOKEN", "GHL_SHARED_SECRET", "ADMIN_EMAILS"]) assert.ok(required.includes(name), name);
	// Worked out from the request or from other keys (lib/env/prepare.ts derivedEnv), or a site setting: not asked for.
	assert.ok(!required.includes("PUBLIC_APP_URL"));
	for (const name of ["PUBLIC_AUTH_GOOGLE", "PUBLIC_PAYPAL_ENV", "HIGHLEVEL_HOSTED_POSTING", "HIGHLEVEL_POSTING_USER_ID", "GHL_API_BASE", "UPLOAD_POST_API_BASE", "UPLOAD_POST_TEST_API_KEY", "KV_REST_API_URL"]) {
		assert.ok(!names.includes(name), `${name} is not listed`);
	}
	const fleet = sections.find((s) => s.id === "fleet");
	assert.match(fleet?.signup?.label ?? "", /\(referral link\)$/);
	const paypal = sections.find((s) => s.id === "paypal");
	assert.ok(paypal?.keys.some((k) => k.name === "PAYPAL_CLIENT_SECRET" && k.need === "feature"));
	assert.equal(paypal?.group, "PAYPAL");
	for (const s of sections) if (s.link) assert.match(s.link.url, /^https:\/\//, s.id);
});

test("states name what is set, defaulted or missing, and carry no value", () => {
	const env = { GHL_SHARED_SECRET: "a-very-secret-value", ENTITLEMENTS_ENFORCE: "1", PAYPAL_CLIENT_SECRET: "  " };
	const sections = [
		{
			id: "t",
			title: "t",
			summary: "",
			keys: [
				{ name: "GHL_SHARED_SECRET", need: "required" as const, secret: true, about: "" },
				{ name: "ENTITLEMENTS_ENFORCE", need: "optional" as const, secret: false, about: "" },
				{ name: "PAYPAL_CLIENT_SECRET", need: "feature" as const, secret: true, about: "" },
				{ name: "SETUP_TOKEN", need: "required" as const, secret: true, about: "" },
			],
		},
	];
	const states = setupKeyStates(env, sections);
	assert.deepEqual(states, { GHL_SHARED_SECRET: "set", ENTITLEMENTS_ENFORCE: "default", PAYPAL_CLIENT_SECRET: "missing", SETUP_TOKEN: "missing" });
	assert.ok(!JSON.stringify(states).includes("a-very-secret-value"));
});

test("every key says what it is for, and every key has an example of its shape", () => {
	for (const s of setupKeySections()) {
		for (const k of s.keys) {
			assert.ok(k.about.trim(), `${k.name} has a description`);
			assert.ok(k.example?.trim(), `${k.name} has an example`);
		}
	}
});
