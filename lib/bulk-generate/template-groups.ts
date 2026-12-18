/**
 * template-groups.ts — mutate / persist helpers for BulkGenerateConfig.groups.
 *
 * Types and migrate-on-read live in types.ts. This file is the write path:
 * create / rename / delete / select a group, patch one group's table without
 * replacing the whole array, and omit unchanged mergeData on save.
 */

import {
	createMergeRow,
	newMergeRowId,
	normalizeMergeData,
	type MergeData,
	type MergeRow,
} from "./merge-data";
import {
	applyGroupMergeState,
	mergeImportsKey,
	type MergeImport,
} from "./merge-imports";
import {
	DEFAULT_DEFAULT_MERGE_FIELDS,
	DEFAULT_GROUP_ID,
	coerceMasterGroupId,
	emptyTemplateGroup,
	normalizeBulkGenerate,
	selectedGroup,
	type BulkGenerateConfig,
	type TemplateGroup,
} from "./types";
import {
	childrenOf,
	firstVideoInTreeOrder,
	isFolder,
	isVideoGroup,
	moveError,
	nestParentId,
	nestUnderError,
	videoGroups,
} from "./template-group-tree";

export {
	DEFAULT_GROUP_ID,
	emptyTemplateGroup,
	normalizeBulkGenerate,
	selectedGroup,
};
export {
	MAX_GROUP_TREE_DEPTH,
	childrenOf,
	descendants,
	firstVideoInTreeOrder,
	flattenTreeNodes,
	flattenVideosInTreeOrder,
	hasFolders,
	isFolder,
	isVideoGroup,
	moveError,
	nestParentId,
	nestUnderError,
	nodeDepth,
	visibleTreeNodes,
	videoGroups,
} from "./template-group-tree";
export type { BulkGenerateConfig, TemplateGroup };

let groupSeq = 0;

export function newTemplateGroupId(): string {
	groupSeq += 1;
	return `grp_${Date.now().toString(36)}_${groupSeq.toString(36)}`;
}

export function findGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId?: string | null,
): TemplateGroup {
	const normalized = normalizeBulkGenerate(config);
	if (groupId) {
		const found = (normalized.groups ?? []).find((g) => g.id === groupId);
		if (found) return found;
	}
	return selectedGroup(normalized);
}

/** Replace or insert one group; mirrors the selected group onto the root. */
export function upsertGroup(
	config: BulkGenerateConfig | null | undefined,
	group: TemplateGroup,
	select = false,
): BulkGenerateConfig {
	const normalized = normalizeBulkGenerate(config);
	const groups = [...(normalized.groups ?? [])];
	const idx = groups.findIndex((g) => g.id === group.id);
	const prev = idx >= 0 ? groups[idx] : undefined;
	let nextGroup = emptyTemplateGroup({
		...group,
		sortOrder:
			group.sortOrder ??
			(idx >= 0
				? groups[idx]!.sortOrder
				: childrenOf(groups, group.parentId).length),
	});
	if (
		nextGroup.kind !== "folder" &&
		(group.mergeData !== undefined || group.mergeImports !== undefined)
	) {
		const applied = applyGroupMergeState(prev ?? {}, {
			mergeData: group.mergeData,
			mergeImports: group.mergeImports,
		});
		nextGroup = emptyTemplateGroup({
			...nextGroup,
			mergeData: applied.mergeData,
			mergeImports: applied.mergeImports,
		});
	}
	const placed = placeGroupError(normalized, nextGroup);
	if (placed) return normalized;
	if (idx >= 0) groups[idx] = nextGroup;
	else groups.push(nextGroup);
	const selectedGroupId = select ? nextGroup.id : normalized.selectedGroupId;
	return normalizeBulkGenerate({
		...normalized,
		groups,
		selectedGroupId,
	});
}

export function selectGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
): BulkGenerateConfig {
	const normalized = normalizeBulkGenerate(config);
	if (!(normalized.groups ?? []).some((g) => g.id === groupId)) {
		return normalized;
	}
	return normalizeBulkGenerate({ ...normalized, selectedGroupId: groupId });
}

export function renameGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	name: string,
): BulkGenerateConfig {
	const group = findGroup(config, groupId);
	const trimmed = name.trim();
	if (!trimmed) return normalizeBulkGenerate(config);
	return upsertGroup(config, { ...group, name: trimmed });
}

export function deleteGroupError(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
): string | null {
	const normalized = normalizeBulkGenerate(config);
	const groups = normalized.groups ?? [];
	const target = groups.find((g) => g.id === groupId);
	if (!target) return "Group not found.";
	if (isVideoGroup(target) && videoGroups(groups).length <= 1) {
		return "The last video group cannot be deleted.";
	}
	return null;
}

/**
 * Drop a video group and its table, or a folder (children are promoted).
 * Does not delete templates. Refuses the last video group.
 */
export function deleteGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
): BulkGenerateConfig {
	const normalized = normalizeBulkGenerate(config);
	if (deleteGroupError(normalized, groupId)) return normalized;
	const groups = normalized.groups ?? [];
	const target = groups.find((g) => g.id === groupId);
	if (!target) return normalized;
	let next: TemplateGroup[];
	if (isFolder(target)) {
		const parent = target.parentId?.trim() || undefined;
		next = groups
			.filter((g) => g.id !== groupId)
			.map((g) =>
				g.parentId === groupId
					? emptyTemplateGroup({ ...g, parentId: parent })
					: g,
			);
	} else {
		next = groups.filter((g) => g.id !== groupId);
	}
	if (next.length === groups.length) return normalized;
	const selectedGroupId =
		normalized.selectedGroupId === groupId
			? (firstVideoInTreeOrder(next)?.id ?? next[0]!.id)
			: normalized.selectedGroupId;
	return normalizeBulkGenerate({
		...normalized,
		groups: next,
		selectedGroupId,
		masterGroupId:
			normalized.masterGroupId === groupId
				? undefined
				: normalized.masterGroupId,
		deletedGroupIds: [
			...new Set([...(normalized.deletedGroupIds ?? []), groupId]),
		],
	});
}

