/**
 * The looks of `editor_set_effects` in plain words, and the filters each comes to: "a bit brighter", "less blur", "no
 * black and white". They go on from what the clip has. "A bit brighter" set a clip that stood at 20 to 10, which is
 * darker, and "take the blur off" took away its background, or every other look with it (Qwen3 4B, 2026-12-31).
 *
 * Pure. edit-words.ts knows the words for them, plain-steps.ts makes the calls. Ranges: docs/mcp/template-authoring.md.
 */

export interface Filter {
	type: string;
	params: Record<string, unknown>;
	enabled?: boolean;
}

/** The filters of each look, for "a little", as such, and "a lot". */
const FILTERS: Readonly<Record<string, readonly [Filter | Filter[], Filter | Filter[], Filter | Filter[]]>> = {
	"black and white": [filter("saturation", "value", 0), filter("saturation", "value", 0), filter("saturation", "value", 0)],
	blur: [filter("blur", "radius", 4), filter("blur", "radius", 10), filter("blur", "radius", 25)],
	brighter: [filter("brightness", "value", 10), filter("brightness", "value", 20), filter("brightness", "value", 40)],
	darker: [filter("brightness", "value", -10), filter("brightness", "value", -20), filter("brightness", "value", -40)],
	"more contrast": [filter("contrast", "value", 1.15), filter("contrast", "value", 1.3), filter("contrast", "value", 1.6)],
	"less contrast": [filter("contrast", "value", 0.9), filter("contrast", "value", 0.75), filter("contrast", "value", 0.5)],
	"stronger colours": [filter("saturation", "value", 1.2), filter("saturation", "value", 1.4), filter("saturation", "value", 1.8)],
	"weaker colours": [filter("saturation", "value", 0.8), filter("saturation", "value", 0.6), filter("saturation", "value", 0.3)],
	warmer: [filter("temperature", "value", 12), filter("temperature", "value", 25), filter("temperature", "value", 50)],
	cooler: [filter("temperature", "value", -12), filter("temperature", "value", -25), filter("temperature", "value", -50)],
	sharper: [filter("sharpen", "amount", 30), filter("sharpen", "amount", 60), filter("sharpen", "amount", 120)],
	"dark edges": [filter("vignette", "amount", 20), filter("vignette", "amount", 40), filter("vignette", "amount", 70)],
	"film grain": [filter("grain", "amount", 10), filter("grain", "amount", 20), filter("grain", "amount", 45)],
	vintage: [graded(0.85, 8, 8, 12), graded(0.7, 15, 15, 25), graded(0.5, 28, 28, 45)],
	sepia: [graded(0.5, 25), graded(0.3, 45), graded(0.15, 70)],
	cinematic: [graded(0.95, -4, 0, 12, 1.08), graded(0.88, -8, 5, 25, 1.18), graded(0.75, -15, 10, 45, 1.35)],
};
/** Several at once: how strong the colours are, how warm, then grain, dark edges and contrast. */
function graded(saturation: number, temperature: number, grain = 0, vignette = 0, contrast = 1): Filter[] {
	return [
		filter("saturation", "value", saturation),
		filter("temperature", "value", temperature),
		...(grain ? [filter("grain", "amount", grain)] : []),
		...(vignette ? [filter("vignette", "amount", vignette)] : []),
		...(contrast === 1 ? [] : [filter("contrast", "value", contrast)]),
	];
}
function filter(type: string, name: string, value: number): Filter {
	return { type, params: { [name]: value } };
}

export const LOOK_NAMES = Object.keys(FILTERS);
export const STRENGTHS = ["a little", "normal", "a lot"];

/** Where each filter does nothing, and its two ends. Those that do nothing at 1 are multiplied, the others added to. */
const RANGES: Readonly<Record<string, readonly [nothing: number, least: number, most: number]>> = {
	brightness: [0, -100, 100],
	temperature: [0, -100, 100],
	contrast: [1, 0, 2],
	saturation: [1, 0, 2],
	blur: [0, 0, 100],
	sharpen: [0, 0, 200],
	vignette: [0, 0, 100],
	grain: [0, 0, 100],
};
/** These say "than now". "Blur it a little" does not. */
const COMPARED = new Set(["brighter", "darker", "more contrast", "less contrast", "stronger colours", "weaker colours", "warmer", "cooler", "sharper"]);
/** Less of a look that has no opposite, and what comes closest for a clip that has none of it. */
const LESS: Readonly<Record<string, readonly [of: string, closest?: (strength: number) => Filter[]]>> = {
	"less blur": ["blur", (strength) => filtersOf("sharper", strength)],
	"less sharp": ["sharper", () => filtersOf("blur", 0)],
	"lighter edges": ["dark edges"],
	"less film grain": ["film grain"],
};
const LEFT_OF_IT = [0.75, 0.5, 0.25];

function filtersOf(look: string, strength: number): Filter[] {
	return [FILTERS[look]?.[strength] ?? []].flat();
}
/** The effects that a look is made of. */
export const typesOf = (look: string): string[] => filtersOf(look, 1).map(({ type }) => type);
const itsValue = ({ params }: Filter): [name: string, value: number] => Object.entries(params)[0] as [string, number];

/** One filter, from what the clip has of it, in the direction of the look. Null: it comes to nothing. */
function onward(wanted: Filter, there: Filter | undefined): Filter | null {
	const [name, step] = itsValue(wanted);
	const now = there?.params?.[name];
	if (!there || typeof now !== "number") return wanted;
	const [nothing, least, most] = RANGES[wanted.type];
	// Of a clip without colour, or without contrast, nothing can be multiplied.
	const from = nothing && !now && step > nothing ? nothing : now;
	const value = Math.round(Math.min(most, Math.max(least, nothing ? from * step : from + step)) * 100) / 100;
	return value === nothing ? null : { ...wanted, params: { ...there.params, [name]: value } };
}

/**
 * The filters of a clip with that look on it. The chain is replaced as a whole: what the clip has of other kinds stays.
 * `more`: they said "more", also of a look that compares with nothing. Null: there is no such look.
 */
export function withLook(look: string, strength: number, has: readonly Filter[], more = false): Filter[] | null {
	if (look === "no effects") return [];
	const without = (filters: readonly Filter[]) => has.filter(({ type }) => !filters.some((one) => one.type === type));
	const gone = look.startsWith("no ") ? filtersOf(look.slice("no ".length), 1) : [];
	if (gone.length) return without(gone);
	const there = (type: string) => has.find((one) => one.type === type && one.enabled !== false);
	// Of a clip that is blurred the blur goes first: sharpened beside it, it stayed as blurred as it was.
	const [of, closest] = LESS[look === "sharper" && there("blur") ? "less blur" : look] ?? [];
	if (of) {
		const [{ type, params }] = filtersOf(of, 1);
		const name = Object.keys(params)[0];
		const one = there(type);
		const now = one?.params[name];
		if (one && typeof now === "number") return has.map((other) => (other === one ? { ...one, params: { ...one.params, [name]: Math.round(now * LEFT_OF_IT[strength]) } } : other));
		const instead = closest?.(strength) ?? [];
		return [...without(instead), ...instead];
	}
	const wanted = filtersOf(look, strength);
	if (!wanted.length) return null;
	return [...without(wanted), ...wanted.flatMap((one) => (more || COMPARED.has(look) ? (onward(one, there(one.type)) ?? []) : one))];
}
