/**
 * Plain colours by their names in the languages the app speaks, for a question that asks for a hex value: Qwen3 4B wrote
 * cyan for 青 (2026-12-30). English ones it knows. Beside a shade ("dark blue", "水色") nothing is said.
 *
 * Pure.
 */

import { said } from "./phrasing";
import { plain } from "./translate-request";

const COLOURS: ReadonlyArray<[string, RegExp]> = [
	["#ff0000", /\b(?:roj[oa]s?|rouges?|ross[oaie]|vermelh[oa]s?)\b|लाल|赤|红|紅/],
	["#0000ff", /\b(?:azul(?:es)?|bleue?s?|blu|azuis)\b|नील|青|蓝|藍/],
	["#00a000", /\b(?:verdes?|verte?s?|verdi)\b|हर[ाीे]|緑|绿|綠/],
	["#ffff00", /\b(?:amarill[oa]s?|jaunes?|giall[oaie]|amarel[oa]s?)\b|पील|黄|黃/],
	["#ffa500", /\b(?:naranjas?|oranges?|arancion[ei]|laranjas?)\b|नारंगी|オレンジ|橙/],
	["#800080", /\b(?:morad[oa]s?|violet(?:te)?s?|viola|rox[oa]s?)\b|बैंगनी|紫/],
	["#ff69b4", /\b(?:rosas?|roses?)\b|गुलाबी|ピンク|粉色|粉红|粉紅/],
	["#000000", /\b(?:negr[oa]s?|noire?s?|ner[oaie]|pret[oa]s?)\b|काल[ाीे]|黒|黑/],
	["#ffffff", /\b(?:blanc[oa]s?|blanc(?:he)?s?|bianc(?:o|a|hi|he)|branc[oa]s?)\b|सफेद|सफ़ेद|白/],
];
const SHADE = /\b(?:clar[oa]s?|oscur[oa]s?|claire?s?|foncee?s?|pale|chiar[oaie]|scur[oaie]|escur[oa]s?|marinho|marino|marine|ciel|cielo|celeste|pastel)\b|हल्क|गहर|薄|濃|淡|浅|深|暗|明る|水色|紺|亮/;

const IN_ENGLISH: ReadonlyArray<[string, RegExp]> = [
	["#ff0000", /\bred\b/], ["#0000ff", /\bblue\b/], ["#00a000", /\bgreen\b/], ["#ffff00", /\byellow\b/], ["#ffa500", /\borange\b/],
	["#800080", /\b(?:purple|violet)\b/], ["#ff69b4", /\bpink\b/], ["#000000", /\bblack\b/], ["#ffffff", /\bwhite\b/],
];
const AN_ENGLISH_SHADE = /\b(?:light|dark|bright|pale|deep|neon|navy|sky|baby|hot|off|lime|olive|teal|gold\w*|gr[ae]y|silver|brown|beige)\b/;
/** Any of them, for a pattern that goes on. */
export const COLOUR_WORDS = [...COLOURS, ...IN_ENGLISH].map(([, names]) => names.source).join("|");
/** The one plain colour a message names, in any of the languages. Null: none, two of them, or a shade. */
export function theColour(request: string): string | null {
	const words = plain(said(request)).replace(/['’]/g, " ");
	if (SHADE.test(words) || AN_ENGLISH_SHADE.test(words)) return null;
	const found = new Set([...COLOURS, ...IN_ENGLISH].flatMap(([hex, names]) => (names.test(words) ? [hex] : [])));
	return found.size === 1 ? [...found][0] : null;
}

/** "Colours: 青 is #0000ff." Empty when the message names none, or a shade of one. */
export function coloursNamed(request: string): string {
	const words = plain(said(request)).replace(/['’]/g, " ");
	if (SHADE.test(words)) return "";
	const named = COLOURS.flatMap(([hex, names]) => {
		const [name] = names.exec(words) ?? [];
		return name ? [`${name} is ${hex}`] : [];
	});
	return named.length ? `Colours: ${named.join(", ")}.\n` : "";
}
