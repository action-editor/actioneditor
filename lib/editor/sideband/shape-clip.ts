/**
 * Live shape geometry → its `_shotstack.shapeClipData` entry.
 *
 * A shape lives in the GraphicsEngine, and the template writer only sees its
 * side-band entry. The importer encodes a shape's pixel size as
 * `transform.scale = entry.scale * (width / baseSize)` over a base square of
 * `min(cw, ch) * 0.15`; this inverts that to recover width and height, and
 * inverts the anchor offset to recover the ShotStack position.
 *
 * It used to live only in the editor host's Save button. Every other save — an
 * agent's `editor_save_template`, a park save, a generation run — goes through
 * `saveProjectAsTemplate`, which never ran it, so a shape sized with
 * `editor_add_shape` sizeX/sizeY (or resized by `editor_set_props`) was written
 * with the size it was created at: the 15% base square, 162×162 on a 1080 canvas.
 */

import { keyframesForSideband } from "./keyframes";

type Json = Record<string, unknown>;

export const SHAPE_BASE_FRACTION = 0.15;

export interface LiveShapeLike {
	id: string;
	trackId?: string;
	startTime?: number;
	duration?: number;
	transform?: {
		position?: { x?: number; y?: number };
		scale?: { x?: number; y?: number };
		opacity?: number;
		rotation?: number;
	};
	keyframes?: unknown;
}

/** `entry` with the live clip's size, position, opacity, rotation and keyframes written in. */
export function syncShapeGeometry(
	entry: Json,
	clip: LiveShapeLike,
	canvas: { width?: number; height?: number },
): Json {
	const cw = canvas.width || 1080;
	const ch = canvas.height || 1080;
	const baseSize = Math.min(cw, ch) * SHAPE_BASE_FRACTION;
	const importScale = (entry.scale as number) || 1;
	const sx = Math.abs(clip.transform?.scale?.x ?? 1);
	const sy = Math.abs(clip.transform?.scale?.y ?? 1);
	const newW = Math.max(1, Math.round((sx / importScale) * baseSize));
	const newH = Math.max(1, Math.round((sy / importScale) * baseSize));

	const anchor = ((entry.positionAnchor as string) || "center").toLowerCase();
	let aoX = 0;
	let aoY = 0;
	if (anchor.includes("left")) aoX = newW / 2 / cw;
	if (anchor.includes("right")) aoX = -(newW / 2) / cw;
	if (anchor.includes("top")) aoY = newH / 2 / ch;
	if (anchor.includes("bottom")) aoY = -(newH / 2) / ch;
	const posX = (clip.transform?.position?.x ?? 0.5) - 0.5 - aoX;
	const posY = (clip.transform?.position?.y ?? 0.5) - 0.5 - aoY;

	const origAsset = { ...((entry.originalAsset as Json) || {}) };
	if (origAsset.rectangle || ((entry.shapeType as string) ?? "rectangle") === "rectangle") {
		origAsset.rectangle = {
			...((origAsset.rectangle as Json) || {}),
			width: newW,
			height: newH,
		};
	}
	if (typeof origAsset.width === "number") origAsset.width = newW;
	if (typeof origAsset.height === "number") origAsset.height = newH;

	const origClip = { ...((entry.originalClip as Json) || {}) };
	if (typeof origClip.width === "number") origClip.width = newW;
	if (typeof origClip.height === "number") origClip.height = newH;

	return {
		...entry,
		// Times and track too, as an SVG's are: a shape dragged along the timeline
		// or onto another track in the editor was saved where it was created.
		startTime: typeof clip.startTime === "number" ? clip.startTime : entry.startTime,
		duration: typeof clip.duration === "number" ? clip.duration : entry.duration,
		trackId: clip.trackId || entry.trackId,
		width: newW,
		height: newH,
		position: { x: posX, y: posY },
		opacity: clip.transform?.opacity ?? entry.opacity ?? 1,
		...(typeof clip.transform?.rotation === "number" ? { rotation: clip.transform.rotation } : {}),
		// Even when empty, so removed keyframes do not ride along in the spread.
		keyframes: keyframesForSideband(clip.keyframes),
		originalAsset: origAsset,
		originalClip: origClip,
	};
}

/**
 * Sync every live shape that has a side-band entry into `shapeClipData`, in
 * place. A shape with no entry is left alone: it was never template-backed, and
 * creating one is `withShapeSideband`'s job.
 */
export function syncShapeClipsIntoSideband(
	shapeClipData: Record<string, Json>,
	clips: readonly LiveShapeLike[],
	canvas: { width?: number; height?: number },
): number {
	let synced = 0;
	for (const clip of clips) {
		const entry = shapeClipData[clip.id];
		if (!entry) continue;
		shapeClipData[clip.id] = syncShapeGeometry(entry, clip, canvas);
		synced++;
	}
	return synced;
}
