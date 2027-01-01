/**
 * The Inspector's properties (transform, alignment, blending, 3D, emphasis), keyframes,
 * transitions, motion paths, text animation and particles.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type {
	BlendMode,
	EmphasisAnimation,
	Transform,
} from "@actioneditor/core";
import { svgAnimationPresetRegistry } from "@actioneditor/core";
import {
	clampPictureFade,
	isEntryKeyframe,
	isExitKeyframe,
	MEDIA_TRANSITIONS,
	mediaTransitionKeyframes,
	readClipFades,
} from "../../editor/clip-fades";
import { keyframeEngine, resolvePipPreset } from "@actioneditor/core";
import {
	isPluginTransitionId,
	isRegisteredTransition,
	listTransitions,
	type TransitionId,
} from "@actioneditor/core";
import { applyTransition, applyTransitionRemoval } from "../../bridges/transition-bridge";
import { commitPendingClipHistory } from "../../stores/project-store";
import {
	clamp01,
	num,
	POSITION_UNITS,
	type PositionUnits,
	requireNum,
	requireOneOf,
	str,
	toStoredPosition,
} from "../mcp-arg-coercion";
import {
	crossClipTransitionParams,
	requireParticlePreset,
	requirePipPreset,
	requireSvgAnimation,
	requireTextAnimation,
} from "../mcp-registered-ids";
import {
	type ClipKind,
	type ProjectStore,
	classifyClip,
	findClipTiming,
	findEngineClip,
	getByPath,
	getStore,
	isPixelSpace,
} from "./shared";
import { mediaBoxOf } from "./media";
import { getSvgViewBox, syncGraphicsSideband } from "./graphics";

// ── inspector properties: transform / alignment / blending / 3d / emphasis ────

function alignToPosition(
	align: { h?: string; v?: string },
	kind: ClipKind,
	width: number,
	height: number,
	margin = 0.08,
): { x?: number; y?: number } {
	// Media uses center-origin pixels; text + svg/graphics use normalized 0..1.
	const out: { x?: number; y?: number } = {};
	if (align.h) {
		const norm =
			align.h === "left" ? margin : align.h === "right" ? 1 - margin : 0.5;
		out.x = isPixelSpace(kind) ? (norm - 0.5) * width : norm;
	}
	if (align.v) {
		const norm =
			align.v === "top" ? margin : align.v === "bottom" ? 1 - margin : 0.5;
		out.y = isPixelSpace(kind) ? (norm - 0.5) * height : norm;
	}
	return out;
}

/** The clip itself: on the timeline for media, in its engine for text and graphics. */
function clipOfKind(store: ProjectStore, clipId: string, kind: ClipKind) {
	return kind === "media"
		? store
				.getState()
				.project.timeline.tracks.flatMap((t) => t.clips)
				.find((c) => c.id === clipId)
		: findEngineClip(store, clipId);
}

/** A 0..1 place along one side of the canvas as this kind of clip stores it; `own` when the call names none. */
function placeOr(own: number, value: unknown, kind: ClipKind, side: number): number {
	if (typeof value !== "number") return own;
	const at = clamp01(value, 0.5);
	return isPixelSpace(kind) ? (at - 0.5) * side : at;
}

