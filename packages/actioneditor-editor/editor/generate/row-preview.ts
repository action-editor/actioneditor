"use client";

/**
 * row-preview.ts — hydrate one Merge Data row into the open editor.
 *
 * Authoring a bulk template means staring at fallbacks and `//` gutters, which
 * tells you nothing about whether the real video works. Loading a row swaps this
 * row's values into every bound clip, measures whatever media the source clips
 * resolved to, and lays the whole composition out — so the ruler becomes a plain
 * 0→T clock you can scrub.
 *
 * **This is a preview, never a save.** The row's text and URLs are pushed onto
 * the clips and the originals are kept here so unloading (or another row) puts
 * them back. So are the resolved `startTime` / `duration`: a clip's place over
 * the template's footage is what every row's layout is worked out from.
 */

import {
	endWithFootage,
	type FootageRun,
	resolveClipTimings,
	type TimedClipInput,
} from "@/lib/clip/timing";
import { CLIP_SRC_MERGE_KEY } from "@/lib/bulk-generate/types";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import type {
	MergeAiHop,
	MergeAiStorylineSpec,
} from "@/lib/bulk-generate/merge-ai-spec";
import { primaryScript } from "@/lib/ai-content/storyboard";
import { type Clip, getSpeedEngine, readClipSpeed } from "@actioneditor/core";
import { writeAiScene } from "../ai-scene-ext";
import { collectEngineProjectState } from "../../stores/engine-project-state";
import { useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";

/** What a clip looked like before a row was loaded onto it. */
interface ClipSnapshot {
	kind: "text" | "media";
	clipId: string;
	/** Authored copy, for a text clip. */
	text?: string;
	/** Authored media library item, for a video/image/audio clip. */
	mediaId?: string;
	/** Where the authored clip starts in that item. */
	inPoint?: number;
}

let snapshots: ClipSnapshot[] = [];
interface ClipTime {
	start: number;
	length: number;
}

/** Every clip's own time, from before a row's layout was written onto it, and the time it was given. */
let authoredTimes = new Map<string, { authored: ClipTime; shown: ClipTime }>();
let measured = new Map<string, number>();
/** URL → imported media item, so switching rows back does not re-download. */
let importedMedia = new Map<string, string>();
/** Extra hop clips inserted for a multi-hop preview; removed on restore. */
let extraHopClipIds: string[] = [];
/** Temporary AI Scene wrapping preview hops; removed on restore. */
let previewSceneId: string | null = null;

/** Measure a media URL's duration, cached for the session. */
export async function measureMediaDuration(url: string): Promise<number | undefined> {
	if (!url || typeof document === "undefined") return undefined;
	const hit = measured.get(url);
	if (hit !== undefined) return hit;

	const value = await new Promise<number | undefined>((resolve) => {
		const el = document.createElement("video");
		el.preload = "metadata";
		el.muted = true;
		el.crossOrigin = "anonymous";
		const finish = (v?: number) => {
			el.removeAttribute("src");
			el.load();
			resolve(v);
		};
		// A stalled CDN must not hang the preview; an unmeasurable source keeps its
		// authored length, which is what the gutter was already showing.
		const timer = setTimeout(() => finish(undefined), 12_000);
		el.onloadedmetadata = () => {
			clearTimeout(timer);
			finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined);
		};
		el.onerror = () => {
			clearTimeout(timer);
			finish(undefined);
		};
		el.src = url;
	});
	if (value !== undefined) measured.set(url, value);
	return value;
}

/** How fast a clip runs through its file; null for a speed ramp, a freeze and one in reverse, where the file's length does not say when its picture is over. */
function steadySpeed(clip: Clip): number | null {
	const { speed, reversed } = readClipSpeed(clip);
	const data = getSpeedEngine().getClipSpeedData(clip.id);
	return reversed || data?.keyframes?.length || data?.freezeFrames?.length ? null : speed;
}

