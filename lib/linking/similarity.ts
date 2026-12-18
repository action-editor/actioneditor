/**
 * linking/similarity.ts: how alike two things are, as one number.
 *
 * One cosine for every vector in the app (faces, looks, sentence meanings,
 * card vectors). There were three copies that differed only in the last
 * decimal place and in what they called a zero vector. No server imports.
 */

/**
 * Cosine of two vectors, -1..1. 0 when either is missing, empty, all zeros,
 * or they differ in length.
 */
export function cosine(a: ArrayLike<number> | null | undefined, b: ArrayLike<number> | null | undefined): number {
	if (!a?.length || !b?.length || a.length !== b.length) return 0;
	let na = 0;
	let nb = 0;
	let dot = 0;
	for (let i = 0; i < a.length; i++) {
		na += a[i] * a[i];
		nb += b[i] * b[i];
		dot += a[i] * b[i];
	}
	const d = Math.sqrt(na) * Math.sqrt(nb);
	return d < 1e-12 ? 0 : dot / d;
}

/** Share of the two sets' members that both hold, 0..1; 0 when both are empty. */
export function jaccard<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): number {
	if (a.size === 0 && b.size === 0) return 0;
	let shared = 0;
	for (const item of a) if (b.has(item)) shared++;
	return shared / (a.size + b.size - shared);
}
