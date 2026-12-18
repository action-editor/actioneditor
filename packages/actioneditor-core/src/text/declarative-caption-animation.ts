/**
 * A caption animation written as data.
 *
 * `caption-animation-renderer.ts` takes a `render` function, which is code.
 * This file takes a `CaptionAnimationSpec`, which is JSON, checks it, and
 * makes that function from it, so a plugin can bring a caption animation in
 * its plugin.json (`contributes.captionAnimations`) and none of the plugin's
 * code runs while a frame is drawn. The function made here is the host's own.
 *
 * A caption frame is a list of words, each with a style, an opacity, a scale,
 * an offset and perhaps a colour (`WordSegment`). A spec says, for each word:
 *
 *   - `show`: which words are in the frame. "all" (every word), "started"
 *     (the words whose time has come, so the caption grows as it is spoken)
 *     or "active" (the word being spoken alone; after the last word that
 *     word stays, and between two words there is nothing).
 *   - `states`: what a word looks like before it is spoken (`upcoming`),
 *     while it is (`active`) and after (`spoken`): opacity, scale, offset,
 *     colour and the segment's style.
 *   - `word.in`: keyframed tracks that play from the moment a word is spoken
 *     and keep their last values afterwards. They do not apply to a word that
 *     is still upcoming.
 *   - `word.active`: tracks that play from the same moment and apply only
 *     while the word is being spoken. Their length is at most the word's own.
 *   - `word.out`: tracks that play from the moment a word has been spoken,
 *     and keep their last values.
 *   - `in` and `out`: tracks for the whole caption arriving (from its start)
 *     and leaving (up to its end), every word together or one after another
 *     by `stagger` seconds.
 *
 * Tracks and states combine: opacities and scales multiply, offsets add.
 * Offsets are caption pixels, or font sizes with `offsetUnit: "em"`.
 *
 * The properties are the ones a `WordSegment` carries. It has no rotation and
 * no blur, so a spec has none either.
 *
 * A spec can say exactly what these built-ins do: word-highlight,
 * word-by-word, karaoke, bounce, pop, fade and slide (upwards).
 * test/declarative-caption-animation.test.ts holds a spec for each and checks
 * it against the built-in.
 *
 * What a spec cannot say:
 *   - `typewriter` exactly: there only the newest word fades in, and here a
 *     word's entrance is its own (the two differ when a word starts less than
 *     a tenth of a second after the one before);
 *   - the direction a caption's own style asks for (`slide` reads
 *     `captionStyle.animation.direction`): a spec's direction is fixed;
 *   - letters: a frame is words, so nothing moves letter by letter or line
 *     by line;
 *   - room for a word that grows: the layout keeps room only for the
 *     built-ins it knows by name (`captionPopScale`), so a word scaled up
 *     here can reach its neighbours;
 *   - anything that depends on which word it is, other than through its
 *     times and the caption's stagger.
 *
 * Limits: the JSON is at most 8 KB, a track has at most 32 keyframes, and a
 * field this file does not know is refused. A number outside its range is
 * brought into it; anything that is not a finite number is refused.
 *
 * Tests: test/declarative-caption-animation.test.ts.
 */

import {
	EASING_FUNCTIONS,
	type EasingName,
} from "../animation/easing-functions";
import type { Subtitle, SubtitleWord } from "../types/timeline";
import {
	type AnimatedCaptionFrame,
	type CaptionAnimation,
	getCaptionAnimation,
	registerCaptionAnimation,
	unregisterCaptionAnimation,
	type WordSegment,
	type WordSegmentStyle,
} from "./caption-animation-renderer";

/** One point of a track. */
export interface CaptionAnimationSpecKeyframe {
	/** Where in the phase, 0 to 1. Each keyframe is later than the one before it. */
	readonly at: number;
	readonly value: number;
	/** The easing from the keyframe before to this one. Default: the phase's. */
	readonly easing?: EasingName;
}

/** The properties a track can drive, and the range each value is kept in. */
export interface CaptionAnimationSpecTracks {
	/** 0 to 1. */
	readonly opacity?: readonly CaptionAnimationSpecKeyframe[];
	/** 0 to 10. */
	readonly scale?: readonly CaptionAnimationSpecKeyframe[];
	/** -2000 to 2000 caption pixels, or -50 to 50 font sizes. */
	readonly offsetX?: readonly CaptionAnimationSpecKeyframe[];
	/** As offsetX. Down is positive. */
	readonly offsetY?: readonly CaptionAnimationSpecKeyframe[];
}

