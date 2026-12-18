/**
 * How often a member's page is seen and its blocks used (table
 * `page_counts` app block extras). Server
 * only. A count that can't be written is skipped, never failing the page or
 * the copy; a database without the table shows none.
 */

import { getServiceSupabase } from "@/lib/supabase/service";

export type CountKind = "view" | "copy";

/** Adds one to today's count. Never throws. */
export async function bumpPageCount(pageId: string, blockId: string, kind: CountKind): Promise<void> {
	try {
		const { error } = await getServiceSupabase().rpc("bump_page_count", { p_page: pageId, p_block: blockId.slice(0, 80), p_kind: kind });
		if (error) throw new Error(error.message);
	} catch (e) {
		console.warn("[pages] count not kept:", e instanceof Error ? e.message : e);
	}
}

/** What the member sees: page views and each block's copies, over the last 30 days and in all. */
export interface PageCounts {
	views30: number;
	viewsAll: number;
	/** Copies opened from each template block, by block id. */
	copies30: Record<string, number>;
	copiesAll: Record<string, number>;
}

export const NO_COUNTS: PageCounts = { views30: 0, viewsAll: 0, copies30: {}, copiesAll: {} };

/** Never throws: none when the table is missing. */
export async function pageCounts(pageId: string, now = Date.now()): Promise<PageCounts> {
	try {
		const { data, error } = await getServiceSupabase().from("page_counts").select("block_id, kind, day, count").eq("page_id", pageId).limit(5000);
		if (error) throw new Error(error.message);
		const since = new Date(now - 30 * 86_400_000).toISOString().slice(0, 10);
		const out: PageCounts = { views30: 0, viewsAll: 0, copies30: {}, copiesAll: {} };
		for (const r of (data ?? []) as { block_id: string; kind: CountKind; day: string; count: number }[]) {
			const recent = r.day >= since;
			if (r.kind === "view") {
				out.viewsAll += r.count;
				if (recent) out.views30 += r.count;
			} else if (r.block_id) {
				out.copiesAll[r.block_id] = (out.copiesAll[r.block_id] ?? 0) + r.count;
				if (recent) out.copies30[r.block_id] = (out.copies30[r.block_id] ?? 0) + r.count;
			}
		}
		return out;
	} catch {
		return NO_COUNTS;
	}
}
