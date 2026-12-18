/**
 * The motion tracker used to be a sine wave: `simulateTracking` returned
 * `sin(index * 0.1) * 50` regardless of the pixels, so every clip tracked the
 * same imaginary object and every "confidence" number was `0.85 + random()`.
 *
 * These tests are the reason to believe the replacement. Synthetic frames are
 * generated with a displacement we chose, so the tracker's answer can be checked
 * against the truth rather than against itself: translation, subpixel
 * translation, motion too large for one window, zoom, rotation, a flat patch
 * that must be refused, and an outlier that must not drag the result.
 */
import assert from "node:assert/strict";

import {
	CONVERGENCE_EPSILON,
	buildPyramid,
	computeConfidence,
	consensusMotion,
	downsample,
	estimateScaleRotation,
	median,
	minEigenvalue,
	sampleBilinear,
	selectFeatures,
	smoothPath,
	toGray,
	trackPoint,
	trackPoints,
	type FeatureTrack,
	type GrayImage,
	type Point,
} from "../packages/actioneditor-core/src/video/optical-flow";

const W = 160;
const H = 120;

// ─── Synthetic imagery ───────────────────────────────────────────────────────

/**
 * A field of smooth Gaussian blobs at pseudo-random positions.
 *
 * Deterministic, band-limited (so downsampling does not alias), rich in corners
 * in every direction, and — critically — *non-repeating*. A sum of sinusoids
 * looks like good test imagery but is periodic, so a shift of half a period is
 * genuinely ambiguous and would make the large-motion test unpassable for
 * reasons that have nothing to do with the tracker.
 *
 * Defined as a continuous function so a known subpixel shift can be produced by
 * sampling at an offset rather than by resampling an integer image.
 */
const BLOBS: { x: number; y: number; amp: number; sigma: number }[] = (() => {
	let seed = 20260806;
	const rand = (): number => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed / 0x7fffffff;
	};
	// Padded beyond the frame so shifted frames still see structure at the edges.
	return Array.from({ length: 90 }, () => ({
		x: rand() * (W + 80) - 40,
		y: rand() * (H + 80) - 40,
		amp: (rand() * 2 - 1) * 90,
		sigma: 3 + rand() * 5,
	}));
})();

function texture(x: number, y: number): number {
	let v = 128;
	for (const b of BLOBS) {
		const dx = x - b.x;
		const dy = y - b.y;
		const d2 = dx * dx + dy * dy;
		const r2 = b.sigma * b.sigma;
		// Skip blobs too far to contribute, which is most of them.
		if (d2 > 16 * r2) continue;
		v += b.amp * Math.exp(-d2 / (2 * r2));
	}
	return Math.max(0, Math.min(255, v));
}

function render(
	transform: (x: number, y: number) => Point,
	width = W,
	height = H,
): GrayImage {
	const data = new Float32Array(width * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const p = transform(x, y);
			data[y * width + x] = texture(p.x, p.y);
		}
	}
	return { data, width, height };
}

/** Frame where content has moved by (dx, dy) on screen. */
function shifted(dx: number, dy: number): GrayImage {
	return render((x, y) => ({ x: x - dx, y: y - dy }));
}

/** Frame where content is scaled by `s` about the frame centre. */
function zoomed(s: number): GrayImage {
	const cx = W / 2;
	const cy = H / 2;
	return render((x, y) => ({ x: (x - cx) / s + cx, y: (y - cy) / s + cy }));
}

/** Frame where content is rotated by `theta` radians about the centre. */
function rotated(theta: number): GrayImage {
	const cx = W / 2;
	const cy = H / 2;
	// Inverse rotation, since we sample source for each destination pixel.
	const c = Math.cos(-theta);
	const s = Math.sin(-theta);
	return render((x, y) => {
		const dx = x - cx;
		const dy = y - cy;
		return { x: c * dx - s * dy + cx, y: s * dx + c * dy + cy };
	});
}

