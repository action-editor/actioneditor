"use client";

/**
 * local-vision-jobs.ts — the vision passes this tab is running on files from
 * This computer, keyed by file.
 *
 * A local index is minutes of work that used to say only "running": the
 * control had no count and the work list in the corner said nothing was
 * running. The passes report here (services/local-vision.ts), so the control
 * shows the still or caption it is on, the work list has a row with a cancel,
 * and a reader can tell a pass that is running from one a reload cut short.
 *
 * Small on purpose: the work list imports it, and must not pull the vision
 * code in with it. Mirrors `voiceover-jobs.ts`.
 */

import { useSyncExternalStore } from "react";

export type LocalVisionPass = "index" | "captions";

export interface LocalVisionJob {
	fileId: string;
	/** The file's name, for the work list. */
	name: string;
	pass: LocalVisionPass;
	/** "Indexing still 12 of 40", "Loading the index models…". */
	message: string;
	/** 0–100, or null while the phase has no measurable progress. */
	pct: number | null;
	since: number;
}

type Listener = () => void;

const jobs = new Map<string, LocalVisionJob>();
const controllers = new Map<string, AbortController>();
const listeners = new Set<Listener>();
let list: LocalVisionJob[] | null = null;

function emit(): void {
	list = null;
	for (const listener of listeners) listener();
}

/** Start (or move to the next pass of) a file's job. The signal stops it. */
export function beginLocalVisionJob(fileId: string, name: string, pass: LocalVisionPass, message: string): AbortSignal {
	let controller = controllers.get(fileId);
	if (!controller || controller.signal.aborted) {
		controller = new AbortController();
		controllers.set(fileId, controller);
	}
	jobs.set(fileId, { fileId, name, pass, message, pct: null, since: jobs.get(fileId)?.since ?? Date.now() });
	emit();
	return controller.signal;
}

/** Pure: a pass's progress line laid over its job. Unchanged lines return the same job. */
export function withProgress(job: LocalVisionJob, message: string | undefined, pct: number | undefined): LocalVisionJob {
	const nextMessage = message?.trim() ? message.trim() : job.message;
	const nextPct = typeof pct === "number" && Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : job.pct;
	if (nextMessage === job.message && nextPct === job.pct) return job;
	return { ...job, message: nextMessage, pct: nextPct };
}

export function reportLocalVisionJob(fileId: string, message: string | undefined, pct: number | undefined): void {
	const job = jobs.get(fileId);
	if (!job) return;
	const next = withProgress(job, message, pct);
	if (next === job) return;
	jobs.set(fileId, next);
	emit();
}

export function endLocalVisionJob(fileId: string): void {
	controllers.delete(fileId);
	if (jobs.delete(fileId)) emit();
}

/** The cancel on the work list. The pass sees the signal and keeps what it saved. */
export function abortLocalVisionJob(fileId: string): void {
	controllers.get(fileId)?.abort();
}

export function getLocalVisionJob(fileId: string): LocalVisionJob | undefined {
	return jobs.get(fileId);
}

/** Oldest first; the same array until something changes. */
export function listLocalVisionJobs(): LocalVisionJob[] {
	if (!list) list = [...jobs.values()].sort((a, b) => a.since - b.since);
	return list;
}

export function subscribeLocalVisionJobs(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** The job on one file, for the control beside it. */
export function useLocalVisionJob(fileId: string | null | undefined): LocalVisionJob | null {
	return useSyncExternalStore(
		subscribeLocalVisionJobs,
		() => (fileId ? (jobs.get(fileId) ?? null) : null),
		() => null,
	);
}
