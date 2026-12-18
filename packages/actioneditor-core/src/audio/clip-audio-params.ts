import type { Clip, Track } from "../types/timeline";
import { getSpeedEngine } from "../video/speed-engine";

/**
 * A clip's stereo pan, read from its `pan` effect.
 *
 * Pan has no top-level field on `Clip` — it lives in the effects array — so
 * every render path has to agree on where to look. Use this rather than
 * re-deriving it, or preview and export drift apart.
 */
export function readClipPan(clip: Pick<Clip, "effects">): number {
	const panEffect = (clip.effects ?? []).find((e) => e.type === "pan");
	const value = panEffect?.params?.value;
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	return Math.max(-1, Math.min(1, value));
}

/** A track's mixer fader, defaulting to unity. */
export function readTrackVolume(track: Pick<Track, "volume">): number {
	const { volume } = track;
	if (typeof volume !== "number" || !Number.isFinite(volume)) return 1;
	return Math.max(0, Math.min(4, volume));
}

/** A track's mixer pan, defaulting to centre. */
export function readTrackPan(track: Pick<Track, "pan">): number {
	const { pan } = track;
	if (typeof pan !== "number" || !Number.isFinite(pan)) return 0;
	return Math.max(-1, Math.min(1, pan));
}

/**
 * A clip's playback rate and direction.
 *
 * Speed is stored twice: as a scalar on the clip (`clip.speed`, `clip.reversed`)
 * and in full in `SpeedEngine`, which also holds ramp keyframes and freeze frames.
 * The video renderers read the engine and the audio renderers read the clip
 * fields, and the two panels don't write both — the Speed Ramping panel touches
 * only the engine. The result was a clip whose picture ran at 2x while its sound
 * ran at 1x.
 *
 * The engine is authoritative when it knows the clip, since it's the store that
 * can represent everything. The clip fields remain the fallback for a project
 * saved before the engine's state was persisted.
 */
export function readClipSpeed(clip: Pick<Clip, "id" | "speed" | "reversed">): {
	speed: number;
	reversed: boolean;
} {
	const engine = getSpeedEngine();
	const data = engine.getClipSpeedData(clip.id);
	if (data) {
		return {
			speed: data.baseSpeed > 0 ? data.baseSpeed : 1,
			reversed: data.reverse,
		};
	}

	const speed =
		typeof clip.speed === "number" && Number.isFinite(clip.speed) && clip.speed > 0
			? clip.speed
			: 1;
	return { speed, reversed: clip.reversed === true };
}
