/**
 * A cross-clip transition described as data.
 *
 * Part of the transitions seam (transition-registry.ts has the header). A
 * `TransitionSpec` is plain JSON: a list of layers, drawn in order, each the
 * outgoing frame, the incoming frame or a flat colour, with keyframed tracks
 * over the transition's progress. `registerTransitionSpec` compiles one into
 * the `render` that `registerTransition` takes, so a plugin can add a
 * transition through plugin.json and none of its code runs per frame.
 *
 * What a spec can ask for is what the built-ins (transition-builtins.ts)
 * already do on the 2D context: `drawImage`, `fillRect`, `globalAlpha`, a
 * `clip` behind a straight or a diagonal edge, `translate` and `scale`. The
 * calls come out in the built-ins' own order, so a spec that says what a
 * built-in does draws the same list of calls;
 * test/declarative-transition.test.ts compares them for crossfade, slide,
 * push, wipe (the diagonal too), zoom and the two dips. One thing goes past
 * the built-ins: a clip with a `feather` above 0 has a soft edge (below).
 *
 * Settings. A spec may declare up to 8 `params` (number, choice, boolean,
 * colour), each with a label and a default. A `{ "param": key }` reference
 * may stand where the spec has a keyframe's value, an `origin` coordinate, a
 * clip's `feather` or `edge`, a colour layer's `color`, the spec's `easing`,
 * and in a layer's `when`. The registered descriptor lists them as its
 * `params` (the inspector draws those) and its `defaults()`; the user's
 * values are the transition's stored `params`, as for any transition. Each
 * frame reads them again and checks them: a number is pulled into the
 * param's range (and then the field's), anything else that does not fit is
 * the default.
 *
 * What one frame draws, for each layer in turn:
 *   - a layer outside its `show` window, or whose `when` does not hold,
 *     draws nothing;
 *   - a colour layer: `fillStyle`, then `globalAlpha` if it has an `opacity`
 *     track, then `fillRect` over the whole frame;
 *   - a frame layer with no `scale` and no `clip`: `globalAlpha` if it has an
 *     `opacity` track, then `drawImage` at its `x`/`y`;
 *   - a frame layer with a `scale` or a `clip`: `save`, the clip rectangle,
 *     `globalAlpha`, the scale about `origin`, `drawImage`, `restore`.
 *   - a frame layer whose clip has a `feather` above 0: the frame (shifted
 *     and scaled) is drawn on a scratch canvas of the frame's size, a linear
 *     gradient is filled over it with `destination-in` so it fades out across
 *     the edge, then `globalAlpha` and one `drawImage` of the scratch canvas.
 *     No `filter`. Where no scratch canvas can be made the edge is hard.
 * A layer with no `opacity` track is drawn solid. After the last layer
 * `globalAlpha` is put back to 1 if any layer wrote it outside a `save`.
 * A feather of 0 draws exactly what a clip with no feather draws.
 *
 * The compiled `render` reads only its arguments: the same progress, frame
 * size and params give the same calls, in the preview, in an export and on a
 * box. The scratch canvas is kept per destination context and cleared before
 * each use.
 *
 * Keep in step: `EASINGS` below repeats the five curves of
 * `TransitionEngine.applyEasing` (transition-engine.ts), which is private.
 *
 * Tests: test/declarative-transition.test.ts.
 */

import type { ClipKindField } from "../plugins/types";
import {
	getTransition,
	registerTransition,
	type TransitionCategory,
	type TransitionDescriptor,
	type TransitionRenderContext,
	unregisterTransition,
} from "./transition-registry";

/** The engine's curves, by the names its `curve` param takes. */
export type TransitionSpecEasing =
	| "linear"
	| "ease"
	| "ease-in"
	| "ease-out"
	| "ease-in-out";

/**
 * A value over the transition: `[at, value]` pairs, 1 to 32 of them, `at`
 * from 0 to 1 and rising. Between two keyframes the value moves in a straight
 * line; before the first and after the last it holds. One keyframe is a
 * constant.
 */
export type TransitionSpecTrack = ReadonlyArray<
	readonly [at: number, value: TransitionSpecNumber]
>;

/**
 * A number setting's value in place of a number: `value * times + plus`
 * (`times` default 1, `plus` default 0, each -100 to 100), pulled into the
 * range of the field it stands in.
 */
export interface TransitionSpecNumberRef {
	readonly param: string;
	readonly times?: number;
	readonly plus?: number;
}

/** A number, or a number setting's value. */
export type TransitionSpecNumber = number | TransitionSpecNumberRef;

/** A choice or colour setting's value in place of a literal. */
export interface TransitionSpecParamRef {
	readonly param: string;
}

/**
 * Draw the layer only while a setting has a value: a boolean setting is
 * `is` (default true), a choice setting is the option `is` names.
 */
export interface TransitionSpecWhen {
	readonly param: string;
	readonly is?: boolean | string;
}

/**
 * A setting the user can change on a transition of this type. `key` is the
 * key of the transition's stored `params`: a lower-case letter, then letters
 * and digits, 32 at most, not `curve` (the engine's own). `label` is the
 * inspector's text, 1 to 80 characters.
 */
