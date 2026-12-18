/**
 * optical-flow.ts — Pyramidal Lucas-Kanade feature tracking.
 *
 * This is the arithmetic behind motion tracking, kept free of video elements,
 * canvases and engine state so it can be tested against synthetic frames whose
 * true displacement is known.
 *
 * The shape of the algorithm is the standard one:
 *
 *   1. Pick corners inside the user's region (Shi-Tomasi: a corner is a window
 *      whose gradient covariance has a large *smaller* eigenvalue, meaning the
 *      window is constrained in both directions rather than along an edge).
 *   2. Build a Gaussian pyramid of both frames. A 15x15 window can only see
 *      motion of a few pixels, so large motion is solved at a coarse level and
 *      refined downward, each level doubling the inherited guess.
 *   3. At each level iterate the LK step: assume brightness constancy, take the
 *      first-order expansion, and solve the 2x2 normal equations for the
 *      displacement that best cancels the temporal difference.
 *
 * The parts that matter for the result being usable rather than merely
 * plausible are the rejections: a point whose gradient matrix is near-singular
 * is untrackable, a point that lands outside the frame is lost, and a point that
 * disagrees with the median of its neighbours is following something else (a
 * passing object, a specular highlight) and must not be allowed to drag the
 * region with it.
 */

export interface Point {
	x: number;
	y: number;
}

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Single-channel image, values in 0..255 but stored as floats for gradients. */
export interface GrayImage {
	readonly data: Float32Array;
	readonly width: number;
	readonly height: number;
}

// ─── Defaults ────────────────────────────────────────────────────────────────

/** Half-width of the LK integration window; 7 gives the usual 15x15. */
export const DEFAULT_WINDOW_RADIUS = 7;
/** Levels including the original, so 4 means up to 8x downsampling. */
export const DEFAULT_PYRAMID_LEVELS = 4;
export const DEFAULT_MAX_ITERATIONS = 20;
/** Stop refining once a level moves the point less than this (pixels). */
export const CONVERGENCE_EPSILON = 0.03;
/**
 * Minimum Shi-Tomasi score *per pixel of window* for a point to be considered
 * trackable. Below this the gradient covariance is effectively singular — a flat
 * patch, or a straight edge where displacement along the edge is unrecoverable.
 *
 * Normalising by window area is what makes one constant serve every window size.
 * Expressed in squared grey levels, so 0.5 means the window must vary by about
 * one grey level per pixel in *both* directions; a step edge scores exactly zero
 * here no matter how strong the step is.
 */
export const MIN_EIGENVALUE_PER_PIXEL = 0.5;

// ─── Image helpers ───────────────────────────────────────────────────────────

