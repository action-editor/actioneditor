/**
 * When the two fast playback paths may be used without breaking row order.
 *
 * The rule everywhere else (paused preview, export, stills) is the timeline's:
 * index 0 is the front, higher indexes sit behind it, and a `background` track
 * is behind everything whatever its index (compareTrackPaintOrder in
 * @actioneditor/core). The fast paths draw by KIND instead:
 *
 *   - native <video> playback draws every image, then the footage, then every
 *     text and graphics overlay;
 *   - the WebGPU composite draws image tracks straight to the canvas and lays
 *     the composited video, graphics and text over them.
 *
 * So a logo on a row above the footage vanished while playing, and a sticker on
 * a row below it appeared only while playing. Each path is right exactly when
 * its by-kind order equals the row order, which is what these answer; when
 * they say no, the caller plays through the canvas path, which follows rows.
 *
 * Neither fast path draws a presenter row's baked overlay at all (native plays
 * only video rows; the GPU compositor has no presenter layer, and it stretches
 * every layer to the canvas, ignoring the fit a presenter is placed with), so a
 * presenter row with something to draw sends playback to the canvas path too.
 * A presenter whose live layer is ready has nothing baked to draw: the live
 * layer is composited by every path.
 */

export interface OrderTrack {
	id: string;
	type: string;
	hidden?: boolean;
}

/** Tracks that hold something to draw; an empty row cannot be out of order. */
export type HasContent = (track: OrderTrack, index: number) => boolean;

/**
 * Native playback keeps row order when no image sits above any footage and no
 * text or graphics sits below any footage. A background is always behind, so
 * it never breaks the order. A presenter row with a baked overlay to draw
 * rules it out: native playback does not draw one.
 */
export function nativePlaybackKeepsRowOrder(
	tracks: readonly OrderTrack[],
	hasContent: HasContent,
): boolean {
	let frontVideo = -1;
	let backVideo = -1;
	tracks.forEach((track, index) => {
		if (track.type !== "video" || track.hidden || !hasContent(track, index)) return;
		if (frontVideo < 0) frontVideo = index;
		backVideo = index;
	});
	const presenter = tracks.some(
		(track, index) =>
			track.type === "presenter" && !track.hidden && hasContent(track, index),
	);
	if (presenter) return false;
	if (frontVideo < 0) return true;
	return !tracks.some((track, index) => {
		if (track.hidden || !hasContent(track, index)) return false;
		// An image above (in front of) the rearmost footage would be drawn under it.
		if (track.type === "image") return index < backVideo;
		// Text or graphics below (behind) the frontmost footage would be drawn over it.
		if (track.type === "text" || track.type === "graphics") return index > frontVideo;
		return false;
	});
}

/**
 * The WebGPU composite keeps row order when, walking the tracks back to front
 * (paint order), no image-kind track with something to draw comes after a
 * track whose content becomes a GPU layer. A presenter row with a frame to
 * draw rules it out: the composite has no presenter layer.
 */
export function gpuCompositeKeepsRowOrder(
	paintOrder: ReadonlyArray<{ track: OrderTrack; originalIndex: number }>,
	hasContent: HasContent,
): boolean {
	let layerSeen = false;
	for (const { track, originalIndex } of paintOrder) {
		if (track.hidden || !hasContent(track, originalIndex)) continue;
		if (track.type === "presenter") return false;
		const imageKind = track.type === "image" || track.type === "background";
		if (imageKind) {
			if (layerSeen) return false;
		} else if (track.type === "video" || track.type === "graphics" || track.type === "text") {
			layerSeen = true;
		}
	}
	return true;
}
