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
 *
 * None of it counts as a change to save. What somebody changes while a row is
 * shown does, and may suit that row alone: no save writes it into the template
 * by itself. It is kept beside the template and offered when that is opened
 * again (`services/unsaved-copy.ts`), read as the template is without the row
 * (`withoutRow`), until the person takes the row off and it is a change like
 * any other. A row's own template (a fork) is saved as it shows that row, and
 * so is the template the person gives it ("Save as this row's template").
 */

import { type ClipOnTrack, hasLaterShots, laterShotId, laterShotsOn, savedWithShots } from "@/lib/clip/row-shots";
import {
	endWithFootage,
	type FootageRun,
	type ResolvedClipTime as ClipTime,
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
import { type Clip, getSpeedEngine, type Project, readClipSpeed } from "@actioneditor/core";
import { libraryTextText } from "@/lib/i18n/page-text";
import { type AiSceneExt, readAiRecipes, withAiScene, writeAiScene } from "../ai-scene-ext";
import { isRowsOwnTemplate } from "../open-template-lineage";
import { autoSaveManager } from "../../services/auto-save";
import { collectEngineProjectState } from "../../stores/engine-project-state";
import { useMergeDataStore } from "../../stores/merge-data-store";
import { commitPendingClipHistory, fitBackdrop, useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";
import { type RowClip, templateTimes } from "./row-times";

/** What a video/image/audio clip plays: a media library item, from one second of it to another. */
interface Footage {
	mediaId: string;
	inPoint: number;
	outPoint: number;
}

/** What a clip had before a row was loaded onto it, and what the row put there. */
interface Filled<Kind extends string, Content> {
	kind: Kind;
	clipId: string;
	authored: Content;
	row: Content;
}
interface FilledClip extends Filled<"media", Footage> {
	/** The rest of the row's video is laid out around it (`resolveClipTimings`), as it is not around a clip of a set length. */
	around: boolean;
}
type ClipSnapshot = Filled<"text", string> | FilledClip;

/** A Generate run has its own project in the store and puts the open one back, with the row on it: until then nothing of the row is touched. */
const runOwnsTheStore = () => useProjectStore.getState().generationInProgress;

interface ShownRow {
	/** The project it is shown on. What is kept here is nothing to another one in the store. */
	on: string;
	/** Which row of the table, when the caller says. */
	id?: string;
	/** The clips the project had when the row came. */
	clips: ReadonlySet<string>;
}

/** The row on the canvas, or on its way there. */
let shown: ShownRow | null = null;
/** How often a row was asked for, or the template left: one that waits for the template's save comes no more when something else did. */
let asked = 0;
/** As long as the template's save is waited for before a row covers it. */
const SAVE_WAIT_MS = 3_000;
const onCanvas = (row: ShownRow | null) =>
	row !== null && row === shown && !runOwnsTheStore() && row.on === useProjectStore.getState().project.id;
let snapshots: ClipSnapshot[] = [];
/** Every clip's own time, from before a row's layout was written onto it, and the time it was given. */
let authoredTimes = new Map<string, { authored: ClipTime; shown: ClipTime }>();
let measured = new Map<string, number>();
/** URL → imported media item, so switching rows back does not re-download. */
let importedMedia = new Map<string, string>();
interface Shots {
	/** In play order, the first under the template clip's own id. The others are the row's. */
	clips: readonly string[];
	files: readonly string[];
}

/** Several AI shots of a row, where the template has one clip. */
let shots: Shots | null = null;

/** The shots a row's own template was saved with, while the row's file plays in the place of them all. */
interface ShelvedShots {
	/** The clip the row fills, as it was. */
	first: Clip;
	/** The others, and where they were. */
	later: ReadonlyArray<{ trackId: string; index: number; clip: Clip }>;
}
let shelved: ShelvedShots[] = [];
/** Temporary AI Scene wrapping preview hops, and what the template had by that id; put back on restore. */
let previewScene: { id: string; before: AiSceneExt | null } | null = null;

const inItsOwnTemplate = () => shown !== null && isRowsOwnTemplate(shown.on, shown.id);

/** Put something of a row on the canvas, or take it off: a project that was saved still is. A row's own template is saved with it. */
const notAnEdit = (write: () => void) => {
	// An edit of the last moment is no undo step yet, and one reads the clip as it ends: the row would be in it.
	commitPendingClipHistory();
	if (inItsOwnTemplate()) write();
	else autoSaveManager.carryProjectSaved(write);
};

const sameSecond = (a: number, b: number) => Math.abs(a - b) < 1e-3;
const sameTime = (a: ClipTime, b: ClipTime) => sameSecond(a.start, b.start) && sameSecond(a.length, b.length);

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
	/** The file whose length says how long the clip is, or when it is over; null for a clip that goes by its own. */
	const fileOf = ({ mediaLibrary }: Project, clip: Clip) => {
		const media = mediaLibrary.items.find((m) => m.id === clip.mediaId);
		const filled = snapshots.some((s) => s.kind === "media" && s.clipId === clip.id);
		if (!media || !(clip.timing?.length === "source" || (filled && media.type !== "image" && steadySpeed(clip) !== null))) return null;
		// A token that never got substituted is not a URL to probe.
		return { url: /^https?:\/\//i.test(media.originalUrl ?? "") ? media.originalUrl : undefined, known: media.metadata?.duration };
	};
	// Measured before the clips are read: one that is moved meanwhile is laid out from where it is then.
	const before = useProjectStore.getState().project;
	for (const clip of before.timeline.tracks.flatMap((track) => track.clips)) {
		const url = fileOf(before, clip)?.url;
		if (url) await measureMediaDuration(url);
	}

	const { project } = useProjectStore.getState();
	const titleEngine = useEngineStore.getState().getTitleEngine();
	const inputs: TimedClipInput[] = [];
	for (const track of project.timeline.tracks) {
		for (const clip of track.clips) {
			const speed = steadySpeed(clip);
			const file = fileOf(project, clip);
			// A decoded media item already knows its own duration.
			const sourceDuration = file ? (measured.get(file.url ?? "") ?? (file.known || undefined)) : undefined;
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
	notAnEdit(() => useProjectStore.setState(({ project }) => ({ project: fitted(withClips(project, new Map(Object.entries(clips)))) })));
	// One as long as its file plays more or less of it now.
	const laidOut = timelineClips(useProjectStore.getState().project);
	for (const snap of snapshots) {
		const clip = laidOut.find((c) => c.id === snap.clipId);
		if (snap.kind === "media" && clip?.mediaId === snap.row.mediaId) snap.row.outPoint = clip.outPoint;
	}
}

const timelineClips = (project: Project) => project.timeline.tracks.flatMap((track) => track.clips);

/** `project` with its clips at these times and, where it says so, in these files; without one it has null for. Titles and graphics are the engines', which are given theirs. */
function withClips(project: Project, clips: ReadonlyMap<string, (ClipTime & { footage?: Footage }) | null>): Project {
	const titleEngine = useEngineStore.getState().getTitleEngine();
	const graphics = new Map(graphicClips().map((g) => [g.id, g]));
	for (const [id, time] of clips) {
		const clip = graphics.get(id) ?? titleEngine?.getTextClip(id);
		if (!time || !clip || sameTime(time, { start: clip.startTime, length: clip.duration })) continue;
		const times = { startTime: time.start, duration: time.length };
		if (graphics.has(id)) graphics.get(id)?.retime(times);
		else titleEngine?.updateTextClip(id, times);
	}
	const placed = (c: Clip): Clip[] => {
		const to = clips.get(c.id);
		if (to === null) return [];
		if (!to || (!to.footage && sameTime(to, { start: c.startTime, length: c.duration }))) return [c];
		// In and out points are seconds of the file, the length is seconds of the video.
		const outPoint = c.inPoint + to.length * (steadySpeed(c) ?? 1);
		return [{ ...c, startTime: to.start, duration: to.length, outPoint, ...to.footage }];
	};
	const tracks = project.timeline.tracks.map((track) => ({ ...track, clips: track.clips.flatMap(placed) }));
	return { ...project, timeline: { ...project.timeline, tracks }, modifiedAt: Date.now() };
}

/** `project` as long as what is in it, and the backdrop with it. */
function fitted(project: Project): Project {
	const content = [
		...project.timeline.tracks.flatMap((track) => (track.type === "background" ? [] : track.clips)),
		...(useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? []),
		...graphicClips(),
	];
	const duration = Math.max(0, ...content.map((c) => c.startTime + c.duration));
	return fitBackdrop({ ...project, timeline: { ...project.timeline, duration } });
}

/** A row fills a clip: what the template has there is noted the first time. */
function noteFilled(entry: ClipSnapshot): void {
	const before = snapshots.find((s) => s.clipId === entry.clipId);
	if (before) Object.assign(before, { ...entry, authored: before.authored });
	else snapshots.push(entry);
}

/** What the row filled this clip with. A part or a copy of a filled one, made since, has the same words or the same file. */
function fillingOf(clipId: string, has: { text: string } | { footage: Footage }): ClipSnapshot | undefined {
	const own = snapshots.find((s) => s.clipId === clipId);
	if (own || shown?.clips.has(clipId)) return own;
	if ("text" in has) return snapshots.find((s) => s.kind === "text" && s.row === has.text);
	const { mediaId, inPoint } = has.footage;
	const alike = snapshots.filter((s): s is FilledClip => s.kind === "media" && s.row.mediaId === mediaId).sort((a, b) => b.row.inPoint - a.row.inPoint);
	// Of several that play it, the one that begins in it last before this does.
	return alike.find((s) => s.row.inPoint < inPoint + 1e-3) ?? alike.at(-1);
}

/** Put a row's file into a clip of the open project. `around`: the rest is laid out around it, whatever length the clip has of its own. */
function showFootage(id: string, file: Omit<Footage, "outPoint">, around?: boolean): void {
	const clip = timelineClips(useProjectStore.getState().project).find((c) => c.id === id);
	if (!clip) return;
	const { mediaId, inPoint, outPoint, startTime: start, duration: length } = clip;
	const footage = { ...file, outPoint: file.inPoint + outPoint - inPoint };
	noteFilled({ kind: "media", clipId: id, authored: { mediaId, inPoint, outPoint }, row: footage, around: around ?? clip.timing?.length === "source" });
	notAnEdit(() => useProjectStore.setState(({ project }) => ({ project: withClips(project, new Map([[id, { start, length, footage }]])) })));
}

const fileOf = (c: Clip, { mediaLibrary }: Project) => mediaLibrary.items.find((m) => m.id === c.mediaId)?.originalUrl || c.mediaId;

/** The timeline as the rules for a row's shots read it. */
const onTracks = (project: Project): ClipOnTrack[][] =>
	project.timeline.tracks.map((track) =>
		track.clips.map((c) => ({ id: c.id, start: c.startTime, length: c.duration, file: fileOf(c, project), from: c.inPoint, bound: !!c.mergeKey })),
	);

/** A row's file goes in the place of this clip and of its later shots, as Generate has it (`takeOutLaterShots`): those go. */
function shelveLaterShots(clipId: string): void {
	const { project } = useProjectStore.getState();
	const first = timelineClips(project).find((c) => c.id === clipId);
	const shotsOn = onTracks(project).map((track) => laterShotsOn(track, clipId));
	const later = project.timeline.tracks.flatMap((track, t) =>
		track.clips.flatMap((clip, index) => (shotsOn[t].has(index) ? [{ trackId: track.id, index, clip }] : [])),
	);
	if (!first || later.length === 0) return;
	shelved.push({ first, later });
	const end = Math.max(...[first, ...later.map(({ clip }) => clip)].map((c) => c.startTime + c.duration));
	const away = new Map<string, ClipTime | null>(later.map(({ clip }) => [clip.id, null]));
	away.set(clipId, { start: first.startTime, length: end - first.startTime });
	notAnEdit(() => useProjectStore.setState(({ project }) => ({ project: withClips(project, away) })));
}

/** `project` with those shots again, all of them: the first in the clip that stands for it now, and the others after it. */
function withShelvedShots(project: Project, standsFor: ReadonlyMap<string, string>): Project {
	return shelved.reduce((to, { first, later }) => {
		const now = timelineClips(to).find((c) => c.id === standsFor.get(first.id));
		if (!now) return to;
		const { duration, inPoint, outPoint } = first;
		const tracks = to.timeline.tracks.map((track) => {
			const clips = track.clips.map((c) => (c === now ? { ...c, duration, inPoint, outPoint } : c));
			for (const { trackId, index, clip } of later) {
				if (trackId === track.id) clips.splice(index, 0, { ...clip, startTime: clip.startTime + now.startTime - first.startTime });
			}
			return { ...track, clips };
		});
		return { ...to, timeline: { ...to.timeline, tracks } };
	}, project);
}

/**
 * Fetch a row's media URL into the project's library so the canvas can actually
 * draw it, returning the new item's id.
 *
 * The clip keeps pointing at its authored item until this succeeds — a row with
 * a dead URL shows the fallback rather than a black frame.
 */
async function importPreviewMedia(url: string, row: ShownRow): Promise<string | null> {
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
		// Left while the file came: the template in its place gets none of it.
		if (!onCanvas(row)) return null;
		const ext = (blob.type.split("/")[1] || "mp4").split(";")[0];
		const imported = await useProjectStore
			.getState()
			.importMedia(new File([blob], `merge-preview.${ext}`, { type: blob.type }), { preview: true });
		if (!imported.success) return null;
		const created = useProjectStore.getState().project.mediaLibrary.items.find((m) => m.id === imported.actionId);
		if (!created) return null;
		// Record where the bytes came from so a later hydrate re-fetches the same
		// URL rather than losing the preview media.
		notAnEdit(() => useProjectStore.setState((state) => ({
			project: {
				...state.project,
				mediaLibrary: {
					...state.project.mediaLibrary,
					items: state.project.mediaLibrary.items.map((m) =>
						m.id === created.id ? { ...m, originalUrl: url } : m,
					),
				},
			},
		})));
		importedMedia.set(url, created.id);
		return created.id;
	} catch {
		return null;
	}
}

/** The open project's clips that a column of the table fills. */
const boundClips = () => useProjectStore.getState().project.timeline.tracks.flatMap((track) => track.clips.filter((c) => c.mergeKey));

/**
 * Swap a row's values into every bound clip.
 *
 * A blank or missing cell is left alone on purpose: that is what makes the
 * authored fallback the thing you see, in the editor and at generate alike.
 * So is the column `except`, which the row's AI shots are for.
 */
async function applyRowValues(
	values: Record<string, string>,
	row: ShownRow,
	except: string | null,
): Promise<number> {
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) {
		const norm = normalizeMergeKey(key);
		if (norm) normalized[norm] = value;
	}

	const titleEngine = useEngineStore.getState().getTitleEngine();
	let applied = 0;

	notAnEdit(() => {
		for (const tc of titleEngine?.getAllTextClips() ?? []) {
			const key = tc.mergeKey ? normalizeMergeKey(tc.mergeKey) : "";
			if (!key) continue;
			const value = (normalized[key] ?? "").trim();
			if (!value) continue;
			noteFilled({ kind: "text", clipId: tc.id, authored: tc.text, row: value });
			titleEngine?.updateText(tc.id, value);
			applied++;
		}
	});

	const clipsOn = (key: string) => boundClips().filter((c) => normalizeMergeKey(c.mergeKey ?? "") === key);
	for (const key of new Set(boundClips().map((c) => normalizeMergeKey(c.mergeKey ?? "")))) {
		const value = (normalized[key] ?? "").trim();
		if (key === except || !/^https?:\/\//i.test(value)) continue;
		// A row's own template plays the row's file already: it stays as it was cut there.
		const plays = clipsOn(key).find((c) => fileOf(c, useProjectStore.getState().project) === value);
		const mediaId = plays?.mediaId ?? (await importPreviewMedia(value, row));
		if (!onCanvas(row)) return applied;
		if (!mediaId) continue;
		// Read now: one may have been cut, replaced or deleted while the file came.
		const clips = clipsOn(key);
		// A row's own file plays from its start, as it does in the table's videos
		// (`applyRowValuesToMerge`): several clips on one key keep the time between them.
		const first = Math.min(...clips.map((c) => c.inPoint));
		for (const clip of clips) {
			if (mediaId !== clip.mediaId) shelveLaterShots(clip.id);
			showFootage(clip.id, { mediaId, inPoint: mediaId === clip.mediaId ? clip.inPoint : clip.inPoint - first });
			applied++;
		}
	}

	return applied;
}

function detachPreviewAiScene(): void {
	if (!previewScene) return;
	writeAiScene(previewScene.id, previewScene.before);
	previewScene = null;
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
	const before = readAiRecipes().aiScenes[sceneId] ?? null;
	notAnEdit(() => writeAiScene(sceneId, {
		id: sceneId,
		mode: firstStart ? "i2v" : "t2v",
		...(opts.spec?.avatars ? { selectedAvatars: opts.spec.avatars } : {}),
		...(opts.spec?.objects ? { selectedObjects: opts.spec.objects } : {}),
		...(opts.spec?.layout ? { layout: opts.spec.layout } : {}),
		...(opts.storylineId ? { sourceStorylineId: opts.storylineId } : {}),
		...(opts.generationId ? { sourceGenerationId: opts.generationId } : {}),
		rowShots: opts.hops.map(({ url }) => url),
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
	}));
	previewScene = { id: sceneId, before };
}

async function expandPreviewHops(
	hops: MergeAiHop[],
	targetKey: string,
	row: ShownRow,
): Promise<string[]> {
	if (hops.length === 0) return [];
	const want = normalizeMergeKey(targetKey);
	const firstBound = () => boundClips().find((c) => normalizeMergeKey(c.mergeKey ?? "") === want);
	if (!firstBound()) return [];

	const mediaIds: string[] = [];
	for (const hop of hops) {
		const id = await importPreviewMedia(hop.url, row);
		if (!id || !onCanvas(row)) return [];
		mediaIds.push(id);
	}

	const first = firstBound();
	if (!first) return [];
	shelveLaterShots(first.id);
	showFootage(first.id, { mediaId: mediaIds[0], inPoint: 0 }, true);
	const clipIds = hops.map((_, i) => (i === 0 ? first.id : laterShotId(first.id, i)));
	if (hops.length === 1) return clipIds;

	const extras = hops.slice(1).map((hop, i) => {
		const { mergeKey: _drop, ...rest } = first;
		return {
			...rest,
			id: clipIds[i + 1],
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
				afterClipId: clipIds[i],
			},
		};
	});

	shots = { clips: clipIds, files: mediaIds };
	notAnEdit(() => useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((track) => {
					const idx = track.clips.findIndex((c) => c.id === first.id);
					if (idx < 0) return track;
					const clips = [...track.clips];
					clips.splice(idx + 1, 0, ...extras);
					return { ...track, clips };
				}),
			},
			modifiedAt: Date.now(),
		},
	})));
	return clipIds;
}

