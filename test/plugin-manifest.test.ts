/**
 * A desktop plugin's plugin.json (lib/desktop/plugin-manifest.ts): what is
 * accepted, every refusal with the sentence a user reads, and which addresses
 * a plugin's permissions cover.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AGENT_BRIDGE_DEFAULT_PORT } from "../lib/agent-bridge/protocol";
import { DESKTOP_DEFAULT_PORT } from "../lib/desktop/proxy-rules";
import {
	comparePluginVersions,
	describePermission,
	hostAllowed,
	isPluginHostName,
	isPluginId,
	isPrivateLanAddress,
	isReservedPluginId,
	isReservedPluginPort,
	isPluginPermission,
	isPluginToolName,
	isPluginVersion,
	isSafePluginPath,
	networkPermissionFor,
	networkTargetOf,
	networkTargetString,
	networkTargetStringOf,
	PLUGIN_API_VERSIONS,
	PLUGIN_FIXED_PERMISSIONS,
	PLUGIN_MANIFEST_MAX_BYTES,
	PLUGIN_RESERVED_ID_PREFIXES,
	PLUGIN_RESERVED_PORTS,
	type PluginManifest,
	type PluginRecord,
	parseNetworkPermission,
	parseNetworkTarget,
	parsePluginManifest,
	parsePluginManifestText,
	permissionsAdded,
	permissionsKept,
	pluginPathExtension,
	pluginToolName,
	secretMaySendTo,
	shortPluginId,
	TOOL_SERVER_ID_PREFIX,
} from "../lib/desktop/plugin-manifest";

/** The example in the plan. */
const webhook = () => ({
	id: "com.example.webhook-export",
	name: "Send to my webhook",
	version: "1.0.0",
	apiVersion: 1,
	author: "Example Co",
	main: "index.html",
	permissions: ["export.receive", "network:hooks.example.com", "secrets"],
	secrets: [{ name: "token", label: "Webhook token", sendTo: ["hooks.example.com"] }],
	contributes: { exportDestinations: [{ id: "webhook", label: "Send to my webhook" }] },
});

const toolServer = () => ({
	id: "com.example.tools",
	name: "Example tools",
	version: "0.1.0",
	apiVersion: 1,
	author: "Example Co",
	permissions: ["network:mcp.example.com"],
	contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp" }] },
});

type Json = Record<string, unknown>;

function accepted(json: unknown): PluginManifest {
	const result = parsePluginManifest(json);
	if (!result.ok) assert.fail(result.error);
	return result.manifest;
}

