/**
 * lib/mcp/compact.ts — Trim a read result to what a model needs to decide.
 *
 * A pipeline's generation settings carry every Merge Data row; a template's
 * edit carries every keyframe. Returned whole, one read costs more tokens than
 * a skill. Read tools default to this trim and take `verbose: true` for the
 * full object. Trimmed arrays and strings say how much was left out, so the
 * model knows to ask for `verbose` when it needs the rest.
 */

export interface CompactOptions {
	/** Array items kept (default 5). */
	maxItems?: number;
	/** String length kept (default 400). */
	maxString?: number;
	/** Nesting depth kept (default 6). */
	maxDepth?: number;
}

export function compactValue<T>(value: T, opts: CompactOptions = {}): T {
	const maxItems = opts.maxItems ?? 5;
	const maxString = opts.maxString ?? 400;
	const maxDepth = opts.maxDepth ?? 6;
	const walk = (v: unknown, depth: number): unknown => {
		if (typeof v === "string") {
			return v.length > maxString
				? `${v.slice(0, maxString)}… (${v.length - maxString} more chars; pass verbose:true)`
				: v;
		}
		if (!v || typeof v !== "object") return v;
		if (depth >= maxDepth) {
			return Array.isArray(v) ? `[${v.length} items; pass verbose:true]` : "{…; pass verbose:true}";
		}
		if (Array.isArray(v)) {
			const kept = v.slice(0, maxItems).map((x) => walk(x, depth + 1));
			if (v.length > maxItems) kept.push(`… ${v.length - maxItems} more items (${v.length} total; pass verbose:true)`);
			return kept;
		}
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, depth + 1);
		return out;
	};
	return walk(value, 0) as T;
}

/** True when the caller asked for the untrimmed result. */
export function wantsVerbose(args: Record<string, unknown>): boolean {
	return args.verbose === true || args.verbose === "true";
}

/** The `verbose` property every read tool that trims should declare. */
export const VERBOSE_PROP = {
	verbose: {
		type: "boolean",
		description:
			"Return the full object. Default false: long arrays and strings are trimmed with a note saying how much was left out.",
		default: false,
	},
} as const;
