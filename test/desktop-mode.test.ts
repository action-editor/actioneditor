/**
 * The desktop app's bundled copy (PUBLIC_DESKTOP=1): the guest editor on
 * a loopback address with nothing behind it. What the flag changes, and what
 * the copy answers to a request (lib/desktop/proxy-rules.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { actionEditorReturnOrigin, isActionEditorHost, isActionEditorSurface, isLoopbackHost, siteOwnHosts } from "../sites/action-editor/host";
import { DESKTOP_DEFAULT_PORT, desktopRequestVerdict } from "../lib/desktop/proxy-rules";
import {
	ACTION_EDITOR_SITE,
	guestSignInHref,
	isDesktopBuild,
} from "../lib/editor/session";
import { setPublicSite } from "../lib/site/public-site";
import { onSite } from "./helpers/site-setup";

const withEnv = (vars: Record<string, string | undefined>, fn: () => void) => {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(vars)) {
		prev[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		fn();
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
};

test("the flag is off unless it is exactly 1", () => {
	withEnv({ PUBLIC_DESKTOP: undefined }, () => assert.equal(isDesktopBuild(), false));
	withEnv({ PUBLIC_DESKTOP: "0" }, () => assert.equal(isDesktopBuild(), false));
	withEnv({ PUBLIC_DESKTOP: "1" }, () => assert.equal(isDesktopBuild(), true));
});

// The site's own address, as the build names it: only that host (with or without www.) is the site.
const ADDRESS = { PUBLIC_APP_URL: "https://www.example.com", PUBLIC_SITE_URL: undefined };

test("the guest editor opens on a loopback host in a production desktop build only", () => {
	withEnv({ ...ADDRESS, PUBLIC_DESKTOP: undefined }, () => {
		assert.equal(isActionEditorSurface("127.0.0.1:47615", null, "production"), false);
		assert.equal(isActionEditorSurface("www.example.com", null, "production"), true);
		assert.equal(isActionEditorSurface("example.com:443", null, "production"), true);
		assert.equal(isActionEditorSurface("other.example.org", null, "production"), false);
	});
	withEnv({ ...ADDRESS, PUBLIC_DESKTOP: "1" }, () => {
		assert.equal(isActionEditorSurface("127.0.0.1:47615", null, "production"), true);
	});
});

test("with no address named, the site answers as itself on every host it is reached on", () => {
	withEnv({ PUBLIC_APP_URL: undefined, PUBLIC_SITE_URL: undefined, PUBLIC_DESKTOP: undefined, ACTION_EDITOR_ANY_HOST: undefined }, () => {
		assert.equal(isActionEditorSurface("anything.example.net", null, "production"), true);
		assert.equal(isActionEditorHost("anything.example.net"), true);
		assert.equal(isActionEditorHost(""), false);
		// No outside origin is trusted for a login handoff until an address is set.
		assert.equal(actionEditorReturnOrigin("https://anything.example.net", "production"), null);
	});
	withEnv({ ...ADDRESS }, () => {
		assert.equal(actionEditorReturnOrigin("https://example.com/x", "production"), "https://example.com");
		assert.equal(actionEditorReturnOrigin("http://www.example.com", "production"), null);
		assert.equal(actionEditorReturnOrigin("https://other.example.org", "production"), null);
	});
	// No domain is written into the site's own files.
	for (const file of ["../sites/action-editor/site.ts", "../sites/action-editor/host.ts"]) {
		assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /[a-z0-9-]+\.(com|org|net)\b/, file);
	}
});

test("the address in /admin is the site's too where the install names one; alone it shuts no other host out", async () => {
	const settings = { address: "https://video.example.com" };
	await onSite({ settings }, () => {
		assert.equal(siteOwnHosts(), null);
		assert.equal(isActionEditorHost("anything.example.net"), true);
	});
	await onSite({ env: { PUBLIC_APP_URL: "https://www.example.com" }, settings }, () => {
		assert.deepEqual(siteOwnHosts()?.sort(), ["example.com", "video.example.com", "www.example.com", "www.video.example.com"]);
		assert.equal(actionEditorReturnOrigin("https://video.example.com/x", "production"), "https://video.example.com");
		assert.equal(isActionEditorHost("other.example.org"), false);
	});
});

test("in the browser the hosts are the ones the server gave the page, not the ones the build was made with", () => {
	const browser = globalThis as { window?: unknown };
	const page = { origin: null, name: "Action Editor", supportEmail: null };
	withEnv(ADDRESS, () => {
		browser.window = {};
		try {
			setPublicSite({ ...page, hosts: ["video.example.com"] });
			assert.equal(isActionEditorHost("video.example.com"), true);
			assert.equal(isActionEditorHost("www.example.com"), false);
			setPublicSite({ ...page, hosts: null });
			assert.equal(isActionEditorHost("anything.example.net"), true);
		} finally {
			delete browser.window;
			setPublicSite({ ...page, hosts: null });
		}
	});
});

test("outside production a loopback host is the editor without ?site=; other hosts still need it", () => {
	withEnv({ ...ADDRESS, PUBLIC_DESKTOP: undefined, ACTION_EDITOR_ANY_HOST: undefined }, () => {
		for (const host of ["localhost:3000", "localhost", "127.0.0.1:3100", "[::1]:3000", "app.localhost:3000"]) {
			assert.equal(isActionEditorSurface(host, null, "development"), true, host);
			assert.equal(isActionEditorSurface(host, null, "production"), false, host);
		}
		assert.equal(isActionEditorSurface("preview.vercel.app", null, "development"), false);
		assert.equal(isActionEditorSurface("preview.vercel.app", "action-editor", "development"), true);
		assert.equal(isActionEditorSurface("localhost.evil.com", null, "development"), false);
		assert.equal(isLoopbackHost("127.0.0.1.evil.com"), false);
	});
});

test("sign-in from the bundled copy goes to the live site, without the local project hand-off", () => {
	withEnv({ PUBLIC_DESKTOP: "1" }, () => {
		const href = guestSignInHref({ localProjectId: "local_abc" });
		const url = new URL(href);
		assert.equal(url.origin, ACTION_EDITOR_SITE);
		assert.equal(url.pathname, "/login");
		assert.equal(url.searchParams.get("next"), "/app");
		assert.equal(href.includes("local_abc"), false);
		assert.equal(new URL(guestSignInHref({ next: "/app?upgrade=1" })).searchParams.get("next"), "/app?upgrade=1");
		// The person chose another site on the app's sign-in screen: that site signs them in.
		const page = globalThis as { window?: unknown };
		const before = page.window;
		page.window = { actionEditorDesktop: { site: { current: "https://video.example.com", default: ACTION_EDITOR_SITE } } };
		try {
			assert.equal(new URL(guestSignInHref()).origin, "https://video.example.com");
		} finally {
			if (before === undefined) delete page.window;
			else page.window = before;
		}
	});
	withEnv({ PUBLIC_DESKTOP: undefined }, () => {
		assert.equal(guestSignInHref({ localProjectId: "local_abc" }).startsWith("/login?"), true);
	});
});

test("the bundled copy answers only its own address", () => {
	const port = DESKTOP_DEFAULT_PORT;
	assert.equal(desktopRequestVerdict({ host: `127.0.0.1:${port}`, pathname: "/guest" }), "pass");
	assert.equal(desktopRequestVerdict({ host: `localhost:${port}`, pathname: "/guest/local_x" }), "pass");
	// Another site's page whose name was pointed at this computer.
	assert.equal(desktopRequestVerdict({ host: `other-site.test:${port}`, pathname: "/guest" }), "forbidden");
	assert.equal(desktopRequestVerdict({ host: "127.0.0.1:3000", pathname: "/guest" }), "forbidden");
	assert.equal(desktopRequestVerdict({ host: "127.0.0.1", pathname: "/guest" }), "forbidden");
	assert.equal(desktopRequestVerdict({ host: null, pathname: "/guest" }), "forbidden");
	assert.equal(desktopRequestVerdict({ host: "127.0.0.1:5000", pathname: "/guest", port: "5000" }), "pass");
});

test("the bundled copy serves no API and has one page", () => {
	const host = `127.0.0.1:${DESKTOP_DEFAULT_PORT}`;
	assert.equal(desktopRequestVerdict({ host, pathname: "/api/mcp" }), "not-found");
	assert.equal(desktopRequestVerdict({ host, pathname: "/api" }), "not-found");
	assert.equal(desktopRequestVerdict({ host, pathname: "/apiary" }), "pass");
	assert.equal(desktopRequestVerdict({ host, pathname: "/" }), "guest");
	// A wrong host is refused before anything else is looked at.
	assert.equal(desktopRequestVerdict({ host: "other-site.test", pathname: "/api/mcp" }), "forbidden");
});
