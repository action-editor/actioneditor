/**
 * The calls that a message about the captions of the open video comes to (captions-there.ts), on the timeline it was
 * written for: all of them, those in a part of the time, or those on the clips it names.
 *
 * Pure.
 */

import { looksIn } from "./asked-looks";
import { type CaptionsLook, captionsGo, captionsMadeSo, captionsPart, captionsToLook, movesTheCaptions, namesMoreThanCaptions, namesSomeCaptions, OFF, onTheCaptions, someCaptions } from "./captions-there";
import { asksForCaptions } from "./caption-words";
import { saysThisClip } from "./clips-on";
import type { Row } from "./closing-up";
import { coloursNamed, theColour } from "./colour-words";
import { saysATime } from "./part-of-time";
import { readPlaces } from "./place-words";
import type { PlainForm, Step } from "./plain-steps";
import { saysHere } from "./pointed-at";
import { asAsked } from "./present-values";
import { anyOf, saidWords } from "./translate-request";

const TOOL = "editor_captions_io";
const LEAST = 0.05;

/** The message changes the captions that are there, or takes them off, and nothing else. */
export function changesTheCaptions(request: string, duration: number): boolean {
	const part = captionsPart(request, duration);
	const order = part?.rest ?? request;
	return captionsGo(order, part !== null || namesAPlace(request)) || captionsToLook(order) !== null || someCaptions(request, []) !== null;
}
const namesAPlace = (request: string): boolean => readPlaces(request).named.length > 0;

const span = ({ start = 0, duration = 0 }: Row) => ({ start, end: start + duration });
const inPlainWords = ({ scale, color, backgroundColor, position, y }: CaptionsLook): string =>
	[scale ? `${scale} times as big as before` : "", color ? `coloured ${color}` : "", backgroundColor === null ? "without a box" : backgroundColor ? `on a box of ${backgroundColor}` : "", position ? `at the ${position}` : y !== undefined ? "at another height" : ""].filter(Boolean).join(", ");

/**
 * `named`: the clips that the message names, null where it names none. "none": there are no captions, or none there.
 * "when": a time is said that could not be read. Null: it says more than this.
 */
export function captionSteps(request: string, duration: number, rows: readonly Row[], named: readonly string[] | null, { playhead = 0, selected = [] }: { playhead?: number; selected?: readonly string[] } = {}): Step[] | "none" | "when" | null {
	const captions = rows.filter(({ kind }) => kind === "caption").sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
	const some = someCaptions(request, captions, captions.find(({ id }) => selected.includes(id)) ?? captions.find((row) => span(row).start <= playhead && span(row).end > playhead));
	if (some) return some.those.length ? onEach(some.those, some.look) : "none";
	const part = captionsPart(request, duration);
	const order = part?.rest ?? request;
	const go = captionsGo(order, part !== null || (named?.length ?? 0) > 0);
	const look = go ? null : captionsToLook(order);
	// A look for a part of the time is not one for all of them.
	if (!look && !go) return captions.length && onTheCaptions(request) && looksIn(request).size && saysATime(request) ? "when" : null;
	if (!captions.length) return "none";
	if (!part && saysATime(request)) return "when";
	const parts = part?.when ?? (named ? rows.filter(({ id }) => named.includes(id)).map(span) : null);
	if (!parts) return [look ? { tool: TOOL, args: { op: "updateGroup", ...look }, says: `the captions are ${inPlainWords(look)} now` } : { tool: TOOL, args: { op: "clear" }, says: "the captions are gone" }];
	// One belongs where its middle is, and to a moment it is seen in.
	const those = captions.map((row) => ({ row, ...span(row) })).filter(({ start: from, end: to }) => parts.some(({ start, end }) => (start === end ? start >= from && start < to : (from + to) / 2 >= start - LEAST && (from + to) / 2 < end))).map(({ row }) => row);
	return those.length ? onEach(those, look) : "none";
}
const onEach = (those: readonly Row[], look: CaptionsLook | null): Step[] =>
	those.map(({ id }, i) => ({ tool: TOOL, args: look ? { op: "update", subtitleId: id, ...look } : { op: "remove", subtitleId: id }, ...(i ? {} : { says: `${those.length === 1 ? "that caption is" : `${those.length} captions there are`} ${look ? `${inPlainWords(look)} now` : "gone"}` }) }));

