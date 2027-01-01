/**
 * "I can barely see anything, it is so dark", "ficou escuro demais", "why is it blurry?": the look a message speaks of is
 * there and not wanted; of "it isn't sharp enough" and "I want it brighter" more is wanted. Shown every look, a small
 * model takes the word it has just read, and the dark clip gets darker.
 *
 * Only asked once the tool is known, for a message that says more than one plain edit (edit-words.ts reads those).
 * Pure.
 */

import { DIALS, LESS_OF_IT, LOOK_WORDS } from "./edit-words";
import { asksHow, asksSomething, ordersAnEdit } from "./phrasing";
import { readPlaces } from "./place-words";
import { TAKE } from "./take-words";
import { anyOf, saidWords } from "./translate-request";

const IS = [
	"is|are|was|were|s|re|looks?|looking|seems?|seemed|feels?|appears?|(?:came|comes|turned) out|gets?|got|became|has become",
	"esta|estan|es|son|se (?:me )?(?:ven?|vio)|quedo|quedaron|salio|salieron|parecen?|lucen?",
	"est|sont|parait|paraissent|semblent?|reste|devient",
	"e|sono|sembrano?|appare|risulta|(?:e|sono) (?:venut|uscit|rimast)[oaie]",
	"ta|tao|sao|estao|ficou|ficaram|saiu|sairam|parecem?",
].join("|");
const HOW = [
	"a (?:little |tiny )?(?:bit|little|tad|touch)|slightly|somewhat|kind of|kinda|sort of|rather|so|too|very|really|pretty|quite|super|extremely|awfully|way|much|far|still|just|all|again|now",
	"un poco|un poquito|algo|medio|muy|demasiado|tan|bastante|todavia|ahora",
	"un (?:petit )?peu|trop|tres|si|vraiment|assez|plutot|bien|encore|tout|toute|maintenant",
	"un po|un pochino|troppo|molto|cosi|davvero|piuttosto|abbastanza|ancora|adesso",
	"um pouco|um pouquinho|meio|muito|tao|bem|ainda|agora",
].join("|");
/** What stands in front of such a word, the message without accents. */
const NOT = "not|isn t|aren t|wasn t|weren t|doesn t (?:look|seem|feel)|don t (?:look|seem|feel)|no (?:esta|estan|es|son|se ven?|quedo)|n est pas|ne sont pas|n a pas l air|non (?:e|sono|sembrano?)|nao (?:esta|estao|e|sao|ta|ficou|parece)";
const OPPOSITE = [
	// "It should not be blurry", "I don't want it so dark".
	new RegExp(`(?:^| )(?:(?:should|must|can|do|does|did)(?: not|n t)|shouldn t|mustn t|don t|doesn t|no (?:deberia|debe|quiero|tiene que)|ne (?:doit|devrait|veux|dois)|non (?:dovrebbe|deve|voglio)|nao (?:deveria|deve|quero|pode))(?: \\S+){0,6} $`, "u"),
	new RegExp(`(?:^| )(?:not|no|pas|non|nao) (?:so|too|that|tan|si|aussi|trop|cosi|troppo|tao|muito) (?:(?:${HOW}) )*$`, "u"),
	new RegExp(`(?:^| )(?:too|so|way too|demasiado|tan|trop|troppo|tao) (?:(?:${HOW}) )*$`, "u"),
	new RegExp(`(?:^| )(?:${IS}) (?:(?:${HOW}) )*$`, "u"),
	/(?:^| )(?:did|have|has|had) (?:you|it|this|they|that|we|i) $/u,
	// "Why is the last clip black and white?"
	/^ (?:why|how come|por que|pourquoi|perche) /u,
];
/** "Bright enough", "it is not too dark": it is right as it is. */
const RIGHT_BEHIND = /^ (?:enough|suficiente|as it is)(?= )/;
const RIGHT_BEFORE = new RegExp(`(?:^| )(?:(?:${IS}|it s) not|isn t|aren t|no (?:esta|es)|n est pas|non e|nao esta) (?:too|demasiado|trop|troppo|muito) $`, "u");
const MISSING = new RegExp(`(?:^| )(?:${NOT}) (?:(?:very|really|quite|all that|muy|tres|vraiment|molto|davvero|muito|bem|bastante|assez|abbastanza|suficientemente) )*$`, "u");
const COMPARES = /^(?:bright|dark|light|warm|cool|sharp|crisp|blurr|dimm|pal|grain)i?er$/;
const MORE_BEFORE = /(?:^| )(?:more|mas|plus|piu|mais)(?: (?:de|di))? $/;
const THAN = /^ (?:than|que|di|del|do que|de lo que) /;
/** Hindi, Japanese and Chinese say it behind the word, Chinese in front of it as well. */
const WANTED_BEHIND = /^\S* नहीं|^(?:\S* )?(?:कर|करो|करें|करना|बना|बनाओ|चाहिए|हो(?:ना|नी) चाहिए)|^(?:く|に|め)?(?:して|する|したい|なるよう|できる)|^(?:い)?(?:方|ほう)が|^[一]?[点點些]|^(?:くない|くありません|じゃない|ではない)/;
const STATED_BEHIND = /^\S*(?: (?:बहुत|ज्यादा|काफी))?(?: (?:लग|दिख|हो))?(?: (?:रह[ाीे]|गय[ाीे]|गई))? ?(?:है|हैं|गया|गई)|^(?:い|すぎ|過ぎ|くて|く見え|くなっ|かった|け(?:て|る|た)|いて|て(?:い)?る|て見え|している|してる)|^(?:了|的|啊|呢|，|,|。|$)/;
const STATED_BEFORE = /(?:太|很|好|真|挺|有[点點些]?|比较|比較|非常|过于|過於|特别|特別|那么|那麼|这么|這麼|变|變)$/;
const MISSING_BEFORE = /(?:不够|不夠|不太?|没有?那么|沒有?那麼)$/;
const ORDERED_BEFORE = /(?:调|調|变得更|變得更|更|再|弄|加)$/;

