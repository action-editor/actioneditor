"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ChevronDown,
	ChevronUp,
	GripVertical,
	Pause,
	Play,
	X,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useWorkLabels } from "@/lib/i18n/use-work-labels";
import { type BrowserWorkItem, useBrowserWork } from "@/packages/actioneditor-editor/services/browser-work";
import { cancelLocalJob, type LocalWorkItem } from "@/packages/actioneditor-editor/services/local-work";
import {
	estimateJobProgress,
	jobProgressCaption,
	jobProgressLabel,
	jobProgressStage,
	type McpJobSnapshot,
} from "@/lib/mcp/job-progress";

export type QueueJob = {
	jobId: string;
	tool: string;
	status: string;
	queuePosition: number | null;
	dependsOnJobId: string | null;
	dependentJobIds: string[];
	waitingOnJobId: string | null;
	waitingOnLabel: string | null;
	progress: number | null;
	chunksDone: number | null;
	chunksTotal: number | null;
	message: string | null;
	phase: string | null;
	stage: string | null;
	source: string | null;
	value: number | null;
	max: number | null;
	createdAt: string;
	startedAt: string | null;
	updatedAt: string;
	/** lib/mcp/job-queue-server.ts checkInFor: running jobs only. */
	checkIn?: { runner: "machine" | "desktop" | "browser"; everyMs: number | null; staleAfterMs: number } | null;
};

const OPEN_KEY = "mcp:job-queue-open";

export function readJobQueueOpen(): boolean {
	if (typeof window === "undefined") return false;
	try {
		return sessionStorage.getItem(OPEN_KEY) === "1";
	} catch {
		return false;
	}
}

export function writeJobQueueOpen(open: boolean): void {
	try {
		sessionStorage.setItem(OPEN_KEY, open ? "1" : "0");
	} catch {
		/* ignore */
	}
}

function toSnapshot(job: QueueJob): McpJobSnapshot {
	return {
		jobId: job.jobId,
		tool: job.tool,
		status: job.status,
		done: job.status === "done",
		failed: job.status === "error",
		progress: job.progress,
		message: job.message,
		phase: job.phase,
		stage: job.stage as McpJobSnapshot["stage"],
		source: job.source,
		value: job.value,
		max: job.max,
		error: null,
		url: null,
		glbUrl: null,
		mediaId: null,
		createdAt: job.createdAt,
		startedAt: job.startedAt,
		updatedAt: job.updatedAt,
	};
}

export function useMcpJobQueue(opts?: {
	open?: boolean;
}): {
	jobs: QueueJob[];
	error: string | null;
	refresh: () => Promise<void>;
	setError: (msg: string | null) => void;
} {
	const t = useTranslations("workspace.jobQueue");
	const [jobs, setJobs] = useState<QueueJob[]>([]);
	const [error, setError] = useState<string | null>(null);
	const jobsRef = useRef(jobs);
	jobsRef.current = jobs;
	const open = opts?.open === true;

	const refresh = useCallback(async () => {
		try {
			const res = await fetch("/api/mcp/jobs/queue", { credentials: "include" });
			if (!res.ok) {
				const json = (await res.json().catch(() => ({}))) as { error?: string };
				setError(json.error || t("couldNotLoad"));
				return;
			}
			const json = (await res.json()) as { jobs?: QueueJob[] };
			setJobs(json.jobs ?? []);
			setError(null);
		} catch {
			setError(t("couldNotLoad"));
		}
	}, [t]);

	useEffect(() => {
		void refresh();
		const tick = () => {
			const live = jobsRef.current.length > 0;
			const ms = open || live ? 2500 : 15_000;
			timer = setTimeout(() => {
				void refresh();
				tick();
			}, ms);
		};
		let timer: ReturnType<typeof setTimeout> | null = null;
		tick();
		return () => {
			if (timer) clearTimeout(timer);
		};
	}, [refresh, open]);

	return { jobs, error, refresh, setError };
}

