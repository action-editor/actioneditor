/**
 * Clip kinds: new kinds of timeline clip behind one registered interface.
 *
 * A kind draws its clip as an image for a moment in time; the host places that
 * image (position, scale, rotation, opacity, keyframes, blend), times it, saves
 * it, undoes it and lists it. The kind's own settings ride in the clip's
 * `data`, which the host carries without reading. A clip whose kind is not
 * registered keeps its data byte for byte, shows as a labelled box and is
 * refused by export, so a missing kind never ships a hole in a video.
 *
 * v1 kinds are first-party and compiled into the bundle: the render boxes load
 * the deployed bundle, so every place that draws a frame draws the same thing.
 */

import type { PluginClip } from "../graphics/types";

/** `<owner>/<name>`: lowercase letters, digits and dashes, e.g. `builtin/countdown`. */
export type ClipKindId = `${string}/${string}`;

/** One setting a kind exposes. The inspector is built from these, and `data` is checked against them. */
export type ClipKindField =
	| {
			readonly key: string;
			readonly type: "number";
			readonly label: string;
			readonly min?: number;
			readonly max?: number;
			readonly step?: number;
			/** Shown after the field, e.g. "s". */
			readonly unit?: string;
	  }
	| { readonly key: string; readonly type: "text"; readonly label: string; readonly maxLength?: number }
	| { readonly key: string; readonly type: "boolean"; readonly label: string }
	| {
			readonly key: string;
			readonly type: "color";
			readonly label: string;
			/** Offer "none", stored as `#00000000`. */
			readonly allowNone?: boolean;
	  }
	| {
			readonly key: string;
			readonly type: "choice";
			readonly label: string;
			readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
	  };

/** What a kind is told about where it is drawing. */
export interface ClipRenderEnv {
	/** The whole picture being drawn, in pixels, for kinds that size text or strokes relative to the frame. */
	readonly frameWidth: number;
	readonly frameHeight: number;
	/** `preview` in the editor; `export` when encoding (also MCP renders and the box). */
	readonly mode: "preview" | "export";
}

export interface PluginClipKind<D = Record<string, unknown>> {
	readonly kind: ClipKindId;
	/** Bump when `data`'s shape changes, and supply `migrate`. */
	readonly version: number;
	/** English name, used for the lane, the placeholder and announcements when no translation exists. */
	readonly label: string;
	/**
	 * False for a kind that draws a clip type with its own add and edit paths
	 * (Lottie): it is not offered in the graphics panel or given the generic
	 * inspector.
	 */
	readonly listed?: boolean;
	/** The graphics track: v1 adds no track types. */
	readonly hostTrack: "graphics";
	/** Settings, in the order the inspector shows them. */
	readonly fields: ReadonlyArray<ClipKindField>;
	/** Data for a new clip. */
	defaults(): D;
	/** Bring data written by an older version of this kind up to `version`. */
	migrate?(data: unknown, fromVersion: number): D;
	/**
	 * Draw the clip at timeline time `t` into a `w`×`h` image. The host places
	 * the image. Null draws nothing this frame.
	 */
	render(clip: PluginClip<D>, t: number, w: number, h: number, env: ClipRenderEnv): Promise<CanvasImageSource | null>;
	/**
	 * The preview's synchronous draw. Return the last good frame (or null) at
	 * once and call `onReady` when a newer one is ready; without it the preview
	 * shows nothing for this kind until an async render lands.
	 */
	renderSync?(
		clip: PluginClip<D>,
		t: number,
		w: number,
		h: number,
		env: ClipRenderEnv,
		onReady: () => void,
	): CanvasImageSource | null;
	/**
	 * A new clip's box as a share of the frame (the transform's scale). Without
	 * it a new clip covers the whole frame.
	 */
	readonly defaultScale?: { readonly x: number; readonly y: number };
	/** Seconds the content runs for, for a new clip's default length. */
	naturalDuration?(data: D): number | undefined;
	/** Most bytes one clip's `data` may take as JSON. Default {@link DEFAULT_CLIP_DATA_BUDGET}. */
	readonly budgetBytes?: number;
	/** The clip is gone from the project: free what was cached for it. */
	dispose?(clipId: string): void;
	/**
	 * A draw that fails while exporting stops the export, instead of leaving
	 * the clip out of that frame. For a kind drawn somewhere that can time out
	 * (a desktop plugin's page).
	 */
	readonly strict?: boolean;
}

/** 16 KB of JSON per clip, against the extension blob's 1 MB soft limit. */
export const DEFAULT_CLIP_DATA_BUDGET = 16 * 1024;