export async function editorSetProps(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const kind = classifyClip(store, clipId);
	// What a call does not name stays as it is: x alone leaves y, scaleX alone leaves scaleY.
	const clip = clipOfKind(store, clipId, kind);
	if (!clip) throw new Error("clip not found");
	const now: Transform = clip.transform;
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;
	const applied: string[] = [];

	// Build a Transform patch from transform/alignment fields. Transform's fields
	// are readonly, so use a mutable shape and cast when applying.
	const patch: {
		position?: { x: number; y: number };
		scale?: { x: number; y: number };
		rotation?: number;
		opacity?: number;
		anchor?: { x: number; y: number };
		fitMode?: Transform["fitMode"];
	} = {};
	const align =
		(args.align as { h?: string; v?: string } | undefined) ?? undefined;
	const alignPos = align ? alignToPosition(align, kind, width, height) : {};

	// A PiP preset is a named position+scale pair (see PIP_PRESETS). It seeds the
	// patch, and any explicit x/y/scale below overrides it — so "bottom-right, but
	// a bit bigger" is one call.
	// The registry is asked, so a layout from a preset pack or a plugin works.
	const preset =
		args.pipPreset === undefined
			? undefined
			: requirePipPreset(args.pipPreset, "pipPreset", "editor_set_props");
	const presetTransform = preset
		? resolvePipPreset(preset, { width, height })
		: undefined;
	// The preset's position is in canvas pixels, which is what a media clip stores;
	// text and graphics store a normalized 0..1 point where 0.5 is the centre.
	const presetPos = preset
		? isPixelSpace(kind)
			? presetTransform!.position
			: { x: preset.position.x + 0.5, y: preset.position.y + 0.5 }
		: undefined;

	if (
		typeof args.x === "number" ||
		typeof args.y === "number" ||
		alignPos.x !== undefined ||
		alignPos.y !== undefined ||
		presetPos
	) {
		patch.position = {
			x: placeOr(alignPos.x ?? presetPos?.x ?? now.position.x, args.x, kind, width),
			y: placeOr(alignPos.y ?? presetPos?.y ?? now.position.y, args.y, kind, height),
		};
	}
	// An explicit `scale` applies to both axes and beats the preset; scaleX/scaleY
	// beat everything.
	const asked = (axis: unknown, preset: number | undefined) =>
		[axis, args.scale, preset].find((v): v is number => typeof v === "number");
	const scaleX = asked(args.scaleX, presetTransform?.scale.x);
	const scaleY = asked(args.scaleY, presetTransform?.scale.y);
	if (scaleX !== undefined || scaleY !== undefined) {
		// SVG `scale` is a FRACTION OF CANVAS WIDTH (matches editor_add_svg),
		// not a raw transform multiplier. Convert through the clip's viewBox so
		// a given fraction yields the same on-screen size as add_svg. Dividing
		// both axes by the viewBox WIDTH preserves aspect for the uniform case.
		const vbWidth = kind === "svg" ? getSvgViewBox(store, clipId).w : 0;
		const stored = (v: number) => (vbWidth > 0 ? (v * width) / vbWidth : v);
		patch.scale = {
			x: scaleX === undefined ? now.scale.x : stored(scaleX),
			y: scaleY === undefined ? now.scale.y : stored(scaleY),
		};
	}
	if (typeof args.rotation === "number") patch.rotation = args.rotation;
	if (typeof args.opacity === "number")
		patch.opacity = clamp01(args.opacity, 1);
	if (typeof args.anchorX === "number" || typeof args.anchorY === "number") {
		patch.anchor = {
			x: clamp01(args.anchorX, now.anchor?.x ?? 0.5),
			y: clamp01(args.anchorY, now.anchor?.y ?? 0.5),
		};
	}
	if (typeof args.fit === "string")
		patch.fitMode = args.fit as Transform["fitMode"];

	if (Object.keys(patch).length > 0) {
		if (kind === "text") store.getState().updateTextTransform(clipId, patch);
		else if (kind === "media") store.getState().updateClipTransform(clipId, patch);
		else {
			store.getState().updateShapeTransform(clipId, patch);
			// Persist the edit into the ShotStack side-band so it survives
			// save/regenerate (updateShapeTransform only touches the runtime clip).
			syncGraphicsSideband(store, clipId, kind);
		}
		applied.push("transform");
		if (preset) applied.push(`pipPreset:${preset.id}`);
	}

	// What this kind of clip is not drawn with, the store refuses: said, not claimed.
	const ignored: string[] = [];
	const note = (name: string, took: boolean) => (took ? applied : ignored).push(name);

	// Blending
	if (typeof args.blendMode === "string") {
		note("blendMode", store.getState().updateClipBlendMode(clipId, args.blendMode as BlendMode));
	}
	if (typeof args.blendOpacity === "number") {
		// Store expects 0..100. Accept either a 0..1 fraction (scaled up) or a
		// 0..100 percentage, so callers can't accidentally send ~1% opacity.
		const raw = args.blendOpacity;
		const pct =
			raw <= 1 ? clamp01(raw, 1) * 100 : Math.min(100, Math.max(0, raw));
		note("blendOpacity", store.getState().updateClipBlendOpacity(clipId, pct));
	}

	// 3D
	if (
		typeof args.rotateX === "number" ||
		typeof args.rotateY === "number" ||
		typeof args.rotateZ === "number"
	) {
		note(
			"rotate3d",
			store.getState().updateClipRotate3D(clipId, {
				x: num(args.rotateX, now.rotate3d?.x ?? 0),
				y: num(args.rotateY, now.rotate3d?.y ?? 0),
				z: num(args.rotateZ, now.rotate3d?.z ?? 0),
			}),
		);
		store.getState().updateClipTransformStyle(clipId, "preserve-3d");
	}
	if (typeof args.perspective === "number") {
		note("perspective", store.getState().updateClipPerspective(clipId, args.perspective));
	}

	// Emphasis (Ken-Burns / attention presets)
	if (typeof args.emphasis === "string" && args.emphasis) {
		const emphasis: EmphasisAnimation = {
			type: args.emphasis as EmphasisAnimation["type"],
			speed: num(args.emphasisSpeed, 1),
			intensity: num(args.emphasisIntensity, 1),
			loop: args.emphasisLoop !== false,
			...(typeof args.zoomScale === "number"
				? { zoomScale: args.zoomScale }
				: {}),
			...(typeof args.focusX === "number" || typeof args.focusY === "number"
				? {
						focusPoint: {
							x: clamp01(args.focusX, clip.emphasisAnimation?.focusPoint?.x ?? 0.5),
							y: clamp01(args.focusY, clip.emphasisAnimation?.focusPoint?.y ?? 0.5),
						},
					}
				: {}),
		};
		// Where there is none, "none" is no change, and no step to undo.
		const there = clip.emphasisAnimation && clip.emphasisAnimation.type !== "none";
		if (there || emphasis.type !== "none") store.getState().updateClipEmphasisAnimation(clipId, emphasis);
		applied.push("emphasis");
	}

	if (applied.length === 0)
		throw new Error(
			ignored.length > 0
				? `${ignored.join(", ")}: not drawn on a ${kind} clip.`
				: "No recognized properties provided",
		);
	// Where a moved or resized picture now is, in canvas px (as editor_add_media).
	const box =
		kind === "media" &&
		applied.some((a) => a === "transform" || a.startsWith("pipPreset:"))
			? mediaBoxOf(store, clipId)
			: undefined;
	// Left open, it was closed after the next edit of the same undo step and took that edit's work for its own.
	commitPendingClipHistory();
	return { ok: true, clipId, applied, ...(ignored.length > 0 ? { ignored } : {}), ...(box ? { box } : {}) };
}

