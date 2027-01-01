/**
 * Whether the steps of one order are all of it, so that a model in the browser
 * need not be asked what is left. That question costs the person ten seconds and
 * more, and a small model that is asked it does more than it was told: after
 * "Rends le premier clip plus sombre" it darkened the other two as well, and
 * after "Mute all clips except the last" it muted the last (Qwen3 4B,
 * 2026-12-30). When in doubt it is asked.
 */

import { changesTheCaptions, wantsCaptions } from "./caption-steps";
import type { ClipsByPlace } from "./clip-places";
import { byAClip, clipsOn } from "./clips-on";
import type { Row } from "./closing-up";
import { withoutTheEdit } from "./edit-words";
import { type KeptSound, keptClips } from "./kept-sound";
import { asksForOneChange, asksForOneThing, asksOneThingOfIt } from "./open-video-questions";
import { partOf } from "./part-of-time";
import { isOneEdit, type Step, wholeVideo } from "./plain-steps";
import { MORE_OF_THE_SOUND } from "./sound-words";
import { takenOff, thingThere } from "./taken-off";
import { withoutAllLetters } from "./title-words";
import { saidWords } from "./translate-request";

/** The timeline the steps were worked out on. */
export interface OrderedOn {
	words: readonly Row[];
	/** Sounds that no step of it may touch: without them it is still all of it. */
	keeps?: readonly KeptSound[];
	/** The same for clips and titles that it leaves alone. */
	alone?: readonly string[];
	rest?: ClipsByPlace["rest"];
	/** All that an order says is to go, when it says nothing else. */
	goes?: (order: string) => string[] | null;
	/** The clips and titles an order works on, where it names them by their place. */
	worksOn?: (order: string) => string[] | null;
}

/** "Add a title at the end: Thanks for watching": what is to be written is no part of the order. */
function withoutNewWords(order: string, steps: readonly Step[]): string {
	return steps.reduce((left, { tool, args }) => {
		const text = typeof args.text === "string" ? args.text.trim() : "";
		const at = text.length > 1 ? left.toLowerCase().indexOf(text.toLowerCase()) : -1;
		const rest = at < 0 ? left : `${left.slice(0, at)} ${left.slice(at + text.length)}`;
		// "Add the words Limited offer": one text.
		return tool === "editor_add_text" ? rest.replace(/\bwords\b/i, "text") : tool === "editor_set_text" ? withoutAllLetters(rest) : rest;
	}, order);
}

export function isAllOfIt(order: string, steps: readonly Step[], { words, rest = [], goes, worksOn, keeps = [], alone = [] }: OrderedOn): boolean {
	// "Remove the transitions".
	if (takenOff(order)?.plain) return true;
	// "Add captions in yellow": read word by word, and more is not said. When they are there does not matter here.
	if (steps.length && steps.every(({ tool }) => /^editor_captions_/.test(tool)) && (wantsCaptions(order, 1) || changesTheCaptions(order, 1))) return true;
	// "Put a whoosh between the clips": asked what is left, the model wanted a third one. "Music that goes quiet when she speaks" is more than music.
	if (steps.some(({ tool }) => tool === "editor_add_sound")) return asksForOneChange(order) && (!steps.some(({ args }) => args.category === "music") || !MORE_OF_THE_SOUND.test(saidWords(partOf(order)?.rest ?? byAClip(order)?.rest ?? order)));
	// "I don't like the red outline, make it blue".
	const thing = thingThere(order);
	if (thing && !thing.several && steps.length && steps.every(({ tool }) => thing.tools.includes(tool)) && asksOneThingOfIt(order)) return true;
	const run = clipsOn(order);
	// "Dalla seconda clip in poi": "poi" is "then" as well.
	if (run) return asksForOneChange(run.rest) && (steps.some(({ ofAPart }) => ofAPart) || (worksOn?.(order) ?? []).every((id) => steps.some(({ args }) => args.op === "rippleDeleteRange" || [args.clipId, args.clipIds].flat().includes(id))));
	if (asksForOneThing(withoutNewWords(order, steps))) return true;
	// "Mute the first 5 seconds", "delete everything but the first 5".
	// Of "Keep the first 5 seconds and mute the rest" one edit is left.
	if (steps.some(({ ofAPart }) => ofAPart) || (steps.length > 0 && steps.every(({ args }) => args.op === "rippleDeleteRange"))) return isOneEdit(order) || asksForOneChange(partOf(order)?.rest ?? order);
	const idsOf = (some: readonly Step[]) => [...some.flatMap(({ args }) => [args.clipId, args.clipIds, args.nextClipId].flat()), ...keptClips(keeps, words), ...alone];
	const on = new Set(idsOf(steps));
	const gone = goes?.(order);
	if (gone) {
		// "Delete the last clip but keep its sound".
		const deletes = steps.filter(({ args }) => args.op !== "separateAudio");
		return deletes.every(({ args }) => args.op === "delete") && gone.every((id) => idsOf(deletes).includes(id));
	}
	if (!isOneEdit(order) && !asksForOneChange(order)) return false;
	if (steps.some(({ tool }) => wholeVideo(tool, order, words))) return true;
	// "More contrast": all of the footage has it.
	if (steps.every(({ tool }) => tool === "editor_set_effects") && words.every(({ id, kind, on: row }) => on.has(id) || kind !== "media" || row === "audio" || row === "background")) return true;
	// "Swap the last two clips", "Make the first and the third clip brighter".
	const meant = worksOn?.(order) ?? worksOn?.(withoutTheEdit(order) ?? "") ?? [];
	if (meant.length) return meant.every((id) => on.has(id));
	const kinds = new Set(words.filter(({ id }) => on.has(id)).map(({ kind }) => kind));
	return kinds.size > 0 && (words.every(({ id, kind }) => on.has(id) || !kinds.has(kind)) || rest.some(({ others }) => others.every((id) => on.has(id))));
}
