/**
 * A text animation written as data.
 *
 * `text-animation-registry.ts` takes an `apply` function, which is code. This
 * file takes a `TextAnimationSpec`, which is JSON, checks it, and makes that
 * function from it, so a plugin can bring a text animation in its plugin.json
 * (`contributes.textAnimations`) and none of the plugin's code runs while a
 * frame is drawn. The function made here is the host's own.
 *
 * What a spec says:
 *   - `in`: how one unit (a letter, a word, a line, or the whole text) arrives.
 *     A set of tracks, one per property, each a list of keyframes over the
 *     unit's own progress, 0 (not there yet) to 1 (in place).
 *   - `out`: how it leaves, 0 (in place) to 1 (gone). Left out, the unit
 *     leaves the way it came, played backwards, as the built-ins do.
 *   - `unit` and `stagger` (seconds from one unit to the next), `inDuration`
 *     and `outDuration`: what a clip gets when the animation is first picked.
 *     The clip's own values are the ones drawn with afterwards.
 *
 * The properties are the ones `UnitAnimationState` carries as numbers:
 * opacity, offsetX and offsetY (pixels), scale (and scaleX, scaleY, which
 * multiply it), rotation (degrees), blur (pixels), skewX and skewY (degrees).
 * A property with no track keeps its resting value.
 *
 * A unit's progress is worked out the way the built-ins work it out (the
 * stagger is in seconds, and a unit never takes less than a tenth of a
 * second), so a spec can say exactly what `fade`, the four slides, `scale`,
 * `blur` and `rotate` do: test/declarative-text-animation.test.ts holds a
 * spec for each and checks it against the built-in. One difference: while the
 * text is held (progress 1 of the in phase) every unit is in place here, also
 * when the staggers add up to more than the in phase is long.
 *
 * What a spec cannot say:
 *   - anything that moves while the text is held (wave, shake, rainbow,
 *     glitch): the registry's `apply` is given progress through the in and
 *     the out phase only, and no time in between;
 *   - a colour;
 *   - a value that depends on which unit it is, other than through the
 *     stagger (`split` moves each letter by its distance from the middle);
 *   - a step with no easing between two values (`typewriter`, and the
 *     opacity of `bounce` and `pop`);
 *   - the settings a built-in reads from the clip's `params`: a spec's
 *     numbers are fixed.
 *
 * Limits: the JSON is at most 8 KB, a track has at most 32 keyframes, and a
 * field this file does not know is refused. A number outside its range is
 * brought into it; anything that is not a finite number is refused.
 *
 * Tests: test/declarative-text-animation.test.ts.
 */

import {
	EASING_FUNCTIONS,
	type EasingName,
} from "../animation/easing-functions";
import type {
	TextAnimationContext,
	UnitAnimationState,
} from "./text-animation-presets";
import {
	getTextAnimation,
	registerTextAnimation,
	type TextAnimationCategory,
	type TextAnimationDefinition,
	unregisterTextAnimation,
} from "./text-animation-registry";

/** One point of a track. */
export interface TextAnimationSpecKeyframe {
	/** Where in the phase, 0 to 1. Each keyframe is later than the one before it. */
	readonly at: number;
	readonly value: number;
	/** The easing from the keyframe before to this one. Default: the phase's. */
	readonly easing?: EasingName;
}

/** The properties a track can drive, and the range each value is kept in. */
export interface TextAnimationSpecTracks {
	/** 0 to 1. */
	readonly opacity?: readonly TextAnimationSpecKeyframe[];
	/** Pixels, -2000 to 2000. */
	readonly offsetX?: readonly TextAnimationSpecKeyframe[];
	/** Pixels, -2000 to 2000. Down is positive. */
	readonly offsetY?: readonly TextAnimationSpecKeyframe[];
	/** 0 to 10, both axes. */
	readonly scale?: readonly TextAnimationSpecKeyframe[];
	/** 0 to 10, multiplies `scale` across. */
	readonly scaleX?: readonly TextAnimationSpecKeyframe[];
	/** 0 to 10, multiplies `scale` down. */
	readonly scaleY?: readonly TextAnimationSpecKeyframe[];
	/** Degrees, -3600 to 3600. */
	readonly rotation?: readonly TextAnimationSpecKeyframe[];
	/** Pixels, 0 to 100. */
	readonly blur?: readonly TextAnimationSpecKeyframe[];
	/** Degrees, -89 to 89. */
	readonly skewX?: readonly TextAnimationSpecKeyframe[];
	/** Degrees, -89 to 89. */
	readonly skewY?: readonly TextAnimationSpecKeyframe[];
}

export interface TextAnimationSpecPhase {
	/** The easing between keyframes that name none. Default "linear". */
	readonly easing?: EasingName;
	/** At least one track. */
	readonly tracks: TextAnimationSpecTracks;
}

