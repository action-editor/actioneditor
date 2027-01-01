"use client";

/**
 * ai-scene-actions.ts — the one set of mutations behind AI Scenes and AI Images.
 *
 * The inspector and the `editor_ai_scene` / `editor_ai_image` MCP ops both call
 * these, so an agent and a person editing the same scene cannot end up with
 * different rules for what "add a hop" or "change this hop's length" means.
 *
 * Timing arithmetic lives in `lib/ai-scene/group.ts` and stays pure; this module
 * is the part that touches the project store and the recipe blob.
 */

import type { MediaItem, Track } from "@actioneditor/core";
import { contentRowInsertIndex, isPictureTrackType } from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import {
	appendHop,
	chainedStartStill,
	findSceneForClip,
	groupSpan,
	type HopTiming,
	MIN_HOP_SEC,
	maxHopSec,
	moveGroup,
	moveGroupTo,
	packHops,
	removeHop,
	reorderHops,
	sceneHopMaxSec,
	setHopDuration,
} from "@/lib/ai-scene/group";
import { parseSceneLines, spokenLines } from "@/lib/ai-content/storyboard";
import { NON_MEDIA_TRACK_TYPES, trackFreeOver } from "@/lib/media/drop-plan";
import { getEditorHost } from "@/packages/editor-host";
import type { LocalMotionSettings } from "@/lib/ai-scene/local-motion";
import type {
	AiImageExt,
	AiSceneExt,
	AiSceneSegment,
	TalkingPortraitExt,
	VoiceoverExt,
} from "@/lib/editor/extensions";
import { useTimelineStore } from "../stores/timeline-store";
import { useUIStore } from "../stores/ui-store";
import {
	patchAiScene,
	readAiRecipes,
	updateAiRecipes,
	writeAiImage,
	writeAiScene,
	writeTalkingPortrait,
	writeVoiceover,
} from "../editor/ai-scene-ext";
import { useProjectStore } from "../stores/project-store";

export type {
	AiSceneExt,
	AiSceneSegment,
	AiImageExt,
	TalkingPortraitExt,
	VoiceoverExt,
};

/** Length a fresh hop is drawn at before anything has been generated. */
export const DEFAULT_HOP_SEC = 5;

// ─── Timeline plumbing ───────────────────────────────────────────────────────

function store() {
	return useProjectStore.getState();
}

/**
 * The row a new clip lands on: the one asked for, else the row of its kind with
 * the most footage, else a new one. A row that already shows something over
 * `span` is passed over (two clips on one row at once, one hiding the other),
 * and so is a picture row behind one that does. A row that is not in the
 * project, or never holds media (a title row), counts as none asked for: a
 * model makes a name up, and the add failed on it.
 */
export async function resolveTrackForScene(
	explicitTrackId?: string,
	type: Track["type"] = "video",
	span: { start: number; duration: number } = { start: 0, duration: 0 },
): Promise<string> {
	const rows = store().project.timeline.tracks;
	const free = (t: Track) => trackFreeOver(t, span.start, span.duration);
	const asked = rows.find((t) => t.id === explicitTrackId && !NON_MEDIA_TRACK_TYPES.has(t.type));
	if (asked && free(asked)) return asked.id;
	const hidden = (index: number) =>
		isPictureTrackType(type) &&
		rows.slice(0, index).some((t) => isPictureTrackType(t.type) && !free(t));
	const tracks = rows.filter((t, i) => t.type === type && free(t) && !hidden(i));
	const footage = (t: (typeof tracks)[number]) =>
		(t.clips ?? []).reduce((sum, c) => sum + (c.duration || 0), 0);
	const withFootage = [...tracks]
		.filter((t) => footage(t) > 0)
		.sort((a, b) => footage(b) - footage(a));
	if (withFootage[0]) return withFootage[0].id;
	if (tracks[0]) return tracks[0].id;

	const before = new Set(store().project.timeline.tracks.map((t) => t.id));
	// A new picture row goes in front of the footage already there, or the
	// scene is generated behind it; with no footage it is appended, behind the
	// titles. Audio is appended.
	const res = await store().addTrack(
		type,
		contentRowInsertIndex(store().project.timeline.tracks, type),
	);
	if (!res.success) throw new Error(`Could not add a ${type} track`);
	const created = store().project.timeline.tracks.find(
		(t) => !before.has(t.id),
	);
	if (!created) throw new Error(`Could not find the new ${type} track`);
	return created.id;
}

function placeholderMedia(
	name: string,
	kind: "video" | "image" | "audio",
	thumbnailUrl?: string | null,
): MediaItem {
	return {
		id: uuidv4(),
		name,
		type: kind,
		fileHandle: null,
		blob: null,
		metadata: {
			duration: 0,
			width: 0,
			height: 0,
			frameRate: kind === "video" ? 16 : 0,
			codec: "",
			sampleRate: 0,
			channels: 0,
			fileSize: 0,
		},
		thumbnailUrl: thumbnailUrl ?? null,
		waveformData: null,
		isPlaceholder: true,
		isPending: true,
	} as MediaItem;
}

/**
 * Put a pending block on `trackId` at `startTime`.
 *
 * The block is what makes a queued render visible: a hop can sit in Comfy for
 * minutes, and without it the lane looks like the click did nothing.
 */
async function addPendingClip(opts: {
	trackId: string;
	startTime: number;
	durationSec: number;
	kind: "video" | "image" | "audio";
	name: string;
	thumbnailUrl?: string | null;
}): Promise<{ clipId: string; mediaId: string }> {
	const media = placeholderMedia(opts.name, opts.kind, opts.thumbnailUrl);
	store().addPlaceholderMedia(media);

	const track = store().project.timeline.tracks.find(
		(t) => t.id === opts.trackId,
	);
	const before = new Set((track?.clips ?? []).map((c) => c.id));
	const res = await store().addClip(opts.trackId, media.id, opts.startTime);
	if (!res.success) throw new Error("Could not add the clip");
	const after = store().project.timeline.tracks.find(
		(t) => t.id === opts.trackId,
	);
	const created = (after?.clips ?? []).find((c) => !before.has(c.id));
	if (!created) throw new Error("Clip not found after add");

	setClipTiming(created.id, opts.startTime, opts.durationSec);
	return { clipId: created.id, mediaId: media.id };
}

