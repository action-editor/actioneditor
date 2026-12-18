import { adoptPolledJobId } from "../job/poll";

/** A generation the chat started and then stepped away from. */
export interface DirectorBackgroundJob {
	jobId: string;
	tool: string;
}

/** One rendered file a generate tool reported. */
export interface RenderedVideo {
	url: string;
	queueItemId?: string;
	ratioId?: string;
	title?: string;
	durationSec?: number;
}

/** The videos in a finished generate result: `{ videos: [{ videoUrl, queueItemId, ratioId, title }] }`. */
export function renderedVideosIn(payload: unknown): RenderedVideo[] {
	if (!payload || typeof payload !== "object") return [];
	const row = payload as Record<string, unknown>;
	const nested = row.result && typeof row.result === "object" ? (row.result as Record<string, unknown>) : undefined;
	let list: unknown[] = Array.isArray(row.videos) ? row.videos : Array.isArray(nested?.videos) ? (nested.videos as unknown[]) : [];
	// One export or one template render answers with a single videoUrl, not a
	// list: read as no video, the chat said "It's in review" and gave no link.
	if (list.length === 0) {
		const single = httpUrl(row.videoUrl) ? row : nested && httpUrl(nested.videoUrl) ? nested : null;
		if (single) list = [single];
	}
	const out: RenderedVideo[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const v = item as Record<string, unknown>;
		const url = httpUrl(v.videoUrl) ?? httpUrl(v.url) ?? httpUrl(v.fileUrl);
		if (!url) continue;
		out.push({
			url,
			...(typeof v.queueItemId === "string" ? { queueItemId: v.queueItemId } : {}),
			...(typeof v.ratioId === "string" ? { ratioId: v.ratioId } : {}),
			...(typeof v.title === "string" ? { title: v.title } : {}),
			...(typeof v.durationSec === "number" ? { durationSec: v.durationSec } : {}),
		});
	}
	return out.slice(0, 6);
}

const VIDEOS_MARK = "videos=";

/** The videos a render note carries (see {@link backgroundJobNote}). */
export function renderedVideosFromNote(note: string): RenderedVideo[] {
	const at = note.indexOf(VIDEOS_MARK);
	if (at < 0) return [];
	const rest = note.slice(at + VIDEOS_MARK.length);
	const end = rest.indexOf("] ");
	const json = end >= 0 ? rest.slice(0, end + 1) : rest;
	try {
		return renderedVideosIn({ videos: JSON.parse(json) });
	} catch {
		return [];
	}
}

/** Pull `{ status: "running", jobId }` handles out of tool notes. */
export function backgroundJobsFromDetails(details: string[]): DirectorBackgroundJob[] {
	const jobs: DirectorBackgroundJob[] = [];
	for (const detail of details) {
		if (!/"status"\s*:\s*"running"/.test(detail)) continue;
		const id = detail.match(/"jobId"\s*:\s*"([^"]+)"/);
		if (!id) continue;
		const tool = detail.match(/^([a-z0-9_]+)\s*:/i);
		jobs.push({ jobId: id[1], tool: tool?.[1] ?? "" });
	}
	return jobs;
}

function httpUrl(value: unknown): string | null {
	return typeof value === "string" && /^https?:\/\//i.test(value.trim()) ? value.trim() : null;
}

function urlIn(record: Record<string, unknown>): string | null {
	for (const key of ["imageUrl", "videoUrl", "mediaUrl", "url", "fileUrl"]) {
		const found = httpUrl(record[key]);
		if (found) return found;
	}
	const samples = record.samples ?? record.images ?? record.videos ?? record.kept ?? record.clips;
	if (!Array.isArray(samples)) return null;
	for (const sample of samples) {
		if (!sample || typeof sample !== "object") continue;
		const nested = urlIn(sample as Record<string, unknown>);
		if (nested) return nested;
	}
	return null;
}

function clipDetail(value: unknown): string {
	const text = typeof value === "string" ? value : JSON.stringify(value ?? {});
	return text.length > 800 ? `${text.slice(0, 800)}…` : text;
}

