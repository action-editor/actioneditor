/**
 * video-template/themes.ts — Curated slide themes + LLM palette fallback.
 *
 * Mirrors the "fixed professional palette" idea from grog3Pro.py and presenton's
 * named templates: a small library of cohesive color/font combos. When the user
 * picks no preset, `resolveTheme` asks the local LLM for a palette and validates
 * the hex values, falling back to a safe default on any failure.
 */

import { type LlmLease, withLlm } from "../browser-ai/llm-session";
import type { ResolvedTheme, VideoTemplateSettings } from "./types";

// Fonts kept to families that render reliably in the export engine.
const HEADING_FONT = "Montserrat";
const BODY_FONT = "Open Sans";

export const THEME_PRESETS: ResolvedTheme[] = [
	{
		id: "deep-blue",
		name: "Deep Blue",
		background: "#0a2540",
		backgroundGradient: "#06182b",
		title: "#ffffff",
		body: "#dbe7f3",
		accent: "#4aa8ff",
		headingFont: HEADING_FONT,
		bodyFont: BODY_FONT,
	},
	{
		id: "midnight",
		name: "Midnight",
		background: "#111118",
		backgroundGradient: "#1d1d2b",
		title: "#ffffff",
		body: "#c9c9d6",
		accent: "#a16bff",
		headingFont: HEADING_FONT,
		bodyFont: BODY_FONT,
	},
	{
		id: "sunset",
		name: "Sunset",
		background: "#2b1530",
		backgroundGradient: "#5a1f3d",
		title: "#fff4ec",
		body: "#f3d9e4",
		accent: "#ff8a5c",
		headingFont: HEADING_FONT,
		bodyFont: BODY_FONT,
	},
	{
		id: "forest",
		name: "Forest",
		background: "#0f2a1d",
		backgroundGradient: "#06160f",
		title: "#f1fff5",
		body: "#cfe9d8",
		accent: "#46d39a",
		headingFont: HEADING_FONT,
		bodyFont: BODY_FONT,
	},
	{
		id: "clean-light",
		name: "Clean Light",
		background: "#f7f8fb",
		backgroundGradient: "#e9edf5",
		title: "#15233b",
		body: "#33415c",
		accent: "#2563eb",
		headingFont: HEADING_FONT,
		bodyFont: BODY_FONT,
	},
	{
		id: "mono-bold",
		name: "Mono Bold",
		background: "#000000",
		backgroundGradient: "#161616",
		title: "#ffffff",
		body: "#d4d4d4",
		accent: "#ffd400",
		headingFont: HEADING_FONT,
		bodyFont: BODY_FONT,
	},
];

export const DEFAULT_THEME: ResolvedTheme = THEME_PRESETS[0];

const HEX_RE = /^#([0-9a-fA-F]{6})$/;

function isHex(s: unknown): s is string {
	return typeof s === "string" && HEX_RE.test(s.trim());
}

/** Extract the first 6-digit hex color from a string, or null. */
function firstHex(s: string): string | null {
	const m = s.match(/#([0-9a-fA-F]{6})/);
	return m ? `#${m[1].toLowerCase()}` : null;
}

/**
 * Resolve the theme for a generation run. If a preset is selected, return it.
 * Otherwise ask the LLM for a palette based on the topic, validate, and fall
 * back to the default theme on any problem.
 */
export async function resolveTheme(
	settings: Pick<VideoTemplateSettings, "themeId">,
	topic: string,
): Promise<ResolvedTheme> {
	const presetId = (settings.themeId || "").trim();
	if (presetId) {
		const preset = THEME_PRESETS.find((t) => t.id === presetId);
		if (preset) return preset;
	}

	// No preset → try an LLM-generated palette.
	try {
		const palette = await withLlm(
			{ task: "contentWriting", reason: "theme palette", priority: "background" },
			(lease) => generatePaletteWithLlm(lease, topic),
		);
		if (palette) return palette;
	} catch (err) {
		console.warn("[video-template] LLM palette generation failed; using default theme:", err);
	}

	return DEFAULT_THEME;
}

/**
 * Ask the LLM for a 4-color palette (one color per line, plain text) and build a
 * theme from it. Plain-text-per-field generation is far more reliable on local
 * models than JSON (same lesson as social-meta-llm.ts).
 */
async function generatePaletteWithLlm(
	lease: Pick<LlmLease, "complete">,
	topic: string,
): Promise<ResolvedTheme | null> {
	const ask = async (role: string): Promise<string | null> => {
		const prompt =
			`You are a brand designer choosing colors for a short video about "${topic}".\n` +
			`Reply with ONLY a single 6-digit hex color (for example #1a2b3c) for the ${role}.\n` +
			`No words, no explanation, just the hex code.`;
		const out = await lease.complete(prompt, { maxTokens: 16, temperature: 0.4 });
		return firstHex(out || "");
	};

	const background = await ask("dark background color");
	const accent = await ask("bright accent color that contrasts the background");
	if (!isHex(background) || !isHex(accent)) return null;

	// Pick readable text colors from the background's luminance.
	const isDark = relativeLuminance(background) < 0.5;
	const title = isDark ? "#ffffff" : "#15233b";
	const body = isDark ? "#e2e8f0" : "#33415c";

	return {
		id: "llm-generated",
		name: "AI Palette",
		background,
		backgroundGradient: shade(background, isDark ? 0.85 : 1.06),
		title,
		body,
		accent,
		headingFont: HEADING_FONT,
		bodyFont: BODY_FONT,
	};
}

// ─── Color helpers ───────────────────────────────────────────────────────────

function hexToRgb(hex: string): [number, number, number] {
	const h = hex.replace("#", "");
	return [
		parseInt(h.slice(0, 2), 16),
		parseInt(h.slice(2, 4), 16),
		parseInt(h.slice(4, 6), 16),
	];
}

function relativeLuminance(hex: string): number {
	const [r, g, b] = hexToRgb(hex).map((c) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Multiply each channel by `factor` (clamped) to derive a gradient stop. */
function shade(hex: string, factor: number): string {
	const rgb = hexToRgb(hex).map((c) => Math.max(0, Math.min(255, Math.round(c * factor))));
	return `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}
