/**
 * The API's cross-site request forgery guard (lib/auth/cross-site-guard.ts):
 * the session cookie is SameSite=None, so a write another site's page sends
 * with it is refused; our own pages, same-site hosts, servers and bearer
 * clients (no cookie) pass. Checked on the pure decision, on updateSession and
 * on proxy.ts, which both builds run for every /api request.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { crossSiteVerdict, GUARDED_SESSION_COOKIE, isCrossSiteRequest } from "../lib/auth/cross-site-guard";
import { SESSION_COOKIE } from "../lib/ghl/sso";
import { updateSession } from "../lib/supabase/middleware";
import { proxy } from "../proxy";

const COOKIE = { cookie: `${SESSION_COOKIE}=signed.session.value` };
const EVIL = { "sec-fetch-site": "cross-site", origin: "https://evil.example" };

const req = (method: string, path: string, headers: Record<string, string> = {}, host = "www.actioneditor.com") =>
	new AppRequest(`https://${host}${path}`, { method, headers });
const refused = (method: string, path: string, headers: Record<string, string> = {}, host?: string) =>
	crossSiteVerdict(req(method, path, headers, host)).refuse;

test("the guard reads the cookie the session is kept in", () => {
	assert.equal(GUARDED_SESSION_COOKIE, SESSION_COOKIE);
});

test("another site's write carrying the session cookie is refused", () => {
	for (const [method, path] of [
		["POST", "/api/auth/password/set"],
		["POST", "/api/team/members"],
		["POST", "/api/api-keys"],
		["DELETE", "/api/api-keys"],
		["PATCH", "/api/editor/shotstack-templates/abc"],
		["PUT", "/api/user/ai-preferences"],
		["POST", "/api/server-action"],
	]) {
		assert.equal(refused(method, path, { ...EVIL, ...COOKIE }), true, `${method} ${path}`);
	}
	// A text/plain form post from an older browser: Origin only.
	assert.equal(refused("POST", "/api/auth/password/set", { origin: "https://evil.example", ...COOKIE }), true);
	// A sandboxed frame, a file:// page or a redirect through another site.
	assert.equal(refused("POST", "/api/team/members", { origin: "null", ...COOKIE }), true, "Origin: null");
	assert.equal(refused("POST", "/api/team/members", { origin: "not a url", ...COOKIE }), true, "unparseable Origin");
	// Lower-case method names and doubled or trailing slashes do not step around it.
	assert.equal(refused("post", "/api/team/members", { ...EVIL, ...COOKIE }), true);
	assert.equal(refused("POST", "//api//team/members/", { ...EVIL, ...COOKIE }), true);
});

test("our own pages pass: same origin (also inside HighLevel's frame), same site, typed in, header-less", () => {
	const write = (headers: Record<string, string>, host?: string) => refused("POST", "/api/team/members", { ...headers, ...COOKIE }, host);
	assert.equal(write({ "sec-fetch-site": "same-origin", origin: "https://www.actioneditor.com" }), false, "same-origin");
	assert.equal(write({ "sec-fetch-site": "same-site", origin: "https://actioneditor.com" }), false, "apex → www");
	assert.equal(write({ "sec-fetch-site": "none" }), false, "browser-initiated (the desktop app's sign-in hand-off)");
	assert.equal(write({ origin: "https://www.actioneditor.com" }), false, "Origin only, same host");
	assert.equal(write({ origin: "https://www.contentrewardsai.com" }, "www.contentrewardsai.com"), false, "each host's own pages");
	assert.equal(write({}), false, "no browser headers: a server, curl, a worker machine");
	// A shared domain that is not a public suffix: someone else's site there is
	// "same-site" to the browser, but it is not our host.
	assert.equal(
		write({ "sec-fetch-site": "same-site", origin: "https://evil.vibepreview.app" }, "mine.vibepreview.app"),
		true,
		"a sibling on a shared domain",
	);
	assert.equal(write({ "sec-fetch-site": "same-site" }), true, "same-site with no Origin to check");
	// Sec-Fetch-Site wins over Origin when both are there.
	assert.equal(write({ "sec-fetch-site": "same-origin", origin: "https://evil.example" }), false);
});

test("without the session cookie nothing can be forged: bearer clients, webhooks and other sites' apps pass", () => {
	assert.equal(refused("POST", "/api/mcp", { "sec-fetch-site": "cross-site", origin: "https://claude.ai", authorization: "Bearer t" }), false, "browser MCP client");
	assert.equal(refused("POST", "/api/oauth/token", { "sec-fetch-site": "cross-site", origin: "https://claude.ai" }), false, "token endpoint");
	assert.equal(refused("POST", "/api/team/members", EVIL), false, "cross-site, no cookie");
	assert.equal(refused("POST", "/api/team/members", { ...EVIL, cookie: "other=1; ae_session=" }), false, "empty cookie value");
	assert.equal(refused("POST", "/api/paypal/webhook", {}), false);
});

test("reads pass; the logout GET is guarded like a write", () => {
	for (const method of ["GET", "HEAD", "OPTIONS"]) {
		assert.equal(refused(method, "/api/team/members", { ...EVIL, ...COOKIE }), false, method);
	}
	assert.equal(refused("GET", "/api/auth/logout", { ...EVIL, ...COOKIE }), true, "an <img> on another site");
	assert.equal(refused("GET", "/api/auth/logout/", { ...EVIL, ...COOKIE }), true);
	assert.equal(refused("GET", "/api/auth/logout?next=/guest", { "sec-fetch-site": "same-origin", ...COOKIE }), false, "our Log out link");
	assert.equal(refused("GET", "/api/auth/logout", EVIL), false, "nobody signed in: nothing to sign out");
	assert.equal(refused("OPTIONS", "/api/auth/logout", { ...EVIL, ...COOKIE }), false);
});

test("pages are outside the guard (Next.js and the server-action route check their own origin)", () => {
	assert.equal(refused("POST", "/app/media", { ...EVIL, ...COOKIE }), false);
	assert.equal(refused("POST", "/apiary", { ...EVIL, ...COOKIE }), false);
	assert.equal(refused("POST", "/oauth/consent", { ...EVIL, ...COOKIE }), false);
});

test("/api/ghl keeps its rule: any cross-site write refused, cookie or not; HighLevel's server calls pass", () => {
	assert.equal(refused("POST", "/api/ghl/media/delete", EVIL), true, "no cookie, still refused");
	assert.equal(refused("DELETE", "/api/ghl/me", { origin: "null" }), true);
	assert.equal(refused("POST", "/api/ghl/media/delete", { "sec-fetch-site": "same-origin" }), false);
	assert.equal(refused("GET", "/api/ghl/me", { ...EVIL, ...COOKIE }), false);
	for (const path of [
		"/api/ghl/webhooks",
		"/api/ghl/external-auth/token",
		"/api/ghl/external-auth/refresh",
		"/api/ext-hooks",
		"/api/ext-auth/token",
		"/api/ext-auth/refresh",
	]) {
		assert.equal(refused("POST", path, { ...EVIL, ...COOKIE }), false, path);
	}
	// The public alias of a HighLevel write is under the general rule.
	assert.equal(refused("POST", "/api/ext-sso", { ...EVIL, ...COOKIE }), true);
	assert.equal(refused("POST", "/api/ext-sso", EVIL), false);
});

test("isCrossSiteRequest is the same function the middleware exports", async () => {
	const mw = await import("../lib/supabase/middleware");
	assert.equal(mw.isCrossSiteRequest, isCrossSiteRequest);
});

test("updateSession and proxy.ts answer 403 JSON; allowed requests go on", async () => {
	const forged = await updateSession(req("POST", "/api/auth/password/set", { ...EVIL, ...COOKIE }));
	assert.equal(forged.status, 403);
	assert.deepEqual(await forged.json(), { error: "Cross-site requests are not accepted here." });
	assert.equal((await updateSession(req("POST", "/api/auth/password/set", { "sec-fetch-site": "same-origin", ...COOKIE }))).headers.get("x-middleware-next"), "1");

	// proxy.ts is what both builds run first (src/server.ts hands every /api request to it).
	for (const host of ["www.actioneditor.com", "actioneditor.com", "www.contentrewardsai.com", "extensiblecontent.com", "localhost"]) {
		const res = await proxy(req("POST", "/api/team/members", { ...EVIL, ...COOKIE }, host));
		assert.equal(res.status, 403, host);
		const ok = await proxy(req("POST", "/api/team/members", { "sec-fetch-site": "same-origin", ...COOKIE }, host));
		assert.equal(ok.headers.get("x-middleware-next"), "1", host);
	}
	assert.equal((await proxy(req("GET", "/api/auth/logout", { ...EVIL, ...COOKIE }))).status, 403);
	assert.equal((await proxy(req("POST", "/api/mcp", { "sec-fetch-site": "cross-site", origin: "https://claude.ai" }))).headers.get("x-middleware-next"), "1");
});
