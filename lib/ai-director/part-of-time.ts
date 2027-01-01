/**
 * The part of the time an edit is asked for: "Mute the first 5 seconds", "black and white, but keep the last 3 seconds
 * in colour", "slow down the second half".
 *
 * A model in a browser has no field for a time, so one that is left out here is an edit of whole clips. Every word
 * beside a time has to be one that is known: "mute the video minus the first 5 seconds", "from the first 5 seconds on"
 * and "the first 5 seconds are fine, mute the rest" muted what was to be heard (2026-12-31). For any other word the
 * message is "unclear", and the person is asked from when to when.
 *
 * Pure. part-in-time.ts lays the part on the clips.
 */

import { coloursNamed } from "./colour-words";
import { said } from "./phrasing";
import { markedPlace } from "./place-words";
import { THE_REST } from "./stretch-of-time";
import { FIRST_SIGN, FIRST_WORD, LAST_SIGN, LAST_WORD, partsIn, rounded, THE, timesIn, UNSPACED, type Way } from "./times-said";
import { list, plain } from "./translate-request";

/** "The first few seconds": nobody knows how many they are. */
const SOME_SECONDS = new RegExp(
	[
		"\\b(?:(?:first|last|opening|final) (?:few|couple(?: of)?|some|several) (?:seconds?|secs?|moments?)|(?:primeros|ultimos) (?:pocos )?segundos|(?:premieres|dernieres) secondes|(?:primi|ultimi)(?: pochi)? secondi|primeiros segundos|ultimos segundos)\\b",
		"(?:शुरुआती|पहले|आखिरी) कुछ सेकंड|(?:最初|最後)の(?:数|何)秒|(?:前|最后|最後)[几幾]秒",
		// "The first 10 frames", and "the first 5", which can be clips.
		`(?:${FIRST_WORD}|${LAST_WORD}) \\d+ (?:frames?|fotogramas?|images|fotogrammi|quadros)\\b|\\b\\d+ (?:premieres|dernieres) images\\b|(?:${FIRST_SIGN}|${LAST_SIGN}) ?\\d+ ?(?:फ्रेम|フレーム|コマ|帧|幀)`,
		`(?:${FIRST_WORD}|${LAST_WORD}) \\d+[ .!]*$`,
		// "Mute a few seconds", "the boring seconds", "for a moment", "from the forty-second second on". Not "a few seconds shorter".
		"(?<![#\\d] ?)\\b(?:(?:a|the|un|una|unos|les|des|gli|i|os|uns) )?(?:(?:few|couple(?: of)?|some|several|bunch of|algunos|pocos|par de|quelques|plusieurs|alcuni|qualche|pochi|paio di|alguns|poucos) )?(?:(?:seconds|secs|secondes|secondi|segundos|minutes|mins|minutos|minuti)|(?<=qualche )(?:secondo|minuto))\\b(?! ?(?:shorter|longer|slower|faster|quicker|later|earlier|sooner|less|more|mas|menos|plus|moins|de plus|de moins|piu|meno|in piu|in meno|mais|a mais|a menos)\\b)",
		"\\b(?:for|durante|por|pendant|per) (?:just |only |solo )?(?:a|one|un|une|um) (?:(?:little |short |brief )?(?:second|sec|moment|minute|while|bit|segundo|momento|minuto|instante|rato|ratito|instant|seconde|secondo|attimo))\\b(?! ?(?:shorter|longer|slower|faster|later|earlier|mas|menos|plus|moins|piu|meno|mais))",
		"\\b[a-z]+(?:[- ](?:et )?[a-z]+)?(?:(?<=ty[- ]?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth))|(?<=tieth|dredth|teenth)|(?<=[a-z]{2}ieme)|(?<=esim[oa])) (?:second|minute|seconde|secondo|segundo|minuto)\\b",
		"(?:कुछ|कई|चंद|थोड\\S*) (?:सेकंड|सेकेंड|मिनट|देर|पल)|\\S+वें (?:सेकंड|सेकेंड|मिनट)|(?:数|何|幾)秒|しばらく|(?:ちょっと|少し)の?間|(?:几|幾|数|數)(?:秒|分钟|分鐘)|一会儿?|一會兒?|片刻",
	].join("|"),
	"u",
);
/** "Mute from 4 to 8": seconds, where no other thing has numbers. */
const NO_SECONDS = /[%$€#°:]|\b(?:volume\w*|volumen|speed|velocidad\w*|vitesse|velocita|size|font|clips?|clipes?|titles?|videos?|photos?|pictures?|images?|slides?|scenes?|shots?|scale|bright\w*|contrast\w*|satur\w*|opacity|percent|px|pt|pixels?|times|x|db|fps|hz|degrees?|levels?|ratio|frames?)\b|क्लिप|倍|音量|速度|片段|クリップ/;
const BARE_FROM_TO: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b(from|between|de|desde|entre|du|da|dal|tra|fra) (?:the |el |los |la |le |il |o )?(\d+(?:\.\d+)?) (to|until|till|and|a|hasta|y|al|e|et|ate|fino a|jusqu a) (?:the |el |los |la |le |il |o )?(\d+(?:\.\d+)?)(?![\d.]| ?\p{L}+ ?(?:clip|title))/gu, "$1 $2 s $3 $4 s"],
	[/(?<!\d)(\d+(?:\.\d+)?) से (\d+(?:\.\d+)?)(?= तक)/gu, "$1 सेकंड से $2 सेकंड"],
	[/(?<!\d)(\d+(?:\.\d+)?)から(\d+(?:\.\d+)?)(?=まで)/gu, "$1秒から$2秒"],
	[/([从從])(\d+(?:\.\d+)?)到(\d+(?:\.\d+)?)(?!\d)/gu, "$1$2秒到$3秒"],
];

const POLITELY = "please|por favor|per favore|s il (?:te|vous) plait|कृपया|प्लीज|请|請|麻烦你?|麻煩你?|お願い(?:します)?";
/** Before and behind what is asked: "Actually, …", "… if possible". "No mutes" is Spanish for "don't mute". */
const OPENS = new RegExp(
	`^[\\s,.!¡¿]*(?:(?:${POLITELY}|ok(?:ay)?|hey|hi|hello|now|then|well|so|also|and|alright|all right|vale|ahora|bueno|hola|luego|bon|maintenant|alors|bonjour|salut|puis|ora|adesso|allora|ciao|poi|agora|entao|oi|depois|हैलो|अब|じゃあ|では|次に|现在|現在|那么?|然后|然後)[ ,.!:]*(?![\\p{L}\\p{M}](?<![\\u0900-\\u097f\\u3040-\\u30ff\\u4e00-\\u9fff]))|(?:actually|no|nope|wait|sorry|great|good|nice|cool|perfect|thanks|thank you|yes|yeah|sure|hmm+|oh|um+|en realidad|espera|perdon|gracias|si|en fait|non|attends|pardon|merci|oui|anzi|aspetta|scusa|grazie|na verdade|nao|desculpa|obrigad[oa]|sim|(?:i |we )?(?:can|could|would) you|if (?:possible|you can)|नही|नहीं|いや|やっぱり|できれば|可能なら|不对?|如果可以(?:的话|的話)?|可以的话|可以的話)(?: ?[,.!:、，。]+ ?|(?<=(?:can|could|would) you|できれば|可能なら|的话|的話)(?= |[^\\x00-\\x7f])))+`,
	"u",
);
const CLOSES = new RegExp(
	`(?:[ ,.!、，。]*(?:${POLITELY}|if (?:possible|you can|you could|that s ok(?:ay)?|you don t mind)|thanks?(?: you)?|thx|for me|right now|now|instead|again|ok(?:ay)?|si es posible|si puedes|gracias|si possible|si tu peux|si vous pouvez|merci|se possibile|se puoi|grazie|se possivel|se puder|obrigad[oa]|(?:अगर )?हो सके(?: तो)?|धन्यवाद|可能(?:なら|であれば)|如果可以(?:的话|的話)?|可以(?:的话|的話|吗|嗎)|谢谢|謝謝))+[\\s.!。！]*$`,
	"u",
);

