/**
 * mcp-arg-coercion.ts — turning an MCP caller's arguments into engine values.
 *
 * These live apart from `mcp-editor-ops` for two reasons. The ops module reaches
 * the editor store and the engine singletons, so it can't be loaded outside a
 * browser and neither can anything in it; the coercion, by contrast, is where most
 * of the caller's mistakes land and is worth testing directly.
 *
 * The bias throughout is to reject rather than substitute. A model that passes
 * `"green"` where a hex colour was wanted should hear about it, because the
 * alternative — keying on some default colour — renders as "the tool ran and
 * nothing happened", which is far harder to recover from than an error message.
 * Values that are merely out of range are clamped, since the intent there is clear.
 */

/** A finite number, or `fallback` for anything else (including NaN and strings). */
export function num(v: unknown, fallback: number): number {
	return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** {@link num}, clamped to 0..1. */
export function clamp01(v: unknown, fallback: number): number {
	const n = num(v, fallback);
	return Math.max(0, Math.min(1, n));
}

/** A string, or `fallback` for anything else. */
export function str(v: unknown, fallback = ""): string {
	return typeof v === "string" ? v : fallback;
}

/** A finite number, or a thrown error naming the field and the tool. */
export function requireNum(v: unknown, field: string, op: string): number {
	if (typeof v !== "number" || !Number.isFinite(v)) {
		throw new Error(`${op} requires a numeric ${field}`);
	}
	return v;
}

/** A non-blank string, or a thrown error naming the field and the tool. */
export function requireStr(v: unknown, field: string, op: string): string {
	const s = str(v).trim();
	if (!s) throw new Error(`${op} requires ${field}`);
	return s;
}

/**
 * A value from `allowed`, or a thrown error listing what was allowed.
 *
 * The `enum` in a tool's input schema is documentation: nothing validates the
 * arguments before a handler sees them, so an unlisted value would otherwise be
 * assigned straight onto a style or setting and quietly render as nothing.
 */
export function requireOneOf<T extends string>(
	v: unknown,
	allowed: readonly T[],
	field: string,
	op: string,
): T {
	const s = str(v).trim();
	if (!allowed.includes(s as T)) {
		throw new Error(`${op}: ${field} must be one of ${allowed.join(", ")} (got ${JSON.stringify(v)})`);
	}
	return s as T;
}

/** An RGB colour in the 0..1 range the chroma-key shader samples. */
export interface NormalizedRgb {
	r: number;
	g: number;
	b: number;
}

/**
 * Read a key colour from `#rrggbb`, `{r,g,b}` in 0..1, or `{r,g,b}` in 0..255.
 *
 * The two object scales are told apart by whether any channel exceeds 1. That's
 * ambiguous for exactly one colour — `{r:1,g:1,b:1}`, which is white either way —
 * and unambiguous everywhere else, so it beats making the caller declare a scale
 * they'll get wrong. Feeding an unscaled 255 to the shader keys nothing at all.
 */
export function parseKeyColor(value: unknown): NormalizedRgb {
	if (typeof value === "string") {
		const hex = value.trim().replace(/^#/, "");
		if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
			// 3-digit hex and colour names are refused rather than half-parsed: a
			// silently wrong key colour looks like the tool did nothing.
			throw new Error(`keyColor "${value}" is not a 6-digit hex colour`);
		}
		return {
			r: Number.parseInt(hex.slice(0, 2), 16) / 255,
			g: Number.parseInt(hex.slice(2, 4), 16) / 255,
			b: Number.parseInt(hex.slice(4, 6), 16) / 255,
		};
	}
	if (typeof value === "object" && value !== null) {
		const c = value as Record<string, unknown>;
		// Defaults describe a green screen, the overwhelmingly common case, so a
		// partial `{ r: 0, b: 0 }` still lands somewhere sensible.
		const r = num(c.r, 0);
		const g = num(c.g, 1);
		const b = num(c.b, 0);
		const scale = r > 1 || g > 1 || b > 1 ? 255 : 1;
		return { r: r / scale, g: g / scale, b: b / scale };
	}
	throw new Error("keyColor must be a hex string or an { r, g, b } object");
}

/** Clamp to a range, substituting `fallback` for anything non-numeric. */
function ranged(v: unknown, lo: number, hi: number, fallback: number): number {
	return Math.max(lo, Math.min(hi, num(v, fallback)));
}

/** One `{ r, g, b }` wheel offset, each channel -1..1 and neutral at 0. */
function wheel(v: unknown): { r: number; g: number; b: number } {
	const c = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
	return {
		r: ranged(c.r, -1, 1, 0),
		g: ranged(c.g, -1, 1, 0),
		b: ranged(c.b, -1, 1, 0),
	};
}

/**
 * Fill a partial lift/gamma/gain grade out to a complete one.
 *
 * The grading shader takes every field as a uniform, so a missing one arrives as
 * NaN and every pixel it touches comes out black — a caller who passed only
 * `shadows` would get a black frame rather than a warmer shadow. Absent fields
 * therefore become their neutral values, which is what "I didn't mention it" means.
 */
export function normalizeColorWheels(value: unknown): {
	shadows: { r: number; g: number; b: number };
	midtones: { r: number; g: number; b: number };
	highlights: { r: number; g: number; b: number };
	shadowsLift: number;
	midtonesGamma: number;
	highlightsGain: number;
} {
	if (typeof value !== "object" || value === null) {
		throw new Error("colorWheels must be an object");
	}
	const v = value as Record<string, unknown>;
	return {
		shadows: wheel(v.shadows),
		midtones: wheel(v.midtones),
		highlights: wheel(v.highlights),
		shadowsLift: ranged(v.shadowsLift, -1, 1, 0),
		// Gamma is a divisor, so 1 is neutral and 0 would be a division by zero.
		midtonesGamma: ranged(v.midtonesGamma, 0.1, 4, 1),
		highlightsGain: ranged(v.highlightsGain, 0, 4, 1),
	};
}

/** The identity curve: input passes through untouched. */
function identityCurve(): Array<{ x: number; y: number }> {
	return [
		{ x: 0, y: 0 },
		{ x: 1, y: 1 },
	];
}

/**
 * Fill a partial curves grade out to all four channels.
 *
 * A channel the caller didn't mention becomes the identity curve. An omitted one
 * would otherwise reach `buildCurveLUT` as undefined and throw mid-render, after
 * the earlier grading stages had already been applied.
 */
export function normalizeCurves(value: unknown): {
	rgb: Array<{ x: number; y: number }>;
	red: Array<{ x: number; y: number }>;
	green: Array<{ x: number; y: number }>;
	blue: Array<{ x: number; y: number }>;
} {
	if (typeof value !== "object" || value === null) {
		throw new Error("curves must be an object");
	}
	const v = value as Record<string, unknown>;

	const channel = (name: string): Array<{ x: number; y: number }> => {
		const points = v[name];
		if (points === undefined) return identityCurve();
		if (!Array.isArray(points)) {
			throw new Error(`curves.${name} must be an array of { x, y } points in 0..1`);
		}
		// One point can't define a mapping, and zero is the same as saying nothing.
		if (points.length < 2) return identityCurve();
		return points.map((p, i) => {
			const point = (typeof p === "object" && p !== null ? p : {}) as Record<string, unknown>;
			if (typeof point.x !== "number" || typeof point.y !== "number") {
				throw new Error(`curves.${name}[${i}] must be { x, y } numbers in 0..1`);
			}
			return { x: clamp01(point.x, 0), y: clamp01(point.y, 0) };
		});
	};

	return {
		rgb: channel("rgb"),
		red: channel("red"),
		green: channel("green"),
		blue: channel("blue"),
	};
}

/**
 * Number of hue ranges the HSL stage divides the wheel into.
 *
 * Both the shader (`uniform float u_hue[8]`) and the CPU fallback index by
 * `floor(hue * 8)`, so an array of any other length reads past its end.
 */
const HSL_RANGES = 8;

/**
 * Fill a partial per-hue HSL grade out to all eight ranges.
 *
 * A short array is the trap here: the shader declares fixed-length uniforms and
 * the CPU path indexes straight into it, so five entries means three ranges read
 * `undefined`, and NaN through `hslToRgb` renders black.
 */
export function normalizeHsl(value: unknown): {
	hue: number[];
	saturation: number[];
	luminance: number[];
} {
	if (typeof value !== "object" || value === null) {
		throw new Error("hsl must be an object");
	}
	const v = value as Record<string, unknown>;

	const band = (name: string, lo: number, hi: number): number[] => {
		const raw = v[name];
		if (raw === undefined) return new Array(HSL_RANGES).fill(0);
		if (!Array.isArray(raw)) {
			throw new Error(`hsl.${name} must be an array of ${HSL_RANGES} numbers`);
		}
		// Padded rather than rejected: the ranges run red→magenta in a fixed order,
		// so a caller adjusting only the first few is expressing a real intent.
		return Array.from({ length: HSL_RANGES }, (_, i) => ranged(raw[i], lo, hi, 0));
	};

	return {
		hue: band("hue", -180, 180),
		saturation: band("saturation", -1, 1),
		luminance: band("luminance", -1, 1),
	};
}

/**
 * Read a mask path: `{ x, y }` points in 0..1 canvas fractions.
 *
 * Fractions rather than pixels so a mask keeps its position when the canvas is
 * resized. Coordinates are clamped into frame — a point outside it isn't
 * necessarily a mistake, since a shape can legitimately run off the edge, and
 * clamping keeps the polygon closed where rasterizing off-frame would not.
 */
export function parseMaskPoints(value: unknown): Array<{ x: number; y: number }> {
	if (!Array.isArray(value)) {
		throw new Error("points must be an array of { x, y } in 0..1 canvas fractions");
	}
	return value.map((p, i) => {
		const point = p as Record<string, unknown>;
		if (typeof point?.x !== "number" || typeof point?.y !== "number") {
			// Indexed, because a 40-point freehand path with one bad entry is
			// otherwise a needle in a haystack for the caller.
			throw new Error(`points[${i}] must be { x, y } numbers`);
		}
		return { x: clamp01(point.x, 0), y: clamp01(point.y, 0) };
	});
}

/** The units `editor_set_keyframes` can be told its positions are in. */
export const POSITION_UNITS = ["px", "fraction"] as const;
export type PositionUnits = (typeof POSITION_UNITS)[number];

/**
 * A position keyframe's value as the clip stores it.
 *
 * A media clip stores pixels from the canvas centre; text and graphics store
 * 0..1 of the canvas (0.5 is the centre). A raw keyframe is written as given,
 * which is right only when the caller knew which of the two the clip uses, so a
 * caller can say what it wrote instead:
 * - "fraction": 0..1 of the canvas, as editor_add_media, editor_add_text and
 *   editor_set_motion_path take x/y;
 * - "px": pixels from the canvas centre, as the Inspector shows every clip.
 *
 * `size` is the canvas width for position.x and its height for position.y.
 * Without `units` the value is returned unchanged, as it always was.
 */
export function toStoredPosition(
	kind: string,
	value: number,
	size: number,
	units?: PositionUnits,
): number {
	if (!units) return value;
	const pixels = kind === "media";
	if (units === "fraction") return pixels ? (value - 0.5) * size : value;
	return pixels ? value : value / size + 0.5;
}
