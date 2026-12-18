/**
 * lib/mcp/paging.ts — offset paging for MCP listings that grew too large to
 * read in one reply (folder_browse, pipeline_list). The cursor is the next
 * offset as a string; `offset` is accepted too so a caller can jump.
 */

import type { JsonSchemaNode } from "./types";

export type PageRequest = { limit: number; offset: number };

export type PageInfo = {
	total: number;
	hasMore: boolean;
	nextCursor: string | null;
};

/** `limit` / `cursor` / `offset` schema entries to spread into a tool's properties. */
export function pagingProps(defaultLimit: number, maxLimit: number): Record<string, JsonSchemaNode> {
	return {
		limit: { type: "number", default: defaultLimit, description: `Page size (max ${maxLimit}).` },
		cursor: { type: "string", description: "nextCursor from the previous page." },
	};
}

/** Reads limit (clamped to 1..max) and the start offset from cursor or offset. */
export function readPage(
	args: Record<string, unknown>,
	defaultLimit: number,
	maxLimit: number,
): PageRequest {
	const rawLimit = Number(args.limit);
	const limit =
		Number.isFinite(rawLimit) && rawLimit > 0
			? Math.min(Math.floor(rawLimit), maxLimit)
			: defaultLimit;
	const rawStart = args.cursor ?? args.offset;
	const start = Number(typeof rawStart === "string" ? rawStart.trim() : rawStart);
	const offset = Number.isFinite(start) && start > 0 ? Math.floor(start) : 0;
	return { limit, offset };
}

export function pageInfo(page: PageRequest, returned: number, total: number): PageInfo {
	const end = page.offset + returned;
	const hasMore = end < total;
	return { total, hasMore, nextCursor: hasMore ? String(end) : null };
}

/** One page of an in-memory list, with its paging fields. */
export function slicePage<T>(rows: T[], page: PageRequest): { items: T[] } & PageInfo {
	const items = rows.slice(page.offset, page.offset + page.limit);
	return { items, ...pageInfo(page, items.length, rows.length) };
}