/** Where the last of what `collectTimedClips` does not list ends: captions, 3D, particles, effect layers and nested clips. */
function endBesideClips(): number {
	const { particles = [], adjustmentLayers = [], nestedSequences, sceneClips = [] } = collectEngineProjectState();
	const captions = useProjectStore.getState().project.timeline.subtitles ?? [];
	return Math.max(
		0,
		...captions.map((c) => c.endTime),
		...[...particles, ...adjustmentLayers, ...(nestedSequences?.instances ?? []), ...sceneClips].map((c) => c.startTime + c.duration),
	);
}

/**
 * Every clip in the open project as the timing solver wants it, with the media
 * duration filled in for `length: "source"` clips whose URL we could measure,
 * and for a clip of a set length the row filled, which may be over before its
 * place is.
 */
export async function collectTimedClips(): Promise<TimedClipInput[]> {
	const { project } = useProjectStore.getState();
	const titleEngine = useEngineStore.getState().getTitleEngine();
	const inputs: TimedClipInput[] = [];
	const filled = new Set(snapshots.map((s) => (s.kind === "media" ? s.clipId : "")));

	for (const track of project.timeline.tracks) {
		for (const clip of track.clips) {
			let sourceDuration: number | undefined;
			const media = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
			const speed = steadySpeed(clip);
			if (clip.timing?.length === "source" || (filled.has(clip.id) && media?.type !== "image" && speed !== null)) {
				const url = media?.originalUrl ?? "";
				// A token that never got substituted is not a URL to probe.
				if (/^https?:\/\//i.test(url)) {
					sourceDuration = await measureMediaDuration(url);
				}
				// A decoded media item already knows its own duration; no probe needed.
				const known = media?.metadata?.duration;
				if (sourceDuration === undefined && known && known > 0) {
					sourceDuration = known;
				}
			}
			inputs.push({
				id: clip.id,
				trackKey: clip.trackId,
				start: clip.startTime,
				length: clip.duration,
				timing: clip.timing ?? null,
				// What is left of the file from where the clip starts in it, at the speed it plays it.
				sourceDuration: sourceDuration === undefined ? undefined : Math.max(0, sourceDuration - clip.inPoint) / (speed ?? 1),
				backdrop: track.type === "background",
			});
		}
	}

	// Text clips live in the title engine, not on the timeline tracks, but they
	// are exactly the clips most likely to be `fill` or end-anchored.
	for (const tc of titleEngine?.getAllTextClips() ?? []) {
		inputs.push({
			id: tc.id,
			trackKey: tc.trackId,
			start: tc.startTime,
			length: tc.duration,
			timing: tc.timing ?? null,
		});
	}
	// Shapes, drawings and stickers have no policy, only a place among the rest.
	for (const g of graphicClips()) {
		inputs.push({ id: g.id, trackKey: g.trackId, start: g.startTime, length: g.duration, timing: null });
	}

	return inputs;
}

interface GraphicTimes {
	id: string;
	trackId: string;
	startTime: number;
	duration: number;
	retime(times: { startTime: number; duration: number }): void;
}

function graphicClips(): GraphicTimes[] {
	const g = useEngineStore.getState().getGraphicsEngine();
	if (!g) return [];
	const of = <C extends { id: string; trackId: string; startTime: number; duration: number }>(
		clips: C[],
		update: (id: string, times: { startTime: number; duration: number }) => unknown,
	): GraphicTimes[] => clips.map(({ id, trackId, startTime, duration }) => ({ id, trackId, startTime, duration, retime: (times) => void update(id, times) }));
	return [
		...of(g.getAllShapeClips(), (id, times) => g.updateShapeClip(id, times)),
		...of(g.getAllSVGClips(), (id, times) => g.updateSVGClip(id, times)),
		...of(g.getAllStickerClips(), (id, times) => g.updateStickerClip(id, times)),
		...of(g.getAllLottieClips(), (id, times) => g.updateLottieClip(id, times)),
		...of(g.getAllPluginClips(), (id, times) => g.updatePluginClip(id, times)),
	];
}

/**
 * Push resolved start/duration onto every clip, so the canvas, the playhead and
 * the export path all read one concrete composition.
 *
 * Written straight onto the project rather than through `moveClip` / `trimClip`:
 * these are numbers *derived* from the timing policy, so putting them on the undo
 * stack would let a user "undo" a preview into a broken half-resolved layout.
 */
