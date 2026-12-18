/**
 * The host pages (/host/editor, /host/check) are switched on by the
 * hostEditor site setting, not a variable (AI Studio allows only 50).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hostEditorOpen, parseSiteSetting, SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";

test("hostEditor is a boolean setting, off by default", () => {
	assert.equal(SITE_SETTING_DEFAULTS.hostEditor, false);
	assert.equal(parseSiteSetting("hostEditor", true), true);
	assert.equal(parseSiteSetting("hostEditor", "1"), undefined);
});

test("the host pages follow the setting, with no variable", async () => {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [] });
	assert.equal(await hostEditorOpen(), false);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [], hostEditor: true });
	assert.equal(await hostEditorOpen(), true);
	const text = readFileSync(new URL("../lib/site/settings.ts", import.meta.url), "utf8");
	const gate = text.slice(text.indexOf("export async function hostEditorOpen"));
	assert.ok(!/process\.env|NODE_ENV/.test(gate.slice(0, gate.indexOf("\n}"))), "the gate reads no variable");
});

test("no page or manifest reads HOST_EDITOR any more", () => {
	for (const file of ["src/screens/host-surface.ts", "integrations/hosts/manifest.ts"]) {
		const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
		assert.ok(!text.includes("HOST_EDITOR"), file);
		if (file !== "integrations/hosts/manifest.ts") assert.ok(text.includes("hostEditorOpen"), file);
	}
});
