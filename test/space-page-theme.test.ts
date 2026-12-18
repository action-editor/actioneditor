// The Space control page's colours (workers/browser-editor-space/node-direct/panel/theme.ts) are the editor's:
// every Radix step it copies matches app/theme/colors.css, and its brand matches app/theme/tokens.css.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { BRAND, RADIX_STEPS, themeCss } from "../workers/browser-editor-space/node-direct/panel/theme";

function block(css: string, name: string): Record<string, string> {
	const m = new RegExp(`/\\* ${name.replace(".", "\\.")} \\*/\\s*[^{]+\\{([^}]*)\\}`).exec(css);
	assert.ok(m, `no ${name} block in colors.css`);
	return Object.fromEntries([...m[1].matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((x) => [x[1], x[2].trim()]));
}

test("every copied Radix step matches app/theme/colors.css, light and dark", () => {
	const css = fs.readFileSync("app/theme/colors.css", "utf8");
	for (const [mode, steps] of Object.entries(RADIX_STEPS)) {
		for (const [key, value] of Object.entries(steps)) {
			const scale = /^--([a-z]+)-\d+$/.exec(key)?.[1];
			const src = block(css, `${scale}${mode === "dark" ? "-dark" : ""}.css`);
			assert.equal(value, src[key], `${mode} ${key}`);
		}
	}
});

test("the brand matches app/theme/tokens.css, and the page CSS carries both modes", () => {
	const tokens = fs.readFileSync("app/theme/tokens.css", "utf8");
	const light = /:root,\s*\.light \{\s*--brand: (#[0-9a-f]+);\s*--brand-contrast: (#[0-9a-f]+);\s*--brand-text: (#[0-9a-f]+);/.exec(tokens);
	const dark = /\.dark \{\s*--brand: (#[0-9a-f]+);\s*--brand-contrast: (#[0-9a-f]+);\s*--brand-text: (#[0-9a-f]+);/.exec(tokens);
	assert.deepEqual([light?.[1], light?.[2], light?.[3]], [BRAND.light.brand, BRAND.light.contrast, BRAND.light.text]);
	assert.deepEqual([dark?.[1], dark?.[2], dark?.[3]], [BRAND.dark.brand, BRAND.dark.contrast, BRAND.dark.text]);
	const css = themeCss();
	assert.match(css, /prefers-color-scheme:dark/);
	assert.match(css, /--brand:#15803d/);
	assert.match(css, /--brand:#22c55e/);
});

test("the Studio Space's theme (workers/zerogpu-studio/look.py) uses the same steps and brand", () => {
	const py = fs.readFileSync("workers/zerogpu-studio/look.py", "utf8");
	const dict = (name: string) => {
		const m = new RegExp(`^${name} = \\{([\\s\\S]*?)^\\}`, "m").exec(py);
		assert.ok(m, `no ${name} in look.py`);
		return Object.fromEntries([...m[1].matchAll(/"(--[a-z]+-\d+)": "(#[0-9a-f]{6})"/g)].map((x) => [x[1], x[2]]));
	};
	for (const [mode, name] of [["light", "LIGHT"], ["dark", "DARK"]] as const) {
		const steps = dict(name);
		assert.ok(Object.keys(steps).length >= 10, `${name} is read`);
		for (const [k, v] of Object.entries(steps)) assert.equal(v, RADIX_STEPS[mode][k], `look.py ${name} ${k}`);
	}
	for (const mode of ["light", "dark"] as const) {
		const m = new RegExp(`"${mode}": \\{"brand": "(#[0-9a-f]+)", "contrast": "(#[0-9a-f]+)", "text": "(#[0-9a-f]+)"\\}`).exec(py);
		assert.deepEqual([m?.[1], m?.[2], m?.[3]], [BRAND[mode].brand, BRAND[mode].contrast, BRAND[mode].text], `look.py brand ${mode}`);
	}
});
