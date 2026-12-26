/**
 * The caption frames `test/caption-export-draw.test.ts` compares, and the fake
 * 2D context that records them.
 *
 * The export used to pick a caption's drawing with its own `switch` on
 * `animationStyle` in `VideoEngine.renderSubtitleToCanvasCtx`; it now asks the
 * caption-animation registry. Node has no canvas, so what is compared is every
 * call and property write the export makes on its context, in order, with its
 * arguments (the technique of `transition-registry.cases.ts`).
 * `test/fixtures/caption-export-draw-calls.json` holds that list as the
 * `switch` drew it, recorded before the registry was put in its place. The
 * scaled cases with a rich style were recorded again on 2026-12-26: the
 * `switch` scaled their font and plate twice.
 */

import type { CaptionStyle, Subtitle, SubtitleStyle } from "../packages/actioneditor-core/src/types/timeline";
import { VideoEngine } from "../packages/actioneditor-core/src/video/video-engine";

export type DrawLog = Array<[string, ...unknown[]]>;

function show(value: unknown): unknown {
	if (typeof value === "number") return Number(value.toFixed(6));
	return value;
}

/**
 * A 2D context that writes down what is done to it. `measureText` is the one
 * call with an answer: half the font's pixel size per character, so a layout
 * that depends on the font in force is caught when the font changes.
 */
export function recordingContext(): { ctx: OffscreenCanvasRenderingContext2D; log: DrawLog } {
	const log: DrawLog = [];
	const state: Record<string, unknown> = { globalAlpha: 1, fillStyle: "#000000", font: "10px sans-serif" };
	const ctx = new Proxy(state, {
		get(target, key) {
			if (typeof key !== "string") return undefined;
			if (key in target) return target[key];
			if (key === "measureText") {
				return (text: string) => {
					const px = Number(/(\d+(?:\.\d+)?)px/.exec(String(target.font))?.[1] ?? 10);
					log.push(["measureText", text]);
					return { width: Array.from(String(text)).length * px * 0.5 };
				};
			}
			return (...args: unknown[]) => {
				log.push([key, ...args.map(show)]);
			};
		},
		set(target, key, value) {
			if (typeof key === "string") {
				target[key] = value;
				log.push([`=${key}`, show(value)]);
			}
			return true;
		},
	});
	return { ctx: ctx as unknown as OffscreenCanvasRenderingContext2D, log };
}

const WORDS = [
	{ text: "hello", startTime: 1, endTime: 1.5 },
	{ text: "big", startTime: 1.5, endTime: 2.2 },
	{ text: "wide", startTime: 2.4, endTime: 3 },
	{ text: "world", startTime: 3, endTime: 3.4 },
	{ text: "again", startTime: 3.4, endTime: 4 },
];

const CJK_WORDS = [
	{ text: "今天", startTime: 1, endTime: 2 },
	{ text: "我", startTime: 2, endTime: 3 },
	{ text: "OK", startTime: 3, endTime: 4 },
];

const LEGACY: SubtitleStyle = {
	fontFamily: "Arial",
	fontSize: 24,
	color: "#ffffff",
	backgroundColor: "rgba(0, 0, 0, 0.75)",
	position: "bottom",
};

const RICH: CaptionStyle = {
	font: { family: "Open Sans", size: 32, color: "#ffffff", weight: 700 },
	active: { font: { color: "#efbf04" } },
	animation: { style: "karaoke" },
	display: { wordsPerLine: 2, lines: 2 },
	background: { color: "#000000", opacity: 0.6, padding: 8, borderRadius: 6 },
	align: { vertical: "bottom" },
};

const DRESSED: CaptionStyle = {
	font: { family: "Anton", size: 48, color: "#fafafa", weight: 400, opacity: 0.9 },
	active: { font: { color: "#ffff00" }, stroke: { color: "#ff0000", width: 4 } },
	display: { wordsPerLine: 3, lines: 1 },
	background: { color: "#ff0000", opacity: 0.8, padding: 12, borderRadius: 4 },
	stroke: { color: "#000000", width: 2, opacity: 0.5 },
	shadow: { color: "#00ff88", blur: 12, x: 1, y: 2 },
	border: { color: "#e91e63", width: 1, radius: 16, opacity: 0.4 },
	align: { vertical: "top", horizontal: "left" },
	textTransform: "uppercase",
};

