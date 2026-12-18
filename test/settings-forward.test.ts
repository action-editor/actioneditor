/**
 * /app/settings is not a page any more: a person's own settings are in the
 * editor's Settings, the owner's under /admin. The address forwards, and the
 * editor opens Settings at the tab an address asks for.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { settingsForward } from "../lib/account/settings-forward";
import { POSTING_KEYS_PATH } from "../lib/posting/hosted";
import { STORAGE_SETTINGS_PATH } from "../lib/storage/connect-offer";
import { CONNECT_TAB_RETURN } from "../lib/storage/connect-tab";
import { safeReturnPath } from "../lib/storage/connections";
import { settingsAddress, settingsTabFromAddress } from "../packages/actioneditor-editor/editor/settings/settings-address";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
const q = (s: string) => new URLSearchParams(s);
const forward = (s: string) => settingsForward(q(s));

test("/app/settings forwards to the editor's Settings, keeping what a sign-in came back with", () => {
	assert.deepEqual(forward(""), { kind: "redirect", href: "/app/media?settings=general" });
	assert.deepEqual(forward("settings=plan"), { kind: "redirect", href: "/app/media?settings=plan" });
	assert.deepEqual(forward("storage=connected&provider=dropbox"), { kind: "redirect", href: "/app/media?storage=connected&provider=dropbox" });
	assert.deepEqual(forward("posting=returned&connection=c1"), { kind: "redirect", href: "/app/media?posting=returned&connection=c1" });
	assert.deepEqual(forward("fredirect=connected"), { kind: "redirect", href: "/app/media?fredirect=connected" });
	assert.deepEqual(forward("tab=storage"), { kind: "redirect", href: "/app/media?tab=storage&settings=general" });
	// A storage sign-in's own tab stops there: it only reports and closes.
	const ownTab = new URL(`https://site.example${CONNECT_TAB_RETURN}&storage=connected&provider=dropbox`);
	assert.equal(ownTab.pathname, "/app/settings");
	assert.deepEqual(settingsForward(ownTab.searchParams), { kind: "connect-tab" });
	// A sign-in started with no return address still comes back to the forwarder.
	assert.equal(safeReturnPath(null), "/app/settings");
});

test("the editor opens Settings at the tab an address names, or the one a sign-in's result belongs to", () => {
	assert.equal(settingsTabFromAddress(q("")), null);
	assert.equal(settingsTabFromAddress(q("from=guest&project=local_1")), null);
	assert.equal(settingsTabFromAddress(q("settings=storage")), "storage");
	assert.equal(settingsTabFromAddress(q("settings=connections")), "connections");
	assert.equal(settingsTabFromAddress(q("settings=preset-packs")), "preset-packs");
	assert.equal(settingsTabFromAddress(q("settings=experience")), "general");
	assert.equal(settingsTabFromAddress(q("settings=")), "general");
	assert.equal(settingsTabFromAddress(q("storage=error&provider=dropbox")), "storage");
	assert.equal(settingsTabFromAddress(q("posting=returned&connection=c1")), "connections");
	assert.equal(settingsTabFromAddress(q("posting=other")), null);
	assert.equal(settingsTabFromAddress(q("fredirect=connected")), "connections");
	// Every address the links use is one the editor understands.
	for (const [path, tab] of [[POSTING_KEYS_PATH, "connections"], [STORAGE_SETTINGS_PATH, "storage"], [settingsAddress("general"), "general"]] as const) {
		const url = new URL(path, "https://site.example");
		assert.equal(url.pathname, "/app/media");
		assert.equal(settingsTabFromAddress(url.searchParams), tab);
	}
});

test("the route forwards the address, every tab has a panel, and nothing links to the old page as a page", () => {
	for (const path of ["src/routes/workspace/settings/index.tsx"]) {
		const page = read(path);
		assert.match(page, /settingsForward\(/, path);
		assert.match(page, /StorageConnectDone/, path);
		assert.doesNotMatch(page, /LanguageSelect|NewsletterToggle|<StorageConnections|PostingConnections|AiAccountsPanel/, path);
	}
	// /app/media hands its query to the editor, which is how `settings=` arrives.
	assert.match(read("src/routes/workspace/media/index.tsx"), /redirect\(\{ href: `\/app\/media\/editor\/\$\{recent\.id\}\$\{data\.search\}` \}\)/);
	const dialog = read("packages/actioneditor-editor/editor/settings/SettingsDialog.tsx");
	for (const tab of ["general", "storage", "connections", "plan", "ai-models", "api-keys", "gpu-machine", "local-ai", "preset-packs", "plugins"]) {
		assert.match(dialog, new RegExp(`\\{ id: "${tab}", label: `), tab);
		assert.match(dialog, new RegExp(`\\{ id: "${tab}", label: [^\\n]*\\s*render: `), tab);
	}
	const panel = read("packages/actioneditor-editor/editor/settings/ConnectionsPanel.tsx");
	assert.match(panel, /<PostingConnections \/>/);
	assert.match(panel, /<FredirectConnection \/>/);
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const words = JSON.parse(read(`lib/i18n/messages/${lang}/editorSettings.json`)) as { tabs: Record<string, string>; connections: { guest: string } };
		assert.ok(words.tabs.connections && words.connections.guest, lang);
	}
	// The account menu and the social accounts panel open Settings; neither names the old page.
	for (const path of ["packages/actioneditor-editor/editor/AccountHub.tsx", "packages/actioneditor-editor/editor/SocialAccountsPanel.tsx", "lib/mcp/tools/links.ts"]) {
		assert.doesNotMatch(read(path), /\/app\/settings/, path);
	}
});
