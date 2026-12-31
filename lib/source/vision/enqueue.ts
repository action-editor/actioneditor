/**
 * Starts the vision passes for files someone asked to index: the Vision Index
 * control, source_index_vision and a re-index a search needs. Selecting, uploading or opening a file starts nothing.
 */

import { randomUUID } from "node:crypto";
import { autoMediaAnalysisOn } from "@/lib/media/auto-analysis";
import type { SupabaseClient } from "@supabase/supabase-js";
import { othersFiles } from "@/lib/media/access";
import { parseManifest } from "@/lib/bulk-generate/source-parts";
import { clearFilePeople } from "@/lib/source/store/people";
import { callForNewJobs } from "@/lib/fleet/job-offer";
import { queueMachineWait } from "@/lib/fleet/lane-liveness";
import { hasOwnCloud } from "@/lib/fleet/own-cloud";
import { OWN_MACHINE_INDEX_ARG } from "@/lib/fleet/own-machine-index";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { tabIndexBlock, VISION_TAB_FULL_REASON } from "@/lib/mcp/index-route";
import { onlineDeviceCapabilities } from "@/lib/mcp/online-devices";
import { dispatchBrowserJob, userTabCanRun } from "@/lib/mcp/relay";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { withIndexedUrls } from "@/lib/storage/provider-file-index";
import { visionBatchId, visionPerFileJobsEnabled } from "./batch";
import {
	isEntityVisionProvider,
	isVideoEntityFile,
	resolveEntityIndexFiles,
} from "./entity-refs";
import { listMomentsStates, markMomentsStatus } from "./moments";
import { newReindexToken } from "./reindex";
import {
	markVisionError,
	markVisionRunning,
	persistUserGroup,
	persistVisionIndexResult,
} from "./persist";
import { listSegmentStatuses, markSegmentError, markSegmentRunning, type SegmentModel } from "./segments";
import { isAudioOnlyFile, isImageFile, isVideoFile } from "./files";
import { listSpeakerStates, markSpeakersStatus } from "./speakers";
import type { SourceVisionFileRef, VisionPasses, VisionPassState, VisionPassWaits, WorkerVisionIndexResult } from "./types";

export { isAudioOnlyFile } from "./files";

export function filesNeedingUrl(files: SourceVisionFileRef[]): SourceVisionFileRef[] {
	return files.filter((f) => !String(f.url ?? "").trim());
}

export type EnqueueVisionResult = {
	available: boolean;
	/**
	 * failed: the scene captions did not start and nothing else did (the face
	 * pass was not due; the sentence windows were not due or did not start).
	 * `error` says why.
	 */
	status: "none" | "running" | "done" | "skipped" | "failed";
	jobId?: string;
	/** The scene-caption pass (source_index_moments), when one was queued. */
	momentsJobId?: string;
	/** The who-is-talking pass (source_index_speakers), when one was queued. */
	speakersJobId?: string;
	/**
	 * VISION_PER_FILE_JOBS: every row queued, one per file per pass. Each id
	 * above is then its pass's last file's row.
	 */
	jobIds?: string[];
	indexed?: number;
	skipped?: number;
	reason?: string;
	error?: string;
	/** The scene-caption pass did not start, beside other passes that did or were not due. */
	momentsError?: string;
	/** Files asked for that were left out: nobody can fetch them without a URL. */
	noUrl?: Array<{ provider: string; fileId: string; name?: string }>;
};

/** Scene captions: on (the default), off, or again for files already captioned. */
export type CaptionsOption = boolean | "force";

const MOMENTS_NOT_STARTED = "moments index did not start";

/** Why the captions job did not start, with the dispatch's own reason when it gave one. */
function momentsNotStarted(outcome: unknown, err?: unknown): string {
	const own =
		err !== undefined
			? err instanceof Error
				? err.message
				: String(err ?? "")
			: (outcome as { error?: unknown } | null)?.error;
	const detail = typeof own === "string" ? own.trim().slice(0, 300) : "";
	return detail ? `${MOMENTS_NOT_STARTED}: ${detail}` : MOMENTS_NOT_STARTED;
}

function runningHandle(
	v: unknown,
): v is { status: "running"; jobId: string } {
	return (
		typeof v === "object" &&
		v !== null &&
		(v as { status?: unknown }).status === "running" &&
		typeof (v as { jobId?: unknown }).jobId === "string"
	);
}

function fileRefs(args: unknown): Array<{ provider: string; fileId: string }> {
	const files = (args as { files?: unknown } | null)?.files;
	if (!Array.isArray(files)) return [];
	return files.flatMap((f) => {
		const ref = f as { provider?: unknown; fileId?: unknown } | null;
		return typeof ref?.provider === "string" && typeof ref?.fileId === "string"
			? [{ provider: ref.provider, fileId: ref.fileId }]
			: [];
	});
}

/** provider::fileId for every file a live job of `tool` still holds. */
export function liveJobFileKeys(
	jobs: Array<{ tool?: unknown; args?: unknown }>,
	tool: string,
): Set<string> {
	const out = new Set<string>();
	for (const job of jobs) {
		if (job.tool !== tool) continue;
		for (const f of fileRefs(job.args)) out.add(`${f.provider}::${f.fileId}`);
	}
	return out;
}

/**
 * Done, or running under a job that is still alive. A running row whose job
 * died (crash, timeout, cancel) is stale and must re-queue.
 */