/** A model names captions like clips, and the tools for clips know none of them: "delete captions-2". */
export function onCaptions({ tool, args, ...step }: Step, rows: readonly Row[]): Step[] {
	const captions = new Set(rows.flatMap(({ id, kind }) => (kind === "caption" ? [id] : [])));
	const ids = [args.clipIds, args.clipId].flat().filter((id): id is string => typeof id === "string");
	const those = tool === "editor_edit_clip" && /^(?:ripple)?delete$/i.test(String(args.op)) ? ids.filter((id) => captions.has(id)) : [];
	if (!those.length) return [{ tool, args, ...step }];
	const others = ids.filter((id) => !captions.has(id));
	return [...(others.length ? [{ ...step, tool, args: { op: args.op, clipIds: others } }] : []), ...onEach(rows.filter(({ id }) => those.includes(id)), null)];
}

/** New captions of what is said are asked for, with how they are to look and for when at most: "Add captions in yellow for the first 5 seconds". */
export function wantsCaptions(request: string, duration: number): boolean {
	const order = captionsPart(request, duration)?.rest ?? request;
	return asksForCaptions(order) || captionsMadeSo(order) !== null;
}
/** The steps for them. "when": a time is said that could not be read. Null: something else is said as well. */
export function newCaptions(request: string, duration: number): Step[] | "when" | null {
	const part = captionsPart(request, duration);
	if (!part && saysATime(request)) return "when";
	const look = captionsMadeSo(part?.rest ?? request);
	const made = (part?.when ?? [{}]).map((when) => ({ tool: "editor_captions_from_audio", args: { ...when } }));
	return [...made, ...(look ? [{ tool: TOOL, args: { op: "updateGroup", ...look }, says: `the captions are ${inPlainWords(look)}` }] : [])];
}

const HEIGHTS: Readonly<Record<string, CaptionsLook>> = { top: { position: "top" }, upper: { y: 0.3 }, middle: { position: "center" }, lower: { y: 0.7 }, bottom: { position: "bottom" } };
const A_COLOUR = { type: "string", pattern: "^#[0-9a-f]{6}$" };
const A_COLOUR_OR_NONE = { type: "string", pattern: "^(#[0-9a-f]{6}|none)$" };
const FIELDS: ReadonlyArray<readonly [look: string, name: string, line: string, schema: Record<string, unknown>]> = [
	["size", "scale", "scale* — times the size they have now: 1.5 is bigger, 0.7 is smaller", { type: "number", minimum: 0.2, maximum: 5 }],
	["colour", "color", "color* — of the letters, as #rrggbb", A_COLOUR],
	["box", "box", 'box* — the colour of the box behind the letters as #rrggbb, or "none"', A_COLOUR_OR_NONE],
	["outline", "outline", 'outline* — the colour of the line around the letters as #rrggbb, or "none"', A_COLOUR_OR_NONE],
	["place", "height", `height* — where they stand in the picture: ${Object.keys(HEIGHTS).join(", ")}. They are at the bottom when nobody moved them`, { type: "string", enum: Object.keys(HEIGHTS) }],
	["font", "fontFamily", "fontFamily* — the name of the font", { type: "string" }],
	["weight", "bold", "bold* — true or false", { type: "boolean" }],
];
/** What a model is asked where the words alone do not say it: only what the message speaks of. */
export function captionsForm(request: string): PlainForm | null {
	const looks = looksIn(request) as ReadonlySet<string>;
	if (!onTheCaptions(request) || namesSomeCaptions(request)) return null;
	// "With a red outline": the letters stay as they are.
	const ofTheLetters = !(theColour(request) && (looks.has("box") || looks.has("outline")));
	const fields = FIELDS.filter(([look]) => (looks.has(look) && (look !== "colour" || ofTheLetters)) || (look === "place" && movesTheCaptions(request)));
	if (!fields.length) return null;
	const properties = Object.fromEntries(fields.map(([, name, , schema]) => [name, schema]));
	return {
		lines: `This is for all the captions at once.\n${fields.map(([, , line]) => line).join("\n")}\n${coloursNamed(request)}`.trim(),
		schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
		steps: async ({ scale, color, box, outline, height, fontFamily, bold }) => {
			const look = {
				...(typeof scale === "number" ? { scale: asAsked(TOOL, request, 1, scale) } : {}),
				...(color ? { color } : {}),
				...(box ? { backgroundColor: box === "none" ? null : box } : {}),
				...(outline ? (outline === "none" ? { outlineWidth: 0 } : { outlineColor: outline }) : {}),
				...HEIGHTS[String(height)],
				...(fontFamily ? { fontFamily } : {}),
				...(typeof bold === "boolean" ? { fontWeight: bold ? 700 : 400 } : {}),
			};
			return Object.keys(look).length ? [{ tool: TOOL, args: { op: "updateGroup", ...look } }] : null;
		},
	};
}

