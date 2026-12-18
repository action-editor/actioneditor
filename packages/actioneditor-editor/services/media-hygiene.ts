/**
 * packages/actioneditor-editor/services/media-hygiene.ts — Keeping dead media out of a
 * saved project.
 *
 * A generation (txt2img, I2V, talking portrait) reserves its library slot before
 * it has any bytes: `addPlaceholderMedia` appends a MediaItem with `blob: null`,
 * `isPlaceholder: true`, `isPending: true`. On success
 * `replacePlaceholderMedia` fills it in. On failure the item is only flagged
 * `generationError: true` — it has no blob, no IndexedDB record, and nothing
 * will ever give it one.
 *
 * That flagged item is worth showing *in the session* (the Assets panel marks it
 * "Failed" with a trash button, which is how the user learns which of four
 * queued generations died). It is not worth **saving**: auto-save would write it
 * into the recovery snapshot, so it would come back on every reload, forever,
 * for a job that can never finish. Stripping it at the save boundary keeps the
 * in-session feedback and drops the permanence.
 *
 * A pending item is dropped too. Persisting one is worse than persisting a
 * failure: on reload it reads as "still generating" while no worker exists.
 */

import type { MediaItem, Project } from "@actioneditor/core";
import {
	OPENREEL_EXT_MERGE_KEY,
	parseExtensions,
} from "@/lib/editor/extensions";

/**
 * Media ids held by an AI Scene hop, an AI Image or a talking portrait that has
 * not generated yet.
 *
 * These look exactly like a dead slot — placeholder, pending, no blob, no URL —
 * but they are the opposite of dead: the recipe beside them is what the user
 * just authored, and pressing Generate fills them in. Stripping them at save
 * means an AI Scene added and left overnight is gone on reload, taking its
 * prompts and stills with it.
 */
function recipeBackedMediaIds(project: Project): Set<string> {
	const shot = (
		project as unknown as {
			_shotstack?: { merge?: Array<{ find: string; replace: string }> };
		}
	)._shotstack;
	const raw = shot?.merge?.find(
		(m) => m?.find === OPENREEL_EXT_MERGE_KEY,
	)?.replace;
	if (!raw) return new Set();
	const ext = parseExtensions(raw);
	if (!ext) return new Set();

	const clipIds = new Set<string>([
		...Object.keys(ext.aiImages ?? {}),
		...Object.keys(ext.talkingPortraits ?? {}),
	]);
	for (const scene of Object.values(ext.aiScenes ?? {})) {
		for (const id of scene.clipIds ?? []) clipIds.add(id);
	}
	if (clipIds.size === 0) return new Set();

	const mediaIds = new Set<string>();
	for (const track of project.timeline.tracks) {
		for (const clip of track.clips ?? []) {
			if (clip.mediaId && clipIds.has(clip.id)) mediaIds.add(clip.mediaId);
		}
	}
	return mediaIds;
}

/**
 * True when the item is a generation slot that will never hold bytes: it never
 * got its blob, and no live worker is going to hand it one after a reload.
 *
 * A placeholder with a `sourceFile` is a different thing entirely — that is a
 * relinkable local import, which `loadProject` restores from a saved file
 * handle, so it must survive.
 */
export function isDeadGenerationPlaceholder(item: MediaItem): boolean {
	if (!item.isPlaceholder) return false;
	if (item.sourceFile) return false;
	// A pending or failed generation with somewhere to fetch bytes from (an
	// uploaded URL, e.g. a merge-field token) is still resolvable.
	if (item.originalUrl) return false;
	return item.generationError === true || item.isPending === true;
}

/**
 * The project with dead generation placeholders removed, plus any timeline clip
 * that referenced one — a clip pointing at media that cannot exist renders as a
 * hole, and leaving it behind just moves the corruption from the library to the
 * timeline.
 *
 * Returns the same object when there is nothing to strip, so callers can use it
 * on every save without churning references.
 */
export function stripDeadPlaceholders(project: Project): Project {
	const spared = recipeBackedMediaIds(project);
	const dead = new Set(
		project.mediaLibrary.items
			.filter((i) => isDeadGenerationPlaceholder(i) && !spared.has(i.id))
			.map((i) => i.id),
	);
	if (dead.size === 0) return project;

	const tracks = project.timeline.tracks.map((track) => {
		const clips = track.clips.filter(
			(clip) => !(clip.mediaId && dead.has(clip.mediaId)),
		);
		return clips.length === track.clips.length ? track : { ...track, clips };
	});

	return {
		...project,
		mediaLibrary: {
			...project.mediaLibrary,
			items: project.mediaLibrary.items.filter((i) => !dead.has(i.id)),
		},
		timeline: { ...project.timeline, tracks },
	};
}

/** Ids that {@link stripDeadPlaceholders} would remove. For logging and tests. */
export function deadPlaceholderIds(project: Project): string[] {
	const spared = recipeBackedMediaIds(project);
	return project.mediaLibrary.items
		.filter((i) => isDeadGenerationPlaceholder(i) && !spared.has(i.id))
		.map((i) => i.id);
}