export function indexSettled(
	status: string | undefined,
	key: string,
	live: Set<string>,
): boolean {
	if (status === "done") return true;
	return status === "running" && live.has(key);
}

/** Live index jobs per page; a full page continues after its last id. */
const LIVE_JOBS_PAGE = 1000;
const LIVE_JOBS_MAX_PAGES = 20;

type LiveIndexJob = { id?: unknown; tool?: unknown; args?: unknown; status?: unknown; created_at?: unknown };

const PASS_OF_TOOL: Record<string, keyof VisionPasses> = {
	source_index_vision: "index",
	source_index_segments: "segments",
	source_index_moments: "captions",
	source_index_speakers: "speakers",
};

/**
 * Per file, the passes whose job is still waiting for a machine, with the
 * job queue's own words for what it waits on (queueMachineWait: nothing for
 * the first minute, or for a job parked behind a live one).
 */
export function liveJobWaits(jobs: LiveIndexJob[], now = Date.now()): Map<string, VisionPassWaits> {
	const out = new Map<string, VisionPassWaits>();
	const siblings = jobs.map((j) => ({ id: String(j.id ?? ""), status: String(j.status ?? "") }));
	for (const job of jobs) {
		const pass = typeof job.tool === "string" ? PASS_OF_TOOL[job.tool] : undefined;
		if (!pass || job.status !== "pending" || typeof job.created_at !== "string") continue;
		const args = job.args && typeof job.args === "object" && !Array.isArray(job.args) ? (job.args as Record<string, unknown>) : null;
		const machine = queueMachineWait({ tool: job.tool as string, status: "pending", args, createdAt: job.created_at }, siblings, now);
		if (!machine) continue;
		for (const f of fileRefs(job.args)) {
			const key = `${f.provider}::${f.fileId}`;
			out.set(key, { ...out.get(key), [pass]: machine });
		}
	}
	return out;
}

async function loadLiveIndexKeys(
	supabase: SupabaseClient,
): Promise<{ vision: Set<string>; segments: Set<string>; moments: Set<string>; speakers: Set<string>; waits: Map<string, VisionPassWaits> }> {
	// Paged by id: with a job per file per pass (lib/source/vision/batch.ts)
	// the live index jobs can outgrow one 1000-row PostgREST answer.
	const jobs: LiveIndexJob[] = [];
	let after: string | null = null;
	for (let page = 0; page < LIVE_JOBS_MAX_PAGES; page++) {
		let query = supabase
			.from("mcp_jobs")
			.select("id, tool, args, status, created_at")
			.in("tool", ["source_index_vision", "source_index_segments", "source_index_moments", "source_index_speakers"])
			.in("status", ["pending", "running", "paused"])
			.order("id", { ascending: true })
			.limit(LIVE_JOBS_PAGE);
		if (after) query = query.gt("id", after);
		const { data } = await query;
		const rows = (data ?? []) as LiveIndexJob[];
		jobs.push(...rows);
		const last = rows[rows.length - 1]?.id;
		if (rows.length < LIVE_JOBS_PAGE || typeof last !== "string") break;
		after = last;
	}
	return {
		vision: liveJobFileKeys(jobs, "source_index_vision"),
		segments: liveJobFileKeys(jobs, "source_index_segments"),
		moments: liveJobFileKeys(jobs, "source_index_moments"),
		speakers: liveJobFileKeys(jobs, "source_index_speakers"),
		waits: liveJobWaits(jobs),
	};
}

/** Running with no live job is stale: the enqueue would queue it again, so it is not shown as running. */
function liveState(state: VisionPassState, key: string, live: Set<string>): VisionPassState {
	return state === "running" && !live.has(key) ? "interrupted" : state;
}

/**
 * Where each pass over these files stands, by the same rows the enqueue reads,
 * so what this says is missing is what a press would run. Not scoped to the
 * caller: a file another account indexed is not indexed again.
 */