const DRAGGED: CaptionStyle = {
	font: { family: "Montserrat", size: 38, color: "#ffffff", weight: 800 },
	active: { font: { color: "#00bcd4" } },
	display: { wordsPerLine: 4, lines: 1 },
	background: { color: "#000000", opacity: 0 },
	align: { vertical: "middle", horizontal: "right", offsetX: 0.25, offsetY: 0.8 },
	textTransform: "lowercase",
};

/** The animations the export's `switch` had a case for, and static. */
export const SWITCH_ANIMATIONS = ["none", "karaoke", "word-highlight", "word-by-word", "bounce", "typewriter"] as const;

/**
 * Ids the `switch` had no case for, which drew as static text: a ShotStack
 * name the engine has no animation under, a plugin's animation with the plugin
 * gone, and nonsense.
 */
export const UNKNOWN_ANIMATIONS = ["highlight", "acme/gone", "no-such-style"] as const;

export const TIMES = [1, 1.25, 1.5, 2.3, 3.7, 4];

export interface ExportCase {
	name: string;
	subtitle: Subtitle;
	scale: number;
}

export function exportCases(): ExportCase[] {
	const out: ExportCase[] = [];
	const base = { id: "s", text: "hello big wide world again", startTime: 1, endTime: 4 };
	const add = (name: string, more: Partial<Subtitle>, scale = 1) =>
		out.push({ name: `${name} x${scale}`, subtitle: { ...base, ...more } as Subtitle, scale });

	add("no style, no animation", {});
	add("two lines of text", { text: "hello big\nwide world", style: LEGACY });
	for (const id of SWITCH_ANIMATIONS) {
		const animationStyle = id as never;
		add(`${id} bare`, { words: WORDS, animationStyle });
		add(`${id} no words`, { animationStyle, style: LEGACY });
		add(`${id} legacy`, { words: WORDS, animationStyle, style: LEGACY });
		add(`${id} legacy top`, {
			words: WORDS,
			animationStyle,
			style: { ...LEGACY, position: "top", highlightColor: "#00ff00", upcomingColor: "#888888", wordsPerLine: 2, linesToShow: 2 },
		});
		add(`${id} legacy center`, { words: WORDS, animationStyle, style: { ...LEGACY, position: "center" } }, 2);
		add(`${id} rich`, { words: WORDS, animationStyle, style: LEGACY, captionStyle: RICH });
		add(`${id} rich`, { words: WORDS, animationStyle, captionStyle: RICH }, 1.5);
		add(`${id} dressed`, { words: WORDS, animationStyle, captionStyle: DRESSED });
		add(`${id} dressed`, { words: WORDS, animationStyle, captionStyle: DRESSED }, 2);
		add(`${id} dragged`, { words: WORDS, animationStyle, style: LEGACY, captionStyle: DRAGGED });
		add(`${id} cjk`, { text: "今天我OK", words: CJK_WORDS, animationStyle, captionStyle: RICH });
	}
	for (const id of UNKNOWN_ANIMATIONS) {
		const animationStyle = id as never;
		add(`${id} bare`, { words: WORDS, animationStyle });
		add(`${id} no words`, { animationStyle, style: LEGACY });
		add(`${id} dressed`, { words: WORDS, animationStyle, captionStyle: DRESSED }, 2);
	}
	return out;
}

type SubtitleDraw = (
	ctx: OffscreenCanvasRenderingContext2D,
	subtitle: Subtitle,
	canvasWidth: number,
	canvasHeight: number,
	time: number,
	renderScale: number,
) => void;

/** One subtitle at one time through the export's own entry point, on a 640x360 frame. */
export function drawExportSubtitle(subtitle: Subtitle, time: number, scale = 1): DrawLog {
	const { ctx, log } = recordingContext();
	// The method is private and needs nothing the constructor sets up.
	const engine = Object.create(VideoEngine.prototype) as { renderSubtitleToCanvasCtx: SubtitleDraw };
	engine.renderSubtitleToCanvasCtx(ctx, subtitle, 640, 360, time, scale);
	return log;
}

/** Every case at every time; the result is keyed `case @time`. */
export function drawAllExportCases(): Record<string, DrawLog> {
	const out: Record<string, DrawLog> = {};
	for (const c of exportCases()) {
		for (const time of TIMES) out[`${c.name} @${time}`] = drawExportSubtitle(c.subtitle, time, c.scale);
	}
	return out;
}
