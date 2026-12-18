/**
 * Font packs (lib/fonts/font-packs.ts): registered families join the picker's
 * categories under their pack, stop being asked of Google, and say honestly
 * whether they render outside this page.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { ALL_FONTS, FONT_CATEGORIES } from "../lib/fonts/categories";
import {
	_resetFontPacksForTests,
	allFonts,
	fontCategories,
	fontRendersAnywhere,
	isFetchableFontUrl,
	listFontPacks,
	listRegisteredFonts,
	onFontPacksChanged,
	registeredFont,
	registeredFontIsPortable,
	registerFontPack,
	templateFontsWithRegistered,
	unregisterFontPack,
} from "../lib/fonts/font-packs";
import { ensureRegisteredFont, ensureRenderFonts, isWebFont, webFontStylesheetUrl } from "../lib/fonts/web-fonts";

const brand = {
	id: "acme/brand",
	name: "Acme Brand",
	fonts: [
		{ family: "Acme Sans", src: "https://cdn.acme.test/fonts/AcmeSans.woff2" },
		{ family: "Acme Local", src: "/fonts/AcmeLocal.woff2" },
	],
};

test("with no pack the picker shows exactly the built-in catalogue", () => {
	_resetFontPacksForTests();
	assert.deepEqual(fontCategories(), FONT_CATEGORIES);
	assert.deepEqual(Object.keys(fontCategories()), Object.keys(FONT_CATEGORIES));
	assert.deepEqual(allFonts(), ALL_FONTS);
	assert.deepEqual(listRegisteredFonts(), []);
});

test("register, list, unregister", () => {
	_resetFontPacksForTests();
	let changes = 0;
	const off = onFontPacksChanged(() => changes++);
	registerFontPack(brand);
	registerFontPack(brand);
	assert.equal(changes, 1);
	assert.deepEqual(listFontPacks(), [brand]);
	assert.deepEqual(listRegisteredFonts(), [
		{ family: "Acme Sans", src: "https://cdn.acme.test/fonts/AcmeSans.woff2", packId: "acme/brand", packName: "Acme Brand" },
		{ family: "Acme Local", src: "/fonts/AcmeLocal.woff2", packId: "acme/brand", packName: "Acme Brand" },
	]);
	assert.equal(registeredFont('"acme sans"')?.family, "Acme Sans");
	assert.throws(() => registerFontPack({ ...brand }), /already registered/);
	assert.throws(() => registerFontPack({ id: "acme/x", name: "X", fonts: [{ family: "Inter", src: "https://x.test/i.ttf" }] }), /built-in/);
	assert.throws(() => registerFontPack({ id: "acme/y", name: "Y", fonts: [{ family: "ACME SANS", src: "https://x.test/a.ttf" }] }), /acme\/brand/);
	assert.throws(() => registerFontPack({ id: "acme/z", name: "Z", fonts: [{ src: "https://x.test/a.ttf" }] }), /family and a src/);
	// A refused pack leaves nothing behind.
	assert.equal(listFontPacks().length, 1);
	assert.equal(unregisterFontPack("acme/brand"), true);
	assert.equal(unregisterFontPack("acme/brand"), false);
	assert.equal(changes, 2);
	assert.deepEqual(listRegisteredFonts(), []);
	assert.equal(registeredFont("Acme Sans"), undefined);
	off();
});

test("registered fonts sit in a category of their own, after the built-in ones", () => {
	_resetFontPacksForTests();
	registerFontPack(brand);
	const categories = fontCategories();
	assert.equal(categories, fontCategories(), "a stable snapshot between changes");
	assert.deepEqual(Object.keys(categories), [...Object.keys(FONT_CATEGORIES), "Acme Brand"]);
	assert.deepEqual(categories["Acme Brand"], ["Acme Sans", "Acme Local"]);
	for (const [name, fonts] of Object.entries(FONT_CATEGORIES)) assert.deepEqual(categories[name], fonts);
	assert.deepEqual(allFonts(), [...ALL_FONTS, "Acme Sans", "Acme Local"]);
	// A pack named like a built-in category does not pour into it.
	registerFontPack({ id: "acme/more", name: "Popular", fonts: [{ family: "Acme Pop", src: "https://cdn.acme.test/p.ttf" }] });
	assert.notEqual(fontCategories(), categories);
	assert.deepEqual(fontCategories().Popular, FONT_CATEGORIES.Popular);
	assert.deepEqual(fontCategories()["Popular (acme/more)"], ["Acme Pop"]);
	unregisterFontPack("acme/more");
	unregisterFontPack("acme/brand");
	assert.deepEqual(fontCategories(), FONT_CATEGORIES);
});

test("a registered family is never asked of Google Fonts", async () => {
	_resetFontPacksForTests();
	assert.equal(isWebFont("Acme Sans"), true);
	registerFontPack(brand);
	assert.equal(isWebFont("Acme Sans"), false);
	assert.equal(
		webFontStylesheetUrl(["Inter", "Acme Sans"]),
		"https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap",
	);
	// No document here: loading reports failure instead of throwing, and the render names the family as missing.
	assert.equal(await ensureRegisteredFont("Acme Sans"), false);
	assert.equal(await ensureRegisteredFont("Nobody"), false);
	const { families, missing } = await ensureRenderFonts({
		textClips: [{ text: "hi", style: { fontFamily: "Acme Sans" } }, { text: "hi", style: { fontFamily: "Arial" } }],
	});
	assert.deepEqual(families, ["Acme Sans", "Arial"]);
	assert.deepEqual(missing, ["Acme Sans"]);
	unregisterFontPack("acme/brand");
});

test("renders anywhere: the catalogue yes; a registered font only once its template carries its https file", () => {
	_resetFontPacksForTests();
	assert.equal(fontRendersAnywhere("Inter"), true);
	assert.equal(fontRendersAnywhere('"playfair display"'), true);
	assert.equal(fontRendersAnywhere("Nobody Has This"), false);
	assert.equal(fontRendersAnywhere(""), false);

	registerFontPack(brand);
	assert.equal(isFetchableFontUrl("https://cdn.acme.test/a.woff2"), true);
	for (const src of ["http://cdn.acme.test/a.woff2", "/fonts/a.woff2", "blob:https://x/1", "data:font/woff2;base64,AA", ""]) {
		assert.equal(isFetchableFontUrl(src), false, src);
	}
	assert.equal(registeredFontIsPortable("Acme Sans"), true);
	assert.equal(registeredFontIsPortable("Acme Local"), false);
	// Known to this page alone until the template lists it.
	assert.equal(fontRendersAnywhere("Acme Sans"), false);
	assert.equal(fontRendersAnywhere("Acme Local"), false);

	const existing = [{ src: "https://cdn.other.test/Other.ttf" }];
	const fonts = templateFontsWithRegistered(existing, ["Acme Sans", "Acme Local", "Inter", "Acme Sans"]);
	assert.deepEqual(fonts, [
		{ src: "https://cdn.other.test/Other.ttf" },
		// ShotStack's own shape: the saved template is posted to it as it is.
		{ src: "https://cdn.acme.test/fonts/AcmeSans.woff2" },
	]);
	assert.equal(templateFontsWithRegistered(fonts, ["Acme Sans"]), fonts, "nothing to add: the same list");
	assert.equal(templateFontsWithRegistered(existing, ["Inter"]), existing);
	assert.equal(fontRendersAnywhere("Acme Sans", fonts), true);
	// ShotStack's own `{ src }` entries count when the file is the registered one.
	assert.equal(fontRendersAnywhere("Acme Sans", [{ src: "https://cdn.acme.test/fonts/AcmeSans.woff2" }]), true);
	assert.equal(fontRendersAnywhere("Acme Local", fonts), false);
	assert.equal(fontRendersAnywhere("Acme Local", [{ family: "Acme Local", src: "/fonts/AcmeLocal.woff2" }]), false);
	// A template's own named https font renders anywhere with no pack at all.
	assert.equal(fontRendersAnywhere("House Font", [{ family: "House Font", src: "https://cdn.x.test/h.ttf" }]), true);
	unregisterFontPack("acme/brand");
	assert.equal(fontRendersAnywhere("Acme Sans"), false);
});