/** What a job poll means for the chat. `wait` keeps polling; `ready` continues the edit. */
export function readJobPoll(payload: unknown):
	| { kind: "wait"; retryJobId?: string; status?: string }
	| { kind: "ready"; url: string | null; error: string | null; detail: string; videos: RenderedVideo[]; result?: unknown } {
	if (!payload || typeof payload !== "object") return { kind: "wait" };
	const row = payload as Record<string, unknown>;
	const status = typeof row.status === "string" ? row.status : "";
	const retry = typeof row.retryJobId === "string" ? row.retryJobId : undefined;
	if (status === "running" || status === "pending" || status === "paused" || status === "") {
		return { kind: "wait", retryJobId: retry, ...(status ? { status } : {}) };
	}
	if (status === "error") {
		// mcp_job_status stamps retryJobId on an *error* row whose work was already
		// re-dispatched to the cloud worker. That job is the answer now; reporting
		// the browser attempt's failure would drop a job that is still running.
		if (retry) return { kind: "wait", retryJobId: retry };
		const error = typeof row.error === "string" ? row.error : "The generation failed.";
		return { kind: "ready", url: null, error, detail: error, videos: [] };
	}
	const result =
		row.result && typeof row.result === "object"
			? (row.result as Record<string, unknown>)
			: row;
	return {
		kind: "ready",
		url: urlIn(result) ?? urlIn(row),
		error: null,
		detail: clipDetail(result),
		videos: renderedVideosIn(result),
		result,
	};
}

/**
 * Wait a short while on a job inside one turn (a find's looks-like pass)
 * rather than handing it to the chat's watcher. Polls `poll(jobId)` (an
 * mcp_job_status payload) every `intervalMs` until the job is ready or
 * `timeoutMs` has passed, following the id the server reports (a retry on
 * the cloud worker) the way every poller here does. `done: false` with no
 * error means it is still running as `jobId`; a failed status check is
 * retried on the next tick, never read as a failed job.
 */
export async function waitForJobResult(
	jobId: string,
	poll: (jobId: string) => Promise<unknown>,
	opts: {
		timeoutMs?: number;
		intervalMs?: number;
		sleep?: (ms: number) => Promise<void>;
		now?: () => number;
		signal?: AbortSignal;
	} = {},
): Promise<{ done: true; jobId: string; result: unknown } | { done: false; jobId: string; error?: string }> {
	const timeoutMs = Math.max(0, opts.timeoutMs ?? 45_000);
	const intervalMs = Math.max(1, opts.intervalMs ?? 3_000);
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const now = opts.now ?? Date.now;
	const deadline = now() + timeoutMs;
	// A clock that does not move (a test's) still ends: one poll per interval of the budget.
	let polls = Math.ceil(timeoutMs / intervalMs) + 1;
	let current = jobId;
	while (polls > 0 && now() < deadline) {
		polls -= 1;
		if (opts.signal?.aborted) break;
		await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
		let payload: unknown;
		try {
			payload = await poll(current);
		} catch {
			continue;
		}
		current = adoptPolledJobId(current, payload);
		const read = readJobPoll(payload);
		if (read.kind === "wait") {
			if (read.retryJobId) current = read.retryJobId;
			continue;
		}
		if (read.error) return { done: false, jobId: current, error: read.error };
		return { done: true, jobId: current, result: read.result ?? payload };
	}
	return { done: false, jobId: current };
}

/** What a look note keeps of a media_understand result: the fields the reply reads, never the duplicate raw text. */
export function lookNoteBody(result: unknown): Record<string, unknown> {
	const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
	const frames = Array.isArray(r.frames)
		? r.frames.map((f) => ({ time: f && typeof f === "object" ? (f as { time?: unknown }).time ?? null : null })).slice(0, 4)
		: [];
	return {
		ok: r.ok === true,
		mode: typeof r.mode === "string" ? r.mode : "describe",
		...(r.structured && typeof r.structured === "object" ? { structured: r.structured } : {}),
		...(typeof r.error === "string" ? { error: r.error } : {}),
		...(typeof r.where === "string" ? { where: r.where } : {}),
		frames,
	};
}

