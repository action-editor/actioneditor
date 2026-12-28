"use client";

/**
 * ai-scene-local-jobs.ts — running an AI Scene's `local` hops in this tab, keyed
 * by the clip each one fills.
 *
 * A cloud hop is owned by the server: it has a row, a job id, and it keeps going
 * whether or not anything is watching. A local hop has none of that, so if the
 * inspector section that started it owned the render, selecting another clip
 * would unmount the section, abort the render, and leave a pending block nothing
 * would ever fill. Keeping the job here lets the inspector come and go and
 * re-attach to whatever is still running — the same reason
 * `talking-portrait-jobs.ts` exists.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { useCallback, useSyncExternalStore } from "react";
import { localMotionPlan } from "@/lib/ai-scene/local-motion";
import { readAiRecipes } from "../editor/ai-scene-ext";
import { toast } from "../stores/notification-store";
import { useProjectStore } from "../stores/project-store";
import { landHopBlob, patchAiSceneSegment } from "./ai-scene-actions";
import { generateI2V } from "./browser-i2v/client";

export interface LocalSceneHopJob {
	sceneId: string;
	clipId: string;
	phase: string;
	message: string;
	/** 0–100; the pipeline reports its own coarse milestones. */
	pct: number;
}

type Listener = () => void;

/** How a local hop ended: its video is on the clip, or why it is not. */
export type LocalSceneHopOutcome = { ok: true } | { ok: false; error: string };

const jobs = new Map<string, LocalSceneHopJob>();
const controllers = new Map<string, AbortController>();
/** What each job under way will answer, for whoever asks for the same hop meanwhile. */
const outcomes = new Map<string, Promise<LocalSceneHopOutcome>>();
const listeners = new Set<Listener>();

function emit(): void {
	for (const listener of listeners) listener();
}

function setJob(job: LocalSceneHopJob): void {
	jobs.set(job.clipId, job);
	emit();
}

function clearJob(clipId: string): void {
	jobs.delete(clipId);
	controllers.delete(clipId);
	emit();
}

export function getLocalSceneHopJob(
	clipId: string,
): LocalSceneHopJob | undefined {
	return jobs.get(clipId);
}

/**
 * The still this hop animates, as bytes.
 *
 * Local mode has nothing to invent from, so the start still is the shot and its
 * absence is a hard stop rather than a fallback to text-to-video.
 */
async function resolveStartStill(url: string | undefined): Promise<Blob> {
	const src = url?.trim();
	if (!src) {
		throw new Error(
			"Local motion animates a still, so this segment needs a start still.",
		);
	}
	try {
		// Also a picture kept in this browser (`local://`), as a guest's avatars and objects are.
		const { blobOfMediaUrl } = await import("./local-storylines");
		return await blobOfMediaUrl(src);
	} catch (err) {
		throw new Error(
			`The start still could not be read: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * Render one local hop and land the WebM on its clip.
 *
 * Resolves when the job is over either way. Everything it produces is written to
 * the clip and the recipe, and a person is told by a toast; the answer is for a
 * tool, whose caller sees neither.
 */
export function startLocalSceneHopJob(
	sceneId: string,
	clipId: string,
): Promise<LocalSceneHopOutcome> {
	const underWay = outcomes.get(clipId);
	if (underWay) return underWay;
	const outcome = drawLocalSceneHop(sceneId, clipId).finally(() =>
		outcomes.delete(clipId),
	);
	outcomes.set(clipId, outcome);
	return outcome;
}

async function drawLocalSceneHop(
	sceneId: string,
	clipId: string,
): Promise<LocalSceneHopOutcome> {
	const scene = readAiRecipes().aiScenes[sceneId];
	const segment = scene?.segments.find((s) => s.clipId === clipId);
	if (!scene || !segment) throw new Error("Segment not found");

	const plan = localMotionPlan({
		durationSec: segment.durationSec,
		settings: scene.localMotion,
	});

	const controller = new AbortController();
	controllers.set(clipId, controller);
	setJob({ sceneId, clipId, phase: "queued", message: "Starting…", pct: 0 });
	patchAiSceneSegment(sceneId, clipId, { status: "pending" });

	try {
		const image = await resolveStartStill(segment.startFrameUrl);
		// A scene fills the canvas, so its video is drawn in the canvas's shape.
		const canvas = useProjectStore.getState().project.settings;
		const res = await generateI2V(
			{
				image,
				motionPrompt: segment.motionPrompt || undefined,
				strengthX: plan.strengthX,
				strengthY: plan.strengthY,
				frames: plan.frames,
				fps: plan.fps,
				shape: canvas.width / canvas.height,
				signal: controller.signal,
			},
			(p) => {
				setJob({
					sceneId,
					clipId,
					phase: p.phase,
					message: p.message || p.phase,
					pct: p.pct ?? jobs.get(clipId)?.pct ?? 0,
				});
			},
		);

		if (!res.ok) {
			// An abort is a decision, not a failure: leave the block pending and the
			// recipe editable rather than marking it broken.
			if (/abort/i.test(res.message)) {
				patchAiSceneSegment(sceneId, clipId, { status: "idle" });
				return { ok: false, error: "it was stopped" };
			}
			throw new Error(res.message);
		}

		await landHopBlob({
			sceneId,
			clipId,
			blob: res.blob,
			localRenderMode: res.mode,
		});
		toast.success(
			libraryTextText("localMotion.ready"),
			res.cameraMove
				? libraryTextText("localMotion.cameraMoveBody", { move: res.cameraMove, frames: plan.frames, fps: plan.fps })
				: libraryTextText("localMotion.driftBody", { frames: plan.frames, fps: plan.fps }),
		);
		return { ok: true };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		patchAiSceneSegment(sceneId, clipId, { status: "error" });
		toast.error(libraryTextText("localMotion.failed"), message);
		return { ok: false, error: message };
	} finally {
		clearJob(clipId);
	}
}

/** Stop the render filling `clipId`, leaving the clip and recipe in place. */
export function abortLocalSceneHopJob(clipId: string): void {
	const controller = controllers.get(clipId);
	if (!controller) return;
	controller.abort();
}

/** Every running job, for the work list (packages/actioneditor-editor/services/local-work.ts). */
export function listLocalSceneHopJobs(): LocalSceneHopJob[] {
	return [...jobs.values()];
}

export function subscribeLocalSceneHopJobs(listener: Listener): () => void {
	return subscribe(listener);
}

function subscribe(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * The local render filling `clipId`, or undefined.
 *
 * The snapshot is the stored object, which is replaced rather than mutated on
 * every update, so identity is a safe change signal.
 */
export function useLocalSceneHopJob(
	clipId: string | null | undefined,
): LocalSceneHopJob | undefined {
	const getSnapshot = useCallback(
		() => (clipId ? jobs.get(clipId) : undefined),
		[clipId],
	);
	return useSyncExternalStore(subscribe, getSnapshot, () => undefined);
}
