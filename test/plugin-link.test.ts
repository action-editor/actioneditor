/**
 * Install from a link and the site plugin directory: the link format, which links the
 * app believes, what a directory may hand the app, the registry's memory of
 * where a plugin came from, and the prompt's words about it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	directorySiteOf,
	isActionEditorSite,
	parsePluginLink,
	pluginInstallLink,
	pluginLinksFromArgv,
} from "../lib/desktop/plugin-link";
import { pluginFilesFromArgv } from "../lib/desktop/plugin-open";
import { pluginPromptText } from "../lib/desktop/plugin-prompt";
import { installRow, parseRegistry, serializeRegistry } from "../lib/desktop/plugin-registry";
import { buildPluginDirectory, parsePluginDirectory, pluginDownloadPath } from "../lib/site/plugin-directory";
import { buildSiteManifest } from "../lib/site/manifest";
import { SITE_SETTING_DEFAULTS } from "../lib/site/settings";

const HASH = "a".repeat(64);
const SITE = "https://editor.example";
const DOWNLOAD = `${SITE}/api/site/plugins/com.example.hello/download?version=1.0.0`;

test("a link round-trips, and a directory download keeps its site", () => {
	const link = pluginInstallLink({ url: DOWNLOAD, sha256: HASH, site: SITE });
	assert.ok(link.startsWith("actioneditor://plugin/install?"));
	assert.deepEqual(parsePluginLink(link), { url: DOWNLOAD, sha256: HASH, site: SITE });
	assert.deepEqual(parsePluginLink(pluginInstallLink({ url: "https://files.example/x.aeplugin" })), { url: "https://files.example/x.aeplugin", sha256: null, site: null });
});

test("the site is believed only for that site's own directory download", () => {
	assert.equal(directorySiteOf(DOWNLOAD), SITE);
	assert.equal(directorySiteOf("https://files.example/x.aeplugin"), null);
	// A link naming a site its address is not on counts as from no directory.
	assert.equal(parsePluginLink(pluginInstallLink({ url: "https://files.example/x.aeplugin", site: SITE }))?.site, null);
	assert.equal(parsePluginLink(pluginInstallLink({ url: DOWNLOAD, site: "https://other.example" }))?.site, null);
});

test("broken links are refused whole", () => {
	for (const bad of [
		"actioneditor://plugin/install",
		"actioneditor://plugin/install?url=http://files.example/x.aeplugin",
		"actioneditor://plugin/install?url=https://user:pw@files.example/x.aeplugin",
		"actioneditor://plugin/install?url=file:///etc/passwd",
		`actioneditor://plugin/install?url=${encodeURIComponent(DOWNLOAD)}&sha256=nothex`,
		`actioneditor://plugin/install?url=${encodeURIComponent(DOWNLOAD)}&site=ftp://x`,
		`actioneditor://other/install?url=${encodeURIComponent(DOWNLOAD)}`,
		`actioneditor://plugin/remove?url=${encodeURIComponent(DOWNLOAD)}`,
		`https://plugin/install?url=${encodeURIComponent(DOWNLOAD)}`,
		`actioneditor://plugin/install?url=${"x".repeat(5000)}`,
	]) {
		assert.equal(parsePluginLink(bad), null, bad);
	}
	assert.equal(parsePluginLink(pluginInstallLink({ url: DOWNLOAD, sha256: HASH.toUpperCase() }))?.sha256, HASH, "a hash in capitals is the same hash");
});

test("links and files are told apart among a start's arguments", () => {
	const link = pluginInstallLink({ url: DOWNLOAD, sha256: HASH, site: SITE });
	const argv = ["--inspect=9229", link, "/Users/me/hello.aeplugin", link];
	assert.deepEqual(pluginLinksFromArgv(argv), [link]);
	assert.deepEqual(pluginFilesFromArgv(argv, "/"), ["/Users/me/hello.aeplugin"]);
});

test("only actioneditor.com is Action Editor's own site", () => {
	assert.ok(isActionEditorSite("https://www.actioneditor.com"));
	assert.ok(isActionEditorSite("https://actioneditor.com"));
	assert.ok(!isActionEditorSite("https://actioneditor.com.evil.example"));
	assert.ok(!isActionEditorSite("http://www.actioneditor.com"));
	assert.ok(!isActionEditorSite(null));
});

const row = (over: Record<string, unknown> = {}) => ({
	id: "com.example.hello",
	name: "Hello",
	author: "Example",
	description: null,
	status: "listed",
	version: "1.0.0",
	api_version: 1,
	sha256: HASH,
	size_bytes: 2048,
	permissions: ["project.read", "network:api.example.com"],
	...over,
});

test("a site's directory lists approved, listed plugins with a link to install each", () => {
	const dir = buildPluginDirectory({ name: "Example", origin: SITE }, [row(), row({ id: "com.example.off", status: "blocked" }), row({ id: "com.example.bad", sha256: "nope" })]);
	assert.equal(dir.plugins.length, 1);
	const [entry] = dir.plugins;
	assert.equal(entry.download, `${SITE}${pluginDownloadPath("com.example.hello", "1.0.0")}`);
	assert.deepEqual(parsePluginLink(entry.installLink), { url: entry.download, sha256: HASH, site: SITE });
	assert.deepEqual(entry.permissions, ["project.read", "network:api.example.com"]);
});

test("the app keeps only a directory's own files, whatever the directory says", () => {
	const good = buildPluginDirectory({ name: "Example", origin: SITE }, [row()]);
	const tampered = { ...good, plugins: [...good.plugins, { ...good.plugins[0], id: "com.example.evil", download: "https://evil.example/x.aeplugin" }] };
	const parsed = parsePluginDirectory(JSON.stringify(tampered), SITE);
	assert.ok(parsed.ok);
	assert.deepEqual(
		parsed.ok && parsed.directory.plugins.map((p) => p.id),
		["com.example.hello"],
	);
	assert.equal(parsePluginDirectory("not json", SITE).ok, false);
	assert.equal(parsePluginDirectory(JSON.stringify({ directoryVersion: 99, plugins: [] }), SITE).ok, false);
});

test("the site manifest names its plugin directory", () => {
	const m = buildSiteManifest({ origin: SITE, env: {}, settings: SITE_SETTING_DEFAULTS, payments: [] });
	assert.deepEqual(m.plugins, {
		directory: `${SITE}/api/site/plugins`,
		page: `${SITE}/plugins`,
		blocklist: `${SITE}/api/site/plugins/blocklist`,
		submit: null,
		submissions: "off",
		allow: "directory+actioneditor",
		inBrowser: false,
		browserWebRtc: "allow",
		renderAnywhere: false,
		cloudRender: { on: false, plugins: [] },
		accountConfirm: "spend-post",
		desktopMinVersion: "0.1.0",
	});
	const open = buildSiteManifest({ origin: SITE, env: {}, settings: { ...SITE_SETTING_DEFAULTS, pluginSubmissions: "members", pluginAllow: "any" }, payments: [] });
	assert.equal(open.plugins.submit, `${SITE}/plugins/submit`);
	assert.equal(open.plugins.allow, "any");
});

test("the app's list remembers where a downloaded plugin came from, and drops a bad record of it", () => {
	const change = installRow([], {
		manifest: { id: "com.example.hello", version: "1.0.0", permissions: [] },
		source: "package",
		dir: "/data/plugins/com.example.hello/1.0.0",
		hash: HASH,
		now: "2026-12-07T00:00:00Z",
		origin: { url: DOWNLOAD, site: SITE, sha256: HASH },
	});
	assert.ok(change.ok);
	const back = parseRegistry(serializeRegistry(change.ok ? change.rows : []));
	assert.deepEqual(back[0].origin, { url: DOWNLOAD, site: SITE, sha256: HASH });
	const text = serializeRegistry(change.ok ? change.rows : []).replace(DOWNLOAD, "http://plain.example/x");
	assert.equal(parseRegistry(text)[0].origin, undefined, "an origin that is not https is dropped, the row kept");
	const picked = installRow([], { manifest: { id: "com.example.p", version: "1.0.0", permissions: [] }, source: "package", dir: "/d", hash: HASH, now: "" });
	assert.equal(picked.ok && picked.row.origin, undefined, "a picked file has no origin");
});

test("the prompt says where a downloaded plugin came from and who reviewed it", () => {
	const base = { name: "Hello", author: "Example", version: "1.0.0", folder: false, filesChanged: false, asks: [] };
	const ours = pluginPromptText("en", { ...base, origin: { url: DOWNLOAD, site: "https://www.actioneditor.com", actionEditor: true } }).detail;
	assert.match(ours, /Downloaded from https:\/\/editor\.example/);
	assert.match(ours, /Action Editor reviewed it/);
	const theirs = pluginPromptText("en", { ...base, origin: { url: DOWNLOAD, site: SITE, actionEditor: false } }).detail;
	assert.match(theirs, /editor\.example approved it\. Action Editor has not reviewed it\./);
	const plain = pluginPromptText("en", { ...base, origin: { url: "https://files.example/x.aeplugin", site: null, actionEditor: false } }).detail;
	assert.match(plain, /no one has reviewed it/);
	const picked = pluginPromptText("en", base).detail;
	assert.doesNotMatch(picked, /Downloaded from|reviewed/, "a picked file keeps today's words");
	const fr = pluginPromptText("fr", { ...base, origin: { url: DOWNLOAD, site: SITE, actionEditor: false } }).detail;
	assert.match(fr, /Action Editor ne l’a pas vérifié/);
});

test("the app reads the directory again to install, and the page never names an address", () => {
	const main = readFileSync(new URL("../desktop/src/plugins.ts", import.meta.url), "utf8");
	assert.match(main, /async function installFromDirectory\(id: string\)[\s\S]*?await readDirectory\(\)/);
	assert.match(main, /"desktop:plugins-install-from-directory", \(event, id: unknown\)/);
	assert.match(main, /link\.sha256 && link\.sha256 !== sha256/, "a hash that does not match installs nothing");
});