export type TransitionSpecParam =
	| {
			readonly key: string;
			readonly label: string;
			readonly type: "number";
			/** -1000 to 1000, and `max` above `min`. */
			readonly min: number;
			readonly max: number;
			/** Pulled into `min` to `max`. */
			readonly default: number;
			/** The slider's step, 0.001 to 1000. */
			readonly step?: number;
			/** Shown after the value, 8 characters at most. */
			readonly unit?: string;
	  }
	| {
			readonly key: string;
			readonly label: string;
			readonly type: "choice";
			/** 2 to 12 options. A value is lower case, digits and hyphens, 32 at most. */
			readonly options: ReadonlyArray<{
				readonly value: string;
				readonly label: string;
			}>;
			/** One of the options' values. */
			readonly default: string;
	  }
	| {
			readonly key: string;
			readonly label: string;
			readonly type: "boolean";
			readonly default: boolean;
	  }
	| {
			readonly key: string;
			readonly label: string;
			readonly type: "color";
			/** `#rrggbb`. */
			readonly default: string;
	  };

/**
 * Where a clip hides from. An edge hides a rectangle. A corner hides behind a
 * diagonal edge, the built-in diagonal wipe's: with `bottom-right` the frame
 * shows from the top left, as that wipe does.
 */
export type TransitionSpecEdge =
	| "left"
	| "right"
	| "top"
	| "bottom"
	| "top-left"
	| "top-right"
	| "bottom-left"
	| "bottom-right";

/** When a layer is drawn: while `from <= progress < to`. Without `to`, through to the end, 1 included. */
export interface TransitionSpecShow {
	/** 0 to 1. Default 0. */
	readonly from?: number;
	/** 0 to 1, above `from`. `1` leaves the layer out of the very last frame. */
	readonly to?: number;
}

/** What the layer is cut to: the frame with `inset` of it hidden, measured from `edge`. */
export interface TransitionSpecClip {
	/** An edge or a corner, or a choice setting whose options are all edges or corners. */
	readonly edge: TransitionSpecEdge | TransitionSpecParamRef;
	/** Share of the frame that is hidden, 0 (nothing) to 1 (all of it). */
	readonly inset: TransitionSpecTrack;
	/**
	 * Width of the soft band at the cut, as a share of the distance the edge
	 * travels, 0 to 1. Default 0: a hard edge. The band runs ahead of the
	 * edge, so an inset of 1 still hides everything and 0 shows everything.
	 */
	readonly feather?: TransitionSpecNumber;
}

/** One of the two clips' frames. */
export interface TransitionSpecFrameLayer {
	readonly source: "outgoing" | "incoming";
	readonly show?: TransitionSpecShow;
	readonly when?: TransitionSpecWhen;
	/** 0 to 1. */
	readonly opacity?: TransitionSpecTrack;
	/** Shift right, as a share of the frame's width, -2 to 2. */
	readonly x?: TransitionSpecTrack;
	/** Shift down, as a share of the frame's height, -2 to 2. */
	readonly y?: TransitionSpecTrack;
	/** 0 to 10; 1 is the frame's own size. Scaled about `origin`. */
	readonly scale?: TransitionSpecTrack;
	/** The point `scale` holds still, as shares of the frame, 0 to 1 each. Default the centre. */
	readonly origin?: {
		readonly x: TransitionSpecNumber;
		readonly y: TransitionSpecNumber;
	};
	readonly clip?: TransitionSpecClip;
}

/** A flat colour over the whole frame: what the dips fade through. */
export interface TransitionSpecColorLayer {
	readonly source: "color";
	/** `black`, `white`, a hex colour (`#rgb` or `#rrggbb`), or a colour setting. */
	readonly color: string | TransitionSpecParamRef;
	readonly show?: TransitionSpecShow;
	readonly when?: TransitionSpecWhen;
	/** 0 to 1. */
	readonly opacity?: TransitionSpecTrack;
}

export type TransitionSpecLayer =
	| TransitionSpecFrameLayer
	| TransitionSpecColorLayer;

/** A cross-clip transition as JSON. At most 8 KB. */
export interface TransitionSpec {
	/** 1 to 8 layers, drawn first to last, so the last is on top. */
	readonly layers: ReadonlyArray<TransitionSpecLayer>;
	/** Settings the inspector offers, in order. 8 at most. */
	readonly params?: ReadonlyArray<TransitionSpecParam>;
	/**
	 * A curve the progress goes through before any track or `show` window reads
	 * it, after the engine's own `curve` param. Default `linear`. May be a
	 * choice setting whose options are all curve names.
	 */
	readonly easing?: TransitionSpecEasing | TransitionSpecParamRef;
	/** Seconds a new transition of this type runs for, 0.1 to 10. Default 1, like the built-ins. */
	readonly defaultDuration?: number;
	/** The picker's group. Default `creative`. */
	readonly category?: TransitionCategory;
	/** One line under the name in the picker, at most 120 characters. */
	readonly description?: string;
}

