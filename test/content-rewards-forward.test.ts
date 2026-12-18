import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { forwardUrlFor, siteForwardUrl } from "../lib/site/forward-hosts";
import { parseSiteSetting, SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";

const SITE = "https://www.example.com";
const OLD = ["old.example.org", "www.old.example.org"];
const fwd = (pathname: string, extra: Partial<Parameters<typeof forwardUrlFor>[0]> = {}) =>
	forwardUrlFor({ host: "www.old.example.org", pathname, ...extra }, OLD, SITE);

test("a forwarded domain's pages go to the same path on the site's address", () => {
	assert.equal(fwd("/"), "https://www.example.com/");
	assert.equal(fwd("/", { search: "?utm_source=x" }), "https://www.example.com/?utm_source=x");
	assert.equal(fwd("/start"), "https://www.example.com/");
	assert.equal(fwd("/login", { search: "?next=/app" }), "https://www.example.com/login?next=/app");
	assert.equal(fwd("/connect/abc"), "https://www.example.com/connect/abc");
	assert.equal(fwd("/plan/abc"), "https://www.example.com/plan/abc");
	assert.equal(fwd("/mcp/docs/link-ingestion"), "https://www.example.com/mcp/docs/link-ingestion");
	assert.equal(fwd("/developers/create-a-plugin"), "https://www.example.com/developers/create-a-plugin");
	assert.equal(forwardUrlFor({ host: "old.example.org:443", pathname: "/app" }, OLD, SITE), "https://www.example.com/app");
	assert.equal(forwardUrlFor({ host: "OLD.example.org.", pathname: "/app" }, OLD, `${SITE}/`), "https://www.example.com/app");
});

test("callbacks, worker pages, embeds, in-flight posts and other hosts stay where they are", () => {
	for (const path of [
		"/api", "/api/paypal/webhook", "/api/mcp", "/my-link", "/l/abc", "/worker", "/worker/authorize", "/live",
		"/live/obs/player", "/ai-window", "/ext/settings", "/.well-known/oauth-authorization-server", "/openapi.json", "/apple",
	]) {
		assert.equal(fwd(path), null, path);
	}
	assert.equal(fwd("/app", { method: "POST" }), null);
	assert.equal(fwd("/app", { fetchDest: "iframe" }), null);
	assert.equal(fwd("/app", { fetchDest: "document" }), "https://www.example.com/app");
	for (const host of ["www.example.com", "links.example.com", "localhost"]) {
		assert.equal(forwardUrlFor({ host, pathname: "/" }, OLD, SITE), null, host);
	}
});

test("nothing forwards without a list and an address, and the site never forwards to itself", () => {
	assert.equal(forwardUrlFor({ host: "old.example.org", pathname: "/" }, [], SITE), null);
	assert.equal(forwardUrlFor({ host: "old.example.org", pathname: "/" }, OLD, null), null);
	assert.equal(forwardUrlFor({ host: "www.example.com", pathname: "/" }, ["www.example.com"], SITE), null);
	// No domain is built in: a fresh install forwards nothing.
	assert.deepEqual(SITE_SETTING_DEFAULTS.forwardHosts, []);
	assert.equal(SITE_SETTING_DEFAULTS.address, null);
	assert.equal(siteForwardUrl({ host: "old.example.org", pathname: "/" }), null);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, forwardHosts: OLD, address: SITE });
	try {
		assert.equal(siteForwardUrl({ host: "old.example.org", pathname: "/login" }), "https://www.example.com/login");
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	}
});

test("the address and the forwarded domains are checked when saved", () => {
	assert.equal(parseSiteSetting("address", "www.example.com/path?x=1"), "https://www.example.com");
	assert.equal(parseSiteSetting("address", ""), null);
	assert.equal(parseSiteSetting("address", "http://www.example.com"), undefined);
	assert.deepEqual(parseSiteSetting("forwardHosts", ["https://Old.Example.org/x", "old.example.org"]), ["old.example.org"]);
	assert.equal(parseSiteSetting("forwardHosts", ["not a host"]), undefined);
	assert.equal(parseSiteSetting("supportEmail", " Help@Example.com "), "help@example.com");
	assert.equal(parseSiteSetting("supportEmail", "nope"), undefined);
	assert.deepEqual(parseSiteSetting("newsletter", { url: "list.example.com", beehiivPublicationId: "pub_abc-123" }), {
		url: "https://list.example.com/",
		beehiivPublicationId: "pub_abc-123",
	});
	assert.equal(parseSiteSetting("newsletter", {}), null);
	assert.equal(parseSiteSetting("newsletter", { welcomeAutomationId: "bad id" }), undefined);
});

test("the proxy forwards before any other host rule and passes the frame header", () => {
	const proxy = readFileSync(new URL("../proxy.ts", import.meta.url), "utf8");
	assert.ok(proxy.indexOf("siteForwardUrl({") < proxy.indexOf("isActionEditorSurface(host"));
	assert.match(proxy, /fetchDest: request\.headers\.get\("sec-fetch-dest"\)/);
	// No domain name is written into the rule or the proxy.
	for (const file of ["../proxy.ts", "../lib/site/forward-hosts.ts"]) {
		assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /[a-z0-9-]+\.(com|org|net)\b/, file);
	}
});

test("the root page redirects to the guest editor or sign-in", () => {
	const page = readFileSync(new URL("../src/routes/index.tsx", import.meta.url), "utf8");
	assert.doesNotMatch(page, /use client/);
	// The site's front door decides (sites/action-editor/host.ts; tested in guest-editor.test.ts).
	// On actioneditor.com the root is that front door itself; every other host is sent to it.
	assert.match(page, /throw redirect\(\{ href: frontDoorPath\(\) \}\)/);
});

test("skills are listed as action-editor:// and the old scheme still reads", async () => {
	const { isPublicSkillUri } = await import("../lib/mcp/markdown-loader");
	const { listResources, readResource } = await import("../lib/mcp/resources");
	assert.ok(listResources().length > 0);
	for (const r of listResources()) assert.match(r.uri, /^action-editor:\/\/skills\//);
	const now = readResource("action-editor://skills/overview");
	const old = readResource("extensible-content://skills/overview");
	assert.equal(old.contents[0].text, now.contents[0].text);
	assert.ok(isPublicSkillUri("extensible-content://skills/overview#x"));
	assert.ok(isPublicSkillUri("action-editor://skills/overview"));
	assert.equal(isPublicSkillUri("file:///etc/passwd"), false);
	assert.doesNotMatch(now.contents[0].text ?? "", /extensible-content:\/\//);
});
