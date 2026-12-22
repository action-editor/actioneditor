/**
 * Session-only generate selection: which (group, ratio) slots the Templates
 * CTA will render. Independent of `selectedGroupId` (edit focus).
 */

import { type BulkGenerateConfig, selectedGroup, type TemplateGroup } from "./types";
import {
	flattenVideosInTreeOrder,
	isFolder,
	type TreeGroup,
} from "./template-group-tree";

export type GenerateSlot = { groupId: string; ratioId: string; clipSrc?: string };

export type CheckState = "all" | "some" | "none";

const SLOT_SEP = "\u001f";

export function slotKey(groupId: string, ratioId: string): string {
	return `${groupId}${SLOT_SEP}${ratioId}`;
}

export function parseSlotKey(key: string): GenerateSlot | null {
	const i = key.indexOf(SLOT_SEP);
	if (i <= 0 || i === key.length - 1) return null;
	return { groupId: key.slice(0, i), ratioId: key.slice(i + 1) };
}

export function assignedSlotsForGroup(
	group: Pick<TemplateGroup, "id" | "templatesByRatio">,
): GenerateSlot[] {
	const out: GenerateSlot[] = [];
	for (const [ratioId, raw] of Object.entries(group.templatesByRatio ?? {})) {
		if (typeof raw === "string" && raw.trim()) {
			out.push({ groupId: group.id, ratioId });
		}
	}
	return out;
}

/** Error if a folder has no videos, or a descendant video has no template. */
export function folderGenerateError(
	groups: readonly TreeGroup[],
	folderId: string,
): string | null {
	const videos = flattenVideosInTreeOrder(groups, folderId);
	if (videos.length === 0) return "That folder has no video groups.";
	const bare = videos.filter((v) => assignedSlotsForGroup(v).length === 0);
	if (bare.length === 0) return null;
	if (bare.length === 1) {
		return `“${bare[0]!.name}” has no template assigned.`;
	}
	return `${bare.map((v) => v.name).join(", ")} have no template assigned.`;
}

/** Video slots, or every descendant video slot when `group` is a folder. */
export function assignedSlotsForNode(
	group: TreeGroup,
	allGroups: readonly TreeGroup[],
): GenerateSlot[] {
	if (isFolder(group)) {
		return flattenVideosInTreeOrder(allGroups, group.id).flatMap(
			assignedSlotsForGroup,
		);
	}
	return assignedSlotsForGroup(group);
}

export function assignedSlots(
	groups: Array<Pick<TemplateGroup, "id" | "templatesByRatio">>,
): GenerateSlot[] {
	return groups.flatMap(assignedSlotsForGroup);
}

/**
 * Everything a generate run reads from the config, as one string. A page that
 * has just fetched the saved settings waits until its own state gives the same
 * string before it runs. Every group counts, not only the focused one: a run
 * that names slots renders other groups, and an agent's new idea groups reach
 * the page this way. Told by the focused group alone, the wait ended before
 * the new groups arrived and the run rendered nothing.
 */
export function runConfigSnapshot(c: BulkGenerateConfig): string {
	const focused = selectedGroup(c);
	const part = (g: Pick<TemplateGroup, "templatesByRatio" | "mergeData" | "clipMatch">) => ({
		t: g.templatesByRatio,
		m: g.mergeData ?? { rows: [] },
		cm: g.clipMatch ?? {},
	});
	return JSON.stringify({
		rf: c.reframe ?? {},
		g: c.selectedGroupId,
		...part(focused),
		groups: (c.groups ?? []).map((g) => ({ id: g.id, ...part(g) })),
	});
}