/** Looks that are spoken of as things: "the grain is distracting". */
const A_THING = /^(?:(?:film )?grain|granos?|grana|vignett\w*|vinet\w*|vinhet\w*|blur|desenfoque|flou|sfocatura|desfoque|ब्लर|模糊|ग्रेन|グレイン|粒子|颗粒|顆粒|暗角)$/;
/** Too much of a thing, and too little of it. */
const TOO_MUCH = anyOf(
	"too (?:much|strong|high|heavy|harsh|intense)|a (?:bit|little) much|harsh|distract\\w*|annoy\\w*|bother\\w*|less|lower|reduce|tone\\w* down|turn\\w* down|over ?-?(?:saturated|done)",
	"demasiad[oa]|molest\\w*|exagerad[oa]|menos|baj[ae]\\w*|reduc\\w*|excesiv[oa]",
	"trop|genant\\w*|gene|moins|baiss\\w*|redui\\w*|excessi\\w*",
	"tropp[oa]|fastidi\\w*|meno|abbass\\w*|riduc\\w*|eccessiv[oa]",
	"demais|atrapalh\\w*|irrit\\w*|diminu\\w*|excessiv[oa]|muit[oa]",
	"ज्यादा है|बहुत है|कम कर|घटा|強すぎ|多すぎ|高すぎ|きつ|うるさ|気にな|下げ|減ら|弱め|太[强強重大多高]|过[强強高重]|過[強高重]|降低|[减減]",
);
const TOO_LITTLE = anyOf(
	"more|not enough|too (?:little|weak|low)|weak|low|lacks?|lacking|needs?|missing|no|little|boost|raise|increase|turn\\w* up|under ?-?saturated",
	"mas|falta|faltan|poc[oa]s?|necesita|sub[ea]\\w*|aument\\w*|debil(?:es)?",
	"plus de|manque|peu|besoin|augment\\w*|faibles?|pas assez",
	"piu|manca|mancano|poc[oa]|pochi|bisogno|aument\\w*|debol[ei]",
	"mais|pouc[oa]s?|precisa|aument\\w*|frac[oa]s?",
	"कम है|बढ़ा|और ज्यादा|नहीं है|足り|少な|弱い|薄い|上げ|増や|欲しい|ほしい|不足|不够|不夠|太[少弱低淡]|提高|增加",
);

/** Words that say it of a clip, and are no order by themselves. */
const ONLY_HERE: ReadonlyArray<[string, RegExp]> = [
	["blur", anyOf("out of focus|fuzzy|hazy|desenfocad[oa]s?", "ぼやけ|ピンぼけ|ピンボケ|朦胧|朦朧")],
	["cooler", anyOf("cold(?:er)?|cool(?:er)?|icy|chilly|bluish|fri[oa]s?|froide?s?|fredd[oaie]|gelad[oa]s?", "ठंड|冷たい|冷た|寒々|冷|寒")],
	["sharper", anyOf("in focus|(?<=not |t )clear|enfocad[oa]s?", "साफ|स्पष्ट|くっきり|鮮明|清楚|清晰")],
	["weaker colours", anyOf("lifeless|drab|dull|flat|pale|palid[oa]s?|apagad[oa]s?|ternes?|fades?|pallid[oaie]|spent[oaie]", "くすん|色が薄|发灰|發灰|暗淡")],
];
/** Light and colours are not turned up by these names, but there can be too little of them. */
const MORE_DIALS: typeof DIALS = [
	["light|lighting|luz|lumiere|luce|iluminacion|illuminazione|iluminacao", "रोशनी|प्रकाश|光(?:量|线|線)?", "brighter", "darker"],
	["colou?rs?|color(?:es)?|couleurs?|color[ei]|cor(?:es)?", "रंग|颜色|顏色|色彩|色味|色", "stronger colours", "weaker colours"],
];