function dropTemplateFromRows<T extends { templatesByRatio?: Record<string, string> }>(
	rows: T[],
	templateId: string,
): T[] {
	return rows.map((row) => {
		const forks = Object.entries(row.templatesByRatio ?? {});
		const kept = forks.filter(([, id]) => id?.trim() !== templateId);
		if (kept.length === forks.length) return row;
		const { templatesByRatio: _gone, ...rest } = row;
		return (
			kept.length > 0
				? { ...rest, templatesByRatio: Object.fromEntries(kept) }
				: rest
		) as T;
	});
}

/** The group without `templateId` on its slots or row forks. Sizes stay as empty slots. */
function dropTemplateFromGroup(
	group: TemplateGroup,
	templateId: string,
): TemplateGroup {
	const templatesByRatio = Object.fromEntries(
		Object.entries(group.templatesByRatio ?? {}).map(([ratio, id]) => [
			ratio,
			id?.trim() === templateId ? "" : id,
		]),
	);
	return {
		...group,
		templatesByRatio,
		...(group.mergeData
			? {
					mergeData: {
						...group.mergeData,
						rows: dropTemplateFromRows(group.mergeData.rows ?? [], templateId),
					},
				}
			: {}),
		...(group.mergeImports
			? {
					mergeImports: group.mergeImports.map((imp) => ({
						...imp,
						data: {
							...imp.data,
							rows: dropTemplateFromRows(imp.data.rows ?? [], templateId),
						},
					})),
				}
			: {}),
	};
}

export interface TemplateRemovalResult {
	config: BulkGenerateConfig;
	changed: boolean;
	/** Groups deleted because this template was the last thing in them. */
	removedGroups: Array<{ id: string; name: string }>;
	/** An emptied group kept because a pipeline needs one video group. */
	keptLastGroupId?: string;
}

/**
 * A template was deleted: take it out of every group that holds it, and delete a
 * group only when that leaves it empty. Other sizes, row forks and
 * `occupiedGroupIds` (live templates filed under the group that no slot names)
 * all keep it. `lineageGroupId` is the group the deleted template was filed
 * under, which counts as holding it even when no slot names it. A group that
 * never held the template stays however empty it is, since a new group starts
 * that way.
 */
export function removeTemplateFromGroups(
	config: BulkGenerateConfig | null | undefined,
	rawTemplateId: string,
	opts: {
		lineageGroupId?: string | null;
		occupiedGroupIds?: Iterable<string>;
		/** Ids in these groups that no longer exist: cleared, and not counted. */
		deadTemplateIds?: Iterable<string>;
	} = {},
): TemplateRemovalResult {
	const normalized = normalizeBulkGenerate(config);
	const templateId = rawTemplateId.trim();
	if (!templateId) {
		return { config: normalized, changed: false, removedGroups: [] };
	}
	const lineageGroupId = opts.lineageGroupId?.trim() || null;
	const occupied = new Set(opts.occupiedGroupIds ?? []);
	const dead = [...(opts.deadTemplateIds ?? [])];
	let cleared = false;
	const emptied: TemplateGroup[] = [];
	const groups = (normalized.groups ?? []).map((group) => {
		if (isFolder(group)) return group;
		const ids = templateIdsInGroup(group);
		const held = ids.includes(templateId);
		if (!held && group.id !== lineageGroupId) return group;
		const gone = [...(held ? [templateId] : []), ...dead.filter((id) => ids.includes(id))];
		const next = gone.reduce(dropTemplateFromGroup, group);
		if (gone.length > 0) cleared = true;
		if (templateIdsInGroup(next).length === 0 && !occupied.has(group.id)) {
			emptied.push(next);
		}
		return next;
	});
	let next = normalizeBulkGenerate({ ...normalized, groups });
	const removedGroups: TemplateRemovalResult["removedGroups"] = [];
	let keptLastGroupId: string | undefined;
	for (const group of emptied) {
		if (deleteGroupError(next, group.id)) {
			keptLastGroupId = group.id;
			continue;
		}
		next = deleteGroup(next, group.id);
		removedGroups.push({ id: group.id, name: group.name });
	}
	const changed = cleared || removedGroups.length > 0;
	return {
		config: changed ? next : normalized,
		changed,
		removedGroups,
		...(keptLastGroupId ? { keptLastGroupId } : {}),
	};
}

/** What else the groups holding this template hold: the ids worth checking are still alive. */
export function templateIdsBesideDeleted(
	config: BulkGenerateConfig | null | undefined,
	rawTemplateId: string,
	lineageGroupId?: string | null,
): string[] {
	const templateId = rawTemplateId.trim();
	const out = new Set<string>();
	for (const group of normalizeBulkGenerate(config).groups ?? []) {
		if (isFolder(group)) continue;
		const ids = templateIdsInGroup(group);
		if (!ids.includes(templateId) && group.id !== lineageGroupId?.trim()) continue;
		for (const id of ids) if (id !== templateId) out.add(id);
	}
	return [...out];
}

/**
 * The same delete on an open tab's copy. The server decided which groups went,
 * since it alone sees templates filed under a group. A tab that keeps a removed
 * group lists it on its next save, and a listed id comes back.
 */
export function applyTemplateDeleted(
	config: BulkGenerateConfig | null | undefined,
	rawTemplateId: string,
	removedGroupIds: Iterable<string>,
): BulkGenerateConfig {
	const templateId = rawTemplateId.trim();
	const normalized = normalizeBulkGenerate(config);
	let next = normalizeBulkGenerate({
		...normalized,
		groups: (normalized.groups ?? []).map((group) =>
			isFolder(group) || !templateId
				? group
				: dropTemplateFromGroup(group, templateId),
		),
	});
	for (const id of removedGroupIds) next = deleteGroup(next, id);
	return next;
}

