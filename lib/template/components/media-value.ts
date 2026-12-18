/**
 * A media slot value that may not be a URL yet. Slot values are strings today,
 * so a slide or a storyboard that wants an AI picture, an AI video or one of
 * the deck's attached assets writes one of these in the slot instead:
 *
 *   "https://…"                                   a URL (or several)
 *   "ai_image: a red coin on a white table"        make a picture
 *   "ai_video: the coin spins, 5 s"                make a short video
 *   "attached:2"                                   the deck's third attached asset
 *   '{"from":"ai_image","prompt":"…","name":"Coin 1","removeBackground":true}'
 *
 * The scene is composed with a plate the moment it is planned; the slot is
 * filled when the generation job reports done ("put the URL on mediaUrl and
 * continue", docs/mcp/template-components.md). Pure and browser-safe.
 */

import type { BrandGuide } from "@/lib/pipeline/brand-guide";

export type MediaValue =
	| string
	| string[]
	| { from: "ai_image"; prompt?: string; name?: string; removeBackground?: boolean }
	| { from: "ai_video"; prompt?: string; seconds?: 5; name?: string }
	| { from: "attached"; index: number };

export type PendingMedia = {
	from: "ai_image" | "ai_video";
	prompt?: string;
	name?: string;
	removeBackground?: boolean;
	seconds?: 5;
};

export interface ResolvedMedia {
	src: string;
	/** The generation the slot is waiting on; absent once a URL is in. */
	pending?: PendingMedia;
	/** `src` is the fallback plate, not the slot's own picture. */
	fallback: boolean;
}

export interface ResolveMediaContext {
	/** The deck's attached assets, by index. */
	attached: string[];
	/** Finished generations by asset name (or prompt when unnamed). */
	generated: Map<string, string>;
	fallbackPlate: string;
}

const URL_LIKE = /^(https?:|data:|blob:|local:|\/)/i;

function cleanPrompt(raw: unknown, max = 400): string | undefined {
	const s = String(raw ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
	return s || undefined;
}

function cleanName(raw: unknown): string | undefined {
	return cleanPrompt(raw, 80);
}

function fromObject(o: Record<string, unknown>): MediaValue | null {
	const from = typeof o.from === "string" ? o.from : "";
	if (from === "ai_image") {
		return {
			from,
			...(cleanPrompt(o.prompt) ? { prompt: cleanPrompt(o.prompt) } : {}),
			...(cleanName(o.name) ? { name: cleanName(o.name) } : {}),
			...(typeof o.removeBackground === "boolean" ? { removeBackground: o.removeBackground } : {}),
		};
	}
	if (from === "ai_video") {
		return {
			from,
			...(cleanPrompt(o.prompt) ? { prompt: cleanPrompt(o.prompt) } : {}),
			...(cleanName(o.name) ? { name: cleanName(o.name) } : {}),
			seconds: 5,
		};
	}
	if (from === "attached") {
		const index = Number(o.index);
		if (Number.isInteger(index) && index >= 0) return { from, index };
		return null;
	}
	return null;
}

/**
 * Read a slot value. JSON objects, the `ai_image:` / `ai_video:` / `attached:N`
 * shorthands and plain URLs (one, or comma / newline separated) all parse;
 * anything else comes back as the trimmed string so the caller can still show it.
 */
export function parseMediaValue(raw: unknown): MediaValue {
	if (Array.isArray(raw)) {
		return raw.map((s) => String(s ?? "").trim()).filter(Boolean);
	}
	if (raw && typeof raw === "object") {
		return fromObject(raw as Record<string, unknown>) ?? "";
	}
	const text = String(raw ?? "").trim();
	if (!text) return "";
	if (text.startsWith("{")) {
		try {
			const parsed = JSON.parse(text) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const v = fromObject(parsed as Record<string, unknown>);
				if (v) return v;
			}
		} catch {
			// fall through: not JSON after all
		}
	}
	const short = text.match(/^(ai_image|ai_video|attached)\s*:\s*(.*)$/is);
	if (short) {
		const kind = short[1].toLowerCase();
		const rest = short[2].trim();
		if (kind === "attached") {
			const index = Number.parseInt(rest, 10);
			return Number.isInteger(index) && index >= 0 ? { from: "attached", index } : "";
		}
		// "ai_image: Coin 1 | a gold coin on white" names the asset before the bar.
		const bar = rest.split("|");
		const name = bar.length > 1 ? cleanName(bar[0]) : undefined;
		const prompt = cleanPrompt(bar.length > 1 ? bar.slice(1).join("|") : rest);
		if (kind === "ai_image") {
			return { from: "ai_image", ...(prompt ? { prompt } : {}), ...(name ? { name } : {}) };
		}
		return { from: "ai_video", ...(prompt ? { prompt } : {}), ...(name ? { name } : {}), seconds: 5 };
	}
	if (text.includes("\n") || (text.includes(",") && !URL_LIKE.test(text))) {
		return text
			.split(/[\n,]+/)
			.map((s) => s.trim())
			.filter(Boolean);
	}
	return text;
}