/**
 * Remember where a media item's bytes came from.
 *
 * A reopened project rehydrates blobs from this URL, so a generated hop that
 * never records it comes back as an empty clip.
 */
function rememberSourceUrl(mediaId: string, url: string): void {
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			mediaLibrary: {
				...state.project.mediaLibrary,
				items: state.project.mediaLibrary.items.map((item) =>
					item.id === mediaId ? { ...item, originalUrl: url } : item,
				),
			},
		},
	}));
}

/** Write start/duration onto one clip without going through an undoable action. */
export function setClipTiming(
	clipId: string,
	startTime: number,
	duration: number,
): void {
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((track) => ({
					...track,
					clips: track.clips.map((clip) =>
						clip.id === clipId
							? {
									...clip,
									startTime,
									duration,
									outPoint: (clip.inPoint ?? 0) + duration,
								}
							: clip,
					),
				})),
			},
			modifiedAt: Date.now(),
		},
	}));
}

/** Apply a whole group's recomputed timings in one commit. */
export function applyHopTimings(hops: HopTiming[]): void {
	if (hops.length === 0) return;
	const byId = new Map(hops.map((hop) => [hop.clipId, hop]));
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((track) => ({
					...track,
					clips: track.clips.map((clip) => {
						const hop = byId.get(clip.id);
						if (!hop) return clip;
						return {
							...clip,
							startTime: hop.startTime,
							duration: hop.duration,
							outPoint: (clip.inPoint ?? 0) + hop.duration,
						};
					}),
				})),
			},
			modifiedAt: Date.now(),
		},
	}));
}

/** Current on-timeline timings of a scene's hops, in recipe order. */
export function sceneHopTimings(scene: AiSceneExt): HopTiming[] {
	const clips = new Map(
		store()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.map((c) => [c.id, c]),
	);
	const timings: HopTiming[] = [];
	for (const clipId of scene.clipIds) {
		const clip = clips.get(clipId);
		if (!clip) continue;
		timings.push({
			clipId,
			startTime: clip.startTime,
			duration: clip.duration,
		});
	}
	return timings;
}

/** The track a scene's first hop sits on, or null when its clips are gone. */
export function sceneTrackId(scene: AiSceneExt): string | null {
	for (const track of store().project.timeline.tracks) {
		if (track.clips.some((c) => scene.clipIds.includes(c.id))) return track.id;
	}
	return null;
}

// ─── Scene lifecycle ─────────────────────────────────────────────────────────

export interface CreateSceneOpts {
	trackId?: string;
	startTime: number;
	mode: AiSceneExt["mode"];
	localMotion?: LocalMotionSettings;
	durationSec?: number;
	motionPrompt?: string;
	script?: string;
	voiceId?: string;
	avatarId?: string;
	speakerAvatarId?: string;
	startFrameUrl?: string;
	endFrameUrl?: string;
	selectedAvatars?: Record<string, string>;
	selectedObjects?: Record<string, string>;
	layout?: "shared_scene" | "alternate";
	sourceGenerationId?: string;
	sourceStorylineId?: string;
	sourceOutputId?: string;
}

/**
 * Start a one-hop scene at `startTime`.
 *
 * Even a single take is wrapped in a scene: that is what lets the group-end `+`
 * and the inspector's **Add segment** attach more hops later, and what keeps the
 * prompt, stills and narration around to regenerate from.
 */
export async function createAiScene(
	opts: CreateSceneOpts,
): Promise<{ sceneId: string; clipId: string; trackId: string }> {
	const durationSec = clampHopSec(
		opts.durationSec ?? DEFAULT_HOP_SEC,
		sceneHopMaxSec({ mode: opts.mode, localMotion: opts.localMotion }),
	);
	const start = Math.max(0, opts.startTime);
	const trackId = await resolveTrackForScene(opts.trackId, "video", { start, duration: durationSec });
	const { clipId } = await addPendingClip({
		trackId,
		startTime: start,
		durationSec,
		kind: "video",
		name: `ai-scene-${Date.now()}.mp4`,
		thumbnailUrl: opts.startFrameUrl ?? null,
	});

	const sceneId = `scene-${uuidv4()}`;
	const scene: AiSceneExt = {
		id: sceneId,
		mode: opts.mode,
		...(opts.localMotion ? { localMotion: opts.localMotion } : {}),
		...(opts.avatarId ? { avatarId: opts.avatarId } : {}),
		...(opts.voiceId ? { voiceId: opts.voiceId } : {}),
		...(opts.selectedAvatars ? { selectedAvatars: opts.selectedAvatars } : {}),
		...(opts.selectedObjects ? { selectedObjects: opts.selectedObjects } : {}),
		...(opts.layout ? { layout: opts.layout } : {}),
		...(opts.sourceGenerationId
			? { sourceGenerationId: opts.sourceGenerationId }
			: {}),
		...(opts.sourceStorylineId
			? { sourceStorylineId: opts.sourceStorylineId }
			: {}),
		...(opts.sourceOutputId ? { sourceOutputId: opts.sourceOutputId } : {}),
		clipIds: [clipId],
		segments: [
			{
				clipId,
				motionPrompt: opts.motionPrompt ?? "",
				...(opts.script ? { script: opts.script } : {}),
				...(opts.voiceId ? { voiceId: opts.voiceId } : {}),
				...(opts.speakerAvatarId
					? { speakerAvatarId: opts.speakerAvatarId }
					: {}),
				...(opts.startFrameUrl ? { startFrameUrl: opts.startFrameUrl } : {}),
				...(opts.endFrameUrl ? { endFrameUrl: opts.endFrameUrl } : {}),
				durationSec,
				sortOrder: 0,
				status: "idle",
			},
		],
	};
	writeAiScene(sceneId, scene);
	return { sceneId, clipId, trackId };
}