/** Drop tombstones so a re-run can recreate these group ids. */
export function forgetDeletedGroupIds(
	config: BulkGenerateConfig | null | undefined,
	ids: Iterable<string>,
): BulkGenerateConfig {
	const normalized = normalizeBulkGenerate(config);
	const drop = new Set(
		[...ids].filter((id) => typeof id === "string" && id.trim()),
	);
	if (drop.size === 0) return normalized;
	const next = (normalized.deletedGroupIds ?? []).filter((id) => !drop.has(id));
	if (next.length === (normalized.deletedGroupIds ?? []).length) return normalized;
	return normalizeBulkGenerate({
		...normalized,
		deletedGroupIds: next.length ? next : undefined,
	});
}

/** Refuse last-video→folder and an invalid / too-deep parentId. */
export function placeGroupError(
	config: BulkGenerateConfig | null | undefined,
	group: Pick<TemplateGroup, "id" | "kind" | "parentId">,
): string | null {
	const normalized = normalizeBulkGenerate(config);
	const groups = normalized.groups ?? [];
	const prev = groups.find((g) => g.id === group.id);
	const nextKind = group.kind === "folder" ? "folder" : "video";
	if (
		nextKind === "folder" &&
		prev &&
		isVideoGroup(prev) &&
		videoGroups(groups).length <= 1
	) {
		return "The last video group cannot become a folder.";
	}
	const parentId =
		typeof group.parentId === "string" ? group.parentId.trim() : "";
	if (!parentId) return null;
	return nestUnderError(groups, parentId, { movingId: group.id });
}

/** Nest under `parentId` when valid; otherwise root (Save / ideas still land). */
export function resolveNestParentId(
	config: BulkGenerateConfig | null | undefined,
	parentId: string | undefined,
	groupId: string,
): string | undefined {
	const trimmed = parentId?.trim();
	if (!trimmed) return undefined;
	if (placeGroupError(config, { id: groupId, kind: "video", parentId: trimmed })) {
		return undefined;
	}
	return trimmed;
}

export function createFolderResult(
	config: BulkGenerateConfig | null | undefined,
	opts: { name?: string; parentId?: string | null; id?: string } = {},
):
	| { ok: true; config: BulkGenerateConfig }
	| { ok: false; error: string } {
	const normalized = normalizeBulkGenerate(config);
	const groups = normalized.groups ?? [];
	const requested =
		opts.parentId !== undefined
			? opts.parentId?.trim() || undefined
			: nestParentId(groups, normalized.selectedGroupId);
	if (requested) {
		const err = nestUnderError(groups, requested);
		if (err) return { ok: false, error: err };
	}
	const id = opts.id ?? newTemplateGroupId();
	return {
		ok: true,
		config: upsertGroup(
			normalized,
			emptyTemplateGroup({
				id,
				name: (opts.name ?? "Untitled").trim() || "Untitled",
				kind: "folder",
				parentId: requested,
				sortOrder: childrenOf(groups, requested).length,
			}),
			true,
		),
	};
}

export function createFolder(
	config: BulkGenerateConfig | null | undefined,
	opts: { name?: string; parentId?: string | null; id?: string } = {},
): BulkGenerateConfig {
	const result = createFolderResult(config, opts);
	return result.ok ? result.config : normalizeBulkGenerate(config);
}

export function moveGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	opts: { parentId?: string | null; index?: number },
): BulkGenerateConfig {
	const result = moveGroupResult(config, groupId, opts);
	return result.ok ? result.config : normalizeBulkGenerate(config);
}

export function moveGroupResult(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	opts: { parentId?: string | null; index?: number },
): { ok: true; config: BulkGenerateConfig } | { ok: false; error: string } {
	const normalized = normalizeBulkGenerate(config);
	const groups = normalized.groups ?? [];
	const destParent = opts.parentId?.trim() || null;
	const err = moveError(groups, groupId, destParent);
	if (err) return { ok: false, error: err };
	const others = groups.filter((g) => g.id !== groupId);
	const destSiblings = childrenOf(others, destParent);
	let index = opts.index;
	if (index == null || !Number.isFinite(index)) index = destSiblings.length;
	index = Math.max(0, Math.min(Math.round(index), destSiblings.length));
	const moving = groups.find((g) => g.id === groupId);
	if (!moving) return { ok: false, error: "Group not found." };
	destSiblings.splice(index, 0, {
		...moving,
		parentId: destParent || undefined,
	});
	const destOrder = new Map(destSiblings.map((g, i) => [g.id, i]));
	const next = groups.map((g) => {
		if (!destOrder.has(g.id)) return g;
		return emptyTemplateGroup({
			...g,
			parentId: g.id === groupId ? destParent || undefined : g.parentId,
			sortOrder: destOrder.get(g.id),
		});
	});
	return {
		ok: true,
		config: normalizeBulkGenerate({ ...normalized, groups: next }),
	};
}

export function patchGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	patch: Partial<TemplateGroup> & {
		addImport?: boolean;
		selectImportIds?: string[];
		deleteImportId?: string;
	},
): BulkGenerateConfig {
	const group = findGroup(config, groupId);
	const next: TemplateGroup = { ...group, ...patch, id: group.id };
	if (
		patch.mergeData !== undefined ||
		patch.mergeImports !== undefined ||
		patch.addImport ||
		patch.selectImportIds ||
		patch.deleteImportId
	) {
		const applied = applyGroupMergeState(group, patch);
		next.mergeImports = applied.mergeImports;
		next.mergeData = applied.mergeData;
	}
	return upsertGroup(config, next);
}

