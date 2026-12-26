"use client";

/**
 * Puts a finished AI picture or AI scene on its clip, whoever started it and whatever is selected.
 *
 * Generate leaves a waiting clip on the timeline and a recipe that names its job. Only that clip's
 * inspector used to follow the job, so a picture an AI app asked for, one whose clip was no longer
 * selected, and one in a project opened again later all stayed an empty block, and the video was
 * exported without it (2026-12-26: every picture and scene made for an edit on a person's own
 * machine, which has no inspector at all).
 *
 * landFinishedAiRecipes looks once at the recipes of the open project that wait on a job and lands
 * the finished ones. watchAiRecipes looks again every few seconds while one is waiting and stops by
 * itself when none is, so a project with nothing in the works asks the server nothing.
 *
 * The inspector may follow the same job. A result still goes on its clip once: landAiImageMedia and
 * syncAiSceneFromGeneration share a landing that is under way and skip one that is done.
 */

import type { AiSceneSegment } from "@/lib/editor/extensions";
import { jobIsOver } from "@/lib/job/poll";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import { getEditorHost } from "@/packages/editor-host";
import { type AiRecipes, readAiRecipes } from "../editor/ai-scene-ext";
import { useProjectStore } from "../stores/project-store";
import { landAiImageMedia, landHopMedia, patchAiImage, patchAiSceneSegment } from "./ai-scene-actions";
import { hopStartsByItself, syncAiSceneFromGeneration } from "./ai-scene-generate";
import { noteSessionEdited } from "./editor-session-realm";

/** A clip whose picture or video is being made by a job. */
export interface WaitingRecipe {
	clipId: string;
	/** Null for a scene's part that is due to start: the one before it is done. The generation names its job once it has. */
	jobId: string | null;
	/** The scene a hop belongs to; null for a picture. */
	sceneId: string | null;
}

/**
 * The recipes that wait on a job. One being made in this tab or on the person's own GPU machine is
 * pending too but names no job: the code making it lands it.
 */
export function recipesWaitingOnAJob(recipes: Pick<AiRecipes, "aiImages" | "aiScenes">): WaitingRecipe[] {
	const waiting: WaitingRecipe[] = [];
	for (const [clipId, image] of Object.entries(recipes.aiImages)) {
		if (image.status === "pending" && image.jobId) waiting.push({ clipId, jobId: image.jobId, sceneId: null });
	}
	for (const [sceneId, scene] of Object.entries(recipes.aiScenes)) {
		if (!scene.sourceGenerationId) continue;
		let before: AiSceneSegment | null = null;
		for (const hop of scene.segments) {
			if (hop.status === "pending" && hop.jobId) waiting.push({ clipId: hop.clipId, jobId: hop.jobId, sceneId });
			// Behind a part that failed or was cancelled it starts when that one is made again.
			else if (before?.status === "done" && hopStartsByItself(scene, hop)) waiting.push({ clipId: hop.clipId, jobId: null, sceneId });
			before = hop;
		}
	}
	return waiting;
}

/** The open project's waiting recipes whose clip is still on the timeline (a deleted clip waits for nothing). */
export function waitingAiRecipes(): WaitingRecipe[] {
	const waiting = recipesWaitingOnAJob(readAiRecipes());
	if (waiting.length === 0) return waiting;
	const clips = new Set(useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)));
	return waiting.filter((w) => clips.has(w.clipId));
}

type JobAnswer =
	| { state: "running" }
	| { state: "done"; url: string | null; lastFrameUrl: string | null }
	| { state: "failed"; cancelled: boolean }
	| { state: "gone" }
	/** No job to ask about yet (WaitingRecipe.jobId). */
	| { state: "due" };

/** Where a job stands. An answer that could not be read counts as still running: the next look asks again. */
async function readJob(jobId: string): Promise<JobAnswer> {
	try {
		const res = await fetch(`/api/mcp/jobs/${encodeURIComponent(jobId)}`, { credentials: "include" });
		// The job is no longer kept, or belongs to the account this project was copied from.
		if (res.status === 404) return { state: "gone" };
		if (!res.ok) return { state: "running" };
		const job = (await res.json()) as Parameters<typeof jobIsOver>[0] & {
			url?: string | null;
			error?: string | null;
			result?: { lastFrameUrl?: unknown } | null;
		};
		// One that failed and is about to be run once more is not over either.
		if (!jobIsOver(job)) return { state: "running" };
		if (job.failed) return { state: "failed", cancelled: isMcpJobCancelled(job.error) };
		const lastFrameUrl = job.result?.lastFrameUrl;
		return { state: "done", url: job.url || null, lastFrameUrl: typeof lastFrameUrl === "string" ? lastFrameUrl : null };
	} catch {
		return { state: "running" };
	}
}

/** Looks for a result that should be there and is not, before its clip is marked failed. */
const TRIES = 3;
/** The tries can come within a second of each other: every call of a tool on the edit looks too. */
const GIVE_UP_AFTER_MS = 15_000;
/** The server starts a scene's next part when the one before it is written down. */
const STARTS_WITHIN_MS = 2 * 60_000;
const missing = new Map<string, { looks: number; since: number }>();

