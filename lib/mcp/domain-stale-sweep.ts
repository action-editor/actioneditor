/**
 * lib/mcp/domain-stale-sweep.ts — Safety net for domain rows whose job is gone.
 *
 * `syncDomainOnJobEnd` covers the job-ending paths we know about. This sweep
 * catches the rest (and rows stranded before that existed): a transcript row
 * still `processing` long after its last update with no live mcp_jobs row
 * holding it, a project item stuck in clip analysis `processing` after its tab
 * closed, and Product Lab items still `generating` for a job that finished.
 * Run on traffic by lib/fleet/upkeep.ts (there is no cron).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	LIVE_JOB_STATUSES,
	TRANSCRIBE_TOOLS,
	productLabItemPatchOnJobDone,
	transcriptJobEndPatch,
	transcriptJobKey,
	transcriptRowKey,
} from "./job-domain-sync";

/** `processing` with no update for this long and no live job: the run is gone. */
export const TRANSCRIPT_PROCESSING_STALE_MS = 30 * 60_000;
/** A row `queued` this long with no live job was never run. */
export const TRANSCRIPT_QUEUED_STALE_MS = 6 * 60 * 60_000;
/** In-tab clip analysis writes `processing`, then `done` / `failed`. */
export const CLIP_ANALYSIS_PROCESSING_STALE_MS = 60 * 60_000;
/** Product Lab items generating longer than this get checked against their job. */
export const PRODUCT_LAB_CHECK_AFTER_MS = 10 * 60_000;
/** A generating item with no job id (client-built document, empty video run). */
export const PRODUCT_LAB_NO_JOB_STALE_MS = 60 * 60_000;

export const STALE_TRANSCRIPT_ERROR =
	"Transcription stopped without finishing (no job was still running it).";

const ROW_LIMIT = 200;

type TranscriptTable =
	| "external_media_transcripts"
	| "library_items";

const TABLE_KEY_COLUMNS: Record<TranscriptTable, string> = {
	external_media_transcripts: "provider, provider_file_id",
	library_items: "id, library_id",
};

/**
 * Which stranded rows to fail. Pure: rows already filtered by status/age;
 * `liveKeys` are transcriptJobKey values of pending/running/paused jobs.
 */
export function planStaleTranscriptRows(input: {
	table: TranscriptTable;
	rows: Array<Record<string, unknown>>;
	liveKeys: Set<string>;
	nowIso: string;
}): Array<{ match: Record<string, string>; status: string; patch: Record<string, unknown> }> {
	const out: Array<{
		match: Record<string, string>;
		status: string;
		patch: Record<string, unknown>;
	}> = [];
	for (const row of input.rows) {
		const key = transcriptRowKey(input.table, row);
		if (!key || input.liveKeys.has(key)) continue;
		const match: Record<string, string> =
			input.table === "external_media_transcripts"
				? {
						provider: String(row.provider),
						provider_file_id: String(row.provider_file_id),
					}
				: input.table === "library_items"
					? { id: String(row.id), library_id: String(row.library_id) }
					: { id: String(row.id) };
		out.push({
			match,
			status: String(row.transcript_status ?? ""),
			patch: transcriptJobEndPatch({
				table: input.table,
				error: STALE_TRANSCRIPT_ERROR,
				currentAttempts: row.transcript_attempts as number | null | undefined,
				nowIso: input.nowIso,
			}),
		});
	}
	return out;
}

/**
 * Where a Product Lab item's job chain ended. Pure. Follows `__retryJobId`
 * (the stale reaper's replacement) a few hops.
 */
export function resolveJobChain(
	startId: string,
	jobs: Map<string, { status: string; tool: string; args: unknown; result?: unknown }>,
	maxHops = 4,
): { state: "live" | "done" | "error" | "missing"; tool?: string; result?: unknown } {
	let id = startId;
	for (let hop = 0; hop <= maxHops; hop++) {
		const job = jobs.get(id);
		if (!job) return { state: "missing" };
		if ((LIVE_JOB_STATUSES as readonly string[]).includes(job.status)) {
			return { state: "live" };
		}
		if (job.status === "done") {
			return { state: "done", tool: job.tool, result: job.result };
		}
		const retry = (job.args as { __retryJobId?: unknown } | null)?.__retryJobId;
		if (typeof retry === "string" && retry && retry !== id) {
			id = retry;
			continue;
		}
		return { state: "error", tool: job.tool };
	}
	return { state: "live" };
}

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIVE_PAGE = 1000;
const LIVE_MAX_PAGES = 20;

