/**
 * The seed of a generation: the number the model draws its starting noise from. The same seed with
 * the same prompt, size and model draws the same picture; a new one draws a new picture.
 *
 * A person, an MCP caller or the AI chat may give one; blank (or 0, or the -1 some tools use) means
 * a new random one each time. A batch counts up from its first: N, N+1, N+2…
 */

/** The largest seed every runner takes: 32 bits, as the Wan node and ComfyUI's samplers draw them. */
export const SEED_MAX = 0xffffffff;

export const SEED_RANGE_ERROR = `seed must be a whole number from 1 to ${SEED_MAX}. Leave it out for a new random one each time.`;

/** The seed a caller gave, or undefined for "pick one". Throws for a number too large or not a number. */
export function seedFrom(raw: unknown): number | undefined {
	if (raw === undefined || raw === null) return undefined;
	const value = typeof raw === "string" ? raw.trim() : raw;
	if (value === "") return undefined;
	const n = typeof value === "number" || typeof value === "string" ? Number(value) : Number.NaN;
	if (!Number.isFinite(n) || n > SEED_MAX) throw new Error(SEED_RANGE_ERROR);
	const whole = Math.floor(n);
	return whole > 0 ? whole : undefined;
}

/** A new seed, 1 to SEED_MAX. */
export function randomSeed(random: () => number = Math.random): number {
	return 1 + Math.floor(random() * SEED_MAX);
}

/** The seed of picture `index` (from 0) in a batch that starts at `first`. Past the end it starts over at 1. */
export function seedAt(first: number, index: number): number {
	return ((first - 1 + index) % SEED_MAX) + 1;
}

/** What a seed box holds: blank is random, a whole number 1 to SEED_MAX is that seed, anything else is wrong. */
export function seedFromText(text: string): { seed?: number; wrong: boolean } {
	const trimmed = text.trim();
	if (!trimmed) return { wrong: false };
	const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	return n >= 1 && n <= SEED_MAX ? { seed: n, wrong: false } : { wrong: true };
}
