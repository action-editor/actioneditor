/**
 * lib/source/vision/reindex.ts — running every vision pass over a file again.
 *
 * A reindex adds. Each pass writes the times it runs and replaces only those
 * rows of the same model; every other row stays, so a new density fills in
 * between the old times, a smaller model sits beside a better one, and a failed
 * job costs nothing. See persist.ts clearSavedTimes and persistMomentChunk.
 *
 * Jobs carry `__reindex`, one token per press: their passes share a trial credit
 * and a saved caption from before the job is not a reason to skip a frame.
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { fillMomentSpans } from "./moments";

export const newReindexToken = (): string => randomUUID();

export function reindexToken(args: unknown): string | null {
	const token = (args as { __reindex?: unknown } | null)?.__reindex;
	return typeof token === "string" && token ? token : null;
}

/** For a resume: a reindex job reads only the moments it wrote itself. */
export function momentsResumeSince(job: { args?: unknown; created_at?: unknown } | null | undefined): string | null {
	if (!job || !reindexToken(job.args)) return null;
	// A later piece of a captions job (moment-pieces.ts) resumes from its first piece's start.
	const since = (job.args as { __reindexSince?: unknown } | null)?.__reindexSince;
	if (typeof since === "string" && since) return since;
	return typeof job.created_at === "string" && job.created_at ? job.created_at : null;
}

function jobFiles(args: unknown): Array<{ provider: string; fileId: string }> {
	const files = (args as { files?: unknown } | null)?.files;
	if (!Array.isArray(files)) return [];
	return files.flatMap((f) => {
		const ref = f as { provider?: unknown; fileId?: unknown } | null;
		return typeof ref?.provider === "string" && typeof ref?.fileId === "string"
			? [{ provider: ref.provider, fileId: ref.fileId }]
			: [];
	});
}

/**
 * After a finished captions job: scene spans run to the next scene, and the file
 * has new scenes between the old ones, so they are worked out again. Spans only;
 * no moment is removed. A span left empty by a failure reads as one still.
 */
export async function finishReindexJob(
	supabase: SupabaseClient,
	job: { id: string; tool?: unknown; args?: unknown },
): Promise<void> {
	if (!reindexToken(job.args) || job.tool !== "source_index_moments") return;
	for (const file of jobFiles(job.args)) {
		const { error } = await supabase
			.from("source_moments")
			.update({ t_end_sec: null })
			.eq("provider", file.provider)
			.eq("provider_file_id", file.fileId)
			.eq("kind", "scene");
		if (error) throw new Error(error.message);
		await fillMomentSpans(supabase, [file]);
	}
	// New spans change the frames' and chapters' ends.
	await recordsAfterPass(supabase, jobFiles(job.args), "scene spans");
}