/** Common aspect-ratio order for the Generate sizes picker. Unknown ids sort last. */
const PIPELINE_RATIO_ORDER = ["9:16", "1:1", "4:5", "4:3", "16:9", "21:9"];

function sortPipelineRatioIds(ids: Iterable<string>): string[] {
	return [...ids].sort((a, b) => {
		const ia = PIPELINE_RATIO_ORDER.indexOf(a);
		const ib = PIPELINE_RATIO_ORDER.indexOf(b);
		if (ia >= 0 && ib >= 0) return ia - ib;
		if (ia >= 0) return -1;
		if (ib >= 0) return 1;
		return a.localeCompare(b);
	});
}

/** Union of size slots across every template group (empty slots still count). */
export function pipelineRatioIds(
	config: BulkGenerateConfig | null | undefined,
): string[] {
	const ids = new Set<string>();
	for (const group of normalizeBulkGenerate(config).groups ?? []) {
		if (isFolder(group)) continue;
		for (const key of Object.keys(group.templatesByRatio ?? {})) {
			if (key.trim()) ids.add(key);
		}
	}
	return sortPipelineRatioIds(ids);
}

/** Empty slots for the pipeline's current sizes — used when creating a group. */
export function emptySlotsForPipelineRatios(
	config: BulkGenerateConfig | null | undefined,
): Record<string, string> {
	const slots: Record<string, string> = {};
	for (const id of pipelineRatioIds(config)) slots[id] = "";
	return slots;
}

/** Assigned canvases from the selected (or first filled) video group. */
export function inheritAssignedTemplates(
	config: BulkGenerateConfig | null | undefined,
): Record<string, string> {
	const next = normalizeBulkGenerate(config);
	const selected = selectedGroup(next);
	if (
		selected.kind !== "folder" &&
		Object.values(selected.templatesByRatio ?? {}).some((id) => !!id?.trim())
	) {
		return { ...selected.templatesByRatio };
	}
	for (const group of next.groups ?? []) {
		if (
			group.kind !== "folder" &&
			Object.values(group.templatesByRatio ?? {}).some((id) => !!id?.trim())
		) {
			return { ...group.templatesByRatio };
		}
	}
	return {};
}

/**
 * New idea / slice groups get every Sizes chip, then inherit wrap template
 * ids on top so filled ratios stay filled and empty ones can be composed.
 */
export function slotsForNewGroup(
	config: BulkGenerateConfig | null | undefined,
	teachingForm?: import("@/lib/pipeline/agent/types").TeachingForm,
): Record<string, string> {
	const empty = emptySlotsForPipelineRatios(config);
	// Slideshow / photo slices must not inherit a CLIP_SRC footage wrap —
	// composeGroupIfEmpty would skip and the video would render as a clip.
	if (teachingForm === "slideshow") return { ...empty };
	return {
		...empty,
		...inheritAssignedTemplates(config),
	};
}

/**
 * Slots for a newly minted idea_* group. Uses the default wrap group when
 * set; otherwise the selected / first-filled inherit (RSS/PDF still use
 * slotsForNewGroup).
 */
export function slotsForIdeaGroups(
	config: BulkGenerateConfig | null | undefined,
): Record<string, string> {
	const next = normalizeBulkGenerate(config);
	const master = (next.groups ?? []).find(
		(g) => g.id === next.masterGroupId && g.kind !== "folder",
	);
	if (
		master &&
		Object.values(master.templatesByRatio ?? {}).some((id) => !!id?.trim())
	) {
		return {
			...emptySlotsForPipelineRatios(next),
			...master.templatesByRatio,
		};
	}
	// Default wrap is None: do not clone the selected/first-filled canvas
	// (that is often an empty editor). Blank slots let compose author
	// hook + footage + CTA.
	return emptySlotsForPipelineRatios(next);
}

export function setMasterGroupId(
	config: BulkGenerateConfig | null | undefined,
	groupId: string | null | undefined,
): BulkGenerateConfig {
	const next = normalizeBulkGenerate(config);
	if (!groupId?.trim()) {
		return normalizeBulkGenerate({ ...next, masterGroupId: undefined });
	}
	const group = (next.groups ?? []).find((g) => g.id === groupId);
	if (!group || group.kind === "folder") {
		return normalizeBulkGenerate({ ...next, masterGroupId: undefined });
	}
	return normalizeBulkGenerate({ ...next, masterGroupId: group.id });
}

/** True when another video group also has this template id in a slot. */
export function templateIdSharedWithOtherGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	templateId: string,
): boolean {
	const id = templateId.trim();
	if (!id) return false;
	const next = normalizeBulkGenerate(config);
	return (next.groups ?? []).some(
		(g) =>
			g.id !== groupId &&
			g.kind !== "folder" &&
			Object.values(g.templatesByRatio ?? {}).some((v) => v?.trim() === id),
	);
}

/**
 * First video group that has `templateId` (the owner). The default wrap
 * wins when it holds that id.
 */
export function ownerGroupIdForTemplate(
	config: BulkGenerateConfig | null | undefined,
	templateId: string,
): string | null {
	const id = templateId.trim();
	if (!id) return null;
	const next = normalizeBulkGenerate(config);
	if (next.masterGroupId) {
		const master = (next.groups ?? []).find((g) => g.id === next.masterGroupId);
		if (
			master &&
			master.kind !== "folder" &&
			Object.values(master.templatesByRatio ?? {}).some((v) => v?.trim() === id)
		) {
			return master.id;
		}
	}
	for (const group of next.groups ?? []) {
		if (group.kind === "folder") continue;
		if (Object.values(group.templatesByRatio ?? {}).some((v) => v?.trim() === id)) {
			return group.id;
		}
	}
	return null;
}

