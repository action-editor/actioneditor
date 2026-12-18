import type { AutomationPoint } from "../types/timeline";

/**
 * Schedule a clip's volume automation onto a Web Audio gain parameter.
 *
 * `clip.automation.volume` had no consumer in either render path: the offline
 * export set a single static `gain.value = clip.volume`, and the realtime graph
 * did the same, so automation drawn in the mixer was silently inert and audio
 * ducking had nowhere to land. This is the one scheduler both paths use.
 *
 * Point `time` is relative to the clip's own start, matching
 * `getClipVolumeAtTime`. Values multiply the clip's base volume, so automation
 * is a 0..1-style envelope over whatever the fader is set to rather than an
 * absolute level.
 */

const VOLUME_MAX = 4;

function clamp(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(VOLUME_MAX, value));
}

/** Linear interpolation matching `interpolateVolume`, held flat past the ends. */
function valueAt(points: AutomationPoint[], time: number): number {
	if (time <= points[0].time) return points[0].value;
	const last = points[points.length - 1];
	if (time >= last.time) return last.value;
	for (let i = 0; i < points.length - 1; i++) {
		const a = points[i];
		const b = points[i + 1];
		if (time >= a.time && time < b.time) {
			const t = (time - a.time) / (b.time - a.time);
			return a.value + t * (b.value - a.value);
		}
	}
	return last.value;
}

export interface ScheduleVolumeAutomationOptions {
	/** AudioContext time at which this clip's playback begins. */
	contextStartTime: number;
	/** Seconds into the clip that playback begins (non-zero after a seek). */
	offsetInClip: number;
	/** Seconds of the clip that will play. */
	duration: number;
}

/**
 * Returns true when automation was scheduled, false when there is none and the
 * caller should keep its static gain.
 */
export function scheduleClipVolumeAutomation(
	gain: AudioParam,
	points: readonly AutomationPoint[] | undefined,
	baseVolume: number,
	opts: ScheduleVolumeAutomationOptions,
): boolean {
	if (!points || points.length === 0) return false;
	const { contextStartTime, offsetInClip, duration } = opts;
	if (!(duration > 0)) return false;

	const sorted = [...points].sort((a, b) => a.time - b.time);
	const windowEnd = offsetInClip + duration;

	// Times inside the played window, plus its two edges so the ramp starts and
	// ends at the right level even when no point falls exactly there.
	const times = [
		offsetInClip,
		...sorted.map((p) => p.time).filter((t) => t > offsetInClip && t < windowEnd),
		windowEnd,
	];

	gain.cancelScheduledValues(contextStartTime);
	let previous: number | null = null;
	for (const time of times) {
		const value = clamp(baseVolume * valueAt(sorted, time));
		const at = contextStartTime + (time - offsetInClip);
		if (previous === null) {
			gain.setValueAtTime(value, at);
		} else if (value !== previous) {
			gain.linearRampToValueAtTime(value, at);
		}
		previous = value;
	}
	return true;
}
