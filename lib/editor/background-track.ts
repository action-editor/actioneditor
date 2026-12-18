/**
 * background-track.ts — the marker that survives the ShotStack round-trip.
 *
 * ShotStack has no notion of track types, so a background layer looks exactly
 * like any other full-canvas image clip once it is written to a template. This
 * marker is what lets the importer put it back on a `background` track instead
 * of a plain image track, and what lets the Inspector highlight the preset the
 * user actually picked rather than guessing from the file.
 *
 * Kept free of DOM/canvas imports so both the server-side converter and the
 * browser generate path can read it.
 */

/** Property carried on the ShotStack clip (not the asset). */
export const BACKGROUND_CLIP_META_KEY = "openreelBackground";

export interface BackgroundClipMeta {
	/** Id from BACKGROUND_PRESETS, e.g. "solid-black". */
	presetId?: string;
}

type ClipLike = Record<string, unknown>;

/** Read the marker off a ShotStack clip, or null when it is not a background. */
export function readBackgroundClipMeta(
	clip: ClipLike | null | undefined,
): BackgroundClipMeta | null {
	if (!clip || typeof clip !== "object") return null;
	const raw = (clip as Record<string, unknown>)[BACKGROUND_CLIP_META_KEY];
	if (!raw || typeof raw !== "object") return null;
	const presetId = (raw as Record<string, unknown>).presetId;
	return { presetId: typeof presetId === "string" ? presetId : undefined };
}

/** True when this ShotStack clip was written as a background layer. */
export function isBackgroundClip(clip: ClipLike | null | undefined): boolean {
	return readBackgroundClipMeta(clip) !== null;
}

/** Stamp the marker onto a ShotStack clip, returning a new object. */
export function withBackgroundClipMeta<T extends ClipLike>(
	clip: T,
	meta: BackgroundClipMeta = {},
): T {
	return {
		...clip,
		[BACKGROUND_CLIP_META_KEY]: { presetId: meta.presetId },
	};
}
