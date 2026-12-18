/**
 * The template format's text-background shape (ShotStack's TextBackground, the format templates are
 * stored in): converting a CSS colour or a stored value into it. The converter uses it on export.
 *
 * Repairing an edit before it is sent to ShotStack's render API is not here: that is the ShotStack
 * integration's (integrations/shotstack/normalize.ts).
 *
 * Browser-safe (no Node-only APIs): the converter that imports `toTextBackground` runs on both
 * client and server.
 */

/** ShotStack TextBackground object (text / rich-text / caption / rich-caption). */
export interface TextBackground {
	color?: string;
	opacity?: number;
	padding?: number;
	borderRadius?: number;
	wrap?: boolean;
}

function clamp255(n: number): number {
	return Math.max(0, Math.min(255, Math.round(n)));
}

function clamp01(n: number): number {
	return Math.max(0, Math.min(1, n));
}

function toHex2(n: number): string {
	return clamp255(n).toString(16).padStart(2, "0");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Parse a CSS color string into `{ color: "#rrggbb", opacity }`. Supports
 * hex (#rgb/#rgba/#rrggbb/#rrggbbaa), rgb()/rgba(), and the keyword
 * `transparent`. Unrecognized values are passed through as the color with
 * full opacity so we never lose data.
 */
export function parseCssColorToHexOpacity(input: string): { color: string; opacity: number } {
	const s = input.trim().toLowerCase();
	if (s === "transparent") return { color: "#000000", opacity: 0 };

	const rgbaMatch = s.match(/^rgba?\(([^)]+)\)$/);
	if (rgbaMatch) {
		const parts = rgbaMatch[1].split(",").map((p) => p.trim());
		const r = Number(parts[0]);
		const g = Number(parts[1]);
		const b = Number(parts[2]);
		const a = parts.length > 3 ? Number(parts[3]) : 1;
		if ([r, g, b].every((n) => Number.isFinite(n))) {
			return {
				color: `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`,
				opacity: Number.isFinite(a) ? clamp01(a) : 1,
			};
		}
	}

	const hexMatch = s.match(/^#([0-9a-f]{3,8})$/);
	if (hexMatch) {
		let hex = hexMatch[1];
		let opacity = 1;
		if (hex.length === 3) {
			hex = hex.split("").map((c) => c + c).join("");
		} else if (hex.length === 4) {
			const expanded = hex.split("").map((c) => c + c);
			opacity = clamp01(parseInt(expanded[3], 16) / 255);
			hex = expanded.slice(0, 3).join("");
		} else if (hex.length === 8) {
			opacity = clamp01(parseInt(hex.slice(6, 8), 16) / 255);
			hex = hex.slice(0, 6);
		} else if (hex.length === 6) {
			// already rgb
		} else {
			return { color: input, opacity: 1 };
		}
		return { color: `#${hex}`, opacity };
	}

	return { color: input, opacity: 1 };
}

/**
 * Convert a background value (string or already-object) into a ShotStack
 * TextBackground object. Returns `undefined` when fully transparent so the
 * caller can omit the `background` property entirely.
 */
export function toTextBackground(input: unknown): TextBackground | undefined {
	if (input == null) return undefined;
	if (isPlainObject(input)) {
		// Already object form — assume valid; strip nothing.
		return input as TextBackground;
	}
	if (typeof input === "string") {
		const trimmed = input.trim();
		if (!trimmed) return undefined;
		const { color, opacity } = parseCssColorToHexOpacity(trimmed);
		if (opacity === 0) return undefined; // fully transparent → omit
		return opacity < 1 ? { color, opacity } : { color };
	}
	return undefined;
}