const MAX_BYTES = 8192;
const MAX_LAYERS = 8;
const MAX_KEYFRAMES = 32;
const MAX_DESCRIPTION = 120;
const MAX_LABEL = 80;
const DEFAULT_DURATION = 1;
const DURATION_RANGE = [0.1, 10] as const;
const UNIT = [0, 1] as const;
const SHIFT_RANGE = [-2, 2] as const;
const SCALE_RANGE = [0, 10] as const;
const MAX_PARAMS = 8;
const MAX_OPTIONS = 12;
const MAX_UNIT = 8;
const PARAM_RANGE = [-1000, 1000] as const;
const STEP_RANGE = [0.001, 1000] as const;
const FACTOR_RANGE = [-100, 100] as const;
const PARAM_KEY = /^[a-z][a-zA-Z0-9]{0,31}$/;
const OPTION_VALUE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PARAM_COLOR = /^#[0-9a-fA-F]{6}$/;
const PARAM_TYPES = ["number", "choice", "boolean", "color"] as const;
const PARAM_KEYS: Record<TransitionSpecParam["type"], readonly string[]> = {
	number: ["key", "label", "type", "default", "min", "max", "step", "unit"],
	choice: ["key", "label", "type", "default", "options"],
	boolean: ["key", "label", "type", "default"],
	color: ["key", "label", "type", "default"],
};
// Soft-edge mask: opaque where the layer shows, clear where it is hidden.
const MASK_SHOWN = "rgba(0,0,0,1)";
const MASK_HIDDEN = "rgba(0,0,0,0)";

const EASINGS: Record<TransitionSpecEasing, (t: number) => number> = {
	linear: (t) => t,
	ease: (t) => t * t * (3 - 2 * t),
	"ease-in": (t) => t * t,
	"ease-out": (t) => t * (2 - t),
	"ease-in-out": (t) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t),
};
const EASING_NAMES = Object.keys(EASINGS) as TransitionSpecEasing[];
const CATEGORIES: readonly TransitionCategory[] = [
	"basic",
	"motion",
	"blur",
	"creative",
];
const SOURCES = ["outgoing", "incoming", "color"] as const;
const EDGES: readonly TransitionSpecEdge[] = [
	"left",
	"right",
	"top",
	"bottom",
	"top-left",
	"top-right",
	"bottom-left",
	"bottom-right",
];
const COLOR = /^(?:black|white|#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6})$/;

const SPEC_KEYS = [
	"layers",
	"params",
	"easing",
	"defaultDuration",
	"category",
	"description",
];
const FRAME_KEYS = [
	"source",
	"show",
	"when",
	"opacity",
	"x",
	"y",
	"scale",
	"origin",
	"clip",
];
const COLOR_KEYS = ["source", "color", "show", "when", "opacity"];

/** The spec's settings by key, for checking references. */
type Declared = ReadonlyMap<string, TransitionSpecParam>;
type ParamOf<T extends TransitionSpecParam["type"]> = Extract<
	TransitionSpecParam,
	{ type: T }
>;

/** Thrown inside the parser with the sentence the caller gets back. */
class Refusal extends Error {}

function refuse(sentence: string): never {
	throw new Refusal(sentence);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value: number, [min, max]: readonly [number, number]): number {
	return Math.min(max, Math.max(min, value));
}

function onlyKeys(
	value: Record<string, unknown>,
	allowed: readonly string[],
	what: string,
): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key))
			refuse(`${what} has an unknown field "${key}".`);
	}
}

function oneOf<T extends string>(
	value: unknown,
	options: readonly T[],
	path: string,
): T {
	if (typeof value !== "string" || !options.includes(value as T))
		refuse(`"${path}" must be one of ${options.join(", ")}.`);
	return value as T;
}

function number(
	value: unknown,
	range: readonly [number, number],
	path: string,
): number {
	if (typeof value !== "number" || !Number.isFinite(value))
		refuse(`"${path}" must be a finite number.`);
	return clamp(value as number, range);
}

function text(value: unknown, max: number, path: string): string {
	if (typeof value !== "string" || value.trim() === "" || value.length > max)
		refuse(`"${path}" must be text of 1 to ${max} characters.`);
	return value as string;
}

/** The setting a `{ "param": key }` reference names, which must be one of `types`. */
function referenced<T extends TransitionSpecParam["type"]>(
	value: Record<string, unknown>,
	declared: Declared,
	types: readonly T[],
	keys: readonly string[],
	path: string,
): ParamOf<T> {
	onlyKeys(value, keys, `"${path}"`);
	const found =
		typeof value.param === "string" ? declared.get(value.param) : undefined;
	if (!found) refuse(`"${path}.param" must name one of the spec's params.`);
	if (!types.includes(found.type as T))
		refuse(
			`"${path}" needs a ${types.join(" or ")} param, and "${found.key}" is a ${found.type} param.`,
		);
	return found as ParamOf<T>;
}

function numberRef(
	value: Record<string, unknown>,
	declared: Declared,
	path: string,
): TransitionSpecNumberRef {
	const param = referenced(
		value,
		declared,
		["number"],
		["param", "times", "plus"],
		path,
	);
	return {
		param: param.key,
		...(value.times !== undefined
			? { times: number(value.times, FACTOR_RANGE, `${path}.times`) }
			: {}),
		...(value.plus !== undefined
			? { plus: number(value.plus, FACTOR_RANGE, `${path}.plus`) }
			: {}),
	};
}

