/**
 * The export draws a caption with the animation the preview draws it with.
 *
 * `VideoEngine.renderSubtitleToCanvasCtx` chose a caption's drawing with a
 * `switch` of its own, which knew five animations: one registered with
 * `registerCaptionAnimation` played in the preview and exported as a still.
 * The export now asks the caption-animation registry
 * (`packages/actioneditor-core/src/text/caption-draw.ts`).
 *
 * Three things have to hold. The animations the `switch` knew export exactly
 * what they exported: every call on the 2D context is compared with a
 * recording taken from the `switch` (see `caption-export-draw.cases.ts`). An
 * animation the `switch` did not know is exported from the frames it renders,
 * with the calls the preview makes for it. And a name nothing is registered
 * under is still static text and never throws.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type CaptionAnimation,
	getCaptionAnimation,
	listCaptionAnimations,
	registerCaptionAnimation,
	unregisterCaptionAnimation,
} from "../packages/actioneditor-core/src/text/caption-animation-renderer";
import { drawSubtitle } from "../packages/actioneditor-core/src/text/caption-draw";
import type { CaptionStyle, Subtitle, SubtitleStyle } from "../packages/actioneditor-core/src/types/timeline";
import { renderSubtitleToCanvas } from "../packages/actioneditor-editor/editor/preview/canvas-renderers";
import {
	type DrawLog,
	SWITCH_ANIMATIONS,
	TIMES,
	UNKNOWN_ANIMATIONS,
	drawAllExportCases,
	drawExportSubtitle,
	exportCases,
	recordingContext,
} from "./caption-export-draw.cases";

const ROOT = process.cwd();
const RECORDED = JSON.parse(readFileSync(join(ROOT, "test/fixtures/caption-export-draw-calls.json"), "utf8")) as Record<string, DrawLog>;

/** The id a case was recorded for: the first word of its name. */
const animationOf = (key: string) => key.split(" ")[0];

test("the animations the export's switch knew export call for call as they did", () => {
	const now = drawAllExportCases();
	assert.deepEqual(Object.keys(now), Object.keys(RECORDED), "the same cases, in the same order");
	let compared = 0;
	for (const [key, recorded] of Object.entries(RECORDED)) {
		// "highlight" is now another name of word-highlight; it has a test of its own below.
		if (animationOf(key) === "highlight") continue;
		assert.deepEqual(now[key], recorded, key);
		assert.ok(recorded.length > 4, `${key} draws something`);
		compared++;
	}
	// Each of the six, and static text for the two unknown names, at every time.
	for (const id of [...SWITCH_ANIMATIONS, "acme/gone", "no-such-style", "no", "two"]) {
		assert.ok(Object.keys(RECORDED).some((key) => animationOf(key) === id), `${id} is in the recording`);
	}
	assert.equal(compared, Object.keys(RECORDED).length - 3 * TIMES.length);
	assert.equal(UNKNOWN_ANIMATIONS.length, 3);
});

test("the recording is of drawings that differ: a wrong animation would not pass", () => {
	const at = (name: string) => JSON.stringify(RECORDED[`${name} rich x1 @1.25`]);
	const drawings = new Set(SWITCH_ANIMATIONS.map((id) => at(id)));
	assert.equal(drawings.size, SWITCH_ANIMATIONS.length, "each of the six draws its own way");
	assert.notEqual(JSON.stringify(RECORDED["karaoke rich x1 @1.25"]), JSON.stringify(RECORDED["karaoke rich x1 @3.7"]), "and differently over time");
	assert.notEqual(JSON.stringify(RECORDED["karaoke rich x1 @1.25"]), JSON.stringify(RECORDED["karaoke rich x1.5 @1.25"]), "and at another scale");
});