/** Parse generate_run `slots` / `groupIds` from MCP args. */
export function slotsFromGenerateArgs(
	args: Record<string, unknown>,
	groups: Array<Pick<TemplateGroup, "id" | "templatesByRatio">>,
): GenerateSlot[] | undefined {
	if (Array.isArray(args.slots) && args.slots.length > 0) {
		const out: GenerateSlot[] = [];
		for (const raw of args.slots) {
			if (!raw || typeof raw !== "object") continue;
			const rec = raw as Record<string, unknown>;
			const groupId = typeof rec.groupId === "string" ? rec.groupId.trim() : "";
			const ratioId = typeof rec.ratioId === "string" ? rec.ratioId.trim() : "";
			if (groupId && ratioId) {
				const clipSrc = typeof rec.clipSrc === "string" && rec.clipSrc.trim() ? rec.clipSrc.trim() : undefined;
				out.push(clipSrc ? { groupId, ratioId, clipSrc } : { groupId, ratioId });
			}
		}
		return out.length > 0 ? out : undefined;
	}
	if (Array.isArray(args.groupIds) && args.groupIds.length > 0) {
		const want = new Set(
			args.groupIds
				.filter((id): id is string => typeof id === "string")
				.map((id) => id.trim())
				.filter(Boolean),
		);
		if (want.size === 0) return undefined;
		const slots = assignedSlots(groups.filter((g) => want.has(g.id)));
		return slots.length > 0 ? slots : undefined;
	}
	return undefined;
}

export function assignedSlotKeys(
	groups: Array<Pick<TemplateGroup, "id" | "templatesByRatio">>,
): string[] {
	return assignedSlots(groups).map((s) => slotKey(s.groupId, s.ratioId));
}

export function pruneGenerateSelection(
	selected: ReadonlySet<string>,
	groups: Array<Pick<TemplateGroup, "id" | "templatesByRatio">>,
): Set<string> {
	const live = new Set(assignedSlotKeys(groups));
	return new Set([...selected].filter((k) => live.has(k)));
}

/** If nothing is checked, select every assigned slot on the focused group. */
export function seedFocusedGroup(
	selected: ReadonlySet<string>,
	groups: readonly TreeGroup[],
	focusedGroupId: string,
): Set<string> {
	if (selected.size > 0) return new Set(selected);
	const group = groups.find((g) => g.id === focusedGroupId);
	if (!group) return new Set();
	return new Set(
		assignedSlotsForNode(group, groups).map((s) => slotKey(s.groupId, s.ratioId)),
	);
}

/**
 * After a slot is assigned: if the group was fully selected (every other
 * assigned slot checked), include the new one. First slot on an empty
 * selection is left to {@link seedFocusedGroup}.
 */
export function withAssignedSlot(
	selected: ReadonlySet<string>,
	group: Pick<TemplateGroup, "id" | "templatesByRatio">,
	ratioId: string,
): Set<string> {
	const next = new Set(selected);
	const others = assignedSlotsForGroup(group).filter((s) => s.ratioId !== ratioId);
	if (others.length > 0 && others.every((s) => selected.has(slotKey(s.groupId, s.ratioId)))) {
		next.add(slotKey(group.id, ratioId));
	}
	return next;
}

export function toggleSlot(
	selected: ReadonlySet<string>,
	groupId: string,
	ratioId: string,
): Set<string> {
	const key = slotKey(groupId, ratioId);
	const next = new Set(selected);
	if (next.has(key)) next.delete(key);
	else next.add(key);
	return next;
}

export function toggleGroup(
	selected: ReadonlySet<string>,
	group: TreeGroup,
	allGroups: readonly TreeGroup[] = [group],
): Set<string> {
	const keys = assignedSlotsForNode(group, allGroups).map((s) =>
		slotKey(s.groupId, s.ratioId),
	);
	if (keys.length === 0) return new Set(selected);
	const next = new Set(selected);
	const allOn = keys.every((k) => next.has(k));
	if (allOn) {
		for (const k of keys) next.delete(k);
	} else {
		for (const k of keys) next.add(k);
	}
	return next;
}

