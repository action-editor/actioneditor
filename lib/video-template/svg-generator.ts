/**
 * video-template/svg-generator.ts — Generate a single self-contained <svg> from
 * a slide's `svgConcept` + the user's SVG controls via the in-browser LLM.
 *
 * Hardening (GenSvg / SVG-ORA-Studio style):
 *   - prompt constrains output to ONE <svg> with a viewBox + an allowlisted
 *     element set,
 *   - `sanitizeSvg` strips scripts/foreignObject/event handlers/external refs,
 *   - parse/validate + retry-on-invalid,
 *   - deterministic fallback shape so a graphic is ALWAYS produced.
 */

import { acquireLlm, type LlmLease } from "../browser-ai/llm-session";
import { BrowserLLMEngine } from "../llm/engine";
import type { ResolvedTheme, VideoTemplateSettings } from "./types";

const ALLOWED_TAGS = new Set([
	"svg",
	"g",
	"path",
	"circle",
	"rect",
	"ellipse",
	"line",
	"polyline",
	"polygon",
	"defs",
	"lineargradient",
	"radialgradient",
	"stop",
	"title",
	"desc",
]);

export interface GenerateSvgOptions {
	concept: string;
	settings: VideoTemplateSettings;
	theme: ResolvedTheme;
	/** Bias output toward stroke-only line art (used by the whiteboard feature). */
	strokeOnly?: boolean;
	/** Max LLM attempts before falling back. */
	maxAttempts?: number;
	/**
	 * Give up on the model after this long and return the deterministic shape.
	 *
	 * The generation is a ~1GB GGUF download followed by 1500 tokens on the CPU,
	 * neither of which reports anything. Callers that are only using the graphic as
	 * an ingredient — the talking-object body — should not be able to wait on it
	 * forever, which is how `editor_add_presenter` came to sit at one percentage
	 * for minutes with a usable fallback one line away.
	 */
	timeoutMs?: number;
}

/** Resolve the accent color to use for the graphic. */
export function resolveSvgColor(settings: VideoTemplateSettings, theme: ResolvedTheme): string {
	if (settings.svgColorMode === "custom" && settings.svgColor) return settings.svgColor;
	return theme.accent || "#6d28d9";
}

// ─── Prompt assembly ──────────────────────────────────────────────────────────
//
// Ported from SVG ORA Studio's generation logic (services/geminiService.ts):
// a detailed "world-class SVG expert" system instruction covering style,
// composition, color harmony, stroke, complexity and — crucially — a
// "fill the canvas, minimal margins" rule, plus a structured user prompt that
// restates every control. Adapted for our in-browser engine: split into a
// system + user message (better instruction-following on code-capable models),
// a fixed 0..100 viewBox, and an element allowlist that matches `sanitizeSvg`.

function complexityGuidance(complexity: string): string {
	switch (complexity) {
		case "minimal":
			return "Minimal: use few paths, simple shapes, abstract.";
		case "detailed":
			return "Detailed: intricate paths, shading, texture, complex geometry, subtle gradients.";
		default:
			return "Medium: balanced detail, standard iconography.";
	}
}

/** SVG ORA-style "system instruction": the persona + hard rules. */
export function buildSvgSystemPrompt(opts: GenerateSvgOptions): string {
	const { concept, settings, theme } = opts;
	const color = resolveSvgColor(settings, theme);
	const style = settings.svgStyle || "flat";
	const complexity = settings.svgComplexity || "medium";
	const stroke = opts.strokeOnly ? "thin" : settings.svgStrokeStyle || "filled";
	const viewpoint =
		settings.svgViewpoint && settings.svgViewpoint !== "none"
			? settings.svgViewpoint
			: "Optimized for subject";
	const mood = settings.svgMood && settings.svgMood !== "none" ? settings.svgMood : "Neutral";

	const strokeRule = opts.strokeOnly
		? 'STROKE-ONLY line art: every element MUST use fill="none" and a visible stroke. No filled areas.'
		: stroke === "outline" || stroke === "thin"
			? "Prefer outlined shapes with visible, clean strokes."
			: "Prefer solid, confidently filled shapes.";

	return (
		`Generate one self-contained SVG of: "${concept}".\n` +
		`Style: ${style}. Viewpoint: ${viewpoint}. Mood: ${mood}. ` +
		`Primary color: ${color}. ${strokeRule} ${complexityGuidance(complexity)}\n` +
		`Rules:\n` +
		`- Reply with ONLY the SVG. First characters must be <svg, last must be </svg>. ` +
		`No markdown fences, no prose, no XML declaration.\n` +
		`- Exactly one root <svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">.\n` +
		`- Allowed elements only: path, circle, rect, ellipse, line, polyline, polygon, g, defs, linearGradient, radialGradient, stop.\n` +
		`- No <script>, <foreignObject>, <image>, <text>, external URLs, fonts, or event handlers.\n` +
		`- At most 60 elements. Fill the viewBox; keep margins tiny. Close every tag. Static art only.`
	);
}

