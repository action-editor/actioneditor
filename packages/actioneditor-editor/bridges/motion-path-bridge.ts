/**
 * motion-path-bridge.ts — the one writer of a clip's motion path.
 *
 * A motion path is two things that have to agree: a `MotionPathConfig` on the
 * motion-path engine, which is what the inspector and the canvas handles draw, and
 * `position.x`/`position.y` keyframes on the clip, which are what the preview
 * and the export actually animate and what a save persists.
 *
 * Neither half used to reach the other. The inspector wrote only the engine map,
 * whose contents no renderer reads and no save records; the canvas handles wrote
 * only React state, so a dragged point was gone the moment the component
 * unmounted; and `editor_set_motion_path` wrote only keyframes, so the path it
 * created was invisible in the panel that exists to edit it. Every write now
 * goes through here and does both, which is also what makes a path undoable —
 * the keyframe write is a store action, and the store records it.
 *
 * Points live in the clip's own position space: pixels for a media clip,
 * fractions of the canvas for text and graphics. That is why the default path
 * below is built from the clip rather than from constants.
 */

import {
	generateDefaultControlPoints,
	getMotionPathEngine,
	type MotionPathNode,
	type Keyframe,
	keyframesToMotionPath,
	type MotionPathConfig,
	motionPathToKeyframes,
} from "@actioneditor/core";
import { beginPinnedEdit, carryPin, type PinnedEdit } from "../editor/motion/pin-to-track";
import { useProjectStore } from "../stores/project-store";

type ClipKind = "media" | "text" | "svg" | "shape" | "sticker";

interface ClipFacts {
	kind: ClipKind;
	startTime: number;
	duration: number;
	keyframes: Keyframe[];
	/** Where the clip sits now, in its own space — the path starts from here. */
	position: { x: number; y: number };
	scale: { x: number; y: number };
	/** Canvas size, so a media path can be offered in pixels. */
	canvas: { width: number; height: number };
}

function readClip(clipId: string): ClipFacts | null {
	const state = useProjectStore.getState();
	const canvas = {
		width: state.project.settings.width,
		height: state.project.settings.height,
	};
	const of = (kind: ClipKind, clip: unknown): ClipFacts | null => {
		const c = clip as
			| {
					startTime?: number;
					duration: number;
					keyframes?: Keyframe[];
					transform: {
						position: { x: number; y: number };
						scale?: { x: number; y: number };
					};
			  }
			| undefined;
		if (!c) return null;
		return {
			kind,
			startTime: c.startTime ?? 0,
			duration: c.duration,
			keyframes: c.keyframes ?? [],
			position: { x: c.transform.position.x, y: c.transform.position.y },
			scale: { x: c.transform.scale?.x ?? 1, y: c.transform.scale?.y ?? 1 },
			canvas,
		};
	};

	return (
		of("text", state.getTextClip(clipId)) ??
		of("svg", state.getSVGClip(clipId)) ??
		of("shape", state.getShapeClip(clipId)) ??
		of("sticker", state.getStickerClip(clipId)) ??
		of("media", state.getClip(clipId))
	);
}

/** Media transforms are in pixels from centre; everything else is 0..1. */
function isPixelSpace(kind: ClipKind): boolean {
	return kind === "media";
}

/** What the canvas path editor needs to know about a clip. */
export interface MotionPathClip {
	id: string;
	startTime: number;
	duration: number;
	/** The units its path points are in: pixels from the canvas centre, or 0..1 of the canvas. */
	space: MotionPathSpace;
}

export type MotionPathSpace = "pixels" | "fraction";

/**
 * The clip a path is edited on, of any kind that can have one. The canvas
 * editor used to look only among media clips, so "Edit Path on Canvas" did
 * nothing for a title, a shape, an SVG or a sticker.
 */
export function motionPathClip(clipId: string): MotionPathClip | null {
	const facts = readClip(clipId);
	if (!facts) return null;
	return {
		id: clipId,
		startTime: facts.startTime,
		duration: facts.duration,
		space: isPixelSpace(facts.kind) ? "pixels" : "fraction",
	};
}

/**
 * A path point on screen, and back. `display` is the size the canvas is drawn
 * at, `canvas` the project's size: at "Fit" they differ, and drawing the path
 * in project pixels put its points outside the preview.
 */