// ── keyframes / transitions / motion path / text animation ────────────────────

type RawKF = {
	id: string;
	time: number;
	property: string;
	value: number;
	easing: string;
};

/** Read a clip's current raw keyframes. */
function readClipKeyframes(
	store: ProjectStore,
	clipId: string,
	kind: ClipKind,
): RawKF[] {
	const clip = clipOfKind(store, clipId, kind);
	return ((clip as { keyframes?: RawKF[] } | undefined)?.keyframes ?? []) as RawKF[];
}

/** The graphics kinds the graphics engine animates from a clip's keyframes. */
const GRAPHIC_KINDS = new Set(["svg", "shape", "sticker", "lottie", "plugin"]);

/**
 * Write a clip's keyframes, whatever kind of clip it is.
 *
 * Graphics used to be refused here on the grounds that the engine ignored their
 * keyframes. It no longer does — `GraphicsEngine.getAnimatedTransform` animates
 * position, scale, rotation and opacity, and both the preview and the export go
 * through it — so refusing them now would deny a working feature.
 */
function writeClipKeyframes(
	store: ProjectStore,
	clipId: string,
	kind: ClipKind,
	keyframes: RawKF[],
): void {
	if (kind === "text")
		store.getState().updateTextClipKeyframes(clipId, keyframes as never);
	else if (GRAPHIC_KINDS.has(kind))
		store.getState().updateGraphicClipKeyframes(clipId, keyframes as never);
	else store.getState().updateClipKeyframes(clipId, keyframes as never);
}

/**
 * Merge new keyframes into a clip's existing set, replacing only the properties
 * present in `incoming` and preserving all others. Keeps editor_set_keyframes
 * and editor_set_motion_path composable (e.g. a motion path + a separate
 * opacity/scale animation coexist instead of clobbering each other).
 */
function mergeKeyframesByProperty(
	existing: RawKF[],
	incoming: RawKF[],
): RawKF[] {
	const replaced = new Set(incoming.map((k) => k.property));
	const kept = existing.filter((k) => !replaced.has(k.property));
	return [...kept, ...incoming].sort((a, b) => a.time - b.time);
}

/**
 * 3D scene and object clips live in the SceneEngine rather than on a timeline
 * track, so they never resolve through `classifyClip` — which is what made
 * `editor_set_keyframes` answer "No clip" for the very ids the 3D tools hand
 * out. Returns null when the id belongs to some other kind of clip.
 */
