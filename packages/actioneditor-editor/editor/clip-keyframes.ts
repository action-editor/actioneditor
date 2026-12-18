/**
 * A clip's keyframes, wherever the clip lives: found, explained and written in
 * one place.
 *
 * Media clips sit on the project's tracks. Text clips live in the TitleEngine;
 * shape, SVG, sticker and emoji clips in the GraphicsEngine, with Lottie clips;
 * 3D scenes and objects in the scene engine. The Keyframe Editor looked only at
 * the tracks, so with a title selected it said "Select a clip with keyframes to
 * edit", and the Inspector's Keyframes section wrote through
 * `updateClipKeyframes`, which reaches only the tracks too: a keyframe added to
 * a title was never stored. Text and graphics keyframes are real (the title
 * renderer and `GraphicsEngine.getAnimatedTransform` play them), so both places
 * now find the clip here and write with the store action for its engine.
 *
 * Pure: the caller hands in the getters and the writers, so
 * `test/editor-interaction-fixes.test.ts` runs this without React or an engine.
 */

import type { Keyframe } from "@actioneditor/core";

export type KeyframeClipKind =
	| "media"
	| "text"
	| "shape"
	| "svg"
	| "sticker"
	| "emoji"
	| "lottie"
	/** A clip drawn by a clip kind; placed by its keyframes like a shape. */
	| "plugin"
	| "scene3d"
	| "object3d";

/** What the Keyframe Editor and the Keyframes section need from a clip. */
export interface KeyframeClip {
	id: string;
	kind: KeyframeClipKind;
	startTime: number;
	duration: number;
	keyframes: Keyframe[];
}

type AnyClip =
	| {
			startTime: number;
			duration: number;
			keyframes?: Keyframe[] | readonly Keyframe[];
			type?: string;
	  }
	| undefined
	| null;

/** Where to look. Each getter returns the clip with that id, or nothing. */
export interface KeyframeClipSources {
	getMediaClip: (id: string) => AnyClip;
	getTextClip?: (id: string) => AnyClip;
	getShapeClip?: (id: string) => AnyClip;
	getSVGClip?: (id: string) => AnyClip;
	/** Stickers and emoji share one map; the clip's `type` tells them apart. */
	getStickerClip?: (id: string) => AnyClip;
	getLottieClip?: (id: string) => AnyClip;
	getPluginClip?: (id: string) => AnyClip;
	getSceneClip?: (id: string) => AnyClip;
	getObjectClip?: (id: string) => AnyClip;
}

export function findKeyframeClip(
	id: string,
	sources: KeyframeClipSources,
): KeyframeClip | null {
	const as = (kind: KeyframeClipKind, clip: AnyClip): KeyframeClip | null =>
		clip
			? {
					id,
					kind,
					startTime: clip.startTime,
					duration: clip.duration,
					keyframes: [...(clip.keyframes ?? [])],
				}
			: null;
	const sticker = sources.getStickerClip?.(id);
	return (
		as("media", sources.getMediaClip(id)) ??
		as("text", sources.getTextClip?.(id)) ??
		as("shape", sources.getShapeClip?.(id)) ??
		as("svg", sources.getSVGClip?.(id)) ??
		as(sticker?.type === "emoji" ? "emoji" : "sticker", sticker) ??
		as("lottie", sources.getLottieClip?.(id)) ??
		as("plugin", sources.getPluginClip?.(id)) ??
		as("scene3d", sources.getSceneClip?.(id)) ??
		as("object3d", sources.getObjectClip?.(id))
	);
}

/** How the panel names the selected clip ("Keyframe Editor: Text"). */
export const KEYFRAME_CLIP_LABEL: Record<KeyframeClipKind, string> = {
	media: "Clip",
	text: "Text",
	shape: "Shape",
	svg: "SVG",
	sticker: "Sticker",
	emoji: "Emoji",
	lottie: "Lottie",
	plugin: "Clip",
	scene3d: "3D scene",
	object3d: "3D object",
};

/** The kind mid-sentence ("This text clip has no keyframes yet."). */
export const KEYFRAME_CLIP_NOUN: Record<KeyframeClipKind, string> = {
	media: "clip",
	text: "text clip",
	shape: "shape",
	svg: "SVG",
	sticker: "sticker",
	emoji: "emoji",
	lottie: "Lottie clip",
	plugin: "clip",
	scene3d: "3D scene",
	object3d: "3D object",
};

/**
 * Why the Keyframe Editor cannot edit this kind, or null when it can. A Lottie
 * clip is drawn from its own animation at its transform, and nothing reads its
 * keyframes. A 3D scene's or object's keyframes are real but are camera and
 * placement moves, set with the diamonds in the Inspector's 3D section.
 */
export function keyframesUnavailableReason(
	kind: KeyframeClipKind,
): string | null {
	switch (kind) {
		case "lottie":
			return "A Lottie clip plays its own animation and does not use keyframes.";
		case "scene3d":
			return "A 3D scene's keyframes move its camera. Set them in the Inspector, under 3D Scene Properties.";
		case "object3d":
			return "A 3D object's keyframes are set in the Inspector, under 3D Object Properties.";
		default:
			return null;
	}
}

/** The store actions that write keyframes, one per place a clip can live. */
export interface KeyframeWriters {
	updateClipKeyframes: (clipId: string, keyframes: Keyframe[]) => boolean;
	updateTextClipKeyframes: (clipId: string, keyframes: Keyframe[]) => unknown;
	updateGraphicClipKeyframes: (
		clipId: string,
		keyframes: Keyframe[],
	) => boolean;
}

/**
 * Write a clip's whole keyframe list with the action for where it lives. Each
 * one records an undo step. False when nothing took it (a kind with no
 * keyframes here, or a clip that has gone).
 */
export function writeClipKeyframes(
	clip: Pick<KeyframeClip, "id" | "kind">,
	keyframes: Keyframe[],
	writers: KeyframeWriters,
): boolean {
	switch (clip.kind) {
		case "media":
			return writers.updateClipKeyframes(clip.id, keyframes);
		case "text":
			return writers.updateTextClipKeyframes(clip.id, keyframes) != null;
		case "shape":
		case "svg":
		case "sticker":
		case "emoji":
		case "plugin":
			return writers.updateGraphicClipKeyframes(clip.id, keyframes);
		default:
			return false;
	}
}