/** Rec.601 luma, matching what the eye weights and what codecs preserve. */
export function toGray(
	rgba: Uint8ClampedArray | Uint8Array,
	width: number,
	height: number,
): GrayImage {
	const data = new Float32Array(width * height);
	for (let i = 0, p = 0; i < data.length; i++, p += 4) {
		data[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
	}
	return { data, width, height };
}

/**
 * Halve the image with a 5-tap binomial kernel (the classic [1 4 6 4 1]/16
 * approximation of a Gaussian). Plain 2x2 averaging aliases, and aliasing at a
 * coarse level moves the coarse solution, which the finer levels then refine
 * into the wrong place.
 */
export function downsample(img: GrayImage): GrayImage {
	const w = Math.max(1, img.width >> 1);
	const h = Math.max(1, img.height >> 1);
	const out = new Float32Array(w * h);
	const K = [1, 4, 6, 4, 1];

	// Separable: horizontal blur into a scratch buffer at full height, then
	// vertical blur while subsampling.
	const tmp = new Float32Array(w * img.height);
	for (let y = 0; y < img.height; y++) {
		for (let x = 0; x < w; x++) {
			let sum = 0;
			let norm = 0;
			const cx = x * 2;
			for (let k = 0; k < 5; k++) {
				const sx = cx + k - 2;
				if (sx < 0 || sx >= img.width) continue;
				sum += K[k] * img.data[y * img.width + sx];
				norm += K[k];
			}
			tmp[y * w + x] = sum / norm;
		}
	}
	for (let y = 0; y < h; y++) {
		const cy = y * 2;
		for (let x = 0; x < w; x++) {
			let sum = 0;
			let norm = 0;
			for (let k = 0; k < 5; k++) {
				const sy = cy + k - 2;
				if (sy < 0 || sy >= img.height) continue;
				sum += K[k] * tmp[sy * w + x];
				norm += K[k];
			}
			out[y * w + x] = sum / norm;
		}
	}
	return { data: out, width: w, height: h };
}

/**
 * Coarse-to-fine pyramid, index 0 being the full-resolution image. Stops early
 * when a further halving would leave less than one LK window.
 */
export function buildPyramid(
	img: GrayImage,
	levels = DEFAULT_PYRAMID_LEVELS,
	windowRadius = DEFAULT_WINDOW_RADIUS,
): GrayImage[] {
	const minSide = 2 * windowRadius + 1;
	const pyramid: GrayImage[] = [img];
	for (let l = 1; l < levels; l++) {
		const prev = pyramid[l - 1];
		if (prev.width >> 1 < minSide || prev.height >> 1 < minSide) break;
		pyramid.push(downsample(prev));
	}
	return pyramid;
}

/**
 * Bilinear sample with edge clamping. Subpixel sampling is the whole reason LK
 * can report fractional motion; nearest-neighbour would quantise every
 * iteration back onto the grid and stall.
 */
export function sampleBilinear(img: GrayImage, x: number, y: number): number {
	const { data, width, height } = img;
	const cx = Math.min(Math.max(x, 0), width - 1);
	const cy = Math.min(Math.max(y, 0), height - 1);
	const x0 = Math.floor(cx);
	const y0 = Math.floor(cy);
	const x1 = Math.min(x0 + 1, width - 1);
	const y1 = Math.min(y0 + 1, height - 1);
	const fx = cx - x0;
	const fy = cy - y0;

	const p00 = data[y0 * width + x0];
	const p10 = data[y0 * width + x1];
	const p01 = data[y1 * width + x0];
	const p11 = data[y1 * width + x1];

	return (
		p00 * (1 - fx) * (1 - fy) +
		p10 * fx * (1 - fy) +
		p01 * (1 - fx) * fy +
		p11 * fx * fy
	);
}

// ─── Feature selection ───────────────────────────────────────────────────────

export interface FeatureSelectionOptions {
	/** Upper bound on returned corners, strongest first. */
	maxFeatures?: number;
	/** Minimum spacing in pixels, so features don't cluster on one corner. */
	minDistance?: number;
	/** Discard corners weaker than this fraction of the strongest. */
	qualityLevel?: number;
	windowRadius?: number;
}

interface ScoredPoint extends Point {
	score: number;
}

/**
 * Gradient covariance over the window at (x, y), the matrix every part of LK
 * needs: its eigenvalues say whether the point is trackable, and it is the left
 * side of the least-squares solve.
 */
function gradientMatrix(
	img: GrayImage,
	x: number,
	y: number,
	radius: number,
): { xx: number; xy: number; yy: number } {
	let xx = 0;
	let xy = 0;
	let yy = 0;
	for (let dy = -radius; dy <= radius; dy++) {
		for (let dx = -radius; dx <= radius; dx++) {
			const px = x + dx;
			const py = y + dy;
			const ix =
				(sampleBilinear(img, px + 1, py) - sampleBilinear(img, px - 1, py)) / 2;
			const iy =
				(sampleBilinear(img, px, py + 1) - sampleBilinear(img, px, py - 1)) / 2;
			xx += ix * ix;
			xy += ix * iy;
			yy += iy * iy;
		}
	}
	return { xx, xy, yy };
}

/** Smaller eigenvalue of a symmetric 2x2 — the Shi-Tomasi corner score. */
export function minEigenvalue(xx: number, xy: number, yy: number): number {
	const trace = xx + yy;
	const det = xx * yy - xy * xy;
	const disc = Math.sqrt(Math.max(0, (trace * trace) / 4 - det));
	return trace / 2 - disc;
}

/**
 * Shi-Tomasi corners inside `region`, spaced at least `minDistance` apart.
 *
 * Spacing matters more than it looks: without it every feature piles onto the
 * one high-contrast corner in the region, and the median filter downstream then
 * has nothing independent to compare against.
 */
export function selectFeatures(
	img: GrayImage,
	region: Rect,
	options: FeatureSelectionOptions = {},
): Point[] {
	const radius = options.windowRadius ?? DEFAULT_WINDOW_RADIUS;
	const maxFeatures = options.maxFeatures ?? 60;
	const minDistance = options.minDistance ?? 6;
	const qualityLevel = options.qualityLevel ?? 0.02;

	// A window centred near the frame edge would sample clamped pixels, whose
	// gradients are zero and whose motion is therefore unrecoverable.
	const x0 = Math.max(radius + 1, Math.floor(region.x));
	const y0 = Math.max(radius + 1, Math.floor(region.y));
	const x1 = Math.min(img.width - radius - 2, Math.ceil(region.x + region.width));
	const y1 = Math.min(img.height - radius - 2, Math.ceil(region.y + region.height));
	if (x1 <= x0 || y1 <= y0) return [];

	// Sampling stride: scoring every pixel of a large region is wasted work when
	// the result is thinned to minDistance anyway.
	const stride = Math.max(1, Math.floor(minDistance / 2));

	// An absolute floor as well as the relative `qualityLevel`. Relative alone is
	// not enough: on an image with no corners at all — a flat wall, or a single
	// straight edge — the strongest "corner" is floating-point dust, and a
	// fraction of dust is still dust, so every sample would pass.
	const windowArea = (2 * radius + 1) * (2 * radius + 1);
	const floor = MIN_EIGENVALUE_PER_PIXEL * windowArea;

	const scored: ScoredPoint[] = [];
	for (let y = y0; y <= y1; y += stride) {
		for (let x = x0; x <= x1; x += stride) {
			const { xx, xy, yy } = gradientMatrix(img, x, y, radius);
			const score = minEigenvalue(xx, xy, yy);
			if (score >= floor) scored.push({ x, y, score });
		}
	}
	if (scored.length === 0) return [];

	scored.sort((a, b) => b.score - a.score);
	const threshold = Math.max(floor, scored[0].score * qualityLevel);
	const minDistSq = minDistance * minDistance;

	const chosen: Point[] = [];
	for (const candidate of scored) {
		if (candidate.score < threshold) break;
		if (chosen.length >= maxFeatures) break;
		let tooClose = false;
		for (const kept of chosen) {
			const dx = kept.x - candidate.x;
			const dy = kept.y - candidate.y;
			if (dx * dx + dy * dy < minDistSq) {
				tooClose = true;
				break;
			}
		}
		if (!tooClose) chosen.push({ x: candidate.x, y: candidate.y });
	}
	return chosen;
}

// ─── Lucas-Kanade ────────────────────────────────────────────────────────────

export interface TrackOptions {
	windowRadius?: number;
	maxIterations?: number;
	epsilon?: number;
	/**
	 * Reject a match whose mean absolute intensity difference exceeds this. The
	 * solve always returns *something*; this is what distinguishes a real match
	 * from a point that has left the frame or been occluded.
	 */
	maxResidual?: number;
}

export interface FeatureTrack {
	/** Where the point started, in full-resolution coordinates. */
	from: Point;
	/** Where it ended up. Meaningless unless `ok`. */
	to: Point;
	ok: boolean;
	/** Mean absolute intensity difference over the window after convergence. */
	residual: number;
	/** Smaller eigenvalue of the gradient matrix at the finest level. */
	eigenvalue: number;
}

/**
 * Track one point from `prevPyramid` into `nextPyramid`.
 *
 * Both pyramids must come from `buildPyramid` with the same window radius, so
 * level L of one corresponds to level L of the other.
 */
export function trackPoint(
	prevPyramid: readonly GrayImage[],
	nextPyramid: readonly GrayImage[],
	point: Point,
	options: TrackOptions = {},
): FeatureTrack {
	const radius = options.windowRadius ?? DEFAULT_WINDOW_RADIUS;
	const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
	const epsilon = options.epsilon ?? CONVERGENCE_EPSILON;
	const maxResidual = options.maxResidual ?? 30;

	const levels = Math.min(prevPyramid.length, nextPyramid.length);
	const failed: FeatureTrack = {
		from: point,
		to: point,
		ok: false,
		residual: Number.POSITIVE_INFINITY,
		eigenvalue: 0,
	};
	if (levels === 0) return failed;

	// Guess carried down the pyramid, expressed at the current level's scale.
	let guessX = 0;
	let guessY = 0;
	let residual = Number.POSITIVE_INFINITY;
	let eigenvalue = 0;

	for (let level = levels - 1; level >= 0; level--) {
		const prev = prevPyramid[level];
		const next = nextPyramid[level];
		const scale = 1 / (1 << level);
		const px = point.x * scale;
		const py = point.y * scale;

		// The window must lie inside the level, or the clamped samples outside
		// contribute a constant with no gradient and bias the solve.
		if (
			px < radius + 1 ||
			py < radius + 1 ||
			px > prev.width - radius - 2 ||
			py > prev.height - radius - 2
		) {
			guessX *= 2;
			guessY *= 2;
			continue;
		}

		const { xx, xy, yy } = gradientMatrix(prev, px, py, radius);
		const det = xx * yy - xy * xy;
		eigenvalue = minEigenvalue(xx, xy, yy);
		const windowArea = (2 * radius + 1) * (2 * radius + 1);
		if (eigenvalue / windowArea < MIN_EIGENVALUE_PER_PIXEL || det <= 0) {
			guessX *= 2;
			guessY *= 2;
			continue;
		}

		for (let iter = 0; iter < maxIterations; iter++) {
			let bx = 0;
			let by = 0;
			let absDiff = 0;
			let count = 0;

			for (let dy = -radius; dy <= radius; dy++) {
				for (let dx = -radius; dx <= radius; dx++) {
					const sx = px + dx;
					const sy = py + dy;
					const ix =
						(sampleBilinear(prev, sx + 1, sy) - sampleBilinear(prev, sx - 1, sy)) /
						2;
					const iy =
						(sampleBilinear(prev, sx, sy + 1) - sampleBilinear(prev, sx, sy - 1)) /
						2;
					// Temporal difference at the current guess.
					const diff =
						sampleBilinear(prev, sx, sy) -
						sampleBilinear(next, sx + guessX, sy + guessY);
					bx += ix * diff;
					by += iy * diff;
					absDiff += Math.abs(diff);
					count++;
				}
			}

			residual = absDiff / count;

			// Cramer's rule on the 2x2 normal equations.
			const vx = (yy * bx - xy * by) / det;
			const vy = (xx * by - xy * bx) / det;
			if (!Number.isFinite(vx) || !Number.isFinite(vy)) break;

			guessX += vx;
			guessY += vy;

			if (Math.abs(vx) < epsilon && Math.abs(vy) < epsilon) break;
		}

		// Descending a level doubles the pixel scale, so the guess doubles too.
		if (level > 0) {
			guessX *= 2;
			guessY *= 2;
		}
	}

	const to = { x: point.x + guessX, y: point.y + guessY };
	const finest = nextPyramid[0];
	const inside =
		to.x >= 0 && to.y >= 0 && to.x <= finest.width - 1 && to.y <= finest.height - 1;

	return {
		from: point,
		to,
		ok: inside && residual <= maxResidual && Number.isFinite(residual),
		residual,
		eigenvalue,
	};
}

/** Track many points. Order matches the input. */
export function trackPoints(
	prevPyramid: readonly GrayImage[],
	nextPyramid: readonly GrayImage[],
	points: readonly Point[],
	options: TrackOptions = {},
): FeatureTrack[] {
	return points.map((p) => trackPoint(prevPyramid, nextPyramid, p, options));
}

// ─── Consensus ───────────────────────────────────────────────────────────────

export function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 === 1
		? sorted[mid]
		: (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface FlowConsensus {
	/** Median displacement of the surviving features. */
	displacement: Point;
	/** Scale change implied by the surviving features, 1 when undeterminable. */
	scale: number;
	/** Rotation in radians, 0 when undeterminable. */
	rotation: number;
	/** The features that agreed, after outlier rejection. */
	inliers: FeatureTrack[];
	/** Features that were tracked but disagreed with the median. */
	outliers: FeatureTrack[];
	/** 0..1 — see `computeConfidence`. */
	confidence: number;
}

/**
 * Reduce per-feature displacements to one rigid motion, discarding features
 * that disagree.
 *
 * The median is the estimator rather than the mean because a single feature that
 * jumps onto a passing object is not a small error — it is an arbitrarily large
 * one, and an average would carry the region away with it. Deviation is measured
 * against the median and scaled by the median absolute deviation, so a shaky
 * handheld shot is not penalised for being uniformly shaky.
 */
export function consensusMotion(
	tracks: readonly FeatureTrack[],
	options: { deviationFactor?: number; minDeviationPx?: number } = {},
): FlowConsensus {
	const deviationFactor = options.deviationFactor ?? 3;
	const minDeviationPx = options.minDeviationPx ?? 1.5;

	const tracked = tracks.filter((t) => t.ok);
	const empty: FlowConsensus = {
		displacement: { x: 0, y: 0 },
		scale: 1,
		rotation: 0,
		inliers: [],
		outliers: [],
		confidence: 0,
	};
	if (tracked.length === 0) return empty;

	const dxs = tracked.map((t) => t.to.x - t.from.x);
	const dys = tracked.map((t) => t.to.y - t.from.y);
	const mx = median(dxs);
	const my = median(dys);

	// Median absolute deviation of the displacement magnitude, floored so that a
	// perfectly still shot does not reject every feature for a subpixel wobble.
	const deviations = tracked.map((t, i) =>
		Math.hypot(dxs[i] - mx, dys[i] - my),
	);
	const mad = median(deviations);
	const cutoff = Math.max(minDeviationPx, deviationFactor * mad);

	const inliers: FeatureTrack[] = [];
	const outliers: FeatureTrack[] = [];
	tracked.forEach((t, i) => {
		if (deviations[i] <= cutoff) inliers.push(t);
		else outliers.push(t);
	});

	const kept = inliers.length > 0 ? inliers : tracked;
	const ix = median(kept.map((t) => t.to.x - t.from.x));
	const iy = median(kept.map((t) => t.to.y - t.from.y));
	const { scale, rotation } = estimateScaleRotation(kept);

	return {
		displacement: { x: ix, y: iy },
		scale,
		rotation,
		inliers,
		outliers,
		confidence: computeConfidence(tracks.length, inliers.length, kept),
	};
}

/**
 * Scale and rotation from the way inliers move *relative to their centroid*.
 *
 * Two points are enough in principle but wildly noisy, and points that sit close
 * together give a lever arm near zero — dividing by it turns pixel noise into
 * huge rotations. Pairs below a few pixels apart are skipped, and the per-pair
 * estimates are combined with a median for the same reason as the displacement.
 */
export function estimateScaleRotation(
	tracks: readonly FeatureTrack[],
	minRadius = 4,
): { scale: number; rotation: number } {
	if (tracks.length < 3) return { scale: 1, rotation: 0 };

	const n = tracks.length;
	const fromC = { x: 0, y: 0 };
	const toC = { x: 0, y: 0 };
	for (const t of tracks) {
		fromC.x += t.from.x / n;
		fromC.y += t.from.y / n;
		toC.x += t.to.x / n;
		toC.y += t.to.y / n;
	}

	const scales: number[] = [];
	const rotations: number[] = [];
	for (const t of tracks) {
		const fx = t.from.x - fromC.x;
		const fy = t.from.y - fromC.y;
		const tx = t.to.x - toC.x;
		const ty = t.to.y - toC.y;
		const fr = Math.hypot(fx, fy);
		const tr = Math.hypot(tx, ty);
		if (fr < minRadius || tr < minRadius) continue;
		scales.push(tr / fr);
		// Signed angle between the two radii, wrapped to (-pi, pi].
		let d = Math.atan2(ty, tx) - Math.atan2(fy, fx);
		while (d > Math.PI) d -= 2 * Math.PI;
		while (d <= -Math.PI) d += 2 * Math.PI;
		rotations.push(d);
	}

	if (scales.length === 0) return { scale: 1, rotation: 0 };
	return { scale: median(scales), rotation: median(rotations) };
}

/**
 * Confidence in 0..1, deliberately pessimistic.
 *
 * Three independent ways a track goes wrong, multiplied so any one of them can
 * sink the frame: too few features survived, the surviving ones disagreed, or
 * the matches themselves are poor. A single number is what the UI threshold and
 * the "tracking lost" marker consume, so it has to mean something.
 */
export function computeConfidence(
	requested: number,
	inlierCount: number,
	inliers: readonly FeatureTrack[],
): number {
	if (requested === 0 || inlierCount === 0) return 0;

	// Survival: what fraction of the features we asked about came back usable.
	const survival = inlierCount / requested;

	// Match quality: mean residual as a fraction of a generous ceiling. 8 grey
	// levels of mean absolute difference is already a good match on real footage.
	const meanResidual =
		inliers.reduce((s, t) => s + t.residual, 0) / inliers.length;
	const quality = 1 / (1 + meanResidual / 8);

	// Geometry: a handful of features can agree by accident, so credit grows with
	// count and saturates around a dozen.
	const support = Math.min(1, inlierCount / 12);

	return Math.max(0, Math.min(1, survival * quality * support));
}

// ─── Smoothing ───────────────────────────────────────────────────────────────

/**
 * Centred moving average over a point path.
 *
 * LK is subpixel-accurate but not subpixel-*stable*: successive frames disagree
 * by a fraction of a pixel, which reads as jitter on anything pinned to the
 * track. `window` is a radius in frames; 0 returns the path unchanged.
 *
 * Near the ends the radius shrinks symmetrically rather than the window being
 * truncated on one side. A one-sided average is not centred, so it drags the
 * first and last frames toward the interior — visible as the pinned element
 * sliding into place at the start of the clip and away at the end.
 */
export function smoothPath(path: readonly Point[], window: number): Point[] {
	if (window <= 0 || path.length === 0) return [...path];
	const last = path.length - 1;
	const out: Point[] = [];
	for (let i = 0; i < path.length; i++) {
		const radius = Math.min(window, i, last - i);
		let sx = 0;
		let sy = 0;
		for (let k = -radius; k <= radius; k++) {
			sx += path[i + k].x;
			sy += path[i + k].y;
		}
		const n = 2 * radius + 1;
		out.push({ x: sx / n, y: sy / n });
	}
	return out;
}