export interface CaptionAnimationSpecPhase {
	/** Seconds, 0.01 to 10. */
	readonly duration: number;
	/** The easing between keyframes that name none. Default "linear". */
	readonly easing?: EasingName;
	/** At least one track. */
	readonly tracks: CaptionAnimationSpecTracks;
}

/** A phase of the whole caption: its words together, or one after another. */
export interface CaptionAnimationSpecCaptionPhase
	extends CaptionAnimationSpecPhase {
	/** Seconds from one word to the next, 0 to 2. Default 0: all together. */
	readonly stagger?: number;
}

/**
 * A colour for a word: "highlight" is the caption's highlight colour (yellow
 * when it has none), "upcoming" its upcoming colour (the caption's own colour
 * when it has none), "upcoming-or-dim" its upcoming colour or half-clear
 * white, and anything else is a hex colour (#rgb, #rgba, #rrggbb, #rrggbbaa).
 */
export type CaptionAnimationSpecColor =
	| "highlight"
	| "upcoming"
	| "upcoming-or-dim"
	| (string & {});

/** What a word looks like in one state. Anything left out is at rest. */
export interface CaptionAnimationSpecWordState {
	/** 0 to 1. Default 1. */
	readonly opacity?: number;
	/** 0 to 10. Default 1. */
	readonly scale?: number;
	readonly offsetX?: number;
	readonly offsetY?: number;
	/** Left out: the word has the caption's own colour for its style. */
	readonly color?: CaptionAnimationSpecColor;
	/** The segment's style. Default: "active" for the active state, else "normal". */
	readonly style?: WordSegmentStyle;
}

/** A caption animation as JSON. See the top of this file. */
export interface CaptionAnimationSpec {
	/** At most 200 characters. */
	readonly description?: string;
	/** Which words are in the frame. Default "all". */
	readonly show?: "all" | "started" | "active";
	/** What an offset is counted in: caption pixels, or the caption's font size. Default "px". */
	readonly offsetUnit?: "px" | "em";
	/** The whole caption arriving, from its start. */
	readonly in?: CaptionAnimationSpecCaptionPhase;
	/** The whole caption leaving, up to its end. 0 is in place, 1 is gone. */
	readonly out?: CaptionAnimationSpecCaptionPhase;
	readonly word?: {
		/** From the moment a word is spoken; its last values stay. */
		readonly in?: CaptionAnimationSpecPhase;
		/** From the same moment, only while the word is spoken; at most as long as the word. */
		readonly active?: CaptionAnimationSpecPhase;
		/** From the moment a word has been spoken; its last values stay. */
		readonly out?: CaptionAnimationSpecPhase;
	};
	readonly states?: {
		readonly upcoming?: CaptionAnimationSpecWordState;
		readonly active?: CaptionAnimationSpecWordState;
		readonly spoken?: CaptionAnimationSpecWordState;
	};
}

type ParseResult =
	| { ok: true; spec: CaptionAnimationSpec }
	| { ok: false; error: string };
type TrackName = keyof CaptionAnimationSpecTracks;
type WordStateName = "upcoming" | "active" | "spoken";

const MAX_SPEC_BYTES = 8 * 1024;
const MAX_KEYFRAMES = 32;
const MAX_DESCRIPTION = 200;

const SPEC_KEYS = [
	"description",
	"show",
	"offsetUnit",
	"in",
	"out",
	"word",
	"states",
];
const PHASE_KEYS = ["duration", "easing", "tracks"];
const CAPTION_PHASE_KEYS = [...PHASE_KEYS, "stagger"];
const WORD_KEYS = ["in", "active", "out"] as const;
const STATE_NAMES = ["upcoming", "active", "spoken"] as const;
const STATE_KEYS = ["opacity", "scale", "offsetX", "offsetY", "color", "style"];
const KEYFRAME_KEYS = ["at", "value", "easing"];
const TRACK_NAMES: readonly TrackName[] = [
	"opacity",
	"scale",
	"offsetX",
	"offsetY",
];
const SHOW = ["all", "started", "active"] as const;
const OFFSET_UNITS = ["px", "em"] as const;
const SEGMENT_STYLES: readonly WordSegmentStyle[] = [
	"normal",
	"highlighted",
	"hidden",
	"active",
];
const COLOR_NAMES = ["highlight", "upcoming", "upcoming-or-dim"];
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Thrown inside the parser with the sentence the caller is given. */
class SpecError extends Error {}

