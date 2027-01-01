/**
 * ducking-bridge.ts — apply audio ducking to a clip.
 *
 * Decodes the trigger track's audio, finds where it is speaking, and bakes the
 * resulting envelope onto the target clip as `clip.automation.volume`. The
 * settings are also stored as a disabled-if-removed `ducking` audio effect so
 * the inspector can reopen with them and so they survive a save — see
 * `packages/actioneditor-core/src/audio/ducking.ts` for why this is an envelope
 * rather than a live sidechain.
 */

import {
	buildDuckingAutomation,
	detectSpeechRegions,
	type DuckingSettings,
	type TimeRange,
} from "@actioneditor/core";
import type { Effect } from "@actioneditor/core";
import { useProjectStore } from "../stores/project-store";

export const DUCKING_EFFECT_TYPE = "ducking";

export interface ApplyDuckingParams {
	/** Clip to duck (the music bed). */
	clipId: string;
	/** Track whose audio triggers the ducking (the voice). */
	sourceTrackId: string;
	settings: DuckingSettings;
	onProgress?: (message: string) => void;
}

export interface ApplyDuckingResult {
	/** Number of speech regions that overlapped the clip. */
	regionCount: number;
	/** Automation points written. */
	pointCount: number;
	/** Seconds of the clip that end up ducked. */
	duckedSeconds: number;
}

function findClip(clipId: string) {
	const { project } = useProjectStore.getState();
	for (const track of project.timeline.tracks) {
		const clip = track.clips.find((c) => c.id === clipId);
		if (clip) return { clip, track };
	}
	return null;
}

let sharedContext: AudioContext | null = null;
function getContext(): AudioContext {
	if (!sharedContext) sharedContext = new AudioContext();
	return sharedContext;
}

/**
 * Decode each clip on the trigger track and collect the timeline stretches
 * where it exceeds the threshold. Clips that can't be decoded are skipped
 * rather than failing the whole operation — a missing blob on one clip
 * shouldn't discard the speech found on the others.
 */
async function collectSpeechRegions(
	sourceTrackId: string,
	settings: DuckingSettings,
	onProgress?: (message: string) => void,
): Promise<TimeRange[]> {
	const store = useProjectStore.getState();
	const track = store.project.timeline.tracks.find(
		(t) => t.id === sourceTrackId,
	);
	if (!track) throw new Error("Trigger track not found");

	const regions: TimeRange[] = [];
	const context = getContext();

	for (const [index, clip] of track.clips.entries()) {
		onProgress?.(`Analyzing clip ${index + 1} of ${track.clips.length}…`);
		const mediaItem = store.getMediaItem(clip.mediaId);
		if (!mediaItem?.blob) continue;

		let buffer: AudioBuffer;
		try {
			buffer = await context.decodeAudioData(await mediaItem.blob.arrayBuffer());
		} catch {
			continue;
		}

		// Only the trimmed portion of the source is on the timeline, so analyse
		// the in/out window and offset the result to where it actually plays.
		const startSample = Math.floor((clip.inPoint || 0) * buffer.sampleRate);
		const endSample = Math.min(
			buffer.length,
			Math.floor(((clip.inPoint || 0) + clip.duration) * buffer.sampleRate),
		);
		if (endSample <= startSample) continue;

		const channels: Float32Array[] = [];
		for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
			channels.push(buffer.getChannelData(ch).subarray(startSample, endSample));
		}

		regions.push(
			...detectSpeechRegions(channels, {
				sampleRate: buffer.sampleRate,
				timelineOffset: clip.startTime,
				threshold: settings.threshold,
				holdTime: settings.holdTime,
			}),
		);
	}

	return regions.sort((a, b) => a.start - b.start);
}

export async function applyDucking(
	params: ApplyDuckingParams,
): Promise<ApplyDuckingResult> {
	return (await prepareDucking(params))();
}

/** Listens to the trigger track, and changes nothing yet: what comes back writes the envelope. */
export async function prepareDucking(
	params: ApplyDuckingParams,
): Promise<() => ApplyDuckingResult> {
	const { clipId, sourceTrackId, settings, onProgress } = params;

	if (!findClip(clipId)) throw new Error("Clip to duck not found");

	const regions = await collectSpeechRegions(
		sourceTrackId,
		settings,
		onProgress,
	);
	if (regions.length === 0) {
		throw new Error(
			"No audio above the detection threshold on the trigger track. Try a lower threshold.",
		);
	}

	onProgress?.("Writing volume envelope…");
	return () => writeDucking(clipId, sourceTrackId, settings, regions);
}

function writeDucking(
	clipId: string,
	sourceTrackId: string,
	settings: DuckingSettings,
	regions: TimeRange[],
): ApplyDuckingResult {
	const found = findClip(clipId);
	if (!found) throw new Error("Clip to duck not found");
	const points = buildDuckingAutomation(regions, {
		clipStartTime: found.clip.startTime,
		clipDuration: found.clip.duration,
		settings,
	});

	const store = useProjectStore.getState();
	store.setClipVolumeAutomation(clipId, points);

	// Re-read: setClipVolumeAutomation replaced the clip object.
	const existing = (findClip(clipId)?.clip.audioEffects ?? []).find(
		(e) => e.type === DUCKING_EFFECT_TYPE,
	);
	const effectParams: Record<string, unknown> = { ...settings, sourceTrackId };
	if (existing) {
		store.updateAudioEffect(clipId, existing.id, effectParams);
		store.toggleAudioEffect(clipId, existing.id, true);
	} else {
		const effect: Effect = {
			id: `ducking-${Date.now()}`,
			type: DUCKING_EFFECT_TYPE,
			params: effectParams,
			enabled: true,
		} as Effect;
		store.addAudioEffect(clipId, effect);
	}

	const clipEnd = found.clip.startTime + found.clip.duration;
	const duckedSeconds = regions.reduce((total, region) => {
		const start = Math.max(region.start, found.clip.startTime);
		const end = Math.min(region.end, clipEnd);
		return total + Math.max(0, end - start);
	}, 0);

	return { regionCount: regions.length, pointCount: points.length, duckedSeconds };
}

export function removeDucking(clipId: string): boolean {
	const store = useProjectStore.getState();
	const found = findClip(clipId);
	if (!found) return false;

	store.setClipVolumeAutomation(clipId, null);
	const effect = (found.clip.audioEffects ?? []).find(
		(e) => e.type === DUCKING_EFFECT_TYPE,
	);
	if (effect) store.removeAudioEffect(clipId, effect.id);
	return true;
}

/** Settings previously applied to this clip, for reopening the panel. */
export function readDuckingEffect(
	clipId: string,
): { settings: DuckingSettings; sourceTrackId: string | null } | null {
	const found = findClip(clipId);
	const effect = (found?.clip.audioEffects ?? []).find(
		(e) => e.type === DUCKING_EFFECT_TYPE,
	);
	if (!effect) return null;

	const p = effect.params as Record<string, unknown>;
	const num = (key: string, fallback: number) =>
		typeof p[key] === "number" ? (p[key] as number) : fallback;

	return {
		settings: {
			threshold: num("threshold", -30),
			reduction: num("reduction", 0.7),
			attack: num("attack", 0.1),
			release: num("release", 0.3),
			holdTime: num("holdTime", 0.2),
		},
		sourceTrackId:
			typeof p.sourceTrackId === "string" ? (p.sourceTrackId as string) : null,
	};
}
