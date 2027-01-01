/**
 * "Mute the first 5 seconds", "slow down the last 3 seconds of the second clip": an edit that is asked for a part of the
 * time. The editor's tools work on whole clips, so the whole clip was muted and that told as done (2026-12-30). It is
 * cut where the part begins and ends, as a person does it, and the edit made on the piece between.
 *
 * Pure. agent-loop.ts works the edit out as if it were for the whole of the clips, and `onThePart` makes the cuts.
 */

import type { Cut } from "./a-cut";
import type { RunOfClips } from "./clip-places";
import type { Row, Stretch } from "./closing-up";
import { saysEvery } from "./place-words";
import { type PartAsked, partOf, restOfAClip, saysTheRest, timeIsUnclear, withoutItsTime } from "./part-of-time";
import { movesInTime, movesSlowly, namesATitle, namesSomethingInIt, saysNotOnWhat, type Step } from "./plain-steps";
import { soundWanted } from "./sound-words";
import { anyOf, plain, saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";

/** The tools whose edit a piece of a clip can have, with the tracks its clips are on. */
const ON_PIECES: Readonly<Record<string, RegExp>> = {
	editor_set_audio: /^(?:video|audio)$/,
	editor_set_speed: /^(?:video|image)$/,
	editor_set_effects: /^(?:video|image)$/,
	editor_set_props: /^(?:video|image)$/,
	editor_set_crop: /^(?:video|image)$/,
	editor_set_motion: /^(?:video|image)$/,
};
/** A slow zoom. Its steps are movements at their times: `editor_set_keyframes`. */
const MOTION = "editor_set_motion";
/** Settings with times of their own: a ramp, a fade, a held picture. */
const HAS_ITS_OWN_TIMES = /^(?:keyframes|freezeFrames|volumeAutomation|fadeIn|fadeOut)$/;
/** Nobody hears or sees less, and no piece is shorter. */
const LEAST = 0.05;

export interface EditOfAPart {
	/** The message without the part: the edit itself. */
	request: string;
	/** The clips it is for: none where that part of the video has none. Null: the words do not say, and the model reads it. */
	ids: string[] | null;
	/** Where on such a clip. */
	on(clip: Row): Stretch[];
}

const span = ({ start = 0, duration = 0 }: Row): Stretch => ({ start, end: start + duration });
const wholeClips = (tool: string, edit: string) => (tool === MOTION ? !movesSlowly(edit) : movesInTime(tool, edit)) || (tool !== "editor_set_audio" && namesATitle(edit));
/** "Undo the blur in the first 5 seconds" is an edit of them. */
const TAKES_BACK = /\b(?:undo|revert|take back|deshaz\w*|deshacer|revierte|annule\w*|annulla\w*|desfa[cz]\w*)\b|वापस|取り消|元に戻|撤[销銷]/u;
const isNoOrder = (tool: string, edit: string) => turnedRound(edit) && !TAKES_BACK.test(edit) && !(tool === "editor_set_audio" && soundWanted(edit) !== undefined);

/** The part of the time a message asks an edit for, as far as this tool can do it. Null: the edit is for whole clips. */
export function partAsked(tool: string, request: string, rows: readonly Row[], end: number, worksOn: (request: string) => string[] | null): EditOfAPart | null {
	const told = ON_PIECES[tool] ? partOf(request) : null;
	// A title has no sound, and cannot be cut in two.
	if (!told || isNoOrder(tool, told.rest) || wholeClips(tool, told.rest)) return null;
	const clips = rows.filter(({ kind, on = "" }) => kind === "media" && ON_PIECES[tool].test(on));
	const named = told.ofTheClip && saysEvery(told.rest) ? clips.filter(({ on }) => on !== "audio").map(({ id }) => id) : worksOn(told.rest);
	if (!clips.length || (named && !named.every((id) => clips.some((one) => one.id === id)))) return null;
	const ids = named ?? (namesSomethingInIt(told.rest) ? null : clips.map(({ id }) => id));
	const on = (clip: Row) => meantOn(told, clip, end, ids !== null && !named);
	return { request: told.rest, ids: ids && clips.flatMap((one) => (ids.includes(one.id) && on(one).length ? [one.id] : [])), on };
}

/** "Mute the video from the second clip on" (clip-places.ts): the music is cut where that clip begins. */
export function fromAClip(tool: string, rows: readonly Row[], run: RunOfClips | null): EditOfAPart | null {
	if (!run?.stretch || !run.rest || tool !== "editor_set_audio" || isNoOrder(tool, run.rest) || wholeClips(tool, run.rest)) return null;
	const { start, end } = run.stretch;
	const on = (clip: Row) => [{ start: Math.max(start, span(clip).start), end: Math.min(end, span(clip).end) }].filter((one) => one.end - one.start > LEAST);
	const heard = rows.filter((one) => one.kind === "media" && ON_PIECES[tool].test(one.on ?? "") && on(one).length > 0).map(({ id }) => id);
	return { request: run.rest, ids: namesSomethingInIt(run.rest) ? null : heard, on };
}

/** "Mute the music on the last clip": while that clip plays, and all of the music was gone, told as "Done" (2026-12-31). `at`: when that is, `heard`: the clips of that sound. */
export function soundAt(request: string, rows: readonly Row[], at: readonly Stretch[], heard: readonly string[]): EditOfAPart | null {
	if (isNoOrder("editor_set_audio", request) || wholeClips("editor_set_audio", request)) return null;
	const on = (clip: Row) => at.map(({ start, end }) => ({ start: Math.max(start, span(clip).start), end: Math.min(end, span(clip).end) })).filter((one) => one.end - one.start > LEAST);
	return { request, ids: rows.filter((one) => heard.includes(one.id) && on(one).length > 0).map(({ id }) => id), on };
}

/** What the orders of a message were for. */
export interface Pieces {
	/** The pieces that were changed for a part of the time. */
	edited: Set<string>;
	/** The clips, or pieces, of the order before this one. */
	latest: readonly string[];
	/** The clip each was cut from. */
	from: Map<string, string>;
	/** The cut that was asked for, and not made for a part of the time. */
	cut?: Cut;
	/** The orders and messages before this one, the latest first. */
	before: string[];
}

/** "It", "those": what the order before this one was for. When that was a piece, it is not the clip it was cut from. */
const IT = /\b(?:it|them|that|those|eso|esa|esos|esas|(?:haz|pon|ponga|haga|deja|silencia|acelera|ralentiza|refleja|desenfoca)l[oa]s?|cela|ca|[\p{L}]+-(?:les?|la|lo|os?|as?)|(?:rendi|metti|fai|silenzia|accelera|rallenta|sfoca|specchia)l[oaie]|isso|esse|essa)\b|इसे|उसे|इन्हें|उन्हें|इनको|उनको|それ|そこ|その(?:部分|間|区間)|它|[这這那](?:段|部分)/u;
/** "The rest of that clip". */
const THAT_CLIP = /\b(?:th(?:at|e|is) (?:same )?clip|(?:es[ea]|este|el|mismo) (?:mismo )?clip|(?:ce(?:tte)?|le|meme) (?:meme )?clip|(?:quell[ao]|quest[ao]|la|stessa) (?:stessa )?clip|(?:ess[ea]|est[ea]|o|mesmo) (?:mesmo )?clipe?)\b|(?:उस|इस)(?: ही)? क्लिप|(?:その|この|同じ)クリップ|[这這那同][个個一]?片段/u;
/** "Mute it until 5 seconds, then unmute", "slow down the first 5 seconds, then normal speed": from there on, not the piece. */
const AS_BEFORE = anyOf("normal\\w*|original\\w*|regular", "सामान्य|नॉर्मल|普通|通常|元の|正常|原速|原来|原來");
/**
 * The clips of an order that points at the one before it. "Slow down the first 5 seconds and speed up the rest": all
 * but those pieces. "… and speed up the rest of the first clip": what is left of it, where the piece itself was sped up.
 * "… and make it black and white", "darker and slower": the piece. "Brighter and sharper" made one clip of three sharper (2026-12-31).
 */
export function onThePieces(tool: string, request: string, rows: readonly Row[], { edited, latest, from }: Pick<Pieces, "edited" | "latest" | "from">, worksOn: (request: string) => string[] | null): string[] | null {
	if (!ON_PIECES[tool]) return null;
	const there = rows.filter(({ kind, on = "" }) => kind === "media" && ON_PIECES[tool].test(on)).map(({ id }) => id);
	const cutFrom = (id: string) => from.get(id) ?? id;
	const ofOne = edited.size ? restOfAClip(request) : null;
	const pointsBack = (text: string) => IT.test(plain(text)) && !namesSomethingInIt(text);
	let meant: string[] = [];
	if (ofOne !== null) {
		const named = worksOn(ofOne) ?? (pointsBack(ofOne) || THAT_CLIP.test(ofOne) ? latest.map(cutFrom) : []);
		meant = there.filter((id) => !edited.has(id) && named.includes(cutFrom(id)));
	} else if (edited.size && saysTheRest(request)) meant = there.filter((id) => !edited.has(id));
	else if (saysNotOnWhat(request) && (AS_BEFORE.test(saidWords(request)) || soundWanted(request) === 1)) meant = edited.size ? there.filter((id) => !edited.has(id)) : [];
	else if ((pointsBack(request) && !partOf(request)) || saysNotOnWhat(request)) meant = there.filter((id) => latest.includes(id));
	return meant.length ? meant : null;
}

/** "Mute it for 5 seconds": from when on is not said, and the whole of it was muted. "Should I mute the first 5 seconds" is no order. */
export function saysNotWhen(tool: string, request: string): boolean {
	const told = partOf(request);
	// "Durante 3 segundos" is no "durante la voz"; "2 seconds slower" is a speed.
	if (!ON_PIECES[tool] || wholeClips(tool, told || tool !== "editor_set_audio" ? request : withoutItsTime(request) || request)) return false;
	return told ? isNoOrder(tool, told.rest) : timeIsUnclear(request, tool === "editor_set_speed");
}

/** As much of the part as lies on a clip. Of a named one it is counted on the video first: "Mute the music for the first 5 seconds". */
function meantOn({ ofTheClip, within }: PartAsked, clip: Row, end: number, all: boolean): Stretch[] {
	const its = span(clip);
	const there = (parts: Stretch[]) => parts.map((one) => ({ start: Math.max(one.start, its.start), end: Math.min(one.end, its.end) })).filter((one) => one.end - one.start > LEAST);
	const inTheVideo = all || !ofTheClip ? there(within({ start: 0, end })) : [];
	// "Blur the second clip after 2 seconds": it is not on the screen before the sixth.
	const allOfIt = inTheVideo.length === 1 && inTheVideo[0].end - inTheVideo[0].start > its.end - its.start - LEAST;
	const onTheClip = all || (inTheVideo.length && !allOfIt) ? [] : there(within(its));
	return onTheClip.length ? onTheClip : inTheVideo;
}

/** A slow zoom needs no cut: it begins and ends with the part. */
function movedInThePart(step: Step, clip: Row, parts: readonly Stretch[]): Step {
	const its = span(clip);
	const frames = Array.isArray(step.args.keyframes) ? (step.args.keyframes as Array<{ time: number }>) : [];
	const keyframes = parts.flatMap(({ start, end }) => frames.map((frame) => ({ ...frame, time: Math.round((start - its.start + (frame.time * (end - start)) / (its.end - its.start)) * 1000) / 1000 })));
	return { ...step, args: { ...step.args, keyframes }, ...(step.says ? { says: `${step.says}, from ${parts.map(({ start, end }) => `${start} to ${end} s`).join(" and from ")}` } : {}) };
}

/** These steps on whole clips, for the part alone: the cuts first, the last one of a clip before the others, whose times stay right then. */
export function onThePart(steps: readonly Step[], { on }: EditOfAPart, rows: readonly Row[]): Step[] {
	if (steps.length && steps.every(({ tool }) => tool === "editor_set_keyframes")) {
		return steps.map((step) => {
			const clip = rows.find(({ id }) => id === step.args.clipId);
			return clip ? movedInThePart(step, clip, on(clip)) : step;
		});
	}
	if (steps.some(({ args }) => Object.keys(args).some((name) => HAS_ITS_OWN_TIMES.test(name)))) return [...steps];
	const cuts = new Map<string, Step>();
	const edits = steps.flatMap((step): Step[] => {
		const clip = rows.find(({ id }) => id === step.args.clipId);
		if (clip?.kind !== "media") return [step];
		// Sound that was separated from the picture is cut and changed with it.
		const twins = step.tool === "editor_set_speed" && clip.on !== "audio" ? rows.filter((row) => row.on === "audio" && Math.abs(span(row).start - span(clip).start) < LEAST && Math.abs(span(row).end - span(clip).end) < LEAST) : [];
		return on(clip).flatMap((part) =>
			[clip, ...twins].map((one, i): Step => {
				const { start, end } = span(one);
				for (const time of [part.end, part.start]) {
					if (time > start + LEAST && time < end - LEAST) cuts.set(`${one.id} ${time}`, { tool: "editor_edit_clip", args: { op: "split", clipId: one.id, time }, says: `cut ${one.id} at ${time} s`, ofAPart: true });
				}
				const whole = part.start <= start + LEAST && part.end >= end - LEAST;
				return {
					...step,
					args: { ...step.args, clipId: one.id, ...(step.tool === "editor_set_speed" && !whole ? { affectLinkedAudio: false } : {}) },
					...(step.says ? { says: `${i ? "the sound of " : ""}${step.says}${whole ? "" : `, from ${part.start} to ${part.end} s alone`}` } : {}),
					ofAPart: true,
					at: { time: (part.start + part.end) / 2, track: one.track },
				};
			}),
		);
	});
	return [...[...cuts.values()].sort((a, b) => Number(b.args.time) - Number(a.args.time)), ...edits];
}

/** The clip a step on a piece is for, once the cuts are made. */
export const pieceAt = (at: NonNullable<Step["at"]>, rows: readonly Row[]): Row | undefined => rows.find((row) => row.track === at.track && row.kind === "media" && span(row).start < at.time && span(row).end > at.time);
