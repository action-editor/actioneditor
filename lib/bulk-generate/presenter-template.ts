/**
 * presenter-template.ts — Build a "presenter-only" ShotStack edit for Bulk
 * Generate.
 *
 * When the pipeline-wide AI presenter is enabled, the vertical planner gets an
 * auto-managed overlay track backed by a template that contains a single
 * placeholder video clip positioned/sized from the presenter settings. The user
 * can open this template (or a per-ratio copy) in the OpenReel editor to
 * reposition/resize the presenter for each aspect ratio.
 *
 * The overlay clip's `src` is the `{{ PRESENTER_OVERLAY }}` merge placeholder;
 * at generation time each row's freshly baked avatar/talking-object webm URL is
 * substituted in (see combine.ts). A compact `avatars` / `talkingObjects` block
 * is seeded into `__OPENREEL_EXT__` so the OpenReel editor can (best-effort)
 * reconstruct a live presenter layer and so regenerate has the source settings.
 */

import {
	OPENREEL_EXT_MERGE_KEY,
	type OpenReelExtensions,
	type AvatarExt,
	type TalkingObjectExt,
} from "@/lib/editor/extensions";
import {
	type AiPresenterSettings,
	PRESENTER_OVERLAY_MERGE_KEY,
} from "./types";
import type { ShotstackEdit } from "./combine";

/** Default presenter template canvas (portrait) when no ratio is specified. */
export const DEFAULT_PRESENTER_TEMPLATE_SIZE = { width: 1080, height: 1920 };

/** Stable clip id for the single presenter overlay clip in the template. */
const PRESENTER_CLIP_ID = "presenter-overlay-0";

/** Presenter placement (center, normalized 0..1) + size fraction of the canvas. */
interface Placement {
	position: { x: number; y: number };
	size: number;
}

/**
 * Resolve normalized placement from the presenter settings. Mirrors
 * `avatarPlacement` in lib/video-template/avatar.ts (kept local to avoid pulling
 * the heavy avatar/three.js module into the planner + combine bundles).
 */
function resolvePlacement(settings: AiPresenterSettings): Placement {
	const size = settings.size ?? 0.3;
	switch (settings.position) {
		case "center":
			return { position: { x: 0.5, y: 0.55 }, size: Math.max(size, 0.5) };
		case "side":
			return { position: { x: 0.78, y: 0.6 }, size: Math.max(size, 0.4) };
		case "full":
			return { position: { x: 0.5, y: 0.5 }, size: 1 };
		case "corner":
		default:
			return { position: { x: 0.82, y: 0.78 }, size };
	}
}

/** Build the persisted presenter extension block (avatar or talking-object). */
function buildPresenterExt(settings: AiPresenterSettings): OpenReelExtensions {
	if (settings.mode === "talking-object") {
		const source = settings.talkingObjectSource ?? "ai";
		const talkingObject: TalkingObjectExt = {
			mode: settings.talkingObjectMode === "3d" ? "3d" : "2d",
			source,
			subject: source === "ai" ? settings.talkingObjectSubject || undefined : undefined,
			uploadedCharacterUrl:
				source === "upload" ? settings.uploadedCharacterUrl || undefined : undefined,
			mouthSet: settings.talkingObjectMouthSet || undefined,
			glbUrl:
				settings.talkingObjectMode === "3d" ? settings.customGlbUrl || undefined : undefined,
			voiceId: settings.voiceId || undefined,
			position: settings.position,
			size: settings.size,
		};
		return { v: 1, talkingObjects: { [PRESENTER_CLIP_ID]: talkingObject } };
	}
	const avatar: AvatarExt = {
		source: settings.source === "custom" ? "custom" : "preset",
		presetId: settings.presetId || undefined,
		customGlbUrl: settings.customGlbUrl || undefined,
		voiceId: settings.voiceId || undefined,
		position: settings.position,
		size: settings.size,
	};
	return { v: 1, avatars: { [PRESENTER_CLIP_ID]: avatar } };
}

/**
 * Build a presenter-only ShotStack edit from the pipeline AI presenter settings.
 * The clip `length` is nominal (generation stretches it to the row's presenter
 * bake / combined duration); `dims` sizes the output canvas so the editor shows
 * the correct aspect ratio.
 */
export function buildPresenterOnlyEdit(
	settings: AiPresenterSettings,
	dims: { width: number; height: number } = DEFAULT_PRESENTER_TEMPLATE_SIZE,
	opts: { length?: number } = {},
): ShotstackEdit {
	const place = resolvePlacement(settings);
	// ShotStack offset is a fraction of the canvas from center; +y is up (screen
	// down is negative), so convert the normalized (top-left-origin) placement.
	const offsetX = place.position.x - 0.5;
	const offsetY = 0.5 - place.position.y;
	const scale = Math.max(0.1, Math.min(1, place.size));

	const length = opts.length && opts.length > 0 ? opts.length : 5;

	const edit: ShotstackEdit = {
		timeline: {
			tracks: [
				{
					clips: [
						{
							id: PRESENTER_CLIP_ID,
							asset: {
								type: "video",
								src: `{{ ${PRESENTER_OVERLAY_MERGE_KEY} }}`,
								// Labels the placeholder box in the OpenReel editor so it's
								// clear what's being repositioned per aspect ratio.
								alias: "AI Presenter",
							},
							start: 0,
							length,
							offset: { x: offsetX, y: offsetY },
							scale,
							fit: "contain",
						},
					],
				},
			],
		},
		output: { format: "mp4", size: { width: dims.width, height: dims.height } },
		merge: [
			{ find: PRESENTER_OVERLAY_MERGE_KEY, replace: "" },
			{
				find: OPENREEL_EXT_MERGE_KEY,
				replace: JSON.stringify(buildPresenterExt(settings)),
			},
		],
	};

	return edit;
}
