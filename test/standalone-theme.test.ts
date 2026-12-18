import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	STANDALONE_DARK,
	STANDALONE_FONT,
	STANDALONE_LIGHT,
	STANDALONE_MARKETING,
	STANDALONE_MONO,
	type StandaloneColors,
	standaloneCss,
} from "../lib/theme/standalone-page";

/**
 * Pages that cannot load the stylesheet keep a copy of a few theme colours
 * (lib/theme/standalone-page.ts). This fails when a copy stops matching the
 * theme, so the two cannot drift apart unnoticed.
 */

const colors = readFileSync("app/theme/colors.css", "utf8");
const tokens = readFileSync("app/theme/tokens.css", "utf8");

/** The sRGB value of a scale step in the light or dark block of colors.css. */
function step(scale: string, n: number, dark: boolean): string {
	const block = dark ? "\\.dark, \\.dark-theme" : ":root, \\.light, \\.light-theme";
	const match = colors.match(new RegExp(`${block} \\{[^}]*?--${scale}-${n}: (#[0-9a-f]{6});`));
	assert.ok(match, `${scale}-${n} not found in colors.css`);
	return match[1];
}

/** A value from the light or dark block that declares the brand colour in tokens.css. */
function token(name: string, dark: boolean): string {
	const block = dark ? "\\.dark \\{" : ":root,\\s*\\.light \\{";
	const match = tokens.match(new RegExp(`${block}[^}]*?--${name}: (#[0-9a-f]{6});`));
	assert.ok(match, `--${name} not found in tokens.css`);
	return match[1];
}

function expected(dark: boolean): Partial<StandaloneColors> {
	return {
		page: dark ? step("gray", 1, true) : "#ffffff",
		surface: step("gray", 2, dark),
		surfaceRaised: step("gray", 3, dark),
		border: step("gray", 6, dark),
		borderStrong: step("gray", 7, dark),
		text: step("gray", 12, dark),
		muted: step("gray", 11, dark),
		accent: step("blue", 9, dark),
		accentHover: step("blue", 10, dark),
		accentText: step("blue", 11, dark),
		brand: token("brand", dark),
		onBrand: token("brand-contrast", dark),
		success: token("brand-text", dark),
		danger: step("red", 11, dark),
	};
}

test("standalone page colours match the theme", () => {
	for (const [name, actual, dark] of [
		["light", STANDALONE_LIGHT, false],
		["dark", STANDALONE_DARK, true],
	] as const) {
		for (const [key, value] of Object.entries(expected(dark))) {
			assert.equal(actual[key as keyof StandaloneColors], value, `${name}.${key}`);
		}
	}
	assert.match(tokens, /--color-page-background: #ffffff;/);
});

test("colours the editor saves into a project match the theme", async () => {
	const { DEFAULT_MARKER_COLOR, DEFAULT_SHAPE_FILL, DEFAULT_SHAPE_STROKE, MARKER_SWATCHES, SCENE_COLOR, SCENE_MARKER_COLOR } = await import(
		"../packages/actioneditor-editor/editor/theme-swatches"
	);
	for (const swatch of MARKER_SWATCHES) assert.equal(swatch.color, step(swatch.name, 9, false), swatch.name);
	assert.equal(DEFAULT_MARKER_COLOR, step("blue", 9, false));
	assert.equal(DEFAULT_SHAPE_FILL, step("blue", 9, false));
	assert.equal(DEFAULT_SHAPE_STROKE, step("blue", 11, false));
	assert.equal(SCENE_COLOR, step("indigo", 9, false));
	assert.equal(SCENE_MARKER_COLOR, step("green", 9, false));
});

test("the marketing accent matches the theme's indigo and brand", () => {
	assert.deepEqual(STANDALONE_MARKETING, {
		solid: step("indigo", 9, false),
		solidHover: step("indigo", 10, false),
		text: step("indigo", 11, false),
		textOnDark: step("indigo", 11, true),
		tint: step("indigo", 3, false),
		brand: token("brand", false),
	});
});

test("standalone stylesheet has no double quotes, so it can sit in an attribute", () => {
	assert.doesNotMatch(standaloneCss("light"), /"/);
	assert.doesNotMatch(standaloneCss("dark", "centered"), /"/);
});

test("the GPU panel page's colours match the theme", () => {
	// workers/gpu-panel/gpu-panel.html is served as a file by a plain Node process, so it holds its own copy.
	const page = readFileSync("workers/gpu-panel/gpu-panel.html", "utf8");
	const style = page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
	const vars = (block: string | undefined) => Object.fromEntries([...(block ?? "").matchAll(/--([a-z-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
	const light = vars(style.match(/\n {2}:root \{([^}]*)\}/)?.[1]);
	const darkVars = vars(style.match(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/)?.[1]);
	for (const [actual, c, dark] of [
		[light, STANDALONE_LIGHT, false],
		[darkVars, STANDALONE_DARK, true],
	] as const) {
		assert.deepEqual(actual, {
			page: c.page,
			surface: c.surface,
			raised: c.surfaceRaised,
			line: c.border,
			"line-strong": c.borderStrong,
			ink: c.text,
			muted: c.muted,
			accent: c.accent,
			"accent-hover": c.accentHover,
			"accent-text": c.accentText,
			"on-accent": c.onAccent,
			brand: c.brand,
			"on-brand": c.onBrand,
			ok: step("green", 3, dark),
			bad: step("red", 3, dark),
			run: step("amber", 3, dark),
			"run-line": step("amber", 7, dark),
			media: STANDALONE_DARK.page,
		});
	}
	assert.ok(style.includes(`font: 15px/1.45 ${STANDALONE_FONT};`));
	assert.ok(style.includes(`font-family: ${STANDALONE_MONO};`));
	// Outside the lightning-only upsell card, every colour is one of the variables above.
	const own = style.slice(style.indexOf("* { box-sizing"), style.indexOf("#cra-upsell"));
	assert.doesNotMatch(own, /#[0-9a-fA-F]{3,8}\b|rgba?\(/);
});
