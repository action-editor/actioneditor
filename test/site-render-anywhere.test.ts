/**
 * "Require every clip to render anywhere": the owner's setting
 * (`pluginRenderAnywhere`, lib/site/settings.ts), what the site manifest says
 * of it (`plugins.renderAnywhere`, lib/site/manifest.ts) and how the editor
 * reads that back (lib/desktop/plugin-allow.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRenderAnywhereFromManifest, renderAnywhereSentence } from "../lib/desktop/plugin-allow";
import { buildSiteManifest, SITE_MANIFEST_VERSION } from "../lib/site/manifest";
import { devSiteSettingsOverride, parseSiteSetting, SITE_SETTING_DEFAULTS, SITE_SETTING_NAMES, siteSettingsFromRows } from "../lib/site/settings";

const SITE = "https://clips.example";

test("the setting is a boolean, off until the owner switches it on", () => {
	assert.equal(SITE_SETTING_DEFAULTS.pluginRenderAnywhere, false);
	assert.ok(SITE_SETTING_NAMES.includes("pluginRenderAnywhere"));
	assert.equal(parseSiteSetting("pluginRenderAnywhere", true), true);
	assert.equal(parseSiteSetting("pluginRenderAnywhere", false), false);
	for (const bad of ["yes", "true", 1, 0, null, undefined, {}]) assert.equal(parseSiteSetting("pluginRenderAnywhere", bad), undefined, `${JSON.stringify(bad)} is not a choice`);
});

test("stored rows and the development override carry it", () => {
	assert.equal(siteSettingsFromRows([{ key: "pluginRenderAnywhere", value: true }]).pluginRenderAnywhere, true);
	assert.equal(siteSettingsFromRows([{ key: "pluginRenderAnywhere", value: "on" }]).pluginRenderAnywhere, false, "a value that is not a boolean leaves the default");
	assert.equal(siteSettingsFromRows([]).pluginRenderAnywhere, false);
	const base = { ...SITE_SETTING_DEFAULTS, listedSites: [] };
	assert.equal(devSiteSettingsOverride(base, { AE_DEV_SITE_SETTINGS: JSON.stringify({ pluginRenderAnywhere: true }) }).pluginRenderAnywhere, true);
});

test("the site manifest states it, and the editor reads it back", () => {
	const off = buildSiteManifest({ origin: SITE, env: {}, settings: SITE_SETTING_DEFAULTS, payments: [] });
	assert.equal(off.plugins.renderAnywhere, false);
	assert.equal(off.manifestVersion, SITE_MANIFEST_VERSION);
	assert.equal(SITE_MANIFEST_VERSION, 1, "an added field does not change the version the desktop app checks");
	const on = buildSiteManifest({ origin: SITE, env: {}, settings: { ...SITE_SETTING_DEFAULTS, pluginRenderAnywhere: true }, payments: [] });
	assert.equal(on.plugins.renderAnywhere, true);
	assert.equal(pluginRenderAnywhereFromManifest(JSON.stringify(on)), true);
	assert.equal(pluginRenderAnywhereFromManifest(JSON.stringify(off)), false);
});

test("a manifest that does not say leaves the last answer", () => {
	assert.equal(pluginRenderAnywhereFromManifest(JSON.stringify({ plugins: { allow: "any" } })), null, "a site from before the setting");
	assert.equal(pluginRenderAnywhereFromManifest(JSON.stringify({ plugins: { renderAnywhere: "yes" } })), null);
	assert.equal(pluginRenderAnywhereFromManifest(JSON.stringify({ plugins: { renderAnywhere: 1 } })), null);
	assert.equal(pluginRenderAnywhereFromManifest(JSON.stringify({})), null);
	assert.equal(pluginRenderAnywhereFromManifest("null"), null);
	assert.equal(pluginRenderAnywhereFromManifest("<html>"), null);
});

test("the refusal names the site and the reason", () => {
	assert.equal(renderAnywhereSentence("clips.example"), "clips.example requires every clip to render anywhere, so plugins cannot draw clips here.");
});