/** Toggle every assigned slot of this ratio across all groups. */
export function toggleRatio(
	selected: ReadonlySet<string>,
	groups: Array<Pick<TemplateGroup, "id" | "templatesByRatio">>,
	ratioId: string,
): Set<string> {
	const keys = assignedSlots(groups)
		.filter((s) => s.ratioId === ratioId)
		.map((s) => slotKey(s.groupId, s.ratioId));
	if (keys.length === 0) return new Set(selected);
	const next = new Set(selected);
	const allOn = keys.every((k) => next.has(k));
	if (allOn) {
		for (const k of keys) next.delete(k);
	} else {
		for (const k of keys) next.add(k);
	}
	return next;
}

export function selectAllSlots(
	groups: Array<Pick<TemplateGroup, "id" | "templatesByRatio">>,
): Set<string> {
	return new Set(assignedSlotKeys(groups));
}

export function groupCheckState(
	selected: ReadonlySet<string>,
	group: TreeGroup,
	allGroups: readonly TreeGroup[] = [group],
): CheckState {
	const keys = assignedSlotsForNode(group, allGroups).map((s) =>
		slotKey(s.groupId, s.ratioId),
	);
	if (keys.length === 0) return "none";
	const n = keys.filter((k) => selected.has(k)).length;
	if (n === 0) return "none";
	if (n === keys.length) return "all";
	return "some";
}

export function ratioCheckState(
	selected: ReadonlySet<string>,
	groups: Array<Pick<TemplateGroup, "id" | "templatesByRatio">>,
	ratioId: string,
): CheckState {
	const keys = assignedSlots(groups)
		.filter((s) => s.ratioId === ratioId)
		.map((s) => slotKey(s.groupId, s.ratioId));
	if (keys.length === 0) return "none";
	const n = keys.filter((k) => selected.has(k)).length;
	if (n === 0) return "none";
	if (n === keys.length) return "all";
	return "some";
}

export function slotsFromKeys(selected: ReadonlySet<string>): GenerateSlot[] {
	const out: GenerateSlot[] = [];
	for (const key of selected) {
		const parsed = parseSlotKey(key);
		if (parsed) out.push(parsed);
	}
	return out;
}

export function selectedRatioIdsForGroup(
	selected: ReadonlySet<string>,
	groupId: string,
): string[] {
	const ids: string[] = [];
	for (const key of selected) {
		const parsed = parseSlotKey(key);
		if (parsed?.groupId === groupId) ids.push(parsed.ratioId);
	}
	return ids;
}

export function countSelectedVideos(
	selected: ReadonlySet<string>,
	jobCountByGroup: Record<string, number>,
): number {
	const sizesByGroup = new Map<string, number>();
	for (const key of selected) {
		const parsed = parseSlotKey(key);
		if (!parsed) continue;
		sizesByGroup.set(parsed.groupId, (sizesByGroup.get(parsed.groupId) ?? 0) + 1);
	}
	let total = 0;
	for (const [groupId, sizes] of sizesByGroup) {
		if (sizes <= 0) continue;
		// No merge rows → one video per selected size (authored fallbacks).
		const jobs = Math.max(1, jobCountByGroup[groupId] ?? 0);
		total += jobs * sizes;
	}
	return total;
}

export function selectedGroupIds(selected: ReadonlySet<string>): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const key of selected) {
		const parsed = parseSlotKey(key);
		if (!parsed || seen.has(parsed.groupId)) continue;
		seen.add(parsed.groupId);
		ids.push(parsed.groupId);
	}
	return ids;
}

export function generateCtaLabel(videoCount: number): string {
	if (videoCount <= 0) return "Generate All Selected Templates";
	return `Generate All Selected Templates (${videoCount} video${videoCount === 1 ? "" : "s"})`;
}

export function generateCtaHint(opts: {
	hasCtx: boolean;
	generating: boolean;
	selected: ReadonlySet<string>;
	groups: Array<Pick<TemplateGroup, "id" | "name" | "templatesByRatio">>;
	jobCountByGroup: Record<string, number>;
	videoCount: number;
}): string | null {
	if (opts.generating) return null;
	if (!opts.hasCtx) return "Open a template in the editor first";
	if (opts.selected.size === 0) return "Select a group or size";
	if (opts.videoCount === 0) return "Assign a template on a selected size";
	return null;
}
