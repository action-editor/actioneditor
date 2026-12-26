/**
 * Numbers written into a word: 3D, 4K, MP4, R2D2, 24h.
 *
 * Every language's rules read a number that stands alone. One with a letter against it was no number
 * to them, and the digits were left out: "3D" was said "D" (2026-12-25).
 *
 * Pure. No lookbehind: this runs in older Safari too.
 */

/** Letters, without the ordinal marks ª and º. */
const LETTERS = "A-Za-zÀ-ÖØ-öø-ÿ";
const STUCK = new RegExp(`[0-9${LETTERS}]*(?:[0-9][${LETTERS}]|[${LETTERS}][0-9])[0-9${LETTERS}]*`, "g");
const PARTS = new RegExp(`[0-9]+|[${LETTERS}]+`, "g");
const VOWEL = /[aeiouyà-æè-ïò-öù-ý]/i;

/** Letters beside a number that are said one by one: a single one, a short group with no vowel (mp, GPT), a formula's. */
function saidByName(letters: string): boolean {
	return letters.length === 1 || (letters.length <= 4 && !VOWEL.test(letters)) || /^[CNS]O$/.test(letters);
}

/**
 * The numbers inside words set apart from the letters. `sayLetters` writes the ones said by name so
 * that the language's rules read them so; a token `keep` matches has an ending the caller writes out.
 */
export function splitStuckDigits(text: string, sayLetters: (letters: string) => string, keep?: RegExp): string {
	return text.replace(STUCK, (token) => {
		if (keep?.test(token)) return token;
		const parts = token.match(PARTS) ?? [token];
		return parts.map((part) => (/^[0-9]/.test(part) || !saidByName(part) ? part : sayLetters(part))).join(" ");
	});
}

/** `sayLetters` from a language's names for a to z, in order. */
export function byLetterNames(aToZ: string): (letters: string) => string {
	const names = aToZ.split(", ");
	return (letters) => [...letters.toLowerCase()].map((l) => names[l.charCodeAt(0) - 97] ?? l).join(" ");
}

/** A unit: said with exactly one of it ("one hour"), and the word after any other number ("hours"). */
export type Units = Readonly<Record<string, readonly [one: string, many: string]>>;

/** `text` with the units after its numbers in full: as they are written they are no words (km), or other ones (ms). */
export function unitWords(units: Units): (text: string) => string {
	const unit = new RegExp(`\\b(\\d[\\d.,]*)\\s?(${Object.keys(units).reverse().join("|")})(?![0-9${LETTERS}])`, "gi");
	return (text) =>
		text.replace(unit, (m, n: string, written: string) => {
			// Not the Ms of "2 Ms. Smiths".
			if (written === "Ms") return m;
			const [one, many] = units[written.toLowerCase()];
			return n === "1" ? one : `${n} ${many}`;
		});
}
