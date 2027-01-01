/**
 * "The last clip is a bit dark", "too much grain", "the blur is too strong on the first clip": what is wrong with how a
 * clip looks, as the order it is. In Spanish, Italian and Portuguese "is a bit dark" was read as "this, a bit darker",
 * and "I think it's a bit dark" in Japanese made the clip darker as well (Qwen3 4B, 2026-12-31).
 *
 * Only a message that says this and nothing else is read here. Pure; complaints.ts asks it. Each order has to be
 * one that edit-words.ts reads: test/director-looks.test.ts holds them together.
 */

import { plain } from "./translate-request";

interface Language {
	/** What it is about. Of a story or a song "flat" and "dull" say something else. */
	what: string;
	is: string;
	little: string;
	/** Too, so, very. */
	much: string;
	/** Behind the word: "escuro demais", "暗すぎる". */
	behind?: string;
	/** How it looks, and the order. "#" is the clip, "~" where "a bit" stands. With `alone` it is a complaint by itself. */
	looks: ReadonlyArray<readonly [how: string, order: string, alone?: true]>;
	/** "Too much grain in the last clip", "the grain is too strong": `noun` and `where`, and what is wanted then. */
	amounts: readonly RegExp[];
	less: (noun: string, where: string, little: string) => string;
}

const EN = "(?:film )?grain|blur(?:riness)?|contrast|saturation|brightness|vignett(?:e|ing)|sharpness|sharpening";
const ES = "desenfoque|grano|contraste|brillo|saturacion|vineta|nitidez";
const FR = "flou|grain|contraste|luminosite|saturation|vignettage|nettete";
const IT = "sfocatura|grana|contrasto|luminosita|saturazione|vignettatura|nitidezza";
const PT = "desfoque|granulado|contraste|brilho|saturacao|vinheta|nitidez";
const HI = "ब्लर|ग्रेन|कंट्रास्ट|चमक|सैचुरेशन|विनेट";
const JA = "ぼかし|グレイン|粒子|コントラスト|彩度|明るさ|ビネット|シャープ(?:ネス)?";
const ZH = "模糊|颗粒感?|顆粒感?|对比度?|對比度?|饱和度?|飽和度?|亮度|暗角|锐化|銳化";
const exactly = (pattern: string) => new RegExp(`^(?:${pattern})$`, "u");