/** A text animation as JSON. See the top of this file. */
export interface TextAnimationSpec {
	/** At most 200 characters. */
	readonly description?: string;
	readonly category?: TextAnimationCategory;
	/** What is animated on its own. "all": the whole text together. Default "character". */
	readonly unit?: "all" | "line" | "word" | "character";
	/** Seconds from one unit to the next, 0 to 2, for a clip that has none of its own. Default 0. */
	readonly stagger?: number;
	/** Seconds, 0 to 30. Default 0.5. */
	readonly inDuration?: number;
	/** Seconds, 0 to 30. Default 0.3. */
	readonly outDuration?: number;
	/** How a unit arrives: 0 is not there yet, 1 is in place. */
	readonly in?: TextAnimationSpecPhase;
	/** How a unit leaves: 0 is in place, 1 is gone. Left out: `in` backwards. */
	readonly out?: TextAnimationSpecPhase;
}

type ParseResult =
	| { ok: true; spec: TextAnimationSpec }
	| { ok: false; error: string };
type TrackName = keyof TextAnimationSpecTracks;

const MAX_SPEC_BYTES = 8 * 1024;
const MAX_KEYFRAMES = 32;
const MAX_DESCRIPTION = 200;

const TRACK_RANGES: Readonly<Record<TrackName, readonly [number, number]>> = {
	opacity: [0, 1],
	offsetX: [-2000, 2000],
	offsetY: [-2000, 2000],
	scale: [0, 10],
	scaleX: [0, 10],
	scaleY: [0, 10],
	rotation: [-3600, 3600],
	blur: [0, 100],
	skewX: [-89, 89],
	skewY: [-89, 89],
};

const SPEC_KEYS = [
	"description",
	"category",
	"unit",
	"stagger",
	"inDuration",
	"outDuration",
	"in",
	"out",
];
const PHASE_KEYS = ["easing", "tracks"];
const KEYFRAME_KEYS = ["at", "value", "easing"];
const CATEGORIES: readonly TextAnimationCategory[] = [
	"entrance",
	"emphasis",
	"exit",
	"continuous",
];
const UNITS = ["all", "line", "word", "character"] as const;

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
			fail(`"${path}.${key}" is not a field a text animation has.`);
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