export function ratioIdForGroupTemplate(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	templateId: string,
): string | null {
	const id = templateId.trim();
	if (!id) return null;
	const group = (normalizeBulkGenerate(config).groups ?? []).find(
		(g) => g.id === groupId,
	);
	if (!group || group.kind === "folder") return null;
	for (const [ratio, raw] of Object.entries(group.templatesByRatio ?? {})) {
		if (raw?.trim() === id) return ratio;
	}
	return null;
}

/**
 * Clone this group's size slot before editing when the same template id is
 * still assigned on a different video group. The owner (default wrap, else
 * the first group that has the id) is not cloned.
 */
export function shouldForkGroupSlot(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	ratioId: string,
): boolean {
	const next = normalizeBulkGenerate(config);
	const group = (next.groups ?? []).find((g) => g.id === groupId);
	if (!group || group.kind === "folder") return false;
	const templateId = group.templatesByRatio?.[ratioId]?.trim() ?? "";
	if (!templateId) return false;
	if (ownerGroupIdForTemplate(next, templateId) === groupId) return false;
	return templateIdSharedWithOtherGroup(next, groupId, templateId);
}

/**
 * Stale drawer PATCHes must not write an older shared template id over a
 * copy-on-write fork already stored on the group.
 */
export function keepStoredForkedSlots(
	stored: Record<string, string> | undefined,
	incoming: Record<string, string> | undefined,
	groups: readonly TemplateGroup[],
	groupId: string,
): Record<string, string> {
	if (!incoming) return { ...(stored ?? {}) };
	const result = { ...incoming };
	for (const [ratio, raw] of Object.entries(stored ?? {})) {
		const storedId = raw?.trim() ?? "";
		const incomingId = (incoming[ratio] ?? "").trim();
		if (storedId && !incomingId) result[ratio] = storedId;
	}
	for (const [ratio, raw] of Object.entries(incoming)) {
		const storedId = stored?.[ratio]?.trim() ?? "";
		const incomingId = typeof raw === "string" ? raw.trim() : "";
		if (!storedId || !incomingId || storedId === incomingId) continue;
		const incomingShared = groups.some(
			(g) =>
				g.id !== groupId &&
				g.kind !== "folder" &&
				Object.values(g.templatesByRatio ?? {}).some(
					(v) => v?.trim() === incomingId,
				),
		);
		if (incomingShared) result[ratio] = storedId;
	}
	return result;
}

/** Add a size slot to every group (existing assignments are kept). */
export function addPipelineRatio(
	config: BulkGenerateConfig | null | undefined,
	ratioId: string,
): BulkGenerateConfig {
	const id = ratioId.trim();
	if (!id) return normalizeBulkGenerate(config);
	const normalized = normalizeBulkGenerate(config);
	return normalizeBulkGenerate({
		...normalized,
		groups: (normalized.groups ?? []).map((group) => {
			if (isFolder(group)) return group;
			if (Object.prototype.hasOwnProperty.call(group.templatesByRatio, id)) {
				return group;
			}
			return {
				...group,
				templatesByRatio: { ...group.templatesByRatio, [id]: "" },
			};
		}),
	});
}

/** Drop a size slot from every group. Templates themselves are kept. */
export function removePipelineRatio(
	config: BulkGenerateConfig | null | undefined,
	ratioId: string,
): BulkGenerateConfig {
	const id = ratioId.trim();
	if (!id) return normalizeBulkGenerate(config);
	const normalized = normalizeBulkGenerate(config);
	return normalizeBulkGenerate({
		...normalized,
		groups: (normalized.groups ?? []).map((group) => {
			if (isFolder(group)) return group;
			if (!Object.prototype.hasOwnProperty.call(group.templatesByRatio, id)) {
				return group;
			}
			const templatesByRatio = { ...group.templatesByRatio };
			delete templatesByRatio[id];
			return { ...group, templatesByRatio };
		}),
	});
}

function remapTemplateIdMap(
	map: Record<string, string> | undefined,
	cloned: Record<string, string>,
): Record<string, string> {
	const next: Record<string, string> = {};
	for (const [ratio, raw] of Object.entries(map ?? {})) {
		const id = raw?.trim() ?? "";
		next[ratio] = id ? (cloned[id] ?? "") : "";
	}
	return next;
}

/** Assigned template ids on the group's slots and any per-row forks. */
export function templateIdsInGroup(group: TemplateGroup): string[] {
	const ids = new Set<string>();
	for (const id of Object.values(group.templatesByRatio ?? {})) {
		if (id?.trim()) ids.add(id.trim());
	}
	for (const row of group.mergeData?.rows ?? []) {
		for (const id of Object.values(row.templatesByRatio ?? {})) {
			if (id?.trim()) ids.add(id.trim());
		}
	}
	for (const imp of group.mergeImports ?? []) {
		for (const row of imp.data.rows ?? []) {
			for (const id of Object.values(row.templatesByRatio ?? {})) {
				if (id?.trim()) ids.add(id.trim());
			}
		}
	}
	return [...ids];
}

export interface GroupRatioVariant {
	ratio: string;
	templateId: string;
}

function bulkFromPipeline(
	pipeline: { generation_settings?: Record<string, unknown> } | null | undefined,
): BulkGenerateConfig {
	return normalizeBulkGenerate(
		(pipeline?.generation_settings as { bulkGenerate?: BulkGenerateConfig } | undefined)
			?.bulkGenerate,
	);
}

/** Assigned sizes on a group. A row fork overlays that row's map on the masters. */
export function ratioVariantsForGroup(
	group: TemplateGroup,
	currentTemplateId?: string | null,
): GroupRatioVariant[] {
	const id = currentTemplateId?.trim() ?? "";
	const allRows = [
		...(group.mergeData?.rows ?? []),
		...(group.mergeImports ?? []).flatMap((imp) => imp.data.rows ?? []),
	];
	const row = id
		? allRows.find((r) =>
				Object.values(r.templatesByRatio ?? {}).some((tid) => tid === id),
			)
		: undefined;
	const map = { ...group.templatesByRatio, ...(row?.templatesByRatio ?? {}) };
	return sortPipelineRatioIds(
		Object.entries(map)
			.filter(([, tid]) => typeof tid === "string" && tid.trim())
			.map(([ratio]) => ratio),
	).map((ratio) => ({ ratio, templateId: (map[ratio] ?? "").trim() }));
}

