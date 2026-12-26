/**
 * Small store helpers the motion layer shares: find a clip of any kind, get a
 * track to put a piece on, time a clip, import a URL into the media library,
 * and the SFX track that the kinds' default sounds live on.
 */

import type { Track, Transform } from "@actioneditor/core";
import type { MotionEasing } from "@/lib/template/components/motion";
import { SFX_TRACK_NAME } from "@/lib/template/components/motion-sound";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";

export type EditorClipKind =
	| "media"
	| "text"
	| "svg"
	| "shape"
	| "sticker"
	| "lottie";

export interface EditorClipInfo {
	id: string;
	kind: EditorClipKind;
	trackId?: string;
	startTime: number;
	duration: number;
	transform: Transform;
	/** Media clips only. */
	mediaId?: string;
	mediaType?: "video" | "image" | "audio";
}

const DEFAULT_TRANSFORM: Transform = {
	position: { x: 0, y: 0 },
	scale: { x: 1, y: 1 },
	rotation: 0,
	anchor: { x: 0.5, y: 0.5 },
	opacity: 1,
};

/** Locate a clip on the timeline or in the title/graphics engines. */
export function findEditorClip(clipId: string): EditorClipInfo | null {
	const s = useProjectStore.getState();
	for (const track of s.project.timeline.tracks) {
		const clip = track.clips.find((c) => c.id === clipId);
		if (clip) {
			const media = s.getMediaItem(clip.mediaId);
			return {
				id: clipId,
				kind: "media",
				trackId: track.id,
				startTime: clip.startTime,
				duration: clip.duration,
				transform: { ...DEFAULT_TRANSFORM, ...(clip.transform ?? {}) },
				mediaId: clip.mediaId,
				mediaType:
					media?.type === "video" || media?.type === "image" || media?.type === "audio"
						? media.type
						: undefined,
			};
		}
	}
	const engineClip = (
		kind: EditorClipKind,
		clip:
			| {
					id: string;
					trackId?: string;
					startTime: number;
					duration: number;
					transform: Transform;
			  }
			| undefined
			| null,
	): EditorClipInfo | null =>
		clip
			? {
					id: clip.id,
					kind,
					trackId: clip.trackId,
					startTime: clip.startTime,
					duration: clip.duration,
					transform: { ...DEFAULT_TRANSFORM, ...clip.transform },
				}
			: null;
	return (
		engineClip("text", s.getTextClip(clipId)) ??
		engineClip("svg", s.getSVGClip(clipId)) ??
		engineClip("shape", s.getShapeClip(clipId)) ??
		engineClip("sticker", s.getStickerClip(clipId)) ??
		null
	);
}

/** The lottie engine is not reachable synchronously, hence the separate lookup. */
export async function findLottieClip(
	clipId: string,
): Promise<EditorClipInfo | null> {
	try {
		const { graphicsEngine } = await import("@actioneditor/core");
		const clip = graphicsEngine.getLottieClip(clipId);
		if (!clip) return null;
		return {
			id: clip.id,
			kind: "lottie",
			trackId: clip.trackId,
			startTime: clip.startTime,
			duration: clip.duration,
			transform: { ...DEFAULT_TRANSFORM, ...clip.transform },
		};
	} catch {
		return null;
	}
}

export type RawKF = {
	id: string;
	time: number;
	property: string;
	value: number;
	easing: string;
};

export function readKeyframes(info: EditorClipInfo): RawKF[] {
	const s = useProjectStore.getState();
	const clipOf = {
		text: () => s.getTextClip(info.id),
		svg: () => s.getSVGClip(info.id),
		shape: () => s.getShapeClip(info.id),
		sticker: () => s.getStickerClip(info.id),
		lottie: () => useEngineStore.getState().getGraphicsEngine()?.getLottieClip(info.id),
		media: () => s.project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === info.id),
	}[info.kind];
	return ((clipOf() as { keyframes?: RawKF[] } | undefined)?.keyframes ?? []) as RawKF[];
}

export function saveKeyframes(info: EditorClipInfo, keyframes: RawKF[]): void {
	const s = useProjectStore.getState();
	const all = [...keyframes].sort((a, b) => a.time - b.time) as never;
	if (info.kind === "text") s.updateTextClipKeyframes(info.id, all);
	else if (info.kind === "media") s.updateClipKeyframes(info.id, all);
	else s.updateGraphicClipKeyframes(info.id, all);
}

