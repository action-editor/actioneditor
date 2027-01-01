"use client";

/**
 * ai-scene-ext.ts — read/write access to the `aiScenes` / `aiImages` /
 * `talkingPortraits` recipes.
 *
 * The recipes have no engine of their own. They are authored by the inspector
 * and by the `editor_ai_scene` / `editor_ai_image` MCP ops, and they have to
 * reach two places on every write:
 *
 *  - `useShotstackMetadataStore`, which is the session-reactive copy the
 *    inspector re-renders from and the one the editor host serializes on Save;
 *  - `project._shotstack.merge`, which is what `readExtensionsFromProject` sees
 *    when a save rebuilds the blob from the live engines.
 *
 * Writing only the first would lose the recipe on save; writing only the second
 * would leave the open inspector showing stale prompts. So both, always.
 */

import type { Project } from "@actioneditor/core";
import { useMemo } from "react";
import { findSceneForClip } from "@/lib/ai-scene/group";
import {
	type AiImageExt,
	type AiSceneExt,
	type AvatarExt,
	OPENREEL_EXT_MERGE_KEY,
	type OpenReelExtensions,
	parseExtensions,
	serializeExtensions,
	type TalkingObjectExt,
	type TalkingPortraitExt,
	type VoiceoverExt,
} from "@/lib/editor/extensions";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";

export type {
	AiImageExt,
	AiSceneExt,
	AvatarExt,
	TalkingObjectExt,
	TalkingPortraitExt,
	VoiceoverExt,
};

export interface AiRecipes {
	aiScenes: Record<string, AiSceneExt>;
	aiImages: Record<string, AiImageExt>;
	talkingPortraits: Record<string, TalkingPortraitExt>;
	voiceovers: Record<string, VoiceoverExt>;
}

/** A generated presenter on a clip: a rigged avatar or a talking object. */
export type PresenterRecipe =
	| { kind: "avatar"; ext: AvatarExt }
	| { kind: "talking-object"; ext: TalkingObjectExt };

/** Which of the two presenter buckets a clip's block lives in. */
export type PresenterKind = PresenterRecipe["kind"];

/** The presenter fields the inspector edits without re-generating. */
export interface PresenterVoicePatch {
	voiceId?: string;
	exaggeration?: number;
	translation?: string;
}

/**
 * What survives a switch between the two presenter kinds.
 *
 * A rigged avatar and a 2.5D puppet share nothing about how they are built, but
 * everything about the performance — the words, the voice, and where the
 * character sits in frame. Carrying those across means changing your mind about
 * the character does not cost you the script.
 */
// Spelled out rather than picked from the two blocks: both require a `source`,
// and the two spellings of it have no member in common, so their intersection
// reduces to `never` and takes every other field down with it.
interface SharedPresenterFields {
	script?: string;
	translation?: string;
	voiceId?: string;
	exaggeration?: number;
	position?: string;
	size?: number;
}

const EMPTY: AiRecipes = Object.freeze({
	aiScenes: {},
	aiImages: {},
	talkingPortraits: {},
	voiceovers: {},
});

function rawExtString(): string | null {
	const merge = useShotstackMetadataStore.getState().metadata.merge ?? [];
	const entry = merge.find((m) => m?.find === OPENREEL_EXT_MERGE_KEY);
	if (entry?.replace) return entry.replace;
	const shot = (
		useProjectStore.getState().project as unknown as {
			_shotstack?: { merge?: Array<{ find: string; replace: string }> };
		}
	)._shotstack;
	const fromProject = shot?.merge?.find(
		(m) => m?.find === OPENREEL_EXT_MERGE_KEY,
	);
	return fromProject?.replace ?? null;
}

function parseRaw(raw: string | null): OpenReelExtensions | null {
	if (!raw) return null;
	try {
		return parseExtensions(raw);
	} catch {
		return null;
	}
}

