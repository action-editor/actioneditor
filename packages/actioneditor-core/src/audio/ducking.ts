import type { AutomationPoint } from "../types/timeline";
import type { TimeRange } from "./types";

/**
 * Audio ducking: lower a music bed while a voice track is speaking.
 *
 * Implemented as a volume envelope baked onto the ducked clip rather than a
 * live sidechain compressor. Two reasons: the offline export renders each clip
 * through its own OfflineAudioContext with no cross-clip signal path to feed a
 * sidechain from, and an envelope is inspectable and editable afterwards in the
 * mixer's automation lane. The result is written to
 * `clip.automation.volume`, which both render paths schedule via
 * `scheduleClipVolumeAutomation`.
 *
 * The functions here are pure and take plain sample arrays so they can be
 * tested without Web Audio.
 */

export interface DuckingSettings {
	/** Level in dBFS above which the source counts as speaking. */
	readonly threshold: number;
	/** Fraction to duck by: 0.7 means reduce to 30% of the fader level. */
	readonly reduction: number;
	/** Seconds to ramp down at the start of speech. */
	readonly attack: number;
	/** Seconds to ramp back up after speech ends. */
	readonly release: number;
	/** Seconds of speech-free audio tolerated before releasing (bridges words). */
	readonly holdTime: number;
}

/** Window over which RMS is measured. 20ms tracks syllables without chatter. */
const RMS_WINDOW_SECONDS = 0.02;

/** Mono RMS of one analysis window, averaged across channels. */
function windowRms(
	channels: readonly Float32Array[],
	from: number,
	to: number,
): number {
	let sum = 0;
	let count = 0;
	for (const data of channels) {
		const end = Math.min(to, data.length);
		for (let i = from; i < end; i++) {
			sum += data[i] * data[i];
			count++;
		}
	}
	return count === 0 ? 0 : Math.sqrt(sum / count);
}

export interface DetectSpeechOptions {
	readonly sampleRate: number;
	/** Timeline seconds the first sample corresponds to. */
	readonly timelineOffset: number;
	/** dBFS threshold. */
	readonly threshold: number;
	/** Gaps shorter than this are absorbed rather than ending a region. */
	readonly holdTime: number;
}

/**
 * Find the stretches of timeline where the source is above the threshold.
 * Adjacent stretches separated by less than `holdTime` are merged, so ducking
 * doesn't pump between words.
 */
export function detectSpeechRegions(
	channels: readonly Float32Array[],
	opts: DetectSpeechOptions,
): TimeRange[] {
	if (channels.length === 0 || channels[0].length === 0) return [];

	const { sampleRate, timelineOffset, threshold, holdTime } = opts;
	const windowSamples = Math.max(1, Math.round(RMS_WINDOW_SECONDS * sampleRate));
	const linearThreshold = Math.pow(10, threshold / 20);
	const length = channels[0].length;

	const regions: TimeRange[] = [];
	let openStart: number | null = null;
	let lastLoudEnd = 0;

	for (let i = 0; i < length; i += windowSamples) {
		const windowStart = timelineOffset + i / sampleRate;
		const windowEnd =
			timelineOffset + Math.min(i + windowSamples, length) / sampleRate;
		const loud = windowRms(channels, i, i + windowSamples) >= linearThreshold;

		if (loud) {
			if (openStart === null) {
				// Reopen the previous region instead of starting a new one when the
				// silence between them is shorter than the hold time.
				const previous = regions[regions.length - 1];
				if (previous && windowStart - previous.end < holdTime) {
					openStart = previous.start;
					regions.pop();
				} else {
					openStart = windowStart;
				}
			}
			lastLoudEnd = windowEnd;
		} else if (openStart !== null && windowStart - lastLoudEnd >= holdTime) {
			regions.push({ start: openStart, end: lastLoudEnd });
			openStart = null;
		}
	}

	if (openStart !== null) {
		regions.push({ start: openStart, end: lastLoudEnd });
	}

	return regions;
}

export interface BuildDuckingAutomationOptions {
	/** Timeline second the ducked clip starts at. */
	readonly clipStartTime: number;
	/** Ducked clip length in seconds. */
	readonly clipDuration: number;
	readonly settings: DuckingSettings;
}

/**
 * Turn speech regions into a clip-relative volume envelope.
 *
 * Point times are relative to the clip's own start (matching
 * `getClipVolumeAtTime`) and values are multipliers on the clip's fader, so 1
 * is "unducked" regardless of where the fader sits.
 */
export function buildDuckingAutomation(
	regions: readonly TimeRange[],
	opts: BuildDuckingAutomationOptions,
): AutomationPoint[] {
	const { clipStartTime, clipDuration, settings } = opts;
	const ducked = Math.max(0, Math.min(1, 1 - settings.reduction));

	// Clip-relative, clamped to the clip, dropping regions that miss it.
	const local: TimeRange[] = [];
	for (const region of regions) {
		const start = Math.max(0, region.start - clipStartTime);
		const end = Math.min(clipDuration, region.end - clipStartTime);
		if (end > start) local.push({ start, end });
	}
	if (local.length === 0) return [];

	const points: AutomationPoint[] = [{ time: 0, value: 1 }];
	const push = (time: number, value: number) => {
		const clamped = Math.max(0, Math.min(clipDuration, time));
		const last = points[points.length - 1];
		// A later point at the same instant wins: with a short gap between
		// regions the release and the next attack can collide, and the duck
		// should take precedence over the recovery.
		if (last && Math.abs(last.time - clamped) < 1e-6) {
			points[points.length - 1] = { time: clamped, value };
			return;
		}
		if (clamped >= last.time) points.push({ time: clamped, value });
	};

	for (const region of local) {
		push(Math.max(0, region.start - settings.attack), 1);
		push(region.start, ducked);
		push(region.end, ducked);
		push(region.end + settings.release, 1);
	}

	if (points[points.length - 1].time < clipDuration) {
		push(clipDuration, points[points.length - 1].value);
	}

	return points;
}