/** The refusal, which must be one sentence a person can read and must match. */
function refused(json: unknown, pattern: RegExp): string {
	const result = parsePluginManifest(json);
	if (result.ok) assert.fail(`accepted, expected ${pattern}`);
	assert.match(result.error, pattern);
	assert.ok(result.error.length < 300 && !result.error.includes("\n"), result.error);
	assert.match(result.error, /^[A-Z"p].*[.]$/, result.error);
	return result.error;
}

test("the plan's example is accepted, with every optional list filled in", () => {
	assert.deepEqual(PLUGIN_API_VERSIONS, [1]);
	assert.deepEqual(accepted(webhook()), { ...webhook() });
	const least = accepted({ id: "com.example.hello", name: " Hello ", version: "0.0.1", apiVersion: 1, author: "Me", main: "index.html" });
	assert.deepEqual(least, {
		id: "com.example.hello",
		name: "Hello",
		version: "0.0.1",
		apiVersion: 1,
		author: "Me",
		main: "index.html",
		permissions: [],
		secrets: [],
		contributes: {},
	});
	const full = accepted({
		...webhook(),
		description: "Sends each export to a webhook.",
		icon: "img/icon.png",
		main: "app/index.html",
		permissions: [...PLUGIN_FIXED_PERMISSIONS, "network:hooks.example.com", "network:local:8188"],
		secrets: [{ name: "comfyKey", label: "ComfyUI key", sendTo: ["hooks.example.com", "local:8188"] }],
		contributes: {
			exportDestinations: [{ id: "webhook", label: "Send to my webhook" }],
			commands: [{ id: "say-hello", label: "Say hello" }],
			panel: { label: "Webhook" },
		},
	});
	assert.equal(full.icon, "img/icon.png");
	assert.equal(full.contributes.panel?.label, "Webhook");
});

test("not an object, and the fields every plugin must have", () => {
	for (const bad of [null, undefined, "x", 7, [], [webhook()]]) refused(bad, /must be an object/);
	refused({ ...webhook(), name: undefined }, /name must be text/);
	refused({ ...webhook(), name: "   " }, /name is empty/);
	refused({ ...webhook(), name: "x".repeat(81) }, /name is longer than 80/);
	refused({ ...webhook(), author: 7 }, /author must be text/);
	refused({ ...webhook(), description: "x".repeat(501) }, /description is longer than 500/);
});

test("text shown in a prompt stays on its line", () => {
	for (const name of ["Good\nVerified by Action Editor", "tab\there", "nul\u0000", "\u202Egnp.exe", "a\u2028b", "a\u2066b", "a\u200fb", "a\u0085b"]) {
		refused({ ...webhook(), name }, /line break or a hidden character/);
	}
	refused({ ...webhook(), author: "Example\r\nCo" }, /author has a line break/);
	assert.equal(accepted({ ...webhook(), name: "Envoyer à mon webhook 日本語" }).name, "Envoyer à mon webhook 日本語");
});

test("the id is reverse-DNS, lower case, and a folder name every system accepts", () => {
	for (const id of ["com.example.webhook-export", "io.github.someone.plugin2", "a.b", "com.37signals.x", "xn--bcher-kva.example.reader"]) {
		assert.equal(isPluginId(id), true, id);
	}
	const bad = [
		"",
		"webhook",
		"Com.Example.Plugin",
		"com.example.Plugin",
		"com..example",
		".com.example",
		"com.example.",
		"com.example/plugin",
		"com.example\\plugin",
		"../com.example",
		"com.example.my_plugin",
		"com.example.my plugin",
		"com.example.-x",
		"com.example.x-",
		"com.exämple.x",
		"con.example.x",
		"NUL.example",
		"aux.example.x",
		"com1.example.x",
		"lpt9.example",
		"com.example:stream",
		`com.${"a".repeat(64)}.x`,
		`com.example.${"a.".repeat(50)}x`,
		7,
		null,
	];
	for (const id of bad) {
		assert.equal(isPluginId(id), false, String(id));
		refused({ ...webhook(), id }, /id .* is not usable/);
	}
});

test("the version is semver the app can order", () => {
	for (const v of ["0.0.1", "1.0.0", "10.20.30", "1.0.0-beta.1", "1.0.0-rc-2"]) assert.equal(isPluginVersion(v), true, v);
	for (const v of ["", "1", "1.0", "v1.0.0", "1.0.0.0", "01.0.0", "1.0.0-", "1.0.0-RC1", "1.0.0+build", "1.0.0 ", "1.0.x", "1.0.0-a..b", "../1.0.0", "1.0.0/x", `1.0.0-${"a".repeat(80)}`, 1, null]) {
		assert.equal(isPluginVersion(v), false, String(v));
		refused({ ...webhook(), version: v }, /version .* is not usable/);
	}
	const order = ["0.9.9", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.1.0", "2.0.0", "10.0.0"];
	for (let i = 0; i < order.length; i++) {
		for (let j = 0; j < order.length; j++) {
			assert.equal(Math.sign(comparePluginVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} vs ${order[j]}`);
		}
	}
});

test("the interface version: a later one needs a newer app, and says so before anything else", () => {
	refused({ ...webhook(), apiVersion: undefined }, /which plugin interface/);
	for (const apiVersion of ["1", 1.5, 0, -1, null]) refused({ ...webhook(), apiVersion }, /which plugin interface/);
	assert.equal(refused({ ...webhook(), apiVersion: 2 }, /newer/), "This plugin needs a newer Action Editor.");
	// A plugin for a later interface may use fields and permissions this app has never heard of.
	assert.equal(
		refused({ ...webhook(), apiVersion: 3, clipKinds: [], permissions: ["account.read"], id: "Not An Id" }, /newer/),
		"This plugin needs a newer Action Editor.",
	);
});

test("unknown fields are refused at every level", () => {
	refused({ ...webhook(), homepage: "https://example.com" }, /plugin\.json has "homepage", which this version of Action Editor does not know\. It may need a newer Action Editor\./);
	refused({ ...webhook(), secrets: [{ name: "token", label: "Token", sendTo: ["hooks.example.com"], required: true }] }, /A secret has "required"/);
	refused({ ...webhook(), contributes: { timelineRows: [] } }, /"contributes" has "timelineRows".*newer Action Editor/);
	refused({ ...webhook(), contributes: { exportDestinations: [{ id: "webhook", label: "x", icon: "a.png" }] } }, /export destinations has "icon"/);
	refused({ ...webhook(), permissions: [...webhook().permissions, "ui.panel"], contributes: { panel: { label: "x", width: 300 } } }, /The panel has "width"/);
	refused({ ...toolServer(), contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp", command: "node server.js" }] } }, /A tool server has "command"/);
	refused({ ...webhook(), contributes: { tools: [{ name: "x" }] } }, /registered by the plugin when it runs/);
	refused({ ...webhook(), contributes: [] }, /"contributes" must be an object/);
});

test("permissions: only known ones, each once", () => {
	for (const p of PLUGIN_FIXED_PERMISSIONS) assert.equal(isPluginPermission(p), true, p);
	assert.equal(isPluginPermission("network:hooks.example.com"), true);
	assert.equal(isPluginPermission("network:local:8188"), true);
	for (const p of ["", "project", "project.delete", "PROJECT.READ", "account.read", "network", "network:", 7, null]) assert.equal(isPluginPermission(p), false, String(p));
	refused({ ...webhook(), permissions: "export.receive" }, /permission list must be a list/);
	refused({ ...webhook(), permissions: [7] }, /Each permission must be text/);
	refused({ ...webhook(), permissions: ["account.read"] }, /asks for "account\.read", which this version of Action Editor does not know\. It may need a newer/);
	refused({ ...webhook(), permissions: ["export.receive", "secrets", "network:hooks.example.com", "export.receive"] }, /"export\.receive" is listed twice/);
	refused({ ...webhook(), permissions: Array.from({ length: 33 }, (_, i) => `network:h${i}.example.com`) }, /more than 32 entries/);
});

test("a network permission names one exact host", () => {
	const good = ["hooks.example.com", "api.example.co.uk", "a-b.example.io", "xn--bcher-kva.example", "example.xn--p1ai", "1.example.com", "local:1", "local:8188", "local:65535"];
	for (const rest of good) {
		const target = parseNetworkPermission(`network:${rest}`);
		assert.ok(target, rest);
		assert.equal(networkPermissionFor(target), `network:${rest}`);
	}
	assert.deepEqual(parseNetworkPermission("network:hooks.example.com"), { kind: "host", host: "hooks.example.com" });
	assert.deepEqual(parseNetworkPermission("network:local:8188"), { kind: "local", port: 8188 });
	const bad = [
		"*",
		"*.example.com",
		"hooks.*.com",
		"https://hooks.example.com",
		"hooks.example.com/upload",
		"hooks.example.com:8443",
		"hooks.example.com.",
		".example.com",
		"hooks..example.com",
		"Hooks.Example.com",
		"bücher.example",
		"user@hooks.example.com",
		"hooks.example.com?x",
		"hooks.example.com#x",
		" hooks.example.com",
		"hooks example.com",
		"localhost",
		"intranet",
		"com",
		"127.0.0.1",
		"192.168.1.20",
		"10.1",
		"2130706433",
		"0x7f.0.0.1",
		"example.0x7f",
		"example.123",
		"[::1]",
		"::1",
		"-a.example.com",
		"a-.example.com",
		"a_b.example.com",
		`${"a".repeat(64)}.example.com`,
		`${"a.".repeat(127)}com`,
		"",
		"local",
		"local:",
		"local:0",
		"local:65536",
		"local:08188",
		"local:8188/x",
		"local:80a",
		"local:-1",
		"local:1e3",
		"LOCAL:8188",
		"local:127.0.0.1:8188",
	];
	for (const rest of bad) {
		assert.equal(parseNetworkPermission(`network:${rest}`), null, rest);
		refused({ ...webhook(), permissions: [`network:${rest}`] }, /does not name one site/);
	}
	assert.equal(parseNetworkPermission("project.read"), null);
	assert.equal(isPluginHostName("hooks.example.com"), true);
	assert.equal(isPluginHostName(null), false);
});

test("main is an .html file inside the plugin", () => {
	for (const main of ["index.html", "app/index.html", "dist/v1.2/panel-main.html"]) assert.equal(accepted({ ...webhook(), main }).main, main);
	refused({ ...webhook(), main: undefined }, /must name the page the plugin loads/);
	const bad = [
		"",
		"main.js",
		"index.htm",
		"index.HTML",
		"index.html.exe",
		"../index.html",
		"app/../../index.html",
		"./index.html",
		"/index.html",
		"/etc/passwd.html",
		"C:/index.html",
		"C:\\index.html",
		"app\\index.html",
		"app//index.html",
		"app/",
		"https://example.com/index.html",
		"//example.com/index.html",
		"index.html?x=1",
		"index.html#top",
		"my page.html",
		".hidden/index.html",
		".html",
		"index.html\u0000.png",
		"café.html",
		"nul.html",
		"app/CON/index.html",
		`${"a/".repeat(8)}index.html`,
		`${"a".repeat(200)}.html`,
		7,
		null,
		["index.html"],
	];
	for (const main of bad) refused({ ...webhook(), main }, /page .* must be an \.html file inside the plugin/);
	refused({ ...webhook(), icon: "../icon.png" }, /icon .* must be a PNG/);
	refused({ ...webhook(), icon: "icon.gif" }, /icon .* must be a PNG/);
	refused({ ...webhook(), icon: "https://example.com/icon.png" }, /icon .* must be a PNG/);
});

test("paths inside a plugin", () => {
	for (const p of ["plugin.json", "a/b/c/d/e/f/g/h.js", "img/icon@2x.png", "vendor/lib-1.2.3.min.js", "_x/y.css"]) assert.equal(isSafePluginPath(p), true, p);
	for (const p of ["", "a/b/c/d/e/f/g/h/i.js", "x.", "a./b.js", "..", ".", "a/.git/config", "a b.js", "a:b.js", "a*b.js", "aux.txt", "COM1", "lpt1.json", "a\u202eb.js"]) {
		assert.equal(isSafePluginPath(p), false, p);
	}
	assert.equal(pluginPathExtension("img/Logo.PNG"), "png");
	assert.equal(pluginPathExtension("a.b/readme"), "");
	assert.equal(pluginPathExtension("archive.tar.gz"), "gz");
	assert.equal(pluginPathExtension(".html"), "");
});

test("secrets: a name, a label, and hosts the plugin has asked to contact", () => {
	const withSecret = (secret: Json, permissions = webhook().permissions) => ({ ...webhook(), permissions, secrets: [secret] });
	refused(withSecret({ name: "token", label: "Token", sendTo: ["hooks.example.com"] }, ["export.receive", "network:hooks.example.com"]), /has not asked for the "secrets" permission/);
	refused({ ...webhook(), secrets: {} }, /list of secrets must be a list/);
	refused({ ...webhook(), secrets: ["token"] }, /Each secret must have a name, a label/);
	for (const name of ["", "1token", "my-token", "my token", "to.ken", "token}}", "x".repeat(33), 7, undefined]) {
		refused(withSecret({ name, label: "Token", sendTo: ["hooks.example.com"] }), /not a usable name for a secret/);
	}
	refused(withSecret({ name: "token", sendTo: ["hooks.example.com"] }), /label of the secret "token" must be text/);
	refused(withSecret({ name: "token", label: "A\nB", sendTo: ["hooks.example.com"] }), /label of the secret "token" has a line break/);
	refused(withSecret({ name: "token", label: "Token" }), /hosts the secret "token" is sent to must be a list/);
	refused(withSecret({ name: "token", label: "Token", sendTo: [] }), /does not say where it is sent/);
	refused(withSecret({ name: "token", label: "Token", sendTo: ["evil.example.net"] }), /sent to evil\.example\.net, which the plugin has not asked to contact/);
	refused(withSecret({ name: "token", label: "Token", sendTo: ["local:8188"] }), /sent to local:8188, which the plugin has not asked to contact/);
	for (const host of ["*", "*.example.com", "https://hooks.example.com", "Hooks.Example.com", "127.0.0.1", "hooks.example.com/x", 7]) {
		refused(withSecret({ name: "token", label: "Token", sendTo: [host] }), /which is not an exact host name, local:<port> or lan:<address>:<port>/);
	}
	refused(withSecret({ name: "token", label: "Token", sendTo: ["hooks.example.com", "hooks.example.com"] }), /lists a host twice/);
	refused(
		{
			...webhook(),
			secrets: [
				{ name: "token", label: "A", sendTo: ["hooks.example.com"] },
				{ name: "Token", label: "B", sendTo: ["hooks.example.com"] },
			],
		},
		/Two secrets have the same name/,
	);
	refused({ ...webhook(), secrets: Array.from({ length: 9 }, (_, i) => ({ name: `t${i}`, label: "T", sendTo: ["hooks.example.com"] })) }, /more than 8 entries/);

	const secret = accepted(withSecret({ name: "key", label: "Key", sendTo: ["hooks.example.com", "local:8188"] }, [...webhook().permissions, "network:local:8188"])).secrets[0];
	assert.equal(secretMaySendTo(secret, "https://hooks.example.com/upload"), true);
	assert.equal(secretMaySendTo(secret, "http://127.0.0.1:8188/prompt"), true);
	assert.equal(secretMaySendTo(secret, "https://other.example.com/upload"), false);
	assert.equal(secretMaySendTo(secret, "http://hooks.example.com/upload"), false);
	assert.equal(secretMaySendTo(secret, "https://hooks.example.com.evil.net/"), false);
	assert.equal(secretMaySendTo(secret, "http://127.0.0.1:8189/"), false);
});

test("contributions need their permission and a known shape", () => {
	refused({ ...webhook(), permissions: ["network:hooks.example.com", "secrets"] }, /adds an export destination and has not asked for the "export\.receive"/);
	refused({ ...webhook(), contributes: { panel: { label: "Panel" } } }, /adds a panel and has not asked for the "ui\.panel"/);
	refused({ ...webhook(), contributes: { panel: "Panel" } }, /panel must have a label/);
	refused({ ...webhook(), contributes: { panel: [{ label: "A" }] } }, /panel must have a label/);
	refused({ ...webhook(), contributes: { commands: {} } }, /The commands must be a list/);
	refused({ ...webhook(), contributes: { commands: ["hello"] } }, /Each entry of the commands must have an id and a label/);
	for (const id of ["", "Hello", "1st", "say hello", "a".repeat(33), 7, undefined]) {
		refused({ ...webhook(), contributes: { commands: [{ id, label: "Hello" }] } }, /in the commands is not a usable id/);
	}
	refused({ ...webhook(), contributes: { commands: [{ id: "hello" }] } }, /label of "hello" in the commands must be text/);
	refused({ ...webhook(), contributes: { commands: [{ id: "a", label: "A" }, { id: "a", label: "B" }] } }, /"a" is listed twice in the commands/);
	refused({ ...webhook(), contributes: { commands: Array.from({ length: 33 }, (_, i) => ({ id: `c${i}`, label: "C" })) } }, /more than 32 entries/);
	refused({ ...webhook(), contributes: { exportDestinations: Array.from({ length: 9 }, (_, i) => ({ id: `d${i}`, label: "D" })) } }, /more than 8 entries/);
	assert.deepEqual(accepted({ ...webhook(), contributes: { commands: [{ id: "say-hello", label: "Say hello" }] } }).contributes, {
		commands: [{ id: "say-hello", label: "Say hello" }],
	});
});

test("a tool server: an address, no code", () => {
	assert.deepEqual(accepted(toolServer()), { ...toolServer(), secrets: [] });
	const local = accepted({ ...toolServer(), permissions: ["network:local:3001"], contributes: { mcpServers: [{ url: "http://127.0.0.1:3001/mcp" }] } });
	assert.equal(local.main, undefined);
	accepted({ ...toolServer(), permissions: ["network:local:3001"], contributes: { mcpServers: [{ url: "http://localhost:3001/mcp" }] } });
	const keyed = accepted({
		...toolServer(),
		permissions: ["network:mcp.example.com", "secrets", "director.tools"],
		secrets: [{ name: "key", label: "API key", sendTo: ["mcp.example.com"] }],
		contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp", secret: "key" }] },
	});
	assert.deepEqual(keyed.contributes.mcpServers, [{ url: "https://mcp.example.com/mcp", secret: "key" }]);

	const server = (url: unknown, permissions: string[] = ["network:mcp.example.com", "network:local:3001"]) => ({ ...toolServer(), permissions, contributes: { mcpServers: [{ url }] } });
	refused({ ...toolServer(), main: "index.html" }, /tool server has no code of its own, so plugin\.json must not name a page/);
	refused({ ...webhook(), main: undefined, contributes: {} }, /must name the page the plugin loads/);
	refused({ ...toolServer(), contributes: { mcpServers: [] } }, /list of tool servers is empty/);
	refused({ ...toolServer(), contributes: { mcpServers: ["https://mcp.example.com/mcp"] } }, /Each tool server must have an address/);
	refused(server(7), /address must be text/);
	refused(server(`https://mcp.example.com/${"a".repeat(2100)}`), /address must be text, at most 2,048/);
	refused(server("mcp.example.com/mcp"), /is not an address/);
	for (const url of [
		"http://mcp.example.com/mcp",
		"https://mcp.example.com:8443/mcp",
		"https://user:pass@mcp.example.com/mcp",
		"https://203.0.113.9/mcp",
		"https://127.0.0.1:3001/mcp",
		"http://203.0.113.9:3001/mcp",
		"http://169.254.169.254/mcp",
		"https://192.168.1.20:3001/mcp",
		"http://[fd00::1]:3001/mcp",
		"http://localhost.evil.com:3001/mcp",
		"ws://mcp.example.com/mcp",
		"file:///etc/passwd",
		"stdio:server",
	]) {
		refused(server(url), /must be https to a named host on the usual port, or http to a program on this computer or a device on your home network/);
	}
	// A device on the home network, when the plugin asked for it.
	refused(server("http://192.168.1.20:3001/mcp"), /tool server at 192\.168\.1\.20:3001 is not in the permission list \(network:lan:192\.168\.1\.20:3001\)/);
	accepted(server("http://192.168.1.20:3001/mcp", ["network:lan:192.168.1.20:3001"]));
	// Never the app itself.
	refused(server("http://127.0.0.1:47632/x/mcp"), /tool server at 127\.0\.0\.1:47632 is on port 47632, which Action Editor itself uses/);
	refused(server("http://192.168.1.20:47615/mcp"), /on port 47615, which Action Editor itself uses/);
	refused(server("https://mcp.example.com/mcp#frag"), /not a plain address/);
	refused(server("https://mcp.example.com/my mcp"), /not a plain address/);
	refused(server("https://other.example.com/mcp"), /tool server at other\.example\.com is not in the permission list \(network:other\.example\.com\)/);
	refused(server("http://127.0.0.1:3002/mcp"), /not in the permission list \(network:local:3002\)/);
	refused({ ...toolServer(), contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp" }, { url: "https://mcp.example.com/mcp" }] } }, /listed twice/);
	refused({ ...toolServer(), contributes: { mcpServers: Array.from({ length: 5 }, (_, i) => ({ url: `https://mcp.example.com/${i}` })) } }, /more than 4 entries/);
	refused({ ...toolServer(), contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp", secret: "key" }] } }, /names the secret "key", which the plugin does not list/);
	refused(
		{
			...toolServer(),
			permissions: ["network:mcp.example.com", "network:other.example.com", "secrets"],
			secrets: [{ name: "key", label: "Key", sendTo: ["other.example.com"] }],
			contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp", secret: "key" }] },
		},
		/secret "key" is not allowed to be sent to the tool server at mcp\.example\.com/,
	);
	refused({ ...toolServer(), contributes: { ...toolServer().contributes, commands: [{ id: "x", label: "X" }] } }, /cannot add commands, a panel, export destinations or clip kinds/);
	refused({ ...toolServer(), permissions: ["network:mcp.example.com", "project.write"] }, /cannot use the "project\.write" permission/);
});

test("a manifest cannot be large", () => {
	assert.equal(parsePluginManifestText(JSON.stringify(webhook())).ok, true);
	assert.equal(parsePluginManifestText(`\ufeff${JSON.stringify(webhook())}`).ok, true);
	assert.deepEqual(parsePluginManifestText("{ not json"), { ok: false, error: "plugin.json is not valid JSON." });
	const big = parsePluginManifestText(JSON.stringify({ ...webhook(), description: "x".repeat(PLUGIN_MANIFEST_MAX_BYTES) }));
	assert.deepEqual(big, { ok: false, error: "plugin.json is too large to be a plugin's description." });
	// A value quoted in a refusal is cut short and kept on one line.
	const error = refused({ ...webhook(), id: `${"a".repeat(5000)}\n` }, /is not usable/);
	assert.ok(error.length < 300);
});

test("describePermission gives the key a UI words the prompt by", () => {
	for (const p of PLUGIN_FIXED_PERMISSIONS) assert.deepEqual(describePermission(p), { key: p });
	assert.deepEqual(describePermission("network:hooks.example.com"), { key: "network.host", host: "hooks.example.com" });
	assert.deepEqual(describePermission("network:local:8188"), { key: "network.local", port: 8188 });
	assert.deepEqual(describePermission("network:lan:192.168.1.20:8188"), { key: "network.lan", host: "192.168.1.20", port: 8188 });
	for (const p of ["network:*", "network:local:0", "network:lan:8.8.8.8:80", "network:lan:192.168.1.20", "network:local:47615", "account.read", ""]) {
		assert.equal(describePermission(p), null, p);
	}
});

test("an update asks only for what is new, and keeps only what is still asked for", () => {
	const next = accepted({ ...webhook(), version: "1.1.0", permissions: ["export.receive", "secrets", "network:hooks.example.com", "network:cdn.example.com", "project.read"] });
	const old = ["export.receive", "network:hooks.example.com", "media.read"];
	assert.deepEqual(permissionsAdded(old, next), ["secrets", "network:cdn.example.com", "project.read"]);
	assert.deepEqual(permissionsKept(old, next), ["export.receive", "network:hooks.example.com"]);
	assert.deepEqual(permissionsAdded([], next), next.permissions);
	assert.deepEqual(permissionsAdded(next.permissions, next), []);
	// A host is not covered by another host's grant, however alike.
	assert.deepEqual(permissionsAdded(["network:hooks.example.com"], { permissions: ["network:hooks.example.co", "network:local:80"] }), [
		"network:hooks.example.co",
		"network:local:80",
	]);
});

test("hostAllowed: https to a named host that was asked for and approved", () => {
	const manifest = accepted({ ...webhook(), permissions: [...webhook().permissions, "network:xn--bcher-kva.example", "network:local:8188", "network:unapproved.example.com"] });
	const grants = ["export.receive", "secrets", "network:hooks.example.com", "network:xn--bcher-kva.example", "network:local:8188"];
	const ok = (url: string | URL) => hostAllowed(manifest, grants, url);

	for (const url of [
		"https://hooks.example.com/upload",
		"https://hooks.example.com",
		"https://hooks.example.com:443/upload?x=1#y",
		"HTTPS://HOOKS.EXAMPLE.COM/Upload",
		"https://Hooks.Example.Com/",
		"https://bücher.example/",
		"https://xn--bcher-kva.example/",
		"https://XN--BCHER-KVA.example/",
	]) {
		assert.equal(ok(url), true, url);
	}
	assert.equal(ok(new URL("https://hooks.example.com/upload")), true);

	const no = [
		// Asked for and not approved; approved and not asked for.
		"https://unapproved.example.com/",
		// Another scheme.
		"http://hooks.example.com/upload",
		"ws://hooks.example.com/",
		"wss://hooks.example.com/",
		"ftp://hooks.example.com/",
		"file:///etc/passwd",
		"data:text/plain,hooks.example.com",
		"javascript:alert(1)",
		"blob:https://hooks.example.com/1",
		// A name and password in the address, and the host hidden behind one.
		"https://user@hooks.example.com/",
		"https://user:pass@hooks.example.com/",
		"https://:pass@hooks.example.com/",
		"https://hooks.example.com@evil.com/",
		"https://hooks.example.com:443@evil.com/",
		"https://evil.com\\@hooks.example.com/",
		"https://evil.com#@hooks.example.com/",
		"https://evil.com?hooks.example.com",
		"https://evil.com/hooks.example.com",
		// Not the exact host.
		"https://hooks.example.com./upload",
		"https://www.hooks.example.com/",
		"https://example.com/",
		"https://hooks.example.com.evil.com/",
		"https://hooks.example.comm/",
		"https://xhooks.example.com/",
		"https://hooks.examp1e.com/",
		"https://hооks.example.com/",
		"https://bucher.example/",
		// Another port.
		"https://hooks.example.com:8443/",
		"https://hooks.example.com:80/",
		"https://hooks.example.com:0/",
		// Addresses by number.
		"https://93.184.216.34/",
		"https://[2606:2800:220:1:248:1893:25c8:1946]/",
		"https://127.0.0.1/",
		"https://127.0.0.1:8188/",
		"https://localhost:8188/",
		"https://[::1]:8188/",
		// Not addresses.
		"",
		"hooks.example.com",
		"//hooks.example.com/",
		"/upload",
		"https://",
		"https:///upload",
		"https://hooks.example.com:99999/",
		"https://hooks.exa mple.com/",
	];
	for (const url of no) assert.equal(ok(url), false, url);

	assert.equal(hostAllowed(manifest, [], "https://hooks.example.com/"), false);
	assert.equal(hostAllowed({ permissions: [] }, grants, "https://hooks.example.com/"), false);
	// A grant or a manifest written by hand cannot widen the rule.
	assert.equal(hostAllowed({ permissions: ["network:127.0.0.1" as const] }, ["network:127.0.0.1"], "https://127.0.0.1/"), false);
	assert.equal(hostAllowed({ permissions: ["network:*" as const] }, ["network:*"], "https://hooks.example.com/"), false);
	assert.equal(hostAllowed({ permissions: ["network:localhost" as const] }, ["network:localhost"], "https://localhost/"), false);
});

test("hostAllowed: http only to this computer, on a port that was asked for", () => {
	const manifest = { permissions: ["network:local:8188" as const, "network:local:80" as const, "network:hooks.example.com" as const] };
	const grants = [...manifest.permissions];
	const ok = (url: string) => hostAllowed(manifest, grants, url);

	for (const url of [
		"http://127.0.0.1:8188/prompt",
		"http://localhost:8188/",
		"http://LOCALHOST:8188/",
		"http://[::1]:8188/",
		"http://[0:0:0:0:0:0:0:1]:8188/",
		// Other spellings of the same address: the request would reach this computer.
		"http://127.1:8188/",
		"http://2130706433:8188/",
		"http://0x7f.0.0.1:8188/",
		"http://127.0.0.1/",
		"http://127.0.0.1:80/",
		"http://localhost/",
	]) {
		assert.equal(ok(url), true, url);
	}
	assert.deepEqual(networkTargetOf("http://[::1]:8188/x"), { kind: "local", port: 8188 });
	assert.deepEqual(networkTargetOf("http://localhost/"), { kind: "local", port: 80 });
	assert.deepEqual(networkTargetOf("https://hooks.example.com/x"), { kind: "host", host: "hooks.example.com" });

	for (const url of [
		"http://127.0.0.1:8189/",
		"http://127.0.0.1:443/",
		"http://localhost.evil.com:8188/",
		"http://127.0.0.1.evil.com:8188/",
		"http://localhost.:8188/",
		"http://evil.com:8188/",
		"http://127.0.0.2:8188/",
		"http://0.0.0.0:8188/",
		"http://192.168.1.20:8188/",
		"http://10.0.0.1:8188/",
		"http://169.254.169.254/",
		"http://[::]:8188/",
		"http://[::ffff:127.0.0.1]:8188/",
		"http://[fe80::1]:8188/",
		"http://[::1%25lo0]:8188/",
		"http://user@127.0.0.1:8188/",
		"http://localhost:8188@evil.com/",
		"https://127.0.0.1:8188/",
		"ws://127.0.0.1:8188/",
		"http://hooks.example.com/",
		"http://hooks.example.com:8188/",
	]) {
		assert.equal(ok(url), false, url);
	}
	assert.equal(hostAllowed(manifest, ["network:hooks.example.com"], "http://127.0.0.1:8188/"), false);
});

test("one spelling for a target: a permission, a sendTo and an address agree", () => {
	const cases: [string, string][] = [
		["https://hooks.example.com/upload?x=1", "hooks.example.com"],
		["https://HOOKS.example.com:443/", "hooks.example.com"],
		["http://127.0.0.1:8188/prompt", "local:8188"],
		["http://localhost:8188/", "local:8188"],
		["http://[::1]:8188/", "local:8188"],
		["http://localhost/", "local:80"],
		["http://192.168.1.20:8188/prompt", "lan:192.168.1.20:8188"],
		["http://10.0.0.5/", "lan:10.0.0.5:80"],
	];
	for (const [url, text] of cases) {
		assert.equal(networkTargetStringOf(url), text, url);
		assert.equal(networkTargetStringOf(new URL(url)), text, url);
		const target = parseNetworkTarget(text);
		assert.ok(target, text);
		assert.deepEqual(target, networkTargetOf(url));
		assert.equal(networkTargetString(target), text);
		assert.equal(networkPermissionFor(target), `network:${text}`);
		assert.deepEqual(parseNetworkPermission(`network:${text}`), target);
		assert.equal(secretMaySendTo({ sendTo: [text] }, url), true, url);
		assert.equal(hostAllowed({ permissions: [`network:${text}`] }, [`network:${text}`], url), true, url);
	}
	for (const url of ["http://hooks.example.com/", "https://hooks.example.com:8443/", "http://8.8.8.8/", "ftp://127.0.0.1/", "not an address", ""]) {
		assert.equal(networkTargetStringOf(url), null, url);
	}
	for (const text of ["", "network:hooks.example.com", "127.0.0.1:8188", "localhost:8188", "192.168.1.20:8188", "lan:192.168.1.20", "local:47615"]) {
		assert.equal(parseNetworkTarget(text), null, text);
	}
	assert.equal(parseNetworkTarget(7 as unknown as string), null);
});

test("a home-network permission names one private IPv4 address and a port", () => {
	const good = [
		"10.0.0.0",
		"10.0.0.1",
		"10.255.255.255",
		"172.16.0.1",
		"172.20.10.5",
		"172.31.255.255",
		"192.168.0.1",
		"192.168.1.20",
		"192.168.255.255",
	];
	for (const host of good) {
		assert.equal(isPrivateLanAddress(host), true, host);
		assert.deepEqual(parseNetworkPermission(`network:lan:${host}:8188`), { kind: "lan", host, port: 8188 });
		assert.equal(isPluginPermission(`network:lan:${host}:8188`), true);
		assert.equal(accepted({ ...webhook(), permissions: [...webhook().permissions, `network:lan:${host}:8188`] }).permissions[3], `network:lan:${host}:8188`);
	}
	for (const port of ["1", "80", "65535"]) assert.ok(parseNetworkPermission(`network:lan:192.168.1.20:${port}`), port);

	const badAddresses = [
		// Public, and the edges of each private range.
		"8.8.8.8",
		"93.184.216.34",
		"9.255.255.255",
		"11.0.0.1",
		"172.15.255.255",
		"172.15.0.1",
		"172.32.0.1",
		"172.32.0.0",
		"192.167.1.1",
		"192.169.1.1",
		"191.168.1.1",
		"193.168.1.1",
		// Private in some sense, and not a device on a home network.
		"127.0.0.1",
		"0.0.0.0",
		"169.254.1.1",
		"169.254.169.254",
		"100.64.0.1",
		"224.0.0.251",
		"255.255.255.255",
		// Other spellings of an IPv4 address: only the usual one is written in a permission.
		"192.168.1",
		"192.168.276",
		"192.168.1.20.",
		"192.168.01.20",
		"192.168.1.020",
		"0300.0250.1.20",
		"0xc0.0xa8.1.20",
		"0xc0a80114",
		"3232235796",
		"10.1",
		"10.0.0.256",
		"10.0.0.-1",
		"10.0.0.1e1",
		"10.0.0",
		"10.0.0.1.1",
		"10.0.0.1 ",
		" 10.0.0.1",
		"１０.0.0.1",
		// IPv6, names, and things that are not a host.
		"[fd00::1]",
		"fd00::1",
		"[fe80::1]",
		"[::1]",
		"[::ffff:192.168.1.20]",
		"::ffff:192.168.1.20",
		"[::ffff:c0a8:114]",
		"localhost",
		"nas.local",
		"router",
		"hooks.example.com",
		"*",
		"192.168.1.*",
		"192.168.1.0/24",
		"user@192.168.1.20",
		"http://192.168.1.20",
		"",
	];
	for (const host of badAddresses) {
		assert.equal(isPrivateLanAddress(host), false, host);
		assert.equal(parseNetworkPermission(`network:lan:${host}:8188`), null, host);
		refused({ ...webhook(), permissions: [`network:lan:${host}:8188`] }, /does not name a device on a home network/);
	}
	for (const odd of [7, null, undefined, ["10.0.0.1"]]) assert.equal(isPrivateLanAddress(odd), false);

	// The port is part of it, written once and plainly.
	for (const rest of [
		"192.168.1.20",
		"192.168.1.20:",
		"192.168.1.20:0",
		"192.168.1.20:65536",
		"192.168.1.20:08188",
		"192.168.1.20:80a",
		"192.168.1.20:-1",
		"192.168.1.20:8188/x",
		"192.168.1.20:8188:8188",
		":8188",
		"8188",
		"",
	]) {
		assert.equal(parseNetworkPermission(`network:lan:${rest}`), null, rest);
		refused({ ...webhook(), permissions: [`network:lan:${rest}`] }, /does not name a device on a home network: write its address and port \(network:lan:192\.168\.1\.20:8188\)/);
	}
	for (const p of ["network:LAN:192.168.1.20:8188", "network:lan192.168.1.20:8188", "network:192.168.1.20:8188", "network:local:192.168.1.20:8188"]) {
		assert.equal(parseNetworkPermission(p), null, p);
		refused({ ...webhook(), permissions: [p] }, /does not name one site/);
	}
});

test("hostAllowed: http to a device on the home network, at the address and port that were asked for", () => {
	const manifest = { permissions: ["network:lan:192.168.1.20:8188" as const, "network:lan:10.0.0.5:80" as const, "network:lan:172.16.0.9:11434" as const, "network:local:8188" as const] };
	const grants = [...manifest.permissions];
	const ok = (url: string) => hostAllowed(manifest, grants, url);

	for (const url of [
		"http://192.168.1.20:8188/prompt",
		"HTTP://192.168.1.20:8188",
		"http://10.0.0.5/",
		"http://10.0.0.5:80/x",
		"http://172.16.0.9:11434/api/tags",
		// Other spellings `URL` folds into the same address: the request would reach that device.
		"http://192.168.276:8188/",
		"http://192.11010324:8188/",
		"http://3232235796:8188/",
		"http://0xc0a80114:8188/",
		"http://0xc0.0xa8.1.20:8188/",
		"http://0300.0250.1.20:8188/",
		"http://192.168.1.20.:8188/",
		"http://10.5/",
	]) {
		assert.equal(ok(url), true, url);
	}
	assert.deepEqual(networkTargetOf("http://0xc0a80114:8188/x"), { kind: "lan", host: "192.168.1.20", port: 8188 });
	assert.deepEqual(networkTargetOf("http://172.31.255.255/"), { kind: "lan", host: "172.31.255.255", port: 80 });

	for (const url of [
		// Another device, another port, another scheme.
		"http://192.168.1.21:8188/",
		"http://192.168.1.20:8189/",
		"http://192.168.1.20/",
		"http://10.0.0.5:8188/",
		"https://192.168.1.20:8188/",
		"https://192.168.1.20/",
		"https://10.0.0.5/",
		"ws://192.168.1.20:8188/",
		"http://user@192.168.1.20:8188/",
		"http://192.168.1.20:8188@evil.com/",
		"http://192.168.1.20.evil.com:8188/",
		// IPv6, however it names the same device.
		"http://[::ffff:192.168.1.20]:8188/",
		"http://[::ffff:c0a8:114]:8188/",
		"http://[fd00::1]:8188/",
		"http://[fe80::1]:8188/",
		// This computer is `local:`, not `lan:`.
		"http://127.0.0.1:80/",
	]) {
		assert.equal(ok(url), false, url);
	}

	// No permission could cover these, so nothing a manifest or a grant says lets them through.
	for (const host of ["8.8.8.8", "93.184.216.34", "172.15.0.1", "172.32.0.1", "192.167.1.1", "192.169.1.1", "11.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "127.0.0.2", "224.0.0.251", "255.255.255.255"]) {
		const url = `http://${host}:8188/`;
		assert.equal(networkTargetOf(url), null, url);
		assert.equal(networkTargetOf(`https://${host}/`), null, host);
		const permission = `network:lan:${host}:8188` as const;
		assert.equal(hostAllowed({ permissions: [permission] }, [permission], url), false, url);
	}
	for (const url of ["http://[fd00::1]:8188/", "http://[::ffff:192.168.1.20]:8188/", "https://192.168.1.20:8188/", "http://2130706434:8188/", "http://0x08080808/"]) {
		assert.equal(networkTargetOf(url), null, url);
	}
	assert.equal(hostAllowed(manifest, ["network:local:8188"], "http://192.168.1.20:8188/"), false);
});

test("a secret may be sent to a home-network device it names", () => {
	const permissions = [...webhook().permissions, "network:lan:192.168.1.20:8188"];
	const manifest = accepted({ ...webhook(), permissions, secrets: [{ name: "key", label: "Key", sendTo: ["lan:192.168.1.20:8188"] }] });
	assert.equal(secretMaySendTo(manifest.secrets[0], "http://192.168.1.20:8188/prompt"), true);
	assert.equal(secretMaySendTo(manifest.secrets[0], "http://192.168.1.20:8189/prompt"), false);
	assert.equal(secretMaySendTo(manifest.secrets[0], "http://192.168.1.21:8188/prompt"), false);
	assert.equal(secretMaySendTo(manifest.secrets[0], "https://192.168.1.20:8188/prompt"), false);
	const withSecret = (sendTo: string) => ({ ...webhook(), permissions, secrets: [{ name: "key", label: "Key", sendTo: [sendTo] }] });
	refused(withSecret("lan:192.168.1.21:8188"), /sent to lan:192\.168\.1\.21:8188, which the plugin has not asked to contact/);
	for (const sendTo of ["192.168.1.20:8188", "192.168.1.20", "lan:192.168.1.20", "lan:8.8.8.8:80", "lan:[fd00::1]:80"]) {
		refused(withSecret(sendTo), /which is not an exact host name, local:<port> or lan:<address>:<port>/);
	}
});

test("the app's own ports are refused, in the manifest and at the address", () => {
	// The list is the ports the app really listens on.
	assert.deepEqual(PLUGIN_RESERVED_PORTS, [47615, 47631, 47632]);
	assert.ok(PLUGIN_RESERVED_PORTS.includes(Number(DESKTOP_DEFAULT_PORT)));
	assert.ok(PLUGIN_RESERVED_PORTS.includes(AGENT_BRIDGE_DEFAULT_PORT));
	const agent = /const AGENT_PORT = (\d+);/.exec(fs.readFileSync(path.join(import.meta.dirname, "../desktop/src/agent.ts"), "utf8"));
	assert.ok(agent && PLUGIN_RESERVED_PORTS.includes(Number(agent[1])), "desktop/src/agent.ts AGENT_PORT");

	for (const port of PLUGIN_RESERVED_PORTS) {
		assert.equal(isReservedPluginPort(port), true);
		for (const permission of [`network:local:${port}`, `network:lan:192.168.1.20:${port}`, `network:lan:10.0.0.1:${port}`]) {
			const error = refused({ ...webhook(), permissions: [...webhook().permissions, permission] }, /which Action Editor itself uses, so a plugin cannot ask for it/);
			assert.ok(error.includes(`"${permission}" names port ${port}`), error);
			assert.equal(parseNetworkPermission(permission), null, permission);
			assert.equal(isPluginPermission(permission), false, permission);
			assert.equal(describePermission(permission), null, permission);
		}
		// A manifest or a grant written by hand does not open them either.
		for (const url of [`http://127.0.0.1:${port}/api/local-library/x`, `http://localhost:${port}/`, `http://[::1]:${port}/`, `http://127.1:${port}/`, `http://192.168.1.20:${port}/`]) {
			assert.equal(networkTargetOf(url), null, url);
			assert.equal(networkTargetStringOf(url), null, url);
			const permission = url.includes("192.168") ? (`network:lan:192.168.1.20:${port}` as const) : (`network:local:${port}` as const);
			assert.equal(hostAllowed({ permissions: [permission] }, [permission], url), false, url);
			assert.equal(secretMaySendTo({ sendTo: [permission.slice("network:".length)] }, url), false, url);
		}
	}
	// A secret cannot name one: the permission it would need is never there.
	refused(
		{ ...webhook(), secrets: [{ name: "token", label: "Token", sendTo: ["local:47615"] }] },
		/sent to local:47615, which the plugin has not asked to contact/,
	);
	// The ports next to them are ordinary.
	for (const port of [47614, 47616, 47630, 47633]) {
		assert.equal(isReservedPluginPort(port), false);
		accepted({ ...webhook(), permissions: [...webhook().permissions, `network:local:${port}`] });
	}

	// The ports the app picks when it starts are refused by the main process, through the last argument.
	const manifest = { permissions: ["network:local:51234" as const, "network:lan:192.168.1.20:51234" as const, "network:hooks.example.com" as const] };
	const grants = [...manifest.permissions];
	assert.equal(hostAllowed(manifest, grants, "http://127.0.0.1:51234/media/x"), true);
	assert.equal(hostAllowed(manifest, grants, "http://127.0.0.1:51234/media/x", [51234]), false);
	assert.equal(hostAllowed(manifest, grants, "http://192.168.1.20:51234/", [51234]), false);
	assert.equal(hostAllowed(manifest, grants, "http://127.0.0.1:51234/media/x", [51235]), true);
	assert.equal(hostAllowed(manifest, grants, "https://hooks.example.com/", [443, 51234]), true);
	assert.equal(isReservedPluginPort(51234, [51234]), true);
	assert.equal(isReservedPluginPort(51234), false);
});

test("ids kept for the app's own plugins", () => {
	assert.deepEqual(PLUGIN_RESERVED_ID_PREFIXES, ["com.actioneditor.", "com.contentrewardsai."]);
	const reserved = ["com.actioneditor.webhook", "com.actioneditor.a.b", "com.contentrewardsai.export", "com.actioneditor", "com.contentrewardsai"];
	for (const id of reserved) {
		assert.equal(isPluginId(id), true, id);
		assert.equal(isReservedPluginId(id), true, id);
		refused({ ...webhook(), id }, /starts with a name kept for Action Editor's own plugins/);
		const text = parsePluginManifestText(JSON.stringify({ ...webhook(), id }));
		assert.equal(text.ok, false, id);
		// Only when the caller says the plugin is the app's own.
		for (const options of [undefined, {}, { bundled: false }, { bundled: "yes" as unknown as boolean }, { bundled: 1 as unknown as boolean }]) {
			assert.equal(parsePluginManifest({ ...webhook(), id }, options).ok, false, id);
		}
		const bundled = parsePluginManifest({ ...webhook(), id }, { bundled: true });
		assert.ok(bundled.ok && bundled.manifest.id === id, id);
		assert.equal(parsePluginManifestText(JSON.stringify({ ...webhook(), id }), { bundled: true }).ok, true, id);
	}
	// Names that only look alike are anyone's.
	for (const id of ["com.actioneditors.x", "com.actioneditor-x.y", "org.actioneditor.x", "com.example.actioneditor", "com.example.com.actioneditor.x", "io.contentrewardsai.x"]) {
		assert.equal(isReservedPluginId(id), false, id);
		assert.equal(accepted({ ...webhook(), id }).id, id);
	}
	// The option opens the id and nothing else.
	assert.equal(parsePluginManifest({ ...webhook(), id: "com.actioneditor.x", permissions: ["account.read"] }, { bundled: true }).ok, false);
	assert.equal(parsePluginManifest({ ...webhook(), id: "com.actioneditor.x", permissions: [...webhook().permissions, "network:local:47615"] }, { bundled: true }).ok, false);
	assert.equal(parsePluginManifest({ ...webhook(), id: "Com.ActionEditor.X" }, { bundled: true }).ok, false);
});

test("toolserver. ids are kept for tool servers added by their address", () => {
	assert.equal(TOOL_SERVER_ID_PREFIX, "toolserver.");
	for (const id of ["toolserver.u1a2b3c4d.deepwiki", "toolserver.x", "toolserver.a.b.c"]) {
		assert.equal(isPluginId(id), true, id);
		// A plugin file, a developer folder or a bundled plugin cannot take one.
		refused({ ...webhook(), id }, /starts with toolserver\., which is kept for tool servers added by their address/);
		assert.equal(parsePluginManifestText(JSON.stringify({ ...webhook(), id })).ok, false, id);
		for (const options of [undefined, {}, { bundled: true }, { toolServer: false }, { toolServer: "yes" as unknown as boolean }]) {
			assert.equal(parsePluginManifest({ ...webhook(), id }, options).ok, false, `${id} ${JSON.stringify(options)}`);
		}
		// The app's own entry for a tool server can.
		const made = parsePluginManifest({ ...webhook(), id }, { toolServer: true });
		assert.ok(made.ok && made.manifest.id === id, id);
	}
	// And a tool server's entry must have one.
	const wrong = parsePluginManifest({ ...webhook(), id: "com.example.server" }, { toolServer: true });
	assert.ok(!wrong.ok && /must start with toolserver\./.test(wrong.error));
	// Names that only look alike are anyone's.
	for (const id of ["com.example.toolserver", "toolservers.x", "io.toolserver.x"]) assert.equal(accepted({ ...webhook(), id }).id, id);
});

test("short ids and tool names", () => {
	const ids = ["com.example.webhook-export", "com.other.webhook-export", "com.example.webhook_export", "io.github.someone.a", "a.b", "com.example.a-very-long-plugin-name-indeed", "com.example.---"];
	const shorts = ids.map(shortPluginId);
	for (const [i, short] of shorts.entries()) {
		assert.match(short, /^[a-z][a-z0-9_]{0,15}$/, ids[i]);
		assert.equal(shortPluginId(ids[i]), short);
	}
	assert.equal(new Set(shorts).size, ids.length);
	assert.equal(shorts[0].startsWith("webhook_"), true);
	assert.equal(shortPluginId("com.example.webhook-export"), "webhook_09mpveq");
	// Whatever it is handed, the answer is safe inside a tool name.
	for (const odd of ["", "...", "ÜBER.Größe", "a".repeat(500), "x.__proto__", "x.9"]) assert.match(shortPluginId(odd), /^[a-z0-9][a-z0-9_]{0,15}$/, odd);

	for (const name of ["upload", "make_image", "a", "t2", `a${"b".repeat(31)}`]) assert.equal(isPluginToolName(name), true, name);
	for (const name of ["", "Upload", "make-image", "make image", "2fast", "_x", "a.b", `a${"b".repeat(32)}`, "editor_state\n", 7, null]) assert.equal(isPluginToolName(name), false, String(name));
	const full = pluginToolName("com.example.webhook-export", `a${"b".repeat(31)}`);
	assert.match(full, /^plugin_webhook_[a-z0-9]{7}_ab+$/);
	assert.ok(full.length <= 56);
});

test("a row of plugins.json", () => {
	const row: PluginRecord = {
		id: "com.example.webhook-export",
		version: "1.0.0",
		hash: "0".repeat(64),
		enabled: false,
		grants: [],
		source: "package",
		installedAt: "2026-12-01T00:00:00.000Z",
	};
	const folder: PluginRecord = { ...row, source: "folder", folder: "/Users/me/plugins/webhook-export", grants: ["export.receive", "network:hooks.example.com"] };
	assert.equal(JSON.parse(JSON.stringify(folder)).folder, "/Users/me/plugins/webhook-export");
});