/**
 * The template group that owns `templateId` (slot or row fork), or the group
 * named by `templateGroupId` when the open canvas is a generated instance.
 */
export function findTemplateGroupForTemplate(
	pipelines: Array<{
		id?: string;
		generation_settings?: Record<string, unknown>;
	}>,
	opts: {
		templateId: string;
		templateGroupId?: string | null;
		pipelineId?: string | null;
	},
): TemplateGroup | null {
	const templateId = opts.templateId.trim();
	const groupId = opts.templateGroupId?.trim() || "";
	const pipelineId = opts.pipelineId?.trim() || "";

	const eachGroup = (
		pred: (
			pipeline: (typeof pipelines)[number],
			group: TemplateGroup,
		) => boolean,
	): TemplateGroup | null => {
		for (const pipeline of pipelines) {
			for (const group of bulkFromPipeline(pipeline).groups ?? []) {
				if (pred(pipeline, group)) return group;
			}
		}
		return null;
	};

	if (templateId) {
		const hit = eachGroup((_p, g) => templateIdsInGroup(g).includes(templateId));
		if (hit) return hit;
	}
	if (groupId && pipelineId) {
		const scoped = eachGroup((p, g) => p.id === pipelineId && g.id === groupId);
		if (scoped) return scoped;
	}
	if (groupId) {
		const any = eachGroup((_p, g) => g.id === groupId);
		if (any) return any;
	}
	return null;
}

export function ratioVariantsForTemplate(
	pipelines: Array<{
		id?: string;
		generation_settings?: Record<string, unknown>;
	}>,
	opts: {
		templateId: string;
		templateGroupId?: string | null;
		pipelineId?: string | null;
	},
): GroupRatioVariant[] {
	const group = findTemplateGroupForTemplate(pipelines, opts);
	if (!group) return [];
	return ratioVariantsForGroup(group, opts.templateId);
}

function cloneGroupMergeData(
	data: MergeData | undefined,
	cloned: Record<string, string>,
): MergeData {
	if (!data) return { rows: [] };
	return {
		...(data.columns ? { columns: [...data.columns] } : {}),
		rows: data.rows.map((row) => ({
			...row,
			id: newMergeRowId(),
			values: { ...row.values },
			...(row.clipBindings ? { clipBindings: { ...row.clipBindings } } : {}),
			...(row.clipIdeas
				? {
						clipIdeas: Object.fromEntries(
							Object.entries(row.clipIdeas).map(([key, idea]) => [
								key,
								{ ...idea },
							]),
						),
					}
				: {}),
			...(row.aiContent ? { aiContent: { ...row.aiContent } } : {}),
			...(row.templatesByRatio
				? { templatesByRatio: remapTemplateIdMap(row.templatesByRatio, cloned) }
				: {}),
		})),
	};
}

function cloneGroupMergeImports(
	imports: MergeImport[] | undefined,
	cloned: Record<string, string>,
): MergeImport[] | undefined {
	if (!imports?.length) return imports;
	return imports.map((imp) => ({
		...imp,
		id: `${imp.id}_copy`,
		data: cloneGroupMergeData(imp.data, cloned),
	}));
}

/**
 * Insert a copy of `groupId`. Caller clones Shotstack templates first and
 * passes old→new ids so the copy does not share canvases with the original.
 */
export function duplicateTemplateGroup(
	config: BulkGenerateConfig | null | undefined,
	groupId: string,
	opts: {
		newGroupId: string;
		name: string;
		clonedTemplateIds: Record<string, string>;
	},
): BulkGenerateConfig {
	const normalized = normalizeBulkGenerate(config);
	const source = findGroup(normalized, groupId);
	if (isFolder(source)) return normalized;
	const siblings = childrenOf(normalized.groups ?? [], source.parentId);
	const sourceIndex = siblings.findIndex((g) => g.id === source.id);
	return upsertGroup(
		normalized,
		emptyTemplateGroup({
			id: opts.newGroupId,
			name: opts.name.trim() || "Untitled",
			parentId: source.parentId,
			sortOrder: (source.sortOrder ?? sourceIndex) + 0.5,
			templatesByRatio: remapTemplateIdMap(
				source.templatesByRatio,
				opts.clonedTemplateIds,
			),
			mergeData: cloneGroupMergeData(source.mergeData, opts.clonedTemplateIds),
			mergeImports: cloneGroupMergeImports(
				source.mergeImports,
				opts.clonedTemplateIds,
			),
			clipMatch: source.clipMatch
				? {
						...source.clipMatch,
						...(source.clipMatch.clipIds
							? { clipIds: [...source.clipMatch.clipIds] }
							: {}),
					}
				: source.clipMatch,
			defaultMergeFields: [...(source.defaultMergeFields ?? [])],
			apiExport: source.apiExport,
			componentScenes: source.componentScenes,
			ratioSync: source.ratioSync ? { ...source.ratioSync } : undefined,
		}),
		true,
	);
}

/**
 * Merge a Generate-section patch onto one group without replacing other groups'
 * tables. A root `templatesByRatio` / `mergeData` write folds into `groupId`
 * (or the selected group).
 */
/**
 * Local groups a live refresh keeps because the server has not seen them yet.
 * A group this tab made and has not saved is one of those. A group this tab last
 * read from the server and the server no longer lists was removed elsewhere, as
 * is one on the deleted list, and keeping it would leave it on screen.
 */