async function setScene3DKeyframes(
	store: ProjectStore,
	clipId: string,
	kfs: RawKF[],
	replace: boolean,
	units?: PositionUnits,
) {
	const { sceneEngine } = await import("@actioneditor/core");
	const object = sceneEngine.getObjectClip(clipId);
	const scene = object ? undefined : sceneEngine.getSceneClip(clipId);
	if (!object && !scene) return null;
	// Refused before anything is written: converted as a canvas position, a
	// value in metres would put the object somewhere nobody asked for.
	if (units) {
		throw new Error(
			"units converts positions on the 2D canvas; a 3D clip's positions are metres. Leave units out.",
		);
	}

	const root = object
		? { transform: object.transform }
		: { camera: scene?.camera, lights: scene?.lights };
	// A scene animates two things, so a bare path is tried against each root.
	const prefixes = object ? ["transform."] : ["camera.", "lights."];
	const legal = object
		? "transform.position.x/.y/.z (metres), transform.rotation.x/.y/.z (degrees), transform.scale.x/.y/.z, transform.opacity"
		: "camera.position.x/.y/.z, camera.pointOfInterest.x/.y/.z (metres), camera.fov (degrees), lights.ambient, lights.directional.intensity, lights.directional.position.x/.y/.z";

	const resolved = kfs.map((kf) => {
		// Accept the bare "position.x" every other clip type uses, so the path
		// does not depend on remembering which root a 3D clip hangs off.
		const property = getByPath(root, kf.property).found
			? kf.property
			: (prefixes.find((p) => getByPath(root, `${p}${kf.property}`).found) ??
					prefixes[0]) + kf.property;
		// The engine skips paths it cannot resolve, so an unchecked typo here is
		// a keyframe that exists, reads back, and animates nothing.
		if (typeof getByPath(root, property).value !== "number") {
			throw new Error(
				`"${kf.property}" is not an animatable channel of this 3D clip. One axis per keyframe: ${legal}.`,
			);
		}
		return { ...kf, property };
	});

	const existing = ((object ?? scene)?.keyframes ?? []) as RawKF[];
	const merged = replace
		? resolved
		: mergeKeyframesByProperty(existing, resolved);
	const updated = object
		? store
				.getState()
				.updateObject3DClip(clipId, { keyframes: merged as never })
		: store.getState().updateSceneClip(clipId, { keyframes: merged as never });
	if (!updated) throw new Error(`Could not write keyframes to "${clipId}".`);

	return {
		ok: true,
		clipId,
		kind: object ? "object3d" : "scene3d",
		count: resolved.length,
		total: merged.length,
		nextStep:
			"Keyframe times are timeline seconds and values hold before the first key and after the last. Check the move with editor_render_preview at a couple of times inside the span.",
	};
}

export async function editorSetKeyframes(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const input = Array.isArray(args.keyframes)
		? (args.keyframes as Array<Record<string, unknown>>)
		: [];
	const clear = Array.isArray(args.clear) ? args.clear.map((property) => str(property)).filter(Boolean) : [];
	if (input.length === 0 && !clear.length) throw new Error("keyframes[] is required");
	// What the caller's position values are in. Left out, they are written raw,
	// in the clip's own units, as they always were (toStoredPosition).
	const units =
		args.units === undefined || args.units === null || args.units === ""
			? undefined
			: requireOneOf(args.units, POSITION_UNITS, "units", "editor_set_keyframes");
	const kfs: RawKF[] = input.map((k, i) => ({
		id: str(k.id) || `kf-${Date.now()}-${i}`,
		time: num(k.time, 0),
		property: str(k.property),
		value: num(k.value, 0),
		easing: str(k.easing, "ease-in-out"),
	}));

	const kind = classifyClip(store, clipId);
	if (kind === "unknown") {
		// Not on a track: 3D scene and object clips live in the SceneEngine.
		const scene3d = await setScene3DKeyframes(
			store,
			clipId,
			kfs,
			args.replace === true,
			units,
		);
		if (scene3d) return scene3d;
		throw new Error(`No clip ${clipId}`);
	}
	const { width, height } = store.getState().project.settings;
	const stored = units
		? kfs.map((k) =>
				k.property === "position.x" || k.property === "position.y"
					? {
							...k,
							value: toStoredPosition(
								kind,
								k.value,
								k.property === "position.x" ? width : height,
								units,
							),
						}
					: k,
			)
		: kfs;
	// Merge by property so this call replaces only the properties you pass and
	// preserves any others already set (incl. a prior motion path). Pass
	// replace:true to overwrite the clip's entire keyframe list instead.
	const existing = readClipKeyframes(store, clipId, kind);
	// An entrance or exit is editor_set_transition's, and stays.
	const kept = existing.filter((k) => !clear.includes(k.property) || isEntryKeyframe(k) || isExitKeyframe(k));
	if (!stored.length && kept.length === existing.length)
		throw new Error(`This clip has no keyframes on ${clear.join(", ")} to take off.`);
	const merged = args.replace === true ? stored : mergeKeyframesByProperty(kept, stored);
	writeClipKeyframes(store, clipId, kind, merged);
	if (clear.length) {
		// With the project's next Look its motion was made anew, and what was taken off came back.
		const { getClipMotion, markClipMotionCustom } = await import("../../editor/motion/apply-motion");
		if (![null, "custom"].includes(getClipMotion(clipId) as string | null)) markClipMotionCustom(clipId);
	}
	if (!stored.length) return { ok: true, clipId, kind, count: 0, total: merged.length };
	return {
		ok: true,
		clipId,
		kind,
		count: kfs.length,
		total: merged.length,
		// Echoed so a tab too old to read `units` shows by its absence (the relay
		// warns when it was asked for and is missing).
		...(units ? { units } : {}),
		positionUnits: isPixelSpace(kind) ? "px" : "fraction",
		...placementAt(store, clipId, kind, merged, stored),
	};
}

/**
 * Where a clip is at the first and last of the position/scale keyframes just
 * set, in canvas pixels from the top-left whatever unit they were written in:
 * media as the box its picture fills (`boxAt`, the `box` editor_add_media
 * returns), text and graphics as the point their position names (`pointAt`:
 * the centre of a graphic or a centred title). Times are as given.
 */