/** A number pulled into `range`, or a reference to a number setting. */
function numberOrRef(
	value: unknown,
	range: readonly [number, number],
	declared: Declared,
	path: string,
): TransitionSpecNumber {
	return isObject(value)
		? numberRef(value, declared, path)
		: number(value, range, path);
}

/** One of `options`, or a reference to a choice setting that offers nothing else. */
function oneOfOrRef<T extends string>(
	value: unknown,
	options: readonly T[],
	declared: Declared,
	path: string,
): T | TransitionSpecParamRef {
	if (!isObject(value)) return oneOf(value, options, path);
	const param = referenced(value, declared, ["choice"], ["param"], path);
	const other = param.options.find((o) => !options.includes(o.value as T));
	if (other)
		refuse(
			`"${path}" cannot take the param "${param.key}": its option "${other.value}" is not one of ${options.join(", ")}.`,
		);
	return { param: param.key };
}

function when(
	value: unknown,
	declared: Declared,
	path: string,
): TransitionSpecWhen {
	if (!isObject(value)) refuse(`"${path}" must be an object.`);
	const param = referenced(
		value,
		declared,
		["boolean", "choice"],
		["param", "is"],
		path,
	);
	if (param.type === "boolean") {
		if (value.is === undefined) return { param: param.key };
		if (typeof value.is !== "boolean")
			refuse(`"${path}.is" must be true or false.`);
		return { param: param.key, is: value.is as boolean };
	}
	const values = param.options.map((o) => o.value);
	return { param: param.key, is: oneOf(value.is, values, `${path}.is`) };
}

function param(value: unknown, path: string): TransitionSpecParam {
	if (!isObject(value)) refuse(`"${path}" must be an object.`);
	const type = oneOf(value.type, PARAM_TYPES, `${path}.type`);
	onlyKeys(value, PARAM_KEYS[type], `"${path}"`);
	if (
		typeof value.key !== "string" ||
		!PARAM_KEY.test(value.key) ||
		value.key === "curve"
	)
		refuse(
			`"${path}.key" must be a lower-case letter, then up to 31 letters or digits, and not curve.`,
		);
	const head = {
		key: value.key as string,
		label: text(value.label, MAX_LABEL, `${path}.label`),
	};
	if (type === "number") {
		const min = number(value.min, PARAM_RANGE, `${path}.min`);
		const max = number(value.max, PARAM_RANGE, `${path}.max`);
		if (max <= min) refuse(`"${path}.max" must be above "${path}.min".`);
		const out: { -readonly [K in keyof ParamOf<"number">]: ParamOf<"number">[K] } =
			{
				...head,
				type,
				min,
				max,
				default: number(value.default, [min, max], `${path}.default`),
			};
		if (value.step !== undefined)
			out.step = number(value.step, STEP_RANGE, `${path}.step`);
		if (value.unit !== undefined) {
			if (typeof value.unit !== "string" || value.unit.length > MAX_UNIT)
				refuse(
					`"${path}.unit" must be text of at most ${MAX_UNIT} characters.`,
				);
			out.unit = value.unit as string;
		}
		return out;
	}
	if (type === "boolean") {
		if (typeof value.default !== "boolean")
			refuse(`"${path}.default" must be true or false.`);
		return { ...head, type, default: value.default as boolean };
	}
	if (type === "color") {
		if (typeof value.default !== "string" || !PARAM_COLOR.test(value.default))
			refuse(`"${path}.default" must be a hex colour such as #1a2b3c.`);
		return { ...head, type, default: value.default as string };
	}
	const raw = value.options;
	if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_OPTIONS)
		refuse(`"${path}.options" must be a list of 2 to ${MAX_OPTIONS} options.`);
	const options: Array<{ value: string; label: string }> = [];
	(raw as unknown[]).forEach((option, i) => {
		const at = `${path}.options[${i}]`;
		if (!isObject(option)) refuse(`"${at}" must be an object.`);
		onlyKeys(option, ["value", "label"], `"${at}"`);
		if (typeof option.value !== "string" || !OPTION_VALUE.test(option.value))
			refuse(
				`"${at}.value" must be lower-case letters, digits and hyphens, 32 at most.`,
			);
		if (options.some((o) => o.value === option.value))
			refuse(`"${at}.value" is already an option.`);
		options.push({
			value: option.value as string,
			label: text(option.label, MAX_LABEL, `${at}.label`),
		});
	});
	return {
		...head,
		type,
		options,
		default: oneOf(
			value.default,
			options.map((o) => o.value),
			`${path}.default`,
		),
	};
}

function params(value: unknown): TransitionSpecParam[] {
	if (!Array.isArray(value) || value.length > MAX_PARAMS)
		refuse(`"params" must be a list of at most ${MAX_PARAMS} params.`);
	const out: TransitionSpecParam[] = [];
	(value as unknown[]).forEach((item, i) => {
		const parsed = param(item, `params[${i}]`);
		if (out.some((p) => p.key === parsed.key))
			refuse(`"params[${i}].key" is already a param.`);
		out.push(parsed);
	});
	return out;
}