interface ClipsWithRow {
	/** What is on the timeline, as `templateTimes` reads it. */
	clips: RowClip[];
	/** What the row put into each clip. */
	filled: Map<string, FilledClip>;
	/** The clip that stands for the template's: that one or, once it was deleted, the first that is left of it. */
	standsFor: Map<string, string>;
	/** The clips that go with the row. */
	gone: string[];
}

function clipsWithRow(project: Project): ClipsWithRow {
	const onTimeline = timelineClips(project).sort((a, b) => a.startTime - b.startTime);
	const filled: ClipsWithRow["filled"] = new Map();
	const standsFor: ClipsWithRow["standsFor"] = new Map();
	for (const c of onTimeline) {
		const snap = fillingOf(c.id, { footage: c });
		if (snap?.kind !== "media") continue;
		filled.set(c.id, snap);
		if (c.id === snap.clipId || !standsFor.has(snap.clipId)) standsFor.set(snap.clipId, c.id);
	}
	/** One of the row's shots, or what plays in the place of those its own template was saved with. */
	const ofShots = (c: Clip) =>
		shots?.clips.includes(c.id) ||
		(!shown?.clips.has(c.id) && !!shots?.files.includes(c.mediaId)) ||
		shelved.some(({ first }) => first.id === filled.get(c.id)?.clipId);
	const shotsEnd = Math.max(...onTimeline.filter(ofShots).map((c) => c.startTime + c.duration));

	const timeOf = (c: { id: string; startTime: number; duration: number }, as = c.id): RowClip => {
		const time = { start: c.startTime, length: c.duration };
		return { id: c.id, ...time, was: authoredTimes.get(as) ?? (shown?.clips.has(c.id) ? { authored: time, shown: time } : undefined) };
	};
	const range = ({ inPoint, outPoint }: Footage) => ({ from: inPoint, to: outPoint });
	const onBackdrop = new Set(project.timeline.tracks.flatMap((track) => (track.type === "background" ? track.clips : [])));
	const clips = [...(useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? []), ...graphicClips()].map((c) => timeOf(c));
	const gone: string[] = [];
	for (const c of onTimeline) {
		const snap = filled.get(c.id);
		const stands = !!snap && standsFor.get(snap.clipId) === c.id;
		// The template has one clip for all the shots: the others go, and whatever was made of any.
		if (ofShots(c) && !stands) {
			gone.push(c.id);
			continue;
		}
		const clip = timeOf(c, stands ? snap.clipId : c.id);
		clip.footage = !onBackdrop.has(c) && (c.timing?.length === "source" || !!snap?.around);
		if (snap) {
			const length = project.mediaLibrary.items.find((m) => m.id === snap.authored.mediaId)?.metadata?.duration || Number.POSITIVE_INFINITY;
			clip.file = { now: range(c), shown: range(snap.row), authored: range(snap.authored), length };
			clip.whole = ofShots(c) || c.mediaId !== snap.row.mediaId;
		}
		if (ofShots(c)) clip.length = shotsEnd - clip.start;
		clips.push(clip);
	}
	return { clips, filled, standsFor, gone };
}

