/**
 * Template groups on a pipeline's settings, for Product Lab: list the video
 * groups, and add new ones by name. Pure, so the server route (account
 * pipelines) and the tab (a guest's pipelines in IndexedDB) share it.
 */

import { uniqueGroupName } from "@/lib/bulk-generate/assign-saved-template";
import { isVideoGroup } from "@/lib/bulk-generate/template-group-tree";
import {
	emptySlotsForPipelineRatios,
	newTemplateGroupId,
	placeGroupError,
	upsertGroup,
} from "@/lib/bulk-generate/template-groups";
import { type BulkGenerateConfig, emptyTemplateGroup, normalizeBulkGenerate } from "@/lib/bulk-generate/types";
import type { ProductLabTemplateGroupLink } from "./types";

function bulkOf(settings: unknown): BulkGenerateConfig {
	const gen = settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {};
	return normalizeBulkGenerate(gen.bulkGenerate as BulkGenerateConfig | undefined);
}

/** The pipeline's video template groups (folders left out). */
export function videoGroupsOf(settings: unknown): ProductLabTemplateGroupLink[] {
	return (bulkOf(settings).groups ?? []).filter((g) => isVideoGroup(g)).map((g) => ({ id: g.id, name: g.name }));
}

/**
 * One new video group per name, each with an empty slot per pipeline ratio.
 * The pipeline's selected group stays as it was. Returns the new bulkGenerate
 * to write back, or an error.
 */
export function addVideoGroups(
	settings: unknown,
	names: string[],
): { bulkGenerate: BulkGenerateConfig; created: ProductLabTemplateGroupLink[] } | { error: string } {
	let config = bulkOf(settings);
	const created: ProductLabTemplateGroupLink[] = [];
	for (const raw of names) {
		const name = raw.trim().slice(0, 120);
		if (!name) continue;
		const group = emptyTemplateGroup({
			id: newTemplateGroupId(),
			name: uniqueGroupName(config, name),
			kind: "video",
			templatesByRatio: emptySlotsForPipelineRatios(config),
		});
		const placed = placeGroupError(config, group);
		if (placed) return { error: placed };
		config = upsertGroup(config, group, false);
		created.push({ id: group.id, name: group.name });
	}
	return { bulkGenerate: config, created };
}
