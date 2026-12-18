/**
 * Parse box-LLM slideshow JSON. Kept separate from plan-deck-on-machine so
 * tests do not import fleet/ops.
 */

import type { PlannedSlide } from "@/lib/video-template/types";
import { extractJsonObject } from "./plan";

export function parseMachineDeck(text: string): PlannedSlide[] {
	const json = extractJsonObject(text);
	if (!json || typeof json !== "object") return [];
	const rec = json as { slides?: unknown };
	const raw = Array.isArray(rec.slides)
		? rec.slides
		: Array.isArray(json)
			? json
			: [];
	const out: PlannedSlide[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const heading = String(row.heading ?? row.title ?? "").trim();
		const body = String(row.body ?? row.text ?? "").trim();
		if (!heading && !body) continue;
		const kind =
			row.kind === "title" || row.kind === "outro" ? row.kind : "content";
		out.push({
			kind,
			heading: (heading || body).slice(0, 80),
			body: body.slice(0, 400),
			narration: String(row.narration ?? (body || heading)).slice(0, 400),
			imageUrl:
				typeof row.imageUrl === "string" && row.imageUrl
					? row.imageUrl
					: undefined,
			layout:
				typeof row.layout === "string"
					? (row.layout as PlannedSlide["layout"])
					: undefined,
		});
	}
	return out;
}