/** `project` as the template is without the row, with what was changed meanwhile. Titles and graphics go back in their engines. */
function authored(project: Project): Project {
	const titleEngine = useEngineStore.getState().getTitleEngine();
	for (const { id, text } of titleEngine?.getAllTextClips() ?? []) {
		const snap = fillingOf(id, { text });
		if (snap?.kind === "text") titleEngine?.updateText(id, snap.authored);
	}
	const { clips, filled, standsFor, gone } = clipsWithRow(project);
	const back = new Map<string, (ClipTime & { footage?: Footage }) | null>(gone.map((id) => [id, null]));
	for (const [id, clip] of templateTimes(clips)) {
		const own = filled.get(id)?.authored;
		const footage = clip?.file && own && { mediaId: own.mediaId, inPoint: clip.file.from, outPoint: clip.file.to };
		back.set(id, clip && { start: clip.start, length: clip.length, footage });
	}
	const own = withShelvedShots(withClips(previewScene ? withAiScene(project, previewScene.id, previewScene.before) : project, back), standsFor);
	// Before the row was laid out nothing has another length.
	return authoredTimes.size > 0 ? fitted(own) : own;
}

/** Put every clip a row touched back to its authored content. */
export function restoreAuthoredContent(): void {
	if (runOwnsTheStore()) return;
	if (onCanvas(shown)) {
		notAnEdit(() => {
			detachPreviewAiScene();
			// The time in any case: what draws the titles goes by it.
			useProjectStore.setState(({ project }) => ({ project: { ...authored(project), modifiedAt: Date.now() } }));
		});
	}
	forgetRow();
}

