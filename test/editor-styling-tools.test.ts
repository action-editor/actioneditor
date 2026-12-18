/**
 * Argument parsing for the four styling tools (editor_set_text,
 * editor_set_effects, editor_set_mask, editor_set_crop).
 *
 * The handlers need a live browser store, but the parsing they do first does not —
 * and that's where an agent's mistakes land. A LUT arrives as the text of a .cube
 * file, a key colour as either hex or a triple in one of two scales, and a mask
 * path as an array that may or may not contain numbers. Each of those has a wrong
 * answer that renders as "nothing happened" rather than an error, so they're worth
 * pinning down.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	normalizeColorWheels,
	normalizeCurves,
	normalizeHsl,
	parseKeyColor,
	parseMaskPoints,
	POSITION_UNITS,
	requireOneOf,
	toStoredPosition,
} from "../packages/actioneditor-editor/services/mcp-arg-coercion";
import {
	parse3dlLut,
	parseCubeLut,
	parseLutText,
} from "../packages/actioneditor-core/src/video/lut-parser";
import { editorTools } from "../lib/mcp/tools/editor";
import { RENDERED_EFFECT_TYPES } from "../packages/actioneditor-core/src/video/video-effects-engine";

const ROOT = process.cwd();

// ── .cube LUT parsing ────────────────────────────────────────────────────────

/** A valid size³ identity cube, in the format the real files use. */
function identityCube(size: number, extras = ""): string {
	const lines = [
		"# Created by a test",
		'TITLE "Identity"',
		`LUT_3D_SIZE ${size}`,
		"DOMAIN_MIN 0.0 0.0 0.0",
		"DOMAIN_MAX 1.0 1.0 1.0",
		extras,
		"",
	];
	// .cube stores blue as the slowest-varying axis; the values themselves don't
	// matter here, only that the right count is parsed.
	for (let i = 0; i < size * size * size; i++) {
		const v = i / (size * size * size - 1);
		lines.push(`${v.toFixed(6)} ${v.toFixed(6)} ${v.toFixed(6)}`);
	}
	return lines.join("\n");
}

{
	const { data, size } = parseCubeLut(identityCube(2));
	assert.equal(size, 2, "LUT_3D_SIZE is read from the header");
	assert.equal(data.length, 2 * 2 * 2 * 3, "one RGB triple per lattice point");
	assert.equal(data[0], 0, "the first entry maps 0.0 to byte 0");
	assert.equal(data[data.length - 1], 255, "the last entry maps 1.0 to byte 255");
}

{
	// Real files are littered with comments, blank lines and CRLF endings.
	const messy = identityCube(2)
		.replace(/\n/g, "\r\n")
		.replace("DOMAIN_MIN", "# a comment\r\nDOMAIN_MIN");
	assert.equal(parseCubeLut(messy).size, 2, "CRLF and comments are tolerated");
}

assert.equal(parseCubeLut(identityCube(17)).size, 17, "a 17³ cube parses");
assert.equal(
	parseCubeLut(identityCube(33)).data.length,
	33 * 33 * 33 * 3,
	"a 33³ cube yields the full byte count",
);

assert.throws(
	() => parseCubeLut("1.0 1.0 1.0\n0.0 0.0 0.0"),
	/LUT_3D_SIZE/,
	"a file with no size header is rejected rather than guessed at",
);

assert.throws(
	() => parseCubeLut("LUT_1D_SIZE 32\n0.0 0.0 0.0"),
	/1D LUTs aren't supported/,
	"a 1D LUT is refused with a message that says why",
);

assert.throws(
	() => parseCubeLut("LUT_3D_SIZE 33\n0.0 0.0 0.0\n1.0 1.0 1.0"),
	/declares size 33/,
	"a truncated file is refused, and the error states the shortfall",
);

{
	// Out-of-range floats appear in LUTs that push highlights past white; clamping
	// beats wrapping, which would turn a bright pixel black.
	const clamped = parseCubeLut("LUT_3D_SIZE 2\n" + Array(8).fill("1.5 -0.5 0.5").join("\n"));
	assert.equal(clamped.data[0], 255, "values above 1.0 clamp to 255");
	assert.equal(clamped.data[1], 0, "negative values clamp to 0");
	assert.equal(clamped.data[2], 128, "0.5 lands mid-range");
}