function placementAt(
	store: ProjectStore,
	clipId: string,
	kind: ClipKind,
	keyframes: RawKF[],
	incoming: RawKF[],
) {
	const times = incoming
		.filter((k) => /^(position|scale)\.[xy]$/.test(k.property))
		.map((k) => k.time);
	if (times.length === 0) return {};
	const at = [...new Set([Math.min(...times), Math.max(...times)])];
	// The renderer's own reading: a property's keyframes, holding before the
	// first and after the last, or the base value when it has none.
	const valueAt = (property: string, time: number, base: number) => {
		const own = keyframeEngine.getKeyframesForProperty(keyframes as never, property);
		if (own.length === 0) return base;
		const v = keyframeEngine.getValueAtTime(own, time).value;
		return typeof v === "number" ? v : base;
	};
	const s = store.getState();
	if (kind === "media") {
		const clip = s.project.timeline.tracks
			.flatMap((t) => t.clips)
			.find((c) => c.id === clipId);
		if (!clip?.transform) return {};
		const base = clip.transform;
		const boxAt = at.flatMap((time) => {
			const box = mediaBoxOf(store, clipId, {
				...base,
				position: {
					x: valueAt("position.x", time, base.position.x),
					y: valueAt("position.y", time, base.position.y),
				},
				scale: {
					x: valueAt("scale.x", time, base.scale.x),
					y: valueAt("scale.y", time, base.scale.y),
				},
			});
			return box ? [{ time, box }] : [];
		});
		return boxAt.length > 0 ? { boxAt } : {};
	}
	const position = findEngineClip(store, clipId)?.transform?.position;
	if (!position) return {};
	const { width, height } = s.project.settings;
	const px = (v: number) => Math.round(v * 10) / 10;
	return {
		pointAt: at.map((time) => ({
			time,
			x: px(valueAt("position.x", time, position.x) * width),
			y: px(valueAt("position.y", time, position.y) * height),
		})),
	};
}

/** Motion path → position keyframes (media pixels / text normalized). */
export async function editorSetMotionPath(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const kind = classifyClip(store, clipId);
	const timing = findClipTiming(store, clipId);
	if (!timing) throw new Error("clip not found");
	const pts = Array.isArray(args.points)
		? (args.points as Array<Record<string, unknown>>)
		: [];
	if (pts.length < 2)
		throw new Error("points[] needs at least 2 {x,y} waypoints");
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;
	const easing = str(args.easing, "ease-in-out");

	const clip = clipOfKind(store, clipId, kind);
	if (!clip) throw new Error(`No clip ${clipId}`);
	const { position } = clip.transform;

	const kfs: RawKF[] = [];
	pts.forEach((pt, i) => {
		const t =
			typeof pt.time === "number"
				? pt.time
				: (i / (pts.length - 1)) * timing.duration;
		kfs.push({
			id: `kf-mp-x-${i}`,
			time: t,
			property: "position.x",
			value: placeOr(position.x, pt.x, kind, width),
			easing,
		});
		kfs.push({
			id: `kf-mp-y-${i}`,
			time: t,
			property: "position.y",
			value: placeOr(position.y, pt.y, kind, height),
			easing,
		});
	});
	// Merge by property: replace only position.x/position.y so any scale/opacity/
	// rotation keyframes set separately survive (and vice versa).
	const merged = mergeKeyframesByProperty(
		readClipKeyframes(store, clipId, kind),
		kfs,
	);
	writeClipKeyframes(store, clipId, kind, merged);
	// Recorded on the motion-path engine too, so the inspector's Motion Path panel and the
	// canvas handles show the path this call created rather than an empty one.
	const { syncMotionPathFromKeyframes } = await import(
		"@/packages/actioneditor-editor/bridges/motion-path-bridge"
	);
	syncMotionPathFromKeyframes(clipId, merged as never, timing.duration);
	return { ok: true, clipId, kind, points: pts.length };
}

/**
 * The cross-clip transition a call asked for: a built-in, or one a plugin has
 * registered on this page. The registry is read when the call arrives, because
 * the tool's schema is written on a server that cannot know what this editor
 * has loaded; it lets any `owner/name` through, and this is where an id that
 * is not here is refused.
 */
function requireCrossClipTransition(v: unknown): TransitionId {
	const id = str(v).trim();
	if (isRegisteredTransition(id)) return id;
	const known = listTransitions()
		.map((t) => t.id)
		.join(", ");
	throw new Error(
		isPluginTransitionId(id)
			? `editor_set_transition: the transition "${id}" is not registered in this editor (its plugin may be off or not installed). Registered: ${known}`
			: `editor_set_transition: type must be one of ${known} (got ${JSON.stringify(v)})`,
	);
}

/**
 * `entry` and/or `exit` "none": how a clip comes in or goes away is taken off, and the other side stays. A clip that has
 * nothing there is told of: "removed" would not be true.
 */