const FOR_CAPTIONS = /^editor_(?:add_captions|captions_from_audio)$/;
/** Tools for titles, and for where something stands and how it moves. */
const FOR_OTHERS = /^editor_(?:set_(?:text|props|motion|motion_path|keyframes)|animate_text)$/;
/** Where a model picked a tool that would change a title or a clip, or write the captions anew: "Make the captions bold". */
export const forTheCaptions = (tool: string, request: string): boolean =>
	onTheCaptions(request) &&
	!captionsMadeSo(request) &&
	!namesMoreThanCaptions(request) &&
	(FOR_CAPTIONS.test(tool) ? looksIn(request).size > 0 : FOR_OTHERS.test(tool) || (tool === "editor_edit_clip" && (movesTheCaptions(request) || looksIn(request).has("place")) && !OFF.test(saidWords(request))));

/**
 * The clips whose captions are meant. Null: none is named, and all are. Empty: some are, and which cannot be told.
 * `latest`: those of the order before, for "slow down the last clip and make its captions bigger".
 */
export function captionedClips(request: string, rows: readonly Row[], latest: readonly string[], { runOf, worksOn, putOn, onThisClip, namesAtAll, selected = [], playhead = 0 }: ClipsNamed): string[] | null {
	const words = saidWords(request);
	const told = runOf?.(request)?.ids ?? worksOn?.(request) ?? putOn?.(request) ?? onThisClip?.(request);
	if (told) return told;
	const { named, others } = readPlaces(request);
	if (named.length || others) return namesAtAll?.(request) ?? [];
	if (saysItsCaptions(request)) return [...latest];
	if (!saysThisClip(request) && !THIS_CLIP.test(words) && !saysHere(request)) return null;
	const footage = rows.filter(({ kind }) => kind === "media");
	const chosen = footage.filter(({ id }) => selected.includes(id));
	return (chosen.length ? chosen : footage.filter((row) => span(row).start <= playhead && span(row).end > playhead)).map(({ id }) => id);
}
interface ClipsNamed {
	runOf?: (request: string) => { ids: string[] } | null;
	worksOn?: (request: string) => string[] | null;
	putOn?: (request: string) => string[] | null;
	onThisClip?: (request: string) => string[] | null;
	namesAtAll?: (request: string) => string[] | null;
	selected?: readonly string[];
	playhead?: number;
}
const ITS_OWN = anyOf("its|sus?|ses|leurs?|(?:i )?suoi|suas?", "उसके|उसकी|इसके|その|それの|它的|他的");
/** "Mute the last clip and remove its captions". */
export const saysItsCaptions = (request: string): boolean => ITS_OWN.test(saidWords(request)) && !readPlaces(request).named.length;
const THIS_CLIP = anyOf("(?:this|the selected|the current) (?:clip|shot|scene)|(?:este|el) clip(?: seleccionado)?|ce (?:clip|plan)|(?:questa|questo) clip|(?:este|esse) clipe", "(?:इस|यह) क्लिप|このクリップ|[这這][个個]?(?:片段|镜头|鏡頭)");
/** A model wrote that all of them go, and the message says something of which: "remove the captions about bread". */
export const maybeNotAll = (request: string, { args }: Pick<Step, "args">): boolean =>
	args.op === "clear" && (saysATime(request) || namesSomeCaptions(request) || namesMoreThanCaptions(request) || readPlaces(request).named.length > 0 || saysHere(request) || /\b(?:about|with|saying|says?|where|that)\b/.test(saidWords(request)));
