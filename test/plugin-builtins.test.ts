/**
 * Hiding and replacing built-in parts of the editor (`ui.builtins`,
 * docs/PLUGINS.md section 3): what the manifest validator accepts and
 * refuses, and which parts a plugin hides at a given moment
 * (`pluginHiddenParts`).
 *
 * Run: pnpm exec tsx test/plugin-builtins.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isPluginBuiltinPart,
	PLUGIN_BUILTIN_PART,
	PLUGIN_BUILTINS_PERMISSION,
	PLUGIN_FIXED_PERMISSIONS,
	PLUGIN_MAX_HIDES,
	PLUGIN_UNHIDEABLE_PARTS,
	type PluginContributes,
	parsePluginManifest,
	pluginBuiltinParts,
	pluginHiddenParts,
} from "../lib/desktop/plugin-manifest";
import { pluginPermissionText } from "../lib/desktop/plugin-permission-text";

function manifest(permissions: string[], contributes: Record<string, unknown>): Record<string, unknown> {
	return { id: "com.example.tidy", name: "Tidy", version: "1.0.0", apiVersion: 1, author: "Example Co", main: "index.html", permissions, contributes };
}

function accepted(permissions: string[], contributes: Record<string, unknown>): PluginContributes {
	const parsed = parsePluginManifest(manifest(permissions, contributes));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	return parsed.manifest.contributes;
}

function refused(permissions: string[], contributes: Record<string, unknown>, sentence: RegExp): void {
	const parsed = parsePluginManifest(manifest(permissions, contributes));
	assert.ok(!parsed.ok, `should be refused: ${JSON.stringify(contributes)}`);
	assert.match(parsed.error, sentence);
}

test("ui.builtins is a permission with a sentence of its own", () => {
	assert.equal(PLUGIN_BUILTINS_PERMISSION, "ui.builtins");
	assert.ok((PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes("ui.builtins"));
	assert.deepEqual(pluginPermissionText("ui.builtins"), { key: "uiBuiltins", values: {} });
	// Asking for it and using it for nothing is allowed.
	accepted(["ui.builtins"], {});
});

test("a part id is a family, a dot and a short name", () => {
	for (const part of ["panel.history", "rail.training", "settings.shortcuts", "panel.a", "rail.AiModels", "settings.api-keys", `panel.a${"b".repeat(31)}`]) {
		assert.ok(isPluginBuiltinPart(part), part);
	}
	for (const part of ["history", "panel.", "panel.1st", "panel.-x", "toolbar.export", "Panel.history", "panel.his_tory", "panel.a.b", " panel.history", "panel.history ", `panel.a${"b".repeat(32)}`, "", 3, null, undefined]) {
		assert.ok(!isPluginBuiltinPart(part), String(part));
	}
	assert.equal(String(PLUGIN_BUILTIN_PART), String(/^(panel|rail|settings)\.[a-zA-Z][a-zA-Z0-9-]{0,31}$/));
});

test("hides: accepted with ui.builtins, unknown but well-formed ids included", () => {
	const contributes = accepted(["ui.builtins"], { hides: ["panel.history", "rail.training", "settings.shortcuts", "panel.not-in-this-editor"] });
	assert.deepEqual(contributes.hides, ["panel.history", "rail.training", "settings.shortcuts", "panel.not-in-this-editor"]);
	// Up to the limit, and an empty list needs nothing.
	assert.equal(PLUGIN_MAX_HIDES, 16);
	accepted(["ui.builtins"], { hides: Array.from({ length: PLUGIN_MAX_HIDES }, (_, i) => `panel.p${i}`) });
	assert.deepEqual(accepted([], { hides: [] }).hides, []);
});

test("hides: refused without the permission, when malformed, twice, too many, or the Plugins tab", () => {
	refused([], { hides: ["panel.history"] }, /has not asked for the "ui\.builtins" permission/);
	refused(["ui.panel"], { hides: ["panel.history"] }, /has not asked for the "ui\.builtins" permission/);
	refused(["ui.builtins"], { hides: "panel.history" }, /must be a list/);
	refused(["ui.builtins"], { hides: ["toolbar.export"] }, /is not a part of the editor a plugin can hide/);
	refused(["ui.builtins"], { hides: ["panel"] }, /is not a part of the editor a plugin can hide/);
	refused(["ui.builtins"], { hides: [{ id: "panel.history" }] }, /is not a part of the editor a plugin can hide/);
	refused(["ui.builtins"], { hides: ["panel.history", "panel.history"] }, /listed twice/);
	refused(["ui.builtins"], { hides: Array.from({ length: PLUGIN_MAX_HIDES + 1 }, (_, i) => `panel.p${i}`) }, /more than 16 entries/);
	assert.deepEqual(PLUGIN_UNHIDEABLE_PARTS, ["settings.plugins"]);
	refused(["ui.builtins"], { hides: ["settings.plugins"] }, /cannot hide settings\.plugins/);
});

test("panel.replaces: one side panel, with both ui.panel and ui.builtins", () => {
	const contributes = accepted(["ui.panel", "ui.builtins"], { panel: { label: "History", replaces: "panel.history" } });
	assert.deepEqual(contributes.panel, { label: "History", replaces: "panel.history" });
	// A panel without it is as before, and has no `replaces` key.
	assert.deepEqual(accepted(["ui.panel"], { panel: { label: "History" } }).panel, { label: "History" });

	refused(["ui.panel"], { panel: { label: "History", replaces: "panel.history" } }, /has not asked for the "ui\.builtins" permission/);
	refused(["ui.builtins"], { panel: { label: "History", replaces: "panel.history" } }, /has not asked for the "ui\.panel" permission/);
	// Only the panel family, and one id, not a list.
	refused(["ui.panel", "ui.builtins"], { panel: { label: "History", replaces: "rail.training" } }, /The panel cannot replace "rail\.training"/);
	refused(["ui.panel", "ui.builtins"], { panel: { label: "History", replaces: "settings.general" } }, /The panel cannot replace/);
	refused(["ui.panel", "ui.builtins"], { panel: { label: "History", replaces: ["panel.history"] } }, /The panel cannot replace/);
	refused(["ui.panel", "ui.builtins"], { panel: { label: "History", replaces: "history" } }, /The panel cannot replace/);
	refused(["ui.panel", "ui.builtins"], { panel: { label: "History", replaces: "" } }, /The panel cannot replace/);
});

test("a tool server cannot hide anything or ask for ui.builtins", () => {
	const server = (permissions: string[], contributes: Record<string, unknown>) =>
		parsePluginManifest({ id: "com.example.tools", name: "Tools", version: "1.0.0", apiVersion: 1, author: "Example Co", permissions, contributes });
	const hides = server(["network:mcp.example.com", "ui.builtins"], { mcpServers: [{ url: "https://mcp.example.com/mcp" }], hides: ["panel.history"] });
	assert.ok(!hides.ok && /cannot hide parts of the editor/.test(hides.error), JSON.stringify(hides));
	const asks = server(["network:mcp.example.com", "ui.builtins"], { mcpServers: [{ url: "https://mcp.example.com/mcp" }] });
	assert.ok(!asks.ok && /cannot use the "ui\.builtins" permission/.test(asks.error), JSON.stringify(asks));
});

const BOTH: PluginContributes = { panel: { label: "History", replaces: "panel.history" }, hides: ["rail.training", "settings.shortcuts"] };

test("pluginHiddenParts: hides count while the plugin is on, not blocked and holds the grant", () => {
	const on = { enabled: true, grants: ["ui.panel", "ui.builtins"], contributes: BOTH };
	assert.deepEqual(pluginHiddenParts(on, false), ["rail.training", "settings.shortcuts"]);
	assert.deepEqual(pluginHiddenParts({ ...on, enabled: false }, false), []);
	assert.deepEqual(pluginHiddenParts({ ...on, enabled: false }, true), []);
	assert.deepEqual(pluginHiddenParts({ ...on, blocked: { reason: "" } }, true), []);
	// The manifest asks, the person took it back (or never gave it).
	assert.deepEqual(pluginHiddenParts({ ...on, grants: ["ui.panel"] }, true), []);
	assert.deepEqual(pluginHiddenParts({ ...on, grants: [] }, true), []);
	// Nothing declared, or no contributes at all.
	assert.deepEqual(pluginHiddenParts({ enabled: true, grants: ["ui.builtins"], contributes: {} }, true), []);
	assert.deepEqual(pluginHiddenParts({ enabled: true, grants: ["ui.builtins"] }, true), []);
	assert.deepEqual(pluginHiddenParts({ enabled: true, grants: ["ui.builtins"], contributes: null }, true), []);
});

test("pluginHiddenParts: panel.replaces counts only while that plugin's panel is open", () => {
	const on = { enabled: true, grants: ["ui.panel", "ui.builtins"], contributes: BOTH };
	assert.deepEqual(pluginHiddenParts(on, true).sort(), ["panel.history", "rail.training", "settings.shortcuts"]);
	assert.ok(!pluginHiddenParts(on, false).includes("panel.history"), "closing the panel brings the built-in one back");
	// Without the panel grant its panel cannot be open: the built-in one stays, the plain hides hold.
	assert.deepEqual(pluginHiddenParts({ ...on, grants: ["ui.builtins"] }, true), ["rail.training", "settings.shortcuts"]);
	// The same part named both ways is listed once.
	const twice = { ...on, contributes: { panel: { label: "x", replaces: "panel.history" }, hides: ["panel.history"] } };
	assert.deepEqual(pluginHiddenParts(twice, true), ["panel.history"]);
	assert.deepEqual(pluginHiddenParts(twice, false), ["panel.history"]);
});

test("pluginHiddenParts: a list that did not come through the validator cannot hide the Plugins tab or a malformed part", () => {
	const info = {
		enabled: true,
		grants: ["ui.panel", "ui.builtins"],
		contributes: { hides: ["settings.plugins", "toolbar.export", "rail.training"], panel: { label: "x", replaces: "rail.training" } },
	};
	assert.deepEqual(pluginHiddenParts(info, true), ["rail.training"]);
	assert.deepEqual(pluginHiddenParts({ ...info, contributes: { panel: { label: "x", replaces: "settings.general" } } }, true), []);
});

test("pluginBuiltinParts: what a row in Settings → Plugins names, on or off", () => {
	assert.deepEqual(pluginBuiltinParts(BOTH), { hides: ["rail.training", "settings.shortcuts"], replaces: "panel.history" });
	assert.deepEqual(pluginBuiltinParts({}), { hides: [], replaces: null });
	assert.deepEqual(pluginBuiltinParts(undefined), { hides: [], replaces: null });
});
