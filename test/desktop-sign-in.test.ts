import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { handoffPage, makeDesktopSignInCode, readDesktopSignInCode } from "../lib/auth/desktop-sign-in";
import { parsePluginLink } from "../lib/desktop/plugin-link";
import {
	DESKTOP_SIGN_IN_HANDOFF_PATH,
	DESKTOP_SIGN_IN_TTL_MS,
	desktopSignInLink,
	googleInBrowserUrl,
	isGoogleSignInStart,
	readDesktopSignInLink,
} from "../lib/desktop/sign-in-link";

process.env.GHL_SHARED_SECRET ||= "test-secret-for-desktop-sign-in";

function pair() {
	const verifier = randomBytes(32).toString("base64url");
	return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

const SITE = "https://www.actioneditor.com";

test("only the site's own Google start is caught", () => {
	assert.equal(isGoogleSignInStart(`${SITE}/api/auth/google?next=%2Fapp&site=action-editor`, SITE), true);
	assert.equal(isGoogleSignInStart(`${SITE}/api/auth/google/callback?code=x`, SITE), false);
	assert.equal(isGoogleSignInStart("https://evil.example/api/auth/google", SITE), false);
	assert.equal(isGoogleSignInStart(`${SITE}/login`, SITE), false);
	assert.equal(isGoogleSignInStart("not a url", SITE), false);
});

test("the browser address keeps the link's choices and points next at the handoff", () => {
	const { challenge } = pair();
	const plan = googleInBrowserUrl(`${SITE}/api/auth/google?next=%2Fapp%2Fsettings&site=action-editor&updates=1`, challenge);
	assert.ok(plan);
	assert.equal(plan.next, "/app/settings");
	assert.equal(plan.site, "action-editor");
	const u = new URL(plan.url);
	assert.equal(u.origin + u.pathname, `${SITE}/api/auth/google`);
	assert.equal(u.searchParams.get("next"), `${DESKTOP_SIGN_IN_HANDOFF_PATH}?challenge=${challenge}`);
	assert.equal(u.searchParams.get("site"), "action-editor");
	assert.equal(u.searchParams.get("updates"), "1");
	assert.equal(googleInBrowserUrl(`${SITE}/api/auth/google`, "short"), null);
	assert.equal(googleInBrowserUrl(`${SITE}/api/auth/google`, challenge)?.next, "/app");
});

test("sign-in links are told apart from plugin links", () => {
	assert.equal(readDesktopSignInLink(desktopSignInLink("abc.def-_")), "abc.def-_");
	assert.equal(readDesktopSignInLink("actioneditor://sign-in?code="), "");
	assert.equal(readDesktopSignInLink("actioneditor://sign-in?code=<script>"), "");
	assert.equal(readDesktopSignInLink("actioneditor://plugin/install?url=https%3A%2F%2Fx.example%2Fa.aeplugin"), null);
	assert.equal(readDesktopSignInLink("https://sign-in/?code=abc"), null);
	assert.equal(parsePluginLink(desktopSignInLink("abc")), null);
});

test("a code signs in only with its own verifier, before it expires", async () => {
	const { verifier, challenge } = pair();
	const now = 1_800_000_000_000;
	const code = makeDesktopSignInCode("user-1", challenge, now);
	assert.equal(await readDesktopSignInCode(code, verifier, now + 1000), "user-1");
	assert.equal(await readDesktopSignInCode(code, pair().verifier, now + 1000), null);
	assert.equal(await readDesktopSignInCode(code, verifier, now + DESKTOP_SIGN_IN_TTL_MS + 1), null);
	assert.equal(await readDesktopSignInCode(`${code}x`, verifier, now), null);
	assert.equal(await readDesktopSignInCode(code, "short", now), null);
	assert.throws(() => makeDesktopSignInCode("user-1", "not-a-challenge", now));
	// The code reaches the app through the link and back intact.
	assert.equal(readDesktopSignInLink(desktopSignInLink(code)), code);
});

test("the handoff page opens the app link and escapes it", () => {
	const html = handoffPage("abc.def");
	assert.match(html, /http-equiv="refresh" content="0;url=actioneditor:\/\/sign-in\?code=abc\.def"/);
	assert.match(html, /href="actioneditor:\/\/sign-in\?code=abc\.def"/);
	assert.doesNotMatch(handoffPage('a"><b'), /"><b/);
});
