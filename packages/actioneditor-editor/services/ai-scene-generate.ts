"use client";

/**
 * ai-scene-generate.ts — running and re-running AI Scene hops from the timeline.
 *
 * Generation goes through the same `/api/ai-content` endpoints the pipeline
 * Sources tab uses rather than calling `editor_animate_scene` directly. That
 * buys three things a direct call cannot: the hop gets a row in
 * `avatar_generation_segments` (so it shows up in **Use existing…** later), the
 * worker stamps `last_frame_url` for us (so the next I2V hop can chain without
 * decoding the MP4 in the browser), and regenerating versions the row instead of
 * silently replacing it.
 *
 * The first hop of a timeline-only scene creates its own storyline; we stamp the
 * resulting ids onto the recipe so every later hop expands the same chain.
 *
 * A `local` scene is the exception: it never leaves the tab, so it gets none of
 * that and is handed to `ai-scene-local-jobs.ts` instead.
 */

import {
	hopMotionKind,
	requestedStartForHop,
	type SceneQuality,
	sceneContinuesFromPrev,
} from "@/lib/ai-content/chain";
import { pickTalkingVoice } from "@/lib/avatar/voice";
import { getEditorHost } from "@/packages/editor-host";
import { guestNeedsAccountMessage } from "@/lib/mcp/account-asks";
import type { AiSceneExt, AiSceneSegment } from "@/lib/editor/extensions";
import { readAiRecipes } from "../editor/ai-scene-ext";
import { useAvatarsStore } from "../stores/avatars-store";
import { useClonedVoicesStore } from "../stores/cloned-voices-store";
import {
	landHopMedia,
	patchAiSceneMeta,
	patchAiSceneSegment,
	setAiSceneHopDuration,
} from "./ai-scene-actions";

/** One `avatar_generation_segments` row, as the generations API returns it. */
export interface GenerationSegmentRow {
	id: string;
	sort_order: number;
	version: number;
	output_url: string | null;
	last_frame_url: string | null;
	start_frame_url: string | null;
	end_frame_url: string | null;
	duration_sec: number | null;
	status: string | null;
	job_id: string | null;
}

/** Newest take per hop — older versions stay in the table as history. */
function currentRows(rows: GenerationSegmentRow[]): GenerationSegmentRow[] {
	const latest = new Map<number, GenerationSegmentRow>();
	for (const row of rows) {
		const prev = latest.get(row.sort_order);
		if (!prev || row.version > prev.version) latest.set(row.sort_order, row);
	}
	return [...latest.values()].sort((a, b) => a.sort_order - b.sort_order);
}

/** Avatar inputs for the generate API, from the scene's chosen stills. */
export function sceneAvatarInputs(
	scene: AiSceneExt,
): Array<{ avatarId: string; imageUrl?: string; voiceId?: string }> {
	const chosen = scene.selectedAvatars ?? {};
	const ids = new Set<string>(Object.keys(chosen));
	if (scene.avatarId) ids.add(scene.avatarId);
	for (const segment of scene.segments) {
		if (segment.speakerAvatarId) ids.add(segment.speakerAvatarId);
	}
	let avatars: Array<{ id: string; voiceId: string | null }> = [];
	try {
		avatars = useAvatarsStore.getState().avatars;
	} catch {
		avatars = [];
	}
	return [...ids].map((avatarId) => {
		const voiceId = avatars.find((a) => a.id === avatarId)?.voiceId;
		return {
			avatarId,
			...(chosen[avatarId] ? { imageUrl: chosen[avatarId] } : {}),
			...(voiceId ? { voiceId } : {}),
		};
	});
}

/** Object inputs for the generate API, from the scene's chosen stills. */
export function sceneObjectInputs(
	scene: AiSceneExt,
): Array<{ objectId: string; imageUrl?: string }> {
	const chosen = scene.selectedObjects ?? {};
	return Object.entries(chosen).map(([objectId, imageUrl]) => ({
		objectId,
		...(imageUrl ? { imageUrl } : {}),
	}));
}

/**
 * Why this hop cannot be generated yet, or null.
 *
 * End-only is the case worth naming: a hop with an end still and no start has
 * nothing to animate *from*, and the backend rejects it with a much vaguer
 * message than we can give here.
 */