const LANGUAGES: readonly Language[] = [
	{
		what: "it|this|that|they|these|those|everything|(?:the|my|our|this|that|these|those|all|both) (?:[\\w' -]*?)(?:clips?|videos?|footage|pictures?|photos?|images?|shots?|scenes?|colou?rs|one|part)(?: \\d+)?",
		is: "(?: is| are| looks?| seems?| feels?| appears?| came out| turned out|'s|'re)(?: (?:still|just|now|also|all))*",
		little: "a (?:little |tiny )?(?:bit|little|tad|touch)|slightly|somewhat|kind of|kinda|sort of|rather",
		much: "(?:(?:way|much|far) )?too|so|very|really|pretty|quite|super|extremely|awfully",
		looks: [
			["dark|dim|gloomy|murky", "make # ~brighter"], ["bright|light|harsh", "make # ~darker"], ["warm|orange|yellow", "make # ~less warm"], ["cold|cool|blue", "make # ~warmer"],
			["saturated|colou?rful|vivid", "make # ~less saturated"], ["sharp|crisp", "make # ~less sharp"], ["contrasty", "lower the contrast of # ~"],
			["blurry|blurred|out of focus|fuzzy|unfocused", "make # ~less blurry", true], ["grainy", "make # ~less grainy", true], ["washed ?-?out|faded|pale|desaturated|colou?rless", "make # ~more saturated", true],
			["under ?-?exposed", "make # ~brighter", true], ["over ?-?exposed|blown ?-?out", "make # ~darker", true], ["dull|flat|drab|lifeless", "make # ~more saturated"],
		],
		amounts: [
			exactly(`(?:(?:there(?:'s| is)|it has|i see) )?(?:(?:way|far) )?(?:(?<little>a bit) )?too much (?<noun>${EN})(?<where> (?:in|on|for|of|at) [^.,;!?]+)?`),
			exactly(`(?<of>the [^.,;!?]+?) has (?:got )?(?:(?:way|far) )?(?:(?<little>a bit) )?too much (?<noun>${EN})`),
			exactly(`the (?<noun>${EN})(?<where> (?:in|on|of|for) [^.,;!?]+?)?(?: is| looks?| seems?| feels?)(?: (?:still|just))*(?: (?<little>a (?:bit|little)|slightly))?(?: (?:way|much|far))? too (?:strong|much|heavy|high|intense|harsh|visible|noticeable|extreme)(?<where2> (?:in|on|for|at) [^.,;!?]+)?`),
		],
		less: (noun, where, little) => `reduce the ${noun}${where}${little && " a little"}`,
	},
	{
		what: "(?:el|la|los|las|mis?|este|esta|estos|estas|todo el|toda la) (?:[\\p{L}\\d ]*?)(?:clips?|videos?|fotos?|imagen(?:es)?|escenas?|tomas?|colores)(?: \\d+)?",
		is: "(?: esta| estan| es| son| se ven?| parecen?| quedo| quedaron| salio)(?: (?:todavia|aun))?",
		little: "un poco|un poquito|algo|ligeramente|medio",
		much: "demasiado|muy|tan|bastante|super",
		looks: [
			["oscur[oa]s?", "haz # ~más brillante"], ["brillantes?|clar[oa]s?|luminos[oa]s?", "haz # ~más oscuro"], ["calid[oa]s?|amarill[oa]s?|naranjas?", "haz # ~menos cálido"], ["fri[oa]s?|azul(?:es|ad[oa]s?)?", "haz # ~más cálido"],
			["saturad[oa]s?|colorid[oa]s?", "haz # ~menos saturado"], ["nitid[oa]s?", "haz # ~menos nítido"], ["borros[oa]s?|desenfocad[oa]s?", "haz # ~menos borroso", true], ["granulad[oa]s?", "haz # ~menos granulado", true],
			["deslavad[oa]s?|descolorid[oa]s?|palid[oa]s?", "haz # ~más saturado", true], ["sobreexpuest[oa]s?|quemad[oa]s?", "haz # ~más oscuro", true], ["subexpuest[oa]s?", "haz # ~más brillante", true],
		],
		amounts: [
			exactly(`(?:(?:hay|tiene|veo) )?demasiad[oa] (?<noun>${ES})(?<where> (?:en|del?) [^.,;!?]+)?`),
			exactly(`(?<of>(?:el|la) [^.,;!?]+?) tiene demasiad[oa] (?<noun>${ES})`),
			exactly(`(?:el|la) (?<noun>${ES})(?<where> (?:en|del?) [^.,;!?]+?)? (?:es|esta)(?: (?<little>un poco))? (?:demasiado|muy) (?:fuerte|alt[oa]|intens[oa]|marcad[oa])(?<where2> en [^.,;!?]+)?`),
		],
		less: (noun, where, little) => `${little && "un poco "}menos ${noun}${where}`,
	},
	{
		what: "(?:(?:le|la|les|mon|ma|mes|ce|cette|ces|tout le|toute la) (?:[\\p{L}\\d ]*?)|l')(?:clips?|videos?|photos?|images?|plans?|scenes?|couleurs)(?: \\d+)?",
		is: "(?: est| sont| semblent?| parait| paraissent| a l'air| reste)(?: encore)?",
		little: "un (?:petit )?peu|legerement",
		much: "(?:(?:bien|beaucoup) )?trop|tres|si|vraiment|super|assez|plutot",
		looks: [
			["sombres?|foncee?s?|obscure?s?", "rends # ~plus lumineux"], ["claire?s?|lumineu(?:x|ses?)", "rends # ~plus sombre"], ["chaude?s?|jaunes?|orangee?s?", "rends # ~moins chaud"], ["froide?s?|bleue?s?", "rends # ~plus chaud"],
			["saturee?s?|coloree?s?", "rends # ~moins saturé"], ["nette?s?", "rends # ~moins net"], ["contrastee?s?", "baisse ~le contraste de #"], ["floue?s?", "rends # ~moins flou", true], ["granuleu(?:x|ses?)", "réduis ~le grain de #", true],
			["delavee?s?|ternes?|pales?|decoloree?s?", "rends # ~plus saturé", true], ["surexposee?s?", "rends # ~plus sombre", true], ["sous ?-?exposee?s?", "rends # ~plus lumineux", true],
		],
		amounts: [
			exactly(`(?:(?:il y a|y a|je vois) )?(?:(?:bien|beaucoup) )?(?:(?<little>un peu) )?trop de (?<noun>${FR})(?<where> (?:dans|sur|de|du) [^.,;!?]+)?`),
			exactly(`(?<of>(?:le |la |l')[^.,;!?]+?) a (?:(?:bien|beaucoup) )?(?:(?<little>un peu) )?trop de (?<noun>${FR})`),
			exactly(`(?:le|la) (?<noun>${FR})(?<where> (?:dans|sur|de|du) [^.,;!?]+?)? est(?: (?<little>un peu))?(?: (?:bien|beaucoup))? trop (?:forte?|elevee?|intense|marquee?|prononcee?|haute?)(?<where2> (?:dans|sur) [^.,;!?]+)?`),
		],
		less: (noun, where, little) => `réduis ${little && "un peu "}le ${noun}${where}`,
	},
	{
		what: "(?:(?:il|lo|la|i|gli|le|questo|questa|mio|mia|tutto il|tutta la) (?:[\\p{L}\\d ]*?)|(?:l'|quest')(?:[\\p{L}\\d ]*?))(?:clips?|video|foto|immagin[ie]|scen[ae]|ripres[ae]|colori)(?: \\d+)?",
		is: "(?: e| sono| sembrano?| appare| risulta| e venut[oa])(?: ancora)?",
		little: "un po'?|un pochino|leggermente",
		much: "troppo|molto|cosi|davvero|piuttosto|abbastanza",
		looks: [
			["scur[oaie]", "rendi # ~più luminoso"], ["chiar[oaie]|luminos[oaie]", "rendi # ~più scuro"], ["cald[oaie]|giall[oaie]|arancion[ei]", "rendi # ~meno caldo"], ["fredd[oaie]|blu|azzurr[oaie]", "rendi # ~più caldo"],
			["satur[oaie]|colorat[oaie]", "rendi # ~meno saturo"], ["nitid[oaie]", "rendi # ~meno nitido"], ["contrastat[oaie]", "abbassa ~il contrasto di #"], ["sfu?ocat[oaie]", "rendi # ~meno sfocato", true], ["sgranat[oaie]|granulos[oaie]", "riduci ~la grana di #", true],
			["slavat[oaie]|sbiadit[oaie]|pallid[oaie]", "rendi # ~più saturo", true], ["sovraespost[oaie]|bruciat[oaie]", "rendi # ~più scuro", true], ["sottoespost[oaie]", "rendi # ~più luminoso", true],
		],
		amounts: [
			exactly(`(?:(?:c'e|ha|vedo) )?tropp[oa] (?<noun>${IT})(?<where> (?:nel|su|di|d)[^.,;!?]+)?`),
			exactly(`(?<of>(?:il |la |l')[^.,;!?]+?) ha tropp[oa] (?<noun>${IT})`),
			exactly(`(?:il|la|lo) (?<noun>${IT})(?<where> (?:nel|su|d)[^.,;!?]+?)? e(?: (?<little>un po'?))? troppo (?:forte|alt[oa]|intens[oa]|marcat[oa])(?<where2> (?:nel|su)[^.,;!?]+)?`),
		],
		less: (noun, where, little) => `${little && "un po' "}meno ${noun}${where}`,
	},
	{
		what: "(?:o|a|os|as|meus?|minhas?|este|esta|esse|essa|todo o|toda a) (?:[\\p{L}\\d ]*?)(?:clipes?|clips?|videos?|fotos?|image(?:m|ns)|cenas?|tomadas?|cores)(?: \\d+)?",
		is: "(?: esta| estao| ta| tao| e| sao| parecem?| ficou| ficaram)(?: ainda)?",
		little: "um (?:pouco|pouquinho)|meio|levemente|ligeiramente",
		much: "muito|demasiado|bem|bastante|super",
		behind: " demais",
		looks: [
			["escur[oa]s?", "deixe # ~mais claro"], ["clar[oa]s?|brilhantes?|luminos[oa]s?", "deixe # ~mais escuro"], ["quentes?|amarel(?:ad)?[oa]s?|alaranjad[oa]s?", "deixe # ~menos quente"], ["fri[oa]s?|azu(?:l|is|lad[oa]s?)", "deixe # ~mais quente"],
			["saturad[oa]s?|colorid[oa]s?", "deixe # ~menos saturado"], ["nitid[oa]s?", "deixe # ~menos nítido"], ["desfocad[oa]s?|borrad[oa]s?|embacad[oa]s?", "deixe # ~menos desfocado", true], ["granulad[oa]s?", "deixe # ~menos granulado", true],
			["desbotad[oa]s?|lavad[oa]s?|palid[oa]s?", "deixe # ~mais saturado", true], ["estourad[oa]s?|superexpost[oa]s?", "deixe # ~mais escuro", true], ["subexpost[oa]s?", "deixe # ~mais claro", true],
		],
		amounts: [
			exactly(`(?:(?:tem|ha|vejo) )?(?:muit[oa]|demasiad[oa]) (?<noun>${PT})(?<where> (?:n[oa]s?|em|d[oa]s?) [^.,;!?]+)?`),
			exactly(`(?:(?:tem|ha|vejo) )?(?<noun>${PT}) demais(?<where> (?:n[oa]s?|em|d[oa]s?) [^.,;!?]+)?`),
			exactly(`(?:o|a) (?<noun>${PT})(?<where> (?:n[oa]s?|em|d[oa]s?) [^.,;!?]+?)? (?:esta|e|ta)(?: (?<little>um pouco))? (?:muito|demasiado) (?:forte|alt[oa]|intens[oa])(?<where2> (?:n[oa]s?|em) [^.,;!?]+)?`),
		],
		less: (noun, where, little) => `${little && "um pouco "}menos ${noun}${where}`,
	},
	{
		what: "[^।.!?？,]*?(?:क्लिप|वीडियो|फोटो|तस्वीर|शॉट|सीन)(?: \\d+)?",
		is: "",
		little: "थोड[ाीे](?: स[ाीे])?|हल्क[ाीे]",
		much: "बहुत(?: ज्यादा)?|काफी|ज्यादा|इतन[ाीे]",
		behind: "(?: लग रह[ाीे])? (?:है|हैं|लगत[ाीे] है)",
		looks: [
			["अंधेर[ाीे]|गहर[ाीे]|डार्क", "# को ~ज्यादा चमकीला करो"], ["चमकील[ाीे]|चमकदार|ब्राइट|उजल[ाीे]", "# को ~गहरा करो"], ["धुंधल[ाीे]|ब्लर", "# का ब्लर ~कम करो", true], ["दानेदार|ग्रेनी", "# का ग्रेन ~कम करो", true], ["फीक[ाीे]", "# का सैचुरेशन ~बढ़ाओ", true],
		],
		amounts: [exactly(`(?<where>[^।.!?？,]*?(?:में|का|की|के|पर) )?(?<noun>${HI}) (?:(?<little>थोड[ाीे]) )?(?:बहुत|काफी|ज्यादा)(?: (?:तेज|ज्यादा|अधिक))? (?:है|हैं)`)],
		less: (noun, where, little) => `${where.trim()} ${noun} ${little && "थोड़ा "}कम करो`.trim(),
	},
	{
		what: "[^。！!？?、,]*?(?:クリップ|動画|ビデオ|映像|写真|画像|シーン)\\d*",
		is: "(?:は|が|も|って|、)?(?:まだ|なんか|なんだか)?",
		little: "少し|ちょっと|やや|若干",
		much: "とても|すごく|かなり|結構|けっこう|だいぶ",
		behind: "(?:すぎ|過ぎ)?(?:る|ます)?(?:です|かも(?:しれない|しれません|です)?|ね|よ|な|と思う|と思います|気がする|気がします)*",
		looks: [
			["暗い?", "#を~明るくして"], ["明る(?:い)?|まぶしい?|眩しい?", "#を~暗くして"], ["ぼや?け(?:て(?:い)?る|てます|ています|てい?て)?|ピンボケ(?:だ|し(?:ている|てる))?", "#のぼかしを~弱くして", true], ["ザラザラ(?:している|してる)?|ざらざら(?:している|してる)?", "#のグレインを~弱くして", true],
			["色あせて(?:い)?る|色が薄い|くすんで(?:い)?る", "#の彩度を~上げて", true], ["白飛びして(?:い)?る", "#を~暗くして", true],
		],
		amounts: [exactly(`(?<where>[^。！!？?、,]*?の)?(?<noun>${JA})(?:が|は)?(?<little>少し|ちょっと)?(?:強|高|多|きつ|濃)(?:すぎ|過ぎ)(?:る|ます)?(?:です|かも|ね|よ|な)*`)],
		less: (noun, where, little) => `${where}${noun}を${little && "少し"}下げて`,
	},
	{
		what: "[^。！!？?，,]*?(?:片段|剪辑|剪輯|视频|視頻|影片|照片|图片|圖片|画面|畫面|镜头|鏡頭)\\d*",
		is: "(?:看起来|看起來|看上去|显得|顯得|感觉|感覺|好像|还是|還是|是)*",
		little: "有一?[点點些][儿兒]?|稍微|略微|略",
		much: "太|很|非常|好|真|挺|比较|比較|过于|過於|特别|特別",
		behind: "[了啊呢吧]?",
		looks: [
			["暗|黑", "把#调亮~"], ["亮|刺眼", "把#调暗~"], ["鲜艳|鮮艷|艳|艷", "把#的饱和度降低~"], ["模糊|糊|虚|虛|不清楚|不清晰", "把#的模糊减弱~", true], ["发灰|發灰|灰|褪色|暗淡", "把#的饱和度提高~", true],
			["曝光过度|曝光過度|过曝|過曝", "把#调暗~", true], ["曝光不足|欠曝", "把#调亮~", true],
		],
		amounts: [exactly(`(?<where>[^。！!？?，,]*?的)?(?<noun>${ZH})(?<little>有[点點])?(?:太|过于?|過於?)(?:强|強|重|大|高|多|明显|明顯|深)了?`)],
		less: (noun, where, little) => `把${where}${noun}降低${little && "一点"}`,
	},
];
/** "A bit", where the order has its "~". */
const A_BIT = ["a bit ", "un poco ", "un peu ", "un po' ", "um pouco ", "थोड़ा ", "少し", "一点"];
/** "Hmm, I think …, can you fix that?" */
const BEFORE = "(?:(?:hmm+|ugh|oh|ok(?:ay)?|now|and|but|so|well|actually|also|i (?:think|feel|find)(?: that)?|it (?:seems|looks like)(?: that)?|creo que|me parece que|pero|y|je (?:trouve|pense) que|mais|et|penso che|mi sembra che|ma|acho que|mas|e),? )*";
const BEHIND = "(?:,? (?:and )?(?:(?:can|could|would) you )?(?:please )?(?:fix|correct) (?:it|that|this|them)(?: please)?)?";
const READ = LANGUAGES.map(({ what, is, little, much, behind = "", looks }) => {
	const [levels, flaws] = [looks.filter(([, , alone]) => !alone), looks.filter(([, , alone]) => alone)].map((row) => row.map(([how]) => how).join("|"));
	const gap = /[ऀ-ॿ]/.test(what) || /^[a-z(]/.test(little) ? " " : "";
	return new RegExp(`^${BEFORE}(?<what>${what})${is}(?:${gap}(?:(?<little>${little})(?:${gap}(?:${much}))?|(?:${much}))${gap}(?<level>${levels}|${flaws})|${gap}(?<flaw>${flaws}))(?:${behind}|)${BEHIND}$`, "u");
});

/** The order that such a message is, in its own language. Null: it says something else, or more than this. */
export function lookAsAnOrder(request: string): string | null {
	const text = request.normalize("NFC").replace(/[’`]/g, "'").replace(/\s+/g, " ").replace(/[\s.!।。！…~〜]+$/u, "").trim();
	const words = plain(text);
	/** With its accents, where taking them off moved nothing. */
	const asWritten = (part: string) => (text.length === words.length && part ? text.slice(words.indexOf(part), words.indexOf(part) + part.length) : part);
	for (const [i, { looks, amounts, less }] of LANGUAGES.entries()) {
		const { what = "", little, level, flaw } = READ[i].exec(words)?.groups ?? {};
		// "The first clip is too long and the last one is too dark" says two things.
		const how = SAYS_MORE.test(what.replace(/^\p{L}+ /u, "")) ? undefined : (level ?? flaw);
		const order = how && looks.find(([says]) => exactly(says).test(how))?.[1];
		if (order) return order.replace("~", little ? A_BIT[i] : "").replace("#", () => asWritten(what).replace(/^\p{Lu}/u, (letter) => letter.toLowerCase())).trim();
		for (const amount of amounts) {
			const { noun, of, where, where2, little: some } = amount.exec(words)?.groups ?? {};
			if (noun) return less(asWritten(noun), of ? `${OF[i]}${asWritten(of)}` : asWritten(where ?? where2 ?? ""), some ?? "").replace(/(?<= (?:of|en|sur|di|de) )\p{Lu}/u, (letter) => letter.toLowerCase());
		}
	}
	return null;
}
const SAYS_MORE = /(?<!\p{L})(?:is|are|looks?|seems?|feels?|has|too|esta|estan|es|son|demasiado|muy|est|sont|trop|tres|sono|troppo|molto|sao|estao|muito|demais|बहुत|है|हैं)(?!\p{L})|すぎ|過ぎ|は|太|很|有[点點]/u;
const OF = [" of ", " en ", " sur ", " di ", " de ", "", "", ""];
