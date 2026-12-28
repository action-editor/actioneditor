/**
 * Make a clip follow a tracked object: the object's path on the canvas is written as keyframes on
 * the clip, so the preview and the export both draw it. The tracking engine keeps which clip is
 * pinned to which track, but nothing that draws a frame reads that, so a pinned clip never moved.
 *
 * The keyframes are the clip's own: after either clip is moved or trimmed, pin it again. When the
 * canvas or the footage's place in it changes, they are written afresh (followPins); a pinned clip
 * moved or resized on the canvas follows its object from there (carryPin).
 */

import {
	type Clip,
	clipHonorsCanvasFit,
	getMotionTrackingEngine,
	normalizeCanvasFit,
	pictureToCanvas,
	resolveClipSource,
	type TrackedSource,
	type TrackingAttachment,
	type TrackingKeyframe,
} from "@actioneditor/core";
import { measureVideoSize } from "@/lib/media/measure-video-size";
import { getMotionTrackingBridge } from "../../bridges/motion-tracking-bridge";
import { useEngineStore } from "../../stores/engine-store";
import { commitPropertySnapshot, updateClipInPlaceWithoutHistory, useProjectStore } from "../../stores/project-store";
import {
	alignedEdge,
	type EditorClipInfo,
	findEditorClip,
	findLottieClip,
	type RawKF,
	readKeyframes,
	saveKeyframes,
} from "./editor-clips";

const PIN_KF_PREFIX = "pin:";
/** Keys a second along a path. */
const KEYS_PER_SEC = 10;
/** An object that changes less than this in size, or turns less than this many degrees, holds still: the rest is the tracker's noise. */
const STILL = { scale: 0.03, rotation: 2 };

/** The object at one moment of the clip that follows it. */
interface Moment {
	/** Seconds from that clip's start. */
	time: number;
	/** The object's centre, in canvas pixels. */
	x: number;
	y: number;
	/** Its size on the canvas and its turn in degrees, against the path's first moment. */
	scale: number;
	rotation: number;
}

/** The object at a frame of its track, between the measured frames either side. */
function objectAt(keyframes: TrackingKeyframe[], frame: number): TrackingKeyframe {
	const next = keyframes.findIndex((k) => k.frame >= frame);
	if (next === 0) return keyframes[0];
	if (next < 0) return keyframes[keyframes.length - 1];
	const [a, b] = [keyframes[next - 1], keyframes[next]];
	const mix = (from: number, to: number) => from + ((to - from) * (frame - a.frame)) / (b.frame - a.frame);
	return {
		frame,
		position: { x: mix(a.position.x, b.position.x), y: mix(a.position.y, b.position.y) },
		scale: mix(a.scale, b.scale),
		rotation: mix(a.rotation, b.rotation),
	};
}

/** The video a clip is from, and the second of it the clip starts on: an export can put a sharpened part in its place. */
function originalOf(clip: Clip): { id: string; start: number } {
	const s = useProjectStore.getState();
	const media = s.getMediaItem(clip.mediaId);
	const source = media && resolveClipSource(clip, media, s.project.mediaLibrary.items);
	return { id: source?.parent.id ?? clip.mediaId, start: source?.windowStartSec ?? clip.inPoint };
}

/** The footage a track was made on: its lane, and what a cut has left of it there. Null when it is gone. */
function footageOf(trackId: string) {
	const data = getMotionTrackingBridge().getTrack(trackId);
	const s = useProjectStore.getState();
	const lane = s.project.timeline.tracks.find((t) => t.clips.some((c) => c.id === data?.clipId));
	const footage = lane?.clips.find((c) => c.id === data?.clipId);
	if (!data || !lane || !footage) return null;
	const media = s.getMediaItem(footage.mediaId);
	const { id, start } = originalOf(footage);
	// A path saved without what it was measured on: the footage as it is now, its size (0 till then) once its file has been read.
	const { width, height, sizeAssumed } = media?.metadata ?? {};
	const source: TrackedSource = (data.source ??= { inPoint: start, width: 0, height: 0 });
	if (!source.width && width && height && !sizeAssumed) Object.assign(source, { width, height });
	const pieces = lane.clips.filter((c) => originalOf(c).id === id);
	return { data, source, lane, media, pieces: pieces.sort((a, b) => a.startTime - b.startTime) };
}