function track(
	value: unknown,
	range: readonly [number, number],
	declared: Declared,
	path: string,
): TransitionSpecTrack {
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_KEYFRAMES)
		refuse(
			`"${path}" must be a list of 1 to ${MAX_KEYFRAMES} [at, value] keyframes.`,
		);
	const out: Array<readonly [number, TransitionSpecNumber]> = [];
	const finite = (n: unknown) => typeof n === "number" && Number.isFinite(n);
	(value as unknown[]).forEach((frame, i) => {
		if (
			!Array.isArray(frame) ||
			frame.length !== 2 ||
			!finite(frame[0]) ||
			!(finite(frame[1]) || isObject(frame[1]))
		)
			refuse(`"${path}[${i}]" must be a pair of finite numbers, [at, value].`);
		const [at, v] = frame as [number, unknown];
		const clampedAt = clamp(at, UNIT);
		if (i > 0 && clampedAt <= out[i - 1][0])
			refuse(`"${path}[${i}]" must come later than the keyframe before it.`);
		out.push([clampedAt, numberOrRef(v, range, declared, `${path}[${i}][1]`)]);
	});
	return out;
}

function show(value: unknown, path: string): TransitionSpecShow {
	if (!isObject(value)) refuse(`"${path}" must be an object.`);
	onlyKeys(value, ["from", "to"], `"${path}"`);
	const out: { from?: number; to?: number } = {};
	if (value.from !== undefined)
		out.from = number(value.from, UNIT, `${path}.from`);
	if (value.to !== undefined) out.to = number(value.to, UNIT, `${path}.to`);
	if (out.to !== undefined && out.to <= (out.from ?? 0))
		refuse(`"${path}.to" must be above "${path}.from".`);
	return out;
}

function layer(
	value: unknown,
	declared: Declared,
	path: string,
): TransitionSpecLayer {
	if (!isObject(value)) refuse(`"${path}" must be an object.`);
	const source = oneOf(value.source, SOURCES, `${path}.source`);
	onlyKeys(value, source === "color" ? COLOR_KEYS : FRAME_KEYS, `"${path}"`);
	const shared = {
		...(value.show !== undefined
			? { show: show(value.show, `${path}.show`) }
			: {}),
		...(value.when !== undefined
			? { when: when(value.when, declared, `${path}.when`) }
			: {}),
		...(value.opacity !== undefined
			? { opacity: track(value.opacity, UNIT, declared, `${path}.opacity`) }
			: {}),
	};
	if (source === "color") {
		if (isObject(value.color)) {
			const found = referenced(
				value.color,
				declared,
				["color"],
				["param"],
				`${path}.color`,
			);
			return { source, color: { param: found.key }, ...shared };
		}
		if (typeof value.color !== "string" || !COLOR.test(value.color))
			refuse(
				`"${path}.color" must be black, white or a hex colour such as #1a2b3c.`,
			);
		return { source, color: value.color as string, ...shared };
	}
	const out: {
		-readonly [K in keyof TransitionSpecFrameLayer]: TransitionSpecFrameLayer[K];
	} = { source, ...shared };
	if (value.x !== undefined)
		out.x = track(value.x, SHIFT_RANGE, declared, `${path}.x`);
	if (value.y !== undefined)
		out.y = track(value.y, SHIFT_RANGE, declared, `${path}.y`);
	if (value.scale !== undefined)
		out.scale = track(value.scale, SCALE_RANGE, declared, `${path}.scale`);
	if (value.origin !== undefined) {
		const origin = value.origin;
		if (!isObject(origin)) refuse(`"${path}.origin" must be an object.`);
		onlyKeys(origin, ["x", "y"], `"${path}.origin"`);
		out.origin = {
			x: numberOrRef(origin.x, UNIT, declared, `${path}.origin.x`),
			y: numberOrRef(origin.y, UNIT, declared, `${path}.origin.y`),
		};
	}
	if (value.clip !== undefined) {
		const clip = value.clip;
		if (!isObject(clip)) refuse(`"${path}.clip" must be an object.`);
		onlyKeys(clip, ["edge", "inset", "feather"], `"${path}.clip"`);
		out.clip = {
			edge: oneOfOrRef(clip.edge, EDGES, declared, `${path}.clip.edge`),
			inset: track(clip.inset, UNIT, declared, `${path}.clip.inset`),
			...(clip.feather !== undefined
				? {
						feather: numberOrRef(
							clip.feather,
							UNIT,
							declared,
							`${path}.clip.feather`,
						),
					}
				: {}),
		};
	}
	return out;
}

