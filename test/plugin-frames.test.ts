/**
 * Where a desktop plugin's files are served from, which frame is whose, and
 * what a plugin's frame may ask for (lib/desktop/plugin-frames.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	endProcessVerdict,
	isOnOrigin,
	isPluginFrameBirth,
	PLUGIN_CSP,
	PluginFrameBook,
	parseByteRange,
	parsePluginUrl,
	pluginBaseUrl,
	pluginContentType,
	pluginNavigationVerdict,
	pluginRequestVerdict,
	pluginResponseHeaders,
	pluginSdkUrl,
	resolvePluginRequest,
	urlForLog,
} from "../lib/desktop/plugin-frames";

const ID = "com.example.hello";
const OTHER = "com.example.other";
const TOKEN = "0123456789abcdef0123456789abcdef";
const OLD_TOKEN = "ffffffffffffffffffffffffffffffff";
const BASE = pluginBaseUrl(ID, TOKEN);
const EXTENSIONS = ["html", "js", "css", "png", "json", "wasm"];
const LOCAL = "http://127.0.0.1:47615";

test("a plugin's base address is its id, then its token", () => {
	assert.equal(BASE, `ae-plugin://${ID}/${TOKEN}/`);
	assert.equal(pluginSdkUrl(ID), `ae-plugin://${ID}/sdk/v1.js`);
});

test("parsePluginUrl reads a file, the base and the SDK", () => {
	assert.deepEqual(parsePluginUrl(`${BASE}index.html`), { id: ID, kind: "file", token: TOKEN, path: "index.html" });
	assert.deepEqual(parsePluginUrl(`${BASE}js/app.js?v=2#top`), { id: ID, kind: "file", token: TOKEN, path: "js/app.js" });
	assert.deepEqual(parsePluginUrl(BASE), { id: ID, kind: "file", token: TOKEN, path: "" });
	assert.deepEqual(parsePluginUrl(pluginSdkUrl(ID)), { id: ID, kind: "sdk" });
});

test("parsePluginUrl refuses what is not a plain file of a plugin", () => {
	for (const url of [
		"",
		"https://example.com/x",
		`ae-plugin://${ID}`,
		`ae-plugin://${ID}/`,
		`ae-plugin://${ID}/index.html`,
		`ae-plugin://${ID}/short/index.html`,
		`ae-plugin://${ID}/${TOKEN.toUpperCase()}/index.html`,
		`ae-plugin://localhost/${TOKEN}/index.html`,
		`ae-plugin://${ID}:80/${TOKEN}/index.html`,
		`ae-plugin://user@${ID}/${TOKEN}/index.html`,
		`ae-plugin://COM.Example.hello/${TOKEN}/index.html`,
		`${BASE}../other/index.html`,
		`${BASE}a/../../b.js`,
		`${BASE}%2e%2e/secret.js`,
		`${BASE}a%2fb.js`,
		`${BASE}a\\b.js`,
		`${BASE}.hidden.js`,
		`${BASE}a//b.js`,
		`${BASE}dir/`,
		`ae-plugin://${ID}/sdk/v2.js`,
		`ae-plugin://${ID}/sdk/v1.js/x`,
		`${BASE}${"a/".repeat(2000)}x.js`,
	]) {
		assert.equal(parsePluginUrl(url), null, url);
	}
});

const serving = (id: string) => (id === ID ? { token: TOKEN, main: "index.html" } : null);
const ask = (url: string, method = "GET") => resolvePluginRequest({ url, method, serving, extensions: EXTENSIONS });

test("resolvePluginRequest serves a switched-on plugin's own files", () => {
	assert.deepEqual(ask(`${BASE}index.html`), { kind: "file", id: ID, path: "index.html", extension: "html" });
	assert.deepEqual(ask(`${BASE}img/Logo.PNG`, "head"), { kind: "file", id: ID, path: "img/Logo.PNG", extension: "png" });
	// The base itself is the manifest's main page.
	assert.deepEqual(ask(BASE), { kind: "file", id: ID, path: "index.html", extension: "html" });
	assert.deepEqual(ask(pluginSdkUrl(ID)), { kind: "sdk", id: ID });
});

test("resolvePluginRequest refuses everything else", () => {
	// A plugin that is off or not installed, its SDK address included.
	assert.deepEqual(ask(`ae-plugin://${OTHER}/${TOKEN}/index.html`), { kind: "refuse", status: 404 });
	assert.deepEqual(ask(pluginSdkUrl(OTHER)), { kind: "refuse", status: 404 });
	// A token from before a reload, or from another launch.
	assert.deepEqual(ask(`ae-plugin://${ID}/${OLD_TOKEN}/index.html`), { kind: "refuse", status: 404 });
	// A file type a plugin may not hold.
	assert.deepEqual(ask(`${BASE}run.exe`), { kind: "refuse", status: 404 });
	assert.deepEqual(ask(`${BASE}noextension`), { kind: "refuse", status: 404 });
	// Not an address of the scheme at all.
	assert.deepEqual(ask(`${BASE}../x.js`), { kind: "refuse", status: 400 });
	for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) assert.deepEqual(ask(`${BASE}index.html`, method), { kind: "refuse", status: 405 });
	// A plugin with no page has nothing at its base.
	const noPage = resolvePluginRequest({ url: BASE, method: "GET", serving: () => ({ token: TOKEN, main: "" }), extensions: EXTENSIONS });
	assert.deepEqual(noPage, { kind: "refuse", status: 404 });
});

test("every answer carries the policy and the one allow header a frame with no origin needs", () => {
	const headers = pluginResponseHeaders(pluginContentType("js"));
	assert.equal(headers["content-security-policy"], PLUGIN_CSP);
	assert.equal(headers["access-control-allow-origin"], "null");
	assert.equal(headers["x-content-type-options"], "nosniff");
	assert.equal(headers["cache-control"], "no-store");
	assert.match(headers["content-type"], /^text\/javascript/);
	assert.equal(pluginResponseHeaders()["content-type"], undefined);
	assert.equal(pluginContentType("nope"), "application/octet-stream");
});

test("the policy names the plugin's own address and no network", () => {
	for (const part of ["sandbox allow-scripts", "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "connect-src 'self'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'"]) {
		assert.ok(PLUGIN_CSP.includes(part), part);
	}
	// No host, no wildcard, and no inline or eval'd script.
	assert.ok(!/https?:|\*/.test(PLUGIN_CSP));
	assert.ok(!/script-src[^;]*('unsafe-inline'|'unsafe-eval')/.test(PLUGIN_CSP));
});

