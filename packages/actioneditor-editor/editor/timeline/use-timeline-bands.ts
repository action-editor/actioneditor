"use client";

/**
 * use-timeline-bands.ts — the live band layout the ruler and the clips share.
 *
 * Bands are *derived* from clip timing policy, never authored: there is no lane
 * UI and no slide list. A `length: "source"` clip with no measured duration
 * opens a gutter; anything anchored to the end closes the composition. That is
 * the whole model, so a single selector over the project gives both the ruler
 * its regions and the inspector its playhead readout.
 */

import { useMemo } from "react";
import {
	hasElasticTiming,
	resolveClipTimings,
	type TimedClipInput,
	type TimingBand,
} from "@/lib/clip/timing";
import { useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";
import { useMergeDataStore } from "../../stores/merge-data-store";

export interface TimelineBands {
	bands: TimingBand[];
	/** Resolved composition length, in seconds. */
	duration: number;
	/**
	 * True when at least one source clip's length is still unknown, so the ruler
	 * must draw `//` gutters instead of a continuous clock.
	 */
	indeterminate: boolean;
	/** True when any clip uses a non-default policy at all. */
	elastic: boolean;
}

/**
 * Bands for the open project.
 *
 * A loaded merge row is what collapses the gutters: it gives every source clip a
 * measured media duration, which the row preview writes onto the clips before
 * this recomputes. Without one, `sourceDuration` is absent and the band stays
 * indeterminate — which is the honest answer, not a bug.
 */
export function useTimelineBands(): TimelineBands {
	// `modifiedAt` is the store's change signal; clips are mutated in place inside
	// the engines, so subscribing to the arrays alone misses edits.
	const modifiedAt = useProjectStore((s) => s.project.modifiedAt);
	const tracks = useProjectStore((s) => s.project.timeline.tracks);
	const mediaItems = useProjectStore((s) => s.project.mediaLibrary.items);
	const loadedRowId = useMergeDataStore((s) => s.loadedRowId);

	return useMemo(() => {
		const titleEngine = useEngineStore.getState().getTitleEngine();
		const inputs: TimedClipInput[] = [];

		for (const track of tracks) {
			for (const clip of track.clips) {
				let sourceDuration: number | undefined;
				if (clip.timing?.length === "source") {
					// A row preview imports the row's media, so the library item's own
					// duration is the measured answer once one is loaded.
					const media = mediaItems.find((m) => m.id === clip.mediaId);
					const measured = media?.metadata?.duration;
					if (loadedRowId && measured && measured > 0) sourceDuration = measured;
				}
				inputs.push({
					id: clip.id,
					trackKey: clip.trackId,
					start: clip.startTime,
					length: clip.duration,
					timing: clip.timing ?? null,
					sourceDuration,
					backdrop: track.type === "background",
				});
			}
		}

		for (const tc of titleEngine?.getAllTextClips() ?? []) {
			inputs.push({
				id: tc.id,
				trackKey: tc.trackId,
				start: tc.startTime,
				length: tc.duration,
				timing: tc.timing ?? null,
			});
		}

		const elastic = hasElasticTiming(inputs);
		if (!elastic) {
			// No policy anywhere: the timeline is today's plain 0→T bar and there is
			// nothing to solve.
			const duration = inputs.reduce(
				(max, c) => Math.max(max, c.start + c.length),
				0,
			);
			return { bands: [], duration, indeterminate: false, elastic: false };
		}

		const resolved = resolveClipTimings(inputs);
		return {
			bands: resolved.bands,
			duration: resolved.duration,
			indeterminate: resolved.indeterminate,
			elastic: true,
		};
		// biome-ignore lint/correctness/useExhaustiveDependencies: modifiedAt is the
		// signal that engine-owned clips (text) changed; they are not in `tracks`.
	}, [tracks, mediaItems, loadedRowId, modifiedAt]);
}
