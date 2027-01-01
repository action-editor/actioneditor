/**
 * "Don't mute the last clip", "mirror the last clip but not the first", "undo the cut", "delete the title. No, the first
 * clip", "why is the clip mirrored": words that turn an order round, or make it something else than an order.
 *
 * What the words of a message settle without a model (plain-steps.ts, place-words.ts, title-words.ts, present-values.ts)
 * was looked for in the middle of them, and all of these did what they speak of (2026-12-30). With such a word in it the
 * model reads the message.
 *
 * Pure.
 */

import { said } from "./phrasing";
import { plain } from "./translate-request";

const NOT_ITS_SOUND = "(?! (?:any |its |the |su |el |le |il |o )?(?:sound|audio|sonido|son|suono|som)\\b)";
const TURNS_IT = new RegExp(
	[
		`\\b(?:${[
			// Not, never, without. "Sin sonido" is muted, and "no topo" is Portuguese for "at the top".
			// "I don't want the last clip anymore" takes it away.
			`(?:don t|dont|do not)(?! (?:want|need) (?:\\S+ ){0,3}(?:clip|video|title|text|photo|picture|logo|music|one|it|them) any ?(?:more|longer))|doesn t|does not|didn t|did not|isn t|aren t|wasn t|shouldn t|mustn t|can t|cannot|won t|not|never|neither|nor|without${NOT_ITS_SOUND}`,
			`nunca|ni|jamas|tampoco|pas|jamais|non|mai|nao|nem|(?:sin|sans|senza|sem)${NOT_ITS_SOUND}`,
			"(?:que|y|e|mejor) no|no (?:longer|more|need|lo|la|los|las|me|te|se|es|esta|quiero|hace|\\p{L}+(?:es|as)(?= (?:el|la|los|las|mi|mis|este|esta|nada)))",
			// All but one, or on a condition. French "mais" is "more" in Portuguese, Italian "ma" is "my" in French, and "mas a la derecha" Spanish.
			"except|excluding|besides|apart from|aside from|other than|instead of|rather than|unless|but|if",
			"excepto|salvo|pero|sino|menos (?:el|la|los|las|o|a|os|as)|sauf|excepte|hormis|mais (?:pas|non|le|la|les|l|ne|n|sans|garde\\w*|laisse\\w*|seulement|celui|celle)",
			"tranne|eccetto|meno (?:il|lo|la|l|i|gli|le)|ma (?:non|il|lo|la|l|i|gli|le|solo|senza|lascia|tieni|mantieni)|exceto|mas (?:o|os|as|nao|deixe|mantenha|sem|a(?! las?\\b| los\\b))",
			"si (?:el|la|los|las|es|esta|hay|le|les|l|c|on|tu|vous|il|elle)|se (?:il|lo|la|e|o|a|non|nao|c)",
			// Back again, or on second thought.
			"undo|undid|undone|revert|bring back|put back|take back|actually|wait|sorry|i mean|or rather|second thought|never ?mind|forget it|hold on|oops",
			"deshaz\\w*|deshacer|revierte|restaur(?:ar?|e[rz]?)|recupera\\w*|mejor dicho|perdon|espera|annule\\w*|retabli\\w*|en fait|pardon|attends|plutot",
			"annulla\\w*|ripristina\\w*|anzi|scusa|aspetta|desfa[cz]\\w*|alias|desculp\\w*|na verdade",
			// Told or asked, not ordered.
			"why|already|should (?:i|we)|do you think|what if|maybe|perhaps|(?:i|we) (?:(?:ve|have|had|just|also|only) )*(?:(?:un)?muted|silenced|deleted|removed|mirrored|flipped|duplicated|trimmed|moved|added|changed|made|turned)|por que|pourquoi|perche|quiza|tal vez|peut etre|forse|talvez|(?:ai|as|avez|a|est|ont) deja|ya (?:he|has|ha|esta)|gia|ja",
		].join("|")})\\b`,
		"(?:^|[.,;:!?]\\s*)no\\b(?! ?\\d)",
		// "मत हटाओ", "नहीं", "के बिना", "छोड़कर", "वापस", "क्यों".
		"(?<![\\p{L}\\p{M}])(?:मत|नही|नहीं|न|ना|बिना|छोडकर|अलावा|सिवा\\S*|लेकिन|मगर|वापस|पूर्ववत|रुको|क्यो|क्यों|अगर|शायद|पहले ही)(?![\\p{L}\\p{M}])",
		// "しないで", "以外", "元に戻して", "やっぱり", "なぜ". Not "音をなくして".
		"ない|ません|[せらかさたばわ]ず|以外|(?<!取り)除い|元に戻|取り消|やっぱり|待って|ごめん|なぜ|どうして|けど|もし",
		// "不要", "别", "除了", "撤销", "为什么". Not "不透明度", "特别".
		"不(?!透明)|(?<!特)[别別](?![のな的])|勿|[没沒]有?|除了|除外|以外|但是?|撤[销銷]|恢[复復]|[还還]原|算了|等等|其[实實]|[为為]什[么麼]|已[经經]|如果|要是",
	].join("|"),
	"u",
);

/** "But leave the gap" says what comes after the order (closing-up.ts), and turns nothing round. */
const LEAVES_THE_GAP =
	/[\s,;]*\b(?:(?:but|and|pero|y|mais|et|ma|mas|e) )?(?:leave|leaving|keep|keeping|deja\w*|manten\w*|laiss\w*|garde\w*|lascia\w*|deix\w*) (?:(?:the|a|its?|el|un|le|il|lo|uno|o|um) )?(?:gap|hole|hueco|espacio vacio|trou|vide|buco|spazio vuoto|buraco|espaco vazio)\b/g;
const inPlainLetters = (request: string) => plain(said(request)).replace(/['’]/g, " ").replace(LEAVES_THE_GAP, "");

/** The message, or one order of it, holds such a word outside of quotes. */
export const turnedRound = (request: string): boolean => TURNS_IT.test(inPlainLetters(request));

const BUT = new RegExp(
	`[\\s,;]*(?:\\b(?:${[
		"but|except|excluding|besides|apart from|aside from|other than",
		"pero|excepto|salvo|sauf|excepte|hormis|mais (?:pas|non|le|la|les|l|ne|n|sans|garde\\w*|laisse\\w*)|tranne|eccetto|ma (?:non|il|lo|la|l|i|gli|le|solo|senza|lascia|tieni|mantieni)|exceto|mas (?:nao|o|os|as|deixe|mantenha|a(?! las?\\b| los\\b))",
	].join("|")})\\b|(?:लेकिन|मगर)(?![\\p{L}\\p{M}])|但是?|不过|不過|けど|でも).*$`,
	"u",
);
/** "Mute the first clip" of "Mute the first clip but not the second", in plain letters. */
export const withoutBut = (request: string): string => inPlainLetters(request).replace(BUT, "");
/** What is to be done: null where that is turned round itself, "Don't mute the last clip". */
export function whatToDo(request: string): string | null {
	const order = withoutBut(request);
	return TURNS_IT.test(order) ? null : order;
}
