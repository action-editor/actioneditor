import type { Keyframe, Project } from "@actioneditor/core";
import type { TextClip } from "@actioneditor/core";
import type { ShapeClip, SVGClip, StickerClip, LottieClip, PluginClip } from "@actioneditor/core";

/**
 * Proportionally reposition and rescale project elements when the canvas
 * dimensions change.
 *
 * Two different coordinate conventions live on `Transform.position`, and they
 * have to be handled differently:
 *
 * - Timeline media clips (video/image/presenter) store `position` as a PIXEL
 *   offset from the canvas centre — `video-engine` draws at
 *   `centerX + position.x`. Those offsets scale per axis. Their `scale` is a
 *   pure multiplier layered on top of a contain-fit that already adapts to the
 *   canvas, so it must be left untouched; scaling it here applies the canvas
 *   change twice and shrinks the footage.
 * - Text and graphics clips store `position` NORMALIZED 0-1 —
 *   `canvas-renderers` draws at `position.x * canvasWidth`. That is already
 *   resolution independent, so those positions must NOT be scaled. For them
 *   `scale` is the only lever that keeps the element proportional to the
 *   canvas, so it is the one that does scale.
 */

/**
 * Single uniform factor for a canvas change, as the geometric mean of the
 * per-axis factors.
 *
 * `Math.min(scaleX, scaleY)` is not reversible: flipping 1920x1080 -> 1080x1920
 * and back multiplies by 0.5625 on both legs, permanently shrinking everything
 * to ~32%. The geometric mean satisfies `f(a->b) * f(b->a) === 1`, so aspect
 * flips round-trip cleanly, and it still collapses to the per-axis factor
 * whenever the aspect ratio is unchanged (a pure resolution change).
 */
export function uniformScaleFactor(scaleX: number, scaleY: number): number {
	return Math.sqrt(scaleX * scaleY);
}

/** Guards against a 0/negative/NaN canvas size producing non-finite coordinates. */
export function isUsableCanvasSize(width: number, height: number): boolean {
	return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

/**
 * Keyframed values use the same coordinate convention as the base transform on
 * the same clip, so a resize that moves `transform.position` has to move the
 * animated positions too — otherwise the clip snaps back to its pre-resize
 * offsets the moment playback reaches a keyframe. `scale.*` is deliberately
 * left alone, matching the base transform.
 */
function rescaleClipKeyframes(
	keyframes: readonly Keyframe[],
	scaleX: number,
	scaleY: number,
): Keyframe[] {
	return keyframes.map((kf) => {
		const factor =
			kf.property === "position.x"
				? scaleX
				: kf.property === "position.y"
					? scaleY
					: null;
		if (factor === null || typeof kf.value !== "number") return kf;
		return { ...kf, value: kf.value * factor };
	});
}

export interface ResponsiveResizeResult {
	/** Updated timeline clips (position transforms adjusted) */
	clips: Project["timeline"]["tracks"];
	/** Updated subtitles (fontSize adjusted) */
	subtitles: Project["timeline"]["subtitles"];
}

export function responsiveResize(
	oldWidth: number,
	oldHeight: number,
	newWidth: number,
	newHeight: number,
	project: Project,
): ResponsiveResizeResult {
	const unchanged = {
		clips: project.timeline.tracks,
		subtitles: project.timeline.subtitles,
	};

	if (oldWidth === newWidth && oldHeight === newHeight) return unchanged;
	if (!isUsableCanvasSize(oldWidth, oldHeight)) return unchanged;
	if (!isUsableCanvasSize(newWidth, newHeight)) return unchanged;

	const scaleX = newWidth / oldWidth;
	const scaleY = newHeight / oldHeight;
	const uniformScale = uniformScaleFactor(scaleX, scaleY);

	// ── Timeline clips: pixel offsets from centre scale per axis. `scale` is
	// left alone because the renderer already contain-fits to the canvas. ──
	const tracks = project.timeline.tracks.map((track) => ({
		...track,
		clips: track.clips.map((clip) => ({
			...clip,
			transform: {
				...clip.transform,
				position: {
					x: clip.transform.position.x * scaleX,
					y: clip.transform.position.y * scaleY,
				},
			},
			keyframes: clip.keyframes
				? rescaleClipKeyframes(clip.keyframes, scaleX, scaleY)
				: clip.keyframes,
		})),
	}));

	// ── Subtitles: position is semantic (top/center/bottom), so only the pixel
	// font size adapts. Left unrounded so repeated resizes don't drift. ──
	const subtitles = project.timeline.subtitles.map((sub) => ({
		...sub,
		style: sub.style
			? {
					...sub.style,
					fontSize: sub.style.fontSize * uniformScale,
				}
			: sub.style,
	}));

	return { clips: tracks, subtitles };
}

/** The keyframes of a title or graphic: an animated size replaces the clip's own, so it adapts with it. */
function rescaleSizeKeyframes(keyframes: readonly Keyframe[], uniformScale: number): Keyframe[] {
	return keyframes.map((kf) =>
		(kf.property === "scale.x" || kf.property === "scale.y") && typeof kf.value === "number"
			? { ...kf, value: kf.value * uniformScale }
			: kf,
	);
}

/**
 * Rescale TextClip transforms for a canvas change.
 *
 * Position is normalized 0-1 and therefore untouched; only `scale` adapts so
 * the text keeps its size relative to the canvas.
 */
export function rescaleTextClips(
	textClips: readonly TextClip[],
	uniformScale: number,
): TextClip[] {
	return textClips.map((clip) => ({
		...clip,
		transform: {
			...clip.transform,
			scale: {
				x: clip.transform.scale.x * uniformScale,
				y: clip.transform.scale.y * uniformScale,
			},
		},
		keyframes: clip.keyframes && rescaleSizeKeyframes(clip.keyframes, uniformScale),
	}));
}

/**
 * Rescale graphics-track clip transforms for a canvas change.
 *
 * Same convention as text: normalized position stays put, `scale` adapts.
 */
export function rescaleGraphicClips<
	T extends ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip,
>(
	clips: readonly T[],
	uniformScale: number,
): T[] {
	return clips.map((clip) => ({
		...clip,
		transform: {
			...clip.transform,
			scale: {
				x: clip.transform.scale.x * uniformScale,
				y: clip.transform.scale.y * uniformScale,
			},
		},
		keyframes: clip.keyframes && rescaleSizeKeyframes(clip.keyframes, uniformScale),
	}));
}