assert.throws(
	() => parseCubeLut("LUT_3D_SIZE 4096\n0.0 0.0 0.0"),
	/unusable size/,
	"an absurd size is refused before allocating on it",
);

// ── .3dl LUT parsing ─────────────────────────────────────────────────────────

{
	// .3dl has no size header, so the edge length comes from the entry count and the
	// integer depth from the largest value present.
	const mesh = "0 256 512 768";
	const entries = Array.from({ length: 8 }, (_, i) => {
		const v = i === 7 ? 4095 : 0;
		return `${v} ${v} ${v}`;
	});
	const { data, size } = parse3dlLut([mesh, ...entries].join("\n"));
	assert.equal(size, 2, "size is derived from the cube root of the entry count");
	assert.equal(data[data.length - 1], 255, "12-bit values scale to full white");
	assert.equal(data[0], 0, "black stays black");
}

{
	// A 10-bit file's peak is 1023; reading it as 12-bit would darken everything.
	const tenBit = ["0 32 64", ...Array(8).fill("1023 1023 1023")].join("\n");
	assert.equal(parse3dlLut(tenBit).data[0], 255, "10-bit peak scales to 255");
}

assert.throws(
	() => parse3dlLut("0 256\n10 10 10\n20 20 20"),
	/not a whole cube/,
	"an entry count that isn't a cube is refused",
);
assert.throws(() => parse3dlLut("# nothing here"), /No LUT entries/, "an empty file is refused");

// ── format sniffing ──────────────────────────────────────────────────────────

{
	// A URL's extension is a poor guide to its contents, so the format is detected.
	assert.equal(parseLutText(identityCube(2)).size, 2, "a cube is detected by its header");

	const threeDl = ["0 256 512 768", ...Array(8).fill("2048 2048 2048")].join("\n");
	assert.equal(parseLutText(threeDl).size, 2, "a headerless file is read as .3dl");

	assert.equal(parseLutText(identityCube(2), 0.5).intensity, 0.5, "intensity is carried through");
	assert.equal(parseLutText(identityCube(2)).intensity, 1, "intensity defaults to full");
	assert.equal(parseLutText(identityCube(2), 9).intensity, 1, "intensity is clamped to 0..1");
	assert.equal(parseLutText(identityCube(2), -1).intensity, 0, "negative intensity clamps to 0");
}

// ── key colour coercion ──────────────────────────────────────────────────────

assert.deepEqual(
	parseKeyColor("#00ff00"),
	{ r: 0, g: 1, b: 0 },
	"hex green becomes the shader's 0..1 triple",
);
assert.deepEqual(parseKeyColor("0000FF"), { r: 0, g: 0, b: 1 }, "the leading # is optional");

{
	const blue = parseKeyColor("#0000ff");
	assert.equal(blue.b, 1, "uppercase and lowercase hex agree");
}

assert.deepEqual(
	parseKeyColor({ r: 0, g: 1, b: 0 }),
	{ r: 0, g: 1, b: 0 },
	"an 0..1 triple passes through",
);

assert.deepEqual(
	parseKeyColor({ r: 0, g: 255, b: 0 }),
	{ r: 0, g: 1, b: 0 },
	"an 0..255 triple is detected and rescaled — otherwise the shader sees 255 and keys nothing",
);

assert.deepEqual(
	parseKeyColor({ r: 255, g: 128, b: 0 }),
	{ r: 1, g: 128 / 255, b: 0 },
	"the whole triple rescales together, not per channel",
);

assert.throws(() => parseKeyColor("green"), /hex/, "a colour name is refused");
assert.throws(() => parseKeyColor("#fff"), /hex/, "3-digit hex is refused rather than misread");
assert.throws(() => parseKeyColor(42), /hex string or an \{ r, g, b \}/, "a number is refused");

// ── mask path validation ─────────────────────────────────────────────────────

assert.deepEqual(
	parseMaskPoints([
		{ x: 0, y: 0 },
		{ x: 1, y: 0.5 },
	]),
	[
		{ x: 0, y: 0 },
		{ x: 1, y: 0.5 },
	],
	"well-formed points pass through",
);

