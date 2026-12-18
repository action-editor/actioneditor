"use client";

/**
 * talking-portrait-jobs.ts — running local talking-portrait renders, keyed by
 * the clip they fill.
 *
 * The render takes minutes and lives entirely in this tab, so it cannot be
 * owned by the inspector section that started it: selecting another clip
 * unmounts that section, and a job that died with it would leave a permanently
 * pending block behind. Keeping the job here lets the inspector come and go,
 * re-attaching to whatever is still running when it comes back.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { useCallback, useSyncExternalStore } from "react";
import type { TalkingPortraitExt } from "@/lib/editor/extensions";
import { resolveSpoken } from "@/lib/speech/spoken-script";
import { toast } from "../stores/notification-store";
import {
	landTalkingPortraitMedia,
	patchTalkingPortrait,
} from "./ai-scene-actions";
import {
	abortTalkingPortrait,
	generateTalkingPortrait,
} from "./browser-talking-portrait/client";

export interface TalkingPortraitJob {
	clipId: string;
	phase: string;
	message: string;
	/** 0–100; the pipeline reports its own coarse milestones. */
	pct: number;
}

type Listener = () => void;

const jobs = new Map<string, TalkingPortraitJob>();
const controllers = new Map<string, AbortController>();
const listeners = new Set<Listener>();

function emit(): void {
	for (const listener of listeners) listener();
}

function setJob(clipId: string, job: TalkingPortraitJob): void {
	jobs.set(clipId, job);
	emit();
}

function clearJob(clipId: string): void {
	jobs.delete(clipId);
	controllers.delete(clipId);
	emit();
}

export function getTalkingPortraitJob(
	clipId: string,
): TalkingPortraitJob | undefined {
	return jobs.get(clipId);
}

export function isTalkingPortraitBusy(): boolean {
	return jobs.size > 0;
}

export interface StartTalkingPortraitOptions {
	/** The portrait still, already resolved to bytes. */
	image: Blob;
	recipe: TalkingPortraitExt;
}

/**
 * Render `clipId`'s portrait and land the WebM on it.
 *
 * Resolves when the job is over either way; the caller does not need the
 * result, because everything it produces is written to the clip and the recipe.
 */
export async function startTalkingPortraitJob(
	clipId: string,
	opts: StartTalkingPortraitOptions,
): Promise<void> {
	if (jobs.has(clipId)) return;

	const controller = new AbortController();
	controllers.set(clipId, controller);
	setJob(clipId, {
		clipId,
		phase: "queued",
		message: "Starting…",
		pct: 0,
	});
	patchTalkingPortrait(clipId, { status: "pending" });

	try {
		// A click asks again about a download it was told no to a moment ago.
		const consent = await import("@/lib/browser-ai/download-consent");
		consent.forgetDownloadDeclines();
		const spoken = await resolveSpoken(
			opts.recipe.script,
			opts.recipe.voiceId,
			opts.recipe.translation,
		);
		if (spoken !== opts.recipe.script.trim()) {
			patchTalkingPortrait(clipId, { translation: spoken });
		}
		const res = await generateTalkingPortrait(
			{
				image: opts.image,
				script: spoken,
				voiceId: opts.recipe.voiceId,
				speed: opts.recipe.speed,
				exaggeration: opts.recipe.exaggeration,
				fps: opts.recipe.fps ?? 12,
				quality: opts.recipe.quality ?? "preview",
				modelBaseUrl: opts.recipe.modelBaseUrl,
				signal: controller.signal,
			},
			(p) => {
				setJob(clipId, {
					clipId,
					phase: p.phase,
					message: p.message || p.phase,
					pct: p.pct ?? jobs.get(clipId)?.pct ?? 0,
				});
			},
		);

		if (!res.ok) {
			// An abort is a decision, not a failure: leave the block pending and
			// the recipe editable rather than marking it broken.
			if (/abort/i.test(res.message)) {
				patchTalkingPortrait(clipId, { status: "idle" });
				return;
			}
			// So is "Not now" to a model's download (the portrait's or the
			// voice's): the recipe stays editable, and the person is told why.
			if (consent.isDownloadConsentError(new Error(res.message))) {
				patchTalkingPortrait(clipId, { status: "idle" });
				toast.info(libraryTextText("talkingPortrait.notMade"), res.message);
				return;
			}
			throw new Error(res.message);
		}

		await landTalkingPortraitMedia({
			clipId,
			blob: res.blob,
			mode: res.mode,
			fallbackDurationSec: res.audioDuration,
		});
		toast.success(
			libraryTextText("talkingPortrait.ready"),
			res.mode === "lite"
				? libraryTextText("talkingPortrait.liteBody", { seconds: res.audioDuration.toFixed(1) })
				: libraryTextText("talkingPortrait.neuralBody", {
						seconds: res.audioDuration.toFixed(1),
						width: res.width,
						height: res.height,
					}),
		);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		patchTalkingPortrait(clipId, { status: "error" });
		toast.error(libraryTextText("talkingPortrait.failed"), message);
	} finally {
		clearJob(clipId);
	}
}

/** Stop the render filling `clipId`, leaving the clip and recipe in place. */
export function abortTalkingPortraitJob(clipId: string): void {
	const controller = controllers.get(clipId);
	if (!controller) return;
	controller.abort();
	abortTalkingPortrait();
}

/** Every running job, for the work list (packages/actioneditor-editor/services/local-work.ts). */
export function listTalkingPortraitJobs(): TalkingPortraitJob[] {
	return [...jobs.values()];
}

export function subscribeTalkingPortraitJobs(listener: Listener): () => void {
	return subscribe(listener);
}

function subscribe(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * The job filling `clipId`, or undefined.
 *
 * The snapshot is the stored object, which is replaced rather than mutated on
 * every update, so identity is a safe change signal.
 */
export function useTalkingPortraitJob(
	clipId: string | null | undefined,
): TalkingPortraitJob | undefined {
	const getSnapshot = useCallback(
		() => (clipId ? jobs.get(clipId) : undefined),
		[clipId],
	);
	return useSyncExternalStore(subscribe, getSnapshot, () => undefined);
}