export function clampHopSec(sec: unknown, maxSec?: number): number {
	const max = maxSec ?? maxHopSec();
	const value = Number(sec);
	if (!Number.isFinite(value)) return Math.min(DEFAULT_HOP_SEC, max);
	return Math.min(max, Math.max(MIN_HOP_SEC, Math.round(value * 10) / 10));
}

/**
 * Add a hop to `sceneId`. Omitting `index` appends; passing `index` inserts
 * there and chains the start still from the hop before that slot.
 *
 * The chain is what makes two hops read as one shot; without it hop N+1 restarts
 * from whatever still the user last picked and the cut jumps.
 */
export async function addAiSceneHop(
	sceneId: string,
	opts?: {
		durationSec?: number;
		motionPrompt?: string;
		script?: string;
		voiceId?: string;
		speakerAvatarId?: string;
		startFrameUrl?: string;
		endFrameUrl?: string;
		/** Position in the run; appended when omitted. */
		index?: number;
	},
): Promise<{ clipId: string }> {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene) throw new Error("Scene not found");
	const trackId = sceneTrackId(scene);
	if (!trackId) throw new Error("This scene has no clips on the timeline");

	const timings = sceneHopTimings(scene);
	const span = groupSpan(timings);
	const durationSec = clampHopSec(
		opts?.durationSec ?? DEFAULT_HOP_SEC,
		sceneHopMaxSec(scene),
	);
	const at =
		typeof opts?.index === "number"
			? Math.max(0, Math.min(scene.segments.length, opts.index))
			: scene.segments.length;
	const previous = at > 0 ? scene.segments[at - 1] : undefined;
	// Local hops animate a still too, so they chain the same way i2v does.
	const startFrameUrl =
		opts?.startFrameUrl ??
		(scene.mode === "t2v" || !previous
			? undefined
			: chainedStartStill(previous));

	const { clipId } = await addPendingClip({
		trackId,
		startTime: span ? span.end : 0,
		durationSec,
		kind: "video",
		name: `ai-scene-${Date.now()}.mp4`,
		thumbnailUrl: startFrameUrl ?? null,
	});

	const segment: AiSceneSegment = {
		clipId,
		motionPrompt: opts?.motionPrompt ?? previous?.motionPrompt ?? "",
		...(opts?.script ? { script: opts.script } : {}),
		...((opts?.voiceId ?? scene.voiceId)
			? { voiceId: opts?.voiceId ?? scene.voiceId }
			: {}),
		...(opts?.speakerAvatarId ? { speakerAvatarId: opts.speakerAvatarId } : {}),
		...(startFrameUrl ? { startFrameUrl } : {}),
		...(opts?.endFrameUrl ? { endFrameUrl: opts.endFrameUrl } : {}),
		durationSec,
		status: "idle",
	};

	patchAiScene(sceneId, (current) => {
		const segments = [...current.segments];
		segments.splice(at, 0, segment);
		const clipIds = [...current.clipIds];
		clipIds.splice(at, 0, clipId);
		return {
			...current,
			clipIds,
			segments: segments.map((s, i) => ({ ...s, sortOrder: i })),
		};
	});

	// Inserting in the middle leaves the new block overlapping its neighbour, so
	// repack before anyone sees it.
	const scene2 = readAiRecipes().aiScenes[sceneId];
	if (scene2)
		applyHopTimings(packHops(sceneHopTimings(scene2), span?.start ?? 0));

	return { clipId };
}

/** Delete one hop's clip and close the gap. Deletes the scene when it empties. */
export async function removeAiSceneHop(
	sceneId: string,
	clipId: string,
): Promise<void> {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene) return;
	const start = groupSpan(sceneHopTimings(scene))?.start ?? 0;
	const remaining = removeHop(sceneHopTimings(scene), clipId);

	await store().removeClip(clipId);

	const clipIds = scene.clipIds.filter((id) => id !== clipId);
	if (clipIds.length === 0) {
		writeAiScene(sceneId, null);
		return;
	}
	writeAiScene(sceneId, {
		...scene,
		clipIds,
		segments: scene.segments
			.filter((s) => s.clipId !== clipId)
			.map((s, i) => ({ ...s, sortOrder: i })),
	});
	applyHopTimings(packHops(remaining, start));
}

/** Delete the scene and every clip in it. */
export async function deleteAiScene(sceneId: string): Promise<void> {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene) return;
	for (const clipId of scene.clipIds) {
		await store().removeClip(clipId);
	}
	writeAiScene(sceneId, null);
}

/**
 * Set a hop's length from the inspector, rippling the hops after it.
 *
 * The recipe and the clip carry the same number on purpose — the inspector field
 * and the timeline trim handle are two views of one value, not two copies.
 */
export function setAiSceneHopDuration(
	sceneId: string,
	clipId: string,
	durationSec: number,
	backend?: string | null,
): void {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene) return;
	// The cap comes from the scene, so a local hop is bounded by its frame budget
	// rather than by Wan's.
	const maxSec = sceneHopMaxSec(scene, backend);
	const clamped = clampHopSec(durationSec, maxSec);
	applyHopTimings(
		setHopDuration(sceneHopTimings(scene), clipId, clamped, { maxSec }),
	);
	patchAiScene(sceneId, (current) => ({
		...current,
		segments: current.segments.map((s) =>
			s.clipId === clipId ? { ...s, durationSec: clamped } : s,
		),
	}));
}

