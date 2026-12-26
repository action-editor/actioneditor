/**
 * Make a clip follow a tracked object: the object's path on the canvas is written as keyframes on
 * the clip, so the preview and the export both draw it. The tracking engine keeps which clip is
 * pinned to which track, but nothing that draws a frame reads that, so a pinned clip never moved.
 *
 * The keyframes are the clip's own: after either clip is moved or trimmed, pin it again.
 */

import {
	clipHonorsCanvasFit,
	normalizeCanvasFit,
	pictureToCanvas,
	type TrackingAttachment,
	type TrackingKeyframe,
} from "@actioneditor/core";
import { getMotionTrackingBridge } from "../../bridges/motion-tracking-bridge";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";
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

/**
 * Where a tracked object is on the canvas while a clip is up, through the footage's own crop, fit,
 * zoom and speed. Empty when the clip is never up together with a tracked part of the footage.
 */
function pathOnCanvas(trackId: string, clip: EditorClipInfo): Moment[] {
	const data = getMotionTrackingBridge().getTrack(trackId);
	const s = useProjectStore.getState();
	const canvas = s.project.settings;
	const lane = s.project.timeline.tracks.find((t) => t.clips.some((c) => c.id === data?.clipId));
	const footage = lane?.clips.find((c) => c.id === data?.clipId);
	const engine = useEngineStore.getState().getVideoEngine();
	if (!data?.keyframes.length || !lane || !footage || !engine) return [];
	const media = s.getMediaItem(footage.mediaId);
	const source = { width: media?.metadata.width || canvas.width, height: media?.metadata.height || canvas.height };
	const [first, last] = [data.keyframes[0].frame, data.keyframes[data.keyframes.length - 1].frame];
	const from = Math.max(clip.startTime, footage.startTime);
	const to = Math.min(clip.startTime + clip.duration, footage.startTime + footage.duration);

	const path: Moment[] = [];
	for (let i = 0; i <= Math.ceil((to - from) * KEYS_PER_SEC); i++) {
		const at = Math.min(from + i / KEYS_PER_SEC, to);
		const { sourceTime, transform } = engine.createClipRenderInfo(footage, at);
		// Frames count from the footage's first visible one; the last is on screen for a frame.
		const frame = (sourceTime - footage.inPoint) * data.frameRate;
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
	const start = path[0];
	return path.map((p) => ({ ...p, scale: p.scale / (start.scale || 1), rotation: p.rotation - start.rotation }));
}

export interface PinOptions {
	/** From the object's centre to the clip's, in canvas pixels. */
	offset?: { x: number; y: number };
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
	const path = pathOnCanvas(trackId, clip);
	if (path.length < 2) {
		throw new Error("The clip is never on screen together with the tracked part of the footage, so there is nothing to follow.");
	}

	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const offset = opts.offset ?? { x: 0, y: 0 };
	const others = (info: EditorClipInfo) =>
		readKeyframes(info).filter((k) => !k.id.startsWith(PIN_KF_PREFIX) && !k.property.startsWith("position."));
	const own = new Set(others(clip).map((k) => k.property));
	const grows =
		opts.applyScale !== false && !own.has("scale.x") && !own.has("scale.y") && path.some((p) => Math.abs(p.scale - 1) > STILL.scale);
	const turns = opts.applyRotation !== false && !own.has("rotation") && path.some((p) => Math.abs(p.rotation) > STILL.rotation);

	// Before the keyframes, whose write is what gets the project saved.
	bridge.applyTrackingToElement(trackId, clipId, offset);
	bridge.setApplyScale(clipId, opts.applyScale !== false);
	bridge.setApplyRotation(clipId, opts.applyRotation !== false);

	/** The centre a clip rests at, in canvas pixels. */
	const restOf = ({ kind, transform }: EditorClipInfo) => {
		const box = transform.fitBox ?? { x: 0, y: 0, w: 1, h: 1 };
		return kind === "media"
			? { x: (box.x + box.w / 2) * W + transform.position.x, y: (box.y + box.h / 2) * H + transform.position.y }
			: { x: transform.position.x * W, y: transform.position.y * H };
	};
	const frame = opts.frameClipId ? findEditorClip(opts.frameClipId) : null;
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
		saveKeyframes(info, [...others(info), ...keys]);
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

/** Take a clip and its frame off the object they follow: they go back to where they rest. */
export async function unpinClip(clipId: string, frameClipId?: string): Promise<void> {
	getMotionTrackingBridge().removeAttachment(clipId);
	for (const id of [clipId, frameClipId]) {
		const info = id ? (findEditorClip(id) ?? (await findLottieClip(id))) : null;
		if (info) saveKeyframes(info, readKeyframes(info).filter((k) => !k.id.startsWith(PIN_KF_PREFIX)));
	}
}