/** Fills one chunk's bar at 5% per second (~20s), without polling. */
function ChunkBar({ active, complete }: { active: boolean; complete: boolean }) {
	const [pct, setPct] = useState(complete ? 100 : 0);
	useEffect(() => {
		if (!active) {
			setPct(complete ? 100 : 0);
			return;
		}
		const started = performance.now();
		let frame = 0;
		const tick = () => {
			const elapsedSec = (performance.now() - started) / 1000;
			setPct(Math.min(99, elapsedSec * 5));
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [active, complete]);
	return (
		<div className="h-1 rounded-full bg-gray-a4 overflow-hidden">
			<div className="h-full bg-gray-11" style={{ width: `${pct}%` }} />
		</div>
	);
}

export function chunkTaskCount(jobs: QueueJob[]): number {
	return jobs.reduce((n, job) => n + (job.chunksTotal && job.chunksTotal > 0 ? job.chunksTotal : 1), 0);
}

function TranscribeChunkTasks({ job }: { job: QueueJob }) {
	const t = useTranslations("workspace.jobQueue");
	const total = job.chunksTotal ?? 0;
	const done = job.chunksDone ?? 0;
	if (total <= 0) return <RunningDetail job={job} />;
	return (
		<div className="mt-1.5 space-y-1 max-h-36 overflow-y-auto">
			{Array.from({ length: total }, (_, i) => (
				<div key={i}>
					<div className="text-1 text-gray-11">{t("chunk", { n: i + 1 })}</div>
					<ChunkBar complete={i < done} active={job.status === "running" && i === done} />
				</div>
			))}
		</div>
	);
}

/**
 * "Last check-in 8 s ago" under a running job, counted each second from the
 * row's last write (every check-in writes it). Amber after a missed check-in,
 * red once the job is past its window and about to be retried or failed.
 */
export function CheckInLine({ job }: { job: Pick<QueueJob, "status" | "updatedAt" | "checkIn"> }) {
	const t = useTranslations("workspace.jobQueue");
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (job.status !== "running") return;
		const id = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(id);
	}, [job.status]);
	const check = job.checkIn;
	if (job.status !== "running" || !check) return null;
	const at = new Date(job.updatedAt).getTime();
	if (!Number.isFinite(at)) return null;
	const ageMs = Math.max(0, now - at);
	const seconds = Math.round(ageMs / 1000);
	const late = ageMs > check.staleAfterMs;
	const missed = !late && check.everyMs != null && ageMs > check.everyMs * 1.5;
	const ago = seconds < 120 ? t("secondsAgo", { seconds }) : t("minutesAgo", { minutes: Math.round(seconds / 60) });
	const who = t(`checkInBy.${check.runner}`);
	return (
		<div
			className={`mt-0.5 text-1 tabular-nums ${late ? "text-red-11" : missed ? "text-amber-11" : "text-gray-11"}`}
			title={check.everyMs ? t("checkInEvery", { seconds: Math.round(check.everyMs / 1000) }) : undefined}
		>
			{late ? t("checkInLate", { who, ago }) : missed ? t("checkInMissed", { who, ago }) : t("checkInLast", { who, ago })}
		</div>
	);
}

function RunningDetail({ job }: { job: QueueJob }) {
	const labels = useWorkLabels();
	const snap = toSnapshot(job);
	const percent = Math.round(estimateJobProgress(snap));
	// lib/mcp/job-progress.ts words the stage and the line in English (the MCP reads them too).
	const stage = jobProgressStage(snap);
	const label = labels.message(jobProgressLabel(snap));
	const caption = jobProgressCaption(percent, stage && labels.message(stage));
	return (
		<div className="mt-1.5 space-y-1">
			<div className="flex items-center gap-2 text-1 text-gray-11">
				<span className="tabular-nums shrink-0">{caption}</span>
				<span className="truncate" title={label}>
					{label}
				</span>
			</div>
			<div className="h-1 rounded-full bg-gray-a4 overflow-hidden">
				<div
					className="h-full bg-gray-11 transition-[width] duration-300"
					style={{ width: `${percent}%` }}
				/>
			</div>
		</div>
	);
}

