/**
 * Folder / video tree over a flat TemplateGroup[].
 * parentId + sibling-local sortOrder; no nested children arrays.
 */

import type { TemplateGroup } from "./types";

export const MAX_GROUP_TREE_DEPTH = 4;

export type TemplateGroupKind = "folder" | "video";

export type TreeGroup = Pick<
	TemplateGroup,
	"id" | "name" | "sortOrder" | "kind" | "parentId" | "templatesByRatio"
>;

export function isFolder(
	group: Pick<TemplateGroup, "kind"> | null | undefined,
): boolean {
	return group?.kind === "folder";
}

export function isVideoGroup(
	group: Pick<TemplateGroup, "kind"> | null | undefined,
): boolean {
	return !!group && !isFolder(group);
}

export function parentKey(parentId?: string | null): string {
	return typeof parentId === "string" && parentId.trim() ? parentId.trim() : "";
}

function siblingSort(a: TreeGroup, b: TreeGroup): number {
	return (
		(a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
		a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
	);
}

export function childrenOf<T extends TreeGroup>(
	groups: readonly T[],
	parentId?: string | null,
): T[] {
	const key = parentKey(parentId);
	return groups.filter((g) => parentKey(g.parentId) === key).sort(siblingSort);
}

export function videoGroups<T extends TreeGroup>(groups: readonly T[]): T[] {
	return groups.filter((g) => isVideoGroup(g));
}

export function hasFolders(groups: readonly TreeGroup[]): boolean {
	return groups.some((g) => isFolder(g));
}

export function nodeDepth(
	groups: readonly TreeGroup[],
	groupId: string,
): number {
	const byId = new Map(groups.map((g) => [g.id, g]));
	let depth = 0;
	let cur = byId.get(groupId);
	const seen = new Set<string>();
	while (cur?.parentId) {
		if (seen.has(cur.id)) break;
		seen.add(cur.id);
		depth += 1;
		cur = byId.get(cur.parentId);
	}
	return depth;
}

export function subtreeHeight(
	groups: readonly TreeGroup[],
	groupId: string,
): number {
	const kids = childrenOf(groups, groupId);
	if (kids.length === 0) return 0;
	return 1 + Math.max(...kids.map((k) => subtreeHeight(groups, k.id)));
}

export function wouldCycle(
	groups: readonly TreeGroup[],
	groupId: string,
	newParentId?: string | null,
): boolean {
	const dest = parentKey(newParentId);
	if (!dest) return false;
	if (dest === groupId) return true;
	const byId = new Map(groups.map((g) => [g.id, g]));
	const seen = new Set<string>();
	let cur: string | undefined = dest;
	while (cur) {
		if (cur === groupId) return true;
		if (seen.has(cur)) return true;
		seen.add(cur);
		cur = byId.get(cur)?.parentId ?? undefined;
	}
	return false;
}

/** Validate nesting under `newParentId` (null/omit = root, no check). */
export function nestUnderError(
	groups: readonly TreeGroup[],
	newParentId?: string | null,
	opts?: { movingId?: string },
): string | null {
	const dest = parentKey(newParentId);
	if (!dest) return null;
	const parent = groups.find((g) => g.id === dest);
	if (!parent) return "Parent folder not found.";
	if (!isFolder(parent)) return "Can only nest under a folder.";
	const movingId = opts?.movingId;
	if (movingId && wouldCycle(groups, movingId, dest)) {
		return "Cannot move a folder into itself or one of its descendants.";
	}
	const extra =
		movingId && groups.some((g) => g.id === movingId)
			? subtreeHeight(groups, movingId)
			: 0;
	if (nodeDepth(groups, dest) + 1 + extra > MAX_GROUP_TREE_DEPTH) {
		return `Cannot nest deeper than ${MAX_GROUP_TREE_DEPTH} levels.`;
	}
	return null;
}

export function moveError(
	groups: readonly TreeGroup[],
	groupId: string,
	newParentId?: string | null,
): string | null {
	const moving = groups.find((g) => g.id === groupId);
	if (!moving) return "Group not found.";
	return nestUnderError(groups, newParentId, { movingId: groupId });
}

/** All nodes under `folderId` (not including the folder), depth-first. */
export function descendants<T extends TreeGroup>(
	groups: readonly T[],
	folderId: string,
): T[] {
	const out: T[] = [];
	const walk = (parentId: string) => {
		for (const child of childrenOf(groups, parentId)) {
			out.push(child);
			if (isFolder(child)) walk(child.id);
		}
	};
	walk(folderId);
	return out;
}

/**
 * Videos in tree order. `rootId` omitted = whole pipeline (root mix).
 * A folder id walks only that folder's descendants. A video id returns itself.
 */
export function flattenVideosInTreeOrder<T extends TreeGroup>(
	groups: readonly T[],
	rootId?: string | null,
): T[] {
	const videos: T[] = [];
	const walk = (parentId: string | null) => {
		for (const child of childrenOf(groups, parentId)) {
			if (isFolder(child)) walk(child.id);
			else videos.push(child);
		}
	};
	if (rootId) {
		const node = groups.find((g) => g.id === rootId);
		if (!node) return [];
		if (isFolder(node)) walk(node.id);
		else return [node];
		return videos;
	}
	walk(null);
	return videos;
}

export function firstVideoInTreeOrder<T extends TreeGroup>(
	groups: readonly T[],
): T | undefined {
	return flattenVideosInTreeOrder(groups)[0];
}

export function nestParentId(
	groups: readonly TreeGroup[],
	selectedId?: string | null,
): string | undefined {
	if (!selectedId) return undefined;
	const selected = groups.find((g) => g.id === selectedId);
	if (selected && isFolder(selected)) return selected.id;
	return undefined;
}

export function visibleTreeNodes<T extends TreeGroup>(
	groups: readonly T[],
	query: string,
	expandedIds?: ReadonlySet<string>,
): T[] {
	const q = query.trim().toLowerCase();
	const ordered = flattenTreeNodes(groups);
	if (q) {
		const matched = new Set(
			groups.filter((g) => g.name.toLowerCase().includes(q)).map((g) => g.id),
		);
		const byId = new Map(groups.map((g) => [g.id, g]));
		const keep = new Set<string>();
		for (const id of matched) {
			let cur: T | undefined = byId.get(id) as T | undefined;
			const seen = new Set<string>();
			while (cur && !seen.has(cur.id)) {
				keep.add(cur.id);
				seen.add(cur.id);
				cur = cur.parentId ? (byId.get(cur.parentId) as T | undefined) : undefined;
			}
		}
		return ordered.filter((g) => keep.has(g.id));
	}
	if (!expandedIds) return ordered;
	const hidden = new Set<string>();
	const walk = (parentId: string | null, ancestorCollapsed: boolean) => {
		for (const child of childrenOf(groups, parentId)) {
			if (ancestorCollapsed) hidden.add(child.id);
			if (isFolder(child)) {
				walk(child.id, ancestorCollapsed || !expandedIds.has(child.id));
			}
		}
	};
	walk(null, false);
	return ordered.filter((g) => !hidden.has(g.id));
}

/** Every node in DFS order (folders and videos), root mix first. */
export function flattenTreeNodes<T extends TreeGroup>(groups: readonly T[]): T[] {
	const out: T[] = [];
	const walk = (parentId: string | null) => {
		for (const child of childrenOf(groups, parentId)) {
			out.push(child);
			if (isFolder(child)) walk(child.id);
		}
	};
	walk(null);
	return out;
}

export function sanitizeAndReindexGroups<T extends TemplateGroup>(
	groups: readonly T[],
): T[] {
	const byId = new Map(groups.map((g) => [g.id, g]));
	const cleaned = groups.map((g) => {
		const pid = parentKey(g.parentId);
		if (!pid) {
			if (!g.parentId) return g;
			const { parentId: _drop, ...rest } = g;
			return rest as T;
		}
		const parent = byId.get(pid);
		if (!parent || !isFolder(parent) || wouldCycle(groups, g.id, pid)) {
			const { parentId: _drop, ...rest } = g;
			return rest as T;
		}
		return g;
	});
	const buckets = new Map<string, T[]>();
	for (const g of cleaned) {
		const key = parentKey(g.parentId);
		const list = buckets.get(key) ?? [];
		list.push(g);
		buckets.set(key, list);
	}
	const order = new Map<string, number>();
	for (const list of buckets.values()) {
		list.sort(siblingSort);
		list.forEach((g, i) => order.set(g.id, i));
	}
	return cleaned.map((g) => ({ ...g, sortOrder: order.get(g.id) ?? 0 }));
}