/** The times in it, without what is only said around the request. */
function timesOf(request: string) {
	const words = plain(said(request)).replace(/['’]/g, " ").replace(/\s+/g, " ").replace(OPENS, "").replace(CLOSES, "").replace(/\bpls\b|\bplz\b/g, " ");
	const named = timesIn(words);
	return named.times.length || NO_SECONDS.test(words) ? named : timesIn(BARE_FROM_TO.reduce((text, [bare, seconds]) => text.replace(bare, seconds), words));
}

const KEEP = "(?:keep(?:ing)?|leave|leaving|dej[ae]\\w*|manten\\w*|conserva\\w*|laisse[rz]?|garde[rz]?|conserve[rz]?|lascia\\w*|tieni|mantieni|deix[ea]|mantenha)";
/** "Don't touch the first 5 seconds". */
const DO_NOT = "(?:(?:(?:don t|dont|do not|never) \\p{L}+|without \\p{L}+ing)|no (?:toques|cambies|silencies|modifiques)|ne (?:touche[zr]?|change[zr]?|coupe[zr]?|modifie[zr]?) pas|sans (?:toucher|changer|modifier)|non (?:toccare|cambiare|silenziare|modificare)|senza (?:toccare|cambiare|modificare)|nao (?:toque|mexa|mude|silencie|altere)|sem (?:tocar|mexer|mudar|alterar)|sin (?:tocar|cambiar|modificar))(?: (?:a|en|aux?|nei|n[oa]s?))?";
/** "In colour", "as it is", "at normal speed": without the edit. */
const AS_IT_IS = `(?:${[
	"(?:in |with )?(?:full |normal |its |their |the )*(?:original )?colou?rs?|colou?r(?:ed|ful)|(?:just )?(?:as|like|the way|how) (?:it|they|that) ?(?:is|are|was|were)?|(?:at |in |with |on )?(?:the |its |their |a )?(?:normal|original|full|usual|regular|same)(?: (?:speed|volume|sound|colou?rs?|size|look|way))?|alone|untouched|unchanged|audible|loud|unmuted|(?:with|of) (?:the |its )?(?:sound|audio)|sharp|clear|normally",
	"(?:en|a) (?:todo )?color(?:es)?|como estan?|igual(?:es)?|normal(?:es)?|a (?:la )?velocidad normal|con (?:el |su )?(?:sonido|audio)|sin cambios|tal (?:cual|como estan?)|intactos",
	"en couleurs?|tel(?:le)?s? quel(?:le)?s?|comme (?:c est|elles? (?:sont|est)|ca)|a (?:la )?vitesse normale|avec (?:le )?son|intactes?|normale?s?|inchangee?s?",
	"a colori|(?:cosi )?com e|come (?:sono|sta|stanno)|cosi|normali?|a velocita normale|con (?:il )?(?:suono|audio)|intatti|invariati",
	"em cores|a cores|coloridos?|como (?:estao|esta)|normal|normais|(?:em|na) velocidade normal|com (?:o )?(?:som|audio)|intactos|iguais|inalterados",
].join("|")})(?![\\p{L}])`;
const ENDS = "(?=[ .!,;。！]*$)";
const SO_STAYS = "(?:そのまま|元のまま|(?:カラー|通常(?:の)?(?:速度|スピード)?|普通(?:の速さ|の速度)?|音あり)(?:のまま|で))(?:の状態)?(?:に|で)?(?:して)?(?:おいて)?(?:残して)?(?:ください|下さい|ね)?";
const NOT_CHANGED = "(?:彩色|原样|原樣|不变|不變|不动|不動|原速|正常(?:速度)?|原声|原聲|有声音?|有聲音?)(?:就好|就行)?";
const SO_IN_HINDI = "(?:रंगीन|(?:वैसे|वैसा|ऐसे|ऐसा|जैसे|जैसा) ?(?:ही|है|हैं)?|नॉर्मल|सामान्य(?: गति (?:पर|में))?|रंग में|कलर में|आवाज के साथ)(?: (?:रख|रह|छोड)\\S*)?(?: (?:दो|दें|देना|दीजिए))?";
/** Not the "e" of "mute the rest". */
const BUT_JOINS = "(?:,? ?(?<![\\p{L}\\p{M}])(?:but|and|yet|while|though|pero|y|mais|et|ma|e|mas|लेकिन|मगर|पर|और)|,)";
/** "…but keep the first 5 seconds in colour": all the rest is asked for. */
const BUT_KEEP = new RegExp(
	[
		`${BUT_JOINS}(?: (?:only|just|please))* (?:${KEEP}|${DO_NOT}) ${THE}#p(?: (?:stay|be|se queden?|restent?))?(?: ${AS_IT_IS})*${ENDS}`,
		` ${DO_NOT} ${THE}#p${ENDS}`,
		`${BUT_JOINS}? ?#p (?:को |का |के )?${SO_IN_HINDI}${ENDS}`,
		`[、。]?(?:でも|ただし|ただ)?[、]? ?#p ?(?:の?(?:部分|間|ところ))?(?:は|を|だけ(?:は)?)?${SO_STAYS}`,
		`[,，、。]? ?(?:但是?|不过|不過|并且?|同时|同時)? ?(?:让|讓|把|将|將)? ?#p ?(?:的?(?:部分|内容|內容))?(?:都)?(?:保持|保留|维持|維持)(?:为|為|成)?${NOT_CHANGED}`,
		`(?:保留|保持) ?#p ?的?${NOT_CHANGED}[,，、]?`,
	].join("|"),
	"u",
);
/** "The first 5 seconds are fine". */
const IS_GOOD = `(?:is|are|looks?|sounds?|should (?:stay|be|keep)|(?:can|must) stay|stays?|estan?|se quedan?|sont|restent?|vanno|sono|restano|estao|ficam)(?: (?:already|all|just|really|very|muy|tres|molto|muito))*(?: (?:fine|good|ok(?:ay)?|great|perfect|right|bien|perfect[oa]s?|parfaites?|bene|perfett[ie]|bem|bons|otimos|perfeitos|${AS_IT_IS}))+|(?:needs?|has|have|should (?:have|keep)|keeps?) (?:the |its |their )?(?:original |normal )?(?:sound|audio|colou?rs?|speed)|(?:${AS_IT_IS} ?)+`;
const THEN = "(?: ?[,;.]| (?:but|and|then|yet|while|pero|y|mais|et|ma|e|mas)| ?[,;.] (?:but|and|then|pero|y|mais|et|ma|e|mas))";
const THEN_THE_REST = `(?=.*(?:${THE_REST}|\\bremaining\\b))`;
/** "Keep the first 5 seconds in colour and make the rest black and white". */
const KEEP_AND_THE_REST = new RegExp(
	[
		`^(?:(?:just|only) )?(?:${KEEP}|${DO_NOT}) ${THE}#p(?: ${AS_IT_IS})*${THEN} ${THEN_THE_REST}`,
		`^${THE}#p (?:${IS_GOOD})${THEN} ${THEN_THE_REST}`,
		`^ ?#p (?:को )?(?:${SO_IN_HINDI}|ठीक (?:है|हैं)|(?:में |की )?आवाज (?:रहे|रहने दो|रखो)|(?:मत छेड\\S*|छोड(?:कर| कर|ो| दो| दें| के)?))${BUT_JOINS}? (?=.*बाकी)`,
		`^ ?#p ?(?:は|を)?(?:${SO_STAYS}|(?:残|キープ|飛ば)\\S?し?て?(?:おいて)?|(?:このままで)?(?:問題ない|大丈夫|いい|OK)(?:です|ので|から)*)[、。]? ?(?=(?:残り|あと|他|ほか|それ以外|その後|以降))`,
		`^(?:把|将|將)?(?:[只仅僅]?(?:保留|留下|保持|跳过|跳過|(?:不要|别|別)(?:动|動|碰|改)) ?#p ?(?:的?(?:${NOT_CHANGED}|声音|聲音|部分))?|(?:让|讓)?#p ?(?:的?(?:部分|内容|內容))?(?:(?:都)?(?:保留|留着|留著)(?=[,，、。;；])|(?:保持|保留|维持|維持)?(?:${NOT_CHANGED}|声音|聲音|很好|没问题|沒問題|可以|不[^，,。、;；#]{1,4}|(?:不用|不要|别|別)(?:动|動|改))))[,，、。;；]? ?(?=.*(?:其他|其它|其余|其餘|剩下|后面|後面|之后|之後|别的|別的))`,
	].join("|"),
	"u",
);
const STAYS_SO = "(?:stays?|remains?|should (?:stay|be)|se queda|reste|rimane|resta|fica)";
/** "…and leave the rest as it is": said already by the part that is named. */
const REST_STAYS = new RegExp(
	[
		`${THEN}?(?: (?:only|just|please))* (?:not ${THE_REST}|(?:${KEEP}|${DO_NOT}) (?:(?:the |its )?(?:sound|audio|colou?r|speed) (?:for|of|in) )?${THE_REST}(?: ${AS_IT_IS})*|${THE_REST}(?:(?: ${STAYS_SO})(?: ${AS_IT_IS})*|(?: ${AS_IT_IS})+| (?:${IS_GOOD})))${ENDS}`,
		`${BUT_JOINS}? ?बाकी (?:(?:सब|को|का|हिस्सा|हिस्से|वीडियो) )*(?:${SO_IN_HINDI}|ठीक (?:है|हैं)|मत छेड\\S*|(?:रहने|छोड) (?:दो|दें|देना|दीजिए))${ENDS}`,
		`[、。]? ?(?:残り|あと|他|ほか|それ以外)の?(?:部分)?(?:は|も|を)?${SO_STAYS}`,
		`[,，、]? ?(?:其他|其它|其余|其餘|剩下|后面|後面)的?(?:部分|内容|內容)?(?:都|全部)?(?:(?:保持|保留|维持|維持)?(?:${NOT_CHANGED}|(?:不要|别|別)(?:动|動|改))|保留(?=[。.!]*$))`,
	].join("|"),
	"u",
);
/** Beside a part that stays, "the rest" is all of the video, and no other clips. */
const ALL_THE_REST: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bdo resto(?: do video)?\b/gu, "de tudo"],
	[/\b(?:todo )?o resto(?: do video)?\b/gu, "tudo"],
	[/\bdel resto(?: del video)?\b/gu, "del video"],
	[/\bel resto(?: del video)?\b|\b(?:todo )?lo demas\b/gu, "todo"],
	[/\bdu reste(?: de la video)?\b/gu, "de tout"],
	[/\b(?:tout )?le reste(?: de la video)?\b/gu, "tout"],
	[/\b(?:tutto )?il resto(?: del video)?\b/gu, "tutto"],
	[new RegExp(`\\b${THE_REST}\\b`, "gu"), "everything"],
	[/बाकी(?: (?:सब|हिस्सा|हिस्से|वीडियो))?/gu, "सब"],
	[/(?:残り|あと|他|ほか|それ以外|その後|以降)の?(?:部分)?|(?:其他|其它|其余|其餘|剩下|别的|別的|(?:之)?[后後]面|之后|之後)的?(?:部分|内容|內容)?/gu, "全部"],
];
const inFull = (text: string) => ALL_THE_REST.reduce((words, [rest, everything]) => words.replace(rest, everything), text);
/** "Mute everything that comes after 5 seconds". */
const WHAT_COMES = /\b(everything |anything |all |todo |tout |tutto |tudo )?(?:(?:that|which|what|lo que|ce qui|quello che|cio che|che|o que|que) )?(?:comes|follows|plays|is|happens|viene|hay|esta|vient|est|vem|fica) (?=#p)/;
/** "…, and leave the rest as it is", alone: nothing is asked for. */
export const leavesTheRest = (order: string): boolean => {
	const told = plain(order.normalize("NFKC")).replace(/['’]/g, " ").trim();
	// "Leave the rest of the first clip as it is".
	const text = ` ${(markedPlace(told)?.text ?? told).replace(/ (?:of|del?|du|di|della|dell|da|do) (?:#c|it|them|that clip|this clip)(?![\p{L}])/u, "").replace(/#c ?(?:का|के|की|की|の|的) ?/u, "")}`;
	return REST_STAYS.test(text) && !/[\p{L}\p{N}]/u.test(text.replace(REST_STAYS, " "));
};
/** "…and mute the rest", behind an order for a part of the time. Not "leave the rest as it is", nor "the rest of the first clip". */
export function saysTheRest(request: string): boolean {
	const { text } = timesOf(request);
	return restOfAClip(request) === null && ALL_THE_REST.some(([words]) => new RegExp(`(?:${words.source})(?! (?:of|de|del|du|di|da|do) )`, "u").test(text.replace(REST_STAYS, " ")));
}
/** "Mute the rest" as "mute": what is to be done, whatever the rest is. */
export function doneToTheRest(request: string): string | null {
	if (!saysTheRest(request)) return null;
	const marked = ALL_THE_REST.reduce((words, [rest]) => words.replace(rest, "#r"), timesOf(request).text);
	return marked.replace(/(?:[把将將] ?)?#r(?: ?(?:को|का|के|की)(?![\p{L}\p{M}])|[をはもの都]+)?/gu, " ").replace(/\s+/g, " ").trim();
}
const NO_VIDEO = "(?!(?:the |my |this |el |la |il |o )?(?:whole |entire )?(?:video|reel|movie|film|timeline)\\b)";
const REST_OF_A_CLIP: ReadonlyArray<readonly [RegExp, string]> = [
	[new RegExp(`\\b(?:all (?:of )?)?the (?:rest|remainder|remaining (?:part|time|bit|seconds)|other part) of ${NO_VIDEO}(?=\\p{L})`, "u"), ""],
	[/\bdel resto del (?!video)/u, "del "],
	[/\b(?:todo )?el resto del (?!video)/u, "el "],
	[/\b(?:(?:todo )?el|del) resto de (?!l[ao] video)(?=\p{L})/u, ""],
	[/\bdu reste (?=(?:du|de la|de l|de ce|de cette) (?!video|film))/u, ""],
	[/\b(?:tout )?le reste (?:du |de (?=(?:la|l|ce|cette) ))(?!(?:la )?video|film)/u, ""],
	[/\b(?:(?:tutto )?il|del) resto (?:della?|dell) (?!video|film)/u, ""],
	[/\b(?:d|(?:todo )?)o resto d(?:o|a|e(?:sse|ste|le)) (?!video|filme)/u, ""],
	[/(?<=(?:क्लिप|उस|इस) ?(?:का|के) )बाकी (?:सब|हिस्सा|हिस्से|भाग)?/u, ""],
	[/(?<=クリップ|それ|そ)の?残り(?:の?(?:部分|時間))?/u, ""],
	[/(?<=片段|它)的?(?:其余|其餘|剩下|剩余|剩餘|其他|其它)的?(?:部分|内容|內容|时间|時間)?/u, ""],
];
const STAYS = new RegExp(`(?:^| )(?:${KEEP}|${DO_NOT}|leave|deja|dejar|laisse|laisser|lascia|lasciare|deixe|deixar)\\b|(?:रहने|छोड़|छेड़)|そのまま|残して|不变|不變|不动|不動|保留|保持`, "u");
/** "Speed up the rest of the first clip", "of it": the order without "the rest of". Null for any other. */
export function restOfAClip(request: string): string | null {
	const text = plain(said(request.normalize("NFKC"))).replace(/['’]/g, " ");
	if (STAYS.test(text)) return null;
	const found = REST_OF_A_CLIP.find(([words]) => words.test(text));
	return found ? text.replace(...found).replace(/\s+/g, " ").trim() : null;
}
/** "Keep only the sound of the first 5 seconds", and what is to stay of a part in any other words. */
const KEEPS_IT = new RegExp(`(?:^|[\\p{L},] )(?:${KEEP}|${DO_NOT})(?: \\S+){0,4} ${THE}#p`, "u");
const KEPT_SO = new RegExp(`#p (?:को |का |के )?${SO_IN_HINDI}|#p ?(?:は|を|だけ(?:は)?)?${SO_STAYS}|#p ?(?:保持|保留|维持|維持)${NOT_CHANGED}`, "u");
const KEEPS_ONLY = /\b(?:only|just|solo|solamente|seulement|uniquement|soltanto|somente|apenas)\b/;

const OF_THE_VIDEO = "(?: (?:of|del?|della|da|do) (?:(?:the|la|my|this|our) )?(?:video|clip|clipe|reel|movie|film|timeline|musica?|song))?";
const one = (first: string, second: string) => new RegExp(`(?:${first})${OF_THE_VIDEO}|${second}`, "u");
const HALF = "(?:half|mitad|moitie|metade|meta)";
const FIRST_HALF = one(`${FIRST_WORD.slice(0, -1)}|primera|premiere|prima|primeira) ${HALF}`, "(?:पहला|पहले|शुरुआती) (?:आधा|आधे|आधी)(?: (?:हिस्सा|हिस्से|भाग))?|前半(?:部分|段|分)?");
const LAST_HALF = one(`${LAST_WORD.slice(0, -1)}|second|other|latter|segunda|deuxieme|seconde|seconda) ${HALF}`, "(?:दूसरा|दूसरे|आखिरी) (?:आधा|आधे|आधी)(?: (?:हिस्सा|हिस्से|भाग))?|[后後]半(?:部分|段|分)?");
/** Shares of the whole: where they begin and end. */
const SHARES: ReadonlyArray<readonly [RegExp, number, number]> = [
	[FIRST_HALF, 0, 0.5],
	[LAST_HALF, 0.5, 1],
	[one("first third|primer tercio|premier tiers|primo terzo|primeiro terco", "पहला तिहाई|最初の(?:3|三)分の(?:1|一)|前三分之一"), 0, 1 / 3],
	[one("(?:second|middle) third|segundo tercio|deuxieme tiers|secondo terzo|segundo terco", "中间三分之一|中間三分之一"), 1 / 3, 2 / 3],
	[one("(?:last|final) third|ultimo tercio|dernier tiers|ultimo terzo|ultimo terco", "आखिरी तिहाई|最後の(?:3|三)分の(?:1|一)|(?:最?[后後])三分之一"), 2 / 3, 1],
	[one("first quarter|primer cuarto|premier quart|primo quarto|primeiro quarto", "最初の(?:4|四)分の(?:1|一)|前四分之一"), 0, 0.25],
	[one("(?:last|final) quarter|ultimo cuarto|dernier quart|ultimo quarto", "最後の(?:4|四)分の(?:1|一)|(?:最?[后後])四分之一"), 0.75, 1],
];
export const PERCENT = "(\\d+) ?(?:%|percent|per ?cent|por ?ciento|pour ?cent|per ?cento|por ?cento|प्रतिशत|パーセント)";
const FIRST_PERCENT = one(`${FIRST_WORD} ${PERCENT}`, `${FIRST_SIGN} ?${PERCENT}`);
const LAST_PERCENT = one(`${LAST_WORD} ${PERCENT}`, `${LAST_SIGN} ?${PERCENT}`);

const A_HALF = `(?:(?:the|la|a|il|o) )?(?:${FIRST_HALF.source}|${LAST_HALF.source})`;
/** "Mute the first half and leave the second half as it is": the other one alone is meant. */
const HALF_STAYS = new RegExp(
	[
		`(?:${BUT_JOINS} |^)(?:(?:${KEEP}|${DO_NOT}) ${A_HALF}(?: ${AS_IT_IS})*|${A_HALF} ${STAYS_SO}(?: ${AS_IT_IS})*)(?:${BUT_JOINS}(?= ))?`,
		`(?:${BUT_JOINS} |^)${A_HALF} (?:को )?${SO_IN_HINDI}(?:${BUT_JOINS}(?= ))?`,
		`[、。]?[前後]半(?:の?部分)?(?:は|も|を)?${SO_STAYS}[、。]?`,
		`[,，、]?[前后後]半(?:部分|段|分)?(?:都|全部)?(?:保持|保留|维持|維持)?${NOT_CHANGED}[,，、]?`,
	].join("|"),
	"u",
);
/** "All of it minus the first 5 seconds". */
const BUT_THE_PART = new RegExp(
	[
		`(?:^| |, ?)(?:${[
			"except(?:ing)?(?: for)?|but(?: not)?|not|minus|bar(?:ring)?|save(?: for)?|apart from|aside from|other than|excluding|besides|without|outside(?: of)?|with the exception of|leaving out|skip(?:ping)?|sparing",
			"pero no|excepto|salvo|menos|quitando|sin|fuera de|(?:a|con)(?: la)? excepcion de|sauf|excepte|hormis|hors|en dehors des?|mais pas|sans|(?:mis )?a (?:l exception|part)(?: des?)?",
			"tranne|eccetto|esclus[ei]|meno|ma non|senza|a parte|fuori da[il]?|(?:ad|con l) eccezione de[il]?|exceto|mas nao|a nao ser|tirando|sem|fora|(?:com|a) excecao d[eo]s?",
		].join("|")})(?: (?:in|on|during|for|within|en|durante|pendant|dans|nei|negli|em|nos))? ${THE}(?:(?:part|bit|section|stretch|parte|partie|passage|pezzo|trecho) )?#p`,
		"#p (?:को )?(?:छोड ?(?:कर|के)|के अलावा|के सिवा\\S*)",
		"#p(?:の?(?:部分|間|ところ))?(?:以外|(?:を)?除(?:いて|き|く|いた))(?:の?(?:部分|ところ|全部|全て|すべて))?(?:を|は)?",
		"(?<![删刪移去清消解])除了?(?:视频|視頻|影片)?的? ?#p(?:以外|之外|外)?",
		"#p(?:以外|之外)",
	].join("|"),
	"u",
);
/** "Mute the video, but only the first 5 seconds". */
const BUT_ONLY = /(?:,? (?:but|and|pero|y|mais|et|ma|e|mas))(?= (?:only|just|solo|solamente|seulement|uniquement|soltanto|apenas|somente) (?:[^#]{0,30})#p)|(?:लेकिन|मगर)(?= (?:सिर्फ|केवल|बस) #p)/u;
const THE_VIDEO = "(?:(?:the|this|my|our|el|este|mi|la|cette|ma|il|questo|mio|o|esse|meu) )?(?:(?:whole|entire|full) )?(?:video|reel|movie|film|timeline)\\b";
/** "The first 2 seconds of the last clip", "最後のクリップの最初の2秒". */
const OF_THE_CLIP = new RegExp(`#p (?:of|from|in|into|within|del?|de|du|des|di|dell|della|do|da|dos|das|dans|en|nel|no|na) (?!${THE_VIDEO})\\p{L}|(?<!वीडियो )(?:का|के|की) #p|(?<!(?:動画|ビデオ|映像|视频|視頻|影片) ?)(?:の|的|里|裡) ?#p`, "u");

/** "Zoom in from 4 to 8 seconds", "turn the sound on in the first 3": such a word belongs to the edit. */
const OF_THE_EDIT = "(?<!\\b(?:zoom|push)\\w* )(?<!\\b(?:turn|switch)\\w*(?: \\p{L}+){0,4} (?=on ))";
/** The words around it: "during the", "in the part", and what follows it in Hindi, Japanese and Chinese. */
const AROUND = new RegExp(
	`(?:(?<![\\p{L}\\p{M}\\p{N}])${OF_THE_EDIT}(?:(?:only|just|during|for|in|on|at|over|within|throughout|solo|solamente|durante|por|en|seulement|pendant|pour|dans|sur|soltanto|nei|negli|nel|per|apenas|somente|em|nos) )*(?:${THE}(?:(?:part|section|bit|stretch|segment|portion|parte|seccion|tramo|partie|passage|pezzo|trecho) (?:(?:of|de|del|du|di|do|da) )?)?|(?:the|that) \\p{L}+ (?:part|section|bit|stretch|segment|portion) ))?#p` +
		`(?: (?:of|from|in|del?|della|du|de la|da|do) ${THE_VIDEO}(?! clips?| clipes?)| (?:mark|point)\\b| (?:के दौरान|के लिए|तक)| (?:वाला |वाले |का |के |की )?(?:हिस्स\\S*|भाग)(?: (?:को|में))?| में|の?(?:部分|間|ところ|区間)|(?:期间|期間|内|內|里|裡)?的?(?:部分|内容|內容|画面|畫面)?)?`,
	"u",
);
const HERE = "\uE001";
/** "Coupe le son de la première moitié", "動画の最初の2秒": what joined the part to the words before it goes with it. */
const BESIDE_IT = new RegExp(
	`(?:(?<=[\\p{L}%] )(?:of|del?|du|des|di|della|dell|dei|da|do|dos|das)(?: (?:the|la|el|le|il|l|a|o))? ?|(?<=[\\p{L}] )(?:a|la) ?|(?<=वीडियो) (?:का|के|की) ?|(?<=(?:動画|ビデオ|映像|视频|視頻|影片) ?)[の的] ?)?${HERE}`,
	"gu",
);
/** "Remove the sound from the first 5 seconds", "add a blur to the last 3 seconds". */
const TAKES_OR_GIVES = new RegExp(`(\\b(?:remove|take|strip|cut|get rid of|erase|kill|drop|quita|elimina|togli|rimuovi|tire|remova|enleve|retire|supprime)\\b(?: \\p{L}+){1,4}) (?:from|out of|off|de|dai|dagli|dalle|dos|das|des)(?: (?:the|los|les|as|os))? ?${HERE}|(\\b(?:add|apply|give|put|anade|agrega|aplica|ajoute|applique|aggiungi|applica|adicione|aplique)\\b(?: [\\p{L}\\d%]+){1,5}) (?:to|on|a|aux?|ai|agli|alle|aos?|nos)(?: (?:the|los|las|les|os|as))? ?${HERE}`, "u");

/** The words that may stand right before a part of the time: what is done, to what, and how it is to be. */
const KNOWN_BEFORE = new Set(
	list(
		`on mute unmute silence quiet quieten hush soften blur unblur sharpen darken brighten lighten dim desaturate saturate tint grade speed slow accelerate decelerate zoom pan mirror flip rotate turn crop invert
		reverse boost raise lower increase decrease reduce amplify double halve triple make render play set put give get have change convert adjust apply add freeze stabilize trim cut delete remove drop erase lose kill
		clean enhance pixelate censor bleep loop colour color colorize up down out off in back away around round
		slowly gently right left smoothly lentement doucement droite gauche lentamente suavemente derecha izquierda dolcemente destra sinistra devagar direita esquerda
		video videos clip clips film movie reel footage picture pictures image images photo photos frame screen scene scenes shot shots sound sounds audio volume music voice voices narration voiceover track song
		everything it all them colours colors brightness contrast saturation noise background voice-over
		black white grey gray sepia dark darker bright brighter light lighter loud louder quieter silent muted slower slowly fast faster quick quicker blurry blurred blurrier sharp sharper big bigger large larger
		small smaller warm warmer cool cooler cold colder vivid vibrant pale paler vintage retro noir mirrored flipped reversed backwards monochrome grainy hazy softer percent twice half times x motion
		silencia silencie silenciar silencien enmudece desenfoca difumina oscurece aclara acelera ralentiza desacelera sube baja aumenta reduce pon ponle haz refleja voltea gira invierte recorta enfoca corta borra elimina
		quita dale aplica anade agrega ajusta cambia convierte sonido volumen musica voz imagen imagenes foto fotos todo todos velocidad brillo contraste pelicula blanco negro gris oscuro oscura claro clara lento lenta
		rapido rapida borroso borrosa espejo mudo muda silencio alto bajo fuerte camara
		coupe coupez couper mets mettre mettez rends accelere accelerez accelerer ralentis ralentir ralentissez floute flouter assombris eclaircis baisse baisser monte augmente diminue reduis inverse retourne pivote recadre
		supprime enleve retire silence passe fais ajoute applique son musique voix tout vitesse luminosite couleur muet noir blanc sombre clair lent lente rapide flou floue net nette miroir muette fort faible ralenti
		silenzia silenziare muta togli rimuovi taglia accelera rallenta sfoca sfuma scurisci schiarisci alza abbassa riduci metti rendi fai specchia capovolgi ruota inverti ritaglia aggiungi applica suono voce immagine
		tutto velocita luminosita contrasto colore bianco nero grigio seppia scuro scura chiaro chiara veloce sfocato sfocata specchio muto forte piano rallentatore
		tire remova apague corte acelere desacelere reduza aumente abaixe baixe suba desfoque embace escureca clareie coloque faca espelhe inverta gire vire recorte adicione aplique ponha som imagem tudo clipe clipes
		velocidade brilho cor preto branco cinza escuro escura desfocado embacado espelhado
		को का के की में पर वीडियो क्लिप आवाज वॉल्यूम ऑडियो साउंड संगीत म्यूजिक सिर्फ केवल बस ही सब पूरे रंग स्पीड गति आवाज़`,
	),
);
/** The same at the end of what is written without spaces. */
const KNOWN_BEFORE_UNSPACED = /(?:[をはにで把将將让讓给給请請在的の里裡加]|だけ|[去移消清解]除|去掉|取消|关掉|關掉|添加|まず|動画|ビデオ|映像|クリップ|音声?|音量|静音|靜音|消音|ミュート|加速|减速|減速|放慢|加快|模糊|[删刪][除掉去]?|[剪切裁][掉去除]?|调[暗亮低高慢快]|調[暗亮低高慢快]|变[暗亮]|變[暗亮]|镜像|鏡像|降低|提高|视频|視頻|影片|片段|声音|聲音|[只仅僅])$/u;
/** Behind a part they say that something else is meant, or that it is one way already. Not "más oscuros" and "plus sombres". */
const OTHERWISE_BEHIND =
	/^ ?(?:to (?:the |its )?(?:end|last|next|second|third|start|beginning|finish)|mais (?:pas|non|le|la|les|l|ne|n|sans)(?![\p{L}])|(?:on|onwards?|forwards?|and|or|plus(?! (?:sombre|fonce|clair|lumineu|rapide|lent|vite|fort|bas|haut|flou|net|chaud|froid|vi[fv]|satur|doux|silencieu|contrast|color|calme|intens))|n|until|till|before|after|except|but|not|is|are|was|were|has|have|had|s|re|be|en adelante|y|o|u|hasta|antes|despues|pero|excepto|no|es|son|esta|estan|tiene|tienen|et|ou|jusqu|avant|apres|sauf|est|sont|ont|e|ed|fino|prima|dopo|ma|tranne|non|sono|va|vanno|ha|hanno|ate|depois|mas(?! (?:oscur|clar|brillant|luminos|rapid|lent|veloc|fuerte|alt[oa]|baj|borros|nitid|calid|fri[oa]|vivid|saturad|suave|silencios|contrast|colorid|intens))|exceto|nao|sao|estao|ficam|tem)(?![\p{L}])|और|या|के (?:बाद|आगे)|से पहले|को? ?छोड|ठीक|है|हैं|मत|नही|पहले से|[&+]|と|や|が|以外|を?除|[はを]?残|のあと|を?飛ば|[和跟与與或]|之[后後外前]|以[后後外前]|[过過]|[后後]|是|很|太|不|别|別|没|沒|有|保|留|就|可以|静音了|没声)/u;
/** Not taken in with the time, any of these makes it another one. */
const SAYS_MORE = new RegExp(
	`(?<![\\p{L}\\p{M}])(?:${[
		"rests?|others?|remaining|remainder|else|elsewhere|keep\\w*|kept|leav\\w*|skip\\w*|spar(?:e|ing)|exempt\\w*|ignor\\w*|outside|except\\w*|unless|until|till|once|when|while|since|after\\w*|before|beyond|past|between|onwards?|minus|barring|fine|untouched|unchanged|alone|need|don t|dont",
		"resto|demas|otr[oa]s?|restantes?|dej[ae]\\w*|manten\\w*|conserv\\w*|salta\\w*|fuera|excep\\w*|salvo|cuando|mientras|hasta|despues|antes|tras|luego|entre|bien|sin|quitando",
		"reste|autres?|gard\\w*|laiss\\w*|saut\\w*|sauf|hors|hormis|quand|apres|avant|jusqu|sans",
		"altr[oaie]|tieni|lascia\\w*|mantieni|tranne|eccetto|quando|mentre|dopo|prima|fino|oltre|bene|senza|tra|fra",
		"outr[oa]s?|mantenha|exceto|enquanto|ate|depois|apos|sem|tirando|bem",
		"बाकी|शेष|छोड\\S*|रखो|रखें|रहने|ठीक|बाद|मत|बिना|सिवा\\S*|अलावा|जब",
	].join("|")})(?![\\p{L}\\p{M}])|残|(?<![取解削排刪删移去清消]|取り)除|あと|以外|過ぎ|そのまま|飛ば|他|ほか|以降|まで|其他|其它|其余|其餘|剩|保留|保持|留|以外|之外|之[后後]|以[后後]|[后後]面|前面|跳[过過]|[过過][后後了]|不[变變动動要]|别|別|没|沒|正常|直到`,
	"u",
);
/** "Deixe os primeiros 5 segundos em preto e branco", "leave" for "make": the word that begins the order. */
const MAKES_IT = new RegExp(`^${KEEP} `, "u");
/** "I want the first 5 seconds muted". */
const WANTS = /^(?:(?:i|we) (?:want|need|would like|d like)|quiero|necesito|je (?:veux|voudrais)|voglio|vorrei|(?:eu )?quero|मुझे)(?: (?:to (?:have|see|hear)))? ?$/u;

/** Whether nothing beside the part makes it another one: `text` with the part as `HERE`. */
function standsWell(text: string): boolean {
	const at = text.indexOf(HERE);
	const [left, right] = [text.slice(0, at), text.slice(at + HERE.length)];
	const others = `${left.replace(MAKES_IT, "")} ${right}`;
	if (text.indexOf(HERE, at + 1) >= 0 || SAYS_MORE.test(others) || OTHERWISE_BEHIND.test(right)) return false;
	// "Mute the video, the first 5 seconds only". With more behind it: "…, the first 5 seconds with sound".
	if (/[,.;:、，。；]\s*$/.test(left)) return !/[\p{L}]/u.test(right.replace(/^ ?(?:only|alone|solo|seulement|apenas|だけ|のみ)/u, ""));
	if (!left.trim() || WANTS.test(left)) return true;
	if (UNSPACED.test(text)) return KNOWN_BEFORE_UNSPACED.test(left.trim());
	const words = left.trim().split(/[^\p{L}\p{M}\p{N}%.-]+/u).filter(Boolean);
	const last = words.at(-1) ?? "";
	// A verb nobody has listed: "Sepia-tone the first 5 seconds".
	return KNOWN_BEFORE.has(last) || KNOWN_BEFORE.has(last.replace(/s$/, "")) || /^\d+(?:\.\d+)?(?:%|x)?$/.test(last) || coloursNamed(last) !== "" || words.length === 1;
}

/** The part of the time that an edit is asked for. */
export interface PartAsked {
	/** The message without the words for it. */
	rest: string;
	/** It is counted on the clip that is named: "the first 2 seconds of the last clip". */
	ofTheClip: boolean;
	/** Where it lies in a stretch of time, or in some of them: "all but 4 to 8 seconds". */
	within(span: { start: number; end: number }): Array<{ start: number; end: number }>;
}

/** "Don't mute the first 5 seconds", when it is all that is said: they are to be heard. */
const NOT_MUTED: ReadonlyArray<readonly [RegExp, string]> = [
	[new RegExp(`^(?:don t|dont|do not|never|stop) (?:mute|muting|silence|silencing) (?=${THE}#p$)`, "u"), "unmute "],
	[new RegExp(`^no silenci\\w* (?=${THE}#p$)`, "u"), "reactiva el sonido de "],
	[new RegExp(`^ne coupe[zr]? pas le son (?:de|des) (?=${THE}#p$)`, "u"), "reactive le son de "],
	[new RegExp(`^non silenzi\\w* (?=${THE}#p$)`, "u"), "riattiva l audio di "],
	[new RegExp(`^nao silenci\\w* (?=${THE}#p$)`, "u"), "reative o som de "],
	[/^#p (?:को )?(?:(?:म्यूट|साइलेंट) (?:मत|न) (?:कर\S*|रख\S*)|मत म्यूट कर\S*)(?: \S+)?$/u, "#p को अनम्यूट करो"],
	[/^#p ?(?:は|を)?(?:ミュート|消音)し(?:ない|ません)(?:で(?:ください|下さい|ね)?)?$/u, "#pのミュートを解除して"],
	[/^(?:(?:不要|不用|别|別)(?:把|将|將)? ?#p ?的?(?:静音|靜音|消音)|#p ?(?:不要|不用|别|別)(?:静音|靜音|消音)|(?:不要|不用|别|別)(?:静音|靜音|消音) ?#p)$/u, "取消#p的静音"],
];

const NEXT_TO_SIGNS = /(?<=[\u3001-\u30ff\u4e00-\u9fff，]) #p ?| ?#p (?=[\u3001-\u30ff\u4e00-\u9fff，])/gu;
/** It is how long this is to take: "Speed it up to 10 seconds". */
const FASTER_UP_TO = /\b(?:sp(?:ee|e)d\w*|turn\w*|bring\w*|crank\w*|hurry\w*|make)\b.*\bup to #0/;
/** "The 6 second clip", "the first 6 second clip": which one it is. */
const BY_ITS_LENGTH = new RegExp(
	"#\\d ?(?:long )?(?:clips?|clipes?|videos?|shots?|scenes?|photos?|pictures?|images?|titles?|texts?|intro|outro|pauses?|gaps?|fades?|transitions?|crossfades?)\\b|(?:clips?|clipes?|videos?|titulos?|titres?|titol[oi]|escenas?|scenes?|scen[ae]|cenas?) (?:de|di|da|of|that (?:is|s)) #\\d|#\\d ?(?:का|की|के|वाला|वाली|वाले|の|的) ?(?:クリップ|動画|シーン|片段|视频|視頻|क्लिप|वीडियो|शीर्षक)",
	"u",
);
/** "The clip at 8 seconds". */
const CLIP_AT = new RegExp(
	`(?:clips?|clipes?|scenes?|shots?|photos?|pictures?|images?|escenas?|cenas?|scen[ae]|plans?|fotos?|imagen|immagine|imagem|one)(?: (?:that|which|que|qui|che)(?: (?:is|plays?|starts?|begins?|esta|empieza|commence|est|e|inizia|comeca))?)? (?:at|from|starting at|en|a|à|al|desde|em|aos?|no) ${THE}#0|#0 (?:(?:पर|में|वाल[ाीे]|का|की|के) )+क्लिप|#0(?:の(?:ところ|時点))?(?:にある|の)(?:クリップ|シーン)|#0(?:处|處|时|時)?的(?:片段|剪辑|剪輯)`,
	"u",
);

/** "Mute the first 5 seconds", "blur everything except the last 3 seconds", "slow down the second half": null for an edit of the whole. */
export function partOf(request: string): PartAsked | null {
	const read = readPart(request);
	return read === "unclear" ? null : read;
}

function readPart(request: string): PartAsked | "unclear" | null {
	const all = timesOf(request);
	const halves = !all.times.length && FIRST_HALF.test(all.text) && LAST_HALF.test(all.text);
	const told = halves ? { ...all, text: all.text.replace(HALF_STAYS, " ").trim() } : all;
	const shares = told.times.length ? [] : SHARES.filter(([words]) => words.test(told.text));
	const percent = told.times.length || shares.length ? undefined : ([[FIRST_PERCENT, 0], [LAST_PERCENT, 1]] as const).find(([words]) => words.test(told.text));
	const partsOfLength = (long: number): { how?: Way; parts: ReadonlyArray<readonly [number, number]>; text: string } | null => {
		if (shares.length) return shares.length === 1 ? { parts: [[shares[0][1] * long, shares[0][2] * long]], text: told.text.replace(shares[0][0], " #p ") } : null;
		if (!percent) return partsIn(told, long);
		const share = Number(percent[0].exec(told.text)?.slice(1).find(Boolean)) / 100;
		return { parts: [percent[1] ? [(1 - share) * long, long] : [0, share * long]], text: told.text.replace(percent[0], " #p ") };
	};
	if (told.times.length && BY_ITS_LENGTH.test(told.text)) return null;
	if (SOME_SECONDS.test(told.text)) return "unclear";
	const found = partsOfLength(1);
	// "Mute the first half and the second half" is all of it.
	if (!found) return shares.length > 1 && !(halves && shares.length === 2) ? "unclear" : null;
	if (FASTER_UP_TO.test(told.text)) return null;
	const wholly = found.how === "after" ? inFull(found.text) : found.text;
	const text = wholly.replace(/\s+/g, " ").replace(NEXT_TO_SIGNS, "#p").trim().replace(BUT_ONLY, "").replace(WHAT_COMES, "$1");
	const but = [BUT_THE_PART, BUT_KEEP, KEEP_AND_THE_REST].find((words) => words.test(text));
	const alone = NOT_MUTED.reduce((words, [not, heard]) => words.replace(not, heard), text.replace(REST_STAYS, " ").trim());
	const keeps = !but && KEEPS_IT.exec(alone);
	const kept = (!but && KEPT_SO.exec(alone)?.[0].length) || 0;
	const marked = but ? "" : alone.replace(AROUND, HERE).replace(TAKES_OR_GIVES, `$1$2 ${HERE}`).replace(BESIDE_IT, HERE).replace(/\s+/g, " ").trim();
	const without = but ? inFull(text.replace(but, " ")) : marked.replace(HERE, " ");
	const rest = without.replace(/\s+/g, " ").replace(/(?<=[\u3040-\u30ff\u4e00-\u9fff]) (?=[\u3040-\u30ff\u4e00-\u9fff])/g, "").replace(/^(?:[ ,.;、，。；はを]|(?:and|then|y|et|e|और) )+|[ ,.;、，。；]+$/g, "");
	const ofTheClip = but !== BUT_KEEP && but !== KEEP_AND_THE_REST && OF_THE_CLIP.test(text);
	// "Everything except the first 2 seconds of the last clip" is all the other clips too.
	if (!rest || (but ? ofTheClip || SAYS_MORE.test(rest) : !standsWell(marked)) || (kept && alone.length > kept + 1) || (keeps && (keeps.index > 0 || KEEPS_ONLY.test(alone)))) return "unclear";
	return {
		rest,
		ofTheClip,
		within: ({ start, end }) => {
			const parts = (partsOfLength(end - start)?.parts ?? []).map((part) => part.map((time) => rounded(Math.min(Math.max(start + time, start), end)))).sort(([a], [b]) => a - b);
			// "The first 5 and the last 5 seconds" of a clip of 8.
			const apart = parts.length === 2 && parts[0][1] >= parts[1][0] ? [[parts[0][0], parts[1][1]]] : parts;
			const between = [start, ...apart.flat(), end];
			return (but ? between.flatMap((time, i) => (i % 2 ? [] : [[time, between[i + 1]]])) : apart).map(([from, to]) => ({ start: from, end: to })).filter((stretch) => stretch.end > stretch.start);
		},
	};
}

/** "Mute the end of the video", "mute half of the video": how much of it is not said. */
const NO_LENGTH = new RegExp(
	[
		"(?<!\\b(?:to|until|till|through|from|by|in) (?:the )?(?:very )?)\\b(?:the |its )?(?:very )?(?:beginning|start|opening|end|ending)(?: (?:part|bit|section))?(?: (?:of|in) (?:the |my |this |our )?(?:video|clip|reel|movie|film|song|music))?[ .!]*$",
		"\\b(?:the )?(?:middle|center|centre)(?: (?:part|bit|section))? of (?:the |my |this |our )?(?:video|clip|reel|movie|film|song|music)\\b",
		"\\bhalf (?:of )?(?:the |my |this |our )?(?:video|clip|reel|movie|film|timeline|song|music)\\b(?! (?:the|its|as))",
		"\\b(?:(?:el|la|le|il|o) )?(?:principio|inicio|comienzo|final|debut|fin|inizio|fine|comeco|fim|milieu|mitad|moitie|meta|metade)(?: (?:del?|de la|du|della|da|do) (?:video|clip|clipe|pelicula|film|musica|cancion))[ .!]*$",
		"(?<!\\b(?:hasta|jusqu a|fino al?|ate|desde|depuis|dal?|al?|en|em|n[oa]) )\\b(?:el|la|le|l|il|o) (?:principio|inicio|comienzo|final|debut|fin|finale|inizio|fine|comeco|fim)[ .!]*$",
		"\\b(?:the )?(?:very )?(?:first|second|third|last|opening|closing|final|middle|next) (?:bit|part|section|portion|stretch|moments)\\b(?= (?:of|in) (?:the |my |this |our )?(?:video|reel|movie|film)|[ .!]*$)|\\b(?:half ?way|midway|part ?way) (?:through|in)\\b",
		"\\b(?:la |el |a |o )?(?:primera|segunda|ultima|primeira|premiere|seconde|deuxieme|derniere|prima|seconda) (?:parte|partie)\\b(?= (?:del?|du|do|di) (?:video|vídeo|film)|[ .!]*$)",
		"(?:शुरुआत|शुरू का हिस्सा|अंत|आखिर|आखिरी हिस्सा|आधा वीडियो|आधे वीडियो)(?: (?:को|में|का हिस्सा))? (?=\\S+ ?\\S*$)|(?:冒頭|出だし|最後|終わり|最初)(?:の?(?:部分|ところ|ほう))?(?:だけ)?を|(?:動画|ビデオ|クリップ)の?半分|(?:开头|開頭|结尾|結尾|片头|片頭|片尾|末尾)(?:部分|的部分)?(?=[静靜消加减減放模调調变變镜鏡])|(?:视频|視頻|影片|片段)的?一半|一半的?(?:视频|視頻|影片|片段)",
	].join("|"),
	"u",
);
/** How long it is to be, and no part of it: "Speed it up to 10 seconds", "make it last 10 seconds". */
const TO_THIS_LENGTH = new RegExp(
	`(?:^| )(?:(?:down |up )?(?:to|into|in)|be|lasts?|takes?|a|hasta|en|dure[nr]?|jusqu a|in|dur[ai]|em|para|ate) (?:be |last |take |only |just |about |exactly )?${THE}#0(?! (?:mark|point))|^#0$|#0 (?:long|in length|total|in total)|by ${THE}#0|#0 (?:slower|faster|quicker|shorter|(?:mas|plus|piu|mais) (?:lent|rapid|veloc|cort|curt|court|larg|long|lung)|(?:और |ज्यादा )?(?:तेज|धीम|छोट|लंब|लम्ब))|#0(?:ほど|くらい|だけ)?(?:速く|早く|遅く|短く|長く)|(?:快|慢|短|长|長)#0|#0 (?:का|की|के|में|तक)(?! लिए)|#0(?:に|まで|で|の長さ)|(?:到|成|为|為|至) ?#0`,
	"u",
);

/** "Delete the second half", "cut out the last third": a share of the video, and not one of a clip. */
export function shareIn(request: string): PartAsked | null {
	const { times, text } = timesOf(request);
	const told = times.length ? null : partOf(request);
	return told?.ofTheClip || !(FIRST_PERCENT.test(text) || LAST_PERCENT.test(text) || SHARES.some(([words]) => words.test(text))) ? null : told;
}
/** "The first few seconds": how many is not said. */
export const saysSomeSeconds = (request: string): boolean => SOME_SECONDS.test(timesOf(request).text);
/** A time is said, clear or not, and it is none that tells which clip is meant. */
export function saysATime(request: string): boolean {
	const { times, text } = timesOf(request);
	return readPart(request) !== null || (times.length ? !CLIP_AT.test(text) && !BY_ITS_LENGTH.test(text) : NO_LENGTH.test(text));
}

const ITS_TIME = new RegExp(
	`(?:(?<![\\p{L}\\p{M}])(?:(?:for|during|over|by|at|in|durante|por|pendant|pour|per|em|en|a) )?${THE}(?:(?:about|only|just|solo|around) )?)?(?:${SOME_SECONDS.source}|${NO_LENGTH.source}|#\\d)(?: (?:from|of|off|in|del?|de la|du|della|dal|dalla|da|do) ${THE_VIDEO})?(?: ?(?:के लिए|के|का|तक|को|ほど|間|くらい|ぐらい|だけ|[钟鐘]))*`,
	"gu",
);
/** "Mute it for 3 seconds", "delete the first few seconds": the edit without its time. Empty when more of it is about the time. */
export function withoutItsTime(request: string): string {
	const told = partOf(request);
	if (told) return told.rest;
	const left = timesOf(request).text.replace(ITS_TIME, " ").replace(/\s+/g, " ").replace(/(?<=[\u3040-\u30ff\u4e00-\u9fff]) (?=[\u3040-\u30ff\u4e00-\u9fff])/g, "").replace(/^(?:[ ,.;、，。；はを])+|(?: (?:from|of|for|at|in|de|del|du|di|da|do))?[ ,.;、，。；]*$/g, "");
	return left.includes("#") ? "" : left;
}

/** "Mute it for 5 seconds" does not say from when, "the first few seconds" not until when. With `lengths`, a time may also be how long something is to be. */
export function timeIsUnclear(request: string, lengths: boolean): boolean {
	const read = readPart(request);
	if (read) return read === "unclear";
	const { times, text } = timesOf(request);
	if (!times.length) return NO_LENGTH.test(text);
	return !CLIP_AT.test(text) && !BY_ITS_LENGTH.test(text) && !(lengths && times.length === 1 && TO_THIS_LENGTH.test(text));
}
