import assert from "node:assert/strict";
import test from "node:test";
import { derivedEnv, prepareServerEnv } from "../lib/env/prepare";
import { withAskedOrigin } from "../lib/site/app-origin";

const off = { hostedPosting: false, hostedPostingUserId: null };

test("derivedEnv: PayPal's mode, the Google button and hosted posting come from what is set", () => {
	assert.deepEqual(derivedEnv({}, off), {});
	assert.deepEqual(derivedEnv({ PAYPAL_ENV: "live", GOOGLE_SIGN_IN_CLIENT_ID: "x" }, off), { PUBLIC_PAYPAL_ENV: "live", PUBLIC_AUTH_GOOGLE: "1" });
	assert.equal(derivedEnv({ GOOGLE_DRIVE_CLIENT_ID: "x" }, off).PUBLIC_AUTH_GOOGLE, "1");
	assert.deepEqual(derivedEnv({}, { hostedPosting: true, hostedPostingUserId: "abcDEF12345" }), {
		HIGHLEVEL_HOSTED_POSTING: "1",
		HIGHLEVEL_POSTING_USER_ID: "abcDEF12345",
	});
});

test("prepareServerEnv: an install's own value stays; a worked-out one follows what it is made from", () => {
	const env: Record<string, string | undefined> = { PAYPAL_ENV: "live", PUBLIC_AUTH_GOOGLE: "0", GOOGLE_SIGN_IN_CLIENT_ID: "x" };
	prepareServerEnv(env);
	assert.equal(env.PUBLIC_AUTH_GOOGLE, "0");
	assert.equal(env.PUBLIC_PAYPAL_ENV, "live");
	env.PAYPAL_ENV = "sandbox";
	prepareServerEnv(env);
	assert.equal(env.PUBLIC_PAYPAL_ENV, "sandbox");
});

test("prepareServerEnv: the address a request came in on never gets into the environment, which all requests share", () => {
	const env: Record<string, string | undefined> = {};
	withAskedOrigin("https://one.example", () => prepareServerEnv(env));
	assert.equal(env.PUBLIC_APP_URL, undefined);
	assert.doesNotMatch(JSON.stringify(env), /one\.example/);
});