/** What is only there because somebody gave it to the clip: "the sepia doesn't fit" and "stop blurring it" want none of it. */
const GIVEN = new Set(["black and white", "blur", "sepia", "vintage", "cinematic", "dark edges", "film grain"]);
/** Said right in front of it, or right behind: "Blur the last clip, but not the first one" and "… without the title" want it. */
const NONE_BEFORE = new RegExp(
	`(?:^| )(?:${[
		"without|no|no more|stop\\w*|undo\\w*|lose|losing|kill|rid of|enough of|instead of|rather than|(?:don t|doesn t|didn t) (?:want|need|like)|hate|dislike|not",
		"sin|ya no|nada de|basta de|deja de|deshaz|deshacer|quitar|en (?:vez|lugar) de|no (?:quiero|necesito|me gusta)",
		"sans|plus de|pas de|fini|arret\\w* de|annul\\w*|defai\\w*|au lieu d[eu]|(?:n aime|ne veux|n ai) (?:pas|plus)",
		"senza|niente|basta con|via|annull\\w*|invece d\\w+|non (?:mi piace|voglio|serve)",
		"sem|chega de|nada de|para de|pare de|desfa[zc]\\w*|em vez d\\w|nao (?:gosto|quero|preciso)(?: mais)?",
	].join("|")})(?: (?:the|that|this|any|all|its|of|so much|having|el|la|los|las|lo|de|del|le|les|l|du|des|cet?|cette|il|lo|gli|i|o|a|os|as|do|da|mais|quel|quella|esse|essa|ese|esa|in|en|em))* $|(?:别用?|別用?|不用|不要|不想要|取消|撤销|撤銷|没有|沒有)$`,
	"u",
);
const NONE_BEHIND = new RegExp(
	`^(?: (?:effect|filter|look))?(?: (?:on|of|in|from|en|sur|dans|su|sul|nel|nell|no|na|em|de|del|du|di)(?: (?!and |but |y |pero |et |mais |e |ma |mas )[^ ,]+){1,4}?)?,? (?:${[
		"(?:has|have|needs?|must|should|ought|can) (?:to )?go|(?:is|was) (?:gone|not needed|unnecessary)|(?:doesn t|don t|didn t|isn t|does not|is not) (?:fit|work|suit|belong|help|needed|necessary|nice|good|right)|(?:is|looks?|feels?) (?:(?:so|too|really|very|a bit|just|pretty) )*(?:ugly|cheap|cheesy|tacky|awful|terrible|bad|wrong|unnecessary|annoying)",
		"(?:ya )?no (?:me gusta|queda bien|pega|hace falta|encaja|va)|sobra|(?:es|queda|se ve) (?:(?:muy|tan) )?(?:fe[oa]|mal)",
		"ne (?:me plait|va|colle|sert) (?:pas|plus)|est (?:(?:tres|trop|vraiment) )?(?:moche|laide?)|doit (?:partir|disparaitre)",
		"non (?:mi piace|serve|va|ci sta|sta bene)|(?:e|sta) (?:(?:molto|troppo) )?(?:brutt[oa]|male)",
		"nao (?:me agrada|combina|ficou bom|precisa|serve)|(?:e|esta|ficou) (?:(?:muito|tao) )?(?:fei[oa]|ruim)",
	].join("|")})(?= |,)|^ ?(?:नहीं चाहिए|हटा|बेकार|अच्छा नहीं)|^[はもをがの]?(?:いら|要ら|やめ|消し|なし|なくし|外し|不要|合わ|ださ|ダサ)|^(?:不好看|太[丑醜]|很[丑醜]|没必要|沒必要)`,
	"u",
);
/** "Don't remove the blur", "leave the grain". */
const LET_IT_BE = new RegExp(`(?:^| )(?:don t|do not|never|no|ne|n|non|nao|not) (?:\\S+ ){0,2}(?:${TAKE}|touch|change|lose|quites|quiten|elimines|toques|cambies|enlev\\w*|touch\\w*|togliere|toccare|tire|mexa) |(?:^| )(?:keep|leave|(?<!(?:would|d|t|not|n t|look|looks|something) )like|love|deja|conserva|(?<!no )me gusta|garde|laisse|j aime|tieni|lascia|(?<!non )mi piace|mantenha|deixe|(?<!nao )gosto)(?= )(?! (?:out|off|de) )|हटाओ मत|मत हटा|रहने दो|消さないで|残し|そのまま|不要去|别去|保留|留着`, "u");

