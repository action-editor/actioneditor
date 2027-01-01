/**
 * "Darken the last 3 seconds", "slow down the second clip", "rotate it by 10 degrees": the tool of such an edit, where
 * every word is about it. Of six such messages a model in the browser gave four to another tool, and said of three
 * that it was done (Qwen3 4B, 2026-12-31): the last seconds that were to be darker played slower.
 *
 * Pure. plain-steps.ts asks it, and the question of the tool is asked for all that says more.
 */

import { STRENGTHS } from "./looks";
import { readPlaces, saysOnly } from "./place-words";
import { goesInOtherScripts, ON_IT, TAKE, TAKE_AROUND } from "./take-words";
import { A_TEXT } from "./text-or-clip";
import { anyOf, saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";

/** Beside any of them: "make it a bit …", "give it a … look". */
const BESIDE = [
	"make|turn|put|set|give|get|have|let|should|must|be|look|bit|little|tiny|tad|touch|slightly|somewhat|much|way|lots?|more|less|even|very|really|super|extremely|again|by|to|with|as|about|around|whole|entire|full|everything|some|apply|add|use|effect|filter",
	"ha[gz]\\w*|pon\\w*|poner|deja\\w*|da(?:le)?|aplica\\w*|anade\\w*|hacer|vea|sea|poco|poquito|ligeramente|mucho|muy|mas|menos|con|efecto|filtro|completo",
	"rends?|mets?|mettre|fais|faire|donne\\w*|applique\\w*|ajoute\\w*|passe\\w*|peu|legerement|beaucoup|tres|plus|moins|bien|avec|effet|filtre",
	"rendi\\w*|metti\\w*|fai|fallo|da(?:i|gli)?|applica\\w*|aggiungi\\w*|po|pochino|leggermente|molto|piu|meno|con|effetto|filtro",
	"deixe|deixa|faca|coloque|ponha|de|aplique|adicione|pouco|pouquinho|levemente|muito|mais|menos|com|efeito|filtro",
].join("|");
const BESIDE_ELSEWHERE =
	"(?:कर|बना|रख|लगा|दिखा)\\S*|(?:थोडा|थोडी|थोडे|बहुत|ज्यादा|और|कम|दो|दे|दीजिए|इफेक्ट|फिल्टर)(?![\\p{L}\\p{M}])|ください|下さい|少し|ちょっと|もっと|もう|かなり|とても|すごく|ほど|くらい|だけ|エフェクト|フィルター?|かけ|つけ|付け|変え|加え|し(?:て|た)|[くにっ]|稍微|一?[点點些]|更|再|很|非常|[变變调調设設做弄加用上成为為得]|效果|滤镜|濾鏡";

/** What says each look of editor_set_effects, as plain-steps.ts calls them: Latin letters, then the others. */
const LOOKS: Readonly<Record<string, readonly [string, string]>> = {
	"black and white": ["black (?:and|n|&) white|b ?& ?w|monochrome|gr[ae]y ?scale|blanco y negro|noir et blanc|bianco e nero|preto e branco", "ब्लैक (?:एंड|और|&) व्हाइट|白黒|モノクロ|黑白"],
	darker: ["dark(?:er|en|ened|ening|ness)?|dim(?:mer|med|ming)?|oscur\\w*|sombre\\w*|assombri\\w*|fonce\\w*|scur\\w*|escur\\w*", "गहर|डार्क|अंधेर|暗(?!角)"],
	brighter: ["bright(?:er|en|ened|ening)?|light(?:er|en|ened|ening)|il?lumin\\w*|aclar\\w*|clar[oa]s?|luminos[oaie]s?|eclairci\\w*|clair\\w*|lumineu\\w*|schiari\\w*|chiar\\w*|clare\\w*|brilhantes?|brillantes?", "चमकदार|चमकील|ब्राइट(?!नेस)|明る(?!さ)|亮(?!度)"],
	blur: ["blur(?:red|ry|rier|ring|riness)?|desenfo(?:c|qu)\\w*|difumin\\w*|borros[oa]s?|flou\\w*|sfoc\\w*|sfuoca\\w*|desfo\\w*|borrad[oa]s?", "धुंधल|ब्लर|ぼか(?:し(?![てた]))?|模糊"],
	sharper: ["sharp(?:er|en|ened|ening|ness)?|crisp(?:er)?|nitid\\w*|net(?:te)?|nettete", "शार्प|シャープ|锐化|銳化"],
	sepia: ["sepia|seppia", "सेपिया|セピア"],
	vintage: ["vintage|retro", "विंटेज|रेट्रो|ビンテージ|ヴィンテージ|レトロ|复古|復古|怀旧|懷舊"],
	cinematic: ["cinematic|cinematografic\\w*", "सिनेमैटिक"],
	warmer: ["warm(?:er|ed|th)?|calid[oa]s?|chaud\\w*|cald[oaie]|quentes?", "暖"],
	"dark edges": ["vignett\\w*|vinet\\w*|vinhet\\w*", "विनेट|विग्नेट|ビネット|暗角"],
	"film grain": ["(?:film )?grain(?:y|ier)?|granulad[oa]|granos?|grana", "ग्रेन|グレイン|粒子|颗粒|顆粒"],
	"stronger colours": ["vivid[oaie]?s?|vibrant|colou?rful|vi(?:f|ves?)", "鮮やか|鲜艳|鮮艷"],
	"weaker colours": ["washed ?-?out|faded|deslavad[oa]s?|descolorid[oa]s?|delavee?s?|slavat[oaie]|sbiadit[oaie]|desbotad[oa]s?", "फीक|色あせ|褪色"],
};
/** What is turned up and down, and the look that is. Which way it is to go is said by other words: "turn the brightness down". */
export const DIALS: ReadonlyArray<readonly [latin: string, others: string, up: string, down: string]> = [
	["brightness|brillo|luminosite|luminosita|brilho", "चमक(?!दार|ील)|ब्राइटनेस|明るさ|亮度", "brighter", "darker"],
	["contrast[eo]?", "कंट्रास्ट|コントラスト|对比度?|對比度?", "more contrast", "less contrast"],
	["(?:de)?satur\\w*", "सैचुरेशन|彩度|饱和度?|飽和度?", "stronger colours", "weaker colours"],
];
const LESS_WORDS = [
	"less|down|lower|reduce|decrease|weaker|desaturat\\w*|menos|baj[ae]\\w*|reduc\\w*|desatura\\w*|moins|baiss\\w*|diminu\\w*|redui\\w*|desature\\w*|meno|abbass\\w*|riduc\\w*",
	"कम|घटा|下げ|ダウン|弱|減ら|降低|[减減](?:少|弱)|低",
] as const;
const MORE_WORDS = [
	"more|up|raise|increase|boost|higher|stronger|add|mas|sub[ea]\\w*|aument\\w*|anade\\w*|plus|mont(?:e|er|ez)|augment\\w*|ajout\\w*|piu|alza\\w*|aggiung\\w*|mais|adicion\\w*",
	"बढा|ज्यादा|और|जोड|上げ|アップ|強|高|もっと|増や|足し|提高|增[加强強]|加|更",
] as const;
/** "Less dark", "turn the blur down". */
const LESS = anyOf(...LESS_WORDS);
const MORE = anyOf(...MORE_WORDS);
export const LOOK_WORDS = Object.entries(LOOKS).map(([look, [latin, others]]): [string, RegExp] => [look, anyOf(latin, others || "(?!)")]);

interface EditWords {
	tool: string;
	/** What says that it is this edit, and what may stand beside it. */
	says: RegExp;
	words: RegExp;
}
const edit = (tool: string, says: string[], elsewhere: string, more: string[], moreElsewhere: string): EditWords => ({
	tool,
	says: anyOf(...says, elsewhere),
	words: new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...says, ...more, BESIDE].join("|")})(?![\\p{L}\\p{N}])|(?:${elsewhere}|${moreElsewhere})(?:(?<=\\p{Script=Devanagari})[\\p{L}\\p{M}]+)?|${BESIDE_ELSEWHERE}|(?<!第 ?|\\d)\\d+(?:[.,]\\d+)?(?!\\d|(?:st|nd|rd|th|[ºª]|[oa]|e|eme|er|re|ere|de)(?![\\p{L}\\p{N}])| ?(?:番目|つ目|個目|[个個]))(?: ?(?:x|times|°|%))?`, "gu"),
});

const EDITS: readonly EditWords[] = [
	edit(
		"editor_set_speed",
		[
			"speed(?:ed|ing|s)?|slow(?:er|ed|ly|ing)?|fast(?:er)?|quick(?:er|en|ly)?|accelerate\\w*|decelerate\\w*|slo-?mo|backwards|reversed?|in reverse",
			"aceler\\w*|desaceler\\w*|ralenti\\w*|rapid\\w*|lent\\w*|velocidad|al reves|hacia atras|marcha atras",
			"acceler\\w*|ralent\\w*|vite|vitesse|en arriere|marche arriere",
			"rallent\\w*|velo[cz]\\w*|al contrario|all indietro",
			"devagar|velocidade|ao contrario|de tras para frente|para tras",
		],
		"तेज|धीम|स्पीड|गति|रफ्तार|स्लो ?मोशन|रिवर्स|速く|早く|速度|スピード|倍速|遅く|ゆっくり|スロー|加速|減速|早送り|逆再生|减速|加快|放慢|快|慢|倒放",
		["half|double|twice|times?|x|normal|original|in|motion|play|run|pace|tempo|up|down|at|speed", "doble|mitad|veces|camara|reproduce\\w*", "deux|double|fois|moitie|normale?|lis|joue\\w*", "doppi[oa]|meta|volte|normale|riproduci", "dobro|metade|vezes|camera|reproduza"],
		"(?:दोगुन|दुगुन|आध|गुन|चला)\\S*|[两兩二三四五六七八九十]?倍|半分|一半|モーション|再生|上げ|下げ|アップ|ダウン|落と|动作|動作|播放|放|镜头?|鏡頭?|降低|提高|[高低]",
	),
	edit(
		"editor_set_effects",
		[...Object.values(LOOKS), ...DIALS].map(([latin]) => latin),
		[...Object.values(LOOKS), ...DIALS].map(([, others]) => others).filter(Boolean).join("|"),
		[LESS_WORDS[0], MORE_WORDS[0], "colou?rs?|tones?|in|bring|tone|dial", "color(?:es)?|tonos?|aspecto", "couleurs?|tons?|aspect", "color[ei]|toni|aspetto", "cor(?:es)?|visual|aparencia"],
		`(?:रंग|लुक)\\S*|${LESS_WORDS[1]}|${MORE_WORDS[1]}|色|っぽ|風|颜色|顏色|色调|色調|风格|風格`,
	),
	edit(
		"editor_set_props",
		["rotat\\w*|tilt\\w*|degrees?|(?:counter ?-?|anti ?-?)?clockwise|upside down", "rot[ae]\\w*|gir[ae]\\w*|inclin\\w*|grados?|boca abajo|de cabeza", "tourne\\w*|pivot\\w*|degres?|tete en bas", "ruot\\w*|grad[oi]|sottosopra|a testa in giu", "rotacion\\w*|graus?|de cabeca para baixo|de ponta cabeca"],
		"घुमा|डिग्री|回転|傾け|\\d+ ?度|逆さ|旋转|旋轉|倾斜|傾斜|倒过来|倒過來",
		["left|right", "izquierda|derecha|hacia|sentido|(?:anti)?horario", "gauche|droite|sens|(?:anti)?horaire", "sinistra|destra|senso|(?:anti)?orario", "esquerda|direita"],
		"(?:दाए|बाए|दाई|बाई|ओर|तरफ)\\S*|右|左|反?時計|回り|まわり|[顺順逆][时時][针針]|[转轉向往]|度",
	),
	edit(
		"editor_set_audio",
		["loud(?:er)?|quiet(?:er|en)?|softer|volume|hush", "volumen", "volume", "volume", "volume"],
		"वॉल्यूम|वाल्यूम|音量|ボリューム",
		["sounds?|audio|raise|lower|increase|decrease|reduce|bring|up|down|half|double|twice|percent|per cent|at|level", "sube\\w*|baja\\w*|aumenta\\w*|reduce\\w*|alto|bajo|fuerte|sonido|mitad|doble|por ciento|hasta", "monte\\w*|baisse\\w*|augmente\\w*|reduis\\w*|diminue\\w*|fort|son|moitie|pour ?cent", "alza\\w*|abbassa\\w*|riduci\\w*|basso|forte|suono|meta|doppio|per ?cento", "aumente\\w*|abaixe\\w*|reduza\\w*|diminua\\w*|suba|baixe|baixo|som|metade|dobro|por ?cento|para"],
		"(?:आवाज|बढा|घटा|आध)\\S*|प्रतिशत|तक|音|上げ|下げ|大き|小さ|半分|パーセント|声音|聲音|[高低大小降提升到]|一半",
	),
];

/** "Make a slow motion video", not "make it a slow motion video". */
const A_NEW_ONE = /(?<!\b(?:it|this|that|lo|la|le|esto|questo|isso) )\b(?:an?|another|un|une|una|uma?|otro|outro) (?:(?!(?:to|on|of|from|in|over|for|the|al?|del?|en|au|aux|sur|du|dans|ai?|sul|nel|do|no|em) )\S+ ){0,4}(?:videos?|reels?|movies?|films?|slideshows?|clips?|clipes?)\b/;

const THE = "(?:(?:the|its|that|this|these|those|any|all|every|of|el|la|los|las|le|les|l|ce|cet|cette|ces|il|lo|i|gli|o|a|os|as|esta?e?|estos|esse|questo|quest|todo|todos|todas|tout|tous|toutes|tutto|tutti|tutte|de) )*(?:(?:efecto|filtro|effet|filtre|effetto|efeito) (?:(?:de|di|d|en) )?)?";
/** Not "remove the dark clip". */
const NO_CLIP = "(?: (?:effect|filter|look))?(?= (?:from|on|of|off|in|at|for|again|now|please|too|completely|del?|al|aux?|a(?! (?:bit|little|touch|tad)\\b)|en|em|du|des|sur|dans|s|dal|dall|dalla|dai|dello|dell|della|su|sul|sull|sulla|nel|nell|nella|per|por|do|da|dos|das|no|na)\\b|$)";
/** "Clear all the filters", "reset the look of the last clip". Of the last one in the list only what names no single look is left. */
const ALL_OF_THEM = "effects";
const TO_TAKE_OFF: typeof LOOKS = { ...LOOKS, [ALL_OF_THEM]: ["effects?|filters?|looks?|efectos?|filtros?|effets?|filtres?|effett[oi]|filtr[oi]|efeitos?", "इफेक्ट्?स?|फिल्टर्?स?|エフェクト|効果|フィルター?|特效|效果|滤镜|濾鏡"] };
/** "The last clip's blur" is "the blur of the last clip". */
const ITS_OWN = new RegExp(`\\b((?:the|my|this|that) (?:[\\p{L}\\p{N}]+ ){0,3}?(?:clip|video|photo|picture|image|shot|scene)(?: \\d+)?) s ((?:[\\p{L}]+ )?(?:${Object.values(TO_TAKE_OFF).map(([latin]) => latin).join("|")}))(?![\\p{L}\\p{N}])`, "u");
const TAKEN_OFF = Object.entries(TO_TAKE_OFF).map(([look, [latin, others]]): [look: string, patterns: RegExp[], says: RegExp] => [
	look,
	[
		new RegExp(`(?<![\\p{L}\\p{N}])(?:${TAKE}) ${THE}(?:background )?(${latin})${NO_CLIP}`, "u"),
		// "Unblur the last clip".
		new RegExp(`(?<![\\p{L}\\p{N}])(?:un|de)-?((?=blur|sharp|grain|vign|dark|bright|satur)(?:${latin}))(?![\\p{L}\\p{N}])`, "u"),
		new RegExp(`(?<![\\p{L}\\p{N}])(?:${TAKE_AROUND[0]}) ${THE}(${latin})(?: (?:effect|filter|look))? (?:${TAKE_AROUND[1]})(?![\\p{L}\\p{N}])`, "u"),
		...(others
			? goesInOtherScripts(others)
			: []),
	],
	anyOf(latin, others || "(?!)"),
]);
export const A_BACKGROUND = anyOf("backgrounds?|backdrop|behind|fondos?|detras|fond|arriere(?:-| )plan|derriere|sfondo|dietro|fundo|atras", "पृष्ठभूमि|बैकग्राउंड|पीछे|背景|バック|後ろ|后面|後面");
/** "Take the blur off the last clip": that look, and the message without the verb, "blur the last clip". */
export function lookTakenOff(request: string): { look: string; rest: string; without: string } | null {
	const words = saidWords(request).replace(ITS_OWN, "the $2 of $1");
	for (const [look, patterns, itself] of TAKEN_OFF) {
		const found = patterns.find((pattern) => pattern.test(words));
		if (!found) continue;
		const rest = words.replace(found, "$1");
		// "The blur and the grain" are two. "Don't take the blur off".
		if (LOOK_WORDS.some(([other, says]) => other !== look && says.test(words)) || turnedRound(rest)) return null;
		// "去掉最后一个片段的模糊": the clip stands between the verb and the look.
		const without = words.replace(found, (_, named: string) => ` ${named.replace(itself, "")} `).replace(/(?<!\p{L})(?:सार[ाेी]|सभी)(?!\p{L})|所有|全部|一切|(?:すべて|全て)の?/gu, "").replace(/\s+/g, " ").replace(ON_IT, "").trim();
		// "Remove the sound effects", "Remove the effect between the two clips".
		return look === ALL_OF_THEM && (A_TEXT.test(words) || !saysOnly(without, EFFECTS.words)) ? null : { look, rest, without };
	}
	return null;
}

const A_NOUN = "(?:clip|video|clipe|foto|photo|picture|image|imagen|imagem|immagine|shot|scene|part|one|section|escena|scena|cena|parte|partie)s?";
const ANY_LOOK = Object.values(LOOKS).map(([latin]) => latin).join("|");
/** "Lower the dark clip" is about its place, or its sound. */
const MOVED = new RegExp(`\\b(?:raise|increase|boost|lower|reduce|decrease|bring|add|sub[ea]\\w*|baj[ae]\\w*|aument\\w*|reduc\\w*|mont(?:e|er|ez)|augment\\w*|baiss\\w*|diminu\\w*|redui\\w*|alza\\w*|abbass\\w*|riduc\\w*)\\b.*\\b(?:(?:${ANY_LOOK}) ${A_NOUN}|${A_NOUN} (?:${ANY_LOOK}))\\b`);

const LIKES_IT = /(?:^| )(?:(?:i|we) (?:(?:really|do|just|quite) )*(?:like|love)|me (?:gustan?|encantan?)|j (?:aime|adore)|mi piac(?:e|ciono)|gosto|adoro)(?= |$)|पसंद (?:है|आ)|好き|気に入|喜欢|喜歡/;
/** The one edit of a message, and its words. Null: it says more than one such edit, or something that is not known here. */
function editIn(request: string): { edit: EditWords; words: string } | null {
	const gone = lookTakenOff(request);
	const words = gone?.rest ?? saidWords(request);
	// "I like the sepia" asks for nothing, "I'd like it in sepia" does.
	if (!gone && LIKES_IT.test(words)) return null;
	// "No more blur on the last clip" is turned round, and says what is to be done.
	if (turnedRound(gone?.rest ?? request) || A_NEW_ONE.test(words) || A_TEXT.test(words) || MOVED.test(words) || readPlaces(request).named.some(({ kind }) => kind === "title")) return null;
	if (gone?.look === ALL_OF_THEM) return { edit: EFFECTS, words };
	// "El último clip está oscuro" says how it is. It was read as "this clip, darker".
	if (IS_SO.test(words)) return null;
	const [edit, another] = EDITS.filter(({ says }) => says.test(words));
	return edit && !another && saysOnly(words, edit.words) ? { edit, words } : null;
}
const EFFECTS = EDITS.filter(({ tool }) => tool === "editor_set_effects")[0];
const IS_SO = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:estan?|es|son|se ven?|parecen?|e|sono|sembrano?|sao|estao|est|sont|semblent?|is|are|looks|seems|(?<=(?:it|that|this|everything) )s) (?:(?:un poco|un peu|un po|um pouco|a bit|a little|muy|mucho|molto|muito|tres|very|so|too|tan|cosi|tao|algo|bastante|abbastanza|assez|quite|pretty|rather|really|still|todavia|ancora|ainda|encore) )*(?:${ANY_LOOK})(?![\\p{L}\\p{N}])|(?:${Object.values(LOOKS).map(([, others]) => others).filter(Boolean).join("|")})[\\p{L}\\p{M}]* (?:है|हैं)|(?:很|非常|有[点點些]|好|真|挺|比较|比較)(?:暗|亮|模糊|鲜艳|鮮艷)(?![一点點些])`,
	"u",
);
export const toolOfTheEdit = (request: string): string | null => editIn(request)?.edit.tool ?? null;