/** Read the size of footage whose file has not been read yet, for a path that needs it now. */
async function measureFootage(trackId: string): Promise<void> {
	const footage = footageOf(trackId);
	const file = footage?.media?.blob ?? footage?.media?.originalUrl;
	if (!footage || footage.source.width || !file) return;
	const size = await measureVideoSize(file);
	if (!size) throw new Error("The video could not be read, so where the object is in it is not known. Try again once the video plays.");
	Object.assign(footage.source, size);
}

/**
 * Where a tracked object is on the canvas while a clip is up, through the footage's own crop, fit,
 * zoom and speed. Empty when the clip is never up together with a tracked part of the footage.
 */
function pathOnCanvas(trackId: string, clip: EditorClipInfo): Moment[] {
	const footage = footageOf(trackId);
	const engine = useEngineStore.getState().getVideoEngine();
	if (!footage?.data.keyframes.length || !footage.source.width || !engine) return [];
	const { data, source, lane, media } = footage;
	const canvas = useProjectStore.getState().project.settings;
	const pieces = footage.pieces.filter((c) => c.id !== clip.id);
	const [first, last] = [data.keyframes[0].frame, data.keyframes[data.keyframes.length - 1].frame];

	const path: Moment[] = [];
	for (const piece of pieces) {
		const from = Math.max(clip.startTime, piece.startTime);
		const end = piece.startTime + piece.duration;
		// At a cut the picture is the next piece's already.
		const cut = pieces.some((p) => Math.abs(p.startTime - end) < 0.001);
		const to = Math.min(clip.startTime + clip.duration, cut ? end - 0.001 : end);
		const before = originalOf(piece).start - piece.inPoint;
		for (let i = 0; to > from && i <= Math.ceil((to - from) * KEYS_PER_SEC); i++) {
			const at = Math.min(from + i / KEYS_PER_SEC, to);
			const { sourceTime, transform } = engine.createClipRenderInfo(piece, at);
			// Frames count from the first one tracked; the last is on screen for a frame.
			const frame = (before + sourceTime - source.inPoint) * data.frameRate;
			if (frame < first - 0.01 || frame > last + 1) continue;
			const object = objectAt(data.keyframes, frame);
			const fit = clipHonorsCanvasFit(lane.type, media?.type) ? normalizeCanvasFit(transform.fitMode) : "contain";
			const on = pictureToCanvas(transform, source, canvas, fit, object.position);
			path.push({
				time: Math.round((at - clip.startTime) * 1000) / 1000,
				x: on.x,
				y: on.y,
				scale: object.scale * on.scale,
				rotation: (object.rotation * 180) / Math.PI + (transform.rotation ?? 0),
			});
		}
	}
	const start = path[0];
	return path.map((p) => ({ ...p, scale: p.scale / (start.scale || 1), rotation: p.rotation - start.rotation }));
}

export interface PinOptions {
	/** From the object's centre to the clip's, in canvas pixels. One side alone leaves the other as the clip is pinned there now. */
	offset?: { x?: number; y?: number };
	/** Grow, shrink and turn with the object. A clip with keyframes of its own for that keeps them. */
	applyScale?: boolean;
	applyRotation?: boolean;
	/** A motion's frame around the clip, which goes where the clip goes. */
	frameClipId?: string;
}

export type Followed = "position" | "scale" | "rotation";

/** Pin a clip to a track, whatever moved it before. Answers what of the object it follows. */
export async function pinClipToTrack(clipId: string, trackId: string, opts: PinOptions = {}): Promise<Followed[]> {
	const clip = findEditorClip(clipId) ?? (await findLottieClip(clipId));
	if (!clip) throw new Error(`No clip "${clipId}".`);
	const bridge = getMotionTrackingBridge();
	if (bridge.getTrack(trackId)?.clipId === clipId) {
		throw new Error("A clip can't follow an object in its own picture. Choose the clip that should follow it.");
	}
	await measureFootage(trackId);
	const path = pathOnCanvas(trackId, clip);
	if (path.length < 2) {
		throw new Error("The clip is never on screen together with the tracked part of the footage, so there is nothing to follow.");
	}

	const now = opts.offset && pinOf(clip);
	const beside = now && now.trackId === trackId ? now.offset : { x: 0, y: 0 };
	const pin: TrackingAttachment = {
		elementId: clipId,
		trackId,
		offset: { x: opts.offset?.x ?? beside.x, y: opts.offset?.y ?? beside.y },
		applyScale: opts.applyScale !== false,
		applyRotation: opts.applyRotation !== false,
	};
	// Before the keyframes, whose write is what gets the project saved.
	bridge.applyTrackingToElement(trackId, clipId, pin.offset);
	bridge.setApplyScale(clipId, pin.applyScale);
	bridge.setApplyRotation(clipId, pin.applyRotation);
	lastSeen.set(clipId, whatPlaces(pin));
	return writePath(clip, pin, path, opts.frameClipId ? findEditorClip(opts.frameClipId) : null, saveKeyframes);
}