/**
 * From the centre of a clip's box to the point it is drawn from: left-aligned text is drawn from the
 * box's left edge and right-aligned text from its right one (lib/editor/text-clip-position.ts).
 */
export function alignedEdge(info: EditorClipInfo, width: number): number {
	if (info.kind !== "text") return 0;
	const align = useProjectStore.getState().getTextClip(info.id)?.style.textAlign;
	return align === "left" ? -width / 2 : align === "right" ? width / 2 : 0;
}

function overlaps(
	aStart: number,
	aDur: number,
	bStart: number,
	bDur: number,
): boolean {
	return aStart < bStart + bDur && bStart < aStart + aDur;
}

/**
 * Whether anything on the track overlaps [start, start+duration). Text and
 * graphics clips live in their engines, not in `track.clips`, so a text track
 * with a title running the whole video looked empty here and a keyword pop
 * landed on top of it; they are counted by their `trackId`.
 */
function trackBusyAt(track: Track, start: number, duration: number): boolean {
	const busy = (c: { startTime: number; duration: number }) =>
		overlaps(c.startTime, c.duration, start, duration);
	if (track.clips.some(busy)) return true;
	const engines = useEngineStore.getState();
	const onTrack = (c: { trackId?: string; startTime: number; duration: number }) =>
		c.trackId === track.id && busy(c);
	if (engines.getTitleEngine()?.getAllTextClips().some(onTrack)) return true;
	const graphics = engines.getGraphicsEngine();
	if (!graphics) return false;
	return (
		graphics.getAllShapeClips().some(onTrack) ||
		graphics.getAllSVGClips().some(onTrack) ||
		graphics.getAllStickerClips().some(onTrack) ||
		graphics.getAllLottieClips().some(onTrack) ||
		graphics.getAllPluginClips().some(onTrack)
	);
}

/**
 * A track of `type` free over [start, start+duration), creating one when every
 * existing track of that type is busy there. `name` pins a named track (the
 * SFX lane) rather than the first free one.
 */
/**
 * A track of `type` with room at `start`, or a new one. Tracks draw
 * highest-index-first, so a visual track is reused only when it sits above
 * every footage track and a new one goes on top (index 0), the way the rest
 * of the editor adds graphics and text tracks; an audio lane goes anywhere.
 */
export async function ensureTrack(
	type: Track["type"],
	start: number,
	duration: number,
	name?: string,
): Promise<string | undefined> {
	const s = useProjectStore.getState();
	const tracks = s.project.timeline.tracks;
	const visual = type !== "audio";
	const footageAt = tracks.findIndex((t) =>
		t.clips.some((c) => {
			const media = s.getMediaItem(c.mediaId);
			return media?.type === "video" || media?.type === "image";
		}),
	);
	const aboveFootage = (i: number) => !visual || footageAt < 0 || i < footageAt;
	if (name) {
		const named = tracks.find((t) => t.type === type && t.name === name);
		if (named) return named.id;
	} else {
		const free = tracks.find(
			(t, i) => t.type === type && aboveFootage(i) && !trackBusyAt(t, start, duration),
		);
		if (free) return free.id;
	}
	const before = new Set(tracks.map((t) => t.id));
	const res = await s.addTrack(type, visual ? 0 : undefined);
	if (!res.success) return undefined;
	const created = useProjectStore
		.getState()
		.project.timeline.tracks.find((t) => !before.has(t.id));
	if (created && name) useProjectStore.getState().renameTrack(created.id, name);
	return created?.id;
}

/** The audio lane the kinds' default sounds go on. */
export function ensureSfxTrack(): Promise<string | undefined> {
	return ensureTrack("audio", 0, 0, SFX_TRACK_NAME);
}

/** Drop the SFX lane once nothing is left on it. */
export async function dropSfxTrackIfEmpty(): Promise<void> {
	const s = useProjectStore.getState();
	const track = s.project.timeline.tracks.find(
		(t) => t.type === "audio" && t.name === SFX_TRACK_NAME,
	);
	if (track && track.clips.length === 0) await s.removeTrack(track.id);
}

export function setTimelineClipTiming(
	clipId: string,
	startTime: number,
	duration: number,
	inPoint = 0,
): void {
	const project = useProjectStore.getState().project;
	const tracks = project.timeline.tracks.map((t) => ({
		...t,
		clips: t.clips.map((c) =>
			c.id === clipId
				? { ...c, startTime, duration, inPoint, outPoint: inPoint + duration }
				: c,
		),
	}));
	useProjectStore.setState({
		project: {
			...project,
			timeline: { ...project.timeline, tracks },
			modifiedAt: Date.now(),
		},
	});
}