export function unsavedLocalGroups<T extends { id: string }>(
	local: readonly T[],
	incoming: { groups?: readonly { id: string }[]; deletedGroupIds?: readonly string[] },
	lastRead: { groups?: readonly { id: string }[] },
): T[] {
	const gone = new Set<string>(incoming.deletedGroupIds ?? []);
	for (const g of lastRead.groups ?? []) gone.add(g.id);
	for (const g of incoming.groups ?? []) gone.add(g.id);
	return local.filter((g) => !gone.has(g.id));
}

export function mergeBulkGeneratePatch(
	prev: BulkGenerateConfig | null | undefined,
	patch: BulkGenerateConfig | Record<string, unknown>,
	groupId?: string | null,
): BulkGenerateConfig {
	const base = normalizeBulkGenerate(prev);
	const p = patch as BulkGenerateConfig;
	const targetId = groupId || p.selectedGroupId || base.selectedGroupId;
	let next: BulkGenerateConfig = { ...base, ...p, groups: [...(base.groups ?? [])] };

	if (Array.isArray(p.groups) && !groupId) {
		// The listed ids are the new set (delete is an omission). A group that
		// omitted `mergeData` keeps the stored table. kind / parentId omitted by
		// an older editor tab keep the stored nest — otherwise the next PATCH
		// flattens a series.
		const prevById = new Map((base.groups ?? []).map((g) => [g.id, g]));
		next.groups = p.groups.map((incoming) => {
			const prevG = prevById.get(incoming.id);
			if (!prevG) return emptyTemplateGroup(incoming);
			const merge = applyGroupMergeState(prevG, {
				mergeData: incoming.mergeData,
				mergeImports: incoming.mergeImports,
			});
			return emptyTemplateGroup({
				...prevG,
				...incoming,
				kind: incomingGroupKind(incoming, prevG.kind),
				parentId: incomingGroupParentId(incoming, prevG.parentId),
				mergeData:
					incoming.mergeData !== undefined || incoming.mergeImports !== undefined
						? merge.mergeData
						: prevG.mergeData,
				mergeImports:
					incoming.mergeData !== undefined || incoming.mergeImports !== undefined
						? merge.mergeImports
						: prevG.mergeImports,
				templatesByRatio: keepStoredForkedSlots(
					prevG.templatesByRatio,
					incoming.templatesByRatio,
					base.groups ?? [],
					incoming.id,
				),
			});
		});
		if (p.selectedGroupId) next.selectedGroupId = p.selectedGroupId;
		if (p.reframe) {
			next.reframe = {
				...(base.reframe ?? {}),
				...p.reframe,
			} as BulkGenerateConfig["reframe"];
		}
		// Two editors can save different videos at the same time. Each PATCH lists
		// every group that client knew about, so a group the other save just
		// added is missing from this list. Dropping it is what made one of two
		// simultaneous videos disappear. A delete is the exception: it stamps
		// deletedGroupIds, and those stay gone.
		// A tab that has not refreshed still lists a group deleted elsewhere, so a
		// listed id does not undo a delete unless the save says it restored it. A
		// group still in the row is live, whatever the list says: server writers
		// upsert fixed ids directly.
		const storedIds = new Set((base.groups ?? []).map((g) => g.id));
		const storedTombstones = new Set(base.deletedGroupIds ?? []);
		const restored = new Set(
			Array.isArray(p.restoredGroupIds) ? p.restoredGroupIds : [],
		);
		next.groups = (next.groups ?? []).filter(
			(g) =>
				storedIds.has(g.id) ||
				!storedTombstones.has(g.id) ||
				restored.has(g.id),
		);
		const incomingIds = new Set((next.groups ?? []).map((g) => g.id));
		const tombstones = new Set([
			...storedTombstones,
			...(Array.isArray(p.deletedGroupIds) ? p.deletedGroupIds : []),
		]);
		for (const id of incomingIds) tombstones.delete(id);
		for (const prevG of base.groups ?? []) {
			if (!incomingIds.has(prevG.id) && !tombstones.has(prevG.id)) {
				next.groups = [...(next.groups ?? []), prevG];
			}
		}
		next.deletedGroupIds = [...tombstones];
		next.restoredGroupIds = undefined;
		if (Object.prototype.hasOwnProperty.call(p, "masterGroupId")) {
			next.masterGroupId = coerceMasterGroupId(
				p.masterGroupId,
				next.groups ?? [],
			);
		}
		return normalizeBulkGenerate(next);
	}

	const target = findGroup(base, targetId);
	const patchRec = patch as Record<string, unknown>;
	const mergeTouched =
		p.mergeData !== undefined ||
		p.mergeImports !== undefined ||
		patchRec.addImport === true ||
		Array.isArray(patchRec.selectImportIds) ||
		typeof patchRec.deleteImportId === "string";
	const applied = mergeTouched
		? applyGroupMergeState(target, {
				mergeData: p.mergeData,
				mergeImports: p.mergeImports,
				addImport: patchRec.addImport === true,
				selectImportIds: Array.isArray(patchRec.selectImportIds)
					? (patchRec.selectImportIds as string[])
					: undefined,
				deleteImportId:
					typeof patchRec.deleteImportId === "string"
						? patchRec.deleteImportId
						: undefined,
			})
		: null;
	const folded: TemplateGroup = {
		...target,
		...(p.templatesByRatio
			? { templatesByRatio: { ...target.templatesByRatio, ...p.templatesByRatio } }
			: {}),
		...(applied
			? { mergeData: applied.mergeData, mergeImports: applied.mergeImports }
			: {}),
		...(p.clipMatch ? { clipMatch: { ...target.clipMatch, ...p.clipMatch } } : {}),
		...(p.defaultMergeFields
			? { defaultMergeFields: p.defaultMergeFields }
			: {}),
	};
	next = upsertGroup(next, folded);
	next.restoredGroupIds = undefined;
	if (p.selectedGroupId) next.selectedGroupId = p.selectedGroupId;
	if (p.reframe) {
		next.reframe = { ...(base.reframe ?? {}), ...p.reframe } as BulkGenerateConfig["reframe"];
	}
	if (p.apiExport) next.apiExport = p.apiExport;
	if (p.mergeUploadFolder) next.mergeUploadFolder = p.mergeUploadFolder;
	if (Object.prototype.hasOwnProperty.call(p, "masterGroupId")) {
		next.masterGroupId = coerceMasterGroupId(
			p.masterGroupId,
			next.groups ?? [],
		);
	}
	return normalizeBulkGenerate(next);
}