export function motionPathToScreen(
	point: { x: number; y: number },
	space: MotionPathSpace,
	canvas: { width: number; height: number },
	display: { width: number; height: number },
): { x: number; y: number } {
	if (space === "fraction") return { x: point.x * display.width, y: point.y * display.height };
	return {
		x: (canvas.width / 2 + point.x) * (display.width / canvas.width),
		y: (canvas.height / 2 + point.y) * (display.height / canvas.height),
	};
}

export function motionPathFromScreen(
	screen: { x: number; y: number },
	space: MotionPathSpace,
	canvas: { width: number; height: number },
	display: { width: number; height: number },
): { x: number; y: number } {
	if (space === "fraction") return { x: screen.x / display.width, y: screen.y / display.height };
	return {
		x: screen.x * (canvas.width / display.width) - canvas.width / 2,
		y: screen.y * (canvas.height / display.height) - canvas.height / 2,
	};
}

/**
 * A starting path for a clip that has none: from where it sits to a little to
 * the right of there, in whichever space the clip uses.
 *
 * The old hardcoded `(0,0) → (100,0)` was in pixels, so on a text or graphic
 * clip — whose positions are fractions — it asked for a jump of a hundred
 * canvases.
 */
export function defaultMotionPathPoints(clipId: string): MotionPathNode[] {
	const facts = readClip(clipId);
	const from = facts?.position ?? { x: 0, y: 0 };
	const step = facts && isPixelSpace(facts.kind) ? facts.canvas.width * 0.2 : 0.2;
	return generateDefaultControlPoints([
		{ x: from.x, y: from.y, time: 0 },
		{ x: from.x + step, y: from.y, time: 1 },
	]);
}

/** The path for a clip, recovered from its keyframes when the engine has none. */
export function getMotionPath(clipId: string): MotionPathConfig | undefined {
	const engine = getMotionPathEngine();
	const held = engine.getMotionPath(clipId);
	if (held) return held;

	// A reopened project has the keyframes but not the engine map, which is why
	// the panel used to show "no path" for a clip that visibly moved along one.
	const facts = readClip(clipId);
	if (!facts || facts.duration <= 0) return undefined;
	const points = keyframesToMotionPath(facts.keyframes, facts.duration);
	if (points.length < 2) return undefined;
	engine.setMotionPath(clipId, {
		enabled: true,
		pathType: "bezier",
		points,
		showPath: true,
		autoOrient: false,
		alignOrigin: [0.5, 0.5],
	});
	return engine.getMotionPath(clipId);
}

/**
 * Write a path: onto the engine, and — when it is enabled — into the clip's
 * keyframes, which is the half that renders, saves, and can be undone.
 *
 * @returns false when there is no such clip, or no path to write.
 */
export function setMotionPath(
	clipId: string,
	config: Omit<MotionPathConfig, "clipId">,
): boolean {
	const facts = readClip(clipId);
	if (!facts) return false;

	getMotionPathEngine().setMotionPath(clipId, config);
	if (!config.enabled || config.points.length < 2) return true;
	return bakeToKeyframes(clipId, facts, config.points);
}

/** Move one point of the path and rewrite the keyframes that follow from it. */
export function setMotionPathPoints(
	clipId: string,
	points: MotionPathNode[],
): boolean {
	const existing = getMotionPath(clipId);
	if (!existing) return false;
	return setMotionPath(clipId, { ...existing, points });
}

/**
 * The points of a clip's path as they are now, for a drag of the clip on the
 * canvas to move from; null when the clip is on no path.
 */
export function motionPathPointsForMove(
	clipId: string,
): MotionPathNode[] | null {
	const path = getMotionPath(clipId);
	return path?.enabled && path.points.length >= 2 ? path.points : null;
}

/** Every point, and its curve handles, moved by the same distance. */
export function shiftMotionPathPoints(
	points: MotionPathNode[],
	dx: number,
	dy: number,
): MotionPathNode[] {
	return points.map((p) => ({
		...p,
		x: p.x + dx,
		y: p.y + dy,
		controlPoints: p.controlPoints && {
			cp1: { x: p.controlPoints.cp1.x + dx, y: p.controlPoints.cp1.y + dy },
			cp2: { x: p.controlPoints.cp2.x + dx, y: p.controlPoints.cp2.y + dy },
		},
	}));
}