function fail(message: string): never {
	throw new SpecError(message);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function record(
	value: unknown,
	path: string,
	keys: readonly string[],
): Record<string, unknown> {
	if (!isRecord(value)) fail(`"${path}" must be an object.`);
	for (const key of Object.keys(value)) {
		if (!keys.includes(key))
			fail(`"${path}.${key}" is not a field a caption animation has.`);
	}
	return value;
}

function numberIn(
	value: unknown,
	path: string,
	min: number,
	max: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value))
		fail(`"${path}" must be a finite number.`);
	return clamp(value, min, max);
}

function isEasingName(value: unknown): value is EasingName {
	return typeof value === "string" && Object.hasOwn(EASING_FUNCTIONS, value);
}

function easingName(value: unknown, path: string): EasingName {
	if (!isEasingName(value))
		fail(
			`"${path}" must be one of the editor's easing names, such as "easeOutCubic".`,
		);
	return value;
}

function oneOf<T extends string>(
	value: unknown,
	path: string,
	options: readonly T[],
): T {
	if (typeof value !== "string" || !options.includes(value as T)) {
		fail(`"${path}" must be one of ${options.join(", ")}.`);
	}
	return value as T;
}

function trackRange(name: TrackName, em: boolean): readonly [number, number] {
	if (name === "opacity") return [0, 1];
	if (name === "scale") return [0, 10];
	return em ? [-50, 50] : [-2000, 2000];
}

function parseTrack(
	value: unknown,
	path: string,
	range: readonly [number, number],
): CaptionAnimationSpecKeyframe[] {
	if (
		!Array.isArray(value) ||
		value.length < 1 ||
		value.length > MAX_KEYFRAMES
	) {
		fail(`"${path}" must be a list of 1 to ${MAX_KEYFRAMES} keyframes.`);
	}
	const out: CaptionAnimationSpecKeyframe[] = [];
	value.forEach((raw, i) => {
		const at = `${path}[${i}]`;
		const frame = record(raw, at, KEYFRAME_KEYS);
		const key: CaptionAnimationSpecKeyframe = {
			at: numberIn(frame.at, `${at}.at`, 0, 1),
			value: numberIn(frame.value, `${at}.value`, range[0], range[1]),
			...(frame.easing !== undefined
				? { easing: easingName(frame.easing, `${at}.easing`) }
				: {}),
		};
		const before = out[out.length - 1];
		if (before && key.at <= before.at)
			fail(`"${at}.at" must be greater than the keyframe before it.`);
		out.push(key);
	});
	return out;
}

function parsePhase(
	value: unknown,
	path: string,
	em: boolean,
	ofCaption: boolean,
): CaptionAnimationSpecCaptionPhase {
	const phase = record(
		value,
		path,
		ofCaption ? CAPTION_PHASE_KEYS : PHASE_KEYS,
	);
	const duration = numberIn(phase.duration, `${path}.duration`, 0.01, 10);
	const rawTracks = record(phase.tracks, `${path}.tracks`, TRACK_NAMES);
	const tracks: { [K in TrackName]?: CaptionAnimationSpecKeyframe[] } = {};
	for (const name of TRACK_NAMES) {
		if (rawTracks[name] === undefined) continue;
		tracks[name] = parseTrack(
			rawTracks[name],
			`${path}.tracks.${name}`,
			trackRange(name, em),
		);
	}
	if (Object.keys(tracks).length === 0)
		fail(`"${path}.tracks" must have at least one track.`);
	return {
		duration,
		...(phase.easing !== undefined
			? { easing: easingName(phase.easing, `${path}.easing`) }
			: {}),
		...(phase.stagger !== undefined
			? { stagger: numberIn(phase.stagger, `${path}.stagger`, 0, 2) }
			: {}),
		tracks,
	};
}