function parse(raw: unknown): TransitionSpec {
	if (!isObject(raw)) refuse("The transition spec must be an object.");
	let json: string | undefined;
	try {
		json = JSON.stringify(raw);
	} catch {
		json = undefined;
	}
	if (typeof json !== "string")
		refuse("The transition spec must be plain JSON.");
	if (new TextEncoder().encode(json).length > MAX_BYTES)
		refuse("The transition spec must be 8 KB of JSON or less.");
	onlyKeys(raw, SPEC_KEYS, "The transition spec");

	if (
		!Array.isArray(raw.layers) ||
		raw.layers.length < 1 ||
		raw.layers.length > MAX_LAYERS
	)
		refuse(`"layers" must be a list of 1 to ${MAX_LAYERS} layers.`);
	// Settings first: the layers' references are checked against them.
	const settings = raw.params !== undefined ? params(raw.params) : undefined;
	const declared: Declared = new Map((settings ?? []).map((p) => [p.key, p]));
	const out: { -readonly [K in keyof TransitionSpec]: TransitionSpec[K] } = {
		layers: (raw.layers as unknown[]).map((value, i) =>
			layer(value, declared, `layers[${i}]`),
		),
	};
	if (settings) out.params = settings;
	if (raw.easing !== undefined)
		out.easing = oneOfOrRef(raw.easing, EASING_NAMES, declared, "easing");
	if (raw.defaultDuration !== undefined)
		out.defaultDuration = number(
			raw.defaultDuration,
			DURATION_RANGE,
			"defaultDuration",
		);
	if (raw.category !== undefined)
		out.category = oneOf(raw.category, CATEGORIES, "category");
	if (raw.description !== undefined) {
		if (
			typeof raw.description !== "string" ||
			raw.description.length > MAX_DESCRIPTION
		)
			refuse(
				`"description" must be text of at most ${MAX_DESCRIPTION} characters.`,
			);
		out.description = raw.description as string;
	}
	return out;
}

/**
 * Check a spec that came from outside (a plugin.json, a saved file). Unknown
 * fields are refused, with one sentence that names the field. Numbers must be
 * finite; one outside its range is pulled to the nearest end of it, not
 * refused. A reference must name a declared param of the kind its place
 * takes. The spec that comes back is a new object holding the pulled-in
 * values, and nothing of `raw`.
 */
export function parseTransitionSpec(
	raw: unknown,
): { ok: true; spec: TransitionSpec } | { ok: false; error: string } {
	try {
		return { ok: true, spec: parse(raw) };
	} catch (error) {
		if (error instanceof Refusal) return { ok: false, error: error.message };
		// A getter or proxy in `raw` that throws: it is not plain JSON.
		return { ok: false, error: "The transition spec must be plain JSON." };
	}
}

/** The settings' values for one frame, by key: checked, never what was stored as it is. */
type Values = Readonly<Record<string, number | string | boolean>>;

const NO_VALUES: Values = Object.freeze({});

/**
 * Read the transition's stored `params` against the spec's settings. A number
 * is pulled into its range; a value of the wrong kind, an option that is not
 * offered or a colour that is not a hex colour is the default.
 */
function resolve(
	declared: ReadonlyArray<TransitionSpecParam>,
	stored: Readonly<Record<string, unknown>> | undefined,
): Values {
	if (declared.length === 0) return NO_VALUES;
	const out: Record<string, number | string | boolean> = {};
	for (const p of declared) {
		const value = stored?.[p.key];
		if (p.type === "number")
			out[p.key] =
				typeof value === "number" && Number.isFinite(value)
					? clamp(value, [p.min, p.max])
					: p.default;
		else if (p.type === "boolean")
			out[p.key] = typeof value === "boolean" ? value : p.default;
		else if (p.type === "choice")
			out[p.key] =
				typeof value === "string" && p.options.some((o) => o.value === value)
					? value
					: p.default;
		else
			out[p.key] =
				typeof value === "string" && COLOR.test(value) ? value : p.default;
	}
	return out;
}

function read(
	value: TransitionSpecNumber,
	range: readonly [number, number],
	values: Values,
): number {
	if (typeof value === "number") return value;
	return clamp(
		(values[value.param] as number) * (value.times ?? 1) + (value.plus ?? 0),
		range,
	);
}

function sample(
	keyframes: TransitionSpecTrack,
	p: number,
	range: readonly [number, number],
	values: Values,
): number {
	const first = keyframes[0];
	if (p <= first[0]) return read(first[1], range, values);
	for (let i = 1; i < keyframes.length; i++) {
		const b = keyframes[i];
		if (p < b[0]) {
			const a = keyframes[i - 1];
			const from = read(a[1], range, values);
			return (
				from +
				(read(b[1], range, values) - from) * ((p - a[0]) / (b[0] - a[0]))
			);
		}
	}
	return read(keyframes[keyframes.length - 1][1], range, values);
}

type Ctx2D = TransitionRenderContext["ctx"];

/**
 * Cut to the part of the frame a clip leaves showing. The four edges are
 * rectangles; the four corners are `diagonalWipeClip` of transition-builtins.ts
 * (`bottom-right` is that function's own path) and its three mirror images.
 */