function applyResolvedTiming(
	inputs: readonly TimedClipInput[],
	clips: Record<string, ClipTime>,
): void {
	for (const c of inputs) {
		const shown = clips[c.id];
		if (shown) authoredTimes.set(c.id, { authored: authoredTimes.get(c.id)?.authored ?? { start: c.start, length: c.length }, shown });
	}
	writeClipTimes(clips);
}

/** Put the authored times back, except on a clip somebody moved while the row was shown. */
function restoreAuthoredTimes(): void {
	if (authoredTimes.size === 0) return;
	const titleEngine = useEngineStore.getState().getTitleEngine();
	const now = new Map<string, ClipTime>();
	for (const track of useProjectStore.getState().project.timeline.tracks) {
		for (const c of track.clips) now.set(c.id, { start: c.startTime, length: c.duration });
	}
	for (const c of [...(titleEngine?.getAllTextClips() ?? []), ...graphicClips()]) now.set(c.id, { start: c.startTime, length: c.duration });
	const back: Record<string, ClipTime> = {};
	for (const [id, { authored, shown }] of authoredTimes) {
		const at = now.get(id);
		if (at && Math.abs(at.start - shown.start) < 1e-3 && Math.abs(at.length - shown.length) < 1e-3) back[id] = authored;
	}
	authoredTimes = new Map();
	writeClipTimes(back);
}

function writeClipTimes(clips: Record<string, ClipTime>): void {
	const titleEngine = useEngineStore.getState().getTitleEngine();
	const graphics = new Map(graphicClips().map((g) => [g.id, g]));
	const timelineClips: Record<string, ClipTime> = {};

	for (const [clipId, time] of Object.entries(clips)) {
		const graphic = graphics.get(clipId);
		if (graphic) {
			graphic.retime({ startTime: time.start, duration: time.length });
			continue;
		}
		if (titleEngine?.getTextClip(clipId)) {
			titleEngine.updateTextClip(clipId, {
				startTime: time.start,
				duration: time.length,
			});
			continue;
		}
		timelineClips[clipId] = time;
	}

	const { project } = useProjectStore.getState();
	const tracks = project.timeline.tracks.map((track) => ({
		...track,
		clips: track.clips.map((c) => {
			const hit = timelineClips[c.id];
			if (!hit) return c;
			return {
				...c,
				startTime: hit.start,
				duration: hit.length,
				// In and out points are seconds of the file, the length is seconds of the video.
				outPoint: c.inPoint + hit.length * (steadySpeed(c) ?? 1),
			};
		}),
	}));
	const content = [
		...tracks.flatMap((track) => (track.type === "background" ? [] : track.clips)),
		...(titleEngine?.getAllTextClips() ?? []),
		...graphicClips(),
	];

	useProjectStore.setState({
		project: {
			...project,
			timeline: {
				...project.timeline,
				tracks,
				duration: Math.max(0, ...content.map((c) => c.startTime + c.duration)),
			},
			modifiedAt: Date.now(),
		},
	});
	// The backdrop spans the composition, which just changed length.
	useProjectStore.getState().syncBackgroundTrack();
}

/** Snapshot a clip's authored content the first time a row touches it. */
function snapshotOnce(entry: ClipSnapshot): void {
	if (snapshots.some((s) => s.clipId === entry.clipId)) return;
	snapshots.push(entry);
}

/** Repoint a clip at a different media library item, starting `inPoint` into it. */
function setClipMedia(clipId: string, mediaId: string, inPoint: number): void {
	const { project } = useProjectStore.getState();
	const tracks = project.timeline.tracks.map((track) => ({
		...track,
		clips: track.clips.map((c) => (c.id === clipId ? { ...c, mediaId, inPoint, outPoint: inPoint + (c.outPoint - c.inPoint) } : c)),
	}));
	useProjectStore.setState({
		project: {
			...project,
			timeline: { ...project.timeline, tracks },
			modifiedAt: Date.now(),
		},
	});
}

