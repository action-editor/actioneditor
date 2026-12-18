/**
 * vision-wait-progress.ts — Read the scene-timeline job a parked clip-ideas
 * row waits on (args.__visionWait, set by the worker's release) and fold its
 * progress into the row's (visionWaitProgress). One extra read, only for a
 * pending row that is waiting.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { visionWaitProgress } from "@/lib/mcp/job-progress";

export function visionWaitJobId(row: { status?: string | null; args?: unknown }): string | null {
	if (row.status !== "pending") return null;
	const args = row.args && typeof row.args === "object" && !Array.isArray(row.args) ? (row.args as Record<string, unknown>) : null;
	const wait = args?.__visionWait;
	return typeof wait === "string" && wait ? wait : null;
}

export async function progressWithVisionWait(
	supabase: SupabaseClient,
	row: { status?: string | null; args?: unknown; progress?: unknown; user_id?: string | null },
	shown: unknown,
): Promise<unknown> {
	const wait = visionWaitJobId(row);
	if (!wait) return shown;
	try {
		let query = supabase.from("mcp_jobs").select("status, progress").eq("id", wait);
		if (row.user_id) query = query.eq("user_id", row.user_id);
		const { data } = await query.maybeSingle<{ status: string; progress: unknown }>();
		return visionWaitProgress(shown, data ?? null);
	} catch {
		return shown;
	}
}
