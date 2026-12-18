import assert from "node:assert/strict";

/**
 * Regression tests for AI-generated SVG sanitization:
 *   lib/video-template/svg-generator.ts → sanitizeSvg
 *
 * The generated SVG is injected with `dangerouslySetInnerHTML`, so anything the
 * model emits has to be scrubbed first. Node has no `DOMParser`, so this suite
 * exercises the regex fallback path — the one that returns its string directly
 * and therefore has no parser backstop. Unquoted attribute values are an XML
 * parse error (the DOM path rejects them outright) but sail straight through a
 * quote-anchored regex, which is exactly how `onload=alert(1)` used to survive.
 */

import { sanitizeSvg } from "@/lib/video-template/svg-generator";

const hasHandlerOrJs = (svg: string | null) =>
	svg !== null && /\son\w+\s*=|javascript:/i.test(svg);

// ── 1. Event handlers are stripped in every quoting style ────────────────────
{
	for (const [label, attr] of [
		["double-quoted", `onload="alert(1)"`],
		["single-quoted", `onerror='alert(1)'`],
		["unquoted", `onload=alert(1)`],
		["spaced", `onload = "alert(1)"`],
	] as Array<[string, string]>) {
		const out = sanitizeSvg(`<svg viewBox="0 0 100 100"><circle ${attr} r="5"/></svg>`);
		assert.ok(out, `${label}: still returns an svg`);
		assert.ok(!hasHandlerOrJs(out), `${label}: handler removed`);
		assert.match(out, /<circle/, `${label}: the shape itself survives`);
	}
}

// ── 2. The root <svg> carries attributes too, and gets scrubbed ──────────────
{
	for (const attr of [`onload="alert(1)"`, `onload=alert(1)`]) {
		const out = sanitizeSvg(`<svg viewBox="0 0 100 100" ${attr}><circle r="5"/></svg>`);
		assert.ok(!hasHandlerOrJs(out), `root handler removed (${attr})`);
	}
}

// ── 3. Script, foreignObject and image are dropped wholesale ─────────────────
{
	const out = sanitizeSvg(
		`<svg viewBox="0 0 100 100"><script>alert(1)</script>` +
			`<foreignObject><body>x</body></foreignObject>` +
			`<image href="http://evil/x.png"/><circle r="5"/></svg>`,
	);
	assert.ok(out);
	assert.doesNotMatch(out, /<script|<foreignObject|<image/i, "hostile elements gone");
	assert.match(out, /<circle/, "allowed sibling kept");
}

// ── 4. External refs are removed; in-document fragments are kept ─────────────
{
	const external = sanitizeSvg(
		`<svg viewBox="0 0 100 100"><path href=javascript:alert(1) d="M0 0"/></svg>`,
	);
	assert.ok(!hasHandlerOrJs(external), "unquoted javascript: href removed");

	const fragment = sanitizeSvg(
		`<svg viewBox="0 0 100 100"><defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs>` +
			`<rect fill="url(#g)" width="10" height="10"/></svg>`,
	);
	assert.ok(fragment);
	assert.match(fragment, /url\(#g\)/, "local gradient reference preserved");
	assert.match(fragment, /<linearGradient/, "gradient definition preserved");
}

// ── 5. Remote url() is neutralized rather than left dangling ─────────────────
{
	const out = sanitizeSvg(
		`<svg viewBox="0 0 100 100"><rect fill="url(https://evil/x.png)" width="10" height="10"/></svg>`,
	);
	assert.ok(out);
	assert.doesNotMatch(out, /url\(\s*['"]?https?:/i, "remote url() removed");
	assert.match(out, /fill="none"/, "neutralized to none rather than left dangling");
}

// ── 6. Ordinary output passes through unharmed ───────────────────────────────
{
	const out = sanitizeSvg(
		`<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#fff"/></svg>`,
	);
	assert.ok(out);
	assert.match(out, /cx="50"/, "geometry intact");
	assert.match(out, /fill="#fff"/, "fill intact");
	assert.match(out, /viewBox="0 0 100 100"/, "viewBox intact");
	assert.match(out, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, "xmlns ensured");
}

// ── 7. Non-SVG and empty input yield null rather than raw passthrough ────────
{
	assert.equal(sanitizeSvg(""), null, "empty input");
	assert.equal(sanitizeSvg("I could not make that graphic."), null, "prose reply");
}

console.log("svg-sanitize.test.ts: all assertions passed");
