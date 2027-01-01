/**
 * "Remove all the effects but keep the blur", "reset the last clip except for the zoom": what stays on a clip while all
 * the rest of it goes. A model in the browser took the blur off with the others, and for "remove everything from the last
 * clip but keep the zoom" it deleted the clip (Qwen 3.5 4B, 2026-12-31).
 *
 * Pure. taken-off.ts leaves the things named here on the clip, plain-steps.ts the looks.
 */

import { DIALS, LOOK_WORDS } from "./edit-words";
import { LEFT_OUT } from "./kept-sound";
import { typesOf } from "./looks";
import { anyOf, saidWords } from "./translate-request";
import { whatStays } from "./what-stays";

/** The message without the half that says so, and that half in plain words. */
export interface Spared {
	rest: string;
	stays: string;
}

const BUT_NOT = new RegExp(`^(.*?\\S)[ ,;:—–-]+(?:${LEFT_OUT}) (.+?)[ .!]*$`, "u");
/** There it stands in front: "ブラー以外のエフェクトを消して". */
const BUT_NOT_IN_FRONT = [/^(.+?)(?: को)? (?:छोड ?कर|छोड के|के अलावा|के सिवाय?) (.+)$/u, /^(.+?)(?:以外|を除い(?:て|た))(?:の|は|を)?[、 ]?(.+)$/u, /^除了?(.+?)(?:以外|之外|外)?(?:的|[,，、 ])+(.+)$/u];

export function sparedOn(request: string): Spared | null {
	const told = whatStays(request);
	if (told?.rest) return { rest: told.rest, stays: told.stays.join(" ") };
	const words = saidWords(request).replace(/\s+/g, " ").trim();
	const behind = BUT_NOT.exec(words);
	if (behind) return { rest: behind[1], stays: behind[2] };
	const inFront = BUT_NOT_IN_FRONT.map((pattern) => pattern.exec(words)).find((match) => match !== null);
	return inFront ? { rest: inFront[2], stays: inFront[1] } : null;
}

const COLOURS = anyOf("colou?rs?|colou?r ?-?grad(?:e|ing)|grade|grading|tint|color(?:es)?|couleurs?|color[ei]|cor(?:es)?", "रंग|色|调色|調色");
const KINDS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
	...LOOK_WORDS.map(([look, says]) => [says, typesOf(look)] as const),
	...DIALS.map(([latin, others, up]) => [anyOf(latin, others), typesOf(up)] as const),
	[COLOURS, ["saturation", "temperature", "tint", "hue"]],
];
/** Whether an effect of this type is a look that `stays` names, or stands in it by its own name: "the chroma key". */
export function effectStays(stays: string, type: string): boolean {
	const itself = type.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").toLowerCase();
	return KINDS.some(([says, types]) => types.includes(type) && says.test(stays)) || ` ${stays} `.includes(` ${itself} `);
}
