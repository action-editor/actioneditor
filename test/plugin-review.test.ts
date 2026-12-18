/**
 * A site's plugin submissions and review: who may send, what the reviewer is shown
 * against the last approved version, the site's own block list, and how the
 * app holds a plugin against its site's list.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	isPluginBlockSentence,
	parsePluginBlocklist,
	parseSiteBlocklists,
	pluginBlockFor,
	pluginSiteBlockSentence,
	pluginSiteBlocklistUrl,
	serializeSiteBlocklists,
} from "../lib/desktop/plugin-blocklist";
import { PLUGIN_STATUS_TEXT } from "../lib/desktop/plugin-status-text";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { siteBlocklist, submissionRefusal, versionDiff } from "../lib/site/plugin-review";

const SITE = "https://editor.example";

test("who may send a plugin", () => {
	const nobody = { userId: null, owner: false };
	const member = { userId: "u1", owner: false };
	const owner = { userId: "o1", owner: true };
	assert.equal(submissionRefusal("off", nobody), "closed");
	assert.equal(submissionRefusal("off", member), "closed");
	assert.equal(submissionRefusal("off", owner), null, "the owner always may");
	assert.equal(submissionRefusal("members", nobody), "signIn");
	assert.equal(submissionRefusal("members", member), null);
	assert.equal(submissionRefusal("anyone", nobody), null);
});

test("the settings take only the known choices, and default to closed and directory+actioneditor", () => {
	assert.equal(SITE_SETTING_DEFAULTS.pluginSubmissions, "off");
	assert.equal(SITE_SETTING_DEFAULTS.pluginAllow, "directory+actioneditor");
	assert.equal(parseSiteSetting("pluginSubmissions", "members"), "members");
	assert.equal(parseSiteSetting("pluginSubmissions", "everyone"), undefined);
	assert.equal(parseSiteSetting("pluginAllow", "any"), "any");
	assert.equal(parseSiteSetting("pluginAllow", "all"), undefined);
});

test("the reviewer sees what changed since the last approved version", () => {
	const before = { permissions: ["project.read"], files: [{ path: "plugin.json", size: 300 }, { path: "index.html", size: 900 }, { path: "old.js", size: 10 }] };
	const after = { permissions: ["project.read", "network:api.example.com"], files: [{ path: "plugin.json", size: 320 }, { path: "index.html", size: 900 }, { path: "new.js", size: 50 }] };
	assert.deepEqual(versionDiff(before, after), {
		permissionsAdded: ["network:api.example.com"],
		permissionsRemoved: [],
		filesAdded: ["new.js"],
		filesRemoved: ["old.js"],
		filesResized: ["plugin.json"],
		first: false,
	});
	const first = versionDiff(null, after);
	assert.ok(first.first);
	assert.deepEqual(first.permissionsAdded, after.permissions);
	assert.deepEqual(versionDiff(before, { permissions: "junk", files: null }).permissionsRemoved, ["project.read"], "a damaged row is read as empty");
});

test("a site's block list names its blocked plugins only, in the app's own format", () => {
	const list = siteBlocklist([
		{ id: "com.example.bad", status: "blocked", status_reason: "Sends files away.", updated_at: "2026-12-07T10:00:00Z" },
		{ id: "com.example.good", status: "listed", status_reason: null, updated_at: "2026-12-07T11:00:00Z" },
	]);
	assert.deepEqual(list.blocked, [{ id: "com.example.bad", reason: "Sends files away." }]);
	assert.equal(list.updated, "2026-12-07T10:00:00Z");
	assert.ok(parsePluginBlocklist(JSON.stringify(list)).ok, "the app reads it like ours");
});

test("a site's list reaches only plugins from that site; ours reaches everything", () => {
	const ours = { version: 1 as const, updated: "", blocked: [{ id: "com.example.ours", reason: "" }] };
	const theirs = { version: 1 as const, updated: "", blocked: [{ id: "com.example.theirs", reason: "No." }] };
	const sites = new Map([[SITE, theirs]]);
	assert.equal(pluginBlockFor(ours, sites, { id: "com.example.ours", site: SITE })?.site, null);
	assert.equal(pluginBlockFor(ours, sites, { id: "com.example.ours", site: null })?.site, null);
	assert.equal(pluginBlockFor(ours, sites, { id: "com.example.theirs", site: SITE })?.site, SITE);
	assert.equal(pluginBlockFor(ours, sites, { id: "com.example.theirs", site: null }), null, "a picked file is not held to a site's list");
	assert.equal(pluginBlockFor(ours, sites, { id: "com.example.theirs", site: "https://other.example" }), null);
});

test("the sites' lists are kept and read back, and only https sites count", () => {
	const lists = new Map([[SITE, { version: 1 as const, updated: "x", blocked: [{ id: "com.example.theirs", reason: "" }] }]]);
	const back = parseSiteBlocklists(serializeSiteBlocklists(lists));
	assert.deepEqual([...back.keys()], [SITE]);
	assert.equal(parseSiteBlocklists("not json").size, 0);
	assert.equal(parseSiteBlocklists(JSON.stringify({ "http://plain.example": lists.get(SITE) })).size, 0);
	assert.equal(pluginSiteBlocklistUrl(SITE), `${SITE}/api/site/plugins/blocklist`);
	assert.equal(pluginSiteBlocklistUrl("http://editor.example"), null);
	assert.equal(pluginSiteBlocklistUrl("https://editor.example/path"), null);
});

test("a site's block sentence is recognised, so lifting the block clears it", () => {
	const sentence = pluginSiteBlockSentence({ id: "x", reason: "No." }, "editor.example");
	assert.equal(sentence, "editor.example has blocked this plugin. No.");
	assert.ok(isPluginBlockSentence(sentence));
	assert.ok(isPluginBlockSentence("Action Editor has blocked this plugin."));
	assert.ok(!isPluginBlockSentence("The plugin's files changed."));
	assert.match(PLUGIN_STATUS_TEXT.blockedBySiteRefused, /\{site\}/);
});

test("the owner's submissions are approved at once; others wait, and nobody takes another's id", () => {
	const server = readFileSync(new URL("../lib/site/plugin-review-server.ts", import.meta.url), "utf8");
	assert.match(server, /const review = who\.owner \? "approved" : "submitted"/);
	assert.match(server, /!who\.owner && earlier\.length && !earlier\.some\(\(v\) => v\.submitted_by && v\.submitted_by === who\.userId\)/);
	assert.match(server, /inspectPluginPackage\(bytes, ON_WORKERS \? \{ limits: \{ maxUnpackedBytes: WORKERS_MAX_UNPACKED_BYTES \} \} : \{\}\)/, "the server checks the file as the app does, with a lower unpacked limit on Workers");
	const desktop = readFileSync(new URL("../desktop/src/plugins.ts", import.meta.url), "utf8");
	assert.match(desktop, /site: row\.origin\?\.site \?\? null/, "the app holds each row to its own site's list");
});

test("a site's plugin policy: developer folders always run, the rest by where they came from", async () => {
	const { pluginAllowedOn, pluginAllowFromManifest, isPluginNotAllowedSentence, pluginNotAllowedSentence, PLUGIN_ALLOW_UNKNOWN } = await import("../lib/desktop/plugin-allow");
	const ours = "https://www.actioneditor.com";
	const picked = { source: "package" as const, site: null };
	const fromUs = { source: "package" as const, site: "https://actioneditor.com" };
	const fromThem = { source: "package" as const, site: SITE };
	const folder = { source: "folder" as const };
	const server = { source: "tool-server" as const };
	for (const policy of ["directory", "directory+actioneditor", "any"] as const) assert.ok(pluginAllowedOn(policy, SITE, folder), `${policy}: a developer folder runs`);
	assert.ok(pluginAllowedOn("directory", SITE, fromThem));
	assert.ok(!pluginAllowedOn("directory", SITE, fromUs));
	assert.ok(!pluginAllowedOn("directory", SITE, picked));
	assert.ok(pluginAllowedOn("directory+actioneditor", SITE, fromUs));
	assert.ok(!pluginAllowedOn("directory+actioneditor", SITE, picked));
	assert.ok(!pluginAllowedOn("directory+actioneditor", SITE, server));
	assert.ok(pluginAllowedOn("any", SITE, picked) && pluginAllowedOn("any", SITE, server));
	assert.ok(pluginAllowedOn("directory", ours, fromUs), "www and the bare name are one site");
	assert.equal(PLUGIN_ALLOW_UNKNOWN, "any", "before a site has said anything, nothing changes");
	assert.equal(pluginAllowFromManifest(JSON.stringify({ plugins: { allow: "directory" } })), "directory");
	assert.equal(pluginAllowFromManifest(JSON.stringify({ plugins: { allow: "all" } })), null);
	assert.equal(pluginAllowFromManifest("<html>"), null);
	assert.ok(isPluginNotAllowedSentence(pluginNotAllowedSentence("editor.example")));
	assert.ok(!isPluginNotAllowedSentence("editor.example has blocked this plugin."));
	const desktop = readFileSync(new URL("../desktop/src/plugins.ts", import.meta.url), "utf8");
	assert.match(desktop, /pluginAllowedOn\(workPolicy, liveOrigin\(\), \{ source: row\.source, site: row\.origin\?\.site \?\? null \}\)/);
	assert.match(PLUGIN_STATUS_TEXT.notAllowedRefused, /\{site\}/);
});

test("plugins in a site's web editor: off by default, named in the manifest, and a local server may try them", async () => {
	const { devSiteSettingsOverride } = await import("../lib/site/settings");
	assert.equal(SITE_SETTING_DEFAULTS.pluginsInBrowser, false);
	assert.equal(parseSiteSetting("pluginsInBrowser", true), true);
	assert.equal(parseSiteSetting("pluginsInBrowser", "yes"), undefined);
	const base = { ...SITE_SETTING_DEFAULTS, listedSites: [] };
	const on = devSiteSettingsOverride(base, { AE_DEV_SITE_SETTINGS: JSON.stringify({ pluginsInBrowser: true, pluginAllow: "directory", nonsense: 1, signups: "maybe" }) });
	assert.equal(on.pluginsInBrowser, true);
	assert.equal(on.pluginAllow, "directory");
	assert.equal(on.signups, base.signups, "a wrong value is left out");
	assert.equal(devSiteSettingsOverride(base, { AE_DEV_SITE_SETTINGS: JSON.stringify({ pluginsInBrowser: true }), NODE_ENV: "production" }).pluginsInBrowser, false, "never in production");
	assert.equal(SITE_SETTING_DEFAULTS.pluginBrowserWebRtc, "allow");
	assert.equal(parseSiteSetting("pluginBrowserWebRtc", "remove"), "remove");
	assert.equal(parseSiteSetting("pluginBrowserWebRtc", "block"), undefined);
	const { pluginWebRtcRemovedInManifest } = await import("../lib/desktop/plugin-allow");
	assert.equal(pluginWebRtcRemovedInManifest(JSON.stringify({ plugins: { browserWebRtc: "remove" } })), true);
	assert.equal(pluginWebRtcRemovedInManifest(JSON.stringify({ plugins: {} })), null);
	const { withFramePolicy } = await import("../lib/desktop/browser-plugins");
	assert.doesNotMatch(withFramePolicy("<p>x</p>"), /RTCPeerConnection/, "left in unless the owner chose otherwise");
	const stripped = withFramePolicy("<script>go()</script>", true);
	assert.ok(stripped.indexOf("RTCPeerConnection") < stripped.indexOf("go()"), "taken out before the plugin's own code runs");
	const page = withFramePolicy("<!DOCTYPE html><script>fetch('https://x')</script><html><head></head><body></body></html>");
	assert.ok(page.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy"`), "the rule comes before anything the plugin wrote");
	assert.match(page, /connect-src 'none'/);
	assert.match(page, /webrtc 'block'/);
	const broker = readFileSync(new URL("../packages/actioneditor-editor/services/plugins/broker.ts", import.meta.url), "utf8");
	assert.match(broker, /const held = browserPluginsOnSite\(\);[\s\S]*?if \(!held\) el\.setAttribute\("sandbox", "allow-scripts"\);/, "a holder has no sandbox of its own");
	assert.match(broker, /if \(held\) mountHeld\(/, "a site's page holds each plugin frame");
	assert.match(broker, /inner\.setAttribute\("sandbox", "allow-scripts"\)/, "the plugin's own frame keeps its sandbox");
	const { PLUGIN_HOLDER_POLICY } = await import("../lib/desktop/browser-plugins");
	assert.match(PLUGIN_HOLDER_POLICY, /^default-src 'none';[\s\S]*connect-src 'none'[\s\S]*; frame-src blob:$/, "the holder keeps the plugin page's own rules, and its frame shows blob: pages only");
	assert.match(broker, /content="\$\{PLUGIN_HOLDER_POLICY\}"/);
	assert.match(broker, /if\(e\.source!==parent\|\|/, "the relay takes the line only from the editor page");
});

test("in a browser, the Plugins tab says what the site leaves a plugin able to reach", () => {
	const host = readFileSync(new URL("../lib/desktop/browser-plugins.ts", import.meta.url), "utf8");
	assert.match(host, /browserNetwork: removeWebRtc \? "webrtc-removed" : "webrtc-open"/);
	const panel = readFileSync(new URL("../packages/actioneditor-editor/editor/settings/PluginsPanel.tsx", import.meta.url), "utf8");
	assert.match(panel, /plugin\.browserNetwork === "webrtc-open"\s*\?\s*t\("hostsNoneBrowserOpen"\)/);
	for (const locale of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const text = JSON.parse(readFileSync(new URL(`../lib/i18n/messages/${locale}/plugins.json`, import.meta.url), "utf8")) as Record<string, unknown>;
		assert.ok(typeof text.hostsNoneBrowserOpen === "string" && /WebRTC/.test(text.hostsNoneBrowserOpen as string), locale);
		assert.ok(typeof text.hostsNoneBrowserRemoved === "string" && /WebRTC/.test(text.hostsNoneBrowserRemoved as string), locale);
	}
});