/** Every clip the title and graphics engines hold, put back by the function this returns. */
function holdEngineClips(): () => void {
	const engines = useEngineStore.getState();
	const titles = engines.getTitleEngine();
	const graphics = engines.getGraphicsEngine();
	const texts = titles?.exportTextClips();
	const shapes = graphics?.getAllShapeClips();
	const svgs = graphics?.getAllSVGClips();
	const stickers = graphics?.getAllStickerClips();
	const lotties = graphics?.getAllLottieClips();
	const plugins = graphics?.getAllPluginClips();
	return () => {
		if (texts) titles?.loadTextClips(texts);
		if (shapes) graphics?.loadShapeClips(shapes);
		if (svgs) graphics?.loadSVGClips(svgs);
		if (stickers) graphics?.loadStickerClips(stickers);
		if (lotties) graphics?.loadLottieClips(lotties);
		if (plugins) graphics?.loadPluginClips(plugins);
	};
}

/**
 * What `read` makes of the open project as it is without the row. The row stays
 * on the canvas: the store, which the preview plays from, is not written, and
 * the engines have their clips back before anything else runs, so `read` may
 * not wait for anything.
 *
 * `forRow`: read for this row's own template, which has the project as it is
 * shown while that row is the one on the canvas. Its files play there too, so
 * nothing is cut to the length of the template's.
 */