/** What a move or resize on the canvas began with, for a clip with keyframes. */
export interface CanvasEdit {
	/** The path's points then, when both position axes are animated. */
	pathPoints: MotionPathNode[] | null;
	/** The clip's keyframes then: each later write is worked out from these. */
	keyframes: Keyframe[];
	/** Its pin then, when it follows a tracked object. */
	pinned?: PinnedEdit | null;
}

type CanvasTransform = {
	position?: { x: number; y: number };
	scale?: { x: number; y: number };
};

const CANVAS_PROPERTIES = ["position.x", "position.y", "scale.x", "scale.y"];

/**
 * Start a move or resize of a clip on the canvas. Null when none of its
 * position or scale is keyframed, and the resting transform is all there is.
 */
export function beginCanvasEdit(clipId: string): CanvasEdit | null {
	const facts = readClip(clipId);
	if (!facts) return null;
	const animated = new Set(facts.keyframes.map((kf) => kf.property));
	if (!CANVAS_PROPERTIES.some((p) => animated.has(p))) return null;
	const onPath = animated.has("position.x") && animated.has("position.y");
	const pinned = beginPinnedEdit(clipId);
	return {
		// A pinned clip's keyframes stay the pin's, which a path written over them would not be.
		pathPoints: onPath && !pinned ? motionPathPointsForMove(clipId) : null,
		keyframes: facts.keyframes,
		pinned,
	};
}

/**
 * Write a move or resize of a clip that has position or scale keyframes.
 *
 * A drag on the canvas used to write only the resting transform, which
 * keyframes override: a clip on a motion path did not move, and one with
 * scale keyframes did not resize. A keyframed axis now takes the change in
 * its keyframes instead — a move shifts every position keyframe (the whole
 * path, with its curve handles) by the drag's distance, a resize multiplies
 * every scale keyframe by the drag's ratio — so the animation keeps its shape.
 * A clip that follows a tracked object goes on following it from there.
 *
 * `from` is the transform drawn at the playhead when the drag began and `next`
 * the one it asks for now, both in the clip's own units.
 *
 * @returns what is left for the resting transform (the axes with no
 * keyframes, and a pinned clip's size), or null when nothing is.
 */
export function applyCanvasEdit(
	clipId: string,
	edit: CanvasEdit,
	from: { x: number; y: number; scaleX: number; scaleY: number },
	next: CanvasTransform,
): CanvasTransform | null {
	const facts = readClip(clipId);
	if (!facts) return next;
	const plan = planCanvasEdit(edit, from, next, facts);
	if (plan.path) setMotionPathPoints(clipId, plan.path);
	if (plan.change.size > 0) {
		// Read again: a path move just above rewrote the position keyframes.
		const current = readClip(clipId)?.keyframes ?? facts.keyframes;
		writeKeyframes(
			clipId,
			facts.kind,
			changeKeyframes(current, edit.keyframes, plan.change),
		);
	}
	const scale = edit.pinned && carryPin(clipId, edit.pinned, from, next);
	return scale ? { ...plan.rest, scale } : plan.rest;
}

/** What each keyframed property's value becomes, from the value the drag began with. */
type KeyframeChange = Map<string, (value: number) => number>;

/**
 * The parts of a canvas edit, worked out without touching the store: the
 * moved path (when the clip is on one), the change to each other keyframed
 * axis, and what is left for the resting transform.
 */