function parseState(
	value: unknown,
	path: string,
	em: boolean,
): CaptionAnimationSpecWordState {
	const state = record(value, path, STATE_KEYS);
	if (state.color !== undefined) {
		const color = state.color;
		if (
			typeof color !== "string" ||
			!(COLOR_NAMES.includes(color) || HEX_COLOR.test(color))
		) {
			fail(
				`"${path}.color" must be highlight, upcoming, upcoming-or-dim or a hex colour such as #ffcc00.`,
			);
		}
	}
	const offsets = trackRange("offsetX", em);
	return {
		...(state.opacity !== undefined
			? { opacity: numberIn(state.opacity, `${path}.opacity`, 0, 1) }
			: {}),
		...(state.scale !== undefined
			? { scale: numberIn(state.scale, `${path}.scale`, 0, 10) }
			: {}),
		...(state.offsetX !== undefined
			? {
					offsetX: numberIn(
						state.offsetX,
						`${path}.offsetX`,
						offsets[0],
						offsets[1],
					),
				}
			: {}),
		...(state.offsetY !== undefined
			? {
					offsetY: numberIn(
						state.offsetY,
						`${path}.offsetY`,
						offsets[0],
						offsets[1],
					),
				}
			: {}),
		...(state.color !== undefined ? { color: state.color as string } : {}),
		...(state.style !== undefined
			? { style: oneOf(state.style, `${path}.style`, SEGMENT_STYLES) }
			: {}),
	};
}

function jsonBytes(raw: unknown): number {
	let json: string | undefined;
	try {
		json = JSON.stringify(raw);
	} catch {
		json = undefined;
	}
	if (typeof json !== "string") fail("The spec must be plain JSON.");
	return new TextEncoder().encode(json).length;
}

function parse(raw: unknown): CaptionAnimationSpec {
	if (!isRecord(raw)) fail("The spec must be a JSON object.");
	if (jsonBytes(raw) > MAX_SPEC_BYTES)
		fail("The spec must be at most 8 KB of JSON.");
	for (const key of Object.keys(raw)) {
		if (!SPEC_KEYS.includes(key))
			fail(`"${key}" is not a field a caption animation has.`);
	}
	if (raw.description !== undefined) {
		if (
			typeof raw.description !== "string" ||
			raw.description.length > MAX_DESCRIPTION
		) {
			fail(
				`"description" must be text of at most ${MAX_DESCRIPTION} characters.`,
			);
		}
	}
	if (
		raw.show === undefined &&
		raw.in === undefined &&
		raw.out === undefined &&
		raw.word === undefined &&
		raw.states === undefined
	) {
		fail(
			'The spec needs at least one of "show", "in", "out", "word" and "states".',
		);
	}
	const offsetUnit =
		raw.offsetUnit !== undefined
			? oneOf(raw.offsetUnit, "offsetUnit", OFFSET_UNITS)
			: undefined;
	const em = offsetUnit === "em";

	let word: CaptionAnimationSpec["word"];
	if (raw.word !== undefined) {
		const rawWord = record(raw.word, "word", WORD_KEYS);
		const phases: {
			in?: CaptionAnimationSpecPhase;
			active?: CaptionAnimationSpecPhase;
			out?: CaptionAnimationSpecPhase;
		} = {};
		for (const name of WORD_KEYS) {
			if (rawWord[name] !== undefined)
				phases[name] = parsePhase(rawWord[name], `word.${name}`, em, false);
		}
		if (Object.keys(phases).length === 0)
			fail('"word" must have at least one of in, active and out.');
		word = phases;
	}

	let states: CaptionAnimationSpec["states"];
	if (raw.states !== undefined) {
		const rawStates = record(raw.states, "states", STATE_NAMES);
		const parsed: { [K in WordStateName]?: CaptionAnimationSpecWordState } = {};
		for (const name of STATE_NAMES) {
			if (rawStates[name] !== undefined)
				parsed[name] = parseState(rawStates[name], `states.${name}`, em);
		}
		if (Object.keys(parsed).length === 0)
			fail('"states" must have at least one of upcoming, active and spoken.');
		states = parsed;
	}

	return {
		...(raw.description !== undefined
			? { description: raw.description as string }
			: {}),
		...(raw.show !== undefined ? { show: oneOf(raw.show, "show", SHOW) } : {}),
		...(offsetUnit !== undefined ? { offsetUnit } : {}),
		...(raw.in !== undefined ? { in: parsePhase(raw.in, "in", em, true) } : {}),
		...(raw.out !== undefined
			? { out: parsePhase(raw.out, "out", em, true) }
			: {}),
		...(word ? { word } : {}),
		...(states ? { states } : {}),
	};
}

