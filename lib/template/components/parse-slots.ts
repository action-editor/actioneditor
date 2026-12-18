import { MAX_BULLETS, MAX_IMAGES } from "./types";

/** Split BODY on newlines, markdown bullets, or numbered lists. */
export function parseBulletLines(raw: string | string[] | undefined): string[] {
	if (Array.isArray(raw)) {
		return raw
			.map((s) => String(s).trim())
			.filter(Boolean)
			.slice(0, MAX_BULLETS);
	}
	const text = String(raw ?? "").replace(/\r\n/g, "\n");
	if (!text.trim()) return [];
	const lines = text
		.split("\n")
		.map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim())
		.filter(Boolean);
	return lines.slice(0, MAX_BULLETS);
}

export function parseMediaUrls(raw: string | string[] | undefined): string[] {
	if (Array.isArray(raw)) {
		return raw
			.map((s) => String(s).trim())
			.filter(Boolean)
			.slice(0, MAX_IMAGES);
	}
	const text = String(raw ?? "").trim();
	if (!text) return [];
	if (text.includes("\n") || text.includes(",")) {
		return text
			.split(/[\n,]+/)
			.map((s) => s.trim())
			.filter(Boolean)
			.slice(0, MAX_IMAGES);
	}
	return [text];
}

export function asString(raw: string | string[] | undefined): string {
	if (Array.isArray(raw)) return raw.map(String).join("\n");
	return String(raw ?? "");
}

/**
 * Bracketed names in a storyboard `visual` line — "[Coin 1] and [Coin 2] fall
 * into [the pool]" → ["Coin 1", "Coin 2", "the pool"] — each once, in order.
 */
export function parseBracketedNames(raw: string | null | undefined): string[] {
	const text = String(raw ?? "");
	const out: string[] = [];
	const seen = new Set<string>();
	for (const m of text.matchAll(/\[([^[\]]{1,80})\]/g)) {
		const name = m[1].replace(/\s+/g, " ").trim();
		if (!name) continue;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(name);
	}
	return out;
}
