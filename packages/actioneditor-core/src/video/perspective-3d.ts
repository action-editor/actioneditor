/**
 * perspective-3d.ts — the one place 3D rotation and `perspective` become a 2D
 * transform.
 *
 * Both render paths draw flat layers with `drawImage`, so a plane rotated about
 * X or Y is foreshortened: projected width scales by cos(rotateY), height by
 * cos(rotateX).
 *
 * `perspective` is the camera distance in pixels, as in CSS. A rotated plane
 * has one edge nearer the camera and one further, and the nearer edge subtends
 * a larger angle: closer camera, larger layer. That magnification is what is
 * modelled here, and it is what makes the parameter mean something.
 *
 * What is *not* modelled is the trapezoid — the near edge growing while the far
 * edge shrinks. Both paths would need a real projective warp for that, and an
 * export that warped while the preview did not would be worse than neither. So
 * this is uniform magnification, applied identically in preview and export,
 * which is why a clip looks the same in both.
 *
 * With no 3D rotation, `perspective` does nothing — the same as CSS, where a
 * perspective on an unrotated element is invisible.
 */

import type { Transform } from "../types/timeline";

/**
 * A layer this much larger than the camera distance would project through the
 * camera plane, where the projection diverges. Real values are nowhere near it
 * (a 200px perspective on a 1080p layer is already extreme), so the clamp only
 * ever protects against nonsense input rather than shaping normal output.
 */
const MAX_MAGNIFICATION = 4;

/**
 * How much a rotated plane grows because part of it is nearer the camera.
 *
 * @param perspective Camera distance in pixels. Non-positive or absent means an
 * orthographic view, and so a factor of exactly 1.
 * @param halfDepth Half the plane's extent along the axis it rotated out of, in
 * pixels — the distance the near edge travels toward the camera.
 */
export function perspectiveMagnification(
	perspective: number | undefined,
	halfDepth: number,
): number {
	if (!perspective || perspective <= 0 || halfDepth <= 0) return 1;
	// d / sqrt(d² - s²): the mean of the near edge's magnification d/(d - s) and
	// the far edge's d/(d + s), so a rotation that hides as much as it reveals
	// leaves the layer's area alone.
	const s = Math.min(halfDepth, perspective * 0.99);
	const factor = perspective / Math.sqrt(perspective * perspective - s * s);
	return Math.min(MAX_MAGNIFICATION, factor);
}

/** The magnification for each axis of a layer rotated in 3D. */
export function perspectiveScale(
	transform: Transform,
	layer: { width: number; height: number },
): { x: number; y: number } {
	const r3 = transform.rotate3d;
	if (!r3 || !transform.perspective) return { x: 1, y: 1 };
	const rad = (deg: number) => (Math.abs(deg) * Math.PI) / 180;
	// Rotating about Y swings the layer's left and right edges in depth, so it is
	// the width that determines how far the near edge comes forward.
	return {
		x: perspectiveMagnification(
			transform.perspective,
			(layer.width * transform.scale.x * Math.sin(rad(r3.y))) / 2,
		),
		y: perspectiveMagnification(
			transform.perspective,
			(layer.height * transform.scale.y * Math.sin(rad(r3.x))) / 2,
		),
	};
}

/**
 * The size a media clip's tilt is measured on. A still counts with its own
 * pixels. Footage counts as wide as the project: its frames come at the
 * source's size in the paused preview and at the output's in an export, and the
 * same perspective would magnify each of them differently.
 */
export function mediaTiltSize(
	frame: { width: number; height: number },
	projectWidth: number,
	footage: boolean,
): { width: number; height: number } {
	return footage ? { width: projectWidth, height: (projectWidth * frame.height) / frame.width } : frame;
}

/**
 * Fold a transform's `rotate3d` and `perspective` into plain 2D scale and
 * rotation, for a path that can only draw flat.
 *
 * @param layer The layer's unscaled pixel size, needed because how much
 * perspective magnifies depends on how large the thing being rotated is.
 */
export function fold3DTransform(
	transform: Transform,
	layer?: { width: number; height: number },
): Transform {
	const r3 = transform.rotate3d;
	if (!r3 || (r3.x === 0 && r3.y === 0 && r3.z === 0)) return transform;

	const cos = (deg: number) =>
		Math.max(0, Math.abs(Math.cos((deg * Math.PI) / 180)));
	const mag = layer
		? perspectiveScale(transform, layer)
		: { x: 1, y: 1 };

	return {
		...transform,
		scale: {
			x: transform.scale.x * cos(r3.y) * mag.x,
			y: transform.scale.y * cos(r3.x) * mag.y,
		},
		rotation: transform.rotation + (r3.z || 0),
	};
}
