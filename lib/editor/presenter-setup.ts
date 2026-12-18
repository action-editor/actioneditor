/**
 * presenter-setup.ts — what a presenter is made of, independent of where it is
 * being authored.
 *
 * A presenter is created in one place and edited in another, and for a long
 * time those were two different sets of controls: the create panel could choose
 * a character, a placement and a size, while the clip's inspector could only
 * retype the script. The recipe on the clip always held all of it, so the gap
 * was in the UI rather than in the data.
 *
 * This module is the shape both surfaces agree on. It converts in both
 * directions — recipe → setup for editing, setup → render settings for baking —
 * so neither surface has to know how the other spells a field.
 */

import type { AvatarExt, TalkingObjectExt } from "./extensions";
import {
	DEFAULT_VIDEO_TEMPLATE_SETTINGS,
	type VideoTemplateSettings,
} from "../video-template/types";

export type PresenterMode = "avatar" | "talking-object";
export type PresenterPlacement = "overlay" | "in-scene";
export type PresenterPosition = NonNullable<
	VideoTemplateSettings["avatarPosition"]
>;

/** Everything about a presenter except the words and the voice. */
export interface PresenterSetup {
	mode: PresenterMode;
	avatarSource: "preset" | "custom";
	avatarPresetId: string;
	avatarCustomGlbUrl: string;
	talkingObjectSource: "ai" | "upload";
	talkingObjectMode: "2d" | "3d";
	talkingObjectSubject: string;
	uploadedCharacterUrl: string;
	mouthSet: string;
	placement: PresenterPlacement;
	position: PresenterPosition;
	size: number;
}

export const DEFAULT_PRESENTER_SETUP: PresenterSetup = {
	mode: "avatar",
	avatarSource: "preset",
	avatarPresetId: "",
	avatarCustomGlbUrl: "",
	talkingObjectSource: "ai",
	talkingObjectMode: "2d",
	talkingObjectSubject: "",
	uploadedCharacterUrl: "",
	mouthSet: "default",
	placement: "overlay",
	position: "corner",
	size: 0.3,
};

const POSITIONS: readonly PresenterPosition[] = [
	"corner",
	"side",
	"center",
	"full",
];

function asPosition(value: string | undefined): PresenterPosition {
	return POSITIONS.includes(value as PresenterPosition)
		? (value as PresenterPosition)
		: DEFAULT_PRESENTER_SETUP.position;
}

/**
 * Whether this setup renders the character live inside a 3D scene.
 *
 * Only a rigged avatar has a body that can stand somewhere. A 2.5D puppet is a
 * flat cut-out, so asking for in-scene means nothing for it — and the bake
 * agrees, which is why the same rule has to hold in the UI or the panel offers
 * a placement the render will ignore.
 */
export function isPresenterInScene(setup: PresenterSetup): boolean {
	return setup.mode === "avatar" && setup.placement === "in-scene";
}

/** Read the setup back off a clip's persisted presenter block. */
export function presenterSetupFromRecipe(
	recipe:
		| { kind: "avatar"; ext: AvatarExt }
		| { kind: "talking-object"; ext: TalkingObjectExt },
): PresenterSetup {
	const shared = {
		position: asPosition(recipe.ext.position),
		size: recipe.ext.size ?? DEFAULT_PRESENTER_SETUP.size,
	};

	if (recipe.kind === "avatar") {
		return {
			...DEFAULT_PRESENTER_SETUP,
			...shared,
			mode: "avatar",
			avatarSource: recipe.ext.source ?? "preset",
			avatarPresetId: recipe.ext.presetId ?? "",
			avatarCustomGlbUrl: recipe.ext.customGlbUrl ?? "",
		};
	}

	return {
		...DEFAULT_PRESENTER_SETUP,
		...shared,
		mode: "talking-object",
		talkingObjectSource: recipe.ext.source ?? "ai",
		talkingObjectMode: recipe.ext.mode ?? "2d",
		talkingObjectSubject: recipe.ext.subject ?? "",
		uploadedCharacterUrl: recipe.ext.uploadedCharacterUrl ?? "",
		mouthSet: recipe.ext.mouthSet ?? DEFAULT_PRESENTER_SETUP.mouthSet,
		avatarCustomGlbUrl: recipe.ext.glbUrl ?? "",
	};
}

/**
 * Turn a setup plus its voice into the settings the bake reads.
 *
 * `presenterStart` is passed by the inspector so a re-generate lands where the
 * presenter already was, rather than at the top of the timeline.
 */
export function presenterSetupToSettings(
	setup: PresenterSetup,
	voice: { voiceId: string; exaggeration: number },
	opts?: { startTime?: number },
): VideoTemplateSettings {
	const isAvatar = setup.mode === "avatar";
	return {
		...DEFAULT_VIDEO_TEMPLATE_SETTINGS,
		presenterMode: setup.mode,
		avatarEnabled: isAvatar,
		talkingObjectEnabled: !isAvatar,
		avatarSource: setup.avatarSource,
		avatarPresetId: setup.avatarPresetId,
		avatarCustomGlbUrl: setup.avatarCustomGlbUrl,
		avatarVoiceId: voice.voiceId,
		voiceExaggeration: voice.exaggeration,
		avatarPosition: setup.position,
		avatarSize: setup.size,
		presenterPlacement: isPresenterInScene(setup) ? "in-scene" : "overlay",
		talkingObjectSource: setup.talkingObjectSource,
		talkingObjectMode: setup.talkingObjectMode,
		talkingObjectSubject: setup.talkingObjectSubject,
		uploadedCharacterUrl: setup.uploadedCharacterUrl,
		talkingObjectMouthSet: setup.mouthSet,
		...(opts?.startTime != null ? { presenterStart: opts.startTime } : {}),
	};
}

/** The character half of the setup, written back onto an avatar block. */
export function avatarPatchFromSetup(
	setup: PresenterSetup,
): Partial<AvatarExt> {
	return {
		source: setup.avatarSource,
		presetId: setup.avatarPresetId || undefined,
		customGlbUrl: setup.avatarCustomGlbUrl || undefined,
		position: setup.position,
		size: setup.size,
	};
}

/** The character half of the setup, written back onto a talking-object block. */
export function talkingObjectPatchFromSetup(
	setup: PresenterSetup,
): Partial<TalkingObjectExt> {
	return {
		source: setup.talkingObjectSource,
		mode: setup.talkingObjectMode,
		subject: setup.talkingObjectSubject || undefined,
		uploadedCharacterUrl: setup.uploadedCharacterUrl || undefined,
		mouthSet: setup.mouthSet,
		glbUrl: setup.avatarCustomGlbUrl || undefined,
		position: setup.position,
		size: setup.size,
	};
}
