/**
 * The site's design: the
 * setting, the CSS variables public pages read, and the contrast checks.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GUEST_LANDING_CSS } from "../components/guest-editor/guest-landing-css";
import { HeaderLogo, SiteLookContext } from "../components/pages/site-look";
import { buildAvatarInviteEmail } from "../lib/avatar/invites";
import { standaloneSiteColors } from "../lib/site/standalone-design";
import { STANDALONE_DARK, STANDALONE_LIGHT, setStandaloneSiteColors, standaloneColors, standaloneCss, standaloneEmailButton } from "../lib/theme/standalone-page";
import { homepageIdentity, homepageSite } from "../lib/pages/homepage-identity";
import {
	BUILT_IN_COLORS,
	cleanPictureUrl,
	contrast,
	DESIGN_VARS,
	designColors,
	designCss,
	designIsEmpty,
	designProblems,
	NO_DESIGN,
	normalizeHex,
	READABLE,
	type SiteDesign,
	sanitizeSiteDesign,
	textOn,
} from "../lib/site/design";
import { accentScale, appDesignCss, brandColors, scaleReads, siteDesignCss } from "../lib/site/design-scale";
import { BUNDLED_FONTS, cleanFontUrl, cleanGoogleFamily, fontFileUrl, fontsCss, googleFontUrl, sanitizeSiteFonts } from "../lib/site/design-fonts";
import { fontFormatOf } from "../lib/site/design-font-files";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { STANDALONE_MARKETING } from "../lib/theme/standalone-page";

const design = (colors: Partial<SiteDesign["colors"]>, fonts: Partial<SiteDesign["fonts"]> = {}): SiteDesign => ({ colors: { ...NO_DESIGN.colors, ...colors }, fonts: { ...NO_DESIGN.fonts, ...fonts }, logo: null, sharePicture: null, icons: null });

test("colour codes: three or six digits, any case, else nothing", () => {
	assert.equal(normalizeHex("#ABC"), "#aabbcc");
	assert.equal(normalizeHex(" #12AbEf "), "#12abef");
	assert.equal(normalizeHex("12abef"), null);
	assert.equal(normalizeHex("red"), null);
	assert.equal(normalizeHex("#12345"), null);
	assert.equal(normalizeHex(7), null);
});

test("sanitize keeps good colours and drops the rest", () => {
	const d = sanitizeSiteDesign({ colors: { accent: "#F00", page: "blue", nope: "#000000" }, extra: 1 });
	assert.ok(d);
	assert.equal(d.colors.accent, "#ff0000");
	assert.equal(d.colors.page, null);
	assert.equal((d.colors as Record<string, unknown>).nope, undefined);
	assert.equal(sanitizeSiteDesign("x"), undefined);
	assert.equal(sanitizeSiteDesign([]), undefined);
	assert.ok(designIsEmpty(sanitizeSiteDesign({})));
});

test("nothing set: no CSS, so pages look as they always did", () => {
	assert.equal(designCss(null), "");
	assert.equal(designCss(design({})), "");
	assert.equal(SITE_SETTING_DEFAULTS.design, null);
});

test("the public stylesheet reads every colour as a variable with the built-in value behind it", () => {
	for (const [, [variable, fallback]] of Object.entries(DESIGN_VARS)) {
		if (variable === "--ae-surface-raised" || variable === "--ae-border-strong" || variable === "--ae-on-accent") continue;
		assert.ok(GUEST_LANDING_CSS.includes(`var(${variable},${fallback})`), `${variable} is used`);
	}
	assert.ok(GUEST_LANDING_CSS.includes("var(--ae-font,"), "body font variable");
	assert.ok(GUEST_LANDING_CSS.includes("var(--ae-heading-font,"), "heading font variable");
	// The built-in colours are the ones the pages always had.
	assert.equal(BUILT_IN_COLORS.accent, STANDALONE_MARKETING.solid);
	assert.equal(BUILT_IN_COLORS.text, STANDALONE_LIGHT.text);
	assert.equal(BUILT_IN_COLORS.page, STANDALONE_LIGHT.page);
});

test("an accent brings readable button text, a hover and a readable link", () => {
	const yellow = designColors(design({ accent: "#ffd400" }));
	assert.equal(yellow.onAccent, "#000000");
	assert.ok(yellow.link && contrast(yellow.link, BUILT_IN_COLORS.page) >= READABLE, "a pale accent's links are darkened to read");
	const navy = designColors(design({ accent: "#1e2a78" }));
	assert.equal(navy.onAccent, "#ffffff");
	assert.equal(navy.link, "#1e2a78", "an accent that already reads is the link colour as it is");
	assert.ok(navy.accentHover && navy.accentHover !== "#1e2a78");
	const css = designCss(design({ accent: "#1e2a78" }));
	assert.match(css, /^:root\{/);
	assert.ok(css.includes("--ae-accent:#1e2a78"));
	assert.ok(!css.includes("--ae-page:"), "only what is set or follows from it");
});

test("hard-to-read pairs are listed as warnings, and the setting still keeps them", () => {
	assert.equal(textOn("#ffffff"), "#000000");
	const bad = design({ text: "#cccccc" });
	const problems = designProblems(bad);
	assert.ok(problems.some((p) => p.message === "Text on the page background"));
	assert.deepEqual(parseSiteSetting("design", bad), bad, "the owner's choice: a warning, not a refusal");
	const good = design({ text: "#111111", page: "#fffdf5" });
	assert.deepEqual(designProblems(good), []);
	assert.deepEqual(parseSiteSetting("design", good), good);
	assert.equal(parseSiteSetting("design", null), null);
	assert.equal(parseSiteSetting("design", design({})), null, "an empty design is the built-in look");
	assert.deepEqual(parseSiteSetting("designSetAside", good), good);
});

test("the built-in look has no problems", () => {
	assert.deepEqual(designProblems(design({ ...BUILT_IN_COLORS })), []);
});

// ---- Stage 2: the app's accent and brand ----


test("the built-in blue comes back from its own step 9", () => {
	const light = accentScale("#0090ff", "light").solid;
	const blue = ["#fbfdff", "#f4faff", "#e6f4fe", "#d5efff", "#c2e5ff", "#acd8fc", "#8ec8f6", "#5eb1ef", "#0090ff", "#0588f0", "#0d74ce", "#113264"];
	for (let i = 0; i < 12; i++) assert.ok(contrast(light[i], blue[i]) < 1.15, `step ${i + 1}: ${light[i]} near ${blue[i]}`);
});

test("any accent keeps its text steps readable, light and dark", () => {
	for (const accent of ["#0090ff", "#e5484d", "#ffd400", "#30a46c", "#8e4ec6", "#111111", "#f5f5f5", "#00ffff"]) {
		for (const tone of ["light", "dark"] as const) {
			const scale = accentScale(accent, tone);
			assert.equal(scale.solid.length, 12);
			assert.equal(scale.alpha.length, 12);
			assert.equal(scale.solid[8], accent, "step 9 is the chosen colour");
			assert.ok(scaleReads(scale), `${accent} ${tone}: steps 11 and 12 read on step 2`);
			for (const c of scale.solid) assert.match(c, /^#[0-9a-f]{6}$/);
			for (const c of scale.alpha) assert.match(c, /^#[0-9a-f]{6}([0-9a-f]{2})?$/);
		}
	}
});

test("brand: text on it reads, and its text form reads on the page", () => {
	for (const brand of ["#15803d", "#ffd400", "#1e2a78"]) {
		for (const tone of ["light", "dark"] as const) {
			const b = brandColors(brand, tone);
			assert.ok(contrast(b.contrast, b.brand) >= 4.5 || contrast(b.contrast, b.brand) >= contrast(b.contrast === "#ffffff" ? "#000000" : "#ffffff", b.brand));
			assert.ok(contrast(b.text, tone === "light" ? "#ffffff" : "#111111") >= READABLE, `${brand} ${tone} text`);
		}
	}
});

test("the app's CSS: light first, dark last, only what is set", () => {
	assert.equal(appDesignCss({ accent: null, brand: null }), "");
	const css = appDesignCss({ accent: "#e5484d", brand: null });
	assert.ok(css.indexOf(":root,.light") < css.indexOf(".dark,.dark-theme"));
	assert.ok(css.includes("--accent-9:#e5484d"));
	assert.ok(css.includes("--accent-a12:"));
	assert.ok(!css.includes("--brand"));
	assert.ok(appDesignCss({ accent: null, brand: "#15803d" }).includes("--brand-contrast:#ffffff"));
	assert.equal(siteDesignCss(null), "");
	assert.equal(siteDesignCss(design({})), "");
	const both = siteDesignCss(design({ accent: "#e5484d", page: "#fffdf5" }));
	assert.ok(both.includes("--ae-page:#fffdf5") && both.includes("--accent-9:#e5484d"));
});

// ---- Stage 3: fonts ----

test("every bundled font is a file on this site", () => {
	for (const f of BUNDLED_FONTS) assert.ok(existsSync(`public/fonts/${f.id}.woff2`), f.id);
});

test("font choices: known bundled ids and clean Google names only", () => {
	assert.deepEqual(sanitizeSiteFonts({ body: { source: "bundled", id: "lora" } }), { body: { source: "bundled", id: "lora" }, heading: null });
	assert.deepEqual(sanitizeSiteFonts({ body: { source: "bundled", id: "comic" } }).body, null);
	assert.deepEqual(sanitizeSiteFonts({ heading: { source: "google", family: "  Playfair   Display ", weights: "wght@400;700" } }).heading, {
		source: "google",
		family: "Playfair Display",
		weights: "wght@400;700",
	});
	assert.equal(sanitizeSiteFonts({ body: { source: "google", family: 'x");@import url(evil' } }).body, null);
	assert.equal(sanitizeSiteFonts({ body: { source: "google", family: "Lora", weights: "wght@1;2;3" } }).body?.source, "google", "unknown weights fall back to regular");
	assert.equal(cleanGoogleFamily("Noto Sans JP"), "Noto Sans JP");
	assert.equal(cleanGoogleFamily(""), null);
	assert.equal(googleFontUrl("Playfair Display", "wght@400;700"), "https://fonts.googleapis.com/css2?family=Playfair+Display:wght@400;700&display=swap");
	assert.equal(googleFontUrl("Lora", ""), "https://fonts.googleapis.com/css2?family=Lora&display=swap");
});

test("font CSS: Google first, then the site's own files, then the variables", () => {
	assert.equal(fontsCss(null), "");
	assert.equal(fontsCss({ body: null, heading: null }), "");
	const css = fontsCss({ body: { source: "bundled", id: "inter" }, heading: { source: "google", family: "Playfair Display", weights: "wght@100..900" } });
	assert.ok(css.startsWith('@import url("https://fonts.googleapis.com/css2?family=Playfair+Display:wght@100..900&display=swap");'));
	assert.ok(css.includes('@font-face{font-family:"ae-inter";src:url(/fonts/inter.woff2) format("woff2")'));
	assert.ok(css.includes('--ae-font:"ae-inter",sans-serif'));
	assert.ok(css.includes('--ae-heading-font:"Playfair Display",sans-serif'));
	const all = siteDesignCss(design({ accent: "#1e2a78" }, { heading: { source: "google", family: "Lora", weights: "" } }));
	assert.ok(all.startsWith("@import"), "the import leads the whole design stylesheet");
	assert.ok(all.includes("--accent-9:#1e2a78"));
});

test("a design with only fonts is kept; fonts alone are not the built-in look", () => {
	const fontsOnly = design({}, { body: { source: "bundled", id: "dm-sans" } });
	assert.ok(!designIsEmpty(fontsOnly));
	assert.deepEqual(parseSiteSetting("design", fontsOnly), fontsOnly);
});

test("own font files: our address or https elsewhere, nothing that breaks out of url()", () => {
	assert.equal(fontFileUrl("0123456789abcdef"), "/api/site/font/0123456789abcdef");
	assert.equal(cleanFontUrl("/api/site/font/0123456789abcdef"), "/api/site/font/0123456789abcdef");
	assert.equal(cleanFontUrl("https://cdn.example.com/brand.woff2"), "https://cdn.example.com/brand.woff2");
	assert.equal(cleanFontUrl("http://cdn.example.com/brand.woff2"), null);
	assert.equal(cleanFontUrl('https://x.com/a.woff2");}body{x:url("y'), null);
	assert.equal(cleanFontUrl("/api/site/font/../../etc"), null);
	const fonts = sanitizeSiteFonts({ body: { source: "file", family: "Brand Sans", url: "https://cdn.example.com/brand.woff2" }, heading: { source: "file", family: "Brand Sans", url: "https://cdn.example.com/brand.woff2" } });
	assert.equal(fonts.body?.source, "file");
	const css = fontsCss(fonts);
	assert.equal(css.split("@font-face").length - 1, 1, "the same file for body and headings loads once");
	assert.ok(css.includes('src:url("https://cdn.example.com/brand.woff2")'));
	assert.equal(sanitizeSiteFonts({ body: { source: "file", family: "x", url: "javascript:alert(1)" } }).body, null);
});

test("an uploaded font is known by its first bytes", () => {
	const b = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
	assert.equal(fontFormatOf(b("wOF2xxxx")), "woff2");
	assert.equal(fontFormatOf(b("wOFFxxxx")), "woff");
	assert.equal(fontFormatOf(b("OTTOxxxx")), "opentype");
	assert.equal(fontFormatOf(new Uint8Array([0, 1, 0, 0, 9])), "truetype");
	assert.equal(fontFormatOf(b("<svg")), null);
	assert.equal(fontFormatOf(b("PK")), null);
});

// ---- Stage 4: logo, share picture, icons ----


test("pictures: https or a path on this site, nothing that breaks out of an attribute", () => {
	assert.equal(cleanPictureUrl("https://assets.cdn.filesafe.space/loc/media/logo.png"), "https://assets.cdn.filesafe.space/loc/media/logo.png");
	assert.equal(cleanPictureUrl("/landing/og.jpg"), "/landing/og.jpg");
	assert.equal(cleanPictureUrl("//evil.example/x.png"), null);
	assert.equal(cleanPictureUrl("javascript:alert(1)"), null);
	assert.equal(cleanPictureUrl('https://x.com/a.png" onerror="x'), null);
	const d = sanitizeSiteDesign({ logo: "https://x.com/l.png", sharePicture: "/s.jpg", icons: { png32: "/a.png", png180: "/b.png", png192: "/c.png", png512: "/d.png" } });
	assert.ok(d && d.logo === "https://x.com/l.png" && d.sharePicture === "/s.jpg" && d.icons?.png512 === "/d.png");
	assert.equal(sanitizeSiteDesign({ icons: { png32: "/a.png" } })?.icons, null, "all four sizes or none");
	assert.ok(!designIsEmpty(sanitizeSiteDesign({ logo: "/l.png" })), "a logo alone is a design");
});

test("share picture: the page's own, else the site's, else actioneditor.com's own on its host only", () => {
	const own = homepageSite({ host: "example.org", origin: "https://example.org", name: "Example", editorHref: null, sharePicture: "/site-share.jpg" });
	assert.equal(homepageIdentity(own, { title: "", description: "", image: "" }).image?.url, "https://example.org/site-share.jpg");
	assert.equal(homepageIdentity(own, { title: "", description: "", image: "https://cdn.example.org/page.jpg" }).image?.url, "https://cdn.example.org/page.jpg");
	const none = homepageSite({ host: "example.org", origin: "https://example.org", name: "Example", editorHref: null });
	assert.equal(homepageIdentity(none, { title: "", description: "", image: "" }).image, null);
	const ae = homepageSite({ host: "www.actioneditor.com", origin: null, name: "x", editorHref: null });
	assert.match(homepageIdentity(ae, { title: "", description: "", image: "" }).image?.url ?? "", /landing\/og\.jpg$/);
});

test("a header without a logo shows the site's logo, else its name", () => {
	const draw = (logo: string | null, own = "") =>
		renderToStaticMarkup(createElement(SiteLookContext.Provider, { value: { logo } }, createElement(HeaderLogo, { logo: own, alt: "Example", homeHref: "/" })));
	assert.match(draw(null), /<span class="ael-name">Example<\/span>/);
	assert.match(draw("https://x.com/site.png"), /<img class="ael-logo" src="https:\/\/x.com\/site.png" alt="Example"/);
	assert.match(draw("https://x.com/site.png", "https://x.com/own.png"), /src="https:\/\/x.com\/own.png"/, "the header's own logo wins");
	assert.match(draw(null), /<a href="\/" aria-label="Example">/);
});

// ---- Pages written as HTML strings, and emails ----


test("sign-in result pages and emails take the site's colours, and keep the built-in ones without a design", () => {
	setStandaloneSiteColors(() => null);
	assert.deepEqual(standaloneColors("light"), STANDALONE_LIGHT);
	const plainInvite = buildAvatarInviteEmail({ to: "a@example.test", ownerEmail: null, avatarName: null, url: "https://example.test/i" });

	const d = design({ accent: "#e11d48", page: "#fffbeb", text: "#1c1917" });
	setStandaloneSiteColors(() => standaloneSiteColors(d));
	try {
		const light = standaloneColors("light");
		assert.equal(light.accent, "#e11d48");
		assert.equal(light.page, "#fffbeb");
		assert.equal(light.text, "#1c1917");
		assert.equal(light.onAccent, textOn("#e11d48"));
		const dark = standaloneColors("dark");
		assert.equal(dark.page, STANDALONE_DARK.page, "dark pages keep their own background");
		assert.notEqual(dark.accent, STANDALONE_DARK.accent, "and take the accent");
		assert.ok(contrast(dark.accent, dark.onAccent) >= 4.5, "text on the dark accent reads");
		assert.ok(standaloneCss("light").includes("#e11d48"), "the stylesheet those pages print carries it");
		assert.deepEqual(standaloneEmailButton(), { background: "#e11d48", text: textOn("#e11d48") });
		const invite = buildAvatarInviteEmail({ to: "a@example.test", ownerEmail: null, avatarName: null, url: "https://example.test/i" });
		assert.match(invite.html, /background:#e11d48/);
		assert.ok(!plainInvite.html.includes("#e11d48"));
		assert.ok(!invite.html.includes("#fffbeb"), "an email keeps the email app's own background");
	} finally {
		setStandaloneSiteColors(() => null);
	}
	assert.equal(standaloneSiteColors(design({})), null);
});

test("the sign-in screen's indigo gives way to a saved accent only", () => {
	const css = appDesignCss({ accent: "#0f766e", brand: null });
	assert.match(css, /--site-accent-9:#0f766e/);
	assert.match(css, /--site-accent-contrast:#(000000|ffffff)/);
	assert.equal(appDesignCss({ accent: null, brand: "#15803d" }).includes("--site-accent"), false, "without an accent the screen keeps its indigo");
});