export function hopBlocker(
	scene: AiSceneExt,
	segment: AiSceneSegment,
	ctx?: { hopIndex?: number },
): string | null {
	// Local mode has its own single rule, and it has to be checked first or the
	// generic i2v/t2v messages would tell the user to switch modes instead.
	if (scene.mode === "local") {
		if (!segment.startFrameUrl?.trim()) {
			return "Local motion moves the camera over a still, so this segment needs a start still. Pick one, compose one, or switch this scene to text to video.";
		}
		return null;
	}
	const hopIndex = ctx?.hopIndex ?? segment.sortOrder ?? 0;
	const chains = sceneContinuesFromPrev({
		sortOrder: hopIndex,
		startFrameUrl: segment.startFrameUrl,
		chainFromPrev: segment.chainFromPrev,
	});
	const kind = hopMotionKind({
		startUrl: segment.startFrameUrl,
		endUrl: segment.endFrameUrl,
	});
	if (kind === "end-only") {
		if (chains) return null;
		return "This segment has an end still but no start still. Add a start still, or clear the end one.";
	}
	if (
		scene.mode === "i2v" &&
		kind === "t2v" &&
		!segment.startFrameUrl?.trim()
	) {
		if (chains) return null;
		return "Image to video needs a start still. Pick one, compose one, or switch this scene to text to video.";
	}
	if (
		kind === "t2v" &&
		!segment.motionPrompt.trim() &&
		!segment.script?.trim()
	) {
		return "Add a motion prompt (or a script) before generating.";
	}
	return null;
}

function bodyForHop(
	scene: AiSceneExt,
	segment: AiSceneSegment,
	hopIndex: number,
) {
	const speakerAvatarId = segment.speakerAvatarId ?? scene.avatarId;
	const script = segment.script ?? "";
	const avatars = sceneAvatarInputs(scene);
	const avatarVoice =
		avatars.find((a) => a.avatarId === speakerAvatarId)?.voiceId ??
		avatars.find((a) => a.voiceId)?.voiceId;
	let newestClone: string | undefined;
	try {
		const clones = useClonedVoicesStore.getState().voices;
		newestClone = (clones.find((v) => !v.shared) ?? clones[0])?.id;
	} catch {
		newestClone = undefined;
	}
	const voiceId = pickTalkingVoice({
		voiceId: segment.voiceId ?? scene.voiceId,
		avatarVoiceId: avatarVoice,
		newestCloneVoiceId: newestClone,
	});
	const startFrameUrl = requestedStartForHop(
		{
			sortOrder: hopIndex,
			startFrameUrl: segment.startFrameUrl,
			chainFromPrev: segment.chainFromPrev,
		},
		undefined,
	);
	return {
		motionPrompt: segment.motionPrompt ?? "",
		script,
		lines: [
			{
				script,
				startSec: 0,
				...(speakerAvatarId ? { avatarId: speakerAvatarId } : {}),
				...(voiceId ? { voiceId } : {}),
			},
		],
		voiceId,
		...(speakerAvatarId ? { speakerAvatarId } : {}),
		avatars,
		objects: sceneObjectInputs(scene),
		...(scene.layout ? { layout: scene.layout } : {}),
		durationSec: segment.durationSec,
		// Empty string is a clear. Omit start when this hop continues from the
		// previous last frame so expand can wait and infer instead of T2V.
		...(startFrameUrl !== undefined ? { startFrameUrl } : {}),
		// Empty string is a clear: omitting this let regenerate reuse the
		// previous take's end still (and pin Wan to a pose the user removed).
		endFrameUrl: segment.endFrameUrl?.trim() ?? "",
	};
}