/**
 * Check a spec that came from outside (a plugin.json). The spec returned is a
 * copy with every number inside its range; the error is one sentence that
 * names the field.
 */
export function parseCaptionAnimationSpec(raw: unknown): ParseResult {
	try {
		return { ok: true, spec: parse(raw) };
	} catch (error) {
		if (error instanceof SpecError) return { ok: false, error: error.message };
		return { ok: false, error: "The spec could not be read." };
	}
}

/** A track's value at `p` (0 to 1): held before its first keyframe and after its last. */
function trackValue(
	frames: readonly CaptionAnimationSpecKeyframe[] | undefined,
	p: number,
	phaseEasing: EasingName | undefined,
	rest: number,
): number {
	if (!frames || frames.length === 0) return rest;
	const first = frames[0]!;
	if (p <= first.at) return first.value;
	for (let i = 1; i < frames.length; i++) {
		const to = frames[i]!;
		if (p >= to.at) continue;
		const from = frames[i - 1]!;
		const ease = EASING_FUNCTIONS[to.easing ?? phaseEasing ?? "linear"];
		return (
			from.value +
			(to.value - from.value) * ease((p - from.at) / (to.at - from.at))
		);
	}
	return frames[frames.length - 1]!.value;
}

/** A word on its way to being a segment. */
interface Draft {
	opacity: number;
	scale: number;
	offsetX: number;
	offsetY: number;
}

/** Lay a phase at progress `p` over a word: opacity and scale multiply, offsets add. */
function applyPhase(
	draft: Draft,
	phase: CaptionAnimationSpecPhase,
	p: number,
	em: number,
): void {
	const t = phase.tracks;
	const e = phase.easing;
	draft.opacity *= trackValue(t.opacity, p, e, 1);
	draft.scale *= trackValue(t.scale, p, e, 1);
	draft.offsetX += trackValue(t.offsetX, p, e, 0) * em;
	draft.offsetY += trackValue(t.offsetY, p, e, 0) * em;
}

function progressOf(elapsed: number, duration: number): number {
	const p = elapsed / duration;
	return Number.isFinite(p) ? clamp(p, 0, 1) : elapsed >= 0 ? 1 : 0;
}

function resolveColor(
	color: string | undefined,
	subtitle: Subtitle,
): string | undefined {
	if (color === undefined) return undefined;
	if (color === "highlight") return subtitle.style?.highlightColor || "#ffff00";
	if (color === "upcoming") return subtitle.style?.upcomingColor || undefined;
	if (color === "upcoming-or-dim")
		return subtitle.style?.upcomingColor || "rgba(255, 255, 255, 0.5)";
	return color;
}

/** The caption's font size in caption pixels, as the built-in renderers read it. */
function captionFontSize(subtitle: Subtitle): number {
	return subtitle.captionStyle?.font?.size || subtitle.style?.fontSize || 24;
}

const DEFAULT_STYLE: Readonly<Record<WordStateName, WordSegmentStyle>> = {
	upcoming: "normal",
	active: "active",
	spoken: "normal",
};

