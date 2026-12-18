/**
 * generate_run is only safe when at least one video group has a template and a row.
 */

import { assignedSlots, type GenerateSlot } from "@/lib/bulk-generate/generate-selection";
import { isFolder } from "@/lib/bulk-generate/template-group-tree";
import type { BulkGenerateConfig, TemplateGroup } from "@/lib/bulk-generate/types";
import type { TeachingForm } from "./types";

export function groupHasAssignedTemplate(group: TemplateGroup): boolean {
	return Object.values(group.templatesByRatio ?? {}).some((id) => !!id?.trim());
}

/** Footage wraps and storyline hops need CLIP_SRC. Slideshows need SOURCE. */
export function neededBindKeys(teachingForm?: TeachingForm): string[] {
	return teachingForm === "slideshow" ? ["SOURCE"] : ["CLIP_SRC"];
}

/** True when teachingForm authors SOURCE (docs/photos), not CLIP_SRC. */
export function teachingFormNeedsSource(teachingForm?: TeachingForm): boolean {
	return teachingForm === "slideshow";
}

/**
 * True only when an assigned canvas actually binds the wrap key.
 * Merge columns / suggested fields do not count — a title-only template
 * often still has CLIP_SRC in the table.
 */
export function groupBindsNeededKeys(
	group: TemplateGroup,
	teachingForm?: TeachingForm,
	boundKeysByTemplateId: Record<string, string[]> = {},
): boolean {
	if (!groupHasAssignedTemplate(group)) return false;
	const needed = neededBindKeys(teachingForm);
	const fromTemplates = new Set<string>();
	for (const id of Object.values(group.templatesByRatio ?? {})) {
		if (!id?.trim()) continue;
		for (const key of boundKeysByTemplateId[id] ?? []) {
			if (key.trim()) fromTemplates.add(key.trim().toUpperCase());
		}
	}
	for (const scene of group.componentScenes ?? []) {
		for (const key of Object.keys(scene.values ?? {})) {
			if (key.trim()) fromTemplates.add(key.trim().toUpperCase());
		}
	}
	if (fromTemplates.size === 0) return false;
	return needed.some((key) => fromTemplates.has(key));
}

export function groupHasMergeRow(group: TemplateGroup): boolean {
	return (group.mergeData?.rows ?? []).some(
		(row) =>
			row &&
			row.ignored !== true &&
			Object.values(row.values ?? {}).some((v) => typeof v === "string" && v.trim()),
	);
}

export function groupReadyForGenerate(group: TemplateGroup): boolean {
	if (isFolder(group)) return false;
	return groupHasAssignedTemplate(group) && groupHasMergeRow(group);
}

export function groupsReadyForGenerate(
	config: BulkGenerateConfig | null | undefined,
): TemplateGroup[] {
	return (config?.groups ?? []).filter(groupReadyForGenerate);
}

export function isReadyToGenerate(
	config: BulkGenerateConfig | null | undefined,
): boolean {
	return groupsReadyForGenerate(config).length > 0;
}

/** Assigned (group, ratio) slots on ready groups in `groupIds`. */
export function generateSlotsForReadyGroups(
	config: BulkGenerateConfig | null | undefined,
	groupIds: Iterable<string>,
): GenerateSlot[] {
	const want = new Set(
		[...groupIds].filter((id) => typeof id === "string" && id.trim()),
	);
	if (want.size === 0) return [];
	return assignedSlots(
		(config?.groups ?? []).filter(
			(g) => want.has(g.id) && groupReadyForGenerate(g),
		),
	);
}
