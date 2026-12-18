/**
 * ai-scene-local-motion.ts — the numbers behind an AI Scene's Local mode.
 *
 * Local is the fallback mode: instead of queueing Wan on a Clore box, the hop is
 * a camera/parallax move over its start still, rendered in this tab by the
 * browser I2V pipeline (Text2Video-Zero when the ONNX pack is reachable, a
 * geometric warp when it is not). Nothing is invented — the still is the shot —
 * but it costs seconds instead of minutes and needs no worker at all.
 *
 * That trade changes what a hop can hold: a local hop is bounded by a frame
 * budget rather than by Wan's 81 frames, so its duration cap moves with the
 * frame rate. The arithmetic lives here, free of React, the project store and
 * the pipeline, so the inspector's cap, the plan handed to the worker and the
 * tests all read from one place.
 */

/**
 * Frames one local hop may ask for.
 *
 * The ceiling is a latency budget, not a model limit: the diffusion path runs a
 * denoise per frame, and past this a "preview" stops being one. The floor is the
 * point below which the muxed WebM is too short to read as a shot.
 */
export const LOCAL_MOTION_MAX_FRAMES = 48;
export const LOCAL_MOTION_MIN_FRAMES = 4;

/** Drift in pixels, matching the range the AI Gen panel's sliders offer. */
export const LOCAL_MOTION_MAX_STRENGTH = 40;

/** Frame rates offered for a local hop. */
export const LOCAL_MOTION_FPS_CHOICES = [6, 8, 12, 15, 24] as const;

/** How a scene's local hops move. Scene-level: the drift is a look, not a shot. */
export interface LocalMotionSettings {
	/** Horizontal drift in pixels across the whole hop. */
	strengthX?: number;
	/** Vertical drift in pixels across the whole hop. */
	strengthY?: number;
	/** Playback rate; with {@link LOCAL_MOTION_MAX_FRAMES} this sets the cap. */
	fps?: number;
}

export const DEFAULT_LOCAL_MOTION: Required<LocalMotionSettings> = {
	strengthX: 12,
	strengthY: 8,
	fps: 12,
};

function clampStrength(value: unknown, fallback: number): number {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(LOCAL_MOTION_MAX_STRENGTH, Math.max(0, Math.round(num)));
}

/** Snap `value` to an offered rate; anything unrecognised falls back to the default. */
export function clampLocalMotionFps(value: unknown): number {
	const num = Number(value);
	if (!Number.isFinite(num)) return DEFAULT_LOCAL_MOTION.fps;
	let best = DEFAULT_LOCAL_MOTION.fps;
	let bestGap = Number.POSITIVE_INFINITY;
	for (const fps of LOCAL_MOTION_FPS_CHOICES) {
		const gap = Math.abs(fps - num);
		if (gap < bestGap) {
			best = fps;
			bestGap = gap;
		}
	}
	return best;
}

/** Fill in whatever the recipe left out, so callers never branch on undefined. */
export function resolveLocalMotion(
	settings?: LocalMotionSettings | null,
): Required<LocalMotionSettings> {
	return {
		strengthX: clampStrength(
			settings?.strengthX,
			DEFAULT_LOCAL_MOTION.strengthX,
		),
		strengthY: clampStrength(
			settings?.strengthY,
			DEFAULT_LOCAL_MOTION.strengthY,
		),
		fps: clampLocalMotionFps(settings?.fps),
	};
}

/**
 * Longest local hop at this frame rate — the frame budget spread over the rate
 * it plays at. This is why the inspector's cap moves when the rate changes.
 */
export function localMotionMaxSec(fps?: number): number {
	const rate = clampLocalMotionFps(fps);
	return Math.round((LOCAL_MOTION_MAX_FRAMES / rate) * 10) / 10;
}

/** Shortest local hop at this frame rate, from the same budget's floor. */
export function localMotionMinSec(fps?: number): number {
	const rate = clampLocalMotionFps(fps);
	return Math.round((LOCAL_MOTION_MIN_FRAMES / rate) * 10) / 10;
}

/** Frames needed for `durationSec` of motion, inside the budget. */
export function localMotionFrames(durationSec: number, fps?: number): number {
	const rate = clampLocalMotionFps(fps);
	const wanted = Math.round((Number(durationSec) || 0) * rate);
	return Math.min(
		LOCAL_MOTION_MAX_FRAMES,
		Math.max(LOCAL_MOTION_MIN_FRAMES, wanted),
	);
}

/** Everything one local hop needs, plus the length it will actually be. */
export interface LocalMotionPlan extends Required<LocalMotionSettings> {
	frames: number;
	/**
	 * Length of the muxed WebM. Derived rather than requested: a hop asking for
	 * longer than the budget allows lands shorter, and the clip snaps to this.
	 */
	durationSec: number;
}

/**
 * Turn a hop's requested duration and its scene's settings into a render plan.
 *
 * Frames are the quantum here, so the length that comes back is a whole number
 * of them — never exactly what was asked for, and the caller shows the result
 * rather than the request.
 */
export function localMotionPlan(opts: {
	durationSec: number;
	settings?: LocalMotionSettings | null;
}): LocalMotionPlan {
	const resolved = resolveLocalMotion(opts.settings);
	const frames = localMotionFrames(opts.durationSec, resolved.fps);
	return {
		...resolved,
		frames,
		durationSec: Math.round((frames / resolved.fps) * 100) / 100,
	};
}
