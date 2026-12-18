/**
 * Deterministic apply of a planner JSON onto bulkGenerate.
 * Does not emit OpenReel editor JSON — clones wrap/module templates.
 */

import { createMergeRow, normalizeMergeData } from "@/lib/bulk-generate/merge-data";
import {
	AI_MODE_KEY,
	AI_PROMPT_KEY,
	AI_VOICEOVER_KEY,
} from "@/lib/bulk-generate/merge-ai-spec";
import {
	createFolder,
	forgetDeletedGroupIds,
	inheritAssignedTemplates,
	moveGroup,
	newTemplateGroupId,
	seedSuggestedColumns,
	slotsForNewGroup,
	upsertGroup,
} from "@/lib/bulk-generate/template-groups";
import {
	emptyTemplateGroup,
	normalizeBulkGenerate,
	selectedGroup,
	type BulkGenerateConfig,
	type TemplateGroup,
} from "@/lib/bulk-generate/types";
import type { PipelinePlan, TeachingForm } from "./types";
import type { SourceSlice } from "./source-slices";

const FORM_AI_MODE: Partial<Record<TeachingForm, string>> = {
	slideshow: "t2v",
	talking_avatar: "i2v",
	broll_vo: "t2v",
	screen_steps: "t2i",
};

export function inheritTemplatesByRatio(
	config: BulkGenerateConfig,
): Record<string, string> {
	return inheritAssignedTemplates(config);
}

/** Folder per source; selectedGroupId stays on a video group, never a folder. */
export function nestAutoGroupsBySource(
	config: BulkGenerateConfig,
	slices: Array<Pick<SourceSlice, "groupId" | "sourceFolderName">>,
): BulkGenerateConfig {
	let next = normalizeBulkGenerate(config);
	const folders = new Map<string, string>();
	for (const slice of slices) {
		const name = (slice.sourceFolderName ?? "").trim();
		if (!name || !slice.groupId) continue;
		let folderId = folders.get(name);
		if (!folderId) {
			const existing = (next.groups ?? []).find(
				(g) => g.kind === "folder" && g.name.trim() === name && !g.parentId,
			);
			if (existing) {
				folderId = existing.id;
			} else {
				folderId = `folder_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 24)}`;
				next = forgetDeletedGroupIds(
					createFolder(next, { name, id: folderId, parentId: null }),
					[folderId],
				);
			}
			folders.set(name, folderId);
		}
		const group = (next.groups ?? []).find((g) => g.id === slice.groupId);
		if (!group || group.kind === "folder") continue;
		if (group.parentId === folderId) continue;
		next = moveGroup(next, slice.groupId, { parentId: folderId });
	}
	const selected = (next.groups ?? []).find((g) => g.id === next.selectedGroupId);
	if (selected?.kind === "folder") {
		const video = (next.groups ?? []).find((g) => g.kind !== "folder");
		if (video) next = { ...next, selectedGroupId: video.id };
	}
	return next;
}

export function applyPipelinePlan(
	config: BulkGenerateConfig | null | undefined,
	plan: PipelinePlan,
	opts?: { perModuleGroups?: boolean; slices?: SourceSlice[] },
): BulkGenerateConfig {
	let next = normalizeBulkGenerate(config);
	const inherit = slotsForNewGroup(next);
	const suggested = ["MODULE_TITLE", "CLIP_SRC", "HEADLINE", "SOURCE"];
	const perModule = opts?.perModuleGroups === true || plan.groups.length > 1;

	if (perModule && plan.rows.length > 0) {
		const maxOrder = Math.max(0, ...(next.groups ?? []).map((g) => g.sortOrder ?? 0));
		plan.rows.forEach((row, i) => {
			const name = row.groupName || plan.groups[i]?.name || `Module ${i + 1}`;
			const existing = (next.groups ?? []).find(
				(g) =>
					(row.groupId && g.id === row.groupId) ||
					g.name.trim().toLowerCase() === name.trim().toLowerCase(),
			);
			const values = rowValues(row, suggested);
			const freshSlots = slotsForNewGroup(next, row.teachingForm);
			const group: TemplateGroup = emptyTemplateGroup({
				...(existing ?? {}),
				id: existing?.id ?? row.groupId ?? newTemplateGroupId(),
				name,
				sortOrder: existing?.sortOrder ?? maxOrder + i + 1,
				templatesByRatio: existing?.templatesByRatio ?? { ...freshSlots },
				mergeData: normalizeMergeData({
					columns: uniqueColumns(suggested, Object.keys(values)),
					rows: [createMergeRow(values)],
				}),
			});
			next = upsertGroup(next, seedSuggestedColumns(group, suggested), i === 0);
		});
		const minted = forgetDeletedGroupIds(
			next,
			plan.rows.map((row) => row.groupId).filter((id): id is string => !!id),
		);
		return opts?.slices?.length
			? nestAutoGroupsBySource(minted, opts.slices)
			: minted;
	}

	const targetName = plan.groups[0]?.name || "Module";
	let group =
		(next.groups ?? []).find(
			(g) => g.name.trim().toLowerCase() === targetName.trim().toLowerCase(),
		) ?? selectedGroup(next);
	if (plan.groups[0] && group.name !== targetName && !group.mergeData?.rows?.length) {
		group = { ...group, name: targetName };
	}
	group = {
		...group,
		templatesByRatio: {
			...inherit,
			...group.templatesByRatio,
		},
	};
	const columns = uniqueColumns(
		[...(group.mergeData?.columns ?? []), ...suggested],
		plan.rows.flatMap((r) => Object.keys(r.values)),
	);
	const rows =
		plan.rows.length > 0
			? plan.rows.map((row) => createMergeRow(rowValues(row, columns)))
			: (group.mergeData?.rows ?? []);
	group = seedSuggestedColumns(
		{
			...group,
			mergeData: normalizeMergeData({ columns, rows }),
		},
		suggested,
	);
	const upserted = upsertGroup(next, group, true);
	return opts?.slices?.length
		? nestAutoGroupsBySource(upserted, opts.slices)
		: upserted;
}

function rowValues(
	row: PipelinePlan["rows"][number],
	columns: string[],
): Record<string, string> {
	const values = { ...row.values };
	if (row.clipSrc && !values.CLIP_SRC) values.CLIP_SRC = row.clipSrc;
	if (row.sourceText && !values.SOURCE) values.SOURCE = row.sourceText;
	if (row.imageUrls?.length && !values.MEDIA) values.MEDIA = row.imageUrls.join("\n");
	if (row.teachingForm && FORM_AI_MODE[row.teachingForm] && !values[AI_MODE_KEY]) {
		values[AI_MODE_KEY] = FORM_AI_MODE[row.teachingForm]!;
	}
	if (row.teachingForm === "slideshow" && values.AI_PROMPT && !values[AI_VOICEOVER_KEY]) {
		values[AI_VOICEOVER_KEY] = values.AI_PROMPT;
	}
	if (!values[AI_PROMPT_KEY] && values.AI_VOICEOVER) {
		values[AI_PROMPT_KEY] = values.AI_VOICEOVER;
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(values)) {
		if (v?.trim()) out[k] = v.trim();
	}
	for (const col of columns) {
		if (out[col] == null) {
			/* keep sparse */
		}
	}
	return out;
}

function uniqueColumns(...lists: string[][]): string[] {
	const out: string[] = [];
	for (const list of lists) {
		for (const key of list) {
			if (key && !out.includes(key)) out.push(key);
		}
	}
	return out;
}
