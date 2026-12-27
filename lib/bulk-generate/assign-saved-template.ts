/**
 * Attach a just-saved template to the selected pipeline.
 *
 * New templates become a new group (named after the template) with this
 * canvas ratio filled. A template already sitting in some group's
 * `templatesByRatio` is left alone — Save is in-place, not a second group.
 * Empty Default slots are not silently filled.
 */

import { canvasRatioId } from "./row-templates";
import {
	emptySlotsForPipelineRatios,
	isFolder,
	newTemplateGroupId,
	resolveNestParentId,
	selectGroup,
	upsertGroup,
} from "./template-groups";
import {
	type BulkGenerateConfig,
	emptyTemplateGroup,
	normalizeBulkGenerate,
	type TemplateGroup,
} from "./types";

export type AssignSavedTemplateAction = "unchanged" | "new-group";

export function findGroupContainingTemplate(
	config: BulkGenerateConfig | null | undefined,
	templateId: string,
): TemplateGroup | undefined {
	const id = templateId.trim();
	if (!id) return undefined;
	const groups = normalizeBulkGenerate(config).groups ?? [];
	return groups.find((g) =>
		!isFolder(g) &&
		Object.values(g.templatesByRatio ?? {}).some((v) => v?.trim() === id),
	);
}

function nestUnderSelectedFolder(
	config: BulkGenerateConfig,
): string | undefined {
	const selected = config.groups?.find((g) => g.id === config.selectedGroupId);
	return selected && isFolder(selected) ? selected.id : undefined;
}

/** Stored / picker title for a group's size slot. */
export function slotTemplateName(groupName: string, ratioId: string): string {
	const group = groupName.trim() || "Untitled";
	const ratio = ratioId.trim() || "9:16";
	return `${group} — ${ratio}`;
}

export type TemplateSlotUse = { groupName: string; ratioId: string };

export function templateSlotUses(
	groups: Array<Pick<TemplateGroup, "name" | "kind" | "templatesByRatio">>,
	templateId: string,
): TemplateSlotUse[] {
	const id = templateId.trim();
	if (!id) return [];
	const out: TemplateSlotUse[] = [];
	for (const g of groups) {
		if (isFolder(g)) continue;
		for (const [ratioId, raw] of Object.entries(g.templatesByRatio ?? {})) {
			if ((raw ?? "").trim() === id) {
				out.push({
					groupName: g.name.trim() || "Untitled",
					ratioId,
				});
			}
		}
	}
	return out;
}

/** Primary picker label from group assignment; stored name is the hint when it differs. */
export function templatePickerMeta(
	templateName: string,
	uses: TemplateSlotUse[],
): { title: string; hint?: string } {
	const stored = templateName.trim() || "Untitled template";
	if (uses.length === 1) {
		const title = slotTemplateName(uses[0].groupName, uses[0].ratioId);
		return stored !== title ? { title, hint: stored } : { title };
	}
	if (uses.length > 1) {
		return {
			title: stored,
			hint: uses.map((u) => slotTemplateName(u.groupName, u.ratioId)).join(" · "),
		};
	}
	return { title: stored };
}

export function uniqueGroupName(
	config: BulkGenerateConfig | null | undefined,
	base: string,
): string {
	const trimmed = base.trim() || "Untitled";
	const taken = new Set(
		(normalizeBulkGenerate(config).groups ?? []).map((g) =>
			g.name.trim().toLowerCase(),
		),
	);
	if (!taken.has(trimmed.toLowerCase())) return trimmed;
	let n = 2;
	while (taken.has(`${trimmed} ${n}`.toLowerCase())) n += 1;
	return `${trimmed} ${n}`;
}

export function ratioIdFromShotstackEdit(
	edit: Record<string, unknown> | null | undefined,
): string {
	const output = edit?.output as
		| { size?: { width?: unknown; height?: unknown } }
		| undefined;
	const width = Number(output?.size?.width);
	const height = Number(output?.size?.height);
	if (
		Number.isFinite(width) &&
		Number.isFinite(height) &&
		width > 0 &&
		height > 0
	) {
		return canvasRatioId(width, height);
	}
	return "9:16";
}

/** Whether the pipeline has something chosen to generate from: a folder, or a group with a template in it. */
function hasChosenTemplate(config: BulkGenerateConfig): boolean {
	const chosen = config.groups?.find((g) => g.id === config.selectedGroupId);
	return !!chosen && (isFolder(chosen) || Object.values(chosen.templatesByRatio ?? {}).some((id) => !!id?.trim()));
}

/**
 * `keepSelection` is for a save nobody asked for (an idle edit put away): the
 * template joins the pipeline, and what a generate renders by default stays,
 * unless nothing was chosen yet.
 */
export function assignSavedTemplate(
	config: BulkGenerateConfig | null | undefined,
	opts: { templateId: string; name: string; ratioId: string; keepSelection?: boolean },
): {
	bulk: BulkGenerateConfig;
	action: AssignSavedTemplateAction;
	groupId: string;
	group: TemplateGroup;
	/** The group is now the pipeline's selected one. */
	selected: boolean;
} {
	const templateId = opts.templateId.trim();
	const ratioId = opts.ratioId.trim() || "9:16";
	const normalized = normalizeBulkGenerate(config);
	const selected = !(opts.keepSelection && hasChosenTemplate(normalized));
	const existing = findGroupContainingTemplate(config, templateId);
	if (existing) {
		return {
			bulk: selected ? selectGroup(config, existing.id) : normalized,
			action: "unchanged",
			groupId: existing.id,
			group: existing,
			selected,
		};
	}
	const id = newTemplateGroupId();
	const parentId = resolveNestParentId(
		normalized,
		nestUnderSelectedFolder(normalized),
		id,
	);
	const group = emptyTemplateGroup({
		id,
		name: uniqueGroupName(config, opts.name),
		parentId,
		templatesByRatio: {
			...emptySlotsForPipelineRatios(config),
			[ratioId]: templateId,
		},
		ratioSync: { [ratioId]: { autoUpdate: true } },
	});
	const bulk = upsertGroup(config, group, selected);
	return { bulk, action: "new-group", groupId: group.id, group, selected };
}
