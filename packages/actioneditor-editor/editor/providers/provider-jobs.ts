/**
 * Generations started from the AI accounts panel, kept for the browser session so a closed
 * panel loses nothing: the job ids stay here (and in sessionStorage, for a reload), and the
 * panel reads their status again when it is opened.
 *
 * Only our own job ids and the finished files' library addresses are kept. A vendor's
 * thumbnail or preview address is short-lived and is never stored.
 */

import { create } from "zustand";
import type { ImportedProviderFile, ProviderJobStatus } from "./provider-api";
import { fetchJobStatus, ProviderApiError } from "./provider-api";
import { pollDelayMs } from "./provider-form";
import { announceExternalJobStarted } from "@/lib/generators/external-watch";

export interface ProviderJob {
	jobId: string;
	provider: string;
	/** The provider's name when the job was started, for the row and the notes under it. */
	providerLabel: string;
	model: string;
	modelLabel: string;
	output: "image" | "video" | "audio";
	/** `descriptor.outputPolicy.trainingExcluded` when the job was started. */
	trainingExcluded: boolean;
	startedAt: number;
	status: "running" | "done" | "error";
	/** 0 to 1. */
	progress?: number;
	files?: ImportedProviderFile[];
	error?: string;
}

const STORAGE_KEY = "ae-provider-jobs";
/** Rows kept: the newest, so a long session does not grow without end. */
export const MAX_KEPT_JOBS = 30;

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** A stored row read back; null when it is not one of ours. */
function parseJob(raw: unknown): ProviderJob | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const jobId = str(r.jobId);
	const provider = str(r.provider);
	if (!jobId || !provider) return null;
	const status = r.status === "done" || r.status === "error" ? r.status : "running";
	const output = r.output === "image" || r.output === "audio" ? r.output : "video";
	const files = Array.isArray(r.files)
		? (r.files as unknown[]).filter((f): f is ImportedProviderFile => {
				const file = f as Partial<ImportedProviderFile> | null;
				return Boolean(file && typeof file.url === "string" && typeof file.name === "string");
			})
		: undefined;
	return {
		jobId,
		provider,
		providerLabel: str(r.providerLabel) || provider,
		model: str(r.model),
		modelLabel: str(r.modelLabel) || str(r.model),
		output,
		trainingExcluded: r.trainingExcluded !== false,
		startedAt: typeof r.startedAt === "number" && Number.isFinite(r.startedAt) ? r.startedAt : 0,
		status,
		...(typeof r.progress === "number" && Number.isFinite(r.progress) ? { progress: r.progress } : {}),
		...(files ? { files } : {}),
		...(str(r.error) ? { error: str(r.error) } : {}),
	};
}

/** What sessionStorage held, as rows; anything malformed is dropped. */
export function parseStoredJobs(raw: string | null | undefined): ProviderJob[] {
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const seen = new Set<string>();
		const jobs: ProviderJob[] = [];
		for (const entry of parsed) {
			const job = parseJob(entry);
			if (!job || seen.has(job.jobId)) continue;
			seen.add(job.jobId);
			jobs.push(job);
		}
		return trimJobs(jobs);
	} catch {
		return [];
	}
}

/** Newest first, every running job kept, finished ones dropped past the cap. */
export function trimJobs(jobs: readonly ProviderJob[], cap = MAX_KEPT_JOBS): ProviderJob[] {
	const sorted = [...jobs].sort((a, b) => b.startedAt - a.startedAt);
	const kept: ProviderJob[] = [];
	for (const job of sorted) {
		if (job.status === "running" || kept.length < cap) kept.push(job);
	}
	return kept;
}

/** A vendor's progress as 0 to 1, whether it reports a fraction or a percentage. */
export function progressFraction(progress: number | undefined): number | undefined {
	if (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0) return undefined;
	return Math.min(1, progress > 1 ? progress / 100 : progress);
}

/** A row after one status read. A finished row is never moved back to running. */
export function applyJobStatus(job: ProviderJob, status: ProviderJobStatus): ProviderJob {
	if (job.status !== "running") return job;
	if (status.status === "done") {
		const { progress: _p, error: _e, ...rest } = job;
		return { ...rest, status: "done", files: status.files ?? [] };
	}
	if (status.status === "error") {
		const { progress: _p, ...rest } = job;
		return { ...rest, status: "error", error: status.error || "" };
	}
	const progress = progressFraction(status.progress);
	return progress === undefined ? job : { ...job, progress };
}

function readSession(): ProviderJob[] {
	try {
		if (typeof sessionStorage === "undefined") return [];
		return parseStoredJobs(sessionStorage.getItem(STORAGE_KEY));
	} catch {
		return [];
	}
}

function writeSession(jobs: ProviderJob[]): void {
	try {
		if (typeof sessionStorage === "undefined") return;
		if (jobs.length === 0) sessionStorage.removeItem(STORAGE_KEY);
		else sessionStorage.setItem(STORAGE_KEY, JSON.stringify(jobs));
	} catch {
		// A private window or a full store: the rows live for this page only.
	}
}

interface ProviderJobsState {
	jobs: ProviderJob[];
	add: (job: Omit<ProviderJob, "status" | "startedAt"> & { startedAt?: number }) => void;
	apply: (jobId: string, status: ProviderJobStatus) => void;
	dismiss: (jobId: string) => void;
}

