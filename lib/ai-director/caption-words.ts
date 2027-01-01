/**
 * "Add captions", "ponle subtítulos al vídeo", "字幕を付けて": what is said in the video, written on it. The model filled the
 * tool for words that one has with the titles on the screen (Qwen 3.5 4B, 2026-12-31).
 *
 * Pure.
 */

import { asksHow, asksSomething } from "./phrasing";
import { saysOnly } from "./place-words";
import { anyOf, saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";

const LATIN = [
	"(?:closed |live |auto |open )?captions|sub(?:title)?s|closed captioning|cc|(?<=(?<!\\p{L})(?:first|second|third|fourth|fifth|last|next|previous|every|each|this|that|\\d(?:st|nd|rd|th)) )(?:caption|subtitle)(?!\\p{L})|(?<=(?<!\\p{L})the )(?:caption|subtitle)(?= (?:about|with|that|which|where|saying|reading|under|over|at|from|in|on)(?!\\p{L}))|(?:caption|subtitle)(?= (?:text|font|colou?r|size|style|background|box|letters)(?!\\p{L}))",
	"subtitulos?|sub titulos?",
	"sous[- ]titres?|sous[- ]titrages?",
	"sottotitoli",
	"legendas?",
].join("|");
const OTHER = "कैप्शन|सबटाइटल|उपशीर्षक|字幕|キャプション|テロップ";
/** "Caption the video", "subtitúlalo". */
const DOES_IT = [
	"(?:auto ?)?(?:caption|subtitle)(?= (?:it|this|that|these|those|the|my|our|your|all|every|each|everything|both)(?!\\p{L}))",
	"subtitul(?:a|ar|e|ame|emos)(?:l[oa]s?)?|sous[- ]titre[rz]?(?= (?:la|le|l|les|ma|mon|cette?|ce|tout))|sottotitol(?:a|are|ami)(?:l[oaie])?|legend(?:e|ar)|legenda(?= (?:o|os|esse|este|meu) )",
].join("|");
const CAPTIONS = anyOf(LATIN, DOES_IT, OTHER);
/** The captions by their name: "the captions", not "caption it". */
export const CAPTIONS_NAMED = anyOf(LATIN, OTHER);
const QUOTED = /["“”«»„「」『』]/;
/** "I want no captions". Not "there are no captions". */
const WANTS_NONE = /(?<!there (?:are|is|s) |(?:it|video) has )\bno (?:closed )?(?:captions|sub)/;

/** All else that an order for captions says, and nothing of how they look, when they are there or what they read. */
const SAYS_NO_MORE = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:${[
		LATIN,
		DOES_IT,
		"(?:of|from|for|with) (?:what (?:is|s|i m|i am|we re|they re|he s|she s) (?:being )?(?:said|saying)|what (?:i|we|they) say|the (?:audio|speech|voice|sound|dialogue|talking|spoken words))",
		"can (?:we|i) (?:have|get)|add(?: in)?|put(?: in)?|make|create|generate|get|give|turn on|switch on|enable|activate|include|insert|place|do|write|need|needs|want|wants|would|like|d|let|s|have|has|got|some|any|auto|automatic(?:ally)?|auto ?generated?|burn(?:ed)?(?: in)?|with|for|whole|entire|full|complete|throughout|i|we|(?:there (?:are|is)|(?:it|video) has) no|so people can read along",
		"anad(?:e|ir|eme|ele|eles|iera)|agreg(?:a|ar|ale|ame|ue)|pon(?:le|les|me|er|erle|ga|gale|games)?|mete(?:r|le)?|crea(?:r|me)?|gener(?:a|ar|ame|e)|haz(?:le|me)?|hacer|quiero|quisiera|necesito|activ(?:a|ar|e)|incluy?(?:e|ir|a)|insert(?:a|ar|e)|automaticos?|automaticamente|unos|algunos|todo|entero|completo|con|(?:de|con) lo que (?:digo|dice|dicen|se dice|decimos)|falta[n]?|me gustaria|tener|que tenga|para",
		"ajoute[rz]?|mets?|mettre|mettez|cree[rz]?|genere[rz]?|fai(?:s|re|tes)|je|veux|voudrais|j ai|besoin|il|me|faut|active[rz]?|insere[rz]?|inclu(?:s|re|ez)|automatiques?|automatiquement|des|y|lui|entiere?|complete?|toute?|avec|pour|au|de ce (?:qui est dit|que je dis)|manquent?",
		"aggiung(?:i|ere|ici|a)|mett(?:i|ici|ere|ete|a)|crea(?:re|mi)?|genera(?:re|mi)?|fa(?:i|re|mmi)?|vorrei|voglio|ho|bisogno|mi|servono|attiv(?:a|are)|inserisc[ia]|inserire|automatic[ihoa]*|automaticamente|dei|delle|per|intero|tutto|di quello che (?:dico|si dice|dice)|mancano",
		"adicion(?:a|ar|e)|colo(?:ca|car|que)|poe|ponha|por|bot(?:a|ar|e)|cri(?:a|e|ar)|ger(?:a|e|ar)|faz(?:er)?|faca|queria|preciso|ativ(?:a|e|ar)|insira|inserir|inclu(?:a|ir)|automaticas?|umas|inteiro|(?:do que (?:e dito|eu falo|eu digo|falo))|faltam",
		"please|now|also|just|por favor|s il (?:te|vous) plait|per favore|per piacere|ahora|maintenant|ora|adesso|agora|tambien|aussi|anche|tambem|ok(?:ay)?|hey|hi|thanks?|gracias|merci|grazie|obrigad[oa]|can you|could you",
	].join("|")})(?![\\p{L}\\p{N}])|${[
		OTHER,
		"(?:जोड|लगा|डाल|बना|कर|दे|दो|दें|चाहिए|चाहता|चाहती|हूं|हूँ|दीजिए|दीजिये|दिखा|चला)(?![\\p{L}]*(?:हटा|बदल))[\\p{M}\\p{L}]*|पूरे|पूरी|ऑटोमैटिक|ऑटो|अपने आप|कृपया|मैं|मुझे|हमें",
		"(?:を|も)?(?:付け|つけ|追加|入れ|いれ|作成|作っ|作り|生成|出し|お願い)(?:て|する|した|たい|し|ます|しま|い|の|です)*|自動(?:で|的に)?|全体|全部|話して(?:いる|る)(?:こと|内容)?|音声|しゃべって(?:いる|る)(?:こと|内容)?|言って(?:いる|る)こと|内容|ですが|ね|よ",
		"[加配打]上|[加添配打做弄要给給想]|增加|生成|自动|自動|整个|整個|整段|全部|开启|打开|開啟|需要|我|个|個|一个|识别|語音|语音|说的话|說的話|的",
	].join("|")}`,
	"gu",
);

const SAYS_WHAT = anyOf(
	"says?|saying|said|reads?|reading|with (?:the|these|this) (?:words?|text|lines?)|(?:the|this|my) (?:text|script|lyrics|transcript|srt|words)|as (?:the )?captions|as subtitles",
	"que dig(?:a|an|am)|dicen?|diciendo|dizendo|que diz(?:em)?|con (?:el|este) texto|com (?:o|este) texto|(?:el|este|o|mi|meu) (?:texto|guion|roteiro)|como (?:subtitulos|legendas)",
	"qui dis(?:e|ent)|disant|avec (?:le|ce) texte|(?:le|ce|mon) (?:texte|script)|comme sous[- ]titres",
	"che dic(?:e|a|ano|ono)|dicendo|con (?:il|questo) testo|(?:il|questo|mio) (?:testo|copione)|come sottotitoli",
	"लिख|कहे|कहता|कहती|टेक्स्ट|स्क्रिप्ट|と(?:書|いう|言)|台本|テキスト|文字|文章|写|寫|文本|文案|内容是|內容是",
);
/**
 * The tool for captions where a model picked one: with no word given for them, they are of what is said. "Add captions
 * in yellow" had the titles on the screen written a second time.
 */
export const forCaptions = (tool: string, request: string): string =>
	tool === "editor_add_captions" && !QUOTED.test(request) && !/[:：]\s*\S/.test(request) && !SAYS_WHAT.test(saidWords(request)) ? "editor_captions_from_audio" : tool;

/** Nothing is asked for but captions of what is said, for the whole video or for the clips it names. */
export const asksForCaptions = (request: string): boolean =>
	CAPTIONS.test(saidWords(request)) && !QUOTED.test(request) && !WANTS_NONE.test(saidWords(request)) && !turnedRound(request) && !asksHow(request) && !asksSomething(request) && saysOnly(request, SAYS_NO_MORE);
