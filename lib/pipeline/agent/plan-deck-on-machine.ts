/**
 * Server-side slideshow plan on a browser-editor box's in-Chrome Qwen 9B.
 * Falls back to heuristic chunks.
 */

import { completeChromeQwen9 } from "@/lib/fleet/ops";
import { heuristicDeckFromSource } from "@/lib/template/components/expand-slideshow";
import type { PlannedSlide } from "@/lib/video-template/types";
import { parseMachineDeck } from "./parse-machine-deck";

export { parseMachineDeck } from "./parse-machine-deck";

export async function planDeckOnMachine(opts: {
	instanceId: string;
	userId: string;
	topic: string;
	source: string;
	images?: string[];
	slideCount?: number;
}): Promise<PlannedSlide[]> {
	const n = Math.max(1, Math.min(12, opts.slideCount ?? 5));
	const images = (opts.images ?? []).filter(Boolean);
	const fallback = () =>
		heuristicDeckFromSource(opts.source, { slideCount: n, images });
	try {
		const llm = await completeChromeQwen9(opts.instanceId, {
			systemPrompt:
				"Plan a short video slideshow. Reply with JSON only: {\"slides\":[{\"kind\":\"content\",\"heading\":\"...\",\"body\":\"...\",\"narration\":\"...\",\"layout\":\"centered\"}]}. No markdown.",
			prompt:
				`Topic: ${opts.topic.slice(0, 120) || "Deck"}\n` +
				`Write exactly ${n} content slides from this source. One idea per slide. ` +
				`heading ≤ 8 words. body 2 short sentences. narration is spoken body.\n` +
				(images.length
					? `Image URLs (assign imageUrl on slides that need a photo):\n${images.slice(0, 8).join("\n")}\n`
					: "") +
				`SOURCE:\n${opts.source.slice(0, 4000)}`,
			maxTokens: 1400,
			userId: opts.userId,
			timeoutMs: 60_000,
		});
		const planned = parseMachineDeck(llm?.text ?? "");
		if (planned.length === 0) return fallback();
		if (images.length > 0) {
			const content = planned.filter((s) => s.kind === "content");
			for (let i = 0; i < content.length; i++) {
				if (!content[i].imageUrl) {
					content[i].imageUrl = images[i % images.length];
				}
			}
		}
		return planned;
	} catch {
		return fallback();
	}
}
