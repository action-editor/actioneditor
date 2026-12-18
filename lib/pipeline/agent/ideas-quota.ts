/**
 * Brand ideas: documents first, footage fills the rest.
 */

import {
	ideaGroupIdFor,
	ideaTemplateGroupId,
	type ClipIdeaForGroup,
} from "@/lib/bulk-generate/idea-template-groups";
import type { PipelinePlan, PlannerSourceFile } from "./types";
import { DEFAULT_IDEAS_PER_RUN } from "./types";

export type FootageWakeFile = Pick<
	PlannerSourceFile,
	"fileId" | "sourceId" | "provider" | "name" | "url" | "contentType"
>;

export type FootageWakePlan = {
	/** Files that get clip_generate_ideas this wake (one is enough). */
	clipIdeaFiles: FootageWakeFile[];
	/** Unused: leftover untranscribed footage is not full-wrapped. */
	fullWrapFiles: FootageWakeFile[];
	/** At most one Whisper job, and only with `allowTranscribe`: the clip target, or the next file after ideas. */
	transcribeFile: FootageWakeFile | null;
};

export function fullWrapGroupId(fileId: string): string {
	return ideaTemplateGroupId(fileId, 0, 0);
}

export function fullWrapIdeaFromFile(file: FootageWakeFile): ClipIdeaForGroup {
	return {
		fileId: file.fileId,
		provider: file.provider,
		sourceName: file.name,
		sourceUrl: file.url,
		sourceId: file.sourceId,
		startSec: 0,
		endSec: 0,
		title: file.name,
		isFullVideo: true,
	};
}

/**
 * This wake: clip ideas as soon as one file can be analyzed. Do not wait for
 * every selected video. Ideas run on the first file that has words. A file
 * with no transcript waits for someone to press Transcribe: a run does not
 * start transcription.
 *
 * With `allowTranscribe` (the behaviour before 2026-11-15, behind
 * AUTO_MEDIA_ANALYSIS): ideas may also target the first untranscribed file
 * (the job queue holds ideas until its Whisper job finishes), and at most one
 * transcription is queued — the clip target if it still needs one, otherwise
 * the next file for the following run.
 * Untranscribed leftovers stay footage; they are not full-wrapped.
 */
export function planFootageWake(opts: {
	footage: readonly FootageWakeFile[];
	transcribedIds: Iterable<string>;
	/** Saved words while later chunks are still running. Ideas can start; transcription continues. */
	partialIds?: Iterable<string>;
	remainingQuota: number;
	/** Files whose clip analysis already finished, including an empty result. */
	analyzedIds?: Iterable<string>;
	/** Kept for callers; full-wrap skip lists are no longer applied. */
	existingGroupIds?: Iterable<string>;
	/** A run may start transcription. Off unless the caller passes it. */
	allowTranscribe?: boolean;
}): FootageWakePlan {
	void opts.existingGroupIds;
	const transcribed = new Set(
		[...opts.transcribedIds].filter((id) => typeof id === "string" && id.trim()),
	);
	const partial = new Set(
		[...(opts.partialIds ?? [])].filter((id) => typeof id === "string" && id.trim()),
	);
	const analyzed = new Set(
		[...(opts.analyzedIds ?? [])].filter((id) => typeof id === "string" && id.trim()),
	);
	const quota = Math.max(0, opts.remainingQuota);
	const usable = opts.footage.filter((f) => f.fileId && f.provider && f.url);
	const fresh = (files: typeof usable) =>
		files.filter((f) => !analyzed.has(f.fileId));
	const withWords = fresh(
		usable.filter((f) => transcribed.has(f.fileId) || partial.has(f.fileId)),
	);
	const waiting = fresh(
		usable.filter(
			(f) => !transcribed.has(f.fileId) && !partial.has(f.fileId),
		),
	);

	const mayTranscribe = opts.allowTranscribe === true;
	const clipTarget = withWords[0] ?? (mayTranscribe ? waiting[0] : null) ?? null;
	const clipIdeaFiles = quota > 0 && clipTarget ? [clipTarget] : [];

	// An analyzed file needs no Whisper job either: a no-speech transcript has
	// no words to count as transcribed, but its empty analysis is finished.
	const unfinished = usable.filter(
		(f) => !transcribed.has(f.fileId) && !analyzed.has(f.fileId),
	);
	const transcribeFile = !mayTranscribe
		? null
		: clipTarget && !transcribed.has(clipTarget.fileId)
			? clipTarget
			: (unfinished.find((f) => f.fileId !== clipTarget?.fileId) ?? null);

	return { clipIdeaFiles, fullWrapFiles: [], transcribeFile };
}

export function ideaBudget(ideasPerRun: number | undefined): number {
	const n = Number.isFinite(ideasPerRun) ? Math.round(ideasPerRun as number) : DEFAULT_IDEAS_PER_RUN;
	return Math.max(0, n);
}

/** Own-brand footage clip ideas left after this wake's document/RSS slices. */
export function footageIdeasQuota(
	ideasPerRun: number | undefined,
	sliceCount: number,
): number {
	return Math.max(0, ideaBudget(ideasPerRun) - Math.max(0, sliceCount));
}

export function brandFootageQuota(
	brandIdeasPerRun: number | undefined,
	sliceCount: number,
): number {
	return footageIdeasQuota(brandIdeasPerRun, sliceCount);
}

export function capPlanRows(plan: PipelinePlan, max: number): PipelinePlan {
	const n = Math.max(1, max);
	if (plan.rows.length <= n) return plan;
	return { ...plan, rows: plan.rows.slice(0, n) };
}

/** New clip windows only, up to quota. Existing idea_* groups do not count. */
export function takeNewClipIdeas(
	existingGroupIds: Iterable<string>,
	ideas: ReadonlyArray<ClipIdeaForGroup>,
	quota: number,
): ClipIdeaForGroup[] {
	if (quota <= 0) return [];
	const seen = new Set(
		[...existingGroupIds].filter((id) => typeof id === "string" && id.trim()),
	);
	const out: ClipIdeaForGroup[] = [];
	for (const idea of ideas) {
		const id = ideaGroupIdFor(idea);
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(idea);
		if (out.length >= quota) break;
	}
	return out;
}
