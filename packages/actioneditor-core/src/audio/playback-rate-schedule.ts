/**
 * playback-rate-schedule.ts — make a clip's audio follow its speed ramp.
 *
 * A clip's speed can vary over its length: `SpeedEngine` holds ramp keyframes and
 * freeze frames, and the video renderers ask it, per frame, which source time to
 * draw. The audio renderers only ever read the scalar `clip.speed`, so a ramped
 * clip's picture accelerated while its sound played straight through — and a freeze
 * frame held the image while the audio ran on underneath it.
 *
 * `AudioBufferSourceNode.playbackRate` is an AudioParam, so the rate can be
 * scheduled over time in both a live and an offline context. Rather than
 * re-deriving the curve from the keyframes — which would have to reproduce the
 * engine's easing exactly, and would drift from the picture wherever it didn't —
 * this samples the engine's own playback-to-source mapping and takes its slope.
 * Whatever the engine says the video is doing, the audio does.
 *
 * Sampled at {@link RATE_SAMPLE_SECONDS}, so the audio can lag the picture by at
 * most that much at a ramp's steepest point. Stepped rather than ramped between
 * samples because a linear rate ramp integrates to a different amount of consumed
 * source than the engine's easing does, and that error accumulates into drift for
 * the rest of the clip; a step's error is bounded by one sample.
 */

/**
 * Interval at which the speed curve is sampled, in playback seconds.
 *
 * 50ms is about 2.5 frames at 50fps: fine enough that a ramp doesn't sound
 * stepped, coarse enough that a 60-second clip is a few hundred events rather
 * than tens of thousands.
 */
const RATE_SAMPLE_SECONDS = 0.05;

/**
 * Rate below which the source is treated as stopped.
 *
 * `playbackRate` of exactly 0 is legal and holds the position, which is what a
 * freeze frame wants, but a tiny non-zero rate would crawl and sound like a
 * artefact rather than a hold.
 */
const MIN_AUDIBLE_RATE = 0.01;

/** Ceiling on the scheduled rate; past this the audio is inaudible noise anyway. */
const MAX_RATE = 20;

/** The subset of `SpeedEngine` this needs, so a caller can pass a stub in a test. */
export interface SpeedMapping {
	getSourceTimeAtPlaybackTime(clipId: string, playbackTime: number): number;
}

export interface PlaybackRateScheduleOptions {
	/** Context time at which the clip starts sounding. */
	contextStartTime: number;
	/** Seconds between the clip's own start and where this render begins. */
	offsetInClip: number;
	/** Seconds of playback to schedule. */
	duration: number;
	/** Rate to use when the clip has no ramp — its scalar speed. */
	baseRate: number;
}

/**
 * Whether a clip's speed varies over its length.
 *
 * Sampling has a cost, so the constant case — overwhelmingly the common one —
 * takes a single `value` assignment instead.
 */
export function hasVariableSpeed(
	mapping: SpeedMapping,
	clipId: string,
	duration: number,
	baseRate: number,
	offsetInClip = 0,
): boolean {
	if (duration <= 0) return false;
	// Sampled over the span actually being rendered, not from the clip's head: a
	// clip resumed after a seek into a freeze frame is flat 1x over its first
	// second and held for the part being played, and sampling from 0 would call
	// that constant and let the sound run on under a held picture.
	const steps = Math.min(20, Math.max(2, Math.ceil(duration / RATE_SAMPLE_SECONDS)));
	const step = duration / steps;
	for (let i = 0; i < steps; i++) {
		const from = mapping.getSourceTimeAtPlaybackTime(clipId, offsetInClip + i * step);
		const to = mapping.getSourceTimeAtPlaybackTime(
			clipId,
			offsetInClip + (i + 1) * step,
		);
		const rate = Math.abs(to - from) / step;
		if (Math.abs(rate - baseRate) > 0.01) return true;
	}
	return false;
}

/**
 * Schedule `param` to follow the clip's speed curve.
 *
 * Returns the number of events written, which is 1 for a clip whose speed is
 * constant.
 */
export function scheduleClipPlaybackRate(
	param: AudioParam,
	mapping: SpeedMapping,
	clipId: string,
	options: PlaybackRateScheduleOptions,
): number {
	const { contextStartTime, offsetInClip, duration, baseRate } = options;

	// A negative rate plays the buffer backwards. Reverse is a property of the whole
	// clip rather than of a ramp, so its sign is carried separately: the mapping
	// reports source time decreasing for a reversed clip, and taking its slope
	// would lose the direction.
	const sign = baseRate < 0 ? -1 : 1;
	const magnitude = Math.max(
		MIN_AUDIBLE_RATE,
		Math.min(MAX_RATE, Math.abs(baseRate) || 1),
	);

	if (
		duration <= 0 ||
		!hasVariableSpeed(mapping, clipId, duration, magnitude, offsetInClip)
	) {
		param.value = magnitude * sign;
		return 1;
	}

	let events = 0;

	for (let t = 0; t < duration; t += RATE_SAMPLE_SECONDS) {
		const window = Math.min(RATE_SAMPLE_SECONDS, duration - t);
		if (window <= 0) break;

		const from = mapping.getSourceTimeAtPlaybackTime(clipId, offsetInClip + t);
		const to = mapping.getSourceTimeAtPlaybackTime(clipId, offsetInClip + t + window);
		// The slope of source time against playback time IS the playback rate.
		// Absolute, because a reversed clip's source time decreases.
		const rate = Math.abs(to - from) / window;

		// A freeze frame maps a whole span to one source time, giving a slope of 0 —
		// which holds the audio, matching the held picture.
		const scheduled =
			rate < MIN_AUDIBLE_RATE ? 0 : Math.min(MAX_RATE, rate) * sign;

		param.setValueAtTime(scheduled, contextStartTime + t);
		events++;
	}

	return events;
}