/** SVG ORA-style user message: restate the concept + every control. */
export function buildSvgUserPrompt(opts: GenerateSvgOptions): string {
	const { concept, settings, theme } = opts;
	const color = resolveSvgColor(settings, theme);
	const style = settings.svgStyle || "flat";
	const complexity = settings.svgComplexity || "medium";
	const stroke = opts.strokeOnly ? "thin" : settings.svgStrokeStyle || "filled";
	const viewpoint =
		settings.svgViewpoint && settings.svgViewpoint !== "none" ? settings.svgViewpoint : "subject-optimized";
	const mood = settings.svgMood && settings.svgMood !== "none" ? settings.svgMood : "neutral";

	return (
		`Create an SVG illustration of: "${concept}".\n` +
		`Style: ${style}.\n` +
		`Viewpoint: ${viewpoint}.\n` +
		`Mood: ${mood}.\n` +
		`Primary color: ${color}.\n` +
		`Stroke style: ${stroke}.\n` +
		`Complexity: ${complexity}.\n` +
		`Fill the canvas with minimal margins. At most 60 elements. ` +
		`Start with <svg and end with </svg>. No markdown.`
	);
}

/** @deprecated Kept for callers that want a single combined prompt string. */
export function buildSvgPrompt(opts: GenerateSvgOptions): string {
	return `${buildSvgSystemPrompt(opts)}\n\n${buildSvgUserPrompt(opts)}\n\nBegin the SVG now:`;
}

// ─── Sanitize ─────────────────────────────────────────────────────────────────

/**
 * Strip dangerous/unsupported constructs. Works with DOMParser when available,
 * falling back to regex-based scrubbing in non-DOM contexts.
 */
