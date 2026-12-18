/**
 * A countdown (or count-up) timer, the first kind written only against the
 * clip-kind interface. It depends on time,
 * so it proves the host hands every frame its own moment.
 *
 * Drawing is synchronous text on a canvas, so the preview and export draw the
 * same frame with no loading step.
 */

import type { PluginClip, PluginClipKind } from "@actioneditor/core";

export const COUNTDOWN_CLIP_KIND = "builtin/countdown";

export interface CountdownData {
	/** Seconds counted. */
	seconds: number;
	direction: "down" | "up";
	format: "auto" | "ss" | "mm:ss" | "hh:mm:ss";
	color: string;
	/** `#00000000` for none. */
	background: string;
	font: "sans" | "serif" | "mono";
	bold: boolean;
	/** Shown instead of zero once a count down ends; empty keeps the zero. */
	endText: string;
}

const FONT_STACK: Record<CountdownData["font"], string> = {
	sans: "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
	serif: "Georgia, 'Times New Roman', serif",
	mono: "'JetBrains Mono', 'SFMono-Regular', Menlo, Consolas, monospace",
};

const MAX_SECONDS = 24 * 3600 - 1;

const pad = (n: number) => String(n).padStart(2, "0");

/** The words shown `localTime` seconds into the clip. Pure, for tests. */
export function countdownText(data: CountdownData, localTime: number): string {
	const total = Math.max(0, Math.min(MAX_SECONDS, data.seconds));
	const elapsed = Math.max(0, localTime);
	// A count down shows the whole second it is in (10 for the first second);
	// a count up shows whole seconds passed.
	const value =
		data.direction === "down" ? Math.max(0, Math.ceil(total - elapsed - 1e-6)) : Math.min(total, Math.floor(elapsed + 1e-6));
	if (data.direction === "down" && value === 0 && data.endText) return data.endText;
	const h = Math.floor(value / 3600);
	const m = Math.floor((value % 3600) / 60);
	const s = value % 60;
	const format = data.format === "auto" ? (total >= 3600 ? "hh:mm:ss" : total >= 60 ? "mm:ss" : "ss") : data.format;
	if (format === "ss") return String(value);
	if (format === "mm:ss") return `${pad(Math.floor(value / 60))}:${pad(s)}`;
	return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;

function makeCanvas(w: number, h: number): AnyCanvas | null {
	if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
	if (typeof document !== "undefined") {
		const c = document.createElement("canvas");
		c.width = w;
		c.height = h;
		return c;
	}
	return null;
}

const canvases = new Map<string, AnyCanvas>();

function draw(clip: PluginClip<CountdownData>, t: number, w: number, h: number): AnyCanvas | null {
	const width = Math.max(1, Math.round(w));
	const height = Math.max(1, Math.round(h));
	let canvas = canvases.get(clip.id) ?? null;
	if (!canvas || canvas.width !== width || canvas.height !== height) {
		canvas = makeCanvas(width, height);
		if (!canvas) return null;
		canvases.set(clip.id, canvas);
	}
	const ctx = canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
	if (!ctx) return null;
	const data = clip.data;
	ctx.clearRect(0, 0, width, height);
	if (data.background && !/^#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)$/i.test(data.background)) {
		ctx.fillStyle = data.background;
		ctx.fillRect(0, 0, width, height);
	}
	const text = countdownText(data, t - clip.startTime);
	const family = FONT_STACK[data.font] ?? FONT_STACK.sans;
	const weight = data.bold ? "700" : "400";
	// Fit the text to the box: start from the height, shrink to the width.
	let size = height * 0.8;
	ctx.font = `${weight} ${size}px ${family}`;
	const measured = ctx.measureText(text).width;
	if (measured > width * 0.92) size *= (width * 0.92) / measured;
	ctx.font = `${weight} ${Math.max(1, size)}px ${family}`;
	ctx.fillStyle = data.color;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	ctx.fillText(text, width / 2, height / 2);
	return canvas;
}

export const countdownClipKind: PluginClipKind<CountdownData> = {
	kind: COUNTDOWN_CLIP_KIND,
	version: 1,
	label: "Countdown",
	hostTrack: "graphics",
	fields: [
		{ key: "seconds", type: "number", label: "Seconds", min: 1, max: MAX_SECONDS, step: 1, unit: "s" },
		{
			key: "direction",
			type: "choice",
			label: "Direction",
			options: [
				{ value: "down", label: "Count down" },
				{ value: "up", label: "Count up" },
			],
		},
		{
			key: "format",
			type: "choice",
			label: "Format",
			options: [
				{ value: "auto", label: "Automatic" },
				{ value: "ss", label: "Seconds" },
				{ value: "mm:ss", label: "Minutes and seconds" },
				{ value: "hh:mm:ss", label: "Hours, minutes and seconds" },
			],
		},
		{ key: "color", type: "color", label: "Colour" },
		{ key: "background", type: "color", label: "Background", allowNone: true },
		{
			key: "font",
			type: "choice",
			label: "Font",
			options: [
				{ value: "sans", label: "Sans serif" },
				{ value: "serif", label: "Serif" },
				{ value: "mono", label: "Monospace" },
			],
		},
		{ key: "bold", type: "boolean", label: "Bold" },
		{ key: "endText", type: "text", label: "Text at zero", maxLength: 40 },
	],
	// A box in the middle of the frame, not the whole of it.
	defaultScale: { x: 0.3, y: 0.2 },
	defaults: () => ({
		seconds: 10,
		direction: "down",
		format: "auto",
		// White on a translucent dark box reads on light and dark pictures alike.
		color: "#ffffff",
		background: "#00000099",
		font: "sans",
		bold: true,
		endText: "",
	}),
	naturalDuration: (data) => Math.max(1, data.seconds),
	budgetBytes: 1024,
	render: async (clip, t, w, h) => draw(clip, t, w, h),
	renderSync: (clip, t, w, h) => draw(clip, t, w, h),
	dispose: (clipId) => {
		canvases.delete(clipId);
	},
};