const base = shifted(0, 0);
const region = { x: 30, y: 25, width: 100, height: 70 };

// ─── Grayscale + sampling ────────────────────────────────────────────────────

{
	// Rec.601 weights, not a flat average: a saturated green must read brighter
	// than a saturated blue.
	const rgba = new Uint8ClampedArray([
		255, 0, 0, 255,
		0, 255, 0, 255,
		0, 0, 255, 255,
		255, 255, 255, 255,
	]);
	const gray = toGray(rgba, 4, 1);
	assert.ok(Math.abs(gray.data[0] - 76.245) < 0.01);
	assert.ok(Math.abs(gray.data[1] - 149.685) < 0.01);
	assert.ok(Math.abs(gray.data[2] - 29.07) < 0.01);
	assert.ok(Math.abs(gray.data[3] - 255) < 0.01);
}

{
	// Bilinear sampling must be exact on grid points and linear between them.
	const img: GrayImage = {
		data: new Float32Array([0, 10, 20, 30]),
		width: 2,
		height: 2,
	};
	assert.equal(sampleBilinear(img, 0, 0), 0);
	assert.equal(sampleBilinear(img, 1, 0), 10);
	assert.equal(sampleBilinear(img, 0.5, 0), 5);
	assert.equal(sampleBilinear(img, 0, 0.5), 10);
	assert.equal(sampleBilinear(img, 0.5, 0.5), 15);
	// Out of range clamps rather than reading garbage or NaN.
	assert.equal(sampleBilinear(img, -5, -5), 0);
	assert.equal(sampleBilinear(img, 99, 99), 30);
}

// ─── Pyramid ─────────────────────────────────────────────────────────────────

{
	const half = downsample(base);
	assert.equal(half.width, W / 2);
	assert.equal(half.height, H / 2);
	// A blur must not invent brightness outside the source range.
	let min = Infinity;
	let max = -Infinity;
	for (const v of half.data) {
		min = Math.min(min, v);
		max = Math.max(max, v);
	}
	let srcMin = Infinity;
	let srcMax = -Infinity;
	for (const v of base.data) {
		srcMin = Math.min(srcMin, v);
		srcMax = Math.max(srcMax, v);
	}
	assert.ok(min >= srcMin - 1e-6 && max <= srcMax + 1e-6);

	const pyr = buildPyramid(base, 4);
	assert.equal(pyr.length, 4);
	assert.equal(pyr[0].width, W);
	assert.equal(pyr[3].width, W / 8);

	// The pyramid stops rather than producing a level smaller than one window.
	const tiny = buildPyramid({ data: new Float32Array(32 * 32), width: 32, height: 32 }, 6, 7);
	assert.equal(tiny.length, 2, "must stop before a level smaller than the window");
	for (const level of tiny) {
		assert.ok(level.width >= 15 && level.height >= 15);
	}
}

// ─── Feature selection ───────────────────────────────────────────────────────