export function JobRunningHeader({
	jobs,
	onRefresh,
	onError,
}: {
	jobs: QueueJob[];
	onRefresh?: () => Promise<void>;
	onError?: (msg: string | null) => void;
}) {
	const t = useTranslations("workspace.jobQueue");
	const labels = useWorkLabels();
	if (jobs.length === 0) return null;
	const post = async (url: string) => {
		const res = await fetch(url, { method: "POST", credentials: "include" });
		if (!res.ok) {
			const json = (await res.json().catch(() => ({}))) as { error?: string };
			throw new Error(json.error || t("requestFailed"));
		}
	};
	const pause = async (jobId: string) => {
		try {
			await post(`/api/mcp/jobs/${encodeURIComponent(jobId)}/pause`);
			onError?.(null);
			await onRefresh?.();
		} catch (e) {
			onError?.(e instanceof Error ? e.message : t("couldNotPause"));
		}
	};
	const cancel = async (jobId: string) => {
		try {
			const res = await fetch(
				`/api/mcp/jobs/${encodeURIComponent(jobId)}?cascade=0`,
				{ method: "DELETE", credentials: "include" },
			);
			if (!res.ok) {
				const json = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(json.error || t("requestFailed"));
			}
			onError?.(null);
			await onRefresh?.();
		} catch (e) {
			onError?.(e instanceof Error ? e.message : t("couldNotCancel"));
		}
	};
	return (
		<div className="px-3 py-2 border-b border-gray-a4 space-y-2">
			{jobs.map((job) => (
				<div key={job.jobId}>
					<div className="flex items-center gap-2">
						<span className="w-3.5 h-3.5 border-2 border-gray-11 border-t-transparent rounded-full animate-spin shrink-0" />
						<span className="text-gray-12 font-medium truncate">
							{labels.tool(job.tool)}
						</span>
						<span className="ml-auto text-1 text-gray-11 tabular-nums shrink-0">
							{Math.round(estimateJobProgress(toSnapshot(job)))}%
						</span>
						<button
							type="button"
							onClick={() => void pause(job.jobId)}
							className="p-1 text-gray-11 hover:text-gray-12"
							title={t("pause")}
							aria-label={t("pause")}
						>
							<Pause size={12} />
						</button>
						<button
							type="button"
							onClick={() => void cancel(job.jobId)}
							className="p-1 text-gray-11 hover:text-gray-12"
							title={t("cancel")}
							aria-label={t("cancel")}
						>
							<X size={12} />
						</button>
					</div>
					{job.chunksTotal && job.chunksTotal > 0 ? (
						<>
							{job.message && (
								<div className="mt-1 text-1 text-gray-11 truncate" title={labels.message(job.message)}>
									{labels.message(job.message.replace(/\s*\(\d+s elapsed\)\s*$/, ""))}
								</div>
							)}
							<TranscribeChunkTasks job={job} />
						</>
					) : (
						<RunningDetail job={job} />
					)}
				</div>
			))}
		</div>
	);
}

type ConfirmKind = { kind: "pause-all"; running: number } | { kind: "delete"; jobId: string; n: number };

/**
 * The work this browser is doing that no mcp_jobs row shows: an idle
 * transcription, a voiceover, an export, a Director turn, dictation, in this
 * tab or another tab of this browser. A relayed job runs through the same
 * gate but already has a row above, so it is left out here, whichever tab
 * runs it; its row's X stops it in this tab too (cancelLocalJob).
 */
export function localWorkNotListed<T extends Pick<LocalWorkItem, "jobId">>(local: T[], jobs: Pick<QueueJob, "jobId">[]): T[] {
	return local.filter((item) => !item.jobId || !jobs.some((j) => j.jobId === item.jobId));
}

/** A row of the list: this tab's (services/local-work.ts), or any tab's of this browser (services/browser-work.ts). */
type ListedWork = LocalWorkItem & Partial<Pick<BrowserWorkItem, "tab" | "forTab" | "counted">>;

