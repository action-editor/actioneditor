/**
 * More ideas from footage already clipped.
 * A run with idea budget left and
 * no fresh file goes back to a file it has clipped and asks again, with the
 * pipeline's list; the run skips the moments the earlier ideas use
 * (lib/clip/ideas-pass.ts).
 *
 * A file gets at most MAX_IDEAS_PASSES passes for one list, and none more once
 * a later pass found nothing new. Both are read from the pipeline's own
 * finished clip-ideas jobs, so nothing extra is stored; changing the list
 * starts the count again.
 */

import { IDEAS_PASS_ARG, ideasPassOf, MAX_IDEAS_PASSES } from "@/lib/clip/ideas-pass";
import type { SupabaseService } from "@/lib/mcp/types";
import type { FootageWakeFile } from "./ideas-quota";

/** One key per list a job names (`args.steerList`, device or account), or null for none. */
export function steerKeyOf(steerList: unknown): string | null {
	const choice = (steerList ?? null) as { where?: unknown; listId?: unknown } | null;
	if (!choice || typeof choice.listId !== "string" || !choice.listId) return null;
	return `${String(choice.where ?? "")}:${choice.listId}`;
}

/** What the pipeline's later passes over one file found. */
export type LaterPasses = { count: number; lastFound: number | null };

/** The pipeline's later passes per file, from its finished jobs (newest first). */
export function laterPassesFromJobs(
	rows: ReadonlyArray<{ args?: unknown; result?: unknown }>,
	steerList: unknown,
): Map<string, LaterPasses> {
	const wanted = steerKeyOf(steerList);
	const out = new Map<string, LaterPasses>();
	for (const row of rows) {
		const args = (row.args ?? {}) as Record<string, unknown>;
		if (ideasPassOf(args) < 2) continue;
		if (steerKeyOf(args.steerList) !== wanted) continue;
		const fileId = typeof args.fileId === "string" ? args.fileId : "";
		if (!fileId) continue;
		const result = (row.result ?? {}) as { count?: unknown; ideas?: unknown };
		const found = Array.isArray(result.ideas) ? result.ideas.length : Number(result.count) || 0;
		const seen = out.get(fileId);
		if (seen) seen.count += 1;
		else out.set(fileId, { count: 1, lastFound: found });
	}
	return out;
}

/**
 * The clipped file to ask again, and which pass that is, or null. Only files
 * with words and finished ideas; the one asked least so far, in the kit's order.
 */
export function pickMoreIdeasFile(opts: {
	footage: readonly FootageWakeFile[];
	transcribedIds: Iterable<string>;
	analyzedIds: Iterable<string>;
	later: ReadonlyMap<string, LaterPasses>;
	remainingQuota: number;
}): { file: FootageWakeFile; pass: number } | null {
	if (opts.remainingQuota <= 0) return null;
	const transcribed = new Set(opts.transcribedIds);
	const analyzed = new Set(opts.analyzedIds);
	let best: { file: FootageWakeFile; pass: number } | null = null;
	for (const file of opts.footage) {
		if (!file.fileId || !file.provider || !file.url) continue;
		if (!transcribed.has(file.fileId) || !analyzed.has(file.fileId)) continue;
		const later = opts.later.get(file.fileId);
		if (later && later.lastFound === 0) continue;
		const pass = (later?.count ?? 0) + 2;
		if (pass > MAX_IDEAS_PASSES) continue;
		if (!best || pass < best.pass) best = { file, pass };
	}
	return best;
}

/** Reads the pipeline's finished later passes, then picks. Never throws: a failed read asks nothing. */
export async function planMoreIdeas(opts: {
	supabase: SupabaseService;
	userId: string;
	pipelineId: string;
	/** The pipeline's list now (`agent.steerList`); passes made with another list do not count. */
	steerList: unknown;
	footage: readonly FootageWakeFile[];
	transcribedIds: Iterable<string>;
	analyzedIds: Iterable<string>;
	remainingQuota: number;
}): Promise<{ file: FootageWakeFile; pass: number } | null> {
	if (opts.remainingQuota <= 0) return null;
	try {
		const { data, error } = await opts.supabase
			.from("mcp_jobs")
			.select("args, result")
			.eq("user_id", opts.userId)
			.eq("tool", "clip_generate_ideas")
			.eq("status", "done")
			.contains("args", { pipelineId: opts.pipelineId })
			.not(`args->>${IDEAS_PASS_ARG}`, "is", null)
			.order("created_at", { ascending: false })
			.limit(200);
		if (error) throw error;
		return pickMoreIdeasFile({
			footage: opts.footage,
			transcribedIds: opts.transcribedIds,
			analyzedIds: opts.analyzedIds,
			later: laterPassesFromJobs(data ?? [], opts.steerList),
			remainingQuota: opts.remainingQuota,
		});
	} catch (err) {
		console.warn("[pipeline] more ideas not planned", err);
		return null;
	}
}
