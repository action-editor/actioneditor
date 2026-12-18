/** A1 address helpers for the local spreadsheet engine. */

const COL_RADIX = 26;

export function colIndexToLetters(index: number): string {
	if (index < 0) return "A";
	let n = index + 1;
	let s = "";
	while (n > 0) {
		const rem = (n - 1) % COL_RADIX;
		s = String.fromCharCode(65 + rem) + s;
		n = Math.floor((n - 1) / COL_RADIX);
	}
	return s;
}

export function lettersToColIndex(letters: string): number {
	const up = letters.toUpperCase();
	let n = 0;
	for (let i = 0; i < up.length; i++) {
		const code = up.charCodeAt(i);
		if (code < 65 || code > 90) return -1;
		n = n * COL_RADIX + (code - 64);
	}
	return n - 1;
}

export function toA1(row: number, col: number): string {
	return `${colIndexToLetters(col)}${row + 1}`;
}

export function parseA1(ref: string): { row: number; col: number } | null {
	const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim());
	if (!m) return null;
	const col = lettersToColIndex(m[1]);
	const row = Number(m[2]) - 1;
	if (col < 0 || row < 0 || !Number.isFinite(row)) return null;
	return { row, col };
}

export function parseA1Range(
	ref: string,
): { r0: number; c0: number; r1: number; c1: number } | null {
	const parts = ref.split(":");
	if (parts.length === 1) {
		const one = parseA1(parts[0]);
		if (!one) return null;
		return { r0: one.row, c0: one.col, r1: one.row, c1: one.col };
	}
	if (parts.length !== 2) return null;
	const a = parseA1(parts[0]);
	const b = parseA1(parts[1]);
	if (!a || !b) return null;
	return {
		r0: Math.min(a.row, b.row),
		c0: Math.min(a.col, b.col),
		r1: Math.max(a.row, b.row),
		c1: Math.max(a.col, b.col),
	};
}

export function* iterateRange(
	r0: number,
	c0: number,
	r1: number,
	c1: number,
): Generator<{ row: number; col: number; a1: string }> {
	for (let r = r0; r <= r1; r++) {
		for (let c = c0; c <= c1; c++) {
			yield { row: r, col: c, a1: toA1(r, c) };
		}
	}
}
