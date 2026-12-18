/**
 * Bulk Generate whiteboard application.
 *
 * Given a freshly combined ShotStack `edit`, apply the pipeline-wide whiteboard
 * hand-drawing treatment to its SVG image clips: each targeted SVG gets a
 * stroke-reveal `draw` entry animation so it appears hand-drawn at render time.
 *
 * The `draw` animation is persisted the same way the editor persists SVG
 * animations — in the `__OPENREEL_EXT__` merge blob keyed by clip id (see
 * openreel-extensions.ts / reconstruct-template-graphics.ts). Because the
 * ShotStack→OpenReel importer keys SVG clips by their clip `id`, every targeted
 * SVG clip is stamped with a fresh unique `id` here so the extension entry maps
 * back to it on import (and so repeated/duplicated templates never collide).
 */

import {
	OPENREEL_EXT_MERGE_KEY,
	parseExtensions,
	serializeExtensions,
	type OpenReelExtensions,
	type SvgAnimationExt,
} from "@/lib/editor/extensions";
import type { ShotstackEdit } from "./combine";
import type { BulkWhiteboardSettings } from "./types";

/** Best-effort unique id (browser crypto, with a simple fallback). */
function uniqueId(): string {
	try {
		if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
			return crypto.randomUUID();
		}
	} catch {
		/* fall through */
	}
	return `wb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** True when a ShotStack clip's asset is an SVG. */
function isSvgClip(clip: Record<string, unknown>): boolean {
	const asset = clip.asset as { type?: unknown } | undefined;
	return !!asset && typeof asset === "object" && (asset.type as string)?.toLowerCase?.() === "svg";
}

/**
 * Apply the whiteboard `draw` treatment to the SVG clips in a combined edit.
 * Mutates `edit` in place. No-op when disabled or when there are no SVG clips.
 */
export function applyWhiteboardToEdit(
	edit: ShotstackEdit,
	settings: BulkWhiteboardSettings,
): void {
	if (!settings?.enabled) return;
	const tracks = edit.timeline?.tracks;
	if (!Array.isArray(tracks) || tracks.length === 0) return;

	// Collect SVG clips in timeline order so "first only" is deterministic.
	const svgClips: Record<string, unknown>[] = [];
	for (const track of tracks) {
		for (const clip of track.clips ?? []) {
			if (isSvgClip(clip as Record<string, unknown>)) {
				svgClips.push(clip as Record<string, unknown>);
			}
		}
	}
	if (svgClips.length === 0) return;

	const targets = settings.applyAll ? svgClips : svgClips.slice(0, 1);
	const duration = Math.max(1, settings.drawSeconds || 4);

	// Read (or start) the OpenReel extension blob carried on the merge array.
	if (!Array.isArray(edit.merge)) edit.merge = [];
	const mergeArr = edit.merge as Array<{ find: string; replace: string }>;
	let extEntry = mergeArr.find((m) => m?.find === OPENREEL_EXT_MERGE_KEY);
	const existing =
		extEntry && typeof extEntry.replace === "string"
			? parseExtensions(extEntry.replace)
			: null;
	const ext: OpenReelExtensions = existing ?? { v: 1 };
	if (!ext.svgAnimations) ext.svgAnimations = {};

	for (const clip of targets) {
		// Stamp a fresh unique id so the extension maps back on import and
		// duplicated/repeated SVG clips never share an id.
		const id = uniqueId();
		clip.id = id;
		const anim: SvgAnimationExt = {
			entryAnimation: { type: "draw", duration, easing: "linear" },
		};
		if (settings.handOverlayEnabled && settings.handStyle && settings.handStyle !== "none") {
			anim.hand = { enabled: true, style: settings.handStyle };
		}
		ext.svgAnimations[id] = anim;
	}

	const serialized = serializeExtensions(ext);
	if (extEntry) {
		extEntry.replace = serialized;
	} else {
		extEntry = { find: OPENREEL_EXT_MERGE_KEY, replace: serialized };
		mergeArr.push(extEntry);
	}
}