{
	const features = selectFeatures(base, region, { maxFeatures: 40, minDistance: 8 });
	assert.ok(features.length >= 10, `expected corners in a textured region, got ${features.length}`);
	assert.ok(features.length <= 40);

	// Every feature must be inside the region and clear of the frame edge, or its
	// window samples clamped pixels whose motion cannot be recovered.
	for (const f of features) {
		assert.ok(f.x >= region.x - 1 && f.x <= region.x + region.width + 1);
		assert.ok(f.y >= region.y - 1 && f.y <= region.y + region.height + 1);
		assert.ok(f.x >= 8 && f.y >= 8 && f.x <= W - 9 && f.y <= H - 9);
	}

	// Spacing is honoured, so the features are independent observations.
	for (let i = 0; i < features.length; i++) {
		for (let j = i + 1; j < features.length; j++) {
			assert.ok(
				Math.hypot(features[i].x - features[j].x, features[i].y - features[j].y) >= 8 - 1e-9,
				"features must respect minDistance",
			);
		}
	}

	// A flat patch has no corners at all, and must yield none rather than noise.
	const flat: GrayImage = { data: new Float32Array(W * H).fill(120), width: W, height: H };
	assert.equal(selectFeatures(flat, region).length, 0, "a flat image has no features");

	// A region entirely off-frame is not an error, just empty.
	assert.equal(selectFeatures(base, { x: 500, y: 500, width: 50, height: 50 }).length, 0);
	// A degenerate region has nowhere to put a feature centre.
	assert.equal(selectFeatures(base, { x: 60, y: 60, width: 0, height: 0 }).length, 0);
	// The region bounds feature *centres*, not the integration window, so a region
	// far smaller than the window still yields a feature — the window simply reads
	// surrounding pixels. It must not yield a crowd of them.
	const tiny = selectFeatures(base, { x: 60, y: 60, width: 3, height: 3 });
	assert.ok(tiny.length <= 2, `a 3px region should yield at most 2 centres, got ${tiny.length}`);
	for (const f of tiny) {
		assert.ok(f.x >= 60 && f.x <= 63 && f.y >= 60 && f.y <= 63);
	}
}

{
	// A vertical edge is trackable across but not along: the smaller eigenvalue,
	// which is the Shi-Tomasi score, must stay near zero. This is exactly the
	// aperture problem the min-eigenvalue test exists to catch.
	const edge = new Float32Array(W * H);
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) edge[y * W + x] = x < W / 2 ? 20 : 220;
	}
	const edgeImg: GrayImage = { data: edge, width: W, height: H };
	const onEdge = selectFeatures(edgeImg, { x: W / 2 - 20, y: 40, width: 40, height: 40 });
	assert.equal(onEdge.length, 0, "a straight edge must not be selected as a corner");

	assert.equal(minEigenvalue(5, 0, 0), 0, "a pure x-gradient has no y constraint");
	assert.ok(Math.abs(minEigenvalue(4, 0, 9) - 4) < 1e-9);
	// Symmetric in its arguments' roles.
	assert.ok(Math.abs(minEigenvalue(9, 0, 4) - 4) < 1e-9);
}

// ─── Translation recovery ────────────────────────────────────────────────────

const prevPyr = buildPyramid(base, 4);
const features = selectFeatures(base, region, { maxFeatures: 40, minDistance: 8 });

function recover(next: GrayImage): ReturnType<typeof consensusMotion> {
	const tracks = trackPoints(prevPyr, buildPyramid(next, 4), features);
	return consensusMotion(tracks);
}

for (const [dx, dy] of [
	[3, 0],
	[0, -4],
	[5, 7],
	[-6, 3],
] as const) {
	const got = recover(shifted(dx, dy));
	assert.ok(
		Math.abs(got.displacement.x - dx) < 0.3 && Math.abs(got.displacement.y - dy) < 0.3,
		`translation (${dx},${dy}) recovered as (${got.displacement.x.toFixed(2)},${got.displacement.y.toFixed(2)})`,
	);
	assert.ok(got.confidence > 0.5, `confidence too low for a clean shift: ${got.confidence}`);
	assert.ok(got.outliers.length <= 2, "a rigid shift should produce almost no outliers");
}

{
	// Subpixel: the whole point of bilinear sampling. Rounding to whole pixels
	// would drift a long track badly.
	const got = recover(shifted(1.4, -0.6));
	assert.ok(
		Math.abs(got.displacement.x - 1.4) < 0.2 && Math.abs(got.displacement.y + 0.6) < 0.2,
		`subpixel shift recovered as (${got.displacement.x.toFixed(3)},${got.displacement.y.toFixed(3)})`,
	);
}