function takeOffAnimation(store: ProjectStore, clipId: string, kind: ClipKind, entry?: string, exit?: string) {
	const sides = [entry === "none" && "entry", exit === "none" && "exit"].filter(Boolean).join(" or ");
	if ((entry && entry !== "none") || (exit && exit !== "none"))
		throw new Error('Take one side off ("none") and set the other in two calls.');
	const nothing = () => new Error(`This clip has no ${sides} animation to take off.`);
	if (kind === "text") {
		const now = store.getState().getTextClip(clipId)?.animation;
		const left = { in: entry ? 0 : (now?.inDuration ?? 0), out: exit ? 0 : (now?.outDuration ?? 0) };
		if (!now || now.preset === "none" || (left.in === now.inDuration && left.out === now.outDuration)) throw nothing();
		store.getState().applyTextAnimationPreset(clipId, left.in || left.out ? now.preset : "none", left.in, left.out, now.params);
	} else if (kind === "media") {
		const clip = store
			.getState()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.find((c) => c.id === clipId);
		const has = (clip?.keyframes ?? []) as RawKF[];
		const stay = has.filter((k) => !(entry && isEntryKeyframe(k)) && !(exit && isExitKeyframe(k)));
		if (stay.length === has.length) throw nothing();
		store.getState().updateClipKeyframes(clipId, stay as never);
	} else {
		const now = store.getState().getSVGClip(clipId);
		if (!(entry && now?.entryAnimation) && !(exit && now?.exitAnimation)) throw nothing();
		store.getState().updateSVGClip(clipId, { ...(entry ? { entryAnimation: undefined } : {}), ...(exit ? { exitAnimation: undefined } : {}) });
	}
	return { ok: true, clipId, kind, entry: entry ?? null, exit: exit ?? null };
}

/** `entry` and/or `exit` "same": how a clip comes in or goes away stays as it is, and takes `seconds`. */
function retimeAnimation(store: ProjectStore, clipId: string, kind: ClipKind, entry: string | undefined, exit: string | undefined, seconds: number, clipSeconds: number) {
	if ((entry && entry !== "same") || (exit && exit !== "same")) throw new Error('Keep one side ("same") and set the other in two calls.');
	if (!(seconds > 0)) throw new Error('"same" keeps the animation and changes how long it takes: give duration in seconds.');
	const sides = [entry && "entry", exit && "exit"].filter(Boolean).join(" or ");
	const nothing = () => new Error(`This clip has no ${sides} animation to keep.`);
	const takes = kind === "text" ? seconds : clampPictureFade(seconds, clipSeconds);
	if (kind === "text") {
		const now = store.getState().getTextClip(clipId)?.animation;
		if (!now || now.preset === "none" || !((entry && now.inDuration > 0) || (exit && now.outDuration > 0))) throw nothing();
		const [comes, leaves] = [entry && now.inDuration > 0 ? takes : now.inDuration, exit && now.outDuration > 0 ? takes : now.outDuration];
		store.getState().applyTextAnimationPreset(clipId, now.preset, comes, leaves, now.params);
	} else if (kind === "media") {
		const clip = store
			.getState()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.find((c) => c.id === clipId);
		const has = (clip?.keyframes ?? []) as RawKF[];
		const [comes, leaves] = [entry ? has.filter(isEntryKeyframe) : [], exit ? has.filter(isExitKeyframe) : []];
		if (!comes.length && !leaves.length) throw nothing();
		const [last, first] = [Math.max(0, ...comes.map((k) => k.time)), Math.min(clipSeconds, ...leaves.map((k) => k.time))];
		const at = (k: RawKF) =>
			comes.includes(k) ? (last > 0 ? (k.time / last) * takes : k.time) : leaves.includes(k) && first < clipSeconds ? clipSeconds - ((clipSeconds - k.time) / (clipSeconds - first)) * takes : k.time;
		store.getState().updateClipKeyframes(clipId, has.map((k) => ({ ...k, time: at(k) })) as never);
	} else {
		const now = store.getState().getSVGClip(clipId);
		const [comes, leaves] = [entry && now?.entryAnimation, exit && now?.exitAnimation];
		if (!comes && !leaves) throw nothing();
		store.getState().updateSVGClip(clipId, { ...(comes ? { entryAnimation: { ...comes, duration: takes } } : {}), ...(leaves ? { exitAnimation: { ...leaves, duration: takes } } : {}) });
	}
	return { ok: true, clipId, kind, entry: entry ?? null, exit: exit ?? null, duration: takes };
}

