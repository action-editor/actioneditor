/**
 * "Add tool server…": the
 * address a person types, the `plugin.json` the app writes for it
 * (lib/desktop/tool-server-entry.ts), how the app's list takes it
 * (lib/desktop/plugin-registry.ts) and what the prompt says
 * (lib/desktop/plugin-prompt.ts), in every language.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pluginPromptText, secretPromptText } from "../lib/desktop/plugin-prompt";
import { enableRow, installRefusal, installRow, type PluginRow, parseRegistry, permissionsToApprove, serializeRegistry } from "../lib/desktop/plugin-registry";
import { isToolServerId, TOOL_SERVER_ID_PREFIX, toolServerAddress, toolServerManifest } from "../lib/desktop/tool-server-entry";
import { LOCALES } from "../lib/i18n/locales";

function url(typed: string, reserved: number[] = []): string {
	const got = toolServerAddress(typed, reserved);
	assert.ok(got.ok, got.ok ? "" : `${typed}: ${got.error}`);
	return got.url;
}

function refused(typed: unknown, pattern: RegExp, reserved: number[] = []): void {
	const got = toolServerAddress(typed, reserved);
	assert.ok(!got.ok, `${String(typed)} was taken`);
	assert.match(got.error, pattern, String(typed));
}

test("the addresses a person may type, and what each becomes", () => {
	assert.equal(url("https://mcp.example.com/mcp"), "https://mcp.example.com/mcp");
	assert.equal(url("  mcp.example.com/mcp "), "https://mcp.example.com/mcp");
	assert.equal(url("mcp.example.com"), "https://mcp.example.com/");
	assert.equal(url("local:8787/mcp"), "http://127.0.0.1:8787/mcp");
	assert.equal(url("LOCAL:8787"), "http://127.0.0.1:8787/");
	assert.equal(url("http://127.0.0.1:8787/mcp"), "http://127.0.0.1:8787/mcp");
	assert.equal(url("localhost:8787/mcp"), "http://localhost:8787/mcp");
	assert.equal(url("127.0.0.1:8787/mcp"), "http://127.0.0.1:8787/mcp");
	assert.equal(url("lan:192.168.1.20:8000/mcp"), "http://192.168.1.20:8000/mcp");
	assert.equal(url("http://10.0.0.5:8000/mcp"), "http://10.0.0.5:8000/mcp");
	assert.equal(url("192.168.1.20:8000/mcp"), "http://192.168.1.20:8000/mcp");
	assert.deepEqual(toolServerAddress("lan:172.16.4.4:9000/x"), { ok: true, url: "http://172.16.4.4:9000/x", target: { kind: "lan", host: "172.16.4.4", port: 9000 } });
});

test("an outside host over http, a reserved port and a public address given as lan: are refused, each with the reason", () => {
	refused("http://mcp.example.com/mcp", /Plain http is only for a program on this computer .* or a device on your home network/);
	refused("http://8.8.8.8:8000/mcp", /Plain http is only for/);
	refused("http://169.254.169.254/latest/meta-data", /Plain http is only for/);
	refused("lan:8.8.8.8:8000/mcp", /8\.8\.8\.8 is not an address on a home network/);
	refused("lan:203.0.113.9:80/mcp", /is not an address on a home network/);
	refused("lan:mcp.example.com:8000/mcp", /is not an address on a home network/);
	refused("lan:127.0.0.1:8000/mcp", /is not an address on a home network/);
	refused("lan:192.168.1.20", /Write a device on your home network as lan:<address>:<port>/);
	refused("local:mcp", /Write a program on this computer as local:<port>/);
	// The app's own ports: the fixed ones, and the ones it picked in this launch.
	refused("local:47615/mcp", /Port 47615 is one Action Editor itself uses/);
	refused("http://127.0.0.1:47632/x/mcp", /Port 47632 is one Action Editor itself uses/);
	refused("lan:192.168.1.20:47615/mcp", /Port 47615 is one Action Editor itself uses/);
	refused("local:51234/mcp", /Port 51234 is one Action Editor itself uses/, [51234]);
	assert.equal(url("local:51234/mcp"), "http://127.0.0.1:51234/mcp");
});

test("everything else that is not a plain address is refused", () => {
	refused("", /Enter the tool server's address/);
	refused(7, /Enter the tool server's address/);
	refused("https://mcp.example.com/my mcp", /no spaces/);
	refused(`https://mcp.example.com/${"a".repeat(2100)}`, /too long/);
	refused("https://user:pass@mcp.example.com/mcp", /user name and password/);
	refused("https://mcp.example.com/mcp?key=abc", /after the \?.*It needs a key/);
	refused("https://mcp.example.com/mcp#x", /after the #/);
	refused("https://mcp.example.com:8443/mcp", /usual port/);
	refused("https://203.0.113.9/mcp", /must name its host/);
	refused("https://127.0.0.1:8787/mcp", /reached over plain http/);
	refused("https://192.168.1.20/mcp", /reached over plain http/);
	refused("ws://mcp.example.com/mcp", /reached at an https address/);
	refused("stdio://my-server", /Starting a program on this computer is not something Action Editor does/);
	refused("file:///etc/passwd", /reached at an https address|not an address/);
	refused("npx -y some-server", /no spaces/);
	refused("http://localhost.evil.com:8787/mcp", /Plain http is only for/);
	refused("http://[fd00::1]:8787/mcp", /Plain http is only for|cannot be used/);
});

test("the plugin.json the app writes: the address, tools for the AI, and a key only when asked for", () => {
	const plain = toolServerManifest({ address: "https://mcp.deepwiki.com/mcp" });
	assert.ok(plain.ok);
	const { manifest } = plain;
	assert.match(manifest.id, /^toolserver\.u[0-9a-z]{7}\.deepwiki$/);
	assert.ok(isToolServerId(manifest.id));
	assert.ok(!isToolServerId("com.example.hello"));
	assert.equal(manifest.name, "mcp.deepwiki.com");
	assert.equal(manifest.author, "mcp.deepwiki.com");
	assert.equal(manifest.main, undefined);
	assert.deepEqual(manifest.permissions, ["network:mcp.deepwiki.com", "director.tools"]);
	assert.deepEqual(manifest.secrets, []);
	assert.deepEqual(manifest.contributes.mcpServers, [{ url: "https://mcp.deepwiki.com/mcp" }]);

	const keyed = toolServerManifest({ address: "local:8787/mcp", name: "  My   sample ", needsKey: true });
	assert.ok(keyed.ok);
	assert.match(keyed.manifest.id, /^toolserver\.u[0-9a-z]{7}\.local$/);
	assert.equal(keyed.manifest.name, "My sample");
	assert.deepEqual(keyed.manifest.permissions, ["network:local:8787", "director.tools", "secrets"]);
	assert.deepEqual(keyed.manifest.secrets, [{ name: "key", label: "Key", sendTo: ["local:8787"] }]);
	assert.deepEqual(keyed.manifest.contributes.mcpServers, [{ url: "http://127.0.0.1:8787/mcp", secret: "key" }]);

	const lan = toolServerManifest({ address: "lan:192.168.1.20:8000/mcp" });
	assert.ok(lan.ok);
	assert.match(lan.manifest.id, /\.lan$/);
	assert.deepEqual(lan.manifest.permissions, ["network:lan:192.168.1.20:8000", "director.tools"]);

	// The same address is the same entry; another path or another port is another.
	const again = toolServerManifest({ address: "mcp.deepwiki.com/mcp", name: "Another name" });
	assert.ok(again.ok);
	assert.equal(again.manifest.id, manifest.id);
	const other = toolServerManifest({ address: "https://mcp.deepwiki.com/sse" });
	assert.ok(other.ok);
	assert.notEqual(other.manifest.id, manifest.id);
	assert.ok(manifest.id.startsWith(TOOL_SERVER_ID_PREFIX));

	// What is refused as an address is refused here, in the same words.
	const bad = toolServerManifest({ address: "http://mcp.example.com/mcp" });
	assert.ok(!bad.ok && /Plain http is only for/.test(bad.error));
	const reserved = toolServerManifest({ address: "local:50001/mcp" }, [50001]);
	assert.ok(!reserved.ok && /Port 50001/.test(reserved.error));
	const longName = toolServerManifest({ address: "local:8787/mcp", name: "n".repeat(500) });
	assert.ok(!longName.ok && /name is longer/.test(longName.error));
	const badName = toolServerManifest({ address: "local:8787/mcp", name: 7 });
	assert.ok(!badName.ok && /name must be text/.test(badName.error));
});

test("the app's list: added switched off, on only through the prompt's answer, never added twice", () => {
	const made = toolServerManifest({ address: "local:8787/mcp", needsKey: true });
	assert.ok(made.ok);
	const { manifest } = made;
	let rows: PluginRow[] = [];
	assert.equal(installRefusal(rows, { id: manifest.id, version: manifest.version, source: "tool-server" }), null);
	const added = installRow(rows, { manifest, source: "tool-server", dir: "/x/plugins/toolserver/1.0.0", hash: "a".repeat(64), now: "2026-12-01T00:00:00.000Z" });
	assert.ok(added.ok);
	rows = added.rows;
	assert.equal(added.row.enabled, false);
	assert.deepEqual(added.row.grants, []);
	assert.equal(added.row.source, "tool-server");
	// It survives the file.
	const read = parseRegistry(serializeRegistry(rows));
	assert.equal(read[0]?.source, "tool-server");
	assert.equal(read[0]?.enabled, false);
	// The same address again.
	assert.equal(installRefusal(rows, { id: manifest.id, version: manifest.version, source: "tool-server" }), "That tool server is already added.");
	// Switching on records what was approved, tied to the entry's hash.
	const on = enableRow(rows, manifest.id, { manifest, hash: "a".repeat(64) });
	assert.ok(on.ok);
	assert.equal(on.row.enabled, true);
	assert.deepEqual(on.row.grants, ["network:local:8787", "director.tools", "secrets"]);
});

test("the prompt says it is a tool server at an address, lists the address as a permission, in every language", () => {
	const made = toolServerManifest({ address: "https://mcp.deepwiki.com/mcp", needsKey: true, name: "DeepWiki" });
	assert.ok(made.ok);
	for (const locale of LOCALES) {
		const messages = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "i18n", "messages", locale, "plugins.json"), "utf8"));
		const prompt = pluginPromptText(locale, {
			name: made.manifest.name,
			author: made.manifest.author,
			version: made.manifest.version,
			folder: false,
			server: made.manifest.contributes.mcpServers?.[0]?.url ?? null,
			filesChanged: false,
			asks: permissionsToApprove({ grants: [] }, made.manifest),
		});
		assert.equal(prompt.message, messages.prompt.serverTitle.replace("{name}", "DeepWiki"), locale);
		assert.ok(prompt.detail.includes(messages.prompt.serverByline.replace("{url}", "https://mcp.deepwiki.com/mcp")), locale);
		assert.ok(prompt.detail.includes(messages.prompt.serverFooter), locale);
		assert.ok(!prompt.detail.includes(messages.prompt.footer), locale);
		// The address is a network permission, in the wording every plugin's has.
		assert.ok(prompt.detail.includes("mcp.deepwiki.com"), locale);
		assert.ok(!/\{[a-z]+\}/.test(`${prompt.message}\n${prompt.detail}`), `${locale}: a placeholder was left unfilled`);
		for (const key of ["serverTitle", "serverByline", "serverFooter"]) {
			if (locale !== "en") assert.notEqual(messages.prompt[key], JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "i18n", "messages", "en", "plugins.json"), "utf8")).prompt[key], `${locale}.${key} is translated`);
		}
		const key = secretPromptText(locale, { name: "DeepWiki", label: "Key", sendTo: ["mcp.deepwiki.com"], replaces: false, server: true });
		assert.equal(key.asks, messages.secretPrompt.asksServer.replace("{name}", "DeepWiki"), locale);
		assert.ok(key.note.includes("mcp.deepwiki.com"), locale);
	}
});

test("every language has every tool server string the tab uses", () => {
	const read = (locale: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "i18n", "messages", locale, "plugins.json"), "utf8"));
	const keys = (value: unknown, prefix = ""): string[] =>
		value && typeof value === "object" ? Object.entries(value).flatMap(([key, inner]) => keys(inner, prefix ? `${prefix}.${key}` : key)) : [prefix];
	const english = keys(read("en"));
	for (const wanted of ["addServer", "serverBadge", "serverStatus.needsKey", "serverDialog.addressHint", "removeDialog.bodyServer", "aiTools.reasons.perServer", "aiTools.reasons.total", "aiTools.reasons.size", "aiTools.whoseServer"]) {
		assert.ok(english.includes(wanted), wanted);
	}
	const placeholders = (text: string) => (text.match(/\{[a-z]+\}/g) ?? []).sort().join(",");
	const at = (tree: unknown, key: string) => key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], tree) as string;
	for (const locale of LOCALES) {
		const tree = read(locale);
		assert.deepEqual(keys(tree), english, locale);
		for (const key of english) assert.equal(placeholders(at(tree, key)), placeholders(at(read("en"), key)), `${locale}.${key}`);
	}
});