async function postJson(
	url: string,
	body: unknown,
	method: "POST" | "PATCH" = "POST",
): Promise<Record<string, unknown>> {
	const res = await fetch(url, {
		method,
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) {
		throw new Error(
			typeof json.error === "string"
				? json.error
				: `Request failed (${res.status})`,
		);
	}
	return json;
}

export interface GenerateHopResult {
	jobId: string | null;
	generationId: string | null;
	/** A local hop is over when this comes back; set when it left no video on its clip. */
	localError?: string;
}

/**
 * A local hop that is drawn. Its video lives in the project and has no address,
 * so the status says it; in a cloud mode the same hop is still to be generated.
 */
export function localHopDrawn(
	scene: Pick<AiSceneExt, "mode">,
	segment: Pick<AiSceneSegment, "status">,
): boolean {
	return scene.mode === "local" && segment.status === "done";
}

/**
 * Generate (or regenerate) one hop and mark it pending.
 *
 * Which endpoint runs depends on what already exists: the first hop of a
 * timeline-only scene starts a generation, a hop the DB has never seen expands
 * one, and a hop with a row behind it re-renders that row as a new version.
 */
async function generateOneHop(opts: {
	sceneId: string;
	clipId: string;
	regenerate?: boolean;
	quality?: SceneQuality;
}): Promise<GenerateHopResult> {
	const scene = readAiRecipes().aiScenes[opts.sceneId];
	if (!scene) throw new Error("Scene not found");
	const index = scene.segments.findIndex((s) => s.clipId === opts.clipId);
	const segment = scene.segments[index];
	if (!segment) throw new Error("Segment not found");

	const blocker = hopBlocker(scene, segment, { hopIndex: index });
	if (blocker) throw new Error(blocker);

	// A local hop never reaches the API: it has no generation, no segment row and
	// no job id, so there is nothing for the caller to poll. Awaiting the render
	// here is what makes that indistinguishable from a finished cloud hop —
	// by the time this returns, the WebM is on the clip.
	if (scene.mode === "local") {
		const local = await import("./ai-scene-local-jobs");
		const drawn = await local.startLocalSceneHopJob(opts.sceneId, opts.clipId);
		return { jobId: null, generationId: null, ...(drawn.ok ? {} : { localError: drawn.error }) };
	}

	// A guest has no account for the generation API: say so before any request
	// (the guest fetch guard would answer it with a bare 401).
	if (!getEditorHost().compute.cloud) {
		throw new Error(
			guestNeedsAccountMessage(
				"Generating a text-to-video or image-to-video AI Scene hop",
				'A local scene (mode "local", with a start still) moves the camera over the still in this browser instead.',
			),
		);
	}

	// Sampler tier from the caller (editor_ai_scene quality); both endpoints
	// parse it with parseSceneQuality. Omitted leaves it to the worker.
	const body = {
		...bodyForHop(scene, segment, index),
		...(opts.quality ? { quality: opts.quality } : {}),
		landsOnClip: true,
	};
	let jobId: string | null = null;
	let generationId = scene.sourceGenerationId ?? null;

	if (!generationId) {
		const json = await postJson("/api/ai-content/generate", {
			...body,
			...(scene.sourceStorylineId
				? { storylineId: scene.sourceStorylineId }
				: {}),
		});
		generationId =
			typeof json.generationId === "string" ? json.generationId : null;
		jobId = typeof json.jobId === "string" ? json.jobId : null;
		patchAiSceneMeta(opts.sceneId, {
			...(generationId ? { sourceGenerationId: generationId } : {}),
			...(typeof json.storylineId === "string"
				? { sourceStorylineId: json.storylineId }
				: {}),
		});
		patchAiSceneSegment(opts.sceneId, opts.clipId, {
			...(typeof json.segmentId === "string"
				? { segmentId: json.segmentId }
				: {}),
			sortOrder: typeof json.sortOrder === "number" ? json.sortOrder : 0,
			...(jobId ? { jobId } : {}),
			status: "pending",
		});
		return { jobId, generationId };
	}

	const op = opts.regenerate || segment.segmentId ? "regenerate" : "expand";
	const json = await postJson(
		`/api/ai-content/generations/${encodeURIComponent(generationId)}`,
		{ ...body, op, sortOrder: index },
		"PATCH",
	);
	jobId = typeof json.jobId === "string" ? json.jobId : null;
	patchAiSceneSegment(opts.sceneId, opts.clipId, {
		...(typeof json.segmentId === "string"
			? { segmentId: json.segmentId }
			: {}),
		sortOrder: index,
		...(jobId ? { jobId } : {}),
		status: "pending",
	});
	return { jobId, generationId };
}

/**
 * Generate (or regenerate) one hop and mark it pending.
 *
 * Which endpoint runs depends on what already exists: the first hop of a
 * timeline-only scene starts a generation, a hop the DB has never seen expands
 * one, and a hop with a row behind it re-renders that row as a new version.
 *
 * Generating hop N starts any earlier unfinished hop first so the chain can
 * wait on last frames instead of greying out Generate.
 */
export async function generateAiSceneHop(opts: {
	sceneId: string;
	clipId: string;
	/** Force a new version even when the hop already has output. */
	regenerate?: boolean;
	/** Sampler tier for this hop and any earlier one it starts first. */
	quality?: SceneQuality;
}): Promise<GenerateHopResult> {
	const scene = readAiRecipes().aiScenes[opts.sceneId];
	if (!scene) throw new Error("Scene not found");
	const index = scene.segments.findIndex((s) => s.clipId === opts.clipId);
	if (index < 0) throw new Error("Segment not found");
	try {
		if (!opts.regenerate) {
			for (let i = 0; i < index; i++) {
				const live = readAiRecipes().aiScenes[opts.sceneId];
				const earlier = live?.segments[i];
				if (!earlier) continue;
				if (earlier.outputUrl || earlier.jobId || earlier.status === "pending" || localHopDrawn(live, earlier)) {
					continue;
				}
				const block = hopBlocker(live, earlier, { hopIndex: i });
				if (block) {
					throw new Error(`Hop ${i + 1} has to be ready first: ${block}`);
				}
				await generateOneHop({
					sceneId: opts.sceneId,
					clipId: earlier.clipId,
					quality: opts.quality,
				});
			}
		}
		return await generateOneHop(opts);
	} finally {
		// Followed from here on, whichever clip is selected and in a page with no inspector: also the
		// earlier hops that started before one was refused.
		void import("./ai-recipe-jobs").then((m) => m.watchAiRecipes());
	}
}

/**
 * Pull the backing generation and land anything that has finished since.
 *
 * Called when a hop's job reports done. It works off `sort_order` rather than
 * the job id so a scene that had several hops in flight catches all of them in
 * one pass.
 */
export function syncAiSceneFromGeneration(sceneId: string): Promise<void> {
	// The scene's inspector and services/ai-recipe-jobs.ts may both see a job end.
	const underWay = syncingScenes.get(sceneId);
	if (underWay) return underWay;
	const sync = syncScene(sceneId).finally(() => syncingScenes.delete(sceneId));
	syncingScenes.set(sceneId, sync);
	return sync;
}

const syncingScenes = new Map<string, Promise<void>>();

/**
 * A part that waits for the one before it: the server starts it when that one is done, so only the
 * scene's generation can name its job. A local part is pending without a job too, while this tab draws it.
 */
export function hopStartsByItself(scene: Pick<AiSceneExt, "mode">, segment: Pick<AiSceneSegment, "status" | "jobId">): boolean {
	return scene.mode !== "local" && segment.status === "pending" && !segment.jobId;
}

async function syncScene(sceneId: string): Promise<void> {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene?.sourceGenerationId) return;

	const res = await fetch(
		`/api/ai-content/generations/${encodeURIComponent(scene.sourceGenerationId)}`,
		{ credentials: "include" },
	);
	if (!res.ok) return;
	const json = (await res.json()) as { segments?: GenerationSegmentRow[] };
	const rows = currentRows(json.segments ?? []);
	const bySort = new Map(rows.map((row) => [row.sort_order, row]));

	for (let index = 0; index < scene.segments.length; index++) {
		const segment = scene.segments[index];
		const row = bySort.get(segment.sortOrder ?? index);
		if (!row) continue;

		if (row.status === "failed") {
			// While its job is followed the job says how it ended: it may be about to run once more, or
			// was only cancelled (services/ai-recipe-jobs.ts).
			if (hopStartsByItself(scene, segment)) patchAiSceneSegment(sceneId, segment.clipId, { status: "error" });
			continue;
		}
		if (!row.output_url) {
			// It has started since: its job is followed from here on.
			if (row.job_id && hopStartsByItself(scene, segment)) patchAiSceneSegment(sceneId, segment.clipId, { jobId: row.job_id });
			continue;
		}
		if (row.output_url === segment.outputUrl) continue;

		await landHopMedia({
			sceneId,
			clipId: segment.clipId,
			url: row.output_url,
			lastFrameUrl: row.last_frame_url,
			segmentId: row.id,
		});
		patchAiSceneSegment(sceneId, segment.clipId, {
			outputUrl: row.output_url,
			...(row.last_frame_url ? { lastFrameUrl: row.last_frame_url } : {}),
		});
		if (row.duration_sec && row.duration_sec > 0) {
			setAiSceneHopDuration(sceneId, segment.clipId, row.duration_sec);
		}
	}
}