{
	// Zero motion must read as zero, not as small noise that would accumulate.
	const got = recover(shifted(0, 0));
	assert.ok(Math.hypot(got.displacement.x, got.displacement.y) < 0.05);
	assert.ok(got.confidence > 0.8, "an identical frame should be maximally confident");
	assert.ok(Math.abs(got.scale - 1) < 0.02);
	assert.ok(Math.abs(got.rotation) < 0.01);
}

{
	// Motion far larger than the 15x15 window is the reason the pyramid exists:
	// at 8x downsampling a 30px shift is under 4px, well inside one window.
	const large = shifted(30, -21);
	const pyramidal = consensusMotion(trackPoints(prevPyr, buildPyramid(large, 4), features));
	assert.ok(
		Math.abs(pyramidal.displacement.x - 30) < 1 &&
			Math.abs(pyramidal.displacement.y + 21) < 1,
		`pyramidal tracking lost a 30px shift: (${pyramidal.displacement.x.toFixed(1)},${pyramidal.displacement.y.toFixed(1)})`,
	);

	// The control: the same tracker with the pyramid removed. Without this the
	// test above would pass just as well on a single-level implementation and
	// would prove nothing about the pyramid being load-bearing.
	const singleLevel = consensusMotion(trackPoints([base], [large], features));
	assert.ok(
		Math.hypot(singleLevel.displacement.x - 30, singleLevel.displacement.y + 21) > 8,
		`single-level LK must fail at 30px, but reported (${singleLevel.displacement.x.toFixed(1)},${singleLevel.displacement.y.toFixed(1)})`,
	);

	// Motion beyond even the coarsest level cannot be recovered — but it must be
	// *reported* as unreliable rather than returned as a confident wrong answer,
	// because a caller uses confidence to decide whether to trust the frame.
	const tooFar = consensusMotion(trackPoints(prevPyr, buildPyramid(shifted(60, -45), 4), features));
	const wrong = Math.hypot(tooFar.displacement.x - 60, tooFar.displacement.y + 45);
	if (wrong > 5) {
		assert.ok(
			tooFar.confidence < 0.5,
			`a failed track must not look confident (off by ${wrong.toFixed(1)}px at confidence ${tooFar.confidence.toFixed(2)})`,
		);
	}
}

// ─── Scale and rotation ──────────────────────────────────────────────────────

{
	const got = recover(zoomed(1.15));
	assert.ok(
		got.scale > 1.06 && got.scale < 1.24,
		`zoom-in should report scale > 1, got ${got.scale.toFixed(3)}`,
	);

	const out = recover(zoomed(0.88));
	assert.ok(
		out.scale < 0.96 && out.scale > 0.78,
		`zoom-out should report scale < 1, got ${out.scale.toFixed(3)}`,
	);
}

{
	const theta = 0.09;
	const got = recover(rotated(theta));
	assert.ok(
		Math.abs(got.rotation - theta) < 0.05,
		`rotation ${theta} recovered as ${got.rotation.toFixed(4)}`,
	);
	// Rotation about the frame centre must not be mistaken for a big translation.
	assert.ok(Math.hypot(got.displacement.x, got.displacement.y) < 3);

	const back = recover(rotated(-theta));
	assert.ok(back.rotation < 0, "rotation sign must follow the direction of motion");
}

{
	// Points crowded near the centroid give a near-zero lever arm; dividing by it
	// would turn subpixel noise into a wild rotation, so they are skipped.
	const crowded: FeatureTrack[] = [
		{ from: { x: 50, y: 50 }, to: { x: 50.2, y: 50 }, ok: true, residual: 1, eigenvalue: 1 },
		{ from: { x: 51, y: 50 }, to: { x: 51, y: 50.2 }, ok: true, residual: 1, eigenvalue: 1 },
		{ from: { x: 50, y: 51 }, to: { x: 49.8, y: 51 }, ok: true, residual: 1, eigenvalue: 1 },
	];
	const got = estimateScaleRotation(crowded);
	assert.equal(got.scale, 1, "degenerate geometry must fall back to no scale");
	assert.equal(got.rotation, 0, "degenerate geometry must fall back to no rotation");

	// Too few correspondences is likewise undeterminable rather than guessed.
	assert.deepEqual(estimateScaleRotation(crowded.slice(0, 2)), { scale: 1, rotation: 0 });
}