function incomingGroupKind(
	incoming: Partial<TemplateGroup>,
	fallback?: TemplateGroup["kind"],
): TemplateGroup["kind"] {
	if (incoming.kind === "folder" || incoming.kind === "video") return incoming.kind;
	return fallback;
}

/** Explicit `parentId` (including null/empty → root). Omitted key keeps fallback. */
function incomingGroupParentId(
	incoming: Partial<TemplateGroup>,
	fallback?: string | null,
): string | undefined {
	if (!Object.prototype.hasOwnProperty.call(incoming, "parentId")) {
		return fallback?.trim() || undefined;
	}
	const raw = incoming.parentId;
	if (typeof raw === "string" && raw.trim()) return raw.trim();
	return undefined;
}

function mergeDataKey(data: MergeData | undefined): string {
	return JSON.stringify(data ?? null);
}

/**
 * What to write for `bulkGenerate` — each group's `mergeData` is dropped unless
 * this tab changed that group, so a reframe save cannot wipe another group's
 * rows (the same rule as the old root `mergeData` omit).
 */
export function bulkGenerateToSave(
	local: BulkGenerateConfig,
	lastRead: BulkGenerateConfig | null | undefined,
): BulkGenerateConfig {
	const loc = normalizeBulkGenerate(local);
	const known = lastRead ? normalizeBulkGenerate(lastRead) : null;
	const groups = (loc.groups ?? []).map((g) => {
		const prev = known?.groups?.find((x) => x.id === g.id);
		const dataSame =
			known && mergeDataKey(g.mergeData) === mergeDataKey(prev?.mergeData);
		const importsSame =
			known && mergeImportsKey(g.mergeImports) === mergeImportsKey(prev?.mergeImports);
		if (dataSame && importsSame) {
			const { mergeData: _omit, mergeImports: _omitImp, ...rest } = g;
			return rest as TemplateGroup;
		}
		return g;
	});
	const { mergeData: _rootOmit, ...rest } = loc;
	// Deleted when this tab read it, listed and off the list now: this tab brought
	// it back. A tab that never saw the delete cannot say this.
	const nowDeleted = new Set(loc.deletedGroupIds ?? []);
	const listed = new Set(groups.map((g) => g.id));
	const restoredGroupIds = (known?.deletedGroupIds ?? []).filter(
		(id) => listed.has(id) && !nowDeleted.has(id),
	);
	return {
		...rest,
		groups,
		masterGroupId: loc.masterGroupId ?? null,
		...(restoredGroupIds.length ? { restoredGroupIds } : {}),
	};
}

/** True when any template in the group has a bound merge key. */
export function groupHasMergeFields(
	group: TemplateGroup | null | undefined,
	boundKeysByTemplateId: Record<string, string[]>,
): boolean {
	if (!group || isFolder(group)) return false;
	for (const id of Object.values(group.templatesByRatio)) {
		if (!id) continue;
		if ((boundKeysByTemplateId[id] ?? []).length > 0) return true;
	}
	return false;
}

/** Union of keys bound on this group's templates, then its default columns. */
export function boundKeysForGroup(
	group: TemplateGroup | null | undefined,
	boundKeysByTemplateId: Record<string, string[]> = {},
): string[] {
	if (!group) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	const push = (raw: string) => {
		const key = raw.trim();
		if (!key || seen.has(key)) return;
		seen.add(key);
		out.push(key);
	};
	for (const id of Object.values(group.templatesByRatio ?? {})) {
		if (!id) continue;
		for (const k of boundKeysByTemplateId[id] ?? []) push(k);
	}
	for (const k of group.defaultMergeFields ?? []) push(k);
	for (const k of group.mergeData?.columns ?? []) push(k);
	return out;
}

/** This group's webhook, or the pipeline-wide fallback. */
export function groupApiExport(
	group: TemplateGroup | null | undefined,
	config?: BulkGenerateConfig | null,
): import("./types").ApiExportConfig | undefined {
	return group?.apiExport ?? config?.apiExport;
}

export function setRowTemplatesByRatio(
	row: MergeRow,
	templatesByRatio: Record<string, string> | undefined,
): MergeRow {
	if (!templatesByRatio || Object.keys(templatesByRatio).length === 0) {
		const { templatesByRatio: _drop, ...rest } = row;
		return rest;
	}
	return { ...row, templatesByRatio };
}

export function folderWriteError(
	group: TemplateGroup | null | undefined,
): string | null {
	if (group && isFolder(group)) {
		return "That id is a folder. Assign templates and merge rows on a video group.";
	}
	return null;
}

export function seedSuggestedColumns(group: TemplateGroup, keys: string[]): TemplateGroup {
	const columns = [...(group.mergeData?.columns ?? [])];
	for (const raw of keys) {
		if (raw && !columns.includes(raw)) columns.push(raw);
	}
	const rows = group.mergeData?.rows?.length
		? group.mergeData.rows
		: [createMergeRow()];
	const mergeData = normalizeMergeData({ rows, columns });
	const applied = applyGroupMergeState(group, { mergeData });
	return {
		...group,
		mergeData: applied.mergeData,
		mergeImports: applied.mergeImports,
		defaultMergeFields: group.defaultMergeFields ?? [...DEFAULT_DEFAULT_MERGE_FIELDS],
	};
}
