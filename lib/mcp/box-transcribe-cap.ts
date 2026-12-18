/**
 * One transcription at a time per box Chrome.
 *
 * A box's headless Chrome claims transcriptions through its /worker page like a
 * user's tab. On 2026-11-19 two browser-editor 3060s took 12 transcriptions in
 * under four minutes: each claiming page went silent within seconds, the box
 * opened a fresh page (a new `dev_` id), and that page claimed the next job.
 * Every row then sat "running" until the browser-claim stall window failed it,
 * and the whole queue was spent on one bad box. The same loop held 26 claims
 * on 2026-11-07.
 *
 * Whatever drops the page, the box gets no further transcription while one it
 * already holds is running. A live page finishes and frees the slot; a dead
 * page's row is failed by the stall sweep (BROWSER_CLAIM_STALE_AFTER_MS) and
 * the box may try again, one job at a time. The transcription replica and
 * users' own tabs are not capped here: the replica takes its jobs through
 * /api/worker/jobs, and a tab is not a box.
 */

import type { getServiceSupabase } from "@/lib/supabase/service";

type Supabase = ReturnType<typeof getServiceSupabase>;

/** Whole-file transcriptions a box page may claim. Captions belong to a held session. */
export const BOX_CAPPED_TRANSCRIBE_TOOLS = [
	"source_transcribe",
	"project_transcribe",
] as const;

export function isBoxCappedTranscribeTool(tool: unknown): boolean {
	return (
		typeof tool === "string" &&
		(BOX_CAPPED_TRANSCRIBE_TOOLS as readonly string[]).includes(tool)
	);
}

/** The instance a worker page claims for, or null for a user's own tab. */
export function boxInstanceOfClaim(body: { worker?: unknown; instanceId?: unknown }): string | null {
	if (body.worker !== true) return null;
	const id = typeof body.instanceId === "string" ? body.instanceId.trim() : "";
	return id || null;
}

/**
 * True when `instanceId` already runs a capped transcription other than
 * `jobId`. A read error answers false: the cap must never strand the queue.
 */
export async function boxTranscribeBusy(
	supabase: Supabase,
	instanceId: string,
	jobId: string,
): Promise<boolean> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id")
		.eq("status", "running")
		.eq("instance_id", instanceId)
		.in("tool", [...BOX_CAPPED_TRANSCRIBE_TOOLS])
		.neq("id", jobId)
		.limit(1);
	if (error) return false;
	return (data ?? []).length > 0;
}
