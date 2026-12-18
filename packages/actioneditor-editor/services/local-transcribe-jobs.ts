"use client";

/**
 * local-transcribe-jobs.ts — transcriptions this tab is running on files from
 * This computer, keyed by file.
 *
 * The Sources row and the preview both offer Transcribe for a local file. Each
 * reports here, so either one shows a run the other started (with its chunk
 * count) instead of offering to start a second one. Small on purpose, like
 * `local-vision-jobs.ts`.
 */

import { useSyncExternalStore } from "react";

export interface LocalTranscribeJob {
	fileId: string;
	chunksDone: number;
	chunksTotal: number;
	since: number;
}

const jobs = new Map<string, LocalTranscribeJob>();
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

export function beginLocalTranscribeJob(fileId: string): void {
	jobs.set(fileId, { fileId, chunksDone: 0, chunksTotal: 0, since: Date.now() });
	emit();
}

export function reportLocalTranscribeJob(fileId: string, chunksDone: number, chunksTotal: number): void {
	const job = jobs.get(fileId);
	if (!job || (job.chunksDone === chunksDone && job.chunksTotal === chunksTotal)) return;
	jobs.set(fileId, { ...job, chunksDone, chunksTotal });
	emit();
}

export function endLocalTranscribeJob(fileId: string): void {
	if (jobs.delete(fileId)) emit();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** The file's running transcription in this tab, or null. */
export function useLocalTranscribeJob(fileId: string | null): LocalTranscribeJob | null {
	return useSyncExternalStore(
		subscribe,
		() => (fileId ? (jobs.get(fileId) ?? null) : null),
		() => null,
	);
}