function clipTo(
	ctx: Ctx2D,
	edge: TransitionSpecEdge,
	inset: number,
	width: number,
	height: number,
): void {
	ctx.beginPath();
	if (edge === "left")
		ctx.rect(inset * width, 0, width - inset * width, height);
	else if (edge === "top")
		ctx.rect(0, inset * height, width, height - inset * height);
	else if (edge === "right") ctx.rect(0, 0, width - inset * width, height);
	else if (edge === "bottom") ctx.rect(0, 0, width, height - inset * height);
	else {
		// The showing part grows from the corner opposite `edge`, behind an edge
		// at 45 degrees that has crossed `offset` of the frame's width plus height.
		const offset = (width + height) * (1 - inset);
		const fromLeft = edge === "top-right" || edge === "bottom-right";
		const fromTop = edge === "bottom-left" || edge === "bottom-right";
		const x = (v: number) => (fromLeft ? v : width - v);
		const near = fromTop ? 0 : height;
		const far = fromTop ? height : 0;
		ctx.moveTo(x(0), near);
		ctx.lineTo(x(offset), near);
		ctx.lineTo(x(offset - height), far);
		ctx.lineTo(x(0), far);
		ctx.closePath();
	}
	ctx.clip();
}

/**
 * The line a soft edge fades along, as `createLinearGradient` takes it: the
 * layer is solid at the first point and gone at the second. `shown` and
 * `feather` are shares of the distance the edge travels. The band runs from
 * `shown * (1 + feather) - feather` to `shown * (1 + feather)`, so nothing
 * shows at 0 and everything at 1.
 */
function featherLine(
	edge: TransitionSpecEdge,
	shown: number,
	feather: number,
	width: number,
	height: number,
): [x0: number, y0: number, x1: number, y1: number] {
	const end = shown * (1 + feather);
	const start = end - feather;
	if (edge === "right") return [start * width, 0, end * width, 0];
	if (edge === "left")
		return [width - start * width, 0, width - end * width, 0];
	if (edge === "bottom") return [0, start * height, 0, end * height];
	if (edge === "top")
		return [0, height - start * height, 0, height - end * height];
	// A corner's edge is where x + y (from the showing corner) is the offset;
	// the point half of it along each axis is on that edge.
	const a = (start * (width + height)) / 2;
	const b = (end * (width + height)) / 2;
	const fromLeft = edge === "top-right" || edge === "bottom-right";
	const fromTop = edge === "bottom-left" || edge === "bottom-right";
	const x = (v: number) => (fromLeft ? v : width - v);
	const y = (v: number) => (fromTop ? v : height - v);
	return [x(a), y(a), x(b), y(b)];
}

type Scratch = {
	readonly canvas: OffscreenCanvas | HTMLCanvasElement;
	readonly ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
};

/** One scratch canvas per destination context, gone when the context is. */
const scratches = new WeakMap<object, Scratch | null>();

/** A canvas of the frame's size to build a soft-edged layer on, or null where none can be made. */
function scratchFor(ctx: Ctx2D, width: number, height: number): Scratch | null {
	if (!(width >= 1) || !(height >= 1)) return null;
	let scratch = scratches.get(ctx);
	if (scratch === undefined) {
		scratch = null;
		try {
			const canvas =
				typeof OffscreenCanvas !== "undefined"
					? new OffscreenCanvas(width, height)
					: typeof document !== "undefined"
						? document.createElement("canvas")
						: null;
			const made = canvas?.getContext("2d") as Scratch["ctx"] | null | undefined;
			if (canvas && made) scratch = { canvas, ctx: made };
		} catch {
			scratch = null;
		}
		scratches.set(ctx, scratch);
	}
	if (!scratch) return null;
	if (scratch.canvas.width !== width) scratch.canvas.width = width;
	if (scratch.canvas.height !== height) scratch.canvas.height = height;
	return scratch;
}

/** The inspector's field for a setting. */
function field(p: TransitionSpecParam): ClipKindField {
	if (p.type === "number")
		return {
			key: p.key,
			type: "number",
			label: p.label,
			min: p.min,
			max: p.max,
			...(p.step !== undefined ? { step: p.step } : {}),
			...(p.unit !== undefined ? { unit: p.unit } : {}),
		};
	if (p.type === "choice")
		return { key: p.key, type: "choice", label: p.label, options: p.options };
	return { key: p.key, type: p.type, label: p.label };
}

