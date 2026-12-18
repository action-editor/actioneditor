import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GHL_OAUTH_STATE_TTL_MS, readGhlOAuthState, signGhlOAuthState } from "../lib/ghl/oauth-state";
import { readSessionCookie, signState } from "../lib/ghl/sso";

// Both read the secret when called, not when imported.
process.env.GHL_SHARED_SECRET = "test-secret-for-ghl-oauth-state";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const NOW = 1_800_000_000_000;

test("a signed, unexpired state names its account", () => {
	const state = signGhlOAuthState("u1", NOW);
	assert.deepEqual(readGhlOAuthState(state, NOW), { kind: "user", userId: "u1", binding: null });
	const payload = JSON.parse(Buffer.from(state.split(".")[0], "base64url").toString());
	assert.deepEqual(Object.keys(payload).sort(), ["exp", "k", "u"], "the account rides as u, never userId");
	assert.equal(payload.exp, NOW + GHL_OAUTH_STATE_TTL_MS);
});

test("a state signed by the start route names its one-time cookie", () => {
	const state = signGhlOAuthState("u1", NOW, "hash-of-the-cookie");
	assert.deepEqual(readGhlOAuthState(state, NOW), { kind: "user", userId: "u1", binding: "hash-of-the-cookie" });
	assert.equal(readSessionCookie(state), null);
	assert.deepEqual(readGhlOAuthState(signState({ k: "ghl_oauth", u: "u1", exp: NOW + 60_000, n: 7 }), NOW), { kind: "invalid" });
	assert.deepEqual(readGhlOAuthState(signState({ k: "ghl_oauth", u: "u1", exp: NOW + 60_000, n: "" }), NOW), { kind: "invalid" });
});

test("the state handed to HighLevel is not a session cookie", () => {
	assert.equal(readSessionCookie(signGhlOAuthState("u1")), null);
});

test("no state is a marketplace install, linked to nobody", () => {
	assert.deepEqual(readGhlOAuthState(null, NOW), { kind: "none" });
	assert.deepEqual(readGhlOAuthState("", NOW), { kind: "none" });
});

test("forged, tampered, expired and old unsigned states are refused", () => {
	// The old format: base64url JSON anyone could write for any account.
	const unsigned = Buffer.from(JSON.stringify({ userId: "victim" })).toString("base64url");
	assert.deepEqual(readGhlOAuthState(unsigned, NOW), { kind: "invalid" });

	const good = signState({ k: "ghl_oauth", u: "u1", exp: NOW + 60_000 });
	const [, sig] = good.split(".");
	const swapped = `${Buffer.from(JSON.stringify({ k: "ghl_oauth", u: "victim", exp: NOW + 60_000 })).toString("base64url")}.${sig}`;
	assert.deepEqual(readGhlOAuthState(swapped, NOW), { kind: "invalid" });

	assert.deepEqual(readGhlOAuthState(signState({ k: "ghl_oauth", u: "u1", exp: NOW - 1 }), NOW), { kind: "invalid" });
	assert.deepEqual(readGhlOAuthState(signState({ k: "ghl_oauth", u: "u1" }), NOW), { kind: "invalid" }, "no expiry");
	assert.deepEqual(readGhlOAuthState(signState({ k: "ghl_oauth", exp: NOW + 60_000 }), NOW), { kind: "invalid" }, "no account");
	assert.deepEqual(
		readGhlOAuthState(signState({ k: "ghl_oauth", u: "u1", exp: NOW + 365 * 86_400_000 }), NOW),
		{ kind: "invalid" },
		"an expiry further out than a state lives",
	);
	// Other signed things, and the state's old shape (which was also a session cookie's shape).
	assert.deepEqual(readGhlOAuthState(signState({ userId: "u1", exp: NOW + 60_000 }), NOW), { kind: "invalid" }, "old shape");
	assert.deepEqual(readGhlOAuthState(signState({ k: "session", userId: "u1", exp: NOW + 60_000 }), NOW), { kind: "invalid" });
	assert.deepEqual(readGhlOAuthState(signState({ k: "fredirect", u: "u1", exp: NOW + 60_000 }), NOW), { kind: "invalid" });
});

test("start trusts only the session cookie and signs the state", () => {
	const start = read("app/api/ghl/auth/start/route.ts");
	assert.doesNotMatch(start, /searchParams\.get\("userId"\)/);
	assert.match(start, /readSessionCookie\(request\.cookies\.get\(SESSION_COOKIE\)\?\.value\)/);
	assert.match(start, /const binding = startOAuthBinding\("ghl", GHL_OAUTH_STATE_TTL_MS \/ 1000\);/);
	assert.match(start, /const state = signGhlOAuthState\(userId, Date\.now\(\), binding\.stateValue\);/);
	assert.match(start, /redirectWithCookies\(.*\[binding\.cookie\]\)/, "the cookie leaves with the redirect");
	assert.doesNotMatch(start, /signState\(\{ userId/);
	assert.doesNotMatch(start, /Buffer\.from\(JSON\.stringify/);
});

test("the callback refuses a state that does not verify before exchanging the code", () => {
	const callback = read("app/api/ghl/auth/callback/route.ts");
	const check = callback.indexOf('state.kind === "invalid"');
	assert.ok(check > 0, "the callback checks the state");
	assert.ok(check < callback.indexOf("exchangeCodeForToken(code"), "before the code is exchanged");
	assert.doesNotMatch(callback, /JSON\.parse\(\s*Buffer\.from\(stateParam/);
	// A state that names an account links only in the browser that started (test/oauth-browser-binding.test.ts).
	const bound = callback.indexOf("checkOAuthBinding({");
	assert.ok(bound > check && bound < callback.indexOf("exchangeCodeForToken(code"), "the browser is checked before the code is exchanged");
});

test("no link puts an account id in the start URL", () => {
	for (const file of [
		"lib/ghl/referral.ts",
		"lib/mcp/tools/accounts.ts",
		"packages/actioneditor-editor/editor/CloudSourcesSection.tsx",
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
	]) {
		assert.doesNotMatch(read(file), /auth\/start\?userId=/, file);
	}
});
