/**
 * A music bed under a narrated slideshow: one calm track from the
 * synthesized sound library, tiled to the timeline, held low, and ducked
 * under the voice. generate_run calls this after the narration is placed.
 */

import type { SoundItem } from "@actioneditor/core";

/** Tracks tried first, calmest first; then any calm track; then any music. */
const PREFERRED_BED_IDS = [
	"music-peaceful-mind",
	"music-chill-wave",
	"music-cozy-vibes",
	"music-lofi-beat-1",
	"music-new-beginning",
];

/** Fader level for the bed, before ducking. */
export const MUSIC_BED_VOLUME = 0.18;

/** Under the voice the bed drops to 40 % of its fader level. */
export const MUSIC_BED_DUCKING = {
	threshold: -35,
	reduction: 0.6,
	attack: 0.1,
	release: 0.4,
	holdTime: 0.3,
} as const;

export function pickMusicBed(music: readonly SoundItem[]): SoundItem | null {
	for (const id of PREFERRED_BED_IDS) {
		const hit = music.find((m) => m.id === id);
		if (hit) return hit;
	}
	return music.find((m) => m.mood?.includes("calm")) ?? music[0] ?? null;
}

/** Clip starts and lengths that cover `total` seconds with a `trackSeconds` long track. */
export function tileMusicBed(total: number, trackSeconds: number): Array<{ start: number; duration: number }> {
	const out: Array<{ start: number; duration: number }> = [];
	if (!(total > 0) || !(trackSeconds > 0)) return out;
	for (let t = 0; t < total - 0.05; t += trackSeconds) {
		out.push({ start: t, duration: Math.min(trackSeconds, total - t) });
	}
	return out;
}

export interface AddMusicBedParams {
	/** The narration track; the bed ducks under whatever plays on it. */
	voiceTrackId: string;
	onPhase?: (message: string) => void;
}

/** True when the project already carries music: an audio track that is not the voice. */
export async function projectHasMusic(voiceTrackId: string): Promise<boolean> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	return useProjectStore
		.getState()
		.project.timeline.tracks.some(
			(t) => t.type === "audio" && t.id !== voiceTrackId && t.clips.length > 0,
		);
}

/** Lay the bed under the whole timeline and duck it under the voice. Returns false when nothing was added. */
export async function addMusicBed({ voiceTrackId, onPhase }: AddMusicBedParams): Promise<boolean> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
	const store = useProjectStore;

	onPhase?.("Adding music bed…");
	const engine = await useEngineStore.getState().getSoundLibraryEngine();
	await engine.ensureInitialized();
	const sound = pickMusicBed(engine.getMusic());
	const blob = sound ? engine.getSoundBlob(sound.id) : null;
	if (!sound || !blob) return false;

	const total = store.getState().getTimelineDuration();
	const tiles = tileMusicBed(total, sound.duration);
	if (tiles.length === 0) return false;

	const file = new File([blob], `${sound.name}.wav`, { type: "audio/wav" });
	const imported = await store.getState().importMedia(file);
	if (!imported.success || !imported.actionId) return false;
	const mediaId = imported.actionId;

	const before = new Set(store.getState().project.timeline.tracks.map((t) => t.id));
	const added = await store.getState().addTrack("audio");
	if (!added.success) return false;
	const trackId = store.getState().project.timeline.tracks.find((t) => !before.has(t.id))?.id;
	if (!trackId) return false;

	const clipIds: string[] = [];
	for (const tile of tiles) {
		const seen = new Set(
			store.getState().project.timeline.tracks.find((t) => t.id === trackId)?.clips.map((c) => c.id) ?? [],
		);
		await store.getState().addClip(trackId, mediaId, tile.start);
		const clip = store
			.getState()
			.project.timeline.tracks.find((t) => t.id === trackId)
			?.clips.find((c) => !seen.has(c.id));
		if (!clip) continue;
		clipIds.push(clip.id);
		if (tile.duration < clip.duration - 0.01) {
			const project = store.getState().project;
			const tracks = project.timeline.tracks.map((t) =>
				t.id !== trackId
					? t
					: {
							...t,
							clips: t.clips.map((c) =>
								c.id === clip.id
									? { ...c, duration: tile.duration, inPoint: 0, outPoint: tile.duration }
									: c,
							),
						},
			);
			store.setState({ project: { ...project, timeline: { ...project.timeline, tracks } } });
		}
		store.getState().setClipVolume(clip.id, MUSIC_BED_VOLUME);
	}
	if (clipIds.length === 0) return false;

	const { applyDucking } = await import("@/packages/actioneditor-editor/bridges/ducking-bridge");
	for (const clipId of clipIds) {
		try {
			await applyDucking({
				clipId,
				sourceTrackId: voiceTrackId,
				settings: MUSIC_BED_DUCKING,
				onProgress: onPhase,
			});
		} catch (err) {
			console.warn("[generate] music ducking failed (non-fatal):", err);
		}
	}
	return true;
}
