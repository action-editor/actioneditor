/**
 * "Remove the logo from the last clip", "take the watermark off", with nothing on the timeline that could be it: it is
 * part of the footage, and no tool of the editor takes it out. A model in the browser removed the clip's background for
 * the first and let the clip fade out for the second, and told both as done (Qwen3 4B, 2026-12-31).
 *
 * Pure. agent-loop.ts says so instead of asking for a tool.
 */

import { goesInOtherScripts, TAKE, TAKE_AROUND } from "./take-words";
import { A_TEXT } from "./text-or-clip";
import { saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";

const LATIN = [
	"water ?-?marks?|logos?|stickers?|emojis?|(?:time|date) ?-?stamps?|(?:person|people|man|woman|men|women|guy|girl|boy|kid|passers? ?-?by|cars?|reflections?|glare)",
	"marcas? de agua|logotipos?|pegatinas?|personas?|gente|hombres?|mujer(?:es)?|coches?|reflejos? de",
	"filigranes?|autocollants?|personnes?|gens|hommes?|femmes?|voitures?|reflets?",
	"filigran[ae]|adesiv[oi]|person[ae]|uom(?:o|ini)|donn[ae]|macchin[ae]",
	"marcas? d ?agua|logomarcas?|adesivos?|figurinhas?|pessoas?|homens?|mulher(?:es)?|carros?",
].join("|");
const OTHERS = "वॉटरमार्क|वाटरमार्क|लोगो|स्टिकर|इमोजी|आदमी|औरत|लोगों|व्यक्ति|ロゴ|透かし|ウォーターマーク|ステッカー|スタンプ|絵文字|人物|通行人|男性|女性|水印|标志|標誌|徽标|徽標|logo|贴纸|貼紙|表情|路人|行人|人物";
const THE = "(?:(?:the|that|this|those|these|its|my|any|all|el|la|los|las|ese|esa|le|les|l|ce|cette|il|lo|i|gli|o|a|os|as|esse|essa|of|de|big|small|tiny|ugly|white|black|little|old|annoying|channel|tv|station|company|brand|burned ?-?in) )*";
/** "Delete the logo clip" is about a clip. */
const NO_NOUN = "(?! (?:clips?|clipes?|videos?|scenes?|shots?|photos?|pictures?|images?|parts?|titles?|texts?|animations?|tracks?|effects?)(?![\\p{L}\\p{N}]))";
const GOES = [
	new RegExp(`(?<![\\p{L}\\p{N}])(?:${TAKE}|erase|hide) ${THE}(?:${LATIN})(?![\\p{L}\\p{N}])${NO_NOUN}`, "u"),
	new RegExp(`(?<![\\p{L}\\p{N}])(?:${TAKE_AROUND[0]}) ${THE}(?:${LATIN}) (?:${TAKE_AROUND[1]})(?![\\p{L}\\p{N}])`, "u"),
	...goesInOtherScripts(OTHERS),
];

interface Row {
	id?: string;
	kind?: string;
	on?: string;
	start?: number;
	duration?: number;
}

/** Whether what is to go can only be in the footage: the timeline has no drawing, and no clip that lies over another. */
export function isInThePicture(request: string, clips: readonly Row[]): boolean {
	const words = saidWords(request);
	if (!GOES.some((goes) => goes.test(words)) || A_TEXT.test(words) || turnedRound(request)) return false;
	const seen = clips.filter(({ kind, on }) => kind !== "text" && kind !== "caption" && on !== "audio");
	const end = ({ start = 0, duration = 0 }: Row) => start + duration;
	return seen.length > 0 && seen.every(({ kind }) => kind === "media") && !seen.some((one, i) => seen.some((other, j) => j > i && (one.start ?? 0) < end(other) - 0.05 && (other.start ?? 0) < end(one) - 0.05));
}