test("the five the switch knew are the only animations with a drawing of their own", () => {
	assert.deepEqual(
		listCaptionAnimations().filter((a) => a.draw).map((a) => a.id),
		["word-highlight", "word-by-word", "karaoke", "bounce", "typewriter"],
	);
	// The engine holds no list of animations and no caption drawing any more.
	const engine = readFileSync(join(ROOT, "packages/actioneditor-core/src/video/video-engine.ts"), "utf8");
	assert.ok(engine.includes("drawSubtitle(ctx, subtitle, canvasWidth, canvasHeight, time, renderScale)"));
	assert.ok(!engine.includes("switch (animationStyle)"));
	for (const gone of ["renderKaraokeSubtitle", "renderWordHighlightSubtitle", "renderBounceSubtitle", "captionPopScale", '"word-by-word"']) {
		assert.ok(!engine.includes(gone), `${gone} is not in the engine`);
	}
	const draw = readFileSync(join(ROOT, "packages/actioneditor-core/src/text/caption-draw.ts"), "utf8");
	assert.ok(draw.includes("getCaptionAnimation(animationStyle)"));
	assert.ok(!/case "(karaoke|bounce|typewriter|word-highlight|word-by-word)"/.test(draw), "the export names no animation");
});

test("ShotStack's name for word-highlight exports as word-highlight (it exported as static text)", () => {
	let compared = 0;
	for (const c of exportCases()) {
		if (!c.name.startsWith("highlight ")) continue;
		for (const time of TIMES) {
			const asName = drawExportSubtitle(c.subtitle, time, c.scale);
			const asId = drawExportSubtitle({ ...c.subtitle, animationStyle: "word-highlight" }, time, c.scale);
			assert.deepEqual(asName, asId, `${c.name} @${time}`);
			// Static text is still what a caption with no words gets.
			const key = `${c.name} @${time}`;
			if (c.subtitle.words) assert.notDeepEqual(asName, RECORDED[key], key);
			else assert.deepEqual(asName, RECORDED[key], key);
			compared++;
		}
	}
	assert.equal(compared, 3 * TIMES.length);
});

// ─── Animations the switch did not know: exported as they preview ────────────

const WORDS = [
	{ text: "hello", startTime: 1, endTime: 2 },
	{ text: "big", startTime: 2, endTime: 3 },
	{ text: "wide", startTime: 3, endTime: 3.5 },
	{ text: "world", startTime: 3.5, endTime: 4 },
];
const BASIC: SubtitleStyle = { fontFamily: "Arial", fontSize: 24, color: "#ffffff", backgroundColor: "rgba(0, 0, 0, 0.75)", position: "bottom" };
const RICH: CaptionStyle = {
	font: { family: "Georgia", size: 36, color: "#f5f5f5", weight: 400, opacity: 0.9 },
	active: { font: { color: "#ffc107" }, stroke: { color: "#ff0000", width: 3 } },
	display: { wordsPerLine: 2, lines: 2 },
	background: { color: "#000000", opacity: 0.9, padding: 16, borderRadius: 2 },
	stroke: { color: "#000000", width: 2, opacity: 1 },
	shadow: { color: "#000000", blur: 8, x: 2, y: 2 },
	border: { color: "#e91e63", width: 1, radius: 16, opacity: 0.4 },
	align: { vertical: "top", horizontal: "left" },
	textTransform: "uppercase",
};
const DRAGGED: CaptionStyle = { ...RICH, align: { offsetX: 0.3, offsetY: 0.7 }, display: { wordsPerLine: 1, lines: 2 }, textTransform: "lowercase" };

const SHOUT: CaptionAnimation = {
	id: "acme/shout",
	label: "Shout",
	render: (subtitle, time) => ({
		segments: (subtitle.words ?? []).map((word) => {
			const active = time >= word.startTime && time < word.endTime;
			return {
				text: `${word.text}!`,
				style: active ? "active" : "normal",
				opacity: active ? 1 : 0.4,
				scale: active ? 1.5 : 1,
				offsetY: active ? -6 : 0,
				...(active ? { color: "#ff0044" } : {}),
			};
		}),
		visible: true,
	}),
};

/** The subtitles a newer animation is drawn for: basic style, rich style, dragged into place. */
function frameCases(animationStyle: string, direction?: string): Array<[string, Subtitle]> {
	const base = { id: "s", text: "hello big wide world", startTime: 1, endTime: 4, words: WORDS, animationStyle: animationStyle as never };
	const withDirection = (cs: CaptionStyle): CaptionStyle => (direction ? { ...cs, animation: { style: "slide", direction } } : cs);
	return [
		["bare", { ...base, style: { ...BASIC } }],
		["basic top", { ...base, style: { ...BASIC, position: "top", highlightColor: "#00ff00", wordsPerLine: 2 } }],
		["rich", { ...base, style: { ...BASIC, position: "top" }, captionStyle: withDirection(RICH) }],
		["rich centre", { ...base, style: { ...BASIC, position: "center" }, captionStyle: withDirection({ ...RICH, align: { horizontal: "right" } }) }],
		["dragged", { ...base, style: BASIC, captionStyle: withDirection(DRAGGED) }],
	];
}