export async function editorSetTransition(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const kind = classifyClip(store, clipId);
	const timing = findClipTiming(store, clipId);
	if (!timing) throw new Error("clip not found");

	// A transition *between* two clips is a different thing from an entry/exit
	// animation on one: it blends the outgoing and incoming frames over the cut.
	const nextClipId = str(args.nextClipId);
	if (nextClipId) {
		const clips = store
			.getState()
			.project.timeline.tracks.flatMap((t) => t.clips);
		const clipA = clips.find((c) => c.id === clipId);
		const clipB = clips.find((c) => c.id === nextClipId);
		if (!clipA || !clipB)
			throw new Error(
				"nextClipId must be a media clip on the same track as clipId. Entry/exit presets for text and graphics do not take nextClipId.",
			);
		const there = store
			.getState()
			.project.timeline.tracks.flatMap((t) => t.transitions ?? [])
			.find((t) => t.clipAId === clipId && t.clipBId === nextClipId);
		if ((args.type === "none" || args.type === "same") && !there) throw new Error("There is no transition between these two clips.");
		if (args.type === "none" && there) {
			const removed = await applyTransitionRemoval(there.id);
			if (!removed.success) throw new Error(removed.error ?? "Could not remove the transition");
			return { ok: true, clipId, nextClipId, kind: "cross-clip", type: "none", was: there.type };
		}
		const kept = args.type === "same" ? there : undefined;
		const type = kept?.type ?? requireCrossClipTransition(
			args.type ?? args.entry ?? "crossfade",
		);
		// A plugin's transition starts from its own defaults, as it does when
		// picked in the Inspector, with the caller's `params` over them for the
		// settings it declares. The built-ins declare none and start from nothing.
		const { params, ignored: ignoredParams } = crossClipTransitionParams(
			type,
			args.params,
		);
		// "same" keeps its direction and its other settings as well.
		for (const [key, value] of Object.entries(kept?.params ?? {})) if ((args.params as Record<string, unknown> | undefined)?.[key] === undefined) params[key] = value;
		if (args.direction !== undefined)
			params.direction = requireOneOf(
				args.direction,
				["left", "right", "up", "down"] as const,
				"direction",
				"editor_set_transition",
			);
		if (args.softness !== undefined)
			params.softness = clamp01(args.softness, 0);
		const result = await applyTransition(
			clipA,
			clipB,
			type,
			num(args.duration, kept?.duration ?? 1),
			Object.keys(params).length > 0 ? params : undefined,
		);
		if (!result.success)
			throw new Error(result.error ?? "Could not apply transition");
		return {
			ok: true,
			clipId,
			nextClipId,
			kind: "cross-clip",
			type,
			transitionId: result.transitionId ?? null,
			duration: result.maxDuration
				? Math.min(num(args.duration, kept?.duration ?? 1), result.maxDuration)
				: num(args.duration, kept?.duration ?? 1),
			warning: result.warning ?? null,
			...(ignoredParams.length > 0 ? { ignoredParams } : {}),
		};
	}
	const entry = typeof args.entry === "string" ? args.entry : undefined;
	const exit = typeof args.exit === "string" ? args.exit : undefined;
	if (!entry && !exit) throw new Error("Provide entry and/or exit preset");
	if (entry === "none" || exit === "none") return takeOffAnimation(store, clipId, kind, entry, exit);
	if (entry === "same" || exit === "same") return retimeAnimation(store, clipId, kind, entry, exit, num(args.duration, 0), timing.duration);

	if (kind === "text") {
		// Text uses the native text-animation system (entrance preset + optional out).
		const preset = requireTextAnimation(
			entry ?? exit,
			entry ? "entry" : "exit",
			"editor_set_transition",
		);
		// The side that is not named stays as it is: a title told to fade in went out with a fade too (2026-12-31).
		const now = store.getState().getTextClip(clipId)?.animation;
		const has = now && now.preset !== "none" ? now : { inDuration: 0, outDuration: 0 };
		const seconds = num(args.duration, 0.6);
		const [comes, leaves] = [entry ? seconds : has.inDuration, exit ? seconds : has.outDuration];
		store.getState().applyTextAnimationPreset(clipId, preset, comes, leaves);
		// It has one preset for both.
		return {
			ok: true,
			clipId,
			kind,
			entry: comes > 0 ? preset : null,
			exit: leaves > 0 ? preset : null,
		};
	}

	// SVG/graphics: native entry/exit presets, which the engine drives internally.
	// Graphics keyframes work too (editor_set_keyframes), but a preset is a single
	// named gesture rather than a hand-built one.
	if (kind !== "media") {
		// An animation type, or a preset a pack or plugin registered (it names a
		// type with its own duration and easing). Each side given must be known.
		const entryPreset = entry
			? requireSvgAnimation(entry, "entry", "editor_set_transition")
			: null;
		const exitPreset = exit
			? requireSvgAnimation(exit, "exit", "editor_set_transition")
			: null;
		const entryType = entryPreset?.type ?? null;
		const exitType = exitPreset?.type ?? null;
		const own = (preset: typeof entryPreset) =>
			preset && !svgAnimationPresetRegistry.isBuiltin(preset.id) ? preset : null;
		if (kind !== "svg")
			throw new Error(
				`Entry/exit transitions are currently supported on svg graphics (plus text and media). ${
					kind === "lottie" || kind === "plugin"
						? `Give a ${kind} clip a motion (editor_set_motion) or keyframes.`
						: "For a shape/sticker, add it as an SVG."
				}`,
			);
		const updates: {
			entryAnimation?: { type: string; duration: number; easing: string };
			exitAnimation?: { type: string; duration: number; easing: string };
		} = {};
		if (entryType)
			updates.entryAnimation = {
				type: entryType,
				duration: num(args.duration, own(entryPreset)?.defaultDuration ?? 0.6),
				easing: str(args.easing, own(entryPreset)?.defaultEasing ?? "ease-out"),
			};
		if (exitType)
			updates.exitAnimation = {
				type: exitType,
				duration: num(args.duration, own(exitPreset)?.defaultDuration ?? 0.6),
				easing: str(args.easing, own(exitPreset)?.defaultEasing ?? "ease-in"),
			};
		store.getState().updateSVGClip(clipId, updates as never);
		return { ok: true, clipId, kind, entry: entryType, exit: exitType };
	}

	// Media (regular timeline): keyframe-based transitions (pixel space).
	const clip = store
		.getState()
		.project.timeline.tracks.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	const base = clip?.transform ?? {
		position: { x: 0, y: 0 },
		scale: { x: 1, y: 1 },
		opacity: 1,
	};
	// Each side takes its own preset, and `duration` is honoured (it used to be
	// ignored here: every media transition ran min(0.8 s, half the clip), and
	// one preset was applied to both ends).
	for (const [side, preset] of [
		["entry", entry],
		["exit", exit],
	] as const) {
		if (preset && !MEDIA_TRANSITIONS.has(preset))
			throw new Error(
				`Unknown media ${side} transition "${preset}". Use fade|slide-left|slide-right|slide-up|slide-down|zoom-in|zoom-out.`,
			);
	}
	const asked =
		args.duration === undefined
			? undefined
			: requireNum(args.duration, "duration", "editor_set_transition");
	const easing = str(args.easing) || undefined;
	const kfs = mediaTransitionKeyframes({
		entry,
		exit,
		duration: timing.duration,
		entryDuration: asked,
		exitDuration: asked,
		entryEasing: easing,
		exitEasing: easing,
		baseXpx: base.position.x,
		baseYpx: base.position.y,
		baseScale: base.scale.x,
		opacity: base.opacity ?? 1,
		width: store.getState().project.settings.width,
		height: store.getState().project.settings.height,
	});
	// Only the side being set is replaced: setting an entry used to wipe the
	// exit animation already on the clip, and the other way round.
	const existing = ((clip?.keyframes ?? []) as RawKF[]).filter(
		(k) =>
			!(entry && isEntryKeyframe(k)) && !(exit && isExitKeyframe(k)),
	);
	store.getState().updateClipKeyframes(clipId, [...existing, ...kfs] as never);
	const applied = readClipFades({ duration: timing.duration, keyframes: kfs });
	return {
		ok: true,
		clipId,
		kind,
		entry: entry ?? null,
		exit: exit ?? null,
		keyframes: kfs.length,
		entryDuration: entry
			? Math.max(0, ...kfs.filter(isEntryKeyframe).map((k) => k.time))
			: null,
		exitDuration: exit
			? timing.duration -
				Math.min(timing.duration, ...kfs.filter(isExitKeyframe).map((k) => k.time))
			: null,
		...(applied.fadeIn || applied.fadeOut ? { fades: applied } : {}),
	};
}