/** "Make the dark clip louder" says which one. "Make it a dark clip" does not. */
const NOUN = "(?:clips?|clipes?|videos?|shots?|scenes?|photos?|pictures?|images?|footage|ones?|parts?|escenas?|tomas?|fotos?|scenes?|plans?|scen[ae]|riprese?|cenas?|imagen|imagem|immagine)";
const DESCRIBES_BEHIND = new RegExp(`^ (?:and [^ ]+ )?${NOUN}(?= |,)|^(?:い|な|の)(?:クリップ|動画|映像|シーン|写真)|^的?(?:片段|视频|視頻|镜头|鏡頭|照片|画面|畫面)|^[^ ]* (?:क्लिप|वीडियो|सीन|शॉट|फोटो)`, "u");
const AS_A_NEW_ONE = /(?:^| )(?:an?|un|une|una|uma|more|very|as) (?:[^ ]+ )?$/;
const DESCRIBED_BEFORE = new RegExp(` (?:el|la|los|las|le|les|il|lo|gli|i|o|a|os|as) ${NOUN} $`, "u");
const MAKES_IT = anyOf("haz(?:lo|la)?|haga|pon(?:lo|la|er)?|deja(?:lo|la)?|vuelve|rends?|mets|met(?:s|tre)|fais|laisse|fai|rendi|metti|lascia|deixe?|faca|torne|coloque|quiero|quisiera|veux|voudrais|voglio|vorrei|quero|queria", "(?!)");

/** What less of a look is, and for one that is only given, none of it. */
const opposite = (look: string): string => LESS_OF_IT[look] ?? `no ${look}`;

/** The looks such a message wants, by the way it speaks of them. Empty where it names none, or leaves the way open. */
export function looksMeant(request: string): string[] {
	const words = ` ${saidWords(request).replace(/[^\p{L}\p{M}\p{N},，。]+/gu, " ").trim()} `;
	const meant = new Set<string>();
	// "Add grain, not too much".
	const degree = words.replace(/ (?:not|no|pas|non|nao) (?:too|demasiad[oa]|trop|tropp[oa]|muit[oa])(?: much)?(?= )/g, "");
	const [much, little] = [TOO_MUCH.test(degree), TOO_LITTLE.test(degree)];
	if (LOOK_WORDS.some(([look, says]) => GIVEN.has(look) && says.test(words)) && LET_IT_BE.test(words)) return [];
	for (const [look, says] of [...LOOK_WORDS, ...ONLY_HERE]) {
		for (const { 0: said, index } of words.matchAll(new RegExp(says.source, "gu"))) {
			const [before, behind] = [words.slice(0, index), words.slice(index + said.length)];
			if ((DESCRIBES_BEHIND.test(behind) && !AS_A_NEW_ONE.test(before)) || (DESCRIBED_BEFORE.test(before) && !MAKES_IT.test(words))) continue;
			if (GIVEN.has(look) && (NONE_BEFORE.test(before) || NONE_BEHIND.test(behind))) meant.add(`no ${look}`);
			else if (A_THING.test(said) && much !== little) meant.add(much ? opposite(look) : look);
			else if (!/^[a-z]/.test(said)) {
				const more = ORDERED_BEFORE.test(before) || MISSING_BEFORE.test(before) || (!STATED_BEFORE.test(before) && WANTED_BEHIND.test(behind));
				if (!more && !STATED_BEFORE.test(before) && !STATED_BEHIND.test(behind)) return [];
				meant.add(more ? look : opposite(look));
			} else if (COMPARES.test(said) || MORE_BEFORE.test(before)) {
				// "Brighter than the first one" says how it is.
				if (THAN.test(behind)) return [];
				meant.add(look);
			} else if (MISSING.test(before)) meant.add(look);
			else if (RIGHT_BEHIND.test(behind) || RIGHT_BEFORE.test(before)) return [];
			else meant.add(OPPOSITE.some((pattern) => pattern.test(before)) ? opposite(look) : look);
		}
	}
	if (meant.size) return [...meant];
	const dials = [...DIALS, ...MORE_DIALS].filter(([latin, others]) => anyOf(latin, others).test(words));
	return dials.length === 1 && much !== little ? [dials[0][much ? 3 : 2]] : [];
}

/** "The last clip looks lifeless" orders nothing and asks nothing, and says all the same what is to be done to it. Null where it does not. */
export function lookMissed(request: string): string | null {
	if (ordersAnEdit(request) || asksSomething(request) || asksHow(request)) return null;
	const { named } = readPlaces(request);
	const looks = named.length && named.every(({ kind }) => kind !== "title") ? looksMeant(request) : [];
	return looks.length === 1 ? looks[0] : null;
}