function parseTrack(
	value: unknown,
	path: string,
	range: readonly [number, number],
): TextAnimationSpecKeyframe[] {
	if (
		!Array.isArray(value) ||
		value.length < 1 ||
		value.length > MAX_KEYFRAMES
	) {
		fail(`"${path}" must be a list of 1 to ${MAX_KEYFRAMES} keyframes.`);
	}
	const out: TextAnimationSpecKeyframe[] = [];
	value.forEach((raw, i) => {
		const at = `${path}[${i}]`;
		const frame = record(raw, at, KEYFRAME_KEYS);
		const key: TextAnimationSpecKeyframe = {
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

function parsePhase(value: unknown, path: string): TextAnimationSpecPhase {
	const phase = record(value, path, PHASE_KEYS);
	const rawTracks = record(
		phase.tracks,
		`${path}.tracks`,
		Object.keys(TRACK_RANGES),
	);
	const tracks: { [K in TrackName]?: TextAnimationSpecKeyframe[] } = {};
	for (const name of Object.keys(TRACK_RANGES) as TrackName[]) {
		if (rawTracks[name] === undefined) continue;
		tracks[name] = parseTrack(
			rawTracks[name],
			`${path}.tracks.${name}`,
			TRACK_RANGES[name],
		);
	}
	if (Object.keys(tracks).length === 0)
		fail(`"${path}.tracks" must have at least one track.`);
	return {
		...(phase.easing !== undefined
			? { easing: easingName(phase.easing, `${path}.easing`) }
			: {}),
		tracks,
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

function parse(raw: unknown): TextAnimationSpec {
	if (!isRecord(raw)) fail("The spec must be a JSON object.");
	if (jsonBytes(raw) > MAX_SPEC_BYTES)
		fail("The spec must be at most 8 KB of JSON.");
	for (const key of Object.keys(raw)) {
		if (!SPEC_KEYS.includes(key))
			fail(`"${key}" is not a field a text animation has.`);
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
	if (raw.in === undefined && raw.out === undefined)
		fail('The spec needs an "in" or an "out" phase.');
	return {
		...(raw.description !== undefined
			? { description: raw.description as string }
			: {}),
		...(raw.category !== undefined
			? { category: oneOf(raw.category, "category", CATEGORIES) }
			: {}),
		...(raw.unit !== undefined ? { unit: oneOf(raw.unit, "unit", UNITS) } : {}),
		...(raw.stagger !== undefined
			? { stagger: numberIn(raw.stagger, "stagger", 0, 2) }
			: {}),
		...(raw.inDuration !== undefined
			? { inDuration: numberIn(raw.inDuration, "inDuration", 0, 30) }
			: {}),
		...(raw.outDuration !== undefined
			? { outDuration: numberIn(raw.outDuration, "outDuration", 0, 30) }
			: {}),
		...(raw.in !== undefined ? { in: parsePhase(raw.in, "in") } : {}),
		...(raw.out !== undefined ? { out: parsePhase(raw.out, "out") } : {}),
	};
}

/**
 * Check a spec that came from outside (a plugin.json). The spec returned is a
 * copy with every number inside its range; the error is one sentence that
 * names the field.
 */
export function parseTextAnimationSpec(raw: unknown): ParseResult {
	try {
		return { ok: true, spec: parse(raw) };
	} catch (error) {
		if (error instanceof SpecError) return { ok: false, error: error.message };
		return { ok: false, error: "The spec could not be read." };
	}
}

/** A track's value at `p` (0 to 1): held before its first keyframe and after its last. */
function trackValue(
	frames: readonly TextAnimationSpecKeyframe[] | undefined,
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

function phaseState(
	phase: TextAnimationSpecPhase,
	p: number,
): UnitAnimationState {
	const t = phase.tracks;
	const e = phase.easing;
	const scale = trackValue(t.scale, p, e, 1);
	const state: UnitAnimationState = {
		opacity: trackValue(t.opacity, p, e, 1),
		scale: {
			x: scale * trackValue(t.scaleX, p, e, 1),
			y: scale * trackValue(t.scaleY, p, e, 1),
		},
		rotation: trackValue(t.rotation, p, e, 0),
		offsetX: trackValue(t.offsetX, p, e, 0),
		offsetY: trackValue(t.offsetY, p, e, 0),
		blur: trackValue(t.blur, p, e, 0),
	};
	if (t.skewX) state.skewX = trackValue(t.skewX, p, e, 0);
	if (t.skewY) state.skewY = trackValue(t.skewY, p, e, 0);
	return state;
}

function restState(): UnitAnimationState {
	return {
		opacity: 1,
		scale: { x: 1, y: 1 },
		rotation: 0,
		offsetX: 0,
		offsetY: 0,
		blur: 0,
	};
}

/** The registry's `apply` for a spec that has been through the parser. */
function compile(
	spec: TextAnimationSpec,
): (ctx: TextAnimationContext) => UnitAnimationState {
	const together = spec.unit === "all";
	const specStagger = spec.stagger ?? 0;
	return (ctx) => {
		const { animation, isIn } = ctx;
		const progress = clamp(
			Number.isFinite(ctx.progress) ? ctx.progress : 1,
			0,
			1,
		);
		const index = together ? 0 : Math.max(0, ctx.unit.index);
		const total = together ? 1 : Math.max(1, ctx.unit.totalUnits);
		const stagger = together
			? 0
			: Math.max(0, animation.stagger || specStagger);
		const duration = Math.max(
			0,
			(isIn ? animation.inDuration : animation.outDuration) || 0,
		);

		// The unit's own progress, as the built-ins have it.
		const unitDuration = Math.max(0.1, duration - (total - 1) * stagger);
		let p = clamp((progress * duration - index * stagger) / unitDuration, 0, 1);
		// Held: every unit is in place, however long the staggers add up to.
		if (isIn && progress >= 1) p = 1;

		if (isIn) return spec.in ? phaseState(spec.in, p) : restState();
		if (spec.out) return phaseState(spec.out, p);
		return spec.in ? phaseState(spec.in, 1 - p) : restState();
	};
}

/**
 * Add the animation a spec describes to the text-animation registry under
 * `id` (`owner/name`). The spec is checked again here, so one that did not
 * come through `parseTextAnimationSpec` is refused the same way. Throws what
 * `registerTextAnimation` throws (a taken id, an id that is not `owner/name`,
 * no label). Returns the function that takes the animation out again.
 */
export function registerTextAnimationSpec(
	id: string,
	label: string,
	spec: TextAnimationSpec,
): () => void {
	const parsed = parseTextAnimationSpec(spec);
	if (!parsed.ok)
		throw new Error(
			`Text animation "${id}" has a spec that cannot be used: ${parsed.error}`,
		);
	const checked = parsed.spec;
	const definition: TextAnimationDefinition = {
		id,
		label,
		...(checked.description !== undefined
			? { description: checked.description }
			: {}),
		category: checked.category ?? (checked.in ? "entrance" : "exit"),
		defaults: {
			params: {},
			// The whole text has no unit of its own in a clip: its lines, all at once.
			unit: checked.unit === "all" ? "line" : (checked.unit ?? "character"),
			stagger: checked.unit === "all" ? 0 : (checked.stagger ?? 0),
			inDuration: checked.inDuration ?? 0.5,
			outDuration: checked.outDuration ?? 0.3,
		},
		// The inspector's generic controls: a spec's easings are in its
		// keyframes, and the whole text has no unit or stagger to set.
		settings: checked.unit === "all" ? [] : ["unit", "stagger"],
		apply: compile(checked),
	};
	registerTextAnimation(definition);
	return () => {
		// Only this registration: the id may have been given to another since.
		if (getTextAnimation(id) === definition) unregisterTextAnimation(id);
	};
}