function recipesFrom(ext: OpenReelExtensions | null): AiRecipes {
	if (!ext) return EMPTY;
	const aiScenes = ext.aiScenes ?? {};
	const aiImages = ext.aiImages ?? {};
	const talkingPortraits = ext.talkingPortraits ?? {};
	const voiceovers = ext.voiceovers ?? {};
	if (
		Object.keys(aiScenes).length === 0 &&
		Object.keys(aiImages).length === 0 &&
		Object.keys(talkingPortraits).length === 0 &&
		Object.keys(voiceovers).length === 0
	) {
		return EMPTY;
	}
	return { aiScenes, aiImages, talkingPortraits, voiceovers };
}

/** Current recipes, outside React. */
export function readAiRecipes(): AiRecipes {
	return recipesFrom(parseRaw(rawExtString()));
}

/**
 * Apply `mutate` to the whole extension blob and persist it to both copies.
 *
 * The callback receives a shallow clone with the two AI buckets already
 * materialized, so callers can assign into them without null checks.
 */
export function updateAiRecipes(
	mutate: (draft: OpenReelExtensions & AiRecipes) => void,
): AiRecipes {
	const current = parseRaw(rawExtString()) ?? { v: 1 };
	const draft = {
		...current,
		aiScenes: { ...(current.aiScenes ?? {}) },
		aiImages: { ...(current.aiImages ?? {}) },
		talkingPortraits: { ...(current.talkingPortraits ?? {}) },
		voiceovers: { ...(current.voiceovers ?? {}) },
	} as OpenReelExtensions & AiRecipes;
	mutate(draft);

	const serialized = serializeExtensions(draft);
	const meta = useShotstackMetadataStore.getState();
	const has = (meta.metadata.merge ?? []).some(
		(m) => m?.find === OPENREEL_EXT_MERGE_KEY,
	);
	if (has) {
		meta.updateMergeValue(OPENREEL_EXT_MERGE_KEY, serialized);
	} else {
		meta.addMergeEntry({ find: OPENREEL_EXT_MERGE_KEY, replace: serialized });
	}

	useProjectStore.setState((state) => {
		const project = state.project as unknown as {
			_shotstack?: { merge?: Array<{ find: string; replace: string }> };
		};
		const merge = [...(project._shotstack?.merge ?? [])];
		const idx = merge.findIndex((m) => m?.find === OPENREEL_EXT_MERGE_KEY);
		const entry = { find: OPENREEL_EXT_MERGE_KEY, replace: serialized };
		if (idx >= 0) merge[idx] = entry;
		else merge.push(entry);
		return {
			project: {
				...state.project,
				_shotstack: { ...(project._shotstack ?? {}), merge },
				modifiedAt: Date.now(),
			},
		} as never;
	});

	return {
		aiScenes: draft.aiScenes,
		aiImages: draft.aiImages,
		talkingPortraits: draft.talkingPortraits,
		voiceovers: draft.voiceovers,
	};
}

/** Insert or replace one scene. Passing `null` deletes it. */
export function writeAiScene(sceneId: string, scene: AiSceneExt | null): void {
	updateAiRecipes((draft) => {
		if (scene) draft.aiScenes[sceneId] = scene;
		else delete draft.aiScenes[sceneId];
	});
}

/** `project` with this in its blob in the place of the scene by that id, or with none by it, for a reader: neither store is written. */
export function withAiScene(project: Project, sceneId: string, scene: AiSceneExt | null): Project {
	const shot = (project as unknown as { _shotstack?: { merge?: Array<{ find: string; replace: string }> } })._shotstack;
	const ext = parseRaw(shot?.merge?.find((m) => m?.find === OPENREEL_EXT_MERGE_KEY)?.replace ?? null);
	if (!ext?.aiScenes?.[sceneId]) return project;
	const aiScenes = { ...ext.aiScenes };
	if (scene) aiScenes[sceneId] = scene;
	else delete aiScenes[sceneId];
	const replace = serializeExtensions({ ...ext, aiScenes });
	return {
		...project,
		_shotstack: {
			...shot,
			merge: shot?.merge?.map((m) => (m?.find === OPENREEL_EXT_MERGE_KEY ? { ...m, replace } : m)),
		},
	} as Project;
}