/**
 * Trim from the timeline: same ripple, and the recipe follows.
 *
 * Called by the timeline's right-edge trim so a drag and a typed duration end up
 * in exactly the same place.
 */
export function syncHopDurationFromTimeline(
	sceneId: string,
	clipId: string,
	durationSec: number,
): void {
	setAiSceneHopDuration(sceneId, clipId, durationSec);
}

/** Slide a whole scene by `deltaSec`, keeping its hops packed. */
export function moveAiSceneBy(sceneId: string, deltaSec: number): void {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene) return;
	applyHopTimings(moveGroup(sceneHopTimings(scene), deltaSec));
}

/** Move a scene so its first hop starts at `startTime`. */
export function moveAiSceneTo(sceneId: string, startTime: number): void {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene) return;
	applyHopTimings(moveGroupTo(sceneHopTimings(scene), startTime));
}

/** Reorder hops and repack. `clipIds` is the new play order. */
export function reorderAiSceneHops(sceneId: string, clipIds: string[]): void {
	const scene = readAiRecipes().aiScenes[sceneId];
	if (!scene) return;
	applyHopTimings(reorderHops(sceneHopTimings(scene), clipIds));
	patchAiScene(sceneId, (current) => {
		const bySegment = new Map(current.segments.map((s) => [s.clipId, s]));
		const ordered = clipIds
			.map((id) => bySegment.get(id))
			.filter((s): s is AiSceneSegment => Boolean(s));
		for (const s of current.segments) {
			if (!clipIds.includes(s.clipId)) ordered.push(s);
		}
		return {
			...current,
			clipIds: ordered.map((s) => s.clipId),
			segments: ordered.map((s, i) => ({ ...s, sortOrder: i })),
		};
	});
}

/** Patch one hop's recipe fields without touching the timeline. */
export function patchAiSceneSegment(
	sceneId: string,
	clipId: string,
	patch: Partial<AiSceneSegment>,
): void {
	patchAiScene(sceneId, (scene) => ({
		...scene,
		segments: scene.segments.map((s) =>
			s.clipId === clipId ? { ...s, ...patch } : s,
		),
	}));
}

/** Patch scene-level recipe fields (mode, avatars, objects, layout, voice). */
export function patchAiSceneMeta(
	sceneId: string,
	patch: Partial<Omit<AiSceneExt, "id" | "clipIds" | "segments">>,
): void {
	patchAiScene(sceneId, (scene) => ({ ...scene, ...patch }));
}

// ─── Landing generated media ─────────────────────────────────────────────────

/**
 * Put finished bytes on a hop's pending block and snap the clip to the media's
 * real length.
 *
 * Neither renderer returns exactly the requested duration — Comfy rarely does,
 * and a local hop is a whole number of frames — and a clip left at the requested
 * figure either repeats its last frame or cuts the tail off. So the actual length
 * wins and the rest of the group ripples behind it, which is why the cap is
 * lifted here: this is measurement, not a request.
 */
async function landHopBytes(opts: {
	sceneId: string;
	clipId: string;
	blob: Blob;
	name: string;
	/** Where the bytes came from, when they came from somewhere fetchable. */
	sourceUrl?: string;
	patch?: Partial<AiSceneSegment>;
}): Promise<void> {
	const scene = readAiRecipes().aiScenes[opts.sceneId];
	if (!scene) return;
	const clip = store()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === opts.clipId);
	if (!clip) return;

	await store().replacePlaceholderMedia(clip.mediaId, opts.blob, opts.name);
	if (opts.sourceUrl) rememberSourceUrl(clip.mediaId, opts.sourceUrl);

	const media = store().getMediaItem(clip.mediaId);
	const actual = media?.metadata?.duration;
	const durationSec =
		typeof actual === "number" && actual > 0
			? Math.round(actual * 10) / 10
			: null;

	patchAiSceneSegment(opts.sceneId, opts.clipId, {
		status: "done",
		jobId: undefined,
		...opts.patch,
		...(durationSec ? { durationSec } : {}),
	});

	if (durationSec) {
		const updated = readAiRecipes().aiScenes[opts.sceneId];
		if (updated) {
			applyHopTimings(
				setHopDuration(sceneHopTimings(updated), opts.clipId, durationSec, {
					maxSec: Number.POSITIVE_INFINITY,
				}),
			);
		}
	}
}

/** Land a hop rendered on the cloud worker, fetching its MP4 first. */
export async function landHopMedia(opts: {
	sceneId: string;
	clipId: string;
	url: string;
	lastFrameUrl?: string | null;
	segmentId?: string;
}): Promise<void> {
	const res = await fetch(opts.url, { credentials: "omit" });
	if (!res.ok)
		throw new Error(`Could not fetch the generated clip (${res.status})`);
	await landHopBytes({
		sceneId: opts.sceneId,
		clipId: opts.clipId,
		blob: await res.blob(),
		name: `ai-hop-${Date.now()}.mp4`,
		sourceUrl: opts.url,
		patch: {
			...(opts.lastFrameUrl ? { lastFrameUrl: opts.lastFrameUrl } : {}),
			...(opts.segmentId ? { segmentId: opts.segmentId } : {}),
		},
	});
}

/**
 * Land a hop rendered in this tab by the local motion path.
 *
 * There is no URL to remember and no last frame to stamp: the bytes exist only
 * here until the project is saved, and the next hop chains from the same still
 * this one animated rather than from a frame the worker handed back.
 */
export async function landHopBlob(opts: {
	sceneId: string;
	clipId: string;
	blob: Blob;
	localRenderMode: "diffusion" | "geometric";
}): Promise<void> {
	await landHopBytes({
		sceneId: opts.sceneId,
		clipId: opts.clipId,
		blob: opts.blob,
		name: `ai-hop-local-${Date.now()}.webm`,
		patch: { localRenderMode: opts.localRenderMode },
	});
}