function giveUp(key: string, afterMs = GIVE_UP_AFTER_MS): boolean {
	const { looks, since } = missing.get(key) ?? { looks: 0, since: Date.now() };
	missing.set(key, { looks: looks + 1, since });
	return looks + 1 >= TRIES && Date.now() - since >= afterMs;
}

/** One picture. True when its clip or its recipe changed. */
async function landImage({ clipId, jobId }: WaitingRecipe, job: JobAnswer): Promise<boolean> {
	if (job.state === "done" && job.url) {
		try {
			await landAiImageMedia({ clipId, url: job.url });
			return true;
		} catch (err) {
			console.warn("[ai-recipe-jobs] a finished picture could not be put on its clip", err);
			if (!giveUp(jobId ?? clipId)) return false;
		}
	}
	patchAiImage(clipId, { status: job.state === "failed" && job.cancelled ? "idle" : "error", jobId: undefined });
	return true;
}

/** Every hop of one scene that has finished or is due to start. True when a clip or the recipe changed. */
async function landScene(sceneId: string, hops: ReadonlyArray<{ waiting: WaitingRecipe; job: JobAnswer }>): Promise<boolean> {
	try {
		await syncAiSceneFromGeneration(sceneId);
	} catch (err) {
		console.warn("[ai-recipe-jobs] a finished scene could not be put on its clip", err);
	}
	let changed = false;
	for (const { waiting, job } of hops) {
		const { clipId, jobId } = waiting;
		const hop = readAiRecipes().aiScenes[sceneId]?.segments.find((s) => s.clipId === clipId);
		if (!hop || hop.status !== "pending" || (hop.jobId ?? null) !== jobId) {
			changed = true;
			continue;
		}
		// The generation holds nothing for this hop. The video is made all the same, and its job has it.
		if (job.state === "done" && job.url) {
			try {
				await landHopMedia({ sceneId, clipId, url: job.url, lastFrameUrl: job.lastFrameUrl });
				patchAiSceneSegment(sceneId, clipId, { outputUrl: job.url });
				changed = true;
				continue;
			} catch (err) {
				console.warn("[ai-recipe-jobs] a finished scene could not be put on its clip", err);
			}
		}
		// A failed job never brings a video; a finished one and a hop that is due may be a moment behind.
		if (job.state !== "failed" && !giveUp(jobId ?? hop.segmentId ?? clipId, jobId ? undefined : STARTS_WITHIN_MS)) continue;
		patchAiSceneSegment(sceneId, clipId, {
			status: job.state === "failed" && job.cancelled ? "idle" : "error",
			jobId: undefined,
		});
		changed = true;
	}
	return changed;
}

async function lookOnce(): Promise<void> {
	const waiting = waitingAiRecipes();
	if (waiting.length === 0) return;
	const openProject = () => useProjectStore.getState().project.id;
	const project = openProject();
	const answers = await Promise.all(
		waiting.map(async (w): Promise<{ waiting: WaitingRecipe; job: JobAnswer }> => ({ waiting: w, job: w.jobId ? await readJob(w.jobId) : { state: "due" } })),
	);
	const over = answers.filter((a) => a.job.state !== "running");
	const scenes = new Set(over.flatMap((a) => (a.waiting.sceneId ? [a.waiting.sceneId] : [])));
	let changed = false;
	for (const { waiting: w, job } of over) {
		// Another project was opened meanwhile: these clips are not in it.
		if (openProject() !== project) return;
		if (!w.sceneId) changed = (await landImage(w, job)) || changed;
	}
	for (const sceneId of scenes) {
		if (openProject() !== project) return;
		changed = (await landScene(sceneId, over.filter((a) => a.waiting.sceneId === sceneId))) || changed;
	}
	// Nobody called a tool, so an idle session would be put away without this (editor-session-idle.ts).
	if (changed) noteSessionEdited();
}

let looking: Promise<void> | null = null;

/**
 * Puts what has finished on its clips, before a project is read, rendered or saved. Asks nothing
 * when no recipe waits, and never throws: what could not be landed is tried again at the next look.
 */
export function landFinishedAiRecipes(): Promise<void> {
	looking ??= lookOnce()
		.catch((err) => console.warn("[ai-recipe-jobs] could not look for finished pictures and scenes", err))
		.finally(() => {
			looking = null;
		});
	return looking;
}

const LOOK_MS = 5_000;
/** After ten minutes a job is in a long queue: look less often. */
const SLOW_AFTER_MS = 10 * 60_000;
const SLOW_LOOK_MS = 15_000;

let watching = false;

/** Follows the open project's waiting recipes until none is left. Calling it again changes nothing. */
export function watchAiRecipes(): void {
	// A guest's pictures are made in the tab or on their own machine: there is no job to follow.
	if (watching || typeof window === "undefined" || !getEditorHost().sync.account) return;
	// Not waitingAiRecipes: a project being opened may have its recipes before its clips.
	if (recipesWaitingOnAJob(readAiRecipes()).length === 0) return;
	watching = true;
	const since = Date.now();
	const next = () => setTimeout(look, Date.now() - since < SLOW_AFTER_MS ? LOOK_MS : SLOW_LOOK_MS);
	const look = async () => {
		// A Generate run has its own copy of a project in the store.
		if (!useProjectStore.getState().generationInProgress) await landFinishedAiRecipes();
		if (waitingAiRecipes().length > 0) next();
		else watching = false;
	};
	next();
}