/** Insert or replace one image recipe, keyed by its clip. `null` deletes it. */
export function writeAiImage(clipId: string, image: AiImageExt | null): void {
	updateAiRecipes((draft) => {
		if (image) draft.aiImages[clipId] = image;
		else delete draft.aiImages[clipId];
	});
}

/** Insert or replace one talking-portrait recipe, keyed by its clip. */
export function writeTalkingPortrait(
	clipId: string,
	portrait: TalkingPortraitExt | null,
): void {
	updateAiRecipes((draft) => {
		if (portrait) draft.talkingPortraits[clipId] = portrait;
		else delete draft.talkingPortraits[clipId];
	});
}

/** Insert or replace one voiceover recipe, keyed by its clip. `null` deletes it. */
export function writeVoiceover(
	clipId: string,
	voiceover: VoiceoverExt | null,
): void {
	updateAiRecipes((draft) => {
		if (voiceover) draft.voiceovers[clipId] = voiceover;
		else delete draft.voiceovers[clipId];
	});
}

/** The presenter block on this clip, whichever kind it is. */
export function readPresenter(
	ext: OpenReelExtensions | null,
	clipId: string,
): PresenterRecipe | null {
	const avatar = ext?.avatars?.[clipId];
	if (avatar) return { kind: "avatar", ext: avatar };
	const talking = ext?.talkingObjects?.[clipId];
	if (talking) return { kind: "talking-object", ext: talking };
	return null;
}

/**
 * Patch the presenter block on a clip in place.
 *
 * The block is written by a bake, so it is replaced rather than mutated: the
 * draft is a shallow clone of the persisted blob and its buckets are still the
 * originals.
 */
export function patchPresenter(
	clipId: string,
	patch: PresenterVoicePatch,
): void {
	updateAiRecipes((draft) => {
		const avatar = draft.avatars?.[clipId];
		if (avatar) {
			draft.avatars = { ...draft.avatars, [clipId]: { ...avatar, ...patch } };
			return;
		}
		const talking = draft.talkingObjects?.[clipId];
		if (talking) {
			draft.talkingObjects = {
				...draft.talkingObjects,
				[clipId]: { ...talking, ...patch },
			};
		}
	});
}

/**
 * Drop a clip's presenter block, whichever bucket it is in.
 *
 * A re-generate replaces the clip instead of editing it, so without this the
 * ext blob keeps a recipe for a clip id that is no longer on the timeline.
 */
export function removePresenter(clipId: string): void {
	updateAiRecipes((draft) => {
		if (draft.avatars?.[clipId]) {
			const next = { ...draft.avatars };
			delete next[clipId];
			draft.avatars = next;
		}
		if (draft.talkingObjects?.[clipId]) {
			const next = { ...draft.talkingObjects };
			delete next[clipId];
			draft.talkingObjects = next;
		}
	});
}

/** Patch the avatar block on a clip; a no-op when the clip holds another kind. */
export function patchAvatar(clipId: string, patch: Partial<AvatarExt>): void {
	updateAiRecipes((draft) => {
		const avatar = draft.avatars?.[clipId];
		if (!avatar) return;
		draft.avatars = { ...draft.avatars, [clipId]: { ...avatar, ...patch } };
	});
}

/** Patch the talking-object block on a clip; a no-op for any other kind. */
export function patchTalkingObject(
	clipId: string,
	patch: Partial<TalkingObjectExt>,
): void {
	updateAiRecipes((draft) => {
		const talking = draft.talkingObjects?.[clipId];
		if (!talking) return;
		draft.talkingObjects = {
			...draft.talkingObjects,
			[clipId]: { ...talking, ...patch },
		};
	});
}

