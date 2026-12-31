import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	DEFAULT_SITE_ORIGIN,
	looksLikeActionEditorSite,
	savedSiteOrigin,
	siteLabel,
	siteOriginFrom,
} from "../lib/desktop/site-choice";

test("a typed address becomes an https origin", () => {
	assert.equal(siteOriginFrom("actioneditor.vibepreview.app"), "https://actioneditor.vibepreview.app");
	assert.equal(siteOriginFrom("  https://Example.com/login?next=/app "), "https://example.com");
	assert.equal(siteOriginFrom("example.com/"), "https://example.com");
	assert.equal(siteOriginFrom("https://example.com:8443"), "https://example.com:8443");
});

test("anything that is not an https web address is refused", () => {
	for (const bad of ["", "   ", "http://example.com", "localhost", "https://localhost", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@example.com", "exa mple.com", 42, null]) {
		assert.equal(siteOriginFrom(bad), null, String(bad));
	}
});

test("the saved choice is read back, or ignored when broken", () => {
	assert.equal(savedSiteOrigin({ site: "https://actioneditor.vibepreview.app" }), "https://actioneditor.vibepreview.app");
	assert.equal(savedSiteOrigin({ site: "http://x.example" }), null);
	assert.equal(savedSiteOrigin("https://x.example"), null);
	assert.equal(savedSiteOrigin(null), null);
});

test("an Action Editor install is told apart by its descriptor", () => {
	const origin = "https://actioneditor.vibepreview.app";
	assert.equal(looksLikeActionEditorSite({ manifestVersion: 1, api: origin, name: "Action Editor" }, origin), true);
	assert.equal(looksLikeActionEditorSite({ manifestVersion: 1, api: "https://other.example" }, origin), false);
	assert.equal(looksLikeActionEditorSite({ manifestVersion: 2, api: origin }, origin), false);
	assert.equal(looksLikeActionEditorSite([], origin), false);
	assert.equal(looksLikeActionEditorSite(null, origin), false);
});

test("the default is Action Editor's own site, shown by host", () => {
	assert.equal(DEFAULT_SITE_ORIGIN, "https://www.actioneditor.com");
	assert.equal(siteLabel(DEFAULT_SITE_ORIGIN), "www.actioneditor.com");
	// An app built for another site carries that site: an installed app has no such variable around it.
	const build = readFileSync(new URL("../scripts/desktop/build-main.mjs", import.meta.url), "utf8");
	assert.match(build, /"process\.env\.AE_DESKTOP_DEFAULT_SITE": JSON\.stringify\(process\.env\.AE_DESKTOP_DEFAULT_SITE \?\? ""\)/);
});