// ─── Rejections ──────────────────────────────────────────────────────────────

{
	// A point on a flat patch cannot be tracked and must say so rather than
	// returning a confident zero.
	const flat: GrayImage = { data: new Float32Array(W * H).fill(90), width: W, height: H };
	const flatPyr = buildPyramid(flat, 4);
	const track = trackPoint(flatPyr, flatPyr, { x: 80, y: 60 });
	assert.ok(track.eigenvalue < 1e-6, "a flat patch has no gradient structure");
	// Nothing moved, so `to` must not have wandered.
	assert.ok(Math.hypot(track.to.x - 80, track.to.y - 60) < 1e-6);
}

{
	// Total content change (a hard cut) must be reported as lost, not tracked.
	const noise = new Float32Array(W * H);
	let seed = 7;
	for (let i = 0; i < noise.length; i++) {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		noise[i] = (seed % 256);
	}
	const cut = consensusMotion(
		trackPoints(prevPyr, buildPyramid({ data: noise, width: W, height: H }, 4), features),
	);
	assert.ok(
		cut.confidence < 0.35,
		`a hard cut must not look confident, got ${cut.confidence.toFixed(3)}`,
	);
}

{
	// Consensus: one feature bolting in the wrong direction is the case the mean
	// gets wrong and the median gets right. Ten features agree on +5; one claims
	// -40, which an average would drag to +0.9.
	const tracks: FeatureTrack[] = [];
	for (let i = 0; i < 10; i++) {
		tracks.push({
			from: { x: 40 + i * 6, y: 50 },
			to: { x: 45 + i * 6, y: 50 },
			ok: true,
			residual: 2,
			eigenvalue: 5,
		});
	}
	tracks.push({
		from: { x: 100, y: 50 },
		to: { x: 60, y: 50 },
		ok: true,
		residual: 2,
		eigenvalue: 5,
	});

	const got = consensusMotion(tracks);
	assert.ok(
		Math.abs(got.displacement.x - 5) < 0.01,
		`the outlier must not move the estimate, got ${got.displacement.x}`,
	);
	assert.equal(got.outliers.length, 1, "the disagreeing feature must be named");
	assert.equal(got.inliers.length, 10);

	const mean = tracks.reduce((s, t) => s + (t.to.x - t.from.x), 0) / tracks.length;
	assert.ok(Math.abs(mean - 5) > 3, "the mean is expected to be wrong here");
}

{
	// A still shot: every feature agrees to within subpixel noise, and the MAD is
	// therefore ~0. Without a floor on the cutoff, a 0.2px wobble would be
	// "3 x MAD" and every feature would be rejected as an outlier.
	const tracks: FeatureTrack[] = [];
	for (let i = 0; i < 8; i++) {
		tracks.push({
			from: { x: 40 + i * 8, y: 60 },
			to: { x: 40 + i * 8 + (i % 2 === 0 ? 0.05 : -0.05), y: 60 },
			ok: true,
			residual: 1,
			eigenvalue: 5,
		});
	}
	const got = consensusMotion(tracks);
	assert.equal(got.outliers.length, 0, "subpixel noise on a still shot is not an outlier");
	assert.equal(got.inliers.length, 8);
}

{
	// Nothing tracked at all: confidence 0, no motion invented.
	const lost = consensusMotion([
		{ from: { x: 1, y: 1 }, to: { x: 1, y: 1 }, ok: false, residual: Infinity, eigenvalue: 0 },
	]);
	assert.equal(lost.confidence, 0);
	assert.deepEqual(lost.displacement, { x: 0, y: 0 });
	assert.equal(lost.scale, 1);
	assert.equal(lost.rotation, 0);

	assert.equal(consensusMotion([]).confidence, 0);
}