// ─── Importing generation history ────────────────────────────────────────────

export interface ImportedHop {
	url: string;
	durationSec?: number | null;
	motionPrompt?: string | null;
	script?: string | null;
	voiceId?: string | null;
	speakerAvatarId?: string | null;
	startFrameUrl?: string | null;
	endFrameUrl?: string | null;
	lastFrameUrl?: string | null;
	segmentId?: string | null;
	sortOrder?: number | null;
}

/**
 * Place already-rendered hops as a linked scene.
 *
 * Used by **Use existing…** for a past hop, a whole generation, and a joined
 * output's `clipUrls`. All three land as a scene rather than bare clips, because
 * a bare clip cannot grow a second hop or be regenerated later.
 */
export async function importAiSceneFromHops(opts: {
	hops: ImportedHop[];
	trackId?: string;
	startTime: number;
	mode?: AiSceneExt["mode"];
	avatarId?: string;
	voiceId?: string;
	selectedAvatars?: Record<string, string>;
	selectedObjects?: Record<string, string>;
	layout?: "shared_scene" | "alternate";
	sourceGenerationId?: string;
	sourceStorylineId?: string;
	sourceOutputId?: string;
}): Promise<{ sceneId: string; clipIds: string[] }> {
	if (opts.hops.length === 0) throw new Error("Nothing to import");
	let cursor = Math.max(0, opts.startTime);
	const lengthOf = (hop: ImportedHop) => clampHopSec(hop.durationSec ?? DEFAULT_HOP_SEC);
	const trackId = await resolveTrackForScene(opts.trackId, "video", {
		start: cursor,
		duration: opts.hops.reduce((sum, hop) => sum + lengthOf(hop), 0),
	});

	const sceneId = `scene-${uuidv4()}`;
	const clipIds: string[] = [];
	const segments: AiSceneSegment[] = [];

	for (const hop of opts.hops) {
		const duration = lengthOf(hop);
		const hopName = `ai-hop-${Date.now()}-${clipIds.length}.mp4`;
		const { clipId, mediaId } = await addPendingClip({
			trackId,
			startTime: cursor,
			durationSec: duration,
			kind: "video",
			name: hopName,
			thumbnailUrl:
				hop.startFrameUrl ?? hop.endFrameUrl ?? hop.lastFrameUrl ?? null,
		});
		rememberSourceUrl(mediaId, hop.url);
		try {
			// A guest's storyline clip is kept in this browser (`local://`, local-storylines.ts).
			const { blobOfMediaUrl } = await import("./local-storylines");
			const blob = await blobOfMediaUrl(hop.url);
			if (blob.size > 0) {
				await store().replacePlaceholderMedia(mediaId, blob, hopName);
			}
		} catch {
			// Placeholder + originalUrl is enough; a reopen rehydrates from the URL.
		}
		clipIds.push(clipId);
		segments.push({
			clipId,
			motionPrompt: hop.motionPrompt ?? "",
			...(hop.script ? { script: hop.script } : {}),
			...(hop.voiceId ? { voiceId: hop.voiceId } : {}),
			...(hop.speakerAvatarId ? { speakerAvatarId: hop.speakerAvatarId } : {}),
			...(hop.startFrameUrl ? { startFrameUrl: hop.startFrameUrl } : {}),
			...(hop.endFrameUrl ? { endFrameUrl: hop.endFrameUrl } : {}),
			...(hop.lastFrameUrl ? { lastFrameUrl: hop.lastFrameUrl } : {}),
			...(hop.segmentId ? { segmentId: hop.segmentId } : {}),
			durationSec: duration,
			sortOrder: segments.length,
			status: "done",
		});
		cursor = Math.round((cursor + duration) * 1000) / 1000;
	}

	if (clipIds.length === 0)
		throw new Error("None of those clips could be placed");

	const firstStart = segments[0]?.startFrameUrl;
	writeAiScene(sceneId, {
		id: sceneId,
		// A guest's scenes move on this device: no worker renders them.
		mode: opts.mode ?? (!getEditorHost().compute.cloud ? "local" : firstStart ? "i2v" : "t2v"),
		...(opts.avatarId ? { avatarId: opts.avatarId } : {}),
		...(opts.voiceId ? { voiceId: opts.voiceId } : {}),
		...(opts.selectedAvatars ? { selectedAvatars: opts.selectedAvatars } : {}),
		...(opts.selectedObjects ? { selectedObjects: opts.selectedObjects } : {}),
		...(opts.layout ? { layout: opts.layout } : {}),
		...(opts.sourceGenerationId
			? { sourceGenerationId: opts.sourceGenerationId }
			: {}),
		...(opts.sourceStorylineId
			? { sourceStorylineId: opts.sourceStorylineId }
			: {}),
		...(opts.sourceOutputId ? { sourceOutputId: opts.sourceOutputId } : {}),
		clipIds,
		segments,
	});

	// Real media durations differ from the recipe's figures, so pack once the
	// clips are in rather than trusting the cursor arithmetic above.
	const scene = readAiRecipes().aiScenes[sceneId];
	if (scene)
		applyHopTimings(
			packHops(sceneHopTimings(scene), Math.max(0, opts.startTime)),
		);

	return { sceneId, clipIds };
}

export function hopFromStorylineScene(scene: {
	outputUrl?: string | null;
	durationSec?: number | null;
	motionPrompt?: string | null;
	lines?: Array<{
		script?: string;
		voiceId?: string;
		avatarId?: string;
		startSec?: number;
	}> | null;
	startFrameUrl?: string | null;
	endFrameUrl?: string | null;
	lastFrameUrl?: string | null;
	currentSegmentId?: string | null;
	sortOrder?: number | null;
}): ImportedHop | null {
	const url = scene.outputUrl;
	if (typeof url !== "string" || !url) return null;
	const line = spokenLines(parseSceneLines(scene.lines))[0];
	return {
		url,
		durationSec: scene.durationSec,
		motionPrompt: scene.motionPrompt,
		script: line?.script,
		voiceId: line?.voiceId,
		speakerAvatarId: line?.avatarId,
		startFrameUrl: scene.startFrameUrl,
		endFrameUrl: scene.endFrameUrl,
		lastFrameUrl: scene.lastFrameUrl,
		segmentId: scene.currentSegmentId,
		sortOrder: scene.sortOrder,
	};
}

