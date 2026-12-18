/**
 * POST /api/social-connections: a `reconnectAccounts` list from the browser is
 * a reconnect (past the plan's account limit) only when it names an account
 * the caller already has a row for.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync("app/api/social-connections/route.ts", "utf8");

test("the quota's reconnect flag is checked against the caller's own rows", () => {
	assert.doesNotMatch(src, /reconnect:\s*Boolean\(reconnectAccounts/);
	assert.match(src, /reconnect:\s*await ownsReconnectAccount\(supabase, userId, platform, reconnectAccounts\)/);
	const fn = src.slice(src.indexOf("async function ownsReconnectAccount"));
	assert.match(fn, /\.eq\("user_id", userId\)/);
	assert.match(fn, /\.eq\("platform", platform\)/);
	assert.match(fn, /\.in\(column, wanted\)/);
	assert.doesNotMatch(fn.slice(0, fn.indexOf("\n}\n")), /\.or\(/, "no id is put into a filter string");
});
