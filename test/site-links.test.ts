import assert from "node:assert/strict";
import { cleanSiteLink, DESKTOP_LINK_IDS, SITE_LINK_IDS, SITE_LINK_LABELS, sanitizeSiteLinks, siteLinksFromManifest } from "../lib/site/links";
import { buildSiteManifest } from "../lib/site/manifest";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";

// Only https addresses.
assert.equal(cleanSiteLink(" https://wordpress.org/plugins/action-editor/ "), "https://wordpress.org/plugins/action-editor/");
assert.equal(cleanSiteLink("http://example.com"), null);
assert.equal(cleanSiteLink("javascript:alert(1)"), null);
assert.equal(cleanSiteLink("not a url"), null);
assert.equal(cleanSiteLink(`https://e.com/${"a".repeat(600)}`), null);

// Saving: empty clears, unknown keys drop, one bad address refuses the whole save.
assert.deepEqual(sanitizeSiteLinks({ macArm64: "https://e.com/a.dmg", windows: "", linuxDeb: null, other: "https://x.com" }), {
	macArm64: "https://e.com/a.dmg",
});
assert.equal(sanitizeSiteLinks({ windows: "ftp://e.com/x.exe" }), undefined);
assert.equal(sanitizeSiteLinks([]), undefined);

// The setting: nothing set is null; default null.
assert.equal(SITE_SETTING_DEFAULTS.links, null);
assert.equal(parseSiteSetting("links", {}), null);
assert.equal(parseSiteSetting("links", null), null);
assert.equal(parseSiteSetting("links", { windows: "http://e.com" }), undefined);
assert.deepEqual(parseSiteSetting("links", { hfCpuSpace: "https://huggingface.co/spaces/a/b" }), {
	hfCpuSpace: "https://huggingface.co/spaces/a/b",
});

// Published in the manifest, read back by the editor; a bad entry there is dropped, not fatal.
const settings = { ...SITE_SETTING_DEFAULTS, links: { claudeArtifact: "https://claude.ai/artifact/x" } };
const manifest = buildSiteManifest({ origin: "https://site.example", env: {}, settings, payments: [] });
assert.deepEqual(manifest.links, { claudeArtifact: "https://claude.ai/artifact/x" });
assert.deepEqual(buildSiteManifest({ origin: "https://site.example", env: {}, settings: SITE_SETTING_DEFAULTS, payments: [] }).links, {});
assert.deepEqual(siteLinksFromManifest({ ...manifest.links, windows: "http://bad", nope: "https://x" }), manifest.links);
assert.deepEqual(siteLinksFromManifest(undefined), {});

// Every id has an icon label in each language (toolbar.accountHub.links), and the step for an app that opens another site names the button as the app's sign-in screen does.
for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
	const { default: toolbar } = await import(`../lib/i18n/messages/${lang}/toolbar.json`, { with: { type: "json" } });
	const labels = (toolbar as { accountHub: { links: Record<string, string> } }).accountHub.links;
	for (const id of [...SITE_LINK_IDS, "getTheApp"]) assert.ok(labels[id], `${lang}: toolbar.accountHub.links.${id}`);
	assert.match(labels.appSite, /\{button\}.*\{site\}/, lang);
}
assert.deepEqual(DESKTOP_LINK_IDS, SITE_LINK_IDS.filter((id) => /app/i.test(SITE_LINK_LABELS[id].label)));

console.log("site-links: ok");
