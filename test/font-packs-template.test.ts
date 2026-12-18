/**
 * A registered font travels in the template (lib/template/converter.ts,
 * lib/fonts/font-packs.ts).
 *
 * A font pack is known to the page that registered it. The render boxes and
 * ShotStack load what the template's `timeline.fonts` lists and nothing else,
 * so a title set in a pack's family drew in a fallback face everywhere but in
 * that page. The save now lists the https file of every registered family the
 * edit names, in ShotStack's own `{ src }` shape, and the list is the
 * template's from then on: a save where no pack is registered (the server)
 * keeps it as it is.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
	_resetFontPacksForTests,
	fontBlockedByRenderAnywhere,
	fontRendersAnywhere,
	isKnownFontFamily,
	isSafeFontFamilyName,
	offeredFontCategories,
	fontCategories,
	registerFontPack,
	registeredFamiliesNamedIn,
} from "../lib/fonts/font-packs";
import { brandGuideFontFamilies, mergeBrandGuide, parseBrandGuide, parseBrandGuidePatch } from "../lib/pipeline/brand-guide";
import { resolveLook } from "../lib/image/to-template/brand";
import { parsePageTheme, themeFromBrandGuide } from "../lib/theme/page-theme";
import { openReelToShotstack, type ShotstackEdit, shotstackToOpenReel } from "../lib/template/converter";

const HTTPS = "https://cdn.acme.test/fonts/AcmeSans.woff2";
const brand = {
	id: "acme/brand",
	name: "Acme",
	fonts: [
		{ family: "Acme Sans", src: HTTPS },
		{ family: "Acme Local", src: "/fonts/AcmeLocal.woff2" },
		{ family: "Acme Unused", src: "https://cdn.acme.test/fonts/AcmeUnused.woff2" },
	],
};

const quiet = { onClipNotice: () => {} };

const edit = (families: string[], fonts?: Array<{ src: string }>): ShotstackEdit =>
	({
		timeline: {
			...(fonts ? { fonts } : {}),
			tracks: families.map((family) => ({
				clips: [
					{
						asset: { type: "text", text: "Hello", font: { family, size: 48, color: "#ffffff" } },
						start: 0,
						length: 3,
					},
				],
			})),
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 }, fps: 30 },
	}) as unknown as ShotstackEdit;

test("a save lists the https file of each registered font the edit names, as ShotStack's { src }", () => {
	_resetFontPacksForTests();
	registerFontPack(brand);
	const project = shotstackToOpenReel(edit(["Acme Sans", "Acme Local", "Inter"]), quiet);
	assert.equal(project._shotstack?.fonts, undefined, "the template brought no fonts");

	const saved = openReelToShotstack(project, quiet);
	assert.deepEqual(saved.timeline.fonts, [{ src: HTTPS }], "only the https file, and no field ShotStack does not take");
	assert.equal(fontRendersAnywhere("Acme Sans", saved.timeline.fonts), true);
	assert.equal(fontRendersAnywhere("Acme Local", saved.timeline.fonts), false, "a file only this page can read");
	assert.equal(fontRendersAnywhere("Acme Sans", project._shotstack?.fonts), false, "not before the save listed it");

	// Reopened, the list is the template's own, and the next save does not add it twice.
	const reopened = shotstackToOpenReel(saved, quiet);
	assert.deepEqual(reopened._shotstack?.fonts, [{ src: HTTPS }]);
	const again = openReelToShotstack(reopened, quiet);
	assert.deepEqual(again.timeline.fonts, [{ src: HTTPS }]);

	// Where no pack is registered (the server, another page) the list is kept as it is.
	_resetFontPacksForTests();
	const elsewhere = openReelToShotstack(shotstackToOpenReel(saved, quiet), quiet);
	assert.deepEqual(elsewhere.timeline.fonts, [{ src: HTTPS }]);
	assert.equal(fontRendersAnywhere("Acme Sans", elsewhere.timeline.fonts), false, "a page without the pack cannot say whose file it is");
});

test("a template's own fonts are kept, and a template with none and no registered font gets no list", () => {
	_resetFontPacksForTests();
	const own = [{ src: "https://cdn.other.test/Other.ttf" }];
	assert.equal(openReelToShotstack(shotstackToOpenReel(edit(["Inter"]), quiet), quiet).timeline.fonts, undefined);
	assert.deepEqual(openReelToShotstack(shotstackToOpenReel(edit(["Inter"], own), quiet), quiet).timeline.fonts, own);
	assert.deepEqual(openReelToShotstack(shotstackToOpenReel(edit(["Inter"], []), quiet), quiet).timeline.fonts, [], "an empty list stays a list");

	registerFontPack(brand);
	assert.deepEqual(
		openReelToShotstack(shotstackToOpenReel(edit(["Acme Sans"], own), quiet), quiet).timeline.fonts,
		[...own, { src: HTTPS }],
	);
	assert.equal(
		openReelToShotstack(shotstackToOpenReel(edit(["Acme Local"]), quiet), quiet).timeline.fonts,
		undefined,
		"a font no other renderer can fetch is not listed",
	);
});

test("the families a template names are found without serializing it when no pack is registered", () => {
	_resetFontPacksForTests();
	let asked = 0;
	const text = () => {
		asked += 1;
		return JSON.stringify({ font: { family: "acme sans" }, src: "<text font-family='Acme Unused'>" });
	};
	assert.deepEqual(registeredFamiliesNamedIn(text), []);
	assert.equal(asked, 0);
	registerFontPack(brand);
	assert.deepEqual(registeredFamiliesNamedIn(text), ["Acme Sans", "Acme Unused"]);
});

test("the render-anywhere rule leaves a font no other renderer can fetch out of the pickers", () => {
	_resetFontPacksForTests();
	registerFontPack(brand);
	const on = { required: true };
	assert.equal(fontBlockedByRenderAnywhere("Acme Local", null, on), true);
	assert.equal(fontBlockedByRenderAnywhere("Acme Local", null, { required: false }), false);
	assert.equal(fontBlockedByRenderAnywhere("Acme Local", null, null), false);
	assert.equal(fontBlockedByRenderAnywhere("Acme Sans", null, on), false, "its https file is listed at the save");
	assert.equal(fontBlockedByRenderAnywhere("Inter", null, on), false);
	assert.equal(fontBlockedByRenderAnywhere("Nobody Has This", null, on), false, "not a pack's font, not this rule's");
	assert.equal(
		fontBlockedByRenderAnywhere("Acme Local", [{ family: "Acme Local", src: "https://cdn.acme.test/AcmeLocal.ttf" }], on),
		false,
		"the template brings a file for it",
	);

	const all = fontCategories();
	assert.deepEqual(all.Acme, ["Acme Sans", "Acme Local", "Acme Unused"]);
	assert.equal(offeredFontCategories(all, null, { required: false }), all);
	assert.equal(offeredFontCategories(all, null, null), all);
	const offered = offeredFontCategories(all, null, on);
	assert.deepEqual(offered.Acme, ["Acme Sans", "Acme Unused"]);
	assert.deepEqual(offered.Popular, all.Popular);

	_resetFontPacksForTests();
	registerFontPack({ id: "acme/local", name: "Local only", fonts: [{ family: "Acme Local", src: "blob:https://x/1" }] });
	assert.equal("Local only" in offeredFontCategories(fontCategories(), null, on), false, "an emptied category is dropped");
	_resetFontPacksForTests();
	assert.equal(offeredFontCategories(fontCategories(), null, on), fontCategories());
});

test("validators take a registered or vouched-for family, and never a string for its shape", () => {
	_resetFontPacksForTests();
	for (const name of ["Acme Sans", "Press Start 2P", "Noto-Sans_JP", "Żółw 字体"]) assert.equal(isSafeFontFamilyName(name), true, name);
	for (const name of ["", " Acme", "Acme  Sans", 'Acme"', "a;b", "x{}", "a/b", "<b>", "a\\b", "url(x)", "A".repeat(65), "a,b", "a'b"]) {
		assert.equal(isSafeFontFamilyName(name), false, name);
	}

	const raw = { fonts: { heading: { family: "Acme Sans", size: 40 }, body: { family: "Inter" } } };
	// No pack here (a server): refused as before, the rest of the role kept.
	assert.deepEqual(parseBrandGuide(raw).fonts, { heading: { size: 40 }, body: { family: "Inter" } });
	assert.equal(isKnownFontFamily("Acme Sans"), false);
	// The caller vouches for it.
	assert.equal(parseBrandGuide(raw, { knownFonts: ["Acme Sans"] }).fonts?.heading?.family, "Acme Sans");
	assert.equal(parseBrandGuidePatch(raw, { knownFonts: ["Acme Sans"] }).fonts?.heading?.family, "Acme Sans");
	assert.deepEqual(brandGuideFontFamilies(raw), ["Acme Sans", "Inter"]);
	assert.equal(parseBrandGuide(raw, { knownFonts: brandGuideFontFamilies(raw) }).fonts?.heading?.family, "Acme Sans");
	// A vouched-for name that is not a plain family name is still refused.
	const bad = { fonts: { heading: { family: "x'; background:url(//evil)" } } };
	assert.deepEqual(brandGuideFontFamilies(bad), []);
	assert.equal(parseBrandGuide(bad, { knownFonts: ["x'; background:url(//evil)"] }).fonts, undefined);

	// The page that registered the pack knows it with no help.
	registerFontPack(brand);
	assert.equal(parseBrandGuide(raw).fonts?.heading?.family, "Acme Sans");
	assert.equal(isKnownFontFamily("acme sans"), false, "spelled as registered, like the catalogue");
	assert.equal(resolveLook({ fontHint: "serif", fieldColor: "#000000", accentColor: "#ffffff" } as never, { headingFont: "Acme Sans", bodyFont: "Nope" }).headingFont, "Acme Sans");
	_resetFontPacksForTests();
	const look = resolveLook({ fontHint: "serif", fieldColor: "#000000", accentColor: "#ffffff" } as never, { headingFont: "Acme Sans", bodyFont: "Nope" });
	assert.deepEqual([look.headingFont, look.bodyFont], ["Playfair Display", "Lora"]);
	assert.equal(
		resolveLook({ fontHint: "serif", fieldColor: "#000000", accentColor: "#ffffff" } as never, { headingFont: "Acme Sans" }, { knownFonts: ["Acme Sans"] }).headingFont,
		"Acme Sans",
	);

	// A family accepted at parse survives a merge where no pack is registered.
	const base = parseBrandGuide(raw, { knownFonts: ["Acme Sans"] });
	const merged = mergeBrandGuide(base, parseBrandGuidePatch({ fonts: { heading: { size: 52 } } }));
	assert.deepEqual(merged.fonts?.heading, { family: "Acme Sans", size: 52 });
});

test("a public page keeps to the catalogue: it loads its fonts from Google alone", () => {
	_resetFontPacksForTests();
	registerFontPack(brand);
	const theme = themeFromBrandGuide({ fonts: { heading: { family: "Acme Sans" }, body: { family: "Lora" } } });
	assert.equal(theme.headingFont, "Inter", "a pack's family falls back to the page's default");
	assert.equal(theme.bodyFont, "Lora");
	assert.equal(parsePageTheme({ headingFont: "Acme Sans" }).ok, false);
	_resetFontPacksForTests();
});