assert.deepEqual(
	parseMaskPoints([{ x: -1, y: 4 }]),
	[{ x: 0, y: 1 }],
	"points are clamped into the canvas rather than rasterizing off-frame",
);

assert.throws(
	() => parseMaskPoints("not an array"),
	/must be an array/,
	"a non-array is refused",
);
assert.throws(
	() => parseMaskPoints([{ x: 0 }]),
	/points\[0\] must be \{ x, y \} numbers/,
	"a missing coordinate is named by index",
);
assert.throws(
	() => parseMaskPoints([{ x: 0, y: 0 }, { x: "a", y: 0 }]),
	/points\[1\]/,
	"a non-numeric coordinate is named by index",
);

// ── grading stages are filled out, never left partial ────────────────────────
//
// Every field in these becomes a shader uniform. A missing one arrives as NaN and
// the frame renders black, so a caller who mentions one axis must still get a
// complete, neutral structure for the rest.

{
	const wheels = normalizeColorWheels({ shadows: { r: 0.2, g: 0, b: -0.1 } });
	assert.deepEqual(wheels.shadows, { r: 0.2, g: 0, b: -0.1 }, "what was passed is kept");
	assert.deepEqual(wheels.midtones, { r: 0, g: 0, b: 0 }, "an unmentioned wheel is neutral");
	assert.deepEqual(wheels.highlights, { r: 0, g: 0, b: 0 });
	assert.equal(wheels.shadowsLift, 0, "lift defaults to no change");
	assert.equal(wheels.midtonesGamma, 1, "gamma is neutral at 1, not 0 — 0 would divide by zero");
	assert.equal(wheels.highlightsGain, 1, "gain is neutral at 1");

	const clamped = normalizeColorWheels({
		shadows: { r: 9, g: -9, b: "x" },
		midtonesGamma: 0,
		highlightsGain: 99,
		shadowsLift: -5,
	});
	assert.deepEqual(
		clamped.shadows,
		{ r: 1, g: -1, b: 0 },
		"channels clamp to -1..1 and a non-number falls back to neutral",
	);
	assert.equal(clamped.midtonesGamma, 0.1, "gamma is held above zero");
	assert.equal(clamped.highlightsGain, 4, "gain clamps to its ceiling");
	assert.equal(clamped.shadowsLift, -1, "lift clamps to its floor");

	assert.throws(() => normalizeColorWheels(null), /must be an object/);
	assert.throws(() => normalizeColorWheels("bright"), /must be an object/);
}

{
	const identity = [
		{ x: 0, y: 0 },
		{ x: 1, y: 1 },
	];
	const curves = normalizeCurves({
		rgb: [
			{ x: 0, y: 0 },
			{ x: 0.5, y: 0.6 },
			{ x: 1, y: 1 },
		],
	});
	assert.equal(curves.rgb.length, 3, "the curve that was passed is kept");
	assert.deepEqual(curves.red, identity, "an unmentioned channel becomes the identity curve");
	assert.deepEqual(curves.green, identity);
	assert.deepEqual(curves.blue, identity, "all four channels are always present");

	assert.deepEqual(
		normalizeCurves({ rgb: [] }).rgb,
		identity,
		"an empty curve is the same as saying nothing",
	);
	assert.deepEqual(
		normalizeCurves({ rgb: [{ x: 0.5, y: 0.5 }] }).rgb,
		identity,
		"a single point can't define a mapping",
	);
	assert.deepEqual(
		normalizeCurves({ rgb: [{ x: -1, y: 2 }, { x: 1, y: 1 }] }).rgb[0],
		{ x: 0, y: 1 },
		"points are clamped into 0..1",
	);

	assert.throws(() => normalizeCurves({ rgb: "s-curve" }), /must be an array/);
	assert.throws(
		() => normalizeCurves({ red: [{ x: 0, y: 0 }, { x: 1 }] }),
		/curves\.red\[1\]/,
		"a malformed point is named by channel and index",
	);
}