export function sanitizeSvg(raw: string): string | null {
	if (!raw) return null;
	// Extract the first <svg>...</svg> block.
	const match = raw.match(/<svg[\s\S]*?<\/svg>/i);
	let svg = match ? match[0] : raw;

	// Regex pre-scrub (defense-in-depth + non-DOM contexts).
	svg = svg
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
		.replace(/<image\b[^>]*>/gi, "")
		.replace(/\son\w+\s*=\s*"[^"]*"/gi, "")
		.replace(/\son\w+\s*=\s*'[^']*'/gi, "")
		.replace(/(href|xlink:href)\s*=\s*"(?!#)[^"]*"/gi, "")
		.replace(/(href|xlink:href)\s*=\s*'(?!#)[^']*'/gi, "")
		// Unquoted values are an XML parse error, so the DOMParser path below rejects
		// them outright — but the non-DOM path returns this string as-is, so scrub the
		// unquoted forms here too.
		.replace(/\son\w+\s*=\s*[^\s>]+/gi, "")
		.replace(/\s(href|xlink:href)\s*=\s*(?!["'#])[^\s>]+/gi, "")
		.replace(/url\(\s*['"]?https?:[^)]*\)/gi, "none");

	if (typeof DOMParser === "undefined") {
		return svg.includes("<svg") ? ensureSvgAttrs(svg) : null;
	}

	try {
		const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
		const parserError = doc.querySelector("parsererror");
		if (parserError) return null;
		const root = doc.documentElement;
		if (!root || root.nodeName.toLowerCase() !== "svg") return null;

		// Walk + drop disallowed elements/attributes.
		const scrubAttrs = (el: Element) => {
			for (const attr of Array.from(el.attributes)) {
				const name = attr.name.toLowerCase();
				const val = attr.value;
				if (name.startsWith("on")) el.removeAttribute(attr.name);
				else if ((name === "href" || name === "xlink:href") && !val.startsWith("#"))
					el.removeAttribute(attr.name);
				else if (/url\(\s*['"]?https?:/i.test(val))
					el.setAttribute(attr.name, val.replace(/url\([^)]*\)/gi, "none"));
			}
		};
		const walk = (el: Element) => {
			for (const child of Array.from(el.children)) {
				const tag = child.nodeName.toLowerCase();
				if (!ALLOWED_TAGS.has(tag)) {
					child.remove();
					continue;
				}
				scrubAttrs(child);
				walk(child);
			}
		};
		// The root <svg> carries attributes too (e.g. onload), so scrub it as well.
		scrubAttrs(root);
		walk(root);

		if (!root.getAttribute("viewBox")) root.setAttribute("viewBox", "0 0 100 100");
		root.setAttribute("xmlns", "http://www.w3.org/2000/svg");

		const out = new XMLSerializer().serializeToString(root);
		return out;
	} catch {
		return svg.includes("<svg") ? ensureSvgAttrs(svg) : null;
	}
}

function ensureSvgAttrs(svg: string): string {
	let out = svg;
	if (!/viewBox=/.test(out)) out = out.replace(/<svg/i, '<svg viewBox="0 0 100 100"');
	if (!/xmlns=/.test(out)) out = out.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
	return out;
}

/** A minimal validity check: has an <svg>, a viewBox, and at least one shape. */
export function validateSvg(svg: string | null): svg is string {
	if (!svg) return false;
	if (!/<svg[\s>]/i.test(svg)) return false;
	if (!/viewBox=/i.test(svg)) return false;
	return /<(path|circle|rect|ellipse|line|polyline|polygon)\b/i.test(svg);
}

// ─── Fallback shape ───────────────────────────────────────────────────────────

export function fallbackSvg(color: string, strokeOnly = false): string {
	if (strokeOnly) {
		return (
			`<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">` +
			`<circle cx="50" cy="50" r="34" fill="none" stroke="${color}" stroke-width="3"/>` +
			`<path d="M35 52 l10 10 l22 -26" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>` +
			`</svg>`
		);
	}
	return (
		`<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">` +
		`<circle cx="50" cy="50" r="36" fill="${color}" opacity="0.15"/>` +
		`<circle cx="50" cy="50" r="24" fill="${color}" opacity="0.35"/>` +
		`<circle cx="50" cy="50" r="12" fill="${color}"/>` +
		`</svg>`
	);
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Generate a sanitized, validated SVG for a concept. Always resolves to a
 * usable SVG string (deterministic fallback on any failure).
 */
export async function generateSvg(opts: GenerateSvgOptions): Promise<string> {
	const color = resolveSvgColor(opts.settings, opts.theme);
	const engine = BrowserLLMEngine.getInstance();
	if (!opts.concept?.trim()) {
		return fallbackSvg(color, opts.strokeOnly);
	}
	const deadline =
		typeof opts.timeoutMs === "number" ? Date.now() + opts.timeoutMs : null;
	/** Resolves to null once the deadline passes, so the caller can fall back. */
	const bounded = async <T>(work: Promise<T>): Promise<T | null> => {
		if (!deadline) return work;
		const left = deadline - Date.now();
		if (left <= 0) return null;
		return Promise.race([
			work,
			new Promise<null>((resolve) => setTimeout(() => resolve(null), left)),
		]);
	};

	let lease: LlmLease;
	try {
		const load = acquireLlm({ task: "svgGraphics", reason: "svg generator" });
		const got = await bounded(load);
		if (got === null) {
			console.warn("[svg-generator] model load outran its budget; using fallback");
			// The load finishes in the background; its lease must not pin the model.
			void load.then(
				(l) => l.release(),
				() => {},
			);
			return fallbackSvg(color, opts.strokeOnly);
		}
		lease = got;
	} catch {
		return fallbackSvg(color, opts.strokeOnly);
	}
	try {
	const attempts = Math.max(1, opts.maxAttempts ?? 2);
	const systemPrompt = buildSvgSystemPrompt(opts);
	const userPrompt = buildSvgUserPrompt(opts);
	for (let i = 0; i < attempts; i++) {
		try {
			const raw = await bounded(
				// Through the lease: the device's SVG model, or the account's own key.
				lease.complete(userPrompt, {
					systemPrompt,
					maxTokens: 3072,
					// SVG ORA Studio uses a low temperature (0.4) for precise output;
					// nudge up only on retry to escape a bad first draft.
					temperature: i === 0 ? 0.4 : 0.7,
				}),
			);
			if (raw === null) {
				console.warn("[svg-generator] generation outran its budget; using fallback");
				break;
			}
			const clean = sanitizeSvg(raw || "");
			if (validateSvg(clean)) return clean;
		} catch (err) {
			console.warn("[svg-generator] attempt failed:", err);
		}
	}
	return fallbackSvg(color, opts.strokeOnly);
	} finally {
		lease.release();
	}
}