/**
 * One subtitle at one time through the preview's entry point. The preview
 * also asks the page for the font, which no drawing waits for: it is given a
 * page that has every font, and its clean-up timers do not hold the test open.
 * (The cases use system fonts, so nothing goes on to fetch a stylesheet.)
 */
function drawPreview(subtitle: Subtitle, time: number): DrawLog {
	const { ctx, log } = recordingContext();
	const g = globalThis as Record<string, unknown>;
	const before = { document: g.document, setTimeout: g.setTimeout };
	const realSetTimeout = globalThis.setTimeout;
	g.document = { fonts: { load: async () => [] } };
	g.setTimeout = (fn: () => void, ms?: number) => realSetTimeout(fn, ms).unref();
	try {
		renderSubtitleToCanvas(ctx as unknown as CanvasRenderingContext2D, subtitle, 640, 360, time);
	} finally {
		g.document = before.document;
		g.setTimeout = before.setTimeout;
	}
	return log;
}

const FRAME_TIMES = [1, 1.1, 2, 2.05, 2.125, 2.6, 3.5, 3.99];

test("pop, fade and slide export with the calls the preview makes for them", () => {
	let compared = 0;
	for (const [id, direction] of [["pop"], ["fade"], ["slide"], ["slide", "up"], ["slide", "down"]] as const) {
		assert.equal(getCaptionAnimation(id)?.draw, undefined, `${id} has no export drawing of its own`);
		for (const [name, subtitle] of frameCases(id, direction)) {
			for (const time of FRAME_TIMES) {
				const exported = drawExportSubtitle(subtitle, time, 1);
				assert.deepEqual(exported, drawPreview(subtitle, time), `${id} ${direction ?? ""} ${name} @${time}`);
				assert.ok(exported.some(([call]) => call === "fillText"), `${id} ${name} @${time} draws words`);
				compared++;
			}
		}
	}
	assert.equal(compared, 5 * 5 * FRAME_TIMES.length);
});

test("an animation that only previewed now exports: one registered by a plugin, frame for frame", () => {
	const subtitle = frameCases("acme/shout")[2][1];
	// Before it is registered it is static text, in the preview and the export.
	const still = drawExportSubtitle(subtitle, 2.5, 1);
	assert.ok(still.some(([call, text]) => call === "fillText" && text === "HELLO BIG WIDE WORLD"));
	registerCaptionAnimation(SHOUT);
	try {
		for (const [name, s] of frameCases("acme/shout")) {
			for (const time of FRAME_TIMES) {
				const exported = drawExportSubtitle(s, time, 1);
				assert.deepEqual(exported, drawPreview(s, time), `${name} @${time}`);
				assert.notDeepEqual(exported, drawExportSubtitle({ ...s, animationStyle: "none" }, time, 1), `${name} @${time} is not the still`);
			}
		}
		// What its render returned is what is drawn: its text, its colour, its scale.
		const log = drawExportSubtitle(subtitle, 2.5, 1);
		assert.ok(log.some(([call, text]) => call === "fillText" && text === "BIG!"));
		assert.ok(log.some(([call, value]) => call === "=fillStyle" && value === "#ff0044"));
		assert.ok(log.some(([call, x, y]) => call === "scale" && x === 1.5 && y === 1.5));
		assert.ok(log.some(([call, value]) => call === "=globalAlpha" && value === Number((0.4 * 0.9).toFixed(6))));
		assert.ok(!log.some(([call, text]) => call === "fillText" && text === "HELLO BIG WIDE WORLD"));
	} finally {
		unregisterCaptionAnimation("acme/shout");
	}
	// With the plugin gone the saved caption is static text again, and nothing throws.
	assert.deepEqual(drawExportSubtitle(subtitle, 2.5, 1), still);
});