export function withoutRow<T>(read: (project: Project) => T, forRow?: string): T {
	const { project } = useProjectStore.getState();
	if (!rowInTemplatesPlace() || (forRow && shown?.id === forRow)) return read(project);
	const putBack = holdEngineClips();
	try {
		return read(authored(project));
	} finally {
		putBack();
	}
}

/** Whatever the store holds now is not to be put back from here. */
function forgetRow(): void {
	shown = null;
	snapshots = [];
	authoredTimes = new Map();
	shots = null;
	shelved = [];
	previewScene = null;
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
 * Null when the row did not get there: another one was picked while its files
 * were fetched, or the template was left.
 */
export async function loadRowIntoEditor(
	values: Record<string, string> | null,
	opts?: {
		/** The row's id in the table: on a row's own template that row alone is saved as it is shown. */
		rowId?: string;
		hops?: MergeAiHop[];
		targetKey?: string;
		storylineId?: string;
		generationId?: string;
		storylineSpec?: MergeAiStorylineSpec;
	},
): Promise<RowPreviewResult | null> {
	const turn = ++asked;
	// What was changed until now is the template's own. Under the row no save would have it.
	if (values && !rowInTemplatesPlace() && !isRowsOwnTemplate(useProjectStore.getState().project.id, opts?.rowId)) await autoSaveManager.saveFirst(SAVE_WAIT_MS);
	if (turn !== asked) return null;
	if (runOwnsTheStore()) throw new Error(libraryTextText("rowPreview.duringRun"));
	// Always start from the authored template, so switching rows does not stack
	// one row's substitutions on top of another's.
	const changesAreTheTemplates = !rowInTemplatesPlace();
	restoreAuthoredContent();
	if (values && changesAreTheTemplates) autoSaveManager.markRowShown();
	const { project } = useProjectStore.getState();
	const engineClips = [...(useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? []), ...graphicClips()];
	const clips = new Set([...project.timeline.tracks.flatMap((track) => track.clips), ...engineClips].map((c) => c.id));
	const row: ShownRow = { on: project.id, id: opts?.rowId, clips };
	if (values) shown = row;

	const hops = (values && opts?.hops) || [];
	const shotsKey = normalizeMergeKey(opts?.targetKey ?? CLIP_SRC_MERGE_KEY);
	// Saved with the template, they stay as somebody left them there. And others take their place in the row's own
	// template once all are here, not the first alone: it is saved as it is shown.
	const hasShots = savedWithShots(hops.map(({ url }) => url), onTracks(project), readAiRecipes().aiScenes);
	let applied = values ? await applyRowValues(values, row, hasShots || (hops.length > 0 && inItsOwnTemplate()) ? shotsKey : null) : 0;
	const runs: FootageRun[] = [];
	if (values && onCanvas(row) && opts && hops.length > 0 && !hasShots) {
		const hopClipIds = await expandPreviewHops(hops, shotsKey, row);
		if (hopClipIds.length) {
			applied += Math.max(0, hopClipIds.length - 1);
			const own = timelineClips(useProjectStore.getState().project).find((c) => c.id === hopClipIds[0]);
			if (own) runs.push({ ids: hopClipIds, start: own.startTime, length: own.duration });
			attachPreviewAiScene({
				clipIds: hopClipIds,
				hops,
				spec: opts.storylineSpec,
				storylineId: opts.storylineId,
				generationId: opts.generationId,
			});
		}
	}
	const inputs = await collectTimedClips();
	// Measured, and meanwhile another one was asked for: what is shown is for that to say.
	if (values ? !onCanvas(row) : turn !== asked) return null;
	const laidOut = runs.length === 0 && hasLaterShots(timelineClips(useProjectStore.getState().project));
	const resolved = resolveClipTimings(laidOut ? inputs.map((c) => ({ ...c, timing: null })) : inputs, runs);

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

/** The row of the table that is on the canvas, when its caller said which one it is. */
export const shownRowId = (): string | undefined => (onCanvas(shown) ? shown?.id : undefined);

/** Whether the open project is shown as a row fills it, and not as it is. */
export function isRowPreviewActive(): boolean {
	if (!onCanvas(shown)) return false;
	return snapshots.length > 0 || [...authoredTimes.values()].some(({ authored, shown }) => !sameTime(authored, shown));
}

export interface PutIntoRowsClip {
	clipId: string;
	/** The words the title has now. */
	text?: string;
	/** The file the clip plays now. */
	mediaId?: string;
}

/** What somebody has put into the clips the row fills since it came. It goes with the row: that place is the table's. */
export function putIntoRowsClips(): PutIntoRowsClip[] {
	if (!onCanvas(shown)) return [];
	const titles = useEngineStore.getState().getTitleEngine();
	const clips = timelineClips(useProjectStore.getState().project);
	return snapshots.flatMap((snap): PutIntoRowsClip[] => {
		const { clipId } = snap;
		if (snap.kind === "text") {
			const text = titles?.getTextClip(clipId)?.text;
			return text === undefined || text === snap.row ? [] : [{ clipId, text }];
		}
		const mediaId = clips.find((c) => c.id === clipId)?.mediaId;
		return mediaId === undefined || mediaId === snap.row.mediaId ? [] : [{ clipId, mediaId }];
	});
}

/** Whether a row stands in the place of the template it was made from, which is then not what a save would write. */
export function rowInTemplatesPlace(): boolean {
	return isRowPreviewActive() && !inItsOwnTemplate();
}

/**
 * Another project takes the place of the open one, or the editor is left: the
 * row goes off the canvas, in this step. Until 2027-01 the row's own texts and
 * files were written into a template that was left with a row on it. A row's own
 * template (a fork) stays as it is shown.
 */
export function leaveRowPreview(): void {
	if (runOwnsTheStore()) return;
	asked++;
	if (rowInTemplatesPlace()) restoreAuthoredContent();
	forgetRow();
	measured = new Map();
	importedMedia = new Map();
	useMergeDataStore.getState().loadRow(null);
}
