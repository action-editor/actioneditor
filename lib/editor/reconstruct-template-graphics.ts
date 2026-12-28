/**
 * reconstruct-template-graphics.ts — Rebuild engine-side clips from a converted
 * template, so every open shows what was saved.
 *
 * `shotstackToOpenReel` only fills `project._shotstack.{textClipData, svgClipData,
 * shapeClipData}`; the TitleEngine / GraphicsEngine clips, and every engine's
 * state the extension blob holds, are put on the project here, and `loadProject`
 * hands them to the engines. Without this step it finds none and the engines
 * render nothing.
 *
 * The editor host's first open calls this too (2026-11-21). It had its own copy,
 * which never restored the Lottie, sticker and 3D clips or the motion tracking:
 * a template opened in the editor lost them at its next save.
 * (HTML clips remain the host's own — it rasterises them after this.)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { restoreEngineRows } from "./engine-clips-reopen";
import { type EngineClipsOptions, engineClipsFromSideband, readTemplateExtensions } from "./engine-clips-from-sideband";
import type { OpenReelExtensions } from "./extensions";
import { deserializeColorGradingMap } from "@actioneditor/core";
import { applyPersistedMediaFlags, fillOf } from "./ext-sync";

interface ReconstructableProject {
	settings: { width?: number; height?: number };
	mediaLibrary: { items: any[] };
	timeline: { tracks: any[] };
	_shotstack?: {
		svgClipData?: Record<string, any>;
		shapeClipData?: Record<string, any>;
		textClipData?: Record<string, any>;
		merge?: Array<{ find: string; replace: string }>;
	};
	svgClips?: any[];
	shapeClips?: any[];
	textClips?: any[];
	masks?: any[];
	lottieClips?: any[];
	stickerClips?: any[];
	pluginClips?: any[];
	sceneClips?: any[];
	object3dClips?: any[];
	particles?: any[];
	speed?: any[];
	backgroundRemoval?: Record<string, any>;
	adjustmentLayers?: any[];
	nestedSequences?: { compounds: any[]; instances: any[] };
	colorGrading?: Record<string, any>;
	motionTracking?: { tracks: any[]; attachments: any[] };
	photoProjects?: any[];
	motion?: OpenReelExtensions["motion"];
}

/**
 * Populate `project.svgClips / shapeClips / textClips` from the preserved
 * ShotStack side-band data, and every engine's state from the extension blob.
 * Mutates and returns the project. Never throws.
 *
 * Every open of a saved template comes through here: the editor host's first
 * open (which passes its own SVG fetch), the Director's loader (an agent's
 * open, an idle wake, a tab switch), a render, the guest live player and the
 * script view's import.
 */
export async function reconstructTemplateGraphics<T extends ReconstructableProject>(
	orProject: T,
	opts: Pick<EngineClipsOptions, "fetchSvgText" | "measureCtx"> = {},
): Promise<T> {
	// Parse OpenReel extension merge once, so regenerated videos reproduce
	// text/SVG animations + stroke/shadow exactly as saved.
	const ext = readTemplateExtensions(orProject);

	// SVGs, shapes and titles: the side-band records, the extension blob over
	// them, and the reflow of merge-bound titles that share the screen.
	const { svgClips, shapeClips, textClips } = await engineClipsFromSideband(orProject, { ...opts, ext });
	if (svgClips.length > 0) orProject.svgClips = svgClips;
	if (shapeClips.length > 0) orProject.shapeClips = shapeClips;
	if (textClips.length > 0) orProject.textClips = textClips;

	// ── Engine-owned state ────────────────────────────────────────────────
	// The converter has no idea these exist — they live in the extension blob.
	// Hand them to the project so `loadProject` pushes them into the singleton
	// engines, which is also what clears a prior session's state.
	// Always assign, including the empty case: leaving a key unset would let
	// stale data from the last template render over this one.
	// Masks were the one engine block missing here, so a mask set in a live
	// session showed up in editor_render_preview (which reads the singleton
	// MaskEngine directly) and then vanished from the still and the MP4, both of
	// which reload the saved template through this function.
	orProject.masks = ext?.masks ?? [];
	// Lottie, stickers and 3D have no ShotStack primitive and no sideband, so
	// the extension blob is their only way back. Assigning unconditionally (not
	// only when present) is deliberate, for the same reason as the engines
	// above: a missing bucket has to clear the last template's layers rather
	// than leave them standing in this one.
	orProject.lottieClips = ext?.lottieClips ?? [];
	orProject.stickerClips = ext?.stickerClips ?? [];
	orProject.pluginClips = ext?.pluginClips ?? [];
	orProject.sceneClips = ext?.sceneClips ?? [];
	orProject.object3dClips = ext?.object3dClips ?? [];
	// And the rows they sit on, which the edit keeps only for a ShotStack clip:
	// a clip on a row the project does not have is neither drawn nor listed.
	restoreEngineRows(orProject, ext);
	orProject.particles = ext?.particles ?? [];
	orProject.speed = ext?.speed ?? [];
	orProject.backgroundRemoval = ext?.backgroundRemoval ?? {};
	orProject.adjustmentLayers = ext?.adjustmentLayers ?? [];
	orProject.nestedSequences = ext?.nestedSequences ?? {
		compounds: [],
		instances: [],
	};
	// The LUT inside a grade is base64 in the blob and a Uint8Array at runtime.
	orProject.colorGrading = deserializeColorGradingMap(ext?.colorGrading);
	orProject.motionTracking = ext?.motionTracking ?? {
		tracks: [],
		attachments: [],
	};
	orProject.photoProjects = ext?.photoProjects ?? [];
	// Motion specs have no engine; they are data on the project. Unconditional
	// for the same reason as the engines above.
	orProject.motion = ext?.motion ?? undefined;

	// Put back the media flags a template's asset.src cannot carry. Without this a
	// reopened presenter overlay decodes as a double-height frame with its matte
	// showing, which is the same bug as never having packed the alpha at all.
	if (ext?.mediaItems && orProject.mediaLibrary?.items) {
		orProject.mediaLibrary.items = applyPersistedMediaFlags(
			orProject.mediaLibrary.items,
			ext.mediaItems,
		);
	}

	// A video or image clip's crop, fill, rounded corners and 3D tilt live in the blob
	// by clip id: no ShotStack field holds them. The editor host puts them back
	// when a person first opens the template; every other load (an agent's open
	// or idle wake, switching template in the same tab, a render on a box) comes
	// through here, and without this they were missing from the render and the
	// next save rebuilt the blob without them.
	for (const track of orProject.timeline?.tracks ?? []) {
		for (const clip of track?.clips ?? []) {
			const ce = ext?.clips?.[clip.id];
			if (!ce) continue;
			clip.transform = {
				...clip.transform,
				...(ce.borderRadius ? { borderRadius: ce.borderRadius } : {}),
				...(ce.rotate3d ? { rotate3d: ce.rotate3d } : {}),
				...(ce.perspective ? { perspective: ce.perspective } : {}),
				...(ce.crop ? { crop: ce.crop } : {}),
				...fillOf(ce),
			};
		}
	}

	return orProject;
}