/**
 * "Reduce the blur on the last clip" as "reduce the last clip": which one it is for is read from that. In "the logo on
 * the last clip" it is not the clip, but here every word is known. Null: it is no such edit.
 */
export function withoutTheEdit(request: string): string | null {
	const gone = lookTakenOff(request);
	if (gone) return gone.without;
	const { edit, words } = editIn(request) ?? {};
	const found = edit && words ? edit.says.exec(words) : null;
	if (!found || !words) return null;
	const behind = words.slice(found.index + found[0].length);
	return ON_IT.test(behind) ? `${words.slice(0, found.index)}${behind.replace(ON_IT, "").trimStart()}` : null;
}

/** What less of a look is. Shown all of them for "less bright", Qwen 3.5 4B took the word it had read, and the clip got brighter (2026-12-31). */
export const LESS_OF_IT: Readonly<Record<string, string>> = { "weaker colours": "stronger colours", darker: "brighter", brighter: "darker", warmer: "cooler", cooler: "warmer", "stronger colours": "weaker colours", blur: "less blur", sharper: "less sharp", "dark edges": "lighter edges", "film grain": "less film grain" };

/** The looks that the words of such an edit name: "black and white", "darker", "no blur". None where they leave it open which way it goes. */
export function looksNamed(request: string): string[] {
	const gone = lookTakenOff(request);
	if (gone) return A_BACKGROUND.test(saidWords(request)) ? [] : [`no ${gone.look}`];
	if (toolOfTheEdit(request) !== "editor_set_effects") return [];
	const words = saidWords(request);
	const less = LESS.test(words);
	const named = LOOK_WORDS.flatMap(([look, says]) => (says.test(words) ? [look] : []));
	const dials = DIALS.filter(([latin, others]) => anyOf(latin, others).test(words));
	if (dials.length) return dials.length === 1 && !named.length && less !== MORE.test(words) ? [dials[0][less ? 3 : 2]] : [];
	if (!less) return named;
	const instead = named.length === 1 ? LESS_OF_IT[named[0]] : undefined;
	return instead ? [instead] : [];
}
export const namesALook = (request: string): boolean => LOOK_WORDS.some(([, says]) => says.test(saidWords(request)));