test("a frame is drawn at the export's scale: twice the frame, twice every size", () => {
	const subtitle = frameCases("fade")[2][1];
	const draw = (scale: number) => {
		const { ctx, log } = recordingContext();
		drawSubtitle(ctx, subtitle, 640 * scale, 360 * scale, 2.125, scale);
		return log;
	};
	const once = draw(1);
	const twice = draw(2);
	assert.equal(once.length, twice.length, "the same calls");
	const fontPx = (log: DrawLog) => Number(/(\d+(?:\.\d+)?)px/.exec(String(log.find(([call]) => call === "=font")?.[1]))?.[1]);
	assert.equal(fontPx(once), 36);
	assert.equal(fontPx(twice), 72);
	const first = (log: DrawLog, call: string) => (log.find(([name]) => name === call) ?? [call]) as unknown[];
	const doubled = (values: unknown[]) => values.map((n) => (n as number) * 2);
	// The plate, every word and the outline are twice the size, twice as far from the corner.
	assert.deepEqual(first(twice, "roundRect").slice(1), doubled(first(once, "roundRect").slice(1)));
	assert.deepEqual(first(twice, "fillText").slice(2), doubled(first(once, "fillText").slice(2)));
	assert.deepEqual(first(twice, "=lineWidth").slice(1), doubled(first(once, "=lineWidth").slice(1)));
	assert.deepEqual(first(twice, "=shadowBlur").slice(1), doubled(first(once, "=shadowBlur").slice(1)));
	assert.equal(first(once, "=shadowBlur")[1], 8);
});

test("each of the five older animations and plain text are drawn at the export's scale, once", () => {
	// Whole pixels are rounded, so a size may be off by the rounding of the parts it is made of.
	const ROUNDING = 6;
	const SIZES = new Set(["roundRect", "fillRect", "fillText", "strokeText", "moveTo", "lineTo", "quadraticCurveTo", "translate", "=lineWidth", "=shadowBlur", "=shadowOffsetX", "=shadowOffsetY"]);
	let compared = 0;
	for (const c of exportCases()) {
		if (c.scale !== 1) continue;
		for (const scale of [0.5, 2]) {
			const draw = (s: number) => {
				const { ctx, log } = recordingContext();
				drawSubtitle(ctx, c.subtitle, 640 * s, 360 * s, 2.3, s);
				return log;
			};
			const [plain, scaled] = [draw(1), draw(scale)];
			const what = `${c.name} at x${scale}`;
			assert.deepEqual(scaled.map(([call]) => call), plain.map(([call]) => call), `${what}: the same calls`);
			for (const [i, [call, ...args]] of plain.entries()) {
				const now = scaled[i].slice(1);
				if (call === "=font") {
					const px = (font: unknown) => Number(/(\d+(?:\.\d+)?)px/.exec(String(font))?.[1]);
					assert.ok(Math.abs(px(now[0]) - px(args[0]) * scale) <= 1, `${what}: ${args[0]} became ${now[0]}`);
				} else if (SIZES.has(call)) {
					for (const [k, value] of args.entries()) {
						if (typeof value !== "number") assert.equal(now[k], value, what);
						else assert.ok(Math.abs((now[k] as number) - value * scale) <= ROUNDING, `${what}: ${call} ${value} became ${now[k]}`);
					}
				} else assert.deepEqual(now, args, `${what}: ${call}`);
				compared++;
			}
		}
	}
	assert.ok(compared > 1000);
});

test("slide left and right move a word sideways in the export", () => {
	const at = (direction: string, time: number) => {
		const subtitle: Subtitle = { ...frameCases("slide", direction)[0][1], captionStyle: { font: { size: 40 }, animation: { style: "slide", direction } } };
		return drawExportSubtitle(subtitle, time, 1).filter(([call]) => call === "fillText") as Array<[string, string, number, number]>;
	};
	const home = at("left", 2.9);
	const fromRight = at("left", 2);
	const fromLeft = at("right", 2);
	// The word that starts at 2s ("big") is 20px to one side of where it ends up, on its own line.
	assert.equal(fromRight[1][1], "big");
	assert.equal(fromRight[1][2] - home[1][2], 20);
	assert.equal(fromLeft[1][2] - home[1][2], -20);
	assert.equal(fromRight[1][3], home[1][3]);
	// The word before it is home already.
	assert.deepEqual(fromRight[0], home[0]);
});