/** Write a pinned clip's path on it, and on its motion's frame. Answers what of the object it follows. */
function writePath(
	clip: EditorClipInfo,
	{ offset, applyScale, applyRotation }: TrackingAttachment,
	path: Moment[],
	frame: EditorClipInfo | null,
	save: typeof saveKeyframes,
): Followed[] {
	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const others = (info: EditorClipInfo) =>
		readKeyframes(info).filter((k) => !k.id.startsWith(PIN_KF_PREFIX) && !k.property.startsWith("position."));
	const own = new Set(others(clip).map((k) => k.property));
	const grows = applyScale && !own.has("scale.x") && !own.has("scale.y") && path.some((p) => Math.abs(p.scale - 1) > STILL.scale);
	const turns = applyRotation && !own.has("rotation") && path.some((p) => Math.abs(p.rotation) > STILL.rotation);

	/** The centre a clip rests at, in canvas pixels. */
	const restOf = ({ kind, transform }: EditorClipInfo) => {
		const box = transform.fitBox ?? { x: 0, y: 0, w: 1, h: 1 };
		return kind === "media"
			? { x: (box.x + box.w / 2) * W + transform.position.x, y: (box.y + box.h / 2) * H + transform.position.y }
			: { x: transform.position.x * W, y: transform.position.y * H };
	};
	for (const info of frame ? [clip, frame] : [clip]) {
		const [rest, at] = [restOf(info), restOf(clip)];
		const width = info.kind === "text" ? drawnTextWidth(info.id) * info.transform.scale.x : 0;
		const { scale, rotation, position } = info.transform;
		const keys: RawKF[] = [];
		const push = (time: number, property: string, value: number) =>
			keys.push({ id: `${PIN_KF_PREFIX}${property}:${keys.length}`, time, property, value, easing: "linear" });
		for (const p of path) {
			const size = grows ? p.scale : 1;
			const x = p.x + offset.x + (info === clip ? alignedEdge(info, width * size) : rest.x - at.x);
			const y = p.y + offset.y + (info === clip ? 0 : rest.y - at.y);
			// A media clip keys pixels from where it is fitted, everything else a place on the canvas.
			push(p.time, "position.x", info.kind === "media" ? x - (rest.x - position.x) : x / W);
			push(p.time, "position.y", info.kind === "media" ? y - (rest.y - position.y) : y / H);
			if (grows) {
				push(p.time, "scale.x", scale.x * size);
				push(p.time, "scale.y", scale.y * size);
			}
			if (turns) push(p.time, "rotation", (rotation ?? 0) + p.rotation);
		}
		save(info, [...others(info), ...keys]);
	}

	return ["position", ...(grows ? (["scale"] as const) : []), ...(turns ? (["rotation"] as const) : [])];
}

function drawnTextWidth(clipId: string): number {
	const clip = useProjectStore.getState().getTextClip(clipId);
	const engine = useEngineStore.getState().getTitleEngine();
	return clip && engine ? engine.measureText(clip.text, clip.style, clip.style.maxWidth).width : 0;
}

/** How a clip is pinned; undefined when it follows nothing, or when the pin was undone. */
export function pinOf(info: EditorClipInfo): TrackingAttachment | undefined {
	return readKeyframes(info).some((k) => k.id.startsWith(PIN_KF_PREFIX))
		? getMotionTrackingBridge().getAttachment(info.id)
		: undefined;
}

/** Whether the path on a clip is still the one its pin wrote: a person can have drawn another over it. */
function onPinnedPath(info: EditorClipInfo): boolean {
	return readKeyframes(info).some((k) => k.id.startsWith(`${PIN_KF_PREFIX}position.`));
}

/** What a move or resize on the canvas began with, for a clip pinned to an object. */
export interface PinnedEdit {
	offset: { x: number; y: number };
	/** Its size at rest, when it grows and shrinks with the object. */
	scale: { x: number; y: number } | null;
	/** The frame its motion draws around it, which goes where it goes. */
	frame: { info: EditorClipInfo; keyframes: RawKF[] } | null;
}

