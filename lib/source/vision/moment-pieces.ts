/**
 * lib/source/vision/moment-pieces.ts — a scene-captions job worked in short pieces.
 *
 * A page that captions a file (packages/actioneditor-editor/services/browser-moments-index.ts)
 * stops after MOMENT_PIECE_MS of captioning, with every caption so far saved, and reports the
 * files it did not finish (`more: true`). The job's finish (PATCH /api/mcp/jobs and
 * /api/worker/jobs) then queues the rest as a new job with the same routing, at the back of
 * the queue: whatever else is waiting for that machine gets its turn in between. On a slow
 * machine (a free CPU Space writes about one caption a minute) a long video would otherwise
 * hold the machine for hours.
 *
 * The next piece skips what is saved (the page reads the file's moments first), so nothing is
 * captioned twice. A reindex reads only the moments written since its first piece was queued
 * (`__reindexSince`, lib/source/vision/reindex.ts). The finished piece and the first one both
 * point at the newest (`__retryJobId`), so a poll of any earlier id follows to the job doing
 * the work (lib/mcp/retry-chain.ts).
 *
 * A machine fast enough to finish inside one piece never sees any of this.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

/** How long one job captions before it hands the rest on. The caption in hand is finished first. */
export const MOMENT_PIECE_MS = 10 * 60_000;

/** A file a piece did not finish, as its result reports it. */
export const MOMENT_MORE = "more";

type Args = Record<string, unknown>;

function record(value: unknown): Args | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Args) : null;
}

const key = (provider: unknown, fileId: unknown) => `${String(provider)}::${String(fileId)}`;

/** The files of `args` whose captions the result says are not finished, as the job named them. Pure. */
export function unfinishedMomentFiles(args: unknown, result: unknown): Args[] {
	const r = record(result);
	if (!r || r.ok === false) return [];
	const more = new Set<string>();
	for (const item of Array.isArray(r.files) ? r.files : []) {
		const f = record(item);
		if (f && f[MOMENT_MORE] === true && typeof f.provider === "string" && typeof f.fileId === "string") {
			more.add(key(f.provider, f.fileId));
		}
	}
	if (!more.size) return [];
	const files = record(args)?.files;
	return (Array.isArray(files) ? files : []).flatMap((item) => {
		const f = record(item);
		return f && more.has(key(f.provider, f.fileId)) ? [f] : [];
	});
}

/** Whether a result leaves this file for a later piece. Pure. */
export function momentFileHasMore(reported: Record<string, unknown> | null | undefined): boolean {
	return reported?.[MOMENT_MORE] === true;
}

/**
 * The next piece's args: the same job (routing stamps and all) over the unfinished files.
 * A credit is spent once, by the first piece. Pure.
 */
export function nextMomentPieceArgs(
	args: Args,
	files: Args[],
	prior: { id: string; createdAt: string | null },
	now: number,
): Args {
	const { __trial: _credit, __retried: _retried, __retryJobId: _retry, ...rest } = args;
	const piece = typeof args.__piece === "number" && args.__piece >= 1 ? args.__piece : 1;
	const next: Args = {
		...rest,
		files,
		__piece: piece + 1,
		__pieceRoot: typeof args.__pieceRoot === "string" && args.__pieceRoot ? args.__pieceRoot : prior.id,
	};
	// A reindex resumes from what it wrote itself: from its first piece on.
	if (typeof args.__reindex === "string" && args.__reindex) {
		const since = typeof args.__reindexSince === "string" && args.__reindexSince ? args.__reindexSince : prior.createdAt;
		if (since) next.__reindexSince = since;
	}
	// A hold for the person's own machine counts from when its job was queued.
	for (const stamp of ["__ownCloudSince", "__editorVisionAt"]) {
		if (typeof args[stamp] === "number") next[stamp] = now;
	}
	return next;
}

/**
 * After a captions job finished: queue the files it left as the next piece. Returns the new
 * job's id, or null when nothing was left (or the job is not a captions job).
 */
export async function continueMomentsJob(
	supabase: SupabaseClient,
	job: { id: string; tool: unknown; userId: string; args: unknown },
	result: unknown,
	now = Date.now(),
): Promise<string | null> {
	if (job.tool !== "source_index_moments") return null;
	const args = record(job.args);
	if (!args) return null;
	const files = unfinishedMomentFiles(args, result);
	if (!files.length) return null;
	const { data: row } = await supabase.from("mcp_jobs").select("created_at").eq("id", job.id).maybeSingle();
	const createdAt = typeof (row as { created_at?: unknown } | null)?.created_at === "string" ? String((row as { created_at: string }).created_at) : null;
	const next = nextMomentPieceArgs(args, files, { id: job.id, createdAt }, now);
	const { data, error } = await supabase
		.from("mcp_jobs")
		.insert({
			user_id: job.userId,
			tool: "source_index_moments",
			args: next,
			status: "pending",
			attempts: 0,
			// As the relay's enqueue: a pin rides in the args and in the column.
			instance_id: typeof next.__instanceId === "string" ? next.__instanceId : null,
		})
		.select("id")
		.maybeSingle();
	const id = typeof (data as { id?: unknown } | null)?.id === "string" ? String((data as { id: string }).id) : "";
	if (error || !id) throw new Error(error?.message ?? "the next captions piece was not queued");
	// A poll of this piece, or of the first one, follows to the newest.
	const point = async (jobId: string, own: Args | null) => {
		let base = own;
		if (!base) {
			const { data: found } = await supabase.from("mcp_jobs").select("args").eq("id", jobId).maybeSingle();
			base = record((found as { args?: unknown } | null)?.args);
		}
		if (!base) return;
		await supabase.from("mcp_jobs").update({ args: { ...base, __retryJobId: id } }).eq("id", jobId);
	};
	await point(job.id, args);
	const root = typeof next.__pieceRoot === "string" ? next.__pieceRoot : "";
	if (root && root !== job.id) await point(root, null);
	return id;
}
