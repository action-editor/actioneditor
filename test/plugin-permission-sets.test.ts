/**
 * The lists of plugin permissions a place that is not the desktop app may
 * give (lib/desktop/plugin-permission-sets.ts): every name is a real manifest
 * permission, and a cloud render gives the drawing permissions only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isPluginAccountPermission } from "../lib/desktop/plugin-account";
import { isPluginPermission, PLUGIN_FIXED_PERMISSIONS } from "../lib/desktop/plugin-manifest";
import {
	BROWSER_PLUGIN_PERMISSIONS,
	CLOUD_RENDER_PLUGIN_PERMISSIONS,
	cloudRenderCanDraw,
	cloudRenderGrants,
	DRAWING_PLUGIN_PERMISSIONS,
	drawingGrants,
} from "../lib/desktop/plugin-permission-sets";
import { PLUGIN_METHODS, pluginCallSpec } from "../packages/actioneditor-editor/services/plugins/call-table";

const LISTS: Record<string, readonly string[]> = {
	BROWSER_PLUGIN_PERMISSIONS,
	DRAWING_PLUGIN_PERMISSIONS,
	CLOUD_RENDER_PLUGIN_PERMISSIONS,
};

test("every name in every list is a real manifest permission, listed once", () => {
	for (const [name, list] of Object.entries(LISTS)) {
		assert.ok(list.length > 0, `${name} is empty`);
		assert.equal(new Set(list).size, list.length, `${name} names a permission twice`);
		for (const permission of list) {
			assert.ok((PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes(permission), `${name}: "${permission}" is not in PLUGIN_FIXED_PERMISSIONS`);
			assert.ok(isPluginPermission(permission), `${name}: "${permission}" is not a permission a manifest may ask for`);
		}
	}
});

test("the cloud render list is the drawing permissions and nothing that reaches out", () => {
	assert.deepEqual([...CLOUD_RENDER_PLUGIN_PERMISSIONS].sort(), ["clips.kinds", "editor.presets"]);
	// What a cloud render must never give, by family. A new permission lands in one of these unless it only draws.
	const never = (permission: string) =>
		isPluginAccountPermission(permission) ||
		permission.startsWith("network:") ||
		permission.startsWith("ui.") ||
		permission.startsWith("project.") ||
		permission.startsWith("media.") ||
		["secrets", "llm.local", "ai.backend", "director.tools", "export.receive"].includes(permission);
	for (const permission of CLOUD_RENDER_PLUGIN_PERMISSIONS) assert.equal(never(permission), false, `${permission} must not be given in a cloud render`);
	// Every fixed permission is either one a cloud render gives or one it must never give: none is undecided.
	for (const permission of PLUGIN_FIXED_PERMISSIONS) {
		const given = (CLOUD_RENDER_PLUGIN_PERMISSIONS as readonly string[]).includes(permission);
		assert.notEqual(given, never(permission), `${permission}: decide whether a cloud render gives it (lib/desktop/plugin-permission-sets.ts)`);
	}
	// A cloud render gives no more than a browser page could.
	for (const permission of CLOUD_RENDER_PLUGIN_PERMISSIONS) assert.ok(BROWSER_PLUGIN_PERMISSIONS.includes(permission));
});

test("the calls a cloud render's grants open are the drawing ones only", () => {
	const opened = PLUGIN_METHODS.filter((call) => {
		const needs = pluginCallSpec(call).permission;
		return needs !== null && (CLOUD_RENDER_PLUGIN_PERMISSIONS as readonly string[]).includes(needs);
	});
	assert.deepEqual(opened, ["clips.onRender"], "editor.presets opens no call; clips.kinds opens the one that draws");
});

test("the filter: a plugin gets what it declared of the list, and nothing else it declared", () => {
	assert.deepEqual(cloudRenderGrants(["clips.kinds"]), ["clips.kinds"]);
	assert.deepEqual(cloudRenderGrants(["editor.presets", "clips.kinds"]), ["clips.kinds", "editor.presets"]);
	assert.deepEqual(
		cloudRenderGrants(["project.read", "project.write", "media.read", "media.import", "network:api.example.com", "network:local:8080", "secrets", "llm.local", "ai.backend", "director.tools", "ui.panel", "ui.builtins", "export.receive", "account.files.read", "account.files.write", "account.credits", "account.post", "clips.kinds"]),
		["clips.kinds"],
	);
	// Not declared, not given: the filter never adds.
	assert.deepEqual(cloudRenderGrants(["project.read", "ui.panel"]), []);
	assert.deepEqual(cloudRenderGrants([]), []);
	assert.deepEqual(cloudRenderGrants(["editor.presets"]), ["editor.presets"]);
	// Something that is not a permission at all is not passed through.
	assert.deepEqual(cloudRenderGrants(["clips.kinds ", "CLIPS.KINDS", "clips.kinds.extra", "*"]), []);
	assert.equal(cloudRenderCanDraw(["clips.kinds", "network:api.example.com"]), true);
	assert.equal(cloudRenderCanDraw(["editor.presets"]), false, "a plugin that only adds data has no page to run in a cloud render");
	assert.equal(cloudRenderCanDraw([]), false);
	assert.deepEqual(drawingGrants(["ui.panel", "editor.presets"]), ["editor.presets"]);
});

test("the browser list keeps ai.backend, keys and the local model out", () => {
	for (const permission of ["ai.backend", "secrets", "llm.local"]) assert.ok(!(BROWSER_PLUGIN_PERMISSIONS as readonly string[]).includes(permission), permission);
	// The account family is added by a site's own editor, never listed here.
	for (const permission of BROWSER_PLUGIN_PERMISSIONS) assert.equal(isPluginAccountPermission(permission), false);
});

test("the lists are read from this one file: no second copy in the code that uses them", () => {
	const browser = readFileSync(new URL("../lib/desktop/browser-plugins.ts", import.meta.url), "utf8");
	assert.match(browser, /new Set\(BROWSER_PLUGIN_PERMISSIONS\)/);
	assert.match(browser, /cloudRenderGrants\(row\.manifest\.permissions\)/, "a cloud render's grants come from the filter");
	assert.match(browser, /return drawingGrants\(permissions\)/, "a player's too");
	// No grant is written out as a literal list where plugins are switched on.
	assert.ok(!/grants:\s*\[\s*"/.test(browser), "browser-plugins.ts writes a list of grants by hand");
	assert.ok(!/new Set\(\["project\.read"/.test(browser), "browser-plugins.ts has its own copy of the browser list");
});

test("a cloud render page: nothing is added or switched on by hand, and a plugin keeps nothing", () => {
	const browser = readFileSync(new URL("../lib/desktop/browser-plugins.ts", import.meta.url), "utf8");
	const bridge = browser.slice(browser.indexOf("export function browserPlugins()"));
	for (const call of ["add", "addFolder", "enable", "storageSet", "storageDelete"]) {
		const at = bridge.indexOf(`\t\t${call}: async`);
		assert.ok(at > 0, `${call} was found`);
		assert.match(bridge.slice(at, at + 420), /cloudRenderPluginsPage\(\)/, `${call} asks whether this is a cloud render page`);
	}
	assert.match(bridge, /addDropped: async \(file: File\) => \(cloudRenderPluginsPage\(\) \?/);
	assert.match(bridge, /storageGet: async \(id, key\): Promise<DesktopPluginStorageGet> => pluginStorageGet\(cloudRenderPluginsPage\(\) \? Object\.create\(null\)/);
	assert.match(bridge, /browserPluginsOnSite\(\) && !cloudRenderPluginsPage\(\) \? \{ directory: siteDirectory/, "the directory is not installed from by hand there");
	// The install made for a cloud render checks the file against the approval, and is the only caller that narrows.
	const approved = browser.slice(browser.indexOf("async function installApprovedVersion"));
	assert.match(approved, /pluginDownloadPath\(plugin\.id, plugin\.version\)/, "fetched from this site's own directory route, for the approved version");
	assert.match(approved, /if \(digest !== plugin\.sha256\) return/, "the file must be the approved one");
	assert.match(approved, /named\.manifest\.id !== plugin\.id \|\| named\.manifest\.version !== plugin\.version/);
	assert.equal(browser.split(", true);").length - 1, 1, "one call installs for a cloud render");
});