/**
 * The rows of the "On this computer" list: each tab's running work, then its
 * queue in run order, this tab first. A row from another tab of this browser
 * says so, with that tab's project name when known, and its X is passed to
 * that tab. Shared with the guest bar.
 */
export function LocalWorkList({ items }: { items: ListedWork[] }) {
	const t = useTranslations("workspace.jobQueue");
	const labels = useWorkLabels();
	if (items.length === 0) {
		return <div className="px-3 py-2 text-1 text-gray-11 border-b border-gray-a4">{t("nothingRunning")}</div>;
	}
	// Each tab has its own queue: its waiting jobs are numbered from 1.
	const positions = new Map<string, number>();
	return (
		<div className="border-b border-gray-a4 max-h-64 overflow-y-auto">
			{items.map((item) => {
				const queued = item.status === "queued";
				const tabKey = item.tab?.id ?? "";
				const position = queued ? (positions.get(tabKey) ?? 0) + 1 : 0;
				if (queued) positions.set(tabKey, position);
				const elsewhere = item.tab ? !item.tab.self : false;
				return (
					<div
						key={item.key}
						data-work-tab={elsewhere ? "other" : "this"}
						className="px-3 py-2 border-t border-gray-a3 first:border-t-0"
					>
						<div className="flex items-center gap-1.5">
							{queued ? (
								<span className="text-1 text-gray-11 tabular-nums shrink-0 w-6">#{position}</span>
							) : (
								<span className="w-2.5 h-2.5 border-2 border-gray-11 border-t-transparent rounded-full animate-spin shrink-0" />
							)}
							<span className="text-gray-12 font-medium truncate">{labels.label(item.label)}</span>
							{item.pct !== null && !queued ? (
								<span className="ml-auto text-1 text-gray-11 tabular-nums shrink-0">{Math.round(item.pct)}%</span>
							) : null}
							<button
								type="button"
								onClick={item.cancel}
								disabled={!item.cancellable}
								className="p-1 text-gray-11 hover:text-gray-12 disabled:opacity-30 shrink-0 ml-auto"
								title={
									item.cancellable
										? queued
											? elsewhere
												? t("removeFromQueueOtherTab")
												: t("removeFromQueue")
											: elsewhere
												? t("stopThisOtherTab")
												: t("stopThis")
										: t("cannotStop")
								}
								aria-label={queued ? t("removeFromQueue") : t("stop")}
							>
								<X size={12} />
							</button>
						</div>
						{item.detail ? (
							<div className="mt-0.5 text-1 text-gray-11 truncate" title={labels.message(item.detail)}>
								{labels.message(item.detail)}
							</div>
						) : null}
						{elsewhere ? (
							<div data-work-tab-note className="mt-0.5 text-1 text-gray-11 italic truncate">
								{item.tab?.title ? t("inAnotherTabNamed", { title: item.tab.title }) : t("inAnotherTab")}
							</div>
						) : null}
						{queued ? <div className="text-1 text-gray-11">{t("waitingTurn")}</div> : null}
					</div>
				);
			})}
		</div>
	);
}

/** The "On this computer" section of an account's queue, above its job rows. */
function LocalWorkSection({ items }: { items: ListedWork[] }) {
	const t = useTranslations("workspace.jobQueue");
	if (items.length === 0) return null;
	return (
		<div data-local-work-section>
			<div className="px-3 pt-2 pb-1 text-1 font-medium text-gray-11">{t("onThisComputer")}</div>
			<LocalWorkList items={items} />
		</div>
	);
}

