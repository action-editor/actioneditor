/**
 * One-shot migrate: leftover Generate recipes (`bulkGenerate.preset`) fold into
 * Publish → After videos, then the recipe object is dropped.
 *
 * The old UI displayed craft as Leave in review without always writing
 * `agent.posting.publish`. Absorb must run on harvest/plan reads, not only
 * when someone opens the drawer.
 */

import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";

export function absorbDeprecatedPreset(gen: Record<string, unknown>): {
	gen: Record<string, unknown>;
	dirty: boolean;
} {
	const bulkRaw = gen.bulkGenerate;
	if (!bulkRaw || typeof bulkRaw !== "object" || Array.isArray(bulkRaw)) {
		return { gen, dirty: false };
	}
	const bulk = bulkRaw as Record<string, unknown>;
	if (!("preset" in bulk) || bulk.preset == null) {
		return { gen, dirty: false };
	}

	const finish =
		bulk.preset && typeof bulk.preset === "object"
			? (bulk.preset as { finish?: unknown }).finish
			: undefined;

	const nextBulk = { ...bulk };
	delete nextBulk.preset;

	const next: Record<string, unknown> = { ...gen, bulkGenerate: nextBulk };

	if (finish === "craft") {
		const agent = normalizePipelineAgent(gen.agent);
		if (
			agent.publish !== "review" ||
			agent.autoApprove ||
			agent.posting.publish !== "review" ||
			agent.posting.autoApprove
		) {
			next.agent = normalizePipelineAgent({
				...agent,
				publish: "review",
				autoApprove: false,
				posting: {
					...agent.posting,
					publish: "review",
					autoApprove: false,
				},
			});
		}
	}

	return { gen: next, dirty: true };
}
