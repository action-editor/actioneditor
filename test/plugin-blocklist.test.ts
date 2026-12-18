/**
 * The block list (lib/desktop/plugin-blocklist.ts
 * D29): reading the file, and deciding whether a plugin or a tool server is
 * on it. Also the file the site serves, public/desktop/plugin-blocklist.json.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	EMPTY_PLUGIN_BLOCKLIST,
	isPluginBlockSentence,
	normalizeBlockAddress,
	PLUGIN_BLOCK_REASON_MAX,
	PLUGIN_BLOCKLIST_MAX_BYTES,
	PLUGIN_BLOCKLIST_MAX_ENTRIES,
	PLUGIN_BLOCKLIST_PATH,
	type PluginBlocklist,
	parsePluginBlocklist,
	pluginBlockEntry,
	pluginBlockSentence,
	pluginBlocklistUrl,
	serializePluginBlocklist,
} from "../lib/desktop/plugin-blocklist";
import { PLUGIN_STATUS_TEXT } from "../lib/desktop/plugin-status-text";
import { toolServerManifest } from "../lib/desktop/tool-server-entry";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function list(blocked: unknown[]): PluginBlocklist {
	const parsed = parsePluginBlocklist(JSON.stringify({ version: 1, updated: "2026-12-02", blocked }));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	return parsed.list;
}

test("the file the site serves is a block list, at the address the app asks for", () => {
	const file = path.join(import.meta.dirname, "..", "public", ...PLUGIN_BLOCKLIST_PATH.split("/").filter(Boolean));
	const parsed = parsePluginBlocklist(fs.readFileSync(file, "utf8"));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	// Every entry written there survives reading: none is silently dropped for a typo.
	const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { blocked: unknown[] };
	assert.equal(parsed.list.blocked.length, raw.blocked.length);
	for (const entry of parsed.list.blocked) assert.ok(entry.reason, "every entry on the site says why");
	assert.equal(pluginBlocklistUrl("https://www.actioneditor.com"), "https://www.actioneditor.com/desktop/plugin-blocklist.json");
});

test("a text that is not the list is refused whole, so the list from last time stays", () => {
	for (const bad of ["", "not json", "[]", "null", '"x"', "{}", '{"version":2,"blocked":[]}', '{"version":1}', '{"version":1,"blocked":{}}', "<html>Not found</html>"]) {
		assert.equal(parsePluginBlocklist(bad).ok, false, bad);
	}
	assert.equal(parsePluginBlocklist(`{"version":1,"blocked":[],"pad":"${"x".repeat(PLUGIN_BLOCKLIST_MAX_BYTES)}"}`).ok, false);
	assert.equal(parsePluginBlocklist(JSON.stringify({ version: 1, blocked: new Array(PLUGIN_BLOCKLIST_MAX_ENTRIES + 1).fill({ id: "com.example.x" }) })).ok, false);
	assert.equal(parsePluginBlocklist(undefined as unknown as string).ok, false);
	// An empty list is a list: it unblocks.
	const empty = parsePluginBlocklist('{"version":1,"blocked":[]}');
	assert.ok(empty.ok && empty.list.blocked.length === 0);
});

test("inside a good file, an entry that makes no sense is left out and the rest stand", () => {
	const parsed = list([
		{ id: "com.example.bad", reason: "It sends project files away." },
		{ reason: "names nothing" },
		{ id: "Not An Id", reason: "x" },
		{ hash: "abc", reason: "too short" },
		{ address: "ftp://files.example.com/x", reason: "not a web address" },
		"a string",
		null,
		{ hash: HASH_A.toUpperCase(), reason: 7 },
		{ id: "COM.Example.Upper", address: "MCP.Bad.Example", reason: `  ${"r".repeat(PLUGIN_BLOCK_REASON_MAX + 50)}  ` },
	]);
	assert.deepEqual(
		parsed.blocked.map((entry) => [entry.id, entry.hash, entry.address]),
		[
			["com.example.bad", undefined, undefined],
			[undefined, HASH_A, undefined],
			["com.example.upper", undefined, "mcp.bad.example"],
		],
	);
	assert.equal(parsed.blocked[1].reason, "");
	assert.equal(parsed.blocked[2].reason.length, PLUGIN_BLOCK_REASON_MAX);
	// What is remembered on disk reads back the same.
	assert.deepEqual(parsePluginBlocklist(serializePluginBlocklist(parsed)), { ok: true, list: parsed });
});

test("a plugin is matched by its id or by the hash of its files, and by nothing else", () => {
	const blocked = list([
		{ id: "com.example.bad", reason: "by id" },
		{ hash: HASH_A, reason: "by hash" },
	]);
	assert.equal(pluginBlockEntry(blocked, { id: "com.example.bad", hashes: [HASH_B] })?.reason, "by id");
	assert.equal(pluginBlockEntry(blocked, { id: "com.example.fine", hashes: [HASH_A] })?.reason, "by hash");
	// The hash approved before and the hash of the files now are both held against the list.
	assert.equal(pluginBlockEntry(blocked, { id: "com.example.fine", hashes: [HASH_B, HASH_A] })?.reason, "by hash");
	assert.equal(pluginBlockEntry(blocked, { id: "com.example.fine", hashes: [HASH_B, undefined, null] }), null);
	// Not a prefix, not a parent, not a look-alike.
	assert.equal(pluginBlockEntry(blocked, { id: "com.example.bad2" }), null);
	assert.equal(pluginBlockEntry(blocked, { id: "com.example" }), null);
	assert.equal(pluginBlockEntry(blocked, { id: "com.example.bad.child" }), null);
	assert.equal(pluginBlockEntry(blocked, { id: "com.example.fine", hashes: ["not a hash"] }), null);
	assert.equal(pluginBlockEntry(EMPTY_PLUGIN_BLOCKLIST, { id: "com.example.bad", hashes: [HASH_A] }), null);
	assert.equal(pluginBlockEntry(null, { id: "com.example.bad" }), null);
});

test("a tool server is matched by its id, its host or its whole address", () => {
	const made = toolServerManifest({ address: "https://mcp.bad.example/v1/mcp" });
	assert.ok(made.ok);
	const url = made.manifest.contributes.mcpServers?.[0]?.url ?? "";
	const subject = { id: made.manifest.id, addresses: [url] };

	assert.equal(pluginBlockEntry(list([{ id: made.manifest.id, reason: "by id" }]), subject)?.reason, "by id");
	assert.equal(pluginBlockEntry(list([{ address: "mcp.bad.example", reason: "by host" }]), subject)?.reason, "by host");
	assert.equal(pluginBlockEntry(list([{ address: "MCP.BAD.EXAMPLE.", reason: "by host" }]), subject)?.reason, "by host");
	assert.equal(pluginBlockEntry(list([{ address: "https://mcp.bad.example/v1/mcp/", reason: "by address" }]), subject)?.reason, "by address");
	assert.equal(pluginBlockEntry(list([{ address: "https://MCP.bad.example/v1/mcp?x=1#y", reason: "by address" }]), subject)?.reason, "by address");
	assert.equal(pluginBlockEntry(list([{ address: "mcp.bad.example:443", reason: "by host and port" }]), subject)?.reason, "by host and port");

	// Another path, another port, another scheme, a parent or a child host: not this server.
	for (const other of ["https://mcp.bad.example/v2/mcp", "http://mcp.bad.example/v1/mcp", "bad.example", "x.mcp.bad.example", "mcp.bad.example:8443", "mcp.bad.example.evil.test"]) {
		assert.equal(pluginBlockEntry(list([{ address: other, reason: "x" }]), subject), null, other);
	}
	// A plugin with code has no address to match: an address entry never blocks it.
	assert.equal(pluginBlockEntry(list([{ address: "mcp.bad.example", reason: "x" }]), { id: "com.example.plugin", hashes: [HASH_A] }), null);

	// A program on this computer, as the app writes its address.
	const local = toolServerManifest({ address: "local:8787/mcp" });
	assert.ok(local.ok);
	const localUrl = local.manifest.contributes.mcpServers?.[0]?.url ?? "";
	assert.equal(pluginBlockEntry(list([{ address: "127.0.0.1:8787", reason: "local" }]), { id: local.manifest.id, addresses: [localUrl] })?.reason, "local");
	assert.equal(pluginBlockEntry(list([{ address: "127.0.0.1:8788", reason: "local" }]), { id: local.manifest.id, addresses: [localUrl] }), null);
});

test("addresses are compared in one spelling", () => {
	assert.deepEqual(normalizeBlockAddress("https://Example.COM/a/b/?q=1#f"), { kind: "url", value: "https://example.com/a/b" });
	assert.deepEqual(normalizeBlockAddress("http://127.0.0.1:8787/mcp"), { kind: "url", value: "http://127.0.0.1:8787/mcp" });
	assert.deepEqual(normalizeBlockAddress("Example.com"), { kind: "host", value: "example.com" });
	assert.deepEqual(normalizeBlockAddress("example.com:8443"), { kind: "host", value: "example.com:8443" });
	for (const bad of ["", " ", "has space.com", "ftp://x.example/", "://", "*", "*.example.com", "exa mple", 7, null, "a/b"]) assert.equal(normalizeBlockAddress(bad), null, String(bad));
});

test("the sentence a blocked row carries, and how it is known again", () => {
	const entry = { id: "com.example.bad", reason: "It sends project files away." };
	assert.equal(pluginBlockSentence(entry, false), "Action Editor has blocked this plugin. It sends project files away.");
	assert.equal(pluginBlockSentence({ ...entry, reason: "" }, true), "Action Editor has blocked this tool server.");
	assert.ok(isPluginBlockSentence(pluginBlockSentence(entry, false)));
	assert.ok(isPluginBlockSentence(pluginBlockSentence(entry, true)));
	assert.equal(isPluginBlockSentence("Its files changed since you approved it."), false);
	assert.equal(isPluginBlockSentence(null), false);
	// The refusals the app gives for "Switch on" are known to the table the tab translates from.
	assert.ok(isPluginBlockSentence(PLUGIN_STATUS_TEXT.blockedPluginRefused));
	assert.ok(isPluginBlockSentence(PLUGIN_STATUS_TEXT.blockedServerRefused));
});

test("the test switch reads the list from this computer only", () => {
	const site = "https://www.actioneditor.com";
	assert.equal(pluginBlocklistUrl(site, "http://127.0.0.1:9911/list.json"), "http://127.0.0.1:9911/list.json");
	for (const other of ["https://evil.example/list.json", "http://localhost:9911/x", "http://192.168.1.5/x", "file:///etc/passwd", "nonsense", ""]) {
		assert.equal(pluginBlocklistUrl(site, other), `${site}/desktop/plugin-blocklist.json`, other);
	}
});