/**
 * Fetch a row's media URL into the project's library so the canvas can actually
 * draw it, returning the new item's id.
 *
 * The clip keeps pointing at its authored item until this succeeds — a row with
 * a dead URL shows the fallback rather than a black frame.
 */
async function importPreviewMedia(url: string): Promise<string | null> {
	const cached = importedMedia.get(url);
	if (cached) {
		const exists = useProjectStore
			.getState()
			.project.mediaLibrary.items.some((m) => m.id === cached);
		if (exists) return cached;
		importedMedia.delete(url);
	}
	try {
		const res = await fetch(url, { credentials: "omit" });
		if (!res.ok) return null;
		const blob = await res.blob();
		if (blob.size < 1_000) return null;
		const before = new Set(
			useProjectStore.getState().project.mediaLibrary.items.map((m) => m.id),
		);
		const ext = (blob.type.split("/")[1] || "mp4").split(";")[0];
		const imported = await useProjectStore
			.getState()
			.importMedia(new File([blob], `merge-preview.${ext}`, { type: blob.type }));
		if (!imported.success) return null;
		const items = useProjectStore.getState().project.mediaLibrary.items;
		const created = items.find((m) => !before.has(m.id)) ?? items[items.length - 1];
		if (!created) return null;
		// Record where the bytes came from so a later hydrate re-fetches the same
		// URL rather than losing the preview media.
		useProjectStore.setState((state) => ({
			project: {
				...state.project,
				mediaLibrary: {
					...state.project.mediaLibrary,
					items: state.project.mediaLibrary.items.map((m) =>
						m.id === created.id ? { ...m, originalUrl: url } : m,
					),
				},
			},
		}));
		importedMedia.set(url, created.id);
		return created.id;
	} catch {
		return null;
	}
}

/**
 * Swap a row's values into every bound clip.
 *
 * A blank or missing cell is left alone on purpose: that is what makes the
 * authored fallback the thing you see, in the editor and at generate alike.
 */
export async function applyRowValues(
	values: Record<string, string>,
): Promise<number> {
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) {
		const norm = normalizeMergeKey(key);
		if (norm) normalized[norm] = value;
	}

	const titleEngine = useEngineStore.getState().getTitleEngine();
	let applied = 0;

	for (const tc of titleEngine?.getAllTextClips() ?? []) {
		const key = tc.mergeKey ? normalizeMergeKey(tc.mergeKey) : "";
		if (!key) continue;
		const value = (normalized[key] ?? "").trim();
		if (!value) continue;
		snapshotOnce({ kind: "text", clipId: tc.id, text: tc.text });
		titleEngine?.updateText(tc.id, value);
		applied++;
	}

	// Snapshot the clip list up front: importing media mutates the project, so
	// iterating it live would walk a stale array.
	const bound = useProjectStore
		.getState()
		.project.timeline.tracks.flatMap((track) =>
			track.clips
				.filter((c) => c.mergeKey)
				.map((c) => ({ clipId: c.id, mediaId: c.mediaId, inPoint: c.inPoint, key: c.mergeKey! })),
		);
	// A row's own file plays from its start, as it does in the table's videos
	// (`applyRowValuesToMerge`): several clips on one key keep the time between them.
	const firstIn = (key: string) => Math.min(...bound.filter((c) => normalizeMergeKey(c.key) === key).map((c) => c.inPoint));

	for (const clip of bound) {
		const key = normalizeMergeKey(clip.key);
		const value = (normalized[key] ?? "").trim();
		if (!/^https?:\/\//i.test(value)) continue;
		const mediaId = await importPreviewMedia(value);
		if (!mediaId) continue;
		snapshotOnce({ kind: "media", clipId: clip.clipId, mediaId: clip.mediaId, inPoint: clip.inPoint });
		setClipMedia(clip.clipId, mediaId, mediaId === clip.mediaId ? clip.inPoint : clip.inPoint - firstIn(key));
		applied++;
	}

	return applied;
}

function detachPreviewAiScene(): void {
	if (!previewSceneId) return;
	writeAiScene(previewSceneId, null);
	previewSceneId = null;
}