/** True when the value still needs a generation or an attachment to become a URL. */
export function isPendingMediaValue(value: MediaValue): boolean {
	return typeof value === "object" && !Array.isArray(value) && (value.from === "ai_image" || value.from === "ai_video");
}

/** The key a finished generation is filed under: its name, else its prompt. */
export function generatedKey(value: PendingMedia): string {
	return (value.name ?? value.prompt ?? "").trim();
}

/**
 * A URL for the slot now: the value itself, the attached asset, the finished
 * generation, or the fallback plate with `pending` saying what is being made.
 */
export function resolveMediaValue(value: MediaValue, ctx: ResolveMediaContext): ResolvedMedia {
	if (Array.isArray(value)) {
		const first = value.find(Boolean);
		return first ? { src: first, fallback: false } : { src: ctx.fallbackPlate, fallback: true };
	}
	if (typeof value === "string") {
		return value.trim() ? { src: value.trim(), fallback: false } : { src: ctx.fallbackPlate, fallback: true };
	}
	if (value.from === "attached") {
		const src = ctx.attached[value.index];
		return src ? { src, fallback: false } : { src: ctx.fallbackPlate, fallback: true };
	}
	const pending: PendingMedia =
		value.from === "ai_image"
			? { from: "ai_image", ...(value.prompt ? { prompt: value.prompt } : {}), ...(value.name ? { name: value.name } : {}), ...(value.removeBackground != null ? { removeBackground: value.removeBackground } : {}) }
			: { from: "ai_video", ...(value.prompt ? { prompt: value.prompt } : {}), ...(value.name ? { name: value.name } : {}), seconds: 5 };
	const key = generatedKey(pending);
	const done = key ? ctx.generated.get(key) : undefined;
	if (done) return { src: done, fallback: false };
	return { src: ctx.fallbackPlate, pending, fallback: true };
}

/** The brand colour a plate takes: secondary, then primary, then a dark neutral. */
export function plateColorFor(brand?: BrandGuide | null): string {
	const c = brand?.colors;
	const pick = c?.secondary ?? c?.primary ?? "";
	return /^#[0-9a-fA-F]{6}$/.test(pick) ? pick : "#1a1d24";
}

/**
 * A solid plate as a `data:` SVG, so the scene composes before the picture
 * exists. A video slot gets a 16:9 plate, a picture slot a square one.
 */
export function fallbackPlateFor(kind: "ai_image" | "ai_video" | "attached" | "image" | "video", brand?: BrandGuide | null): string {
	const color = plateColorFor(brand);
	const wide = kind === "ai_video" || kind === "video";
	const w = wide ? 1600 : 1080;
	const h = wide ? 900 : 1080;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${color}"/></svg>`;
	return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** True when a slot holds the plate `fallbackPlateFor` made. */
export function isFallbackPlate(src: string | undefined): boolean {
	return typeof src === "string" && src.startsWith("data:image/svg+xml;utf8,") && decodeURIComponent(src.slice("data:image/svg+xml;utf8,".length)).includes("<rect width=");
}

/**
 * "Put the URL on mediaUrl and continue": when a job for a pending value is
 * done, the slot takes the URL. Returns the next value, or the same one when
 * the job is for something else.
 */
export function fillMediaValue(value: MediaValue, job: { name?: string; prompt?: string; url: string }): MediaValue {
	if (!isPendingMediaValue(value) || typeof value !== "object" || Array.isArray(value)) return value;
	if (value.from === "attached") return value;
	const key = generatedKey(value as PendingMedia);
	const jobKey = (job.name ?? job.prompt ?? "").trim();
	if (!key || !jobKey || key !== jobKey) return value;
	return job.url;
}