// ─── Confidence shape ────────────────────────────────────────────────────────

{
	const good: FeatureTrack[] = Array.from({ length: 20 }, (_, i) => ({
		from: { x: i, y: 0 },
		to: { x: i + 1, y: 0 },
		ok: true,
		residual: 1,
		eigenvalue: 9,
	}));

	assert.equal(computeConfidence(0, 0, []), 0);
	assert.equal(computeConfidence(20, 0, []), 0);

	const full = computeConfidence(20, 20, good);
	assert.ok(full > 0.8 && full <= 1, `clean track should be confident, got ${full}`);

	// Fewer survivors is less confident even when those survivors matched well.
	const half = computeConfidence(20, 10, good.slice(0, 10));
	assert.ok(half < full, "losing half the features must cost confidence");

	// Poor matches are less confident even when every feature survived.
	const noisy = good.map((t) => ({ ...t, residual: 40 }));
	assert.ok(
		computeConfidence(20, 20, noisy) < full,
		"a high residual must cost confidence",
	);

	// Three agreeing features are not as trustworthy as twenty.
	const sparse = computeConfidence(3, 3, good.slice(0, 3));
	assert.ok(sparse < full, "little support must cost confidence");
	assert.ok(sparse >= 0 && sparse <= 1);
}

// ─── Path smoothing ──────────────────────────────────────────────────────────

{
	const jittery: Point[] = Array.from({ length: 21 }, (_, i) => ({
		x: i * 2 + (i % 2 === 0 ? 1.5 : -1.5),
		y: 50,
	}));

	// A radius of 0 must be the identity, so "no smoothing" really means none.
	assert.deepEqual(smoothPath(jittery, 0), jittery);
	assert.deepEqual(smoothPath([], 3), []);

	const smoothed = smoothPath(jittery, 2);
	assert.equal(smoothed.length, jittery.length);

	const jitterOf = (path: readonly Point[]): number => {
		let total = 0;
		for (let i = 1; i < path.length - 1; i++) {
			total += Math.abs(path[i].x - (path[i - 1].x + path[i + 1].x) / 2);
		}
		return total;
	};
	assert.ok(
		jitterOf(smoothed) < jitterOf(jittery) / 2,
		"smoothing must actually reduce second-difference jitter",
	);

	// Endpoints are held: the radius shrinks symmetrically rather than the window
	// being truncated on one side, so the path does not slide inward at the ends.
	assert.equal(smoothed[0].x, jittery[0].x, "the first frame must not be dragged");
	assert.equal(
		smoothed[smoothed.length - 1].x,
		jittery[jittery.length - 1].x,
		"the last frame must not be dragged",
	);
	assert.ok(smoothed.every((p) => p.y === 50), "a constant axis stays constant");

	// A straight line must come back a straight line — a centred average has no
	// phase lag, so smoothing a linear path may not shift or shorten it.
	const ramp: Point[] = Array.from({ length: 15 }, (_, i) => ({ x: i * 3, y: i }));
	for (const [i, p] of smoothPath(ramp, 3).entries()) {
		assert.ok(Math.abs(p.x - ramp[i].x) < 1e-9 && Math.abs(p.y - ramp[i].y) < 1e-9);
	}
}

// ─── Utilities ───────────────────────────────────────────────────────────────

{
	assert.equal(median([]), 0);
	assert.equal(median([5]), 5);
	assert.equal(median([3, 1, 2]), 2);
	assert.equal(median([4, 1, 3, 2]), 2.5);
	// Must not mutate the caller's array — the consensus code reuses its inputs.
	const input = [3, 1, 2];
	median(input);
	assert.deepEqual(input, [3, 1, 2]);

	assert.ok(CONVERGENCE_EPSILON > 0 && CONVERGENCE_EPSILON < 0.5);
}

console.log("optical-flow: all assertions passed");