export function bumpTimelineDuration(end: number): void {
	const project = useProjectStore.getState().project;
	if (end <= (project.timeline.duration ?? 0)) return;
	useProjectStore.setState({
		project: {
			...project,
			timeline: { ...project.timeline, duration: end },
			modifiedAt: Date.now(),
		},
	});
}

function setMediaOriginalUrl(mediaId: string, url: string): void {
	const project = useProjectStore.getState().project;
	const items = project.mediaLibrary.items.map((m) =>
		m.id === mediaId ? { ...m, originalUrl: url } : m,
	);
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items },
			modifiedAt: Date.now(),
		},
	});
}

/**
 * A media library id, or a URL fetched into the library. Returns the media id.
 * A URL already in the library (by originalUrl) is reused rather than fetched
 * again, which is what keeps six keyword pops from six copies of one sound.
 */
export async function resolveMedia(
	src: string,
	expect: "video" | "image" | "audio",
): Promise<string | null> {
	const s = useProjectStore.getState();
	const byId = s.getMediaItem(src);
	if (byId) return byId.id;
	const absolute = toAbsoluteUrl(src);
	const existing = s.project.mediaLibrary.items.find(
		(m) => m.originalUrl === absolute || m.originalUrl === src,
	);
	if (existing) return existing.id;
	try {
		const res = await fetch(absolute, { credentials: "omit" });
		if (!res.ok) return null;
		const blob = await res.blob();
		const fallback =
			expect === "video"
				? "video/mp4"
				: expect === "audio"
					? "audio/wav"
					: "image/jpeg";
		const mime = blob.type || fallback;
		const ext = mime.split("/")[1]?.split(";")[0] || "bin";
		const name = `${absolute.split("/").pop()?.split("?")[0] || "graphic"}`;
		const file = new File([blob], name.includes(".") ? name : `${name}.${ext}`, {
			type: mime,
		});
		const before = new Set(s.project.mediaLibrary.items.map((i) => i.id));
		const imported = await useProjectStore.getState().importMedia(file);
		if (!imported.success) return null;
		const created = useProjectStore
			.getState()
			.project.mediaLibrary.items.find((i) => !before.has(i.id));
		if (!created) return null;
		setMediaOriginalUrl(created.id, absolute);
		return created.id;
	} catch {
		return null;
	}
}

export function toAbsoluteUrl(src: string): string {
	if (/^(https?:|data:|blob:|local:)/i.test(src)) return src;
	if (typeof location !== "undefined" && src.startsWith("/"))
		return `${location.origin}${src}`;
	return src;
}

/** Add a media clip and return its id. */
export async function addTimelineClip(
	trackId: string,
	mediaId: string,
	start: number,
): Promise<string | null> {
	const track = useProjectStore
		.getState()
		.project.timeline.tracks.find((t) => t.id === trackId);
	const before = new Set((track?.clips ?? []).map((c) => c.id));
	const added = await useProjectStore.getState().addClip(trackId, mediaId, start);
	if (!added.success) return null;
	const created = useProjectStore
		.getState()
		.project.timeline.tracks.find((t) => t.id === trackId)
		?.clips.find((c) => !before.has(c.id));
	return created?.id ?? null;
}

export function dbToLinear(db: number): number {
	return Math.max(0, Math.min(4, 10 ** (db / 20)));
}

/** The engine's easing name for a motion easing. */
export function engineEasing(
	easing: MotionEasing,
): "linear" | "ease-in" | "ease-out" | "ease-in-out" | "easeOutBack" | "easeOutBounce" {
	switch (easing) {
		case "linear":
			return "linear";
		case "ease-in":
			return "ease-in";
		case "ease-in-out":
			return "ease-in-out";
		case "back-out":
			return "easeOutBack";
		case "bounce-out":
			return "easeOutBounce";
		default:
			return "ease-out";
	}
}

/** The first video or image clip (not the backdrop) under `sec`. */
export function footageClipAt(
	sec: number,
	excludeId?: string,
): EditorClipInfo | null {
	const s = useProjectStore.getState();
	for (const track of s.project.timeline.tracks) {
		if (track.type !== "video" && track.type !== "image") continue;
		for (const clip of track.clips) {
			if (clip.id === excludeId) continue;
			if (sec >= clip.startTime && sec < clip.startTime + clip.duration) {
				return findEditorClip(clip.id);
			}
		}
	}
	return null;
}