test("parseByteRange", () => {
	assert.equal(parseByteRange(null, 100), "whole");
	assert.equal(parseByteRange("bytes=-", 100), "whole");
	assert.equal(parseByteRange("items=0-1", 100), "whole");
	assert.deepEqual(parseByteRange("bytes=0-9", 100), { start: 0, end: 9 });
	assert.deepEqual(parseByteRange("bytes=90-", 100), { start: 90, end: 99 });
	assert.deepEqual(parseByteRange("bytes=90-500", 100), { start: 90, end: 99 });
	assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
	assert.equal(parseByteRange("bytes=100-", 100), "unsatisfiable");
	assert.equal(parseByteRange("bytes=9-3", 100), "unsatisfiable");
});

test("the frame book: a frame keeps its first owner, and frames inside it are the same plugin's", () => {
	const book = new PluginFrameBook();
	assert.equal(book.ownerOf([7, 1]), null);
	book.note(7, ID);
	book.note(7, OTHER);
	book.note(Number.NaN, OTHER);
	assert.equal(book.size, 1);
	assert.equal(book.ownerOf([7, 1]), ID);
	// A frame inside the plugin's frame.
	assert.equal(book.ownerOf([12, 7, 1]), ID);
	// The editor's top frame and its other frames.
	assert.equal(book.ownerOf([1]), null);
	assert.equal(book.ownerOf([8, 1]), null);
	assert.equal(book.ownerOf([]), null);
});

test("a plugin frame is born only from the bundled editor's top frame", () => {
	const birth = (over: Partial<Parameters<typeof isPluginFrameBirth>[0]>) =>
		isPluginFrameBirth({ resourceType: "subFrame", parentIsTop: true, topUrl: `${LOCAL}/guest`, bundledOrigin: LOCAL, ...over });
	assert.equal(birth({}), true);
	assert.equal(birth({ topUrl: "https://www.actioneditor.com/app" }), false);
	assert.equal(birth({ topUrl: "http://127.0.0.1:47615.evil.example/guest" }), false);
	assert.equal(birth({ topUrl: "http://127.0.0.1:47616/guest" }), false);
	assert.equal(birth({ topUrl: "" }), false);
	// A frame inside a frame, and anything that is not a frame's document.
	assert.equal(birth({ parentIsTop: false }), false);
	assert.equal(birth({ resourceType: "script" }), false);
	assert.equal(birth({ resourceType: "mainFrame" }), false);
	assert.equal(isOnOrigin(`${LOCAL}/x?y`, LOCAL), true);
	assert.equal(isOnOrigin(null, LOCAL), false);
	assert.equal(isOnOrigin("not a url", LOCAL), false);
});