function attachPreviewAiScene(opts: {
	clipIds: string[];
	hops: MergeAiHop[];
	spec?: MergeAiStorylineSpec;
	storylineId?: string;
	generationId?: string;
}): void {
	detachPreviewAiScene();
	if (opts.clipIds.length === 0) return;
	const scenes = opts.spec?.scenes ?? [];
	const firstStart =
		scenes[0]?.startFrameUrl ||
		Object.values(opts.spec?.avatars ?? {}).find((url) =>
			/^https?:\/\//i.test(url),
		);
	const sceneId = `preview-scene-${opts.clipIds[0]}`;
	writeAiScene(sceneId, {
		id: sceneId,
		mode: firstStart ? "i2v" : "t2v",
		...(opts.spec?.avatars ? { selectedAvatars: opts.spec.avatars } : {}),
		...(opts.spec?.objects ? { selectedObjects: opts.spec.objects } : {}),
		...(opts.spec?.layout ? { layout: opts.spec.layout } : {}),
		...(opts.storylineId ? { sourceStorylineId: opts.storylineId } : {}),
		...(opts.generationId ? { sourceGenerationId: opts.generationId } : {}),
		clipIds: opts.clipIds,
		segments: opts.clipIds.map((clipId, i) => {
			const scene = scenes[i];
			const hop = opts.hops[i];
			const script = scene ? primaryScript(scene.lines) : undefined;
			return {
				clipId,
				motionPrompt: scene?.motionPrompt ?? "",
				...(script ? { script } : {}),
				...(scene?.lines[0]?.voiceId
					? { voiceId: scene.lines[0].voiceId }
					: {}),
				...(scene?.lines[0]?.avatarId
					? { speakerAvatarId: scene.lines[0].avatarId }
					: {}),
				...(scene?.startFrameUrl
					? { startFrameUrl: scene.startFrameUrl }
					: {}),
				...(scene?.endFrameUrl ? { endFrameUrl: scene.endFrameUrl } : {}),
				...(hop?.url ? { outputUrl: hop.url } : {}),
				durationSec: hop?.durationSec ?? scene?.durationSec ?? 5,
				sortOrder: i,
				status: "done" as const,
			};
		}),
	});
	previewSceneId = sceneId;
}

function removeExtraHopClips(): void {
	if (extraHopClipIds.length === 0) return;
	const drop = new Set(extraHopClipIds);
	const { project } = useProjectStore.getState();
	useProjectStore.setState({
		project: {
			...project,
			timeline: {
				...project.timeline,
				tracks: project.timeline.tracks.map((track) => ({
					...track,
					clips: track.clips.filter((c) => !drop.has(c.id)),
				})),
			},
			modifiedAt: Date.now(),
		},
	});
	extraHopClipIds = [];
}

async function expandPreviewHops(
	hops: MergeAiHop[],
	targetKey: string,
): Promise<string[]> {
	if (hops.length === 0) return [];
	const want = normalizeMergeKey(targetKey);
	const { project } = useProjectStore.getState();
	const bound = project.timeline.tracks
		.flatMap((track) =>
			track.clips
				.filter((c) => c.mergeKey && normalizeMergeKey(c.mergeKey) === want)
				.map((c) => ({ trackId: track.id, clip: c })),
		)[0];
	if (!bound) return [];

	const mediaIds: string[] = [];
	for (const hop of hops) {
		const id = await importPreviewMedia(hop.url);
		if (!id) return [];
		mediaIds.push(id);
	}

	const first = bound.clip;
	snapshotOnce({ kind: "media", clipId: first.id, mediaId: first.mediaId, inPoint: first.inPoint });
	setClipMedia(first.id, mediaIds[0], 0);
	if (hops.length === 1) return [first.id];

	const extras = hops.slice(1).map((hop, i) => {
		const id = `${first.id}-hop-${i + 1}`;
		extraHopClipIds.push(id);
		const { mergeKey: _drop, ...rest } = first;
		return {
			...rest,
			id,
			mediaId: mediaIds[i + 1],
			inPoint: 0,
			outPoint: hop.durationSec,
			startTime:
				first.startTime +
				hops.slice(0, i + 1).reduce((s, h) => s + h.durationSec, 0),
			duration: hop.durationSec,
			timing: {
				length: "source" as const,
				anchor: "after" as const,
				afterClipId: i === 0 ? first.id : `${first.id}-hop-${i}`,
			},
		};
	});

	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((track) => {
					if (track.id !== bound.trackId) return track;
					const idx = track.clips.findIndex((c) => c.id === first.id);
					if (idx < 0) return track;
					const clips = [...track.clips];
					clips.splice(idx + 1, 0, ...extras);
					return { ...track, clips };
				}),
			},
			modifiedAt: Date.now(),
		},
	}));
	return [first.id, ...extras.map((c) => c.id)];
}

