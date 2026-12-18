import assert from "node:assert/strict";
import test from "node:test";
import { derivedEnv, prepareServerEnv } from "../lib/env/prepare";

const off = { hostedPosting: false, hostedPostingUserId: null };

test("derivedEnv: the site's address, PayPal's mode and the Google button come from what is set", () => {
	assert.deepEqual(derivedEnv({}, null, off), {});
	assert.deepEqual(derivedEnv({ PAYPAL_ENV: "live", GOOGLE_SIGN_IN_CLIENT_ID: "x" }, "https://a.example", off), {
		PUBLIC_APP_URL: "https://a.example",
		PUBLIC_PAYPAL_ENV: "live",
		PUBLIC_AUTH_GOOGLE: "1",
	});
	assert.equal(derivedEnv({ GOOGLE_DRIVE_CLIENT_ID: "x" }, null, off).PUBLIC_AUTH_GOOGLE, "1");
	assert.equal(derivedEnv({}, "https://a.example/path", off).PUBLIC_APP_URL, undefined, "an origin, never a path");
	assert.deepEqual(derivedEnv({}, null, { hostedPosting: true, hostedPostingUserId: "abcDEF12345" }), {
		HIGHLEVEL_HOSTED_POSTING: "1",
		HIGHLEVEL_POSTING_USER_ID: "abcDEF12345",
	});
});

test("prepareServerEnv: an install's own value wins; a worked-out one follows the request", () => {
	const env: Record<string, string | undefined> = { PUBLIC_APP_URL: "https://own.example" };
	prepareServerEnv(env, "https://other.example");
	assert.equal(env.PUBLIC_APP_URL, "https://own.example");
	const bare: Record<string, string | undefined> = {};
	prepareServerEnv(bare, "https://one.example");
	assert.equal(bare.PUBLIC_APP_URL, "https://one.example");
	prepareServerEnv(bare, "https://two.example");
	assert.equal(bare.PUBLIC_APP_URL, "https://two.example");
});