{
	const hsl = normalizeHsl({ saturation: [0.5, -0.2] });
	assert.equal(hsl.saturation.length, 8, "a short array is padded to all 8 hue ranges");
	assert.deepEqual(
		hsl.saturation,
		[0.5, -0.2, 0, 0, 0, 0, 0, 0],
		"the entries given are kept in order and the rest are neutral",
	);
	assert.deepEqual(hsl.hue, [0, 0, 0, 0, 0, 0, 0, 0], "an unmentioned band is all neutral");
	assert.equal(hsl.luminance.length, 8);

	const clamped = normalizeHsl({ hue: [999], saturation: [5], luminance: [-5] });
	assert.equal(clamped.hue[0], 180, "hue clamps to +-180 degrees");
	assert.equal(clamped.saturation[0], 1, "saturation clamps to +-1");
	assert.equal(clamped.luminance[0], -1);

	// A long array would overrun the fixed-size uniform on the shader side.
	assert.equal(
		normalizeHsl({ hue: new Array(20).fill(10) }).hue.length,
		8,
		"a long array is truncated to the 8 the shader declares",
	);

	assert.throws(() => normalizeHsl({ hue: 10 }), /must be an array/);
	assert.throws(() => normalizeHsl(null), /must be an object/);
}

// ── enum arguments are checked, not assumed ──────────────────────────────────
//
// Nothing validates a call against the tool's input schema before the handler sees
// it, so an unlisted value would be assigned straight onto a style and render as
// nothing at all.

assert.equal(requireOneOf("center", ["left", "center"], "textAlign", "t"), "center");
assert.equal(requireOneOf("  left  ", ["left"], "textAlign", "t"), "left", "surrounding space is trimmed");
assert.throws(
	() => requireOneOf("centre", ["left", "center", "right"], "textAlign", "editor_set_text"),
	/editor_set_text: textAlign must be one of left, center, right \(got "centre"\)/,
	"the error names the tool, the field, the allowed values and what arrived",
);
assert.throws(() => requireOneOf(undefined, ["a"], "f", "t"), /must be one of a/);
assert.throws(() => requireOneOf(7, ["a"], "f", "t"), /got 7/);

// ── keyframe positions in a unit the caller names ────────────────────────────
//
// Media stores position as px from the canvas centre, text and graphics as 0..1
// of the canvas, and a raw keyframe is written as given. `units` lets the caller
// say which it wrote. (test/canvas-fit.test.ts runs editor_set_keyframes with it.)

{
	// One point a quarter of the way across a 1080 px canvas: 0.25 of it, or 270 px
	// left of the centre. Either spelling stores the same value for the same clip.
	for (const kind of ["media", "text", "svg", "shape", "sticker"]) {
		assert.equal(
			toStoredPosition(kind, 0.25, 1080, "fraction"),
			toStoredPosition(kind, -270, 1080, "px"),
			`${kind}: both units name the same point`,
		);
	}
	assert.equal(toStoredPosition("media", 0.25, 1080, "fraction"), -270, "media stores px");
	assert.equal(toStoredPosition("media", -270, 1080, "px"), -270);
	assert.equal(toStoredPosition("text", -270, 1080, "px"), 0.25, "text stores 0..1");
	assert.equal(toStoredPosition("text", 0.25, 1080, "fraction"), 0.25);
	assert.equal(toStoredPosition("svg", 480, 1920, "px"), 0.75, "y uses the height");
	// Left out, nothing is converted: every existing call keeps its meaning.
	assert.equal(toStoredPosition("media", 0.25, 1080), 0.25);
	assert.equal(toStoredPosition("text", -270, 1080), -270);
	assert.deepEqual([...POSITION_UNITS], ["px", "fraction"]);

	const keyframes = editorTools.find((t) => t.name === "editor_set_keyframes");
	assert.ok(keyframes);
	const units = (keyframes.inputSchema.properties as Record<string, { enum?: string[] }>).units;
	assert.deepEqual(units?.enum, [...POSITION_UNITS], "the schema offers what the handler accepts");
	assert.match(keyframes.description, /media: px from canvas centre; text and graphics: 0\.\.1; or set units/);
	const ops = readFileSync(join(ROOT, "packages/actioneditor-editor/services/mcp-editor-ops.ts"), "utf8");
	assert.ok(
		/requireOneOf\(args\.units, POSITION_UNITS, "units", "editor_set_keyframes"\)/.test(ops),
		"editorSetKeyframes reads units and refuses a value it does not know",
	);
	assert.ok(
		/toStoredPosition\(\s*kind,\s*k\.value,\s*k\.property === "position\.x" \? width : height,\s*units,?\s*\)/.test(ops),
		"position.x converts against the width, position.y against the height",
	);
	// A tab from before `units` writes raw and echoes nothing; the relay says so.
	const finalize = readFileSync(join(ROOT, "lib/mcp/persist-generated.ts"), "utf8");
	assert.ok(/opts\.tool === "editor_set_keyframes" &&\s*opts\.args\.units &&/.test(finalize));
	assert.ok(/raw\.units === undefined/.test(finalize));

	// editor_add_media's scale multiplies the fitted size; it is not a width fraction.
	const addMedia = editorTools.find((t) => t.name === "editor_add_media");
	const scale = (addMedia?.inputSchema.properties as Record<string, { description?: string }>).scale;
	assert.match(scale?.description ?? "", /multiplier 0\.\.1 of the canvas-fitted size; result\.box gives px/);
}