/**
 * Keys of every transcript row a live job holds. Throws rather than return a
 * partial set: a missing key would fail a row that is still being worked.
 */
async function liveTranscriptKeys(supabase: SupabaseClient): Promise<Set<string>> {
	const keys = new Set<string>();
	for (let page = 0; page < LIVE_MAX_PAGES; page++) {
		const from = page * LIVE_PAGE;
		const { data, error } = await supabase
			.from("mcp_jobs")
			.select("id, tool, args")
			.in("tool", [...TRANSCRIBE_TOOLS])
			.in("status", [...LIVE_JOB_STATUSES])
			.order("id", { ascending: true })
			.range(from, from + LIVE_PAGE - 1);
		if (error) throw new Error(error.message);
		for (const job of data ?? []) {
			const key = transcriptJobKey(
				String(job.tool),
				(job.args ?? null) as Record<string, unknown> | null,
			);
			if (key) keys.add(key);
		}
		if ((data ?? []).length < LIVE_PAGE) return keys;
	}
	throw new Error("too many live transcription jobs to sweep safely");
}

async function sweepTranscriptTable(
	supabase: SupabaseClient,
	table: TranscriptTable,
	liveKeys: Set<string>,
	now: number,
): Promise<number> {
	const processingCutoff = new Date(now - TRANSCRIPT_PROCESSING_STALE_MS).toISOString();
	const filters = [
		`and(transcript_status.eq.processing,transcript_updated_at.lt.${processingCutoff})`,
		"and(transcript_status.eq.processing,transcript_updated_at.is.null)",
	];
	// Nothing scans for `queued` rows, so a long-dead one is stranded too.
	const queuedCutoff = new Date(now - TRANSCRIPT_QUEUED_STALE_MS).toISOString();
	filters.push(`and(transcript_status.eq.queued,transcript_updated_at.lt.${queuedCutoff})`);
	const { data: rows, error } = await supabase
		.from(table)
		.select(`${TABLE_KEY_COLUMNS[table]}, transcript_status, transcript_attempts`)
		.or(filters.join(","))
		.limit(ROW_LIMIT);
	if (error) throw new Error(error.message);
	const plan = planStaleTranscriptRows({
		table,
		rows: (rows ?? []) as unknown as Array<Record<string, unknown>>,
		liveKeys,
		nowIso: new Date(now).toISOString(),
	});
	let fixed = 0;
	for (const entry of plan) {
		let write = supabase.from(table).update(entry.patch);
		for (const [key, value] of Object.entries(entry.match)) {
			write = write.eq(key, value);
		}
		// Still the status we read: never touch a row that just moved on.
		const { data } = await write
			.eq("transcript_status", entry.status)
			.select(TABLE_KEY_COLUMNS[table].split(",")[0].trim());
		if (data?.length) fixed++;
	}
	return fixed;
}

async function sweepClipAnalysis(
	supabase: SupabaseClient,
	now: number,
): Promise<number> {
	const cutoff = new Date(now - CLIP_ANALYSIS_PROCESSING_STALE_MS).toISOString();
	const { data } = await supabase
		.from("library_items")
		.update({
			clip_analysis_status: "queued",
			clip_analysis_updated_at: new Date(now).toISOString(),
		})
		.eq("clip_analysis_status", "processing")
		.or(`clip_analysis_updated_at.lt.${cutoff},clip_analysis_updated_at.is.null`)
		.select("id");
	return data?.length ?? 0;
}

