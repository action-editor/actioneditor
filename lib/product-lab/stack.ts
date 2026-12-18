import type { ProductLabStackItem } from "./types";
import { isAssetKind, isItemStatus, isStackRole, newStackItemId } from "./types";

export function recalcTotalValue(items: ProductLabStackItem[]): number {
	return items.reduce((sum, item) => sum + (Number.isFinite(item.valueUsd) ? item.valueUsd : 0), 0);
}

export function sortStack(items: ProductLabStackItem[]): ProductLabStackItem[] {
	return [...items].sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
}

export function reorderStack(items: ProductLabStackItem[], orderedIds: string[]): ProductLabStackItem[] {
	const byId = new Map(items.map((i) => [i.id, i]));
	const next: ProductLabStackItem[] = [];
	const seen = new Set<string>();
	for (const id of orderedIds) {
		const row = byId.get(id);
		if (!row || seen.has(id)) continue;
		seen.add(id);
		next.push({ ...row, sortOrder: next.length });
	}
	for (const row of sortStack(items)) {
		if (seen.has(row.id)) continue;
		next.push({ ...row, sortOrder: next.length });
	}
	return next;
}

export function removeStackItem(items: ProductLabStackItem[], itemId: string): ProductLabStackItem[] {
	return sortStack(items.filter((i) => i.id !== itemId)).map((item, i) => ({
		...item,
		sortOrder: i,
	}));
}

/** Brief/title change marks the item draft so regenerate is required. Attach does not invent a blob. */
export function patchStackItem(
	items: ProductLabStackItem[],
	itemId: string,
	patch: Partial<Pick<ProductLabStackItem, "title" | "brief" | "valueUsd" | "status" | "kind">>,
): ProductLabStackItem[] {
	return items.map((item) => {
		if (item.id !== itemId) return item;
		// An omitted field arrives as undefined and must not overwrite the item:
		// a title-only patch used to blank the brief and write a null column.
		const provided = Object.fromEntries(
			Object.entries(patch).filter(([, value]) => value !== undefined),
		) as typeof patch;
		const next = { ...item, ...provided };
		const textChanged =
			(patch.title !== undefined && patch.title !== item.title) ||
			(patch.brief !== undefined && patch.brief !== item.brief);
		if (textChanged && item.source === "generated" && item.status === "ready") {
			next.status = "draft";
		}
		return next;
	});
}

export function attachStackItem(opts: {
	items: ProductLabStackItem[];
	title: string;
	libraryFileId?: string;
	documentId?: string;
	kind?: ProductLabStackItem["kind"];
	source: "attached" | "uploaded";
	brief?: string;
	valueUsd?: number;
}): ProductLabStackItem[] {
	const item: ProductLabStackItem = {
		id: newStackItemId(),
		role: "extra",
		kind: opts.kind ?? "file",
		source: opts.source,
		title: opts.title.trim() || "Attached file",
		brief: opts.brief?.trim() || "Attached from the project library.",
		valueUsd: opts.valueUsd ?? 0,
		status: "ready",
		sortOrder: opts.items.length,
		libraryFileId: opts.libraryFileId,
		documentId: opts.documentId,
	};
	return [...opts.items, item];
}

/** Keep ready/generating files; drop matching planned slots so replan does not wipe them. */
export function mergeKeepReadyItems(
	current: ProductLabStackItem[],
	planned: ProductLabStackItem[],
): ProductLabStackItem[] {
	const keep = current.filter((i) => i.status === "ready" || i.status === "generating");
	const occupied = new Set(keep.map((i) => `${i.role}:${i.kind}`));
	const incoming = planned.filter((a) => {
		if (a.source === "attached" || a.source === "uploaded") return false;
		return !occupied.has(`${a.role}:${a.kind}`);
	});
	return [...keep, ...incoming].map((a, i) => ({ ...a, sortOrder: i }));
}

export function slugifyFilename(title: string): string {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60);
	return slug || "item";
}

export function isCoverItem(item: ProductLabStackItem): boolean {
	return item.kind === "images" && /cover/i.test(item.title);
}

export function packFilename(item: ProductLabStackItem, index: number, ext: string): string {
	const clean = ext.replace(/^\./, "") || "bin";
	if (isCoverItem(item)) return `00-cover.${clean}`;
	const n = String(index + 1).padStart(2, "0");
	const role = item.role === "core" ? "core" : item.role === "bonus" ? "bonus" : "extra";
	return `${n}-${role}-${slugifyFilename(item.title)}.${clean}`;
}

export function parseStackItem(raw: unknown, fallbackOrder = 0): ProductLabStackItem | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const kind = isAssetKind(r.kind) ? r.kind : null;
	const role = isStackRole(r.role) ? r.role : "bonus";
	if (!kind) return null;
	const title = String(r.title ?? "").trim();
	if (!title) return null;
	const status = isItemStatus(r.status) ? r.status : "draft";
	const source =
		r.source === "attached" || r.source === "uploaded" || r.source === "generated"
			? r.source
			: "generated";
	const prompts = Array.isArray(r.prompts)
		? r.prompts.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
		: undefined;
	return {
		id: typeof r.id === "string" && r.id.trim() ? r.id.trim() : newStackItemId(),
		role,
		kind,
		source,
		title,
		brief: String(r.brief ?? "").trim(),
		valueUsd: Number.isFinite(Number(r.valueUsd)) ? Number(r.valueUsd) : 0,
		status,
		sortOrder: Number.isFinite(Number(r.sortOrder)) ? Number(r.sortOrder) : fallbackOrder,
		prompts,
		documentId: typeof r.documentId === "string" ? r.documentId : undefined,
		libraryFileId: typeof r.libraryFileId === "string" ? r.libraryFileId : undefined,
		libraryFileUrl: typeof r.libraryFileUrl === "string" ? r.libraryFileUrl : undefined,
		pipelineId: typeof r.pipelineId === "string" ? r.pipelineId : undefined,
		jobId: typeof r.jobId === "string" ? r.jobId : undefined,
		lastBuiltBy: typeof r.lastBuiltBy === "string" ? r.lastBuiltBy : undefined,
	};
}
