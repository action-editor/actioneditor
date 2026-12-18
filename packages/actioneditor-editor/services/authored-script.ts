"use client";

/**
 * authored-script.ts — the words behind a clip, when the editor is what put
 * them there.
 *
 * Voiceovers and talking portraits key their recipe by clip id; an AI Scene hop
 * carries its line on the segment that owns the clip. All three are speech we
 * synthesized from a script, so all three can be captioned exactly rather than
 * recognized approximately — see `lib/caption/script-align`.
 *
 * Its own module because both caption paths need it and they already point at
 * each other: `script-captions` uses `caption-generation`'s default style, and
 * `caption-generation` asks this question inside its transcription loop.
 */

import { findSceneForClip } from "@/lib/ai-scene/group";
import { readAiRecipes } from "../editor/ai-scene-ext";

/** The script this clip's speech was synthesized from, or null. */
export function authoredScriptForClip(clipId: string): string | null {
	const { voiceovers, talkingPortraits, aiScenes } = readAiRecipes();
	const direct =
		voiceovers[clipId]?.script ?? talkingPortraits[clipId]?.script ?? "";
	if (direct.trim()) return direct.trim();
	const owner = findSceneForClip(aiScenes, clipId);
	const segment = owner?.scene.segments.find((s) => s.clipId === clipId);
	const script = segment?.script ?? "";
	return script.trim() ? script.trim() : null;
}