export function planCanvasEdit(
	edit: CanvasEdit,
	from: { x: number; y: number; scaleX: number; scaleY: number },
	next: CanvasTransform,
	resting: {
		position: { x: number; y: number };
		scale: { x: number; y: number };
	},
): {
	path: MotionPathNode[] | null;
	change: KeyframeChange;
	rest: CanvasTransform | null;
} {
	const has = (property: string) =>
		edit.keyframes.some((kf) => kf.property === property);
	const rest: CanvasTransform = {};
	const change: KeyframeChange = new Map();
	let path: MotionPathNode[] | null = null;

	if (next.position) {
		const dx = next.position.x - from.x;
		const dy = next.position.y - from.y;
		const kx = has("position.x");
		const ky = has("position.y");
		if (edit.pathPoints) {
			if (dx !== 0 || dy !== 0) {
				path = shiftMotionPathPoints(edit.pathPoints, dx, dy);
			}
		} else {
			if (kx && dx !== 0) change.set("position.x", (v) => v + dx);
			if (ky && dy !== 0) change.set("position.y", (v) => v + dy);
			if (!kx || !ky) {
				rest.position = {
					x: kx ? resting.position.x : next.position.x,
					y: ky ? resting.position.y : next.position.y,
				};
			}
		}
	}

	if (next.scale) {
		const rx = from.scaleX !== 0 ? next.scale.x / from.scaleX : 1;
		const ry = from.scaleY !== 0 ? next.scale.y / from.scaleY : 1;
		const kx = has("scale.x");
		const ky = has("scale.y");
		if (kx && rx !== 1) change.set("scale.x", (v) => v * rx);
		if (ky && ry !== 1) change.set("scale.y", (v) => v * ry);
		if (!kx || !ky) {
			rest.scale = {
				x: kx ? resting.scale.x : next.scale.x,
				y: ky ? resting.scale.y : next.scale.y,
			};
		}
	}

	return { path, change, rest: rest.position || rest.scale ? rest : null };
}

/** `current` with each changed property's keyframes worked out from `began`. */
export function changeKeyframes(
	current: Keyframe[],
	began: Keyframe[],
	change: KeyframeChange,
): Keyframe[] {
	const first = new Map(began.map((kf) => [kf.id, kf]));
	return current.map((kf) => {
		const to = change.get(kf.property);
		const was = first.get(kf.id);
		if (!to || !was || typeof was.value !== "number") return kf;
		return { ...kf, value: to(was.value) };
	});
}

/**
 * Drop a clip's path, and with it the position keyframes it produced.
 *
 * The keyframes have to go too: leaving them behind would mean turning the path
 * off and watching the clip keep travelling along it.
 */
export function clearMotionPath(clipId: string): boolean {
	const facts = readClip(clipId);
	getMotionPathEngine().removeMotionPath(clipId);
	if (!facts) return false;
	const kept = facts.keyframes.filter(
		(kf) => kf.property !== "position.x" && kf.property !== "position.y",
	);
	writeKeyframes(clipId, facts.kind, kept);
	return true;
}

/**
 * Record a path that was written as keyframes elsewhere (by MCP, say) so the
 * inspector and the canvas handles can see and edit it.
 */
export function syncMotionPathFromKeyframes(
	clipId: string,
	keyframes: Keyframe[],
	duration: number,
): void {
	if (duration <= 0) return;
	const points = keyframesToMotionPath(keyframes, duration);
	if (points.length < 2) return;
	const engine = getMotionPathEngine();
	const existing = engine.getMotionPath(clipId);
	engine.setMotionPath(clipId, {
		pathType: existing?.pathType ?? "bezier",
		showPath: existing?.showPath ?? true,
		autoOrient: existing?.autoOrient ?? false,
		alignOrigin: existing?.alignOrigin ?? [0.5, 0.5],
		enabled: true,
		points,
	});
}

function bakeToKeyframes(
	clipId: string,
	facts: ClipFacts,
	points: MotionPathNode[],
): boolean {
	if (facts.duration <= 0) return false;
	const produced = motionPathToKeyframes(points, facts.duration);
	// Only position comes from the path, so a scale or opacity animation set
	// separately has to survive it.
	const kept = facts.keyframes.filter(
		(kf) => kf.property !== "position.x" && kf.property !== "position.y",
	);
	writeKeyframes(
		clipId,
		facts.kind,
		[...kept, ...produced].sort((a, b) => a.time - b.time),
	);
	return true;
}

function writeKeyframes(
	clipId: string,
	kind: ClipKind,
	keyframes: Keyframe[],
): void {
	const state = useProjectStore.getState();
	if (kind === "text") state.updateTextClipKeyframes(clipId, keyframes);
	else if (kind === "media") state.updateClipKeyframes(clipId, keyframes);
	else state.updateGraphicClipKeyframes(clipId, keyframes);
}