export const useProviderJobsStore = create<ProviderJobsState>((set, get) => {
	const commit = (jobs: ProviderJob[]) => {
		const next = trimJobs(jobs);
		writeSession(next);
		set({ jobs: next });
	};
	return {
		jobs: readSession(),
		add: (job) => {
			if (get().jobs.some((j) => j.jobId === job.jobId)) return;
			commit([{ ...job, startedAt: job.startedAt ?? Date.now(), status: "running" }, ...get().jobs]);
			// The page's watcher keeps asking after the panel closes (external-jobs-watcher.tsx).
			announceExternalJobStarted();
		},
		apply: (jobId, status) => {
			const jobs = get().jobs;
			const index = jobs.findIndex((j) => j.jobId === jobId);
			if (index < 0) return;
			const next = applyJobStatus(jobs[index], status);
			if (next === jobs[index]) return;
			commit(jobs.map((j, i) => (i === index ? next : j)));
		},
		dismiss: (jobId) => commit(get().jobs.filter((j) => j.jobId !== jobId)),
	};
});

// ── Reading status while the panel is open ───────────────────────────────────

export interface JobPollerDeps {
	runningJobIds: () => string[];
	read: (jobId: string) => Promise<ProviderJobStatus>;
	apply: (jobId: string, status: ProviderJobStatus) => void;
	/** Called with a job that finished on this read (for a toast). */
	onSettled?: (jobId: string, status: ProviderJobStatus) => void;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	delay?: (attempt: number, failures: number) => number;
}

/** After this many reads in a row that the server refused outright, the row is failed. */
const GIVE_UP_AFTER_REFUSALS = 3;

/**
 * Read each running job's status every few seconds, waiting longer each time, until it settles.
 * `sync()` picks up jobs added since; `stop()` ends every wait (the panel closed). The jobs stay
 * in the store, so the next poller carries on from where this one stopped.
 */
export function createJobPoller(deps: JobPollerDeps): { sync: () => void; stop: () => void } {
	const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const delay = deps.delay ?? ((attempt, failures) => pollDelayMs(attempt, failures));
	const watched = new Map<string, { timer: unknown; attempt: number; failures: number; refusals: number }>();
	let stopped = false;

	const schedule = (jobId: string, ms: number) => {
		const entry = watched.get(jobId);
		if (!entry || stopped) return;
		entry.timer = setTimer(() => void tick(jobId), ms);
	};

	const tick = async (jobId: string) => {
		const entry = watched.get(jobId);
		if (!entry || stopped) return;
		try {
			const status = await deps.read(jobId);
			if (stopped) return;
			entry.failures = 0;
			entry.refusals = 0;
			deps.apply(jobId, status);
			if (status.status !== "running") {
				watched.delete(jobId);
				deps.onSettled?.(jobId, status);
				return;
			}
		} catch (err) {
			if (stopped) return;
			entry.failures += 1;
			const refused = err instanceof ProviderApiError && err.status >= 400 && err.status < 500 && err.status !== 429;
			if (refused) entry.refusals += 1;
			// Signed out: nothing more can be read until the person signs in again; the row stays.
			if (err instanceof ProviderApiError && err.signedOut) {
				watched.delete(jobId);
				return;
			}
			if (entry.refusals >= GIVE_UP_AFTER_REFUSALS) {
				const status: ProviderJobStatus = { status: "error", error: err instanceof Error ? err.message : "" };
				watched.delete(jobId);
				deps.apply(jobId, status);
				deps.onSettled?.(jobId, status);
				return;
			}
		}
		entry.attempt += 1;
		schedule(jobId, delay(entry.attempt, entry.failures));
	};

	const sync = () => {
		if (stopped) return;
		const running = new Set(deps.runningJobIds());
		for (const [jobId, entry] of watched) {
			if (running.has(jobId)) continue;
			clearTimer(entry.timer);
			watched.delete(jobId);
		}
		for (const jobId of running) {
			if (watched.has(jobId)) continue;
			watched.set(jobId, { timer: null, attempt: 0, failures: 0, refusals: 0 });
			// The first read is soon: a reopened panel shows where the job stands at once.
			schedule(jobId, Math.min(1_000, delay(0, 0)));
		}
	};

	const stop = () => {
		stopped = true;
		for (const entry of watched.values()) clearTimer(entry.timer);
		watched.clear();
	};

	return { sync, stop };
}

/** The poller the panel runs while it is mounted, over the session's jobs. */
export function startSessionJobPolling(onSettled?: (job: ProviderJob) => void): () => void {
	const poller = createJobPoller({
		runningJobIds: () =>
			useProviderJobsStore
				.getState()
				.jobs.filter((j) => j.status === "running")
				.map((j) => j.jobId),
		read: (jobId) => fetchJobStatus(jobId),
		apply: (jobId, status) => useProviderJobsStore.getState().apply(jobId, status),
		onSettled: (jobId) => {
			const job = useProviderJobsStore.getState().jobs.find((j) => j.jobId === jobId);
			if (job) onSettled?.(job);
		},
	});
	poller.sync();
	const unsubscribe = useProviderJobsStore.subscribe(() => poller.sync());
	return () => {
		unsubscribe();
		poller.stop();
	};
}