async function sweepProductLab(
	supabase: SupabaseClient,
	now: number,
): Promise<number> {
	const cutoff = new Date(now - PRODUCT_LAB_CHECK_AFTER_MS).toISOString();
	const { data: items, error: itemsError } = await supabase
		.from("product_lab_stack_items")
		.select("id, offer_id, kind, job_id, updated_at")
		.eq("status", "generating")
		.lt("updated_at", cutoff)
		.limit(ROW_LIMIT);
	if (itemsError) throw new Error(itemsError.message);
	if (!items?.length) return 0;

	const jobs = new Map<
		string,
		{ status: string; tool: string; args: unknown; result?: unknown }
	>();
	let want = [
		...new Set(
			items
				.map((i) => String(i.job_id ?? ""))
				.filter((id) => UUID_RE.test(id)),
		),
	];
	for (let hop = 0; hop < 4 && want.length; hop++) {
		const { data: rows, error } = await supabase
			.from("mcp_jobs")
			.select("id, status, tool, args, result")
			.in("id", want);
		// A failed read would make every job look missing and fail live items.
		if (error) throw new Error(error.message);
		const next: string[] = [];
		for (const r of rows ?? []) {
			jobs.set(String(r.id), {
				status: String(r.status),
				tool: String(r.tool),
				args: r.args,
				result: r.result,
			});
			const retry = (r.args as { __retryJobId?: unknown } | null)?.__retryJobId;
			if (typeof retry === "string" && UUID_RE.test(retry) && !jobs.has(retry)) {
				next.push(retry);
			}
		}
		want = next;
	}

	const touched: string[] = [];
	for (const item of items) {
		const jobId = String(item.job_id ?? "");
		if (!UUID_RE.test(jobId)) {
			// No job to wait on: a document the tab never finished, or a video
			// pipeline with nothing to generate. Give the client longer.
			const age = now - Date.parse(String(item.updated_at ?? ""));
			if (!(age > PRODUCT_LAB_NO_JOB_STALE_MS)) continue;
		}
		const end = UUID_RE.test(jobId)
			? resolveJobChain(jobId, jobs)
			: { state: "missing" as const };
		if (end.state === "live") continue;
		const patch =
			end.state === "done"
				? productLabItemPatchOnJobDone({
						kind: String(item.kind ?? ""),
						tool: end.tool ?? "",
						result: end.result,
					})
				: { status: "failed" };
		if (!patch) continue;
		const { data } = await supabase
			.from("product_lab_stack_items")
			.update({ ...patch, updated_at: new Date(now).toISOString() })
			.eq("id", item.id)
			.eq("status", "generating")
			.select("id");
		if (data?.length) touched.push(String(item.offer_id));
	}
	return touched.length;
}

export interface DomainSweepResult {
	transcripts: Record<TranscriptTable, number>;
	clipAnalysisRequeued: number;
	productLabResolved: number;
}

/** One pass over every domain table this module knows. Never throws. */
export async function sweepStaleDomainRows(
	supabase: SupabaseClient,
	now = Date.now(),
): Promise<DomainSweepResult> {
	const out: DomainSweepResult = {
		transcripts: {
			external_media_transcripts: 0,
			library_items: 0,
		},
		clipAnalysisRequeued: 0,
		productLabResolved: 0,
	};
	try {
		// If this read fails, skip transcripts entirely: without the live set
		// every in-flight row would look stranded.
		const liveKeys = await liveTranscriptKeys(supabase);
		for (const table of Object.keys(out.transcripts) as TranscriptTable[]) {
			try {
				out.transcripts[table] = await sweepTranscriptTable(
					supabase,
					table,
					liveKeys,
					now,
				);
			} catch (e) {
				console.warn(`[domain-sweep] ${table} failed`, e);
			}
		}
	} catch (e) {
		console.warn("[domain-sweep] live job read failed", e);
	}
	try {
		out.clipAnalysisRequeued = await sweepClipAnalysis(supabase, now);
	} catch (e) {
		console.warn("[domain-sweep] clip analysis failed", e);
	}
	try {
		out.productLabResolved = await sweepProductLab(supabase, now);
	} catch (e) {
		console.warn("[domain-sweep] product lab failed", e);
	}
	return out;
}