function defaultPlaceStart(trackId?: string): number {
	const tracks = store().project.timeline.tracks;
	const track = trackId
		? tracks.find((t) => t.id === trackId)
		: (tracks.find((t) => t.type === "video") ?? tracks[0]);
	if (!track || track.clips.length === 0) return 0;
	return Math.max(...track.clips.map((c) => c.startTime + c.duration));
}

/**
 * Place finished hops as one AI Scene so the inspector can show the recipe,
 * regenerate a hop, and insert more in between.
 */
export async function placeAiHopsOnTimeline(opts: {
	hops: ImportedHop[];
	trackId?: string;
	startTime?: number;
	mode?: AiSceneExt["mode"];
	avatarId?: string;
	voiceId?: string;
	selectedAvatars?: Record<string, string>;
	selectedObjects?: Record<string, string>;
	layout?: "shared_scene" | "alternate";
	sourceGenerationId?: string;
	sourceStorylineId?: string;
	sourceOutputId?: string;
	select?: boolean;
}): Promise<{ sceneId: string; clipIds: string[] }> {
	const startTime =
		typeof opts.startTime === "number"
			? opts.startTime
			: defaultPlaceStart(opts.trackId);
	const result = await importAiSceneFromHops({ ...opts, startTime });
	if (opts.select !== false && result.clipIds[0]) {
		useUIStore.getState().select({ type: "clip", id: result.clipIds[0] });
		useTimelineStore.getState().revealTime(startTime);
	}
	return result;
}

/**
 * Wrap an ordinary video clip that is already on the timeline in a scene.
 *
 * The **Convert to AI Scene** path: the MP4 stays where it is and gains an empty
 * recipe the user can fill in and regenerate from.
 */
export function convertClipToAiScene(
	clipId: string,
	opts?: {
		mode?: AiSceneExt["mode"];
		motionPrompt?: string;
		startFrameUrl?: string;
	},
): string | null {
	const existing = findSceneForClip(readAiRecipes().aiScenes, clipId);
	if (existing) return existing.sceneId;
	const clip = store()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (!clip) return null;

	const sceneId = `scene-${uuidv4()}`;
	writeAiScene(sceneId, {
		id: sceneId,
		mode: opts?.mode ?? (opts?.startFrameUrl ? "i2v" : "t2v"),
		clipIds: [clipId],
		segments: [
			{
				clipId,
				motionPrompt: opts?.motionPrompt ?? "",
				...(opts?.startFrameUrl ? { startFrameUrl: opts.startFrameUrl } : {}),
				durationSec: clip.duration,
				sortOrder: 0,
				status: "idle",
			},
		],
	});
	return sceneId;
}

// ─── AI Images ───────────────────────────────────────────────────────────────

/** Start a pending image clip plus its recipe. */
export async function createAiImage(opts: {
	trackId?: string;
	startTime: number;
	durationSec?: number;
	recipe: AiImageExt;
}): Promise<{ clipId: string; trackId: string }> {
	const durationSec = Math.max(
		MIN_HOP_SEC,
		opts.durationSec ?? DEFAULT_HOP_SEC,
	);
	const start = Math.max(0, opts.startTime);
	const trackId = await resolveTrackForScene(opts.trackId, "image", { start, duration: durationSec });
	const { clipId } = await addPendingClip({
		trackId,
		startTime: start,
		durationSec,
		kind: "image",
		name: `ai-image-${Date.now()}.png`,
		thumbnailUrl: opts.recipe.initImageUrl ?? null,
	});
	writeAiImage(clipId, opts.recipe);
	return { clipId, trackId };
}

/** Patch an image recipe in place. */
export function patchAiImage(clipId: string, patch: Partial<AiImageExt>): void {
	updateAiRecipes((draft) => {
		const current = draft.aiImages[clipId];
		if (current) draft.aiImages[clipId] = { ...current, ...patch };
	});
}

/**
 * Swap a finished still into an image clip, keeping the recipe.
 *
 * Keeping the recipe is the point: replacing the pixels is a regeneration, not a
 * new image, and the next regeneration needs the same prompt and references.
 */
export function landAiImageMedia(opts: {
	clipId: string;
	url: string;
}): Promise<void> {
	// The clip's inspector and services/ai-recipe-jobs.ts may both see the job end.
	const key = `${opts.clipId} ${opts.url}`;
	const underWay = landingImages.get(key);
	if (underWay) return underWay;
	const landing = landImageFrom(opts).finally(() => landingImages.delete(key));
	landingImages.set(key, landing);
	return landing;
}

const landingImages = new Map<string, Promise<void>>();

async function landImageFrom(opts: { clipId: string; url: string }): Promise<void> {
	const clipNow = () =>
		store()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.find((c) => c.id === opts.clipId);
	const before = clipNow();
	if (!before) return;
	const media = store().getMediaItem(before.mediaId);
	if (!media?.isPlaceholder && media?.originalUrl === opts.url) {
		patchAiImage(opts.clipId, { status: "done", jobId: undefined });
		return;
	}
	const res = await fetch(opts.url, { credentials: "omit" });
	if (!res.ok)
		throw new Error(`Could not fetch the generated image (${res.status})`);
	const blob = await res.blob();
	// The clip may have been deleted, or another project opened, while the picture was fetched.
	const clip = clipNow();
	if (!clip) return;
	await store().replacePlaceholderMedia(
		clip.mediaId,
		blob,
		`ai-image-${Date.now()}.png`,
	);
	rememberSourceUrl(clip.mediaId, opts.url);
	patchAiImage(opts.clipId, { status: "done", jobId: undefined });
}

