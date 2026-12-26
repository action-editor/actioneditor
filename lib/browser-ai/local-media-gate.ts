/**
 * Where an AI picture or AI video for a slide is made: on a cloud box, in this
 * page (videos only: a camera move over the scene's still), or not at all, with a
 * note that says what would make it. The move is drawn on a plain canvas and
 * encoded by the processor, so any page can, a machine's without a graphics card
 * too. Pictures are never made in the page: its engine, SD-Turbo, was removed
 * 2026-11-21. Pure; the relay handlers for editor_generate_image /
 * editor_ai_scene call this before they start work.
 */

import type { BrowserAiPreference } from "./browser-ai-preference";

export type LocalMediaSlot = "ai_image" | "ai_video";

export interface LocalMediaInput {
	slot: LocalMediaSlot;
	pref: Pick<BrowserAiPreference, "localImages" | "localVideos"> | null | undefined;
	signedIn: boolean;
	/** A cloud box with the right model is up for this account. */
	boxUp: boolean;
	/** The caller asked for this device (`mode: "local"` on a scene). Videos only: a picture is never made here. */
	forceLocal?: boolean;
}

export interface LocalMediaDecision {
	run: "tab" | "box" | "plate";
	note?: string;
}

function noun(slot: LocalMediaSlot): string {
	return slot === "ai_image" ? "images" : "videos";
}

/** The user's toggle for the slot; a missing preference counts as on. */
export function localMediaEnabled(pref: LocalMediaInput["pref"], slot: LocalMediaSlot): boolean {
	const value = slot === "ai_image" ? pref?.localImages : pref?.localVideos;
	return value !== "off";
}

export function localMediaDecision(input: LocalMediaInput): LocalMediaDecision {
	const on = localMediaEnabled(input.pref, input.slot);
	const what = noun(input.slot);
	// A signed-in account with a box up uses it unless this device was asked for.
	// A guest has no account to queue on, so a box is never an option.
	if (input.signedIn && input.boxUp && !input.forceLocal) return { run: "box" };
	if (input.slot === "ai_image") {
		if (input.signedIn && input.boxUp) return { run: "box" };
		return {
			run: "plate",
			note: input.signedIn
				? "AI images are made on a cloud box; this one fills in when a box is up."
				: "Sign in for AI images: they are made on a cloud box.",
		};
	}
	if (on) return { run: "tab" };
	return {
		run: "plate",
		note: input.signedIn
			? `Turn on local AI ${what}, or a cloud box makes them when one is up.`
			: `Turn on local AI ${what}, or sign in for cloud ${what}.`,
	};
}