// ── tool declarations ────────────────────────────────────────────────────────

{
	const byName = new Map(editorTools.map((t) => [t.name, t]));
	for (const name of [
		"editor_set_text",
		"editor_set_effects",
		"editor_set_mask",
		"editor_set_crop",
	]) {
		const tool = byName.get(name);
		assert.ok(tool, `${name} is declared`);
		assert.equal(tool.runtime, "browser", `${name} runs in the browser`);
		assert.ok(tool.inputSchema, `${name} has an input schema`);
		assert.ok(tool.outputSchema, `${name} has an output schema`);
		assert.ok(
			(tool.description ?? "").length > 120,
			`${name}'s description is substantive enough for an agent to choose it`,
		);
	}

	// Auto-reframe decodes video; without this the relay has no reason to hand off
	// to job polling and a slow call looks like a hang.
	assert.equal(
		byName.get("editor_set_crop")?.longRunning,
		true,
		"editor_set_crop is marked long-running because auto-reframe analyses frames",
	);

	// The crop tool uses a different coordinate convention than editor_set_props
	// (top-left rect vs centre point), which is exactly the sort of thing an agent
	// gets wrong silently.
	const crop = byName.get("editor_set_crop");
	assert.match(
		crop?.description ?? "",
		/differs from editor_set_props/,
		"editor_set_crop calls out the coordinate difference from editor_set_props",
	);
}

{
	// The effects tool must not advertise a type the renderer doesn't implement —
	// the mistake that left five Inspector effects doing nothing.
	const effects = editorTools.find((t) => t.name === "editor_set_effects");
	const chainDescription =
		(effects?.inputSchema as { properties?: { effects?: { description?: string } } })
			?.properties?.effects?.description ?? "";
	assert.ok(chainDescription.length > 0, "the chain's parameter docs were found");

	for (const type of RENDERED_EFFECT_TYPES) {
		if (type === "chromaKey") continue; // documented under its own `chromaKey` argument
		assert.ok(
			(effects?.description ?? "").includes(type) || chainDescription.includes(type),
			`${type} is documented on editor_set_effects`,
		);
	}
}

{
	// A declared tool with no handler fails at call time, from the agent's side, with
	// nothing to indicate why.
	const relay = readFileSync(
		join(ROOT, "packages/actioneditor-editor/services/mcp-relay-handlers.ts"),
		"utf8",
	);
	for (const name of [
		"editor_set_text",
		"editor_set_effects",
		"editor_set_mask",
		"editor_set_crop",
	]) {
		assert.ok(relay.includes(`${name}:`), `${name} is registered in the relay`);
	}
	assert.match(
		relay,
		/editorSetCrop: McpRelayHandler = async \(args, onProgress\)/,
		"editor_set_crop forwards the progress callback, so auto-reframe can report",
	);
}