const TOO_MUCH = Object.entries(LOOKS).map(([look, [latin, others]]): [string, RegExp] => [
	look,
	new RegExp(
		`(?<![\\p{L}\\p{N}])(?:(?:(?<!\\b(?:not|t|never) )too|less|(?<!no )demasiado|menos|(?<!pas )trop|moins|(?<!non )troppo|meno) (?:${latin})|(?:${latin}) demais)(?![\\p{L}\\p{N}])${others ? `|(?:कम |(?<![要别別能不])太|[过過]于|[過过]於)(?:${others})|(?:${others})[くりし]?(?:すぎ|過ぎ)(?!な)` : ""}`,
		"u",
	),
]);
/** "The last clip is too dark": whatever is done about it, it is not to be darker. */
export const looksNotWanted = (request: string): string[] => TOO_MUCH.flatMap(([look, says]) => (says.test(saidWords(request)) ? [look] : []));

const A_LITTLE = anyOf(
	"bit|little|tad|touch|slightly|somewhat|poco|poquito|ligeramente|peu|legerement|po|pochino|leggermente|pouco|pouquinho|levemente",
	"थोड|हल्का|少し|ちょっと|やや|稍|略|一?[点點些]",
);
const A_LOT = anyOf("much|lots?|way|far|really|very|super|extremely|mucho|muy|beaucoup|tres|bien|molto|assai|muito|bem", "बहुत|काफी|かなり|とても|すごく|ずっと|很|非常|得多");
const A_SHARE = /\d ?(?:[%％]|x\b)|per ?cent|por ?cento|por ?ciento|pour ?cent|प्रतिशत|パーセント/;
/** How much of a look an edit asks for, "a little", "normal" or "a lot". All of them where the model is to say. `known`: which look it is was settled. */
export function strengthsSaid(request: string, known = false): string[] {
	const words = saidWords(request);
	const [little, lot] = [A_LITTLE.test(words), A_LOT.test(words)];
	if ((!known && toolOfTheEdit(request) === null) || A_SHARE.test(words) || (little && lot)) return STRENGTHS;
	return [little ? "a little" : lot ? "a lot" : "normal"];
}
/** "More", also of a look that compares with nothing: "blur it a bit more". */
const MORE_OF_IT = anyOf("more|even|again|further|extra|blurrier|grainier|stronger|heavier|mas|aun|todavia|otra vez|plus|encore|davantage|piu|ancora|mais|ainda|de novo", "और|ज्यादा|फिर|もっと|さらに|もう|強く|強め|更|再|多|[加增][强強]");
export const saysMoreOfIt = (request: string): boolean => MORE_OF_IT.test(saidWords(request));