export async function editorAnimateText(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	if (!store.getState().getTextClip(clipId)) throw new Error("Not a text clip");
	const preset = requireTextAnimation(args.preset, "preset", "editor_animate_text");
	store
		.getState()
		.applyTextAnimationPreset(
			clipId,
			preset,
			num(args.inDuration, 0.6),
			typeof args.outDuration === "number" ? args.outDuration : undefined,
		);
	const { inDuration, outDuration } = store.getState().getTextClip(clipId)?.animation ?? {};
	return { ok: true, clipId, preset, inDuration, outDuration };
}

export async function editorAddParticle(args: Record<string, unknown>) {
	const store = await getStore();
	const clipId = str(args.clipId);
	if (!clipId) throw new Error("clipId is required");
	const timing = findClipTiming(store, clipId);
	if (!timing) throw new Error("clip not found");
	const type = str(args.type, "sparkle");

	const { getParticleEngine } = await import("@actioneditor/core");
	// A preset id (built-in, or from a preset pack or plugin) or an effect type.
	const preset = requireParticlePreset(type, "type", "editor_add_particle");
	const engine = getParticleEngine();
	const effect = {
		id: `particle-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
		clipId,
		type: preset.type,
		startTime: num(args.start, timing.startTime),
		duration: num(args.duration, timing.duration),
		config: preset.config,
		enabled: true,
	};
	engine.addEffect(effect as never);
	return {
		ok: true,
		clipId,
		effectId: effect.id,
		type: effect.type,
	};
}