/** Put every clip a row touched back to its authored content. */
export function restoreAuthoredContent(): void {
	detachPreviewAiScene();
	removeExtraHopClips();
	const titleEngine = useEngineStore.getState().getTitleEngine();

	for (const snap of snapshots) {
		if (snap.kind === "text" && snap.text !== undefined) {
			titleEngine?.updateText(snap.clipId, snap.text);
			continue;
		}
		if (snap.kind === "media" && snap.mediaId) {
			setClipMedia(snap.clipId, snap.mediaId, snap.inPoint ?? 0);
		}
	}
	snapshots = [];
	restoreAuthoredTimes();
}

export interface RowPreviewResult {
	/** Resolved composition length. */
	duration: number;
	/** Clips whose content came from the row. */
	applied: number;
	/** True when a source clip still could not be measured. */
	indeterminate: boolean;
}

/**
 * Load a row: restore anything a previous row changed, apply this row, measure
 * the resolved sources, then lay the composition out.
 *
 * Pass `null` to go back to the authoring view (fallbacks and `//` gutters).
 */
export async function loadRowIntoEditor(
	values: Record<string, string> | null,
	opts?: {
		hops?: MergeAiHop[];
		targetKey?: string;
		storylineId?: string;
		generationId?: string;
		storylineSpec?: MergeAiStorylineSpec;
	},
): Promise<RowPreviewResult> {
	// Always start from the authored template, so switching rows does not stack
	// one row's substitutions on top of another's.
	restoreAuthoredContent();

	let applied = values ? await applyRowValues(values) : 0;
	const runs: FootageRun[] = [];
	if (values && opts?.hops && opts.hops.length > 0) {
		const hopClipIds = await expandPreviewHops(
			opts.hops,
			opts.targetKey ?? CLIP_SRC_MERGE_KEY,
		);
		if (hopClipIds.length) {
			applied += Math.max(0, hopClipIds.length - 1);
			const own = useProjectStore.getState().project.timeline.tracks.flatMap((track) => track.clips).find((c) => c.id === hopClipIds[0]);
			if (own) runs.push({ ids: hopClipIds, start: own.startTime, length: own.duration });
			attachPreviewAiScene({
				clipIds: hopClipIds,
				hops: opts.hops,
				spec: opts.storylineSpec,
				storylineId: opts.storylineId,
				generationId: opts.generationId,
			});
		}
	}
	const inputs = await collectTimedClips();
	const resolved = resolveClipTimings(inputs, runs);

	// With no row loaded the gutters are the point, so only a resolved preview
	// writes concrete numbers back. It ends where the row's video will.
	const end = values ? endWithFootage(inputs, resolved.clips, endBesideClips()) : null;
	if (values) applyResolvedTiming(inputs, resolved.clips);

	return {
		duration: end ?? resolved.duration,
		applied,
		indeterminate: resolved.indeterminate,
	};
}

/**
 * Forget everything cached about the previous project (e.g. after a template
 * reload), including the snapshots — the clips they referred to are gone, so
 * restoring from them would write onto whatever now holds those ids.
 */
export function isRowPreviewActive(): boolean {
	return snapshots.length > 0;
}

export function clearRowPreviewCache(): void {
	snapshots = [];
	authoredTimes = new Map();
	measured = new Map();
	importedMedia = new Map();
	extraHopClipIds = [];
	previewSceneId = null;
}
