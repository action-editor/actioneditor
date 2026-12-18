/**
 * The sales page of a locked board or course: its name, summary and the text its owner wrote to sell it. Shown to
 * people who may not open it, so it never carries a thread, a post or a
 * lesson. Server only; served with the offers (/api/access/offers).
 */

import { getServiceSupabase } from "@/lib/supabase/service";
import { tableMissing } from "@/lib/training/types";
import type { SalesPage } from "./types";

/** The sales page of a published board or course, or null when there is none by that id. */
export async function salesPageFor(target: { kind: "course" | "board"; id: string }): Promise<SalesPage | null> {
	// "*": a site whose database has no sales_page column yet still shows the title and summary.
	const { data, error } = await getServiceSupabase()
		.from(target.kind === "board" ? "community_boards" : "training_courses")
		.select("*")
		.eq("id", target.id)
		.eq("published", true)
		.maybeSingle();
	if (error) {
		if (tableMissing(error)) return null;
		throw new Error(error.message);
	}
	if (!data) return null;
	const row = data as Record<string, unknown>;
	return {
		title: String(row.title ?? ""),
		summary: String(row.summary ?? ""),
		body: typeof row.sales_page === "string" ? row.sales_page : "",
	};
}

/** A failed save of a sales page on a site whose database was not updated, in plain words; else null. */
export function salesPageColumnMissing(message: string): string | null {
	return /sales_page/.test(message) && /column|schema cache/i.test(message)
		? "Sales pages need a database update first: /admin → Database → Update database."
		: null;
}