function compile(spec: TransitionSpec): (rc: TransitionRenderContext) => void {
	const easing = spec.easing ?? "linear";
	const layers = spec.layers;
	const declared = spec.params ?? [];

	return ({ ctx, from, to, progress, width, height, params }) => {
		const values = resolve(declared, params);
		const ease =
			EASINGS[
				typeof easing === "string"
					? easing
					: (values[easing.param] as TransitionSpecEasing)
			];
		// NaN fails both comparisons and lands on 0.
		const p = ease(progress > 0 ? Math.min(1, progress) : 0);
		// The alpha the context holds outside any save, and whether a layer wrote it.
		let alpha = 1;
		let wrote = false;

		for (const item of layers) {
			if (p < (item.show?.from ?? 0)) continue;
			if (item.show?.to !== undefined && p >= item.show.to) continue;
			if (item.when && values[item.when.param] !== (item.when.is ?? true))
				continue;
			const opacity = item.opacity
				? sample(item.opacity, p, UNIT, values)
				: undefined;

			if (item.source === "color") {
				ctx.fillStyle =
					typeof item.color === "string"
						? item.color
						: (values[item.color.param] as string);
				if (opacity !== undefined) {
					ctx.globalAlpha = alpha = opacity;
					wrote = true;
				} else if (alpha !== 1) ctx.globalAlpha = alpha = 1;
				ctx.fillRect(0, 0, width, height);
				continue;
			}

			const image = item.source === "outgoing" ? from : to;
			const x = item.x ? width * sample(item.x, p, SHIFT_RANGE, values) : 0;
			const y = item.y ? height * sample(item.y, p, SHIFT_RANGE, values) : 0;

			if (!item.scale && !item.clip) {
				if (opacity !== undefined) {
					ctx.globalAlpha = alpha = opacity;
					wrote = true;
				} else if (alpha !== 1) ctx.globalAlpha = alpha = 1;
				ctx.drawImage(image, x, y, width, height);
				continue;
			}

			/** The layer's frame, shifted and scaled, on `target`. */
			const drawFrame = (target: Ctx2D | Scratch["ctx"]) => {
				if (item.scale) {
					const s = sample(item.scale, p, SCALE_RANGE, values);
					const cx =
						width * (item.origin ? read(item.origin.x, UNIT, values) : 0.5);
					const cy =
						height * (item.origin ? read(item.origin.y, UNIT, values) : 0.5);
					// The shift goes outside the scale, so it stays a share of the frame.
					target.translate(cx + x, cy + y);
					target.scale(s, s);
					target.translate(-cx, -cy);
					target.drawImage(image, 0, 0, width, height);
				} else {
					target.drawImage(image, x, y, width, height);
				}
			};

			const edge = item.clip
				? typeof item.clip.edge === "string"
					? item.clip.edge
					: (values[item.clip.edge.param] as TransitionSpecEdge)
				: undefined;
			const inset = item.clip
				? sample(item.clip.inset, p, UNIT, values)
				: 0;
			const feather =
				item.clip?.feather !== undefined
					? read(item.clip.feather, UNIT, values)
					: 0;
			const scratch =
				edge && feather > 0 ? scratchFor(ctx, width, height) : null;

			if (edge && scratch) {
				// A soft edge: the frame on the scratch canvas, faded out across the
				// edge by a gradient that keeps only what it covers.
				const s = scratch.ctx;
				s.save();
				s.clearRect(0, 0, width, height);
				drawFrame(s);
				s.restore();
				s.save();
				s.globalCompositeOperation = "destination-in";
				const gradient = s.createLinearGradient(
					...featherLine(edge, 1 - inset, feather, width, height),
				);
				gradient.addColorStop(0, MASK_SHOWN);
				gradient.addColorStop(1, MASK_HIDDEN);
				s.fillStyle = gradient;
				s.fillRect(0, 0, width, height);
				s.restore();
				if (opacity !== undefined) {
					ctx.globalAlpha = alpha = opacity;
					wrote = true;
				} else if (alpha !== 1) ctx.globalAlpha = alpha = 1;
				ctx.drawImage(scratch.canvas, 0, 0, width, height);
				continue;
			}

			// The restore undoes the clip, the scale and this layer's alpha.
			ctx.save();
			if (edge) clipTo(ctx, edge, inset, width, height);
			if (opacity !== undefined) ctx.globalAlpha = opacity;
			else if (alpha !== 1) ctx.globalAlpha = 1;
			drawFrame(ctx);
			ctx.restore();
		}

		if (wrote) ctx.globalAlpha = 1;
	};
}

/**
 * Register a transition drawn from a spec, under an `owner/name` id. The spec
 * is checked again here, so one that skipped `parseTransitionSpec` is refused
 * with the same sentence; a bad id or a taken one throws what
 * `registerTransition` throws. Returns the unregister, which removes this
 * registration and leaves alone anything registered under the id since.
 */
export function registerTransitionSpec(
	id: string,
	label: string,
	spec: TransitionSpec,
): () => void {
	if (
		typeof label !== "string" ||
		label.trim() === "" ||
		label.length > MAX_LABEL
	)
		throw new Error(
			`Transition "${id}" needs a label of 1 to ${MAX_LABEL} characters.`,
		);
	const parsed = parseTransitionSpec(spec);
	if (!parsed.ok) throw new Error(`Transition "${id}": ${parsed.error}`);
	const declared = parsed.spec.params ?? [];
	const descriptor: TransitionDescriptor = {
		id,
		label,
		...(parsed.spec.description !== undefined
			? { description: parsed.spec.description }
			: {}),
		category: parsed.spec.category ?? "creative",
		defaultDuration: parsed.spec.defaultDuration ?? DEFAULT_DURATION,
		...(declared.length > 0
			? {
					params: declared.map(field),
					defaults: () =>
						Object.fromEntries(declared.map((p) => [p.key, p.default])),
				}
			: {}),
		render: compile(parsed.spec),
	};
	registerTransition(descriptor);
	return () => {
		if (getTransition(id) === descriptor) unregisterTransition(id);
	};
}