{
	// Every handler commits the debounced clip-history snapshot. MCP calls are
	// one-shot, so without this the edit stays uncommitted until some later timer
	// fires and editor_history would not show it.
	const ops = readFileSync(
		join(ROOT, "packages/actioneditor-editor/services/mcp-editor-ops.ts"),
		"utf8",
	);
	for (const handler of [
		"editorSetText",
		"editorSetEffects",
		"editorSetCrop",
	]) {
		const start = ops.indexOf(`export async function ${handler}(`);
		assert.ok(start > 0, `${handler} exists`);
		const end = ops.indexOf("\nexport ", start + 10);
		const body = ops.slice(start, end === -1 ? undefined : end);
		assert.ok(
			body.includes("commitPendingClipHistory()"),
			`${handler} flushes its history snapshot`,
		);
	}

	// The normalizers above are only worth anything if the grading path runs the
	// caller's arguments through them rather than passing the raw object on.
	for (const fn of ["normalizeColorWheels", "normalizeCurves", "normalizeHsl"]) {
		assert.ok(
			new RegExp(`= ${fn}\\(args\\.`).test(ops),
			`editor_set_effects passes its argument through ${fn}`,
		);
	}

	// Auto-reframe waits on a <video> event that never fires for an unreachable
	// URL, which would leave an MCP job polling forever.
	assert.ok(
		ops.includes("withTimeout(") && ops.includes("VIDEO_LOAD_TIMEOUT_MS"),
		"the auto-reframe video load is bounded by a timeout",
	);
}

{
	// The .cube parser had two copies — the Inspector's file picker and the MCP
	// tool — which disagreed on what counted as a valid file, so a look an agent
	// could apply was one the picker rejected.
	const loader = readFileSync(
		join(ROOT, "packages/actioneditor-editor/editor/inspector/LUTLoader.tsx"),
		"utf8",
	);
	assert.ok(
		loader.includes("parseCubeLut") && loader.includes("parse3dlLut"),
		"the Inspector's LUT picker uses the shared parsers",
	);
	assert.ok(
		!/function parseCubeLUT|function parse3dlLUT/.test(loader),
		"the Inspector no longer carries its own copy",
	);
}

// ── the effects engine is warmed, not waited on ────────────────────────────

{
	// The first editor_set_effects of an agent session failed with "the effects
	// engine may not be ready" and the same call worked after a preview render.
	// Every effects action in the store calls the SYNCHRONOUS getEffectsBridge(),
	// which starts initialization and hands back an un-initialized bridge, so the
	// first apply returned null. The editor UI awaits initialization when it
	// mounts; an agent session has no mount, and a preview render warmed it by
	// accident.
	const ops = readFileSync(
		join(ROOT, "packages/actioneditor-editor/services/mcp-editor-ops.ts"),
		"utf8",
	);
	const start = ops.indexOf("export async function editorSetEffects(");
	const body = ops.slice(start, ops.indexOf("\nexport ", start + 10));
	assert.ok(
		body.includes("await warmEffectsBridge(store)"),
		"editor_set_effects must bring the effects engine up before applying anything",
	);
	const warm = ops.slice(
		ops.indexOf("async function warmEffectsBridge("),
		ops.indexOf("export async function editorSetEffects("),
	);
	assert.ok(
		warm.includes("getEffectsBridgeAsync("),
		"warming has to use the async accessor — the sync one is the bug",
	);
	assert.ok(
		/project\.settings/.test(warm),
		"the bridge is sized from the project, not left at its 1920x1080 default",
	);
	assert.ok(
		!body.includes("render a preview first"),
		"and the old advice to render a preview first should be gone",
	);

	// A failed attempt used to be cached forever, so a tab that lost its WebGL
	// context could never bring the engine back up.
	const bridge = readFileSync(
		join(ROOT, "packages/actioneditor-editor/bridges/effects-bridge.ts"),
		"utf8",
	);
	const accessor = bridge.slice(
		bridge.indexOf("export async function getEffectsBridgeAsync("),
		bridge.indexOf("export async function initializeEffectsBridge("),
	);
	assert.ok(
		/if \(bridgeInitPromise === attempt\) bridgeInitPromise = null;/.test(
			accessor,
		),
		"a rejected initialization must not stay memoized",
	);
}

console.log("editor-styling-tools: all assertions passed");