/**
 * Move a clip's presenter block into the other bucket.
 *
 * The two kinds are separate maps rather than a tagged field, so switching is a
 * move: leaving the old entry behind would make `readPresenter` keep answering
 * with the kind the user just changed away from.
 */
export function setPresenterKind(clipId: string, kind: PresenterKind): void {
	updateAiRecipes((draft) => {
		const avatar = draft.avatars?.[clipId];
		const talking = draft.talkingObjects?.[clipId];
		const current = avatar ?? talking;
		if (!current) return;
		if (kind === "avatar" && avatar) return;
		if (kind === "talking-object" && talking) return;

		const shared: SharedPresenterFields = {
			script: current.script,
			translation: current.translation,
			voiceId: current.voiceId,
			exaggeration: current.exaggeration,
			position: current.position,
			size: current.size,
		};

		const nextAvatars = { ...draft.avatars };
		const nextTalking = { ...draft.talkingObjects };
		delete nextAvatars[clipId];
		delete nextTalking[clipId];

		if (kind === "avatar") {
			nextAvatars[clipId] = { ...shared, source: "preset" };
		} else {
			nextTalking[clipId] = { ...shared, source: "ai", mode: "2d" };
		}
		draft.avatars = nextAvatars;
		draft.talkingObjects = nextTalking;
	});
}

/** Patch one scene in place; a no-op when the scene is gone. */
export function patchAiScene(
	sceneId: string,
	patch: (scene: AiSceneExt) => AiSceneExt,
): void {
	updateAiRecipes((draft) => {
		const scene = draft.aiScenes[sceneId];
		if (scene) draft.aiScenes[sceneId] = patch(scene);
	});
}

// ─── React bindings ──────────────────────────────────────────────────────────

/**
 * The whole extension blob, re-parsed only when it actually changes.
 *
 * The blob carries every extension bucket — colour grades, LUTs, motion tracks
 * — so parsing it on each render of an open inspector is not free.
 */
function useParsedExtensions(): OpenReelExtensions | null {
	const raw = useShotstackMetadataStore((s) => {
		const entry = (s.metadata.merge ?? []).find(
			(m) => m?.find === OPENREEL_EXT_MERGE_KEY,
		);
		return entry?.replace ?? null;
	});
	return useMemo(() => parseRaw(raw), [raw]);
}

export function useAiRecipes(): AiRecipes {
	const ext = useParsedExtensions();
	return useMemo(() => recipesFrom(ext), [ext]);
}

/** The scene this clip is a hop of, or null. */
export function useAiSceneForClip(
	clipId: string | null | undefined,
): { sceneId: string; scene: AiSceneExt } | null {
	const { aiScenes } = useAiRecipes();
	return useMemo(
		() => (clipId ? findSceneForClip(aiScenes, clipId) : null),
		[aiScenes, clipId],
	);
}

/** The generated-image recipe on this clip, or null. */
export function useAiImageForClip(
	clipId: string | null | undefined,
): AiImageExt | null {
	const { aiImages } = useAiRecipes();
	return clipId ? (aiImages[clipId] ?? null) : null;
}

/** The generated presenter on this clip, or null. */
export function usePresenterForClip(
	clipId: string | null | undefined,
): PresenterRecipe | null {
	const ext = useParsedExtensions();
	return useMemo(
		() => (clipId ? readPresenter(ext, clipId) : null),
		[ext, clipId],
	);
}

/** The talking-portrait recipe on this clip, or null. */
export function useTalkingPortraitForClip(
	clipId: string | null | undefined,
): TalkingPortraitExt | null {
	const { talkingPortraits } = useAiRecipes();
	return clipId ? (talkingPortraits[clipId] ?? null) : null;
}

/** The voiceover recipe on this clip, or null. */
export function useVoiceoverForClip(
	clipId: string | null | undefined,
): VoiceoverExt | null {
	const { voiceovers } = useAiRecipes();
	return clipId ? (voiceovers[clipId] ?? null) : null;
}