export function beginPinnedEdit(clipId: string): PinnedEdit | null {
	const clip = findEditorClip(clipId);
	const pin = clip && onPinnedPath(clip) ? pinOf(clip) : undefined;
	if (!clip || !pin) return null;
	const grows = readKeyframes(clip).some((k) => k.id.startsWith(`${PIN_KF_PREFIX}scale.`));
	const frame = findEditorClip(useProjectStore.getState().project.motion?.clips[clipId]?.frameClipId ?? "");
	return { offset: pin.offset, scale: grows ? clip.transform.scale : null, frame: frame && { info: frame, keyframes: readKeyframes(frame) } };
}

/**
 * A pinned clip was moved or resized on the canvas, its keyframes with it: it follows the object from there.
 * `from` and `next` are how it was and is drawn at the playhead, in its own units. Answers its new size at rest.
 */
export function carryPin(
	clipId: string,
	began: PinnedEdit,
	from: { x: number; y: number; scaleX: number; scaleY: number },
	next: { position?: { x: number; y: number }; scale?: { x: number; y: number } },
): { x: number; y: number } | null {
	const clip = findEditorClip(clipId);
	const pin = clip && pinOf(clip);
	if (!clip || !pin) return null;
	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const pixels = clip.kind === "media" ? { x: 1, y: 1 } : { x: W, y: H };
	const by = { x: ((next.position?.x ?? from.x) - from.x) * pixels.x, y: ((next.position?.y ?? from.y) - from.y) * pixels.y };
	const width = drawnTextWidth(clipId);
	const edge = alignedEdge(clip, width * from.scaleX) - alignedEdge(clip, width * (next.scale?.x ?? from.scaleX));
	getMotionTrackingBridge().setTrackingOffset(clipId, { x: began.offset.x + by.x + edge, y: began.offset.y + by.y });
	lastSeen.set(clipId, whatPlaces(pin));
	if (began.frame && (by.x || by.y)) {
		const moved: Record<string, number> = { [`${PIN_KF_PREFIX}position.x`]: by.x / W, [`${PIN_KF_PREFIX}position.y`]: by.y / H };
		saveKeyframes(began.frame.info, began.frame.keyframes.map((k) => ({ ...k, value: k.value + (moved[k.id.slice(0, k.id.lastIndexOf(":"))] ?? 0) })));
	}
	return began.scale && next.scale
		? { x: began.scale.x * (next.scale.x / (from.scaleX || 1)), y: began.scale.y * (next.scale.y / (from.scaleY || 1)) }
		: null;
}

export interface Follower {
	id: string;
	kind: EditorClipInfo["kind"];
	/** A text's words, a file's name; empty for a clip that has neither. */
	name: string;
	startTime: number;
	pin?: TrackingAttachment;
}

/** The clips that can follow a tracked object: up at the same time as its footage, and not the footage itself. */
export function followersFor(trackId: string): Follower[] {
	const s = useProjectStore.getState();
	const graphics = useEngineStore.getState().getGraphicsEngine();
	const footage = findEditorClip(getMotionTrackingBridge().getTrack(trackId)?.clipId ?? "");
	if (!footage) return [];
	const pictures = s.project.timeline.tracks.filter((t) => t.type === "video" || t.type === "image");
	const clips = [
		...[
			...s.getAllTextClips(),
			...(graphics?.getAllShapeClips() ?? []),
			...(graphics?.getAllSVGClips() ?? []),
			...(graphics?.getAllStickerClips() ?? []),
			...pictures.flatMap((t) => t.clips),
		].map((c) => findEditorClip(c.id)),
		...(graphics?.getAllLottieClips() ?? []).map((c): EditorClipInfo => ({ ...c, kind: "lottie" })),
	];
	return clips
		.filter((c) => c !== null)
		.filter((c) => c.id !== footage.id && c.startTime < footage.startTime + footage.duration && footage.startTime < c.startTime + c.duration)
		.sort((a, b) => a.startTime - b.startTime)
		.map((c) => ({
			id: c.id,
			kind: c.kind,
			name: s.getTextClip(c.id)?.text ?? s.getMediaItem(c.mediaId ?? "")?.name ?? "",
			startTime: c.startTime,
			pin: pinOf(c),
		}));
}