export function JobQueuePanel({
	jobs,
	error,
	onRefresh,
	onError,
}: {
	jobs: QueueJob[];
	error: string | null;
	onRefresh: () => Promise<void>;
	onError: (msg: string | null) => void;
}) {
	const t = useTranslations("workspace.jobQueue");
	const labels = useWorkLabels();
	const [dragId, setDragId] = useState<string | null>(null);
	const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
	const [coarsePointer, setCoarsePointer] = useState(false);
	const local = useBrowserWork();
	const localExtra = useMemo(() => localWorkNotListed(local, jobs), [local, jobs]);

	useEffect(() => {
		if (typeof window === "undefined" || !window.matchMedia) return;
		const mq = window.matchMedia("(pointer: coarse)");
		const sync = () => setCoarsePointer(mq.matches);
		sync();
		mq.addEventListener("change", sync);
		return () => mq.removeEventListener("change", sync);
	}, []);

	const movable = useMemo(
		() => jobs.filter((j) => j.status === "pending" || j.status === "paused"),
		[jobs],
	);
	const hasLive = jobs.some((j) => j.status === "pending" || j.status === "running");
	const hasPaused = jobs.some((j) => j.status === "paused");
	const runningCount = jobs.filter((j) => j.status === "running").length;

	const postJson = async (url: string, body?: unknown) => {
		const res = await fetch(url, {
			method: "POST",
			credentials: "include",
			headers: body ? { "Content-Type": "application/json" } : undefined,
			body: body ? JSON.stringify(body) : undefined,
		});
		if (!res.ok) {
			const json = (await res.json().catch(() => ({}))) as { error?: string };
			throw new Error(json.error || t("requestFailed"));
		}
	};

	const reorder = async (orderedIds: string[]) => {
		try {
			await postJson("/api/mcp/jobs/reorder", { orderedIds });
			onError(null);
			await onRefresh();
		} catch (e) {
			onError(e instanceof Error ? e.message : t("couldNotReorder"));
		}
	};

	const move = (fromIdx: number, toIdx: number) => {
		if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
		const next = [...movable];
		const [item] = next.splice(fromIdx, 1);
		if (!item) return;
		next.splice(toIdx, 0, item);
		void reorder(next.map((j) => j.jobId));
	};

	const canMove = (job: QueueJob, dir: -1 | 1) => {
		const idx = movable.findIndex((j) => j.jobId === job.jobId);
		const to = idx + dir;
		if (idx < 0 || to < 0 || to >= movable.length) return false;
		const a = movable[idx];
		const b = movable[to];
		if (!a || !b) return false;
		if (dir < 0 && a.dependsOnJobId === b.jobId) return false;
		if (dir > 0 && b.dependsOnJobId === a.jobId) return false;
		return true;
	};

	const pause = async (jobId: string) => {
		try {
			await postJson(`/api/mcp/jobs/${encodeURIComponent(jobId)}/pause`);
			onError(null);
			await onRefresh();
		} catch (e) {
			onError(e instanceof Error ? e.message : t("couldNotPause"));
		}
	};

	const resume = async (jobId: string) => {
		try {
			await postJson(`/api/mcp/jobs/${encodeURIComponent(jobId)}/resume`);
			onError(null);
			await onRefresh();
		} catch (e) {
			onError(e instanceof Error ? e.message : t("couldNotResume"));
		}
	};

	const pauseAll = async () => {
		try {
			await postJson("/api/mcp/jobs/pause-all");
			setConfirm(null);
			onError(null);
			await onRefresh();
		} catch (e) {
			onError(e instanceof Error ? e.message : t("couldNotPauseAll"));
		}
	};

	const resumeAll = async () => {
		try {
			await postJson("/api/mcp/jobs/resume-all");
			onError(null);
			await onRefresh();
		} catch (e) {
			onError(e instanceof Error ? e.message : t("couldNotResumeAll"));
		}
	};

	const remove = async (jobId: string, cascade: boolean) => {
		try {
			const res = await fetch(
				`/api/mcp/jobs/${encodeURIComponent(jobId)}?cascade=${cascade ? "1" : "0"}`,
				{ method: "DELETE", credentials: "include" },
			);
			if (!res.ok) {
				const json = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(json.error || t("couldNotCancel"));
			}
			// Running in this tab: stop it now rather than on its next cancel poll.
			cancelLocalJob(jobId);
			setConfirm(null);
			onError(null);
			await onRefresh();
		} catch (e) {
			onError(e instanceof Error ? e.message : t("couldNotCancel"));
		}
	};

	const onDelete = (job: QueueJob) => {
		const n = job.dependentJobIds.length;
		if (n > 0) setConfirm({ kind: "delete", jobId: job.jobId, n });
		else void remove(job.jobId, true);
	};

	if (jobs.length === 0) {
		return (
			<>
				<LocalWorkSection items={localExtra} />
				<div className="px-3 py-2 text-1 text-gray-11 border-b border-gray-a4">{t("noJobs")}</div>
			</>
		);
	}

	return (
		<div className="border-b border-gray-a4">
			<LocalWorkSection items={localExtra} />
			<div className="px-3 py-1.5 flex items-center gap-2 flex-wrap">
				{hasLive && (
					<button
						type="button"
						onClick={() => {
							if (runningCount > 0) {
								setConfirm({ kind: "pause-all", running: runningCount });
							} else {
								void pauseAll();
							}
						}}
						className="rounded-md border border-gray-a5 px-2 py-0.5 text-1 text-gray-12 hover:bg-gray-a3"
					>
						{t("pauseAll")}
					</button>
				)}
				{hasPaused && (
					<button
						type="button"
						onClick={() => void resumeAll()}
						className="rounded-md border border-gray-a5 px-2 py-0.5 text-1 text-gray-12 hover:bg-gray-a3"
					>
						{t("resumeAll")}
					</button>
				)}
			</div>
			{error && (
				<div className="px-3 pb-1.5 text-1 text-red-11">{error}</div>
			)}
			{confirm?.kind === "pause-all" && (
				<div className="px-3 pb-2 text-1 text-gray-11 space-y-1.5">
					<p>{t("pauseConfirm", { count: confirm.running })}</p>
					<div className="flex gap-2">
						<button
							type="button"
							onClick={() => void pauseAll()}
							className="rounded-md border border-gray-a5 px-2 py-0.5 text-gray-12 hover:bg-gray-a3"
						>
							{t("pauseAll")}
						</button>
						<button
							type="button"
							onClick={() => setConfirm(null)}
							className="rounded-md px-2 py-0.5 text-gray-11 hover:bg-gray-a3"
						>
							{t("cancel")}
						</button>
					</div>
				</div>
			)}
			{confirm?.kind === "delete" && (
				<div className="px-3 pb-2 text-1 text-gray-11 space-y-1.5">
					<p>{t("alsoCancelRelated", { count: confirm.n })}</p>
					<div className="flex gap-2">
						<button
							type="button"
							onClick={() => void remove(confirm.jobId, true)}
							className="rounded-md border border-gray-a5 px-2 py-0.5 text-gray-12 hover:bg-gray-a3"
						>
							{t("cancelJobs")}
						</button>
						<button
							type="button"
							onClick={() => setConfirm(null)}
							className="rounded-md px-2 py-0.5 text-gray-11 hover:bg-gray-a3"
						>
							{t("keep")}
						</button>
					</div>
				</div>
			)}
			<div className="max-h-64 overflow-y-auto">
				{jobs.map((job) => {
					const movableIdx = movable.findIndex((j) => j.jobId === job.jobId);
					const locked = job.status === "running";
					const canDrag = !locked && !coarsePointer;
					const frozenPct = Math.round(estimateJobProgress(toSnapshot(job)));
					return (
						// biome-ignore lint/a11y/noStaticElementInteractions: drag-to-reorder for mouse; the row's Move up / Move down buttons are the keyboard path
						// biome-ignore lint/a11y/noNoninteractiveElementInteractions: drag-to-reorder for mouse; the row's Move up / Move down buttons are the keyboard path
						<div
							key={job.jobId}
							draggable={canDrag}
							onDragStart={(e) => {
								if (!canDrag) {
									e.preventDefault();
									return;
								}
								setDragId(job.jobId);
								e.dataTransfer.effectAllowed = "move";
								e.dataTransfer.setData("text/plain", job.jobId);
								if (e.currentTarget instanceof HTMLElement) {
									e.currentTarget.style.opacity = "0.5";
								}
							}}
							onDragEnd={(e) => {
								setDragId(null);
								if (e.currentTarget instanceof HTMLElement) {
									e.currentTarget.style.opacity = "1";
								}
							}}
							onDragOver={(e) => {
								if (!canDrag || !dragId) return;
								e.preventDefault();
								e.dataTransfer.dropEffect = "move";
							}}
							onDrop={(e) => {
								e.preventDefault();
								const fromId = dragId ?? e.dataTransfer.getData("text/plain");
								setDragId(null);
								if (!fromId || fromId === job.jobId || locked) return;
								const fromIdx = movable.findIndex((j) => j.jobId === fromId);
								const toIdx = movable.findIndex((j) => j.jobId === job.jobId);
								if (fromIdx < 0 || toIdx < 0) return;
								move(fromIdx, toIdx);
							}}
							className={`px-3 py-2 border-t border-gray-a3 ${
								canDrag ? "sm:cursor-grab" : ""
							}`}
						>
							<div className="flex items-start gap-1.5">
								<div className="flex flex-col shrink-0 pt-0.5">
									<button
										type="button"
										disabled={!canMove(job, -1)}
										onClick={() => move(movableIdx, movableIdx - 1)}
										className="p-0.5 text-gray-11 disabled:opacity-30 hover:text-gray-12"
										aria-label={t("moveUp")}
									>
										<ChevronUp size={12} />
									</button>
									<button
										type="button"
										disabled={!canMove(job, 1)}
										onClick={() => move(movableIdx, movableIdx + 1)}
										className="p-0.5 text-gray-11 disabled:opacity-30 hover:text-gray-12"
										aria-label={t("moveDown")}
									>
										<ChevronDown size={12} />
									</button>
								</div>
								{canDrag && (
									<span
										className="hidden sm:flex text-gray-11 pt-1.5 shrink-0"
										aria-hidden
									>
										<GripVertical size={12} />
									</span>
								)}
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-1.5">
										{job.status === "running" && (
											<span className="w-2.5 h-2.5 border-2 border-gray-11 border-t-transparent rounded-full animate-spin shrink-0" />
										)}
										<span className="text-gray-12 font-medium truncate">
											{labels.tool(job.tool)}
										</span>
										{job.status === "paused" && (
											<span className="ml-auto text-1 text-gray-11 tabular-nums shrink-0">
												{frozenPct}%
											</span>
										)}
									</div>
									{job.status === "running" &&
										(job.chunksTotal && job.chunksTotal > 0 ? (
											<>
												{job.message && (
													<div className="mt-0.5 text-1 text-gray-11 truncate" title={labels.message(job.message)}>
														{labels.message(job.message.replace(/\s*\(\d+s elapsed\)\s*$/, ""))}
													</div>
												)}
												<TranscribeChunkTasks job={job} />
											</>
										) : (
											<RunningDetail job={job} />
										))}
									<CheckInLine job={job} />
									{job.status === "pending" && job.waitingOnLabel && (
										<div className="text-1 text-gray-11 truncate">
											{t("waitingOn", { label: labels.label(job.waitingOnLabel) })}
										</div>
									)}
								</div>
								<div className="flex items-center gap-0.5 shrink-0">
									{job.status === "paused" ? (
										<button
											type="button"
											onClick={() => void resume(job.jobId)}
											className="p-1 text-gray-11 hover:text-gray-12"
											title={t("resume")}
											aria-label={t("resume")}
										>
											<Play size={12} />
										</button>
									) : (
										<button
											type="button"
											onClick={() => void pause(job.jobId)}
											className="p-1 text-gray-11 hover:text-gray-12"
											title={t("pauseTitle")}
											aria-label={t("pause")}
										>
											<Pause size={12} />
										</button>
									)}
									<button
										type="button"
										onClick={() => onDelete(job)}
										className="p-1 text-gray-11 hover:text-gray-12"
										title={t("cancel")}
										aria-label={t("cancel")}
									>
										<X size={12} />
									</button>
								</div>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}