export async function readVisionPasses(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<Map<string, VisionPasses>> {
	return (await readVisionPassesAndWaits(supabase, files)).passes;
}

/** readVisionPasses, and for each file the running passes still waiting for a machine (from the same read of the live jobs). */
export async function readVisionPassesAndWaits(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<{ passes: Map<string, VisionPasses>; waits: Map<string, VisionPassWaits> }> {
	const out = new Map<string, VisionPasses>();
	const waits = new Map<string, VisionPassWaits>();
	if (!files.length) return { passes: out, waits };
	const { data, error } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id, status, moments_status, speakers_status")
		.in("provider_file_id", [...new Set(files.map((f) => f.fileId))]);
	if (error) return { passes: out, waits };
	const rows = new Map(
		((data ?? []) as Array<Record<string, unknown>>).map((r) => [`${r.provider}::${r.provider_file_id}`, r]),
	);
	const segments = await listSegmentStatuses(supabase, files);
	const raw = files.map((f) => {
		const key = `${f.provider}::${f.fileId}`;
		const row = rows.get(key);
		const index = String(row?.status ?? "none");
		const moments = String(row?.moments_status ?? "none");
		const segment = segments.get(key) ?? "none";
		const speakers = String(row?.speakers_status ?? "none");
		return {
			key,
			speakers: (["running", "done", "failed", "skipped"].includes(speakers) ? speakers : "none") as VisionPassState,
			index: (["running", "done", "failed"].includes(index) ? index : "none") as VisionPassState,
			segments: (segment === "error" ? "failed" : segment) as VisionPassState,
			captions: (["running", "done", "failed", "skipped"].includes(moments) ? moments : "none") as VisionPassState,
		};
	});
	const anyRunning = raw.some(
		(p) => p.index === "running" || p.segments === "running" || p.captions === "running" || p.speakers === "running",
	);
	const live = anyRunning
		? await loadLiveIndexKeys(supabase)
		: {
				vision: new Set<string>(),
				segments: new Set<string>(),
				moments: new Set<string>(),
				speakers: new Set<string>(),
				waits: new Map<string, VisionPassWaits>(),
			};
	for (const p of raw) {
		const passes: VisionPasses = {
			index: liveState(p.index, p.key, live.vision),
			segments: liveState(p.segments, p.key, live.segments),
			captions: liveState(p.captions, p.key, live.moments),
			// Shown once it has run or been asked for; files indexed before it existed are not "partial" for it.
			...(p.speakers !== "none" ? { speakers: liveState(p.speakers, p.key, live.speakers) } : {}),
		};
		out.set(p.key, passes);
		// Only for a pass this file shows as running: a job queued for a pass already done says nothing here.
		const waiting = Object.entries(live.waits.get(p.key) ?? {}).filter(([pass]) => passes[pass as keyof VisionPasses] === "running");
		if (waiting.length) waits.set(p.key, Object.fromEntries(waiting));
	}
	return { passes: out, waits };
}

/**
 * The files whose moments still need captions: not avatar or object photos,
 * and not settled. Settled is done, skipped (the pass ran and kept nothing,
 * e.g. no room for the picture model), or held by a live moments job;
 * `force` leaves only the live-held files alone, so done, skipped and failed
 * files are captioned again. None when the states cannot be read (a database
 * without the moments columns queues nothing).
 */
async function momentsToQueue(
	supabase: SupabaseClient,
	files: SourceVisionFileRef[],
	live: Set<string>,
	force: boolean,
): Promise<SourceVisionFileRef[]> {
	const candidates = files.filter((f) => !isEntityVisionProvider(f.provider));
	if (!candidates.length) return [];
	try {
		const states = await listMomentsStates(supabase, candidates);
		return candidates.filter((f) => {
			const key = `${f.provider}::${f.fileId}`;
			const status = states.get(key)?.status;
			// A live job has the file, and forcing does not start a second one beside it.
			if (live.has(key) && (status === "running" || force)) return false;
			return force || (status !== "done" && status !== "skipped");
		});
	} catch {
		return [];
	}
}

/**
 * A split upload is listed as part 1, and each part indexes as its own file, so
 * a press on it means every part (lib/bulk-generate/source-parts.ts). A file
 * with no manifest, or a manifest that cannot be read, stands for itself. The
 * manifest is what a browser sent, so a part that is somebody else's file
 * (lib/media/named-files.ts) is left out.
 */
export async function withSplitParts(
	supabase: SupabaseClient,
	files: SourceVisionFileRef[],
	userId: string,
): Promise<SourceVisionFileRef[]> {
	try {
		const { data, error } = await supabase
			.from("external_media_transcripts")
			.select("provider, provider_file_id, parts_json")
			.in("provider_file_id", files.map((f) => f.fileId))
			.not("parts_json", "is", null);
		if (error || !Array.isArray(data) || !data.length) return files;
		const seen = new Set(files.map((f) => `${f.provider}::${f.fileId}`));
		const out: SourceVisionFileRef[] = [];
		for (const file of files) {
			out.push(file);
			const row = (data as Array<Record<string, unknown>>).find(
				(r) => r.provider === file.provider && r.provider_file_id === file.fileId,
			);
			for (const part of parseManifest(row?.parts_json)?.parts ?? []) {
				const key = `${file.provider}::${part.fileId}`;
				if (seen.has(key) || !part.url) continue;
				seen.add(key);
				out.push({
					provider: file.provider,
					fileId: part.fileId,
					url: part.url,
					...(file.name ? { name: file.name } : {}),
					...(file.contentType ? { contentType: file.contentType } : {}),
					creditFileId: file.fileId,
				});
			}
		}
		const parts = out.filter((f) => !files.includes(f)).map((f) => f.fileId);
		if (parts.length === 0) return out;
		const others = await othersFiles(supabase, userId, parts);
		return out.filter((f) => files.includes(f) || !others.has(f.fileId));
	} catch {
		return files;
	}
}

/**
 * Queue the index, and say which of the files asked for were left out for
 * having no URL. Kit photos the pipeline adds do not hide them: when nothing
 * asked for could be queued and the photos were already done, the answer is
 * that nothing happened, not "skipped".
 */
export async function enqueueSourceVisionIndex(opts: EnqueueVisionOptions): Promise<EnqueueVisionResult> {
	// A HighLevel or My Files file is fetched from the address our own listing
	// of it last saw, not the one the caller sent or a selection saved before
	// the file moved (C1e). Every caller has checked the file is the person's
	// to read. The parts of a split upload keep their manifest's addresses.
	opts = { ...opts, files: await withIndexedUrls(opts.supabase, opts.files) };
	const asked = opts.files.filter((f) => f.provider && f.fileId && !isAudioOnlyFile(f));
	const missing = filesNeedingUrl(asked);
	const out = await enqueueIndexJobs(opts);
	if (!missing.length) return out;
	const noUrl = missing.map((f) => ({
		provider: f.provider,
		fileId: f.fileId,
		...(f.name ? { name: f.name } : {}),
	}));
	const names = missing.map((f) => `"${f.name || f.fileId}"`).join(", ");
	const reason = `No fetchable URL for ${names}. Pass url, or select the file on a pipeline first.`;
	const nothingRan = out.status === "skipped" || (out.status === "none" && !out.available);
	if (nothingRan && missing.length === asked.length) {
		return { available: false, status: "none", reason, skipped: missing.length, noUrl };
	}
	return { ...out, reason: out.reason ?? reason, noUrl };
}

export interface EnqueueVisionOptions {
	supabase: SupabaseClient;
	userId: string;
	files: SourceVisionFileRef[];
	pipelineId?: string | null;
	folderHint?: { provider: string; folderId?: string | null };
	avatarIds?: string[];
	objectIds?: string[];
	/** Of the avatars and objects named, index only the photos. */
	entityPhotosOnly?: boolean;
	/** Re-run sentence windows even if that pass is already done. */
	forceSegment?: boolean;
	/**
	 * The model of the sentence windows a re-index makes: CLIP, when a file's
	 * only windows are from the retired model
	 * (lib/source/vision/segments.ts chooseSegmentSearchModel). The job
	 * carries it as `__reindexModel`.
	 */
	segmentModel?: SegmentModel;
	/** Someone asked for this index, so a Free account may spend a trial credit on it. */
	trial?: boolean;
	/**
	 * The user's own tab or nothing: a plan without cloud processing whose
	 * desktop can run the index (lib/mcp/index-route.ts). No box sees the job
	 * and no credit is spent.
	 */
	browserOnly?: boolean;
	/** Send it to the person's own cloud machine, asked for by name (lib/fleet/own-machine-index.ts). */
	ownMachine?: boolean;
	/**
	 * Caption each file's moments (source_index_moments: a picture model's
	 * text per keyframe, kept for search) beside the index. On unless false:
	 * a file already done or skipped is left alone. "force" captions those
	 * (and failed ones) again; a file a live captions job holds is never
	 * queued twice.
	 */
	captions?: CaptionsOption;
	/**
	 * Run every pass again, finished or not, at today's density and models
	 * (lib/source/vision/reindex.ts). A file a live job holds is left to it.
	 */
	reindex?: boolean;
	/**
	 * Find who is talking in each video (source_index_speakers): on unless
	 * false; a file done or skipped is left alone unless "force".
	 */
	speakers?: boolean | "force";
	/** Run only the who-is-talking pass (the previewer's Reframe asks for it alone). */
	speakersOnly?: boolean;
	/** Where the jobs go; the relay unless a test passes its own. */
	dispatch?: typeof dispatchBrowserJob;
}

/**
 * Videos whose speakers pass is due: not photos of avatars or objects, and
 * not settled unless forced. None when the states cannot be read. A tab-only
 * press queues it too: the person's own tab runs the boxes' voice models
 * (packages/actioneditor-editor/services/browser-speakers/). It used to be
 * left out there, so an account without cloud processing could never find
 * who is talking, and Reframe and generated clips had no speaker to frame.
 */
async function speakersToQueue(
	supabase: SupabaseClient,
	files: SourceVisionFileRef[],
	live: Set<string>,
	force: boolean,
): Promise<SourceVisionFileRef[]> {
	const candidates = files.filter((f) => !isEntityVisionProvider(f.provider) && isVideoFile(f));
	if (!candidates.length) return [];
	try {
		const states = await listSpeakerStates(supabase, candidates);
		return candidates.filter((f) => {
			const key = `${f.provider}::${f.fileId}`;
			if (live.has(key)) return false;
			const status = states.get(key);
			return force || (status !== "done" && status !== "skipped");
		});
	} catch {
		return [];
	}
}

/** A file as a pass's job carries it. */
function jobFile(f: SourceVisionFileRef): Record<string, unknown> {
	return {
		provider: f.provider,
		fileId: f.fileId,
		url: f.url,
		name: f.name,
		contentType: f.contentType,
		...(f.creditFileId ? { creditFileId: f.creditFileId } : {}),
	};
}

function refsOf(files: SourceVisionFileRef[]): Array<{ provider: string; fileId: string }> {
	return files.map((f) => ({ provider: f.provider, fileId: f.fileId }));
}

type PassTiming = { claimTimeoutMs?: number; idleTimeoutMs: number; hardCapMs: number };

type QueuedPass = {
	/** The dispatch's answer for the pass's job, or for its first file's. */
	outcome: unknown;
	/** Every row queued, in file order. */
	jobIds: string[];
	/** Per-file rows: the files left without one after the first file had its row. */
	notStarted: SourceVisionFileRef[];
	/** Per-file rows: the pass's __batchId. */
	batchId?: string;
};

/** Rows per insert when the first file's row is copied to the others. */
const COPY_CHUNK = 250;

/** A queued row's args, when they carry this batch's stamp. */
async function readQueuedArgs(
	supabase: SupabaseClient,
	jobId: string,
	batchId: string,
): Promise<Record<string, unknown> | null> {
	try {
		const { data, error } = await supabase.from("mcp_jobs").select("args").eq("id", jobId).maybeSingle();
		const args = (data as { args?: unknown } | null)?.args;
		if (error || !args || typeof args !== "object" || Array.isArray(args)) return null;
		return (args as Record<string, unknown>).__batchId === batchId ? (args as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** The first file's row again for each of these files, in one insert; null when it failed. */
async function insertCopies(
	supabase: SupabaseClient,
	userId: string,
	tool: string,
	template: Record<string, unknown>,
	files: SourceVisionFileRef[],
): Promise<string[] | null> {
	const rows = files.map((f) => {
		const args: Record<string, unknown> = { ...template, files: [jobFile(f)] };
		return {
			user_id: userId,
			tool,
			args,
			status: "pending",
			attempts: 0,
			// As the relay's enqueue: a pin rides in the args and in the column.
			instance_id: typeof args.__instanceId === "string" ? args.__instanceId : null,
		};
	});
	try {
		const { data, error } = await supabase.from("mcp_jobs").insert(rows).select("id");
		if (error) return null;
		callForNewJobs();
		return ((data ?? []) as Array<{ id?: unknown }>).map((r) => String(r.id ?? "")).filter(Boolean);
	} catch {
		return null;
	}
}

/**
 * Queue one pass over its files: one job, as always, unless `press` is set
 * (VISION_PER_FILE_JOBS) and there are several files. Then each file gets its
 * own row, every row stamped with the pass's __batchId and __batchSize
 * (lib/source/vision/batch.ts): the first file's goes through `dispatch`,
 * which routes it and stamps it, and the others are that row with their own
 * file, inserted together. When that row cannot be read back or an insert
 * fails, those files go through `dispatch` one by one. No file's claim is
 * waited on.
 */
async function queuePass(input: {
	supabase: SupabaseClient;
	userId: string;
	dispatch: typeof dispatchBrowserJob;
	press: string | null;
	tool: string;
	files: SourceVisionFileRef[];
	args: (files: Array<Record<string, unknown>>) => Record<string, unknown>;
	timing: PassTiming;
}): Promise<QueuedPass> {
	const { supabase, userId, dispatch, press, tool, files, timing } = input;
	if (!press || files.length < 2) {
		const outcome = await dispatch({ userId, tool, args: input.args(files.map(jobFile)), handoff: true, ...timing });
		return { outcome, jobIds: runningHandle(outcome) ? [outcome.jobId] : [], notStarted: [] };
	}
	const batchId = visionBatchId(tool, press);
	const stamp = { __batchId: batchId, __batchSize: files.length };
	const one = (f: SourceVisionFileRef) =>
		dispatch({
			userId,
			tool,
			args: { ...input.args([jobFile(f)]), ...stamp },
			handoff: true,
			...timing,
			claimTimeoutMs: 0,
		});
	const outcome = await one(files[0]);
	if (!runningHandle(outcome)) return { outcome, jobIds: [], notStarted: [], batchId };
	const jobIds = [outcome.jobId];
	const notStarted: SourceVisionFileRef[] = [];
	const template = await readQueuedArgs(supabase, outcome.jobId, batchId);
	const rest = files.slice(1);
	for (let i = 0; i < rest.length; i += COPY_CHUNK) {
		const chunk = rest.slice(i, i + COPY_CHUNK);
		const ids = template ? await insertCopies(supabase, userId, tool, template, chunk) : null;
		if (ids) {
			jobIds.push(...ids);
			continue;
		}
		for (const f of chunk) {
			try {
				const each = await one(f);
				if (runningHandle(each)) jobIds.push(each.jobId);
				else notStarted.push(f);
			} catch {
				notStarted.push(f);
			}
		}
	}
	return { outcome, jobIds, notStarted, batchId };
}

async function enqueueIndexJobs(opts: EnqueueVisionOptions): Promise<EnqueueVisionResult> {
	// No cloud worker on this server: the person's own open editor runs the
	// index (the same models a box does) rather than the press being refused.
	if (!opts.ownMachine && !opts.browserOnly && !isContainerFallbackEnabled() && (await userTabCanRun(opts.userId, "source_index_vision"))) {
		opts = { ...opts, browserOnly: true };
	}
	// No cloud worker here and no tab with room: the person's own cloud machine
	// takes it (lib/fleet/own-machine-index.ts) rather than the press being
	// refused. The tab comes first: it is usually the faster of the two.
	if (!opts.ownMachine && !opts.browserOnly && !isContainerFallbackEnabled() && (await hasOwnCloud(opts.supabase, opts.userId).catch(() => false))) {
		opts = { ...opts, ownMachine: true, trial: false };
	}
	const dispatch = opts.dispatch ?? dispatchBrowserJob;
	let avatarIds = opts.avatarIds ?? [];
	let objectIds = opts.objectIds ?? [];
	if (opts.pipelineId && !avatarIds.length && !objectIds.length) {
		try {
			const kit = await loadPipelineSourceKit(opts.supabase, opts.pipelineId);
			avatarIds = kit?.kit.avatarIds ?? [];
			objectIds = kit?.kit.objectIds ?? [];
		} catch {
			/* kit is optional */
		}
	}

	let files = opts.files;
	if (avatarIds.length || objectIds.length) {
		try {
			const entityFiles = await resolveEntityIndexFiles({
				supabase: opts.supabase,
				avatarIds,
				objectIds,
				photosOnly: opts.entityPhotosOnly,
			});
			const seen = new Set(files.map((f) => `${f.provider}::${f.fileId}`));
			files = [
				...files,
				...entityFiles.filter((f) => !seen.has(`${f.provider}::${f.fileId}`)),
			];
		} catch {
			/* photos optional */
		}
	}

	const asked = files.filter((f) => f.provider && f.fileId && !isAudioOnlyFile(f));
	if (opts.folderHint && asked.length >= 2) {
		try {
			await persistUserGroup({
				supabase: opts.supabase,
				userId: opts.userId,
				provider: opts.folderHint.provider,
				folderId: opts.folderHint.folderId,
				fileIds: asked.map((f) => f.fileId),
			});
		} catch {
			/* hint is optional */
		}
	}

	const visual = await withSplitParts(opts.supabase, asked, opts.userId);
	const withUrl = visual.filter((f) => String(f.url ?? "").trim());
	if (!withUrl.length) {
		return {
			available: false,
			status: "none",
			reason: "No fetchable URL — resolve the source before indexing visuals.",
			skipped: visual.length,
		};
	}

	const keys = withUrl.map((f) => ({
		provider: f.provider,
		fileId: f.fileId,
	}));
	const { data: existing } = await opts.supabase
		.from("source_vision_index")
		.select("provider, provider_file_id, status")
		.in(
			"provider_file_id",
			keys.map((k) => k.fileId),
		);
	const live = await loadLiveIndexKeys(opts.supabase);
	const done = new Set(
		(existing ?? [])
			.map((r) => ({ key: `${r.provider}::${r.provider_file_id}`, status: r.status }))
			.filter((r) => indexSettled(r.status, r.key, live.vision))
			.map((r) => r.key),
	);
	const reindexArgs = opts.reindex ? { __reindex: newReindexToken() } : {};
	const pending = withUrl.filter((f) => {
		if (opts.speakersOnly) return false;
		const key = `${f.provider}::${f.fileId}`;
		if (opts.reindex) return !live.vision.has(key);
		return !done.has(key);
	});
	const segmentState = await listSegmentStatuses(
		opts.supabase,
		withUrl.map((f) => ({ provider: f.provider, fileId: f.fileId })),
	);
	const segmentPending = withUrl.filter((f) => {
		if (opts.speakersOnly) return false;
		// A still has no sentence windows on a box: the pass fails it every time
		// ("ffprobe duration 0"), and every later press and re-queue carried it
		// again (two kit photos, 2026-11-07 to 11). A tab reads one as a single
		// window, so a tab-only pass keeps it.
		if (!opts.browserOnly && isImageFile(f)) return false;
		const key = `${f.provider}::${f.fileId}`;
		if (opts.reindex) return !live.segments.has(key);
		if (opts.forceSegment) return true;
		return !indexSettled(segmentState.get(key), key, live.segments);
	});
	const momentsPending =
		opts.captions === false || opts.speakersOnly
			? []
			: await momentsToQueue(opts.supabase, withUrl, live.moments, opts.captions === "force" || opts.reindex === true);
	const speakersPending =
		opts.speakers === false
			? []
			: await speakersToQueue(opts.supabase, withUrl, live.speakers, opts.speakers === "force" || opts.reindex === true);
	if (!pending.length && !segmentPending.length && !momentsPending.length && !speakersPending.length) {
		return { available: true, status: "skipped", skipped: withUrl.length };
	}

	if (!opts.ownMachine && !opts.browserOnly && !isContainerFallbackEnabled()) {
		// A tab that is open but full of models says so: a reload is all it needs.
		const full = tabIndexBlock("source_index_vision", await onlineDeviceCapabilities(opts.supabase, opts.userId)) === "full";
		return {
			available: false,
			status: "none",
			reason: full ? VISION_TAB_FULL_REASON : "Visuals need a cloud worker, or this editor open in a browser that can run them.",
			skipped: pending.length + segmentPending.length + momentsPending.length + speakersPending.length,
		};
	}
	const tabOnly = opts.ownMachine ? { [OWN_MACHINE_INDEX_ARG]: true } : opts.browserOnly ? { __tabOnly: true } : {};
	// VISION_PER_FILE_JOBS: a row per file per pass, one press id for them all.
	const press = visionPerFileJobsEnabled() ? randomUUID() : null;
	const started: QueuedPass[] = [];
	const took = (pass: QueuedPass): string | undefined => {
		started.push(pass);
		return pass.jobIds[pass.jobIds.length - 1];
	};

	let faceJobId: string | undefined;
	if (pending.length) {
		await markVisionRunning(
			opts.supabase,
			opts.userId,
			pending.map((f) => ({ provider: f.provider, fileId: f.fileId })),
			opts.pipelineId,
		);
		const pass = await queuePass({
			supabase: opts.supabase,
			userId: opts.userId,
			dispatch,
			press,
			tool: "source_index_vision",
			files: pending,
			args: (files) => ({
				pipelineId: opts.pipelineId ?? undefined,
				preferContainer: true,
				...(opts.trial && !opts.browserOnly ? { __trial: true } : {}),
				...tabOnly,
				...reindexArgs,
				files,
				avatarIds,
				objectIds,
			}),
			timing: { idleTimeoutMs: 12 * 60_000, hardCapMs: 14 * 60_000 },
		});
		const outcome = pass.outcome;
		if (runningHandle(outcome)) {
			faceJobId = took(pass);
			if (pass.notStarted.length) {
				await markVisionError(opts.supabase, refsOf(pass.notStarted), "vision index did not start");
			}
		} else if (outcome && typeof outcome === "object" && (outcome as { ok?: unknown }).ok) {
			await persistVisionIndexResult({
				supabase: opts.supabase,
				userId: opts.userId,
				pipelineId: opts.pipelineId,
				result: outcome as WorkerVisionIndexResult,
				avatarIds,
				objectIds,
			});
		} else {
			await markVisionError(
				opts.supabase,
				pending.map((f) => ({ provider: f.provider, fileId: f.fileId })),
				"vision index did not start",
			);
		}
	}

	let segmentJobId: string | undefined;
	if (segmentPending.length) {
		await markSegmentRunning(
			opts.supabase,
			opts.userId,
			segmentPending.map((f) => ({ provider: f.provider, fileId: f.fileId })),
			opts.pipelineId,
		);
		const pass = await queuePass({
			supabase: opts.supabase,
			userId: opts.userId,
			dispatch,
			press,
			tool: "source_index_segments",
			files: segmentPending,
			args: (files) => ({
				pipelineId: opts.pipelineId ?? undefined,
				preferContainer: true,
				...(opts.trial && !opts.browserOnly ? { __trial: true } : {}),
				...tabOnly,
				...reindexArgs,
				...(opts.segmentModel ? { __reindexModel: opts.segmentModel } : {}),
				files,
			}),
			timing: { idleTimeoutMs: 20 * 60_000, hardCapMs: 22 * 60_000 },
		});
		if (runningHandle(pass.outcome)) {
			segmentJobId = took(pass);
			if (pass.notStarted.length) {
				await markSegmentError(opts.supabase, opts.userId, refsOf(pass.notStarted), "segment index did not start");
			}
		} else {
			await markSegmentError(
				opts.supabase,
				opts.userId,
				segmentPending.map((f) => ({ provider: f.provider, fileId: f.fileId })),
				"segment index did not start",
			);
		}
	}

	let momentsJobId: string | undefined;
	let momentsError: string | undefined;
	if (momentsPending.length) {
		const files = momentsPending.map((f) => ({ provider: f.provider, fileId: f.fileId }));
		const failed = () =>
			markMomentsStatus(opts.supabase, {
				userId: opts.userId,
				files,
				status: "failed",
				error: MOMENTS_NOT_STARTED,
			}).catch(() => {});
		try {
			await markMomentsStatus(opts.supabase, {
				userId: opts.userId,
				files,
				status: "running",
				pipelineId: opts.pipelineId ?? undefined,
			});
			// Handed off at once: the face and sentence passes above already
			// spent this request's wait for a claim.
			const pass = await queuePass({
				supabase: opts.supabase,
				userId: opts.userId,
				dispatch,
				press,
				tool: "source_index_moments",
				files: momentsPending,
				args: (files) => ({
					pipelineId: opts.pipelineId ?? undefined,
					preferContainer: true,
					...(opts.trial && !opts.browserOnly ? { __trial: true } : {}),
					...tabOnly,
					...reindexArgs,
					files,
				}),
				timing: { claimTimeoutMs: 0, idleTimeoutMs: 20 * 60_000, hardCapMs: 25 * 60_000 },
			});
			if (runningHandle(pass.outcome)) {
				momentsJobId = took(pass);
				if (pass.notStarted.length) {
					await markMomentsStatus(opts.supabase, {
						userId: opts.userId,
						files: refsOf(pass.notStarted),
						status: "failed",
						error: MOMENTS_NOT_STARTED,
					}).catch(() => {});
				}
			} else {
				momentsError = momentsNotStarted(pass.outcome);
				await failed();
			}
		} catch (err) {
			// The captions are extra: the index above stands without them.
			momentsError = momentsNotStarted(undefined, err);
			await failed();
		}
	}
	let speakersJobId: string | undefined;
	if (speakersPending.length) {
		const files = speakersPending.map((f) => ({ provider: f.provider, fileId: f.fileId }));
		try {
			await markSpeakersStatus(opts.supabase, {
				userId: opts.userId,
				files,
				status: "running",
				pipelineId: opts.pipelineId ?? null,
			});
			const pass = await queuePass({
				supabase: opts.supabase,
				userId: opts.userId,
				dispatch,
				press,
				tool: "source_index_speakers",
				files: speakersPending,
				args: (files) => ({
					pipelineId: opts.pipelineId ?? undefined,
					preferContainer: true,
					...(opts.trial && !opts.browserOnly ? { __trial: true } : {}),
					...tabOnly,
					...reindexArgs,
					files,
				}),
				timing: { claimTimeoutMs: 0, idleTimeoutMs: 30 * 60_000, hardCapMs: 60 * 60_000 },
			});
			if (runningHandle(pass.outcome)) {
				speakersJobId = took(pass);
				if (pass.notStarted.length) {
					await markSpeakersStatus(opts.supabase, {
						userId: opts.userId,
						files: refsOf(pass.notStarted),
						status: "failed",
						error: "the speakers pass did not start",
					});
				}
			} else {
				await markSpeakersStatus(opts.supabase, { userId: opts.userId, files, status: "failed", error: "the speakers pass did not start" });
			}
		} catch (err) {
			// Extra, like the captions: the other passes stand without it.
			await markSpeakersStatus(opts.supabase, {
				userId: opts.userId,
				files,
				status: "failed",
				error: `the speakers pass did not start: ${err instanceof Error ? err.message : String(err)}`,
			}).catch(() => {});
		}
	}

	// The caller hears that the captions did not start, whatever else ran.
	const momentsNote = momentsError ? { momentsError } : {};

	if (faceJobId || segmentJobId || momentsJobId || speakersJobId) {
		return {
			available: true,
			status: "running",
			jobId: segmentJobId ?? faceJobId ?? momentsJobId ?? speakersJobId,
			...(momentsJobId ? { momentsJobId } : {}),
			...(speakersJobId ? { speakersJobId } : {}),
			...(started.some((pass) => pass.batchId) ? { jobIds: started.flatMap((pass) => pass.jobIds) } : {}),
			indexed: pending.length + segmentPending.length + momentsPending.length + speakersPending.length,
			...momentsNote,
		};
	}
	if (opts.speakersOnly) {
		return { available: true, status: "failed", error: "the speakers pass did not start" };
	}
	if (momentsError && !pending.length) {
		// Nothing started: the captions were due, and the sentence windows,
		// when they were due too, did not start either.
		const error = segmentPending.length
			? `segment index did not start; ${momentsError}`
			: momentsError;
		return { available: true, status: "failed", error };
	}
	if (!pending.length) {
		return { available: true, status: "skipped", skipped: withUrl.length, ...momentsNote };
	}

	return {
		available: true,
		status: "none",
		reason: "index failed",
		...momentsNote,
	};
}

/**
 * An avatar's or object's photos: drop the rows of media it no longer has and,
 * unless `index` is false, index the photos not indexed yet. Rows of its clips
 * and videos stay, and those files are indexed only on request, since one photo
 * edit should not rerun long footage.
 */
export async function enqueueEntityVisionLink(opts: {
	supabase: SupabaseClient;
	userId: string;
	avatarIds?: string[];
	objectIds?: string[];
	pipelineId?: string | null;
	dispatch?: typeof dispatchBrowserJob;
	/** false: only drop what is stale; no vision job starts. */
	index?: boolean;
	/** Someone pressed the button, so a Free account may spend a trial credit. */
	trial?: boolean;
	browserOnly?: boolean;
	/** Send it to the person's own cloud machine, asked for by name (lib/fleet/own-machine-index.ts). */
	ownMachine?: boolean;
}): Promise<EnqueueVisionResult> {
	const files = await resolveEntityIndexFiles({
		supabase: opts.supabase,
		avatarIds: opts.avatarIds,
		objectIds: opts.objectIds,
	});
	const keep = new Set(files.map((f) => `${f.provider}::${f.fileId}`));
	const prefixes = [
		...(opts.avatarIds ?? []).map((id) => ({ provider: "avatar", id })),
		...(opts.objectIds ?? []).map((id) => ({ provider: "object", id })),
	];
	for (const p of prefixes) {
		const { data: stale } = await opts.supabase
			.from("source_vision_index")
			.select("provider, provider_file_id")
			.eq("provider", p.provider)
			.eq("user_id", opts.userId)
			.like("provider_file_id", `${p.id}::%`);
		const drop = (stale ?? []).filter(
			(r) => !keep.has(`${r.provider}::${r.provider_file_id}`),
		);
		for (const r of drop) {
			await opts.supabase
				.from("source_vision_index")
				.delete()
				.eq("provider", r.provider)
				.eq("provider_file_id", r.provider_file_id);
			// The vectors and people the source store holds of it go too; a store
			// that is down leaves records no row points at, which nothing reads.
			const gone = { provider: String(r.provider), fileId: String(r.provider_file_id) };
			await Promise.all([clearFilePeople("face", gone), clearFilePeople("appearance", gone)]).catch((e) =>
				console.warn("[vision] store cleanup of a dropped reference failed", e instanceof Error ? e.message : e),
			);
			await opts.supabase
				.from("source_face_embeddings")
				.delete()
				.eq("provider", r.provider)
				.eq("provider_file_id", r.provider_file_id);
			await opts.supabase
				.from("source_appearance_embeddings")
				.delete()
				.eq("provider", r.provider)
				.eq("provider_file_id", r.provider_file_id);
			await opts.supabase
				.from("source_text_regions")
				.delete()
				.eq("provider", r.provider)
				.eq("provider_file_id", r.provider_file_id)
				.eq("source", "index");
		}
	}
	if (!files.length || opts.index === false) {
		return { available: false, status: "skipped", skipped: 0 };
	}
	return enqueueSourceVisionIndex({
		supabase: opts.supabase,
		userId: opts.userId,
		pipelineId: opts.pipelineId,
		files: files.filter((f) => !isVideoEntityFile(f)),
		avatarIds: opts.avatarIds,
		objectIds: opts.objectIds,
		entityPhotosOnly: true,
		dispatch: opts.dispatch,
		...(opts.trial ? { trial: true } : {}),
		...(opts.browserOnly ? { browserOnly: true } : {}),
	});
}

/**
 * After an avatar or object is saved: the rows of photos it no longer has are
 * dropped, and nothing is indexed. Its photos are indexed from the Vision
 * Index button on the avatar or object (POST /api/source-vision/entity).
 * Indexing on every save is behind AUTO_MEDIA_ANALYSIS.
 */
export async function syncEntityVisionOnSave(
	opts: Omit<Parameters<typeof enqueueEntityVisionLink>[0], "index" | "trial" | "browserOnly">,
): Promise<EnqueueVisionResult> {
	return enqueueEntityVisionLink({ ...opts, index: autoMediaAnalysisOn() });
}