/** What each pinned clip's path was last worked out from. */
const lastSeen = new Map<string, Map<string, unknown>>();
/** The clips being written: two that follow objects in each other's pictures are written once each. */
const writing = new Set<string>();

/** All that places a pinned clip's object on the canvas besides the timing, to tell whether any of it changed. */
function whatPlaces({ trackId, offset, applyScale, applyRotation }: TrackingAttachment): Map<string, unknown> {
	const { width, height } = useProjectStore.getState().project.settings;
	const footage = footageOf(trackId);
	const seen = new Map<string, unknown>([
		["pin", [offset.x, offset.y, applyScale, applyRotation].join()],
		["canvas", [width, height].join()],
	]);
	if (footage?.source.width) seen.set("source", Object.values(footage.source).join());
	for (const c of footage?.pieces ?? []) seen.set(`${c.id} place`, c.transform).set(`${c.id} keys`, c.keyframes);
	return seen;
}

/** An undo of another edit of the footage puts back copies: the same content in new objects is no change. */
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * Keep pinned clips on their objects when the canvas changes, or the footage is cropped, zoomed, fitted
 * or moved in it: the path is worked out afresh, as if the clip were pinned again. An undo brings the
 * canvas or the footage back, and the path with it, so this adds no undo step. Opening a project writes
 * nothing.
 */
export function followPins(): void {
	const tracking = getMotionTrackingEngine();
	const { project } = useProjectStore.getState();
	for (const pin of tracking.getTrackIds().flatMap((id) => tracking.getAttachmentsForTrack(id))) {
		const id = pin.elementId;
		const [before, now] = [lastSeen.get(id), whatPlaces(pin)];
		// Footage that is gone, or not read yet: what changes on it counts once it is there.
		if (before && !now.has("source")) continue;
		lastSeen.set(id, now);
		if (writing.has(id) || ![...now].some(([what, value]) => before?.has(what) && !same(before.get(what), value))) continue;
		const lottie = useEngineStore.getState().getGraphicsEngine()?.getLottieClip(id);
		const clip = findEditorClip(id) ?? (lottie ? { ...lottie, kind: "lottie" as const } : null);
		const path = clip && onPinnedPath(clip) ? pathOnCanvas(pin.trackId, clip) : [];
		if (!clip || path.length < 2) continue;
		writing.add(id);
		try {
			writePath(clip, pin, path, findEditorClip(project.motion?.clips[id]?.frameClipId ?? ""), saveQuietly);
		} finally {
			writing.delete(id);
		}
	}
}

/** Another project is open: what was seen of the last one's pins says nothing about its own. */
export function forgetPins(): void {
	lastSeen.clear();
}

/** Keyframes written with no undo step, on a clip that has a path already. */
function saveQuietly(info: EditorClipInfo, keyframes: RawKF[]): void {
	const all = [...keyframes].sort((a, b) => a.time - b.time) as never[];
	const had = readKeyframes(info);
	if (!had.some((k) => k.id.startsWith(PIN_KF_PREFIX)) || JSON.stringify(had) === JSON.stringify(all)) return;
	const { getState, setState } = useProjectStore;
	// An edit of the clip that is still settling is a step with the path it was made on.
	if (!getState().actionHistory.getCurrentGroupId()) commitPropertySnapshot(info.id);
	if (info.kind === "media") {
		updateClipInPlaceWithoutHistory(getState, setState, info.id, (c) => ({ ...c, keyframes: all }));
		return;
	}
	const engines = useEngineStore.getState();
	const graphics = engines.getGraphicsEngine();
	const graphic =
		graphics?.getShapeClip(info.id) ?? graphics?.getSVGClip(info.id) ?? graphics?.getStickerClip(info.id) ?? graphics?.getLottieClip(info.id);
	if (graphic) graphics?.replaceGraphicClip(info.id, { ...graphic, keyframes: all });
	else engines.getTitleEngine()?.updateTextClip(info.id, { keyframes: all });
	setState({ project: { ...getState().project, modifiedAt: Date.now() } });
}

/** Take a clip and its frame off the object they follow: they go back to where they rest. */
export async function unpinClip(clipId: string, frameClipId?: string): Promise<void> {
	getMotionTrackingBridge().removeAttachment(clipId);
	for (const id of [clipId, frameClipId]) {
		const info = id ? (findEditorClip(id) ?? (await findLottieClip(id))) : null;
		if (info) saveKeyframes(info, readKeyframes(info).filter((k) => !k.id.startsWith(PIN_KF_PREFIX)));
	}
}