/** The registry's `render` for a spec that has been through the parser. */
function compile(
	spec: CaptionAnimationSpec,
): (subtitle: Subtitle, currentTime: number) => AnimatedCaptionFrame {
	const show = spec.show ?? "all";

	/** The caption's own arriving and leaving, for the word at `index` of `count`. */
	function applyCaptionPhases(
		draft: Draft,
		subtitle: Subtitle,
		time: number,
		index: number,
		count: number,
		em: number,
	) {
		if (spec.in) {
			const delay = index * (spec.in.stagger ?? 0);
			applyPhase(
				draft,
				spec.in,
				progressOf(time - subtitle.startTime - delay, spec.in.duration),
				em,
			);
		}
		if (spec.out) {
			const stagger = spec.out.stagger ?? 0;
			const start =
				subtitle.endTime - spec.out.duration - (count - 1) * stagger;
			applyPhase(
				draft,
				spec.out,
				progressOf(time - start - index * stagger, spec.out.duration),
				em,
			);
		}
	}

	function segment(
		text: string,
		style: WordSegmentStyle,
		draft: Draft,
		color: string | undefined,
	): WordSegment {
		return {
			text,
			style,
			opacity: draft.opacity,
			scale: draft.scale,
			offsetY: draft.offsetY,
			...(draft.offsetX !== 0 ? { offsetX: draft.offsetX } : {}),
			...(color ? { color } : {}),
		};
	}

	return (subtitle, currentTime) => {
		const em = spec.offsetUnit === "em" ? captionFontSize(subtitle) : 1;
		const words = subtitle.words;

		// No word times: the whole text as one segment, as the built-ins draw it.
		if (!words || words.length === 0) {
			const draft: Draft = { opacity: 1, scale: 1, offsetX: 0, offsetY: 0 };
			applyCaptionPhases(draft, subtitle, currentTime, 0, 1, em);
			return {
				segments: [segment(subtitle.text, "normal", draft, undefined)],
				visible: true,
			};
		}

		const one = (word: SubtitleWord, index: number): WordSegment => {
			const state: WordStateName =
				currentTime < word.startTime
					? "upcoming"
					: currentTime < word.endTime
						? "active"
						: "spoken";
			const look = spec.states?.[state];
			const draft: Draft = {
				opacity: look?.opacity ?? 1,
				scale: look?.scale ?? 1,
				offsetX: (look?.offsetX ?? 0) * em,
				offsetY: (look?.offsetY ?? 0) * em,
			};
			if (state !== "upcoming") {
				const since = currentTime - word.startTime;
				if (spec.word?.in)
					applyPhase(
						draft,
						spec.word.in,
						progressOf(since, spec.word.in.duration),
						em,
					);
				if (state === "active" && spec.word?.active) {
					const length = Math.min(
						spec.word.active.duration,
						Math.max(0.001, word.endTime - word.startTime),
					);
					applyPhase(draft, spec.word.active, progressOf(since, length), em);
				}
				if (state === "spoken" && spec.word?.out) {
					applyPhase(
						draft,
						spec.word.out,
						progressOf(currentTime - word.endTime, spec.word.out.duration),
						em,
					);
				}
			}
			applyCaptionPhases(draft, subtitle, currentTime, index, words.length, em);
			return segment(
				word.text,
				look?.style ?? DEFAULT_STYLE[state],
				draft,
				resolveColor(look?.color, subtitle),
			);
		};

		let segments: WordSegment[];
		if (show === "active") {
			let index = words.findIndex(
				(w) => currentTime >= w.startTime && currentTime < w.endTime,
			);
			// After the last word, that word stays; between two words there is nothing.
			if (index < 0 && currentTime >= words[words.length - 1]!.endTime)
				index = words.length - 1;
			segments = index < 0 ? [] : [one(words[index]!, index)];
		} else {
			segments = [];
			words.forEach((word, index) => {
				if (show === "started" && currentTime < word.startTime) return;
				segments.push(one(word, index));
			});
		}
		return { segments, visible: segments.length > 0 };
	};
}

/**
 * Add the animation a spec describes to the caption-animation registry under
 * `id` (`owner/name`). The spec is checked again here, so one that did not
 * come through `parseCaptionAnimationSpec` is refused the same way. Throws
 * what `registerCaptionAnimation` throws (a taken id, an id that is not
 * `owner/name`, no label). Returns the function that takes the animation out
 * again.
 */
export function registerCaptionAnimationSpec(
	id: string,
	label: string,
	spec: CaptionAnimationSpec,
): () => void {
	const parsed = parseCaptionAnimationSpec(spec);
	if (!parsed.ok)
		throw new Error(
			`Caption animation "${id}" has a spec that cannot be used: ${parsed.error}`,
		);
	const animation: CaptionAnimation = {
		id,
		label,
		render: compile(parsed.spec),
	};
	registerCaptionAnimation(animation);
	return () => {
		// Only this registration: the id may have been given to another since.
		if (getCaptionAnimation(id) === animation) unregisterCaptionAnimation(id);
	};
}
