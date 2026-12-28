"use client";

/**
 * local-work.ts — everything heavy this browser is doing, in one ordered list.
 *
 * An account's bar (app/(workspace)/workspace/automation-status-bar.tsx)
 * lists mcp_jobs rows, which a guest never has: a guest's transcription, picture
 * model, face compare, export, voiceover and talking-portrait renders all run
 * in this tab. The work gate (lib/browser-ai/work-gate.ts) already serialises
 * the heavy ones and knows the queue order, and the three clip-keyed registries
 * (voiceover, talking portrait, AI Scene hops) run beside it with their own
 * abort controllers, as does a vision index of a file from This computer
 * (local-vision-jobs.ts). This module joins them for the guest bar
 * (components/guest-editor/guest-work-bar.tsx), with one cancel per row.
 */

import { useSyncExternalStore } from "react";
import { cancelWork, listWork, subscribeWorkList, type WorkItem } from "@/lib/browser-ai/work-gate";
import { jobToolLabel, MCP_JOB_TOOL_LABELS } from "@/lib/mcp/job-labels";
import { abortLocalSceneHopJob, listLocalSceneHopJobs, subscribeLocalSceneHopJobs } from "./ai-scene-local-jobs";
import { abortLocalVisionJob, listLocalVisionJobs, subscribeLocalVisionJobs } from "./local-vision-jobs";
import { abortTalkingPortraitJob, listTalkingPortraitJobs, subscribeTalkingPortraitJobs } from "./talking-portrait-jobs";
import { abortVoiceoverJob, listVoiceoverJobs, subscribeVoiceoverJobs } from "./voiceover-jobs";

export interface LocalWorkItem {
	key: string;
	label: string;
	/** A file name, a clip, the job's own message. */
	detail: string | null;
	status: "running" | "queued";
	/** The mcp_jobs row, when this is a relayed job an account's job list also shows. */
	jobId: string | null;
	/** 0–100 when the job reports progress. */
	pct: number | null;
	/** False for a running gate job whose caller gave no way to stop it. */
	cancellable: boolean;
	cancel: () => void;
	since: number;
}

/** The gate's free-text labels, as the bar reads them; tool names go through jobToolLabel. */
const GATE_LABELS: Record<string, string> = {
	"idle transcription": "Transcribing",
	"idle clip analysis": "Finding clip ideas",
	"video export": "Exporting video",
	"voice dictation": "Voice dictation",
	"AI Director": "AI Director",
	// lib/browser-ai/own-model-run.ts
	"model test": "Testing a model",
};

export function workLabel(label: string): string {
	const known = GATE_LABELS[label];
	if (known) return known;
	if (MCP_JOB_TOOL_LABELS[label] || /^[a-z0-9]+(_[a-z0-9]+)+$/.test(label)) return jobToolLabel(label);
	return label ? label.charAt(0).toUpperCase() + label.slice(1) : "Working";
}

function fromGate(item: WorkItem): LocalWorkItem {
	return {
		key: `gate:${item.id}`,
		label: workLabel(item.label),
		detail: item.detail,
		status: item.status,
		jobId: item.jobId,
		pct: item.pct ?? null,
		cancellable: item.cancellable,
		cancel: () => {
			cancelWork(item.id);
		},
		since: item.since,
	};
}

/** Running first in gate order, then the clip-keyed renders, oldest first. */
export function listLocalWork(): LocalWorkItem[] {
	const items = listWork().map(fromGate);
	for (const job of listVoiceoverJobs()) {
		items.push({
			key: `voiceover:${job.clipId}`,
			label: "Generating voiceover",
			detail: job.message || null,
			status: "running",
			jobId: null,
			pct: job.pct,
			cancellable: true,
			cancel: () => abortVoiceoverJob(job.clipId),
			since: 0,
		});
	}
	for (const job of listTalkingPortraitJobs()) {
		items.push({
			key: `portrait:${job.clipId}`,
			label: "Generating talking portrait",
			detail: job.message || job.phase || null,
			status: "running",
			jobId: null,
			pct: job.pct,
			cancellable: true,
			cancel: () => abortTalkingPortraitJob(job.clipId),
			since: 0,
		});
	}
	// A vision index of a file from This computer: it never goes through the
	// gate (its models are leased one by one), so it reports for itself.
	for (const job of listLocalVisionJobs()) {
		items.push({
			key: `vision:${job.fileId}`,
			label: job.pass === "captions" ? "Describing scenes" : "Indexing video",
			detail: [job.name, job.message].filter(Boolean).join(" · ") || null,
			status: "running",
			jobId: null,
			pct: job.pct,
			cancellable: true,
			cancel: () => abortLocalVisionJob(job.fileId),
			since: job.since,
		});
	}
	for (const job of listLocalSceneHopJobs()) {
		items.push({
			key: `scene:${job.clipId}`,
			label: "Building AI scene",
			detail: job.message || job.phase || null,
			status: "running",
			jobId: null,
			pct: job.pct,
			cancellable: true,
			cancel: () => abortLocalSceneHopJob(job.clipId),
			since: 0,
		});
	}
	return items;
}

/**
 * Stop a relayed job that is running or queued in this tab, by its mcp_jobs
 * id: the X on the account's job list cancels the row on the server and calls
 * this so the work stops now, not at the next poll. False when the job is not
 * in this tab (another device, or a box, has it).
 */
export function cancelLocalJob(jobId: string): boolean {
	const hit = listWork().find((item) => item.jobId === jobId);
	if (!hit) return false;
	cancelWork(hit.id);
	return true;
}

/** Fires after any change in any of the sources. */
export function subscribeLocalWork(fn: () => void): () => void {
	const offs = [
		subscribeWorkList(() => fn()),
		subscribeVoiceoverJobs(fn),
		subscribeTalkingPortraitJobs(fn),
		subscribeLocalSceneHopJobs(fn),
		subscribeLocalVisionJobs(fn),
	];
	return () => {
		for (const off of offs) off();
	};
}

let cache: LocalWorkItem[] | null = null;
const EMPTY: LocalWorkItem[] = [];

function subscribeCached(fn: () => void): () => void {
	return subscribeLocalWork(() => {
		cache = null;
		fn();
	});
}

function snapshot(): LocalWorkItem[] {
	if (!cache) cache = listLocalWork();
	return cache;
}

/** The list for a component; the same array until something changes. */
export function useLocalWork(): LocalWorkItem[] {
	return useSyncExternalStore(subscribeCached, snapshot, () => EMPTY);
}