/**
 * A still made on the person's own compute (Inspector "Run on"): already in hand, with no address
 * of ours to remember as its source.
 */
export async function landAiImageBlob(opts: {
	clipId: string;
	blob: Blob;
}): Promise<void> {
	const clip = store()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === opts.clipId);
	if (!clip) return;
	await store().replacePlaceholderMedia(
		clip.mediaId,
		opts.blob,
		`ai-image-${Date.now()}.png`,
	);
	patchAiImage(opts.clipId, { status: "done", jobId: undefined });
}

/**
 * How long the still is held on the timeline.
 *
 * An image has no group to ripple, so this is a plain resize — but it goes
 * through the same recipe/clip pairing as a hop's duration so the inspector
 * field and the trim handle stay one value.
 */
export function setAiImageDuration(clipId: string, durationSec: number): void {
	const clip = store()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (!clip) return;
	const seconds = Math.max(
		MIN_HOP_SEC,
		Math.round(Number(durationSec) * 10) / 10,
	);
	if (!Number.isFinite(seconds)) return;
	setClipTiming(clipId, clip.startTime, seconds);
}

/** Delete an image clip and its recipe. */
export async function deleteAiImage(clipId: string): Promise<void> {
	await store().removeClip(clipId);
	writeAiImage(clipId, null);
}

// ─── Talking portraits ───────────────────────────────────────────────────────

/**
 * Length a talking portrait is drawn at before it has been generated. The real
 * length is the narration's, which nothing knows until Kokoro has spoken it.
 */
export const DEFAULT_TALKING_PORTRAIT_SEC = 6;

export const DEFAULT_TALKING_PORTRAIT: TalkingPortraitExt = {
	script: "",
	voiceId: "af_heart",
	speed: 1,
	quality: "preview",
	fps: 12,
	status: "idle",
};

/** Start a pending talking-portrait clip plus its recipe. */
export async function createTalkingPortrait(opts: {
	trackId?: string;
	startTime: number;
	durationSec?: number;
	recipe?: Partial<TalkingPortraitExt>;
}): Promise<{ clipId: string; trackId: string }> {
	const recipe: TalkingPortraitExt = {
		...DEFAULT_TALKING_PORTRAIT,
		...opts.recipe,
	};
	const durationSec = Math.max(
		MIN_HOP_SEC,
		opts.durationSec ?? DEFAULT_TALKING_PORTRAIT_SEC,
	);
	const start = Math.max(0, opts.startTime);
	const trackId = await resolveTrackForScene(opts.trackId, "video", { start, duration: durationSec });
	const { clipId } = await addPendingClip({
		trackId,
		startTime: start,
		durationSec,
		kind: "video",
		name: `talking-portrait-${Date.now()}.webm`,
		thumbnailUrl: recipe.stillUrl ?? null,
	});
	writeTalkingPortrait(clipId, recipe);
	return { clipId, trackId };
}

/**
 * Place a talking portrait on the busiest video lane at `playhead`, snapping
 * past whatever already sits there.
 *
 * The shared path behind the AI Gen card and the library's Talk action, which
 * both start from "somewhere sensible" rather than from a chosen track — unlike
 * the timeline `+`, which already knows its lane.
 */
export async function placeTalkingPortraitAtPlayhead(opts?: {
	playhead?: number;
	stillMediaId?: string;
}): Promise<{ clipId: string; trackId: string; startTime: number }> {
	const lane = await resolveTrackForScene(undefined, "video");
	const startTime = placementTime(
		lane,
		Math.max(0, opts?.playhead ?? 0),
		new Set(),
	);
	const { clipId, trackId } = await createTalkingPortrait({
		trackId: lane,
		startTime,
		recipe: opts?.stillMediaId
			? { stillMediaId: opts.stillMediaId }
			: undefined,
	});
	return { clipId, trackId, startTime };
}

/** Patch a talking-portrait recipe in place. */
export function patchTalkingPortrait(
	clipId: string,
	patch: Partial<TalkingPortraitExt>,
): void {
	updateAiRecipes((draft) => {
		const current = draft.talkingPortraits[clipId];
		if (current) draft.talkingPortraits[clipId] = { ...current, ...patch };
	});
}

/**
 * Swap a finished WebM into a talking-portrait clip and snap the clip to the
 * narration's real length.
 *
 * The recipe stays: regenerating with a tweaked script is the whole point of
 * keeping it, and the clip's length has to follow the new narration.
 */
export async function landTalkingPortraitMedia(opts: {
	clipId: string;
	blob: Blob;
	mode: "neural" | "lite";
	/** Narration length, used when the WebM's own duration cannot be read. */
	fallbackDurationSec?: number;
}): Promise<void> {
	const clip = store()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === opts.clipId);
	if (!clip) return;

	await store().replacePlaceholderMedia(
		clip.mediaId,
		opts.blob,
		`talking-portrait-${Date.now()}.webm`,
	);

	const measured = store().getMediaItem(clip.mediaId)?.metadata?.duration;
	const durationSec =
		typeof measured === "number" && measured > 0
			? Math.round(measured * 10) / 10
			: opts.fallbackDurationSec;
	if (durationSec && durationSec > 0) {
		setClipTiming(
			opts.clipId,
			clip.startTime,
			Math.max(MIN_HOP_SEC, durationSec),
		);
	}

	patchTalkingPortrait(opts.clipId, {
		status: "done",
		renderedMode: opts.mode,
	});
}

/** Delete a talking-portrait clip and its recipe. */
export async function deleteTalkingPortrait(clipId: string): Promise<void> {
	await store().removeClip(clipId);
	writeTalkingPortrait(clipId, null);
}