/** The note the director reads when a background job finishes. */
export function backgroundJobNote(
	tool: string,
	jobId: string,
	outcome: {
		url: string | null;
		error: string | null;
		detail: string;
		videos?: RenderedVideo[];
		/** The check never ran (no machine took it); the copy still goes ahead. */
		skipped?: boolean;
		/** The job's result object, for notes that read fields rather than the clipped detail. */
		result?: unknown;
	},
): string {
	if (outcome.error) {
		return `BACKGROUND JOB failed tool=${tool} jobId=${jobId}. ${outcome.error} Tell the user in one sentence.`;
	}
	if (tool === "media_understand") {
		return `BACKGROUND JOB done tool=media_understand jobId=${jobId} ${JSON.stringify(lookNoteBody(outcome.result))}. Tell the user what the pictures show in a few sentences. Do not ask a question.`;
	}
	if (tool === "editor_compare_media") {
		// The same-person question (lib/ai-director/look.ts) on a vision box: the
		// kept and discarded lists come back whole; the flow reads them into the reply.
		const body = outcome.result && typeof outcome.result === "object" ? outcome.result : { ok: true };
		return `BACKGROUND JOB done tool=editor_compare_media jobId=${jobId} ${JSON.stringify(body).slice(0, 4000)}. Tell the user whether it is the same person in one sentence. Do not ask a question.`;
	}
	if (tool === "queue_qc_render" && outcome.skipped) {
		return `BACKGROUND JOB qc tool=queue_qc_render jobId=${jobId} ${outcome.detail}. The check did not run because no checking machine came online. Tell the user in one sentence that the render was not checked and to look it over before approving, then continue to the title and description. Do not ask a question.`;
	}
	if (tool === "queue_qc_render") {
		return `BACKGROUND JOB qc tool=queue_qc_render jobId=${jobId} ${outcome.detail}. If verdict.pass is false, fix the edit and render again. If it passed, say so in one sentence. Do not ask a question.`;
	}
	if (
		tool === "generate_run" ||
		tool === "generate_videos_from_clips" ||
		tool === "generate_videos_from_csv" ||
		tool === "template_render_video" ||
		tool === "editor_export_video"
	) {
		// The files ride the note whole, ahead of the clipped detail, so a long
		// result never drops the second size's URL or queue item.
		const videos = outcome.videos?.length
			? `${VIDEOS_MARK}${JSON.stringify(outcome.videos.map((v) => ({ videoUrl: v.url, ...(v.queueItemId ? { queueItemId: v.queueItemId } : {}), ...(v.ratioId ? { ratioId: v.ratioId } : {}), ...(v.title ? { title: v.title } : {}) })))} `
			: "";
		// Only a render that made a review item has one to check. An export, or
		// a render the user did not ask to queue, ends at its file.
		const fileOnlyTool = tool === "editor_export_video" || tool === "template_render_video";
		const queued = !fileOnlyTool || (outcome.videos?.some((v) => v.queueItemId) ?? false);
		const then = queued
			? "Call queue_qc_render on the new review item."
			: "It is a file only, not in the review queue: do not call another tool.";
		return `BACKGROUND JOB done tool=${tool} jobId=${jobId} ${videos}${outcome.detail}. The video finished rendering. ${then} Tell the user it is ready in one sentence. Do not ask a question.`;
	}
	return `BACKGROUND JOB done tool=${tool} jobId=${jobId} url=${outcome.url ?? ""} ${outcome.detail}. Put an image URL on mediaUrl and a video URL on videoUrl in the open slide plan, then continue. Do not ask a question.`;
}

/**
 * How long a check may sit unclaimed before the chat moves on without it. A
 * checking box takes a couple of minutes to come up; past this nothing is
 * coming, and the title and description should not wait on it.
 */
export const QC_UNCLAIMED_MS = 4 * 60_000;

/** The outcome the chat reads when a check never found a machine. */
export function qcSkippedOutcome(reason: string): {
	url: null;
	error: null;
	detail: string;
	skipped: true;
} {
	return { url: null, error: null, detail: JSON.stringify({ skipped: true, reason }), skipped: true };
}