test("the request lock: a plugin frame gets its own files and nothing else", () => {
	const from = (url: string, resourceType = "script") => pluginRequestVerdict({ url, resourceType, owner: ID, ownerBase: BASE }).action;
	assert.equal(from(`${BASE}main.js`), "allow");
	assert.equal(from(`${BASE}index.html`, "subFrame"), "allow");
	assert.equal(from(pluginSdkUrl(ID)), "allow");
	assert.equal(from("blob:null/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "image"), "allow");
	assert.equal(from("data:image/png;base64,AAAA", "image"), "allow");
	for (const [url, type] of [
		["https://evil.example/?x=1", "image"],
		["http://127.0.0.1:47615/guest", "xhr"],
		["http://127.0.0.1:51234/library/media/p/m?key=k", "media"],
		["ws://127.0.0.1:47631/", "webSocket"],
		[`ae-plugin://${OTHER}/${TOKEN}/main.js`, "script"],
		[pluginSdkUrl(OTHER), "script"],
		[`ae-plugin://${ID}/${OLD_TOKEN}/main.js`, "script"],
		// Never as a document: that is a way to leave.
		["data:text/html,<script>1</script>", "subFrame"],
		["blob:null/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "subFrame"],
		[pluginSdkUrl(ID), "subFrame"],
		["https://evil.example/", "subFrame"],
		["about:blank", "subFrame"],
		["file:///etc/passwd", "xhr"],
	] as const) {
		assert.equal(from(url, type), "cancel", `${type} ${url}`);
	}
	// A plugin that was switched off while its frame was open: nothing at all.
	assert.equal(pluginRequestVerdict({ url: `${BASE}main.js`, resourceType: "script", owner: ID, ownerBase: null }).action, "cancel");
});

test("the request lock: a plugin's address is answered to that plugin's frames only", () => {
	const editor = (url: string, resourceType: string) => pluginRequestVerdict({ url, resourceType, owner: null, ownerBase: null }).action;
	// The editor page reading a plugin's file, an image tag, the live site trying a frame that was not let through as a birth.
	assert.equal(editor(`${BASE}main.js`, "xhr"), "cancel");
	assert.equal(editor(`${BASE}icon.png`, "image"), "cancel");
	assert.equal(editor(`${BASE}index.html`, "mainFrame"), "cancel");
	assert.equal(editor(`AE-PLUGIN://${ID}/${TOKEN}/index.html`, "subFrame"), "cancel");
	// Everything else the editor asks for is the app's other rules' business.
	assert.equal(editor("https://www.actioneditor.com/app", "mainFrame"), "pass");
	assert.equal(editor("http://127.0.0.1:47615/guest", "mainFrame"), "pass");
	assert.equal(editor("blob:http://127.0.0.1:47615/x", "image"), "pass");
});

test("the navigation lock", () => {
	const nav = (url: string, over: Partial<Parameters<typeof pluginNavigationVerdict>[0]> = {}) =>
		pluginNavigationVerdict({ url, frameOwner: ID, frameOwnerBase: BASE, initiatorOwner: ID, ...over }).cancel;
	assert.equal(nav(`${BASE}page2.html`), false);
	for (const url of [
		"https://evil.example/?stolen=1",
		"blob:null/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
		"data:text/html,x",
		"about:blank",
		"http://127.0.0.1:47615/guest",
		`ae-plugin://${OTHER}/${TOKEN}/index.html`,
		`ae-plugin://${ID}/${OLD_TOKEN}/index.html`,
		"javascript:alert(1)",
	]) {
		assert.equal(nav(url), true, url);
	}
	// The editor moving a plugin's frame somewhere else is refused as well: a plugin frame stays a plugin frame.
	assert.equal(nav("https://www.actioneditor.com/", { initiatorOwner: null }), true);
	// A plugin frame may not move a frame that is not its own, the top one included.
	assert.equal(nav("https://evil.example/", { frameOwner: null, frameOwnerBase: null }), true);
	assert.equal(nav(`${BASE}index.html`, { frameOwner: null, frameOwnerBase: null }), true);
	// The editor's own navigations, and its making of a plugin frame, are not this lock's business.
	assert.equal(nav("https://www.actioneditor.com/app", { frameOwner: null, frameOwnerBase: null, initiatorOwner: null }), false);
	assert.equal(nav(`${BASE}index.html`, { frameOwner: null, frameOwnerBase: null, initiatorOwner: null }), false);
	// Switched off since: nowhere to go.
	assert.equal(nav(`${BASE}index.html`, { frameOwnerBase: null }), true);
});

test("ending a hung plugin's process: only when nothing else lives in it", () => {
	assert.deepEqual(endProcessVerdict({ owners: [ID], processType: "Tab", isEditorProcess: false }), { end: true, plugins: [ID] });
	assert.deepEqual(endProcessVerdict({ owners: [OTHER, ID, ID], processType: "Tab", isEditorProcess: false }), { end: true, plugins: [ID, OTHER] });
	assert.equal(endProcessVerdict({ owners: [], processType: "Tab", isEditorProcess: false }).end, false);
	// The hung frame was removed already: the process it was last seen in has no frames, and may still be ended.
	assert.deepEqual(endProcessVerdict({ owners: [], processType: "Tab", isEditorProcess: false, lastSeen: ID }), { end: true, plugins: [ID] });
	assert.equal(endProcessVerdict({ owners: [], processType: "Tab", isEditorProcess: true, lastSeen: ID }).end, false);
	assert.equal(endProcessVerdict({ owners: [], processType: null, isEditorProcess: false, lastSeen: ID }).end, false);
	// The number was given to another process since, with a frame of the editor's in it.
	assert.equal(endProcessVerdict({ owners: [null], processType: "Tab", isEditorProcess: false, lastSeen: ID }).end, false);
	assert.equal(endProcessVerdict({ owners: [ID, null], processType: "Tab", isEditorProcess: false }).end, false);
	assert.equal(endProcessVerdict({ owners: [ID], processType: "Tab", isEditorProcess: true }).end, false);
	for (const processType of ["Browser", "GPU", "Utility", null]) {
		assert.equal(endProcessVerdict({ owners: [ID], processType, isEditorProcess: false }).end, false, String(processType));
	}
});

test("urlForLog drops what a log must not hold", () => {
	// The library key, and anything else in a query.
	assert.equal(urlForLog("http://127.0.0.1:51234/library/media/p1/m1?key=SECRETKEY&x=1"), "http://127.0.0.1:51234/library/media/p1/m1?…");
	assert.equal(urlForLog("https://example.com/feed.xml?token=abc#frag"), "https://example.com/feed.xml?…");
	assert.equal(urlForLog("https://example.com/page#access_token=abc"), "https://example.com/page?…");
	assert.equal(urlForLog("https://example.com/plain"), "https://example.com/plain");
	// A plugin's token.
	assert.equal(urlForLog(`${BASE}js/app.js?v=1`), `ae-plugin://${ID}/…/js/app.js?…`);
	assert.equal(urlForLog(BASE), `ae-plugin://${ID}/…/`);
	assert.equal(urlForLog(pluginSdkUrl(ID)), pluginSdkUrl(ID));
	// A name and password, and the contents of a data address.
	assert.equal(urlForLog("https://user:pass@example.com/x"), "https://example.com/x");
	assert.equal(urlForLog("data:text/html;base64,PGgxPnNlY3JldDwvaDE+"), "data:…");
	assert.equal(urlForLog("DATA:text/plain,secret"), "data:…");
	assert.equal(urlForLog("blob:http://127.0.0.1:47615/1b9d6bcd"), "blob:http://127.0.0.1:47615/1b9d6bcd");
	// Length, and what is not an address.
	assert.equal(urlForLog(`https://example.com/${"a".repeat(500)}`, 30), "https://example.com/aaaaaaaaaa…");
	assert.equal(urlForLog(`https://example.com/${"a".repeat(500)}?k=1`, 30), "https://example.com/aaaaaaaaaa…?…");
	assert.equal(urlForLog(""), "(no address)");
	assert.equal(urlForLog(null), "(no address)");
	for (const url of ["http://127.0.0.1:1/a?key=SECRETKEY", `${BASE}x.js`, "https://u:SECRETKEY@h.example/"]) {
		const line = urlForLog(url);
		assert.ok(!line.includes("SECRETKEY") && !line.includes(TOKEN), line);
	}
});