// ─── Voiceovers ──────────────────────────────────────────────────────────────

/**
 * Length a voiceover block is drawn at before anything has been spoken. The real
 * length is the speech's, which nothing knows until the voice has read it.
 */
export const DEFAULT_VOICEOVER_SEC = 5;

export const DEFAULT_VOICEOVER: VoiceoverExt = {
	script: "",
	voiceId: "af_heart",
	speed: 1,
	captions: false,
	status: "idle",
};

/** Start a pending voiceover clip on an audio lane, plus its recipe. */
export async function createVoiceover(opts: {
	trackId?: string;
	startTime: number;
	durationSec?: number;
	recipe?: Partial<VoiceoverExt>;
}): Promise<{ clipId: string; trackId: string }> {
	const recipe: VoiceoverExt = { ...DEFAULT_VOICEOVER, ...opts.recipe };
	const durationSec = Math.max(
		MIN_HOP_SEC,
		opts.durationSec ?? DEFAULT_VOICEOVER_SEC,
	);
	const start = Math.max(0, opts.startTime);
	const trackId = await resolveTrackForScene(opts.trackId, "audio", { start, duration: durationSec });
	const { clipId } = await addPendingClip({
		trackId,
		startTime: start,
		durationSec,
		kind: "audio",
		name: `voiceover-${Date.now()}.wav`,
	});
	writeVoiceover(clipId, recipe);
	return { clipId, trackId };
}

/** Patch a voiceover recipe in place. */
export function patchVoiceover(
	clipId: string,
	patch: Partial<VoiceoverExt>,
): void {
	updateAiRecipes((draft) => {
		const current = draft.voiceovers[clipId];
		if (current) draft.voiceovers[clipId] = { ...current, ...patch };
	});
}

/**
 * Adopt an audio clip that is already on the timeline as a voiceover.
 *
 * The **Turn into AI voiceover** path, and the only way to reach these settings
 * for speech generated before the recipe existed. The audio stays as it is until
 * a Generate replaces it, so adopting a clip is not destructive on its own.
 */
export function convertClipToVoiceover(
	clipId: string,
	opts?: { script?: string; voiceId?: string },
): boolean {
	if (readAiRecipes().voiceovers[clipId]) return true;
	const clip = store()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (!clip) return false;
	writeVoiceover(clipId, {
		...DEFAULT_VOICEOVER,
		...(opts?.script ? { script: opts.script } : {}),
		...(opts?.voiceId ? { voiceId: opts.voiceId } : {}),
	});
	return true;
}

/**
 * Swap finished speech onto a voiceover clip and snap the clip to its length.
 *
 * The recipe stays: re-reading a tweaked script is the whole point of keeping
 * it, and the clip has to follow however long the new take runs.
 */
export async function landVoiceoverMedia(opts: {
	clipId: string;
	blob: Blob;
	/** Speech length, used when the WAV's own duration cannot be read. */
	fallbackDurationSec?: number;
}): Promise<{ startTime: number; durationSec: number } | null> {
	const clip = store()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === opts.clipId);
	if (!clip) return null;

	await store().replacePlaceholderMedia(
		clip.mediaId,
		opts.blob,
		`voiceover-${Date.now()}.wav`,
	);

	const measured = store().getMediaItem(clip.mediaId)?.metadata?.duration;
	const durationSec = Math.max(
		MIN_HOP_SEC,
		(typeof measured === "number" && measured > 0
			? Math.round(measured * 10) / 10
			: opts.fallbackDurationSec) || DEFAULT_VOICEOVER_SEC,
	);
	setClipTiming(opts.clipId, clip.startTime, durationSec);
	patchVoiceover(opts.clipId, { status: "done" });
	return { startTime: clip.startTime, durationSec };
}

/** Delete a voiceover clip and its recipe. */
export async function deleteVoiceover(clipId: string): Promise<void> {
	await store().removeClip(clipId);
	writeVoiceover(clipId, null);
}

// ─── Placement ───────────────────────────────────────────────────────────────

/**
 * Where a new item should go on `trackId` given the playhead.
 *
 * Dropping on top of an existing clip is almost never what a `+` at the playhead
 * means, so overlap snaps past the clip instead — except for AI Scene hops,
 * which the caller handles by appending to the group.
 */
export function placementTime(
	trackId: string,
	playhead: number,
	sceneClipIds: Set<string>,
): number {
	const track = store().project.timeline.tracks.find((t) => t.id === trackId);
	if (!track) return Math.max(0, playhead);
	let time = Math.max(0, playhead);
	// Repeat: snapping past one clip can land inside the next.
	for (let pass = 0; pass < track.clips.length + 1; pass++) {
		const hit = track.clips.find(
			(clip) =>
				!sceneClipIds.has(clip.id) &&
				time >= clip.startTime &&
				time < clip.startTime + clip.duration,
		);
		if (!hit) break;
		time = Math.round((hit.startTime + hit.duration) * 1000) / 1000;
	}
	return time;
}

/** Last frame we can chain from for a new I2V scene placed after `time`. */
export function previousStillOnTrack(
	trackId: string,
	time: number,
): string | undefined {
	const scenes = readAiRecipes().aiScenes;
	const track = store().project.timeline.tracks.find((t) => t.id === trackId);
	if (!track) return undefined;
	const before = [...track.clips]
		.filter((clip) => clip.startTime + clip.duration <= time + 0.001)
		.sort((a, b) => b.startTime - a.startTime)[0];
	if (!before) return undefined;
	const owner = findSceneForClip(scenes, before.id);
	if (!owner) return undefined;
	const segment = owner.scene.segments.find((s) => s.clipId === before.id);
	return chainedStartStill(segment);
}

export { appendHop, groupSpan, packHops, removeHop, type HopTiming };
